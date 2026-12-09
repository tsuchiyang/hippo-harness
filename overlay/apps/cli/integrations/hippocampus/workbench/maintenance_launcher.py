"""Stable external owner of a product instance and its verified application updates."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import queue
import secrets
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from launch import acquire_lock, owned_home, post
from installation import PRODUCT_PROFILE
from maintenance_build import atomic, current, identifier, load, mark, select


class Instance:
    def __init__(self, home, state, argv, port, token, release, trial):
        select(state, release)
        self.home, self.state, self.token, self.release = home, state, token, release
        self.key, self.epoch = secrets.token_hex(32), secrets.token_hex(16)
        self.graphical = "--backend-only" not in argv
        self.origin = None
        self.env = {**os.environ, "HIPPO_DESKTOP_TOKEN": token, "HIPPO_MAINTENANCE_KEY": self.key,
                    "HIPPO_MAINTENANCE_RELEASE": release or "", "HIPPO_MAINTENANCE_EPOCH": self.epoch,
                    "HIPPO_MAINTENANCE_TRIAL": "1" if trial else "0"}
        command = [sys.executable, "-I", "-B", str(HERE / "launch.py"), *argv, "--port", str(port)]
        self.process = subprocess.Popen(command, env=self.env, stdout=subprocess.PIPE, stdin=subprocess.PIPE)
        lines = queue.Queue()

        def collect():
            try:
                for line in self.process.stdout:
                    try:
                        record = json.loads(line)
                        if record.get("ready"):
                            lines.put(record["origin"])
                    except (ValueError, KeyError):
                        pass
            finally:
                lines.put(None)
        threading.Thread(target=collect, daemon=True).start()
        try:
            self.origin = lines.get(timeout=100)
            if not self.origin or not self.origin.startswith("http://127.0.0.1:"):
                raise ValueError("后台启动失败，请查看资料目录的 launcher-logs/backend.log")
            self.health()
        except BaseException:
            self.close_pipe()
            self.process.wait(timeout=105)
            raise

    def private(self, op, timeout=15):
        return post(self.origin, self.token, {"op": "maintenance." + op, "key": self.key}, timeout)

    def health(self):
        reply = self.private("health")
        ready = load(self.home / "ready.json", {})
        if reply.get("release") != self.release or ready.get("pid") != reply.get("pid") or not isinstance(reply.get("data"), dict):
            raise ValueError("当前运行版本、进程或数据状态与候选不符")
        return reply

    def window(self, action, timeout=15):
        if not self.graphical:
            return
        request = {"epoch": self.epoch, "id": secrets.token_hex(16), "action": action}
        atomic(self.state / "window-request.json", request)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            reply = load(self.state / "window-ack.json", {})
            if reply.get("id") == request["id"]:
                if not reply.get("ok"):
                    raise ValueError(("工作台界面启动检查失败：" if action == "health" else "当前窗口暂不能保存草稿：") + str(reply.get("error", ""))[:200])
                return
            if self.process.poll() is not None:
                raise ValueError("桌面窗口已退出")
            time.sleep(0.12)
        raise ValueError("桌面窗口未确认" + ("保存草稿" if action == "save" else "交接"))

    def close_pipe(self):
        if self.process.stdin and not self.process.stdin.closed:
            self.process.stdin.close()

    def stop(self):
        if self.process.poll() is None:
            if self.graphical:
                self.window("quit")
            else:
                self.close_pipe()
        self.process.wait(timeout=105)
        self.close_pipe()
        # The launcher holds this same lock through backend and desktop exit.
        with acquire_lock(self.home):
            pass

    def check_renderer(self):
        app = HERE.parents[4]
        install = app.parent
        electron = install / "electron" if (install / "electron" / "path.txt").is_file() else app / "apps/desktop/node_modules/electron"
        executable = electron / "dist" / (electron / "path.txt").read_text().strip()
        env = {key: value for key, value in self.env.items() if key not in ("HIPPO_MAINTENANCE_KEY", "ELECTRON_RUN_AS_NODE")}
        env["HIPPO_PROBE_ORIGIN"] = self.origin
        env["HIPPO_PROBE_HOME"] = str(self.state / "probe")
        error_file = self.state / "probe/error.txt"
        error_file.unlink(missing_ok=True)
        result = subprocess.run([str(executable), str(HERE / "maintenance_probe.cjs")], env=env, capture_output=True, timeout=32)
        if result.returncode:
            diagnostic = error_file.read_text("utf-8") if error_file.exists() else next((s for s in result.stderr.decode("utf-8", "replace").splitlines() if s.startswith("HIPPO_PROBE ")), str(result.returncode))
            raise ValueError("工作台界面启动检查失败 " + diagnostic.removeprefix("HIPPO_PROBE ")[:300])

    def confirm(self, before=None):
        result = self.health()
        data = inventory(self.home)
        if before and (not set(before["tasks"]).issubset(data["tasks"]) or not set(before["spaces"]).issubset(data["spaces"])
                       or before["selected"] != data["selected"]):
            raise ValueError("工作区、选择状态或已有任务未能恢复")
        if self.graphical:
            self.window("health", timeout=22)
        else:
            self.check_renderer()
        return result


def inventory(home):
    def rows(path, sql):
        if not path.exists():
            return []
        with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3) as db:
            return db.execute(sql).fetchall()
    catalog = home / "workspaces.sqlite"
    spaces = [row[0] for row in rows(catalog, "SELECT id FROM spaces")]
    selected = rows(catalog, "SELECT id FROM selection WHERE key=1")
    tasks = []
    for space in ["legacy", *spaces]:
        db = (home if space == "legacy" else home / "workspaces" / space) / "workbench.sqlite"
        for (raw,) in rows(db, "SELECT body FROM state WHERE id=1"):
            tasks.extend(space + "/" + task["id"] for task in json.loads(raw)["tasks"])
    return {"spaces": spaces, "tasks": tasks, "selected": selected[0][0] if selected else "legacy"}


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--home", type=Path, default=Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "HippocampusHarness" / PRODUCT_PROFILE)
    parser.add_argument("--port", type=int, default=0)
    options, argv = parser.parse_known_args()
    if "--help" in argv or "--workspace-child" in argv:
        return subprocess.call([sys.executable, "-I", "-B", str(HERE / "launch.py"), *sys.argv[1:]])
    home = owned_home(options.home)
    state = home / "maintenance"
    if state != state.resolve():
        raise ValueError("维护状态目录不能重定向")
    state.mkdir(exist_ok=True)
    token = os.environ.get("HIPPO_DESKTOP_TOKEN") or secrets.token_hex(32)
    port = options.port
    if port == 0:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
    argv += ["--home", str(home)]
    with acquire_lock(state):
        return supervise(home, state, argv, port, token)


def supervise(home, state, argv, port, token):
    handoff = state / "handoff.json"

    def finish(job, status, message, **extra):
        mark(state, job, status, message, **extra)
        handoff.unlink(missing_ok=True)

    def start(release, trial=False):
        return Instance(home, state, argv, port, token, release, trial)

    record = load(handoff, {})
    good = current(state)
    if record and record.get("stage") != "waiting":
        good = record.get("previous")
        atomic(state / "active.json", {"release": good})
    running = start(good)
    if record and record.get("stage") != "waiting":
        running.confirm(record.get("inventory"))
        finish(record["job"], "rolled-back", "维护监督器恢复后已启动上个可用版本")
    print(json.dumps({"ready": True, "origin": running.origin, "home": str(home), "supervisor": os.getpid()}), flush=True)
    last_reason = None
    while running.process.poll() is None:
        record = load(handoff)
        if not record:
            try:
                if any(not (p / "delivered.json").exists() and load(p / "job.json", {}).get("taskId") and
                       load(p / "status.json", {}).get("status") in ("confirmed", "rolled-back", "rejected")
                       for p in (state / "jobs").glob("*")):
                    running.private("receipts")
            except (OSError, ValueError):
                pass
            time.sleep(0.5)
            continue
        job, previous = identifier(record["job"]), record.get("previous")
        try:
            if previous != running.release:
                raise ValueError("候选的基础版本已过期")
            select(state, job)
            gate = running.private("handoff")
            if not gate.get("ready"):
                reason = gate.get("message", "有待核对的写入者")
                if last_reason != (job, reason):
                    mark(state, job, "waiting", reason)
                    last_reason = (job, reason)
                time.sleep(0.75)
                continue
            if load(handoff) != record:
                running.private("resume")
                continue
            running.window("save")
            before = inventory(home)
            atomic(handoff, {**record, "stage": "trial", "inventory": before})
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            running.private("resume")
            running.window("resume")
            finish(job, "rejected", "保留当前版本：" + str(exc))
            continue
        old_pid = running.health()["pid"]
        running.stop()
        # No replacement is started until both former processes exited and the instance lock was acquired.
        running = None
        try:
            mark(state, job, "checking", "正在验证新版本的启动、工作区和操作界面")
            running = start(job, True)
            health = running.confirm(before)
            atomic(state / "active.json", {"release": job, "previous": previous})
            running.private("resume")
            running.window("resume")
            finish(job, "confirmed", "已在新版本恢复原工作区，数据打开和界面自检通过",
                   oldPid=old_pid, pid=health["pid"], supervisor=os.getpid())
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            if running:
                running.stop()
            atomic(state / "active.json", {"release": previous})
            atomic(handoff, {**record, "stage": "rollback", "inventory": before})
            mark(state, job, "rolling-back", "候选的启动或自检失败，正在恢复上个版本：" + str(exc))
            running = start(previous, True)
            health = running.confirm(before)
            running.private("resume")
            running.window("resume")
            finish(job, "rolled-back", "候选未通过验证，已恢复上一可用版本。原因：" + str(exc),
                   oldPid=old_pid, pid=health["pid"], supervisor=os.getpid())
        last_reason = None
    running.close_pipe()
    return running.process.returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError, queue.Empty) as exc:
        print("Hippo maintenance: " + str(exc), file=sys.stderr, flush=True)
        sys.exit(1)
