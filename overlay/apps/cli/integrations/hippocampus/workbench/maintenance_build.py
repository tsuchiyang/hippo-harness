"""Build a small application delta from a private checkout. Runtime data stays in place."""
from __future__ import annotations

import hashlib
import difflib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
ID = re.compile(r"[0-9a-f]{32}\Z")
ASSET = re.compile(r"(?:hippo\.mjs|ui/(?:[a-z][a-z0-9-]*\.(?:js|css)|compose\.html))\Z")
CONTRACT = "hippo-profile-v1-compatible"
MAX_FILES = 32
MAX_BYTES = 4 * 1024 * 1024


def atomic(path: Path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name("." + path.name + "." + secrets.token_hex(8))
    with temp.open("x", encoding="utf-8") as stream:
        json.dump(obj, stream, ensure_ascii=True, separators=(",", ":"))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)


def load(path: Path, default=None):
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return default


def identifier(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("无效的维护任务编号")
    return value


def name(value):
    if not isinstance(value, str) or not ASSET.fullmatch(value):
        raise ValueError("请选择工作台应用目录内可维护的源码文件")
    return value


def regular(path: Path, *, private=False) -> bytes:
    if path != path.resolve(strict=True) or path.is_symlink():
        raise ValueError("修复源码和候选不能引用其他目录")
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES or private and info.st_nlink != 1:
        raise ValueError("应用源码不满足普通小文件要求")
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if not os.path.samestat(info, opened):
            raise ValueError("读取时文件身份发生变化")
        data = stream.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise ValueError("维护文件超过增量上限")
        return data


def sha(data):
    return hashlib.sha256(data).hexdigest()


def available():
    paths = ["ui/" + p.name for p in (HERE / "ui").iterdir()
             if ASSET.fullmatch("ui/" + p.name) and p.is_file() and not p.is_symlink()]
    if (HERE / "hippo.mjs").is_file():
        paths.append("hippo.mjs")
    return sorted(paths)


def select(state: Path, release):
    if not release:
        return {}
    folder = state / "releases" / identifier(release)
    index = load(folder / "manifest.json")
    if not index or index.get("contract") != CONTRACT or index.get("id") != release:
        raise ValueError("候选版本的持久数据声明无效")
    files = index["files"]
    if not isinstance(files, dict) or len(files) > MAX_FILES:
        raise ValueError("候选文件清单超限")
    total = 0
    for target, item in files.items():
        original = regular(HERE / name(target))
        blob = regular(state / "blobs" / validated_hash(item["sha"]), private=True)
        total += len(blob)
        if total > MAX_BYTES or sha(original) != item["base"] or sha(blob) != item["sha"]:
            raise ValueError("已安装源码或候选文件校验失败：" + target)
    return files


def validated_hash(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise ValueError("增量内容散列无效")
    return value


def current(state):
    return load(state / "active.json", {}).get("release")


def source(state, index, target):
    return regular(state / "blobs" / validated_hash(index[target]["sha"]), private=True) if target in index else regular(HERE / target)


def repairs(home):
    return home.parent / (home.name + ".maintenance-workspaces")


def job_info(state, job):
    record = load(state / "jobs" / identifier(job) / "job.json")
    if not record:
        raise ValueError("维护任务不存在")
    return {**record, **load(state / "jobs" / job / "status.json", {})}


def mark(state, job, status, message, **extra):
    result = {"status": status, "message": message, "updated": time.time(), **extra}
    atomic(state / "jobs" / identifier(job) / "status.json", result)
    return result


def checkout(home, state, body):
    targets = body.get("files")
    if not isinstance(targets, list) or not 1 <= len(targets) <= MAX_FILES or any(name(t) not in available() for t in targets):
        raise ValueError("请选择要修复的应用文件")
    targets = list(dict.fromkeys(targets))
    title = body.get("title")
    if not isinstance(title, str) or not title.strip() or len(title) > 200:
        raise ValueError("请填写最多 200 字的修复目标")
    if body.get("contract") != CONTRACT:
        raise ValueError("此维护器仅接收旧版仍可读取的应用增量")
    job = secrets.token_hex(16)
    root = repairs(home) / job
    if root != root.resolve():
        raise ValueError("维护工作区不能重定向")
    (root / "ui").mkdir(parents=True, exist_ok=False)
    previous = current(state)
    active = select(state, previous)
    hashes = {}
    total = 0
    for target in targets:
        data = source(state, active, target)
        total += len(data)
        if total > MAX_BYTES:
            raise ValueError("所选源码超过维护工作区容量")
        (root / target).write_bytes(data)
        hashes[target] = sha(data)
    task = body.get("taskId")
    space = body.get("workspaceId", "legacy")
    if task is not None and (not isinstance(task, str) or not 1 <= len(task) <= 160):
        raise ValueError("来源任务编号无效")
    if not isinstance(space, str) or len(space) > 100:
        raise ValueError("来源工作区编号无效")
    record = {"id": job, "title": title.strip(), "created": time.time(), "contract": CONTRACT,
              "previous": previous, "project": str(root), "hashes": hashes, "taskId": task, "workspaceId": space}
    atomic(state / "jobs" / job / "job.json", record)
    mark(state, job, "editing", "已创建隔离修复工作区")
    return job_info(state, job)


def patch(home, state, info, body):
    if info["status"] not in ("editing", "checks-failed"):
        raise ValueError("已构建的候选不可修改")
    target = name(body.get("file"))
    before, after = body.get("before"), body.get("after")
    if target not in info["hashes"] or not isinstance(before, str) or not before or not isinstance(after, str) or before == after:
        raise ValueError("请选择已签出的文件并填写不同的原文和修复内容")
    path = repairs(home) / info["id"] / target
    old = regular(path, private=True).decode("utf-8")
    if old.count(before) != 1:
        raise ValueError("原文在当前源码中必须恰好匹配一次")
    data = old.replace(before, after).encode("utf-8")
    if len(data) > MAX_BYTES:
        raise ValueError("修复后文件超过增量上限")
    temp = path.with_name("." + path.name + "." + secrets.token_hex(8))
    with temp.open("xb") as stream:
        stream.write(data)
    os.replace(temp, path)
    mark(state, info["id"], "editing", "已在隔离源码中应用修复")
    return job_info(state, info["id"])


def prepare(home, state, node, info):
    job = info["id"]
    if info["status"] == "built":
        select(state, job)
        return info
    if info["status"] not in ("editing", "checks-failed") or info["previous"] != current(state):
        raise ValueError("应用版本已变化，请从当前版本重新签出")
    previous = select(state, info["previous"])
    index = previous.copy()
    changes = []
    total = 0
    for target, original in info["hashes"].items():
        data = regular(repairs(home) / job / name(target), private=True)
        total += len(data)
        if total > MAX_BYTES:
            raise ValueError("修复源文件超出增量上限")
        digest = sha(data)
        if digest == original:
            continue
        text = data.decode("utf-8")
        if "\x00" in text:
            raise ValueError("候选源码含有无效字符")
        if target.endswith((".js", ".mjs")):
            check = subprocess.run([node, "--input-type=module", "--check"], input=data, capture_output=True, timeout=20)
            if check.returncode:
                raise ValueError("JavaScript 检查失败 " + target + "：" + check.stderr.decode("utf-8", "replace")[:500])
        elif target.endswith(".html"):
            from html.parser import HTMLParser
            parser = HTMLParser()
            parser.feed(text)
            parser.close()
        blob = state / "blobs" / digest
        blob.parent.mkdir(parents=True, exist_ok=True)
        if not blob.exists():
            temp = blob.with_name("." + digest + "." + secrets.token_hex(8) + ".tmp")
            try:
                with temp.open("xb") as stream:
                    stream.write(data)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temp, blob)
            finally:
                temp.unlink(missing_ok=True)
        base = sha(regular(HERE / target))
        if digest == base:
            index.pop(target, None)
        else:
            index[target] = {"base": base, "sha": digest}
        original_text = source(state, previous, target).decode("utf-8")
        diff = difflib.unified_diff(original_text.splitlines(), text.splitlines(), n=1, lineterm="")
        preview = []
        used = 0
        for line in diff:
            preview.append(line[:4096-used])
            used += min(len(line), 4096-used) + 1
            if used >= 4096:
                preview.append("…")
                break
        changes.append({"file": target, "bytes": len(data), "sha": digest, "preview": "\n".join(preview)})
    if not changes:
        raise ValueError("隔离工作区内没有源码改动")
    atomic(state / "releases" / job / "manifest.json", {"id": job, "contract": CONTRACT, "files": index})
    select(state, job)
    mark(state, job, "built", "源码检查和增量包校验已通过", changes=changes)
    return job_info(state, job)


def run(home: Path, node: str, body):
    state = home / "maintenance"
    op = body.get("op")
    if op == "maintenance.checkout":
        return checkout(home, state, body)
    info = job_info(state, body.get("id"))
    if op == "maintenance.cancel":
        order = load(state / "handoff.json", {})
        if order.get("job") != info["id"] or order.get("stage") != "waiting":
            raise ValueError("只能取消尚未交接的维护任务")
        (state / "handoff.json").unlink()
        mark(state, info["id"], "built", "已取消本次交接，候选仍可启用")
        return job_info(state, info["id"])
    if op == "maintenance.patch":
        return patch(home, state, info, body)
    if op == "maintenance.build":
        try:
            return prepare(home, state, node, info)
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            if info["status"] in ("editing", "checks-failed"):
                mark(state, info["id"], "checks-failed", str(exc))
            raise
    if op == "maintenance.activate":
        previous = current(state)
        if info["status"] != "built" or info["previous"] != previous:
            raise ValueError("只能启用基于当前版本且已通过检查的候选")
        select(state, info["id"])
        if (state / "handoff.json").exists():
            raise ValueError("另一项更新正在交接")
        mark(state, info["id"], "waiting", "等待任务、写入者及当前草稿交接")
        atomic(state / "handoff.json", {"job": info["id"], "previous": previous, "stage": "waiting"})
        return job_info(state, info["id"])
    raise ValueError("未知的维护操作")


if __name__ == "__main__":
    try:
        print(json.dumps(run(Path(sys.argv[1]), sys.argv[2], json.load(sys.stdin.buffer)), ensure_ascii=True))
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        print(str(exc).encode("ascii", "backslashreplace").decode(), file=sys.stderr)
        print(json.dumps({"error": str(exc)}, ensure_ascii=True))
        sys.exit(1)
