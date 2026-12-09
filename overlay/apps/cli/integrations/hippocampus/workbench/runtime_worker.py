"""One task's public Harness CLI driver; no server, credentials, or resume path.

The Node owner must keep stdin open until the terminal NDJSON result. A ``cancel``
line or EOF requests cancellation, including when the owner disappears. Commands
have their own process group and DEVNULL stdin; they never inherit that pipe.
After prepare starts we wait for its identity before requesting durable stop.
Stop precedes bounded process-tree cleanup and a fresh report. An interrupted
prepare without an identity is explicitly unknown and is never retried.

The caller supplies an existing task directory outside the selected project,
Runtime and DSH checkouts. Exclusive runtime-* files prevent reuse; control bytes,
source bindings, and command output stay there. Only inspect returns goal text.
The Runtime verifier owns acceptance; this driver cannot manufacture receipts.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import time
from types import ModuleType
from typing import Callable, Iterable


sys.path.insert(0, str(Path(__file__).resolve().parent))
LAUNCHER = Path(__file__).resolve().parent.parent / "hippocampus_harness.py"
preview_marker = Path(__file__).resolve().parents[6] / "hippo-preview-build.json"
if preview_marker.exists():
    from preview_overlay import WORKBENCH, build_record
    LAUNCHER = Path(build_record(preview_marker.parent)["carrier"]) / "app" / WORKBENCH.parent / LAUNCHER.name
REGISTERED_CLI = Path(__file__).with_name("registered_cli.py")
ENVIRONMENT_KEYS = (
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE",
    "TEMP", "TMP", "PROGRAMFILES", "PROGRAMDATA", "USERPROFILE", "HOME",
    "LOCALAPPDATA", "APPDATA",
)


class WorkerError(Exception):
    """A fixed public error code, never a child exception or control-file value."""


class Cancelled(Exception):
    """Cancellation prevented an operation from starting."""


def child_environment() -> dict[str, str]:
    """Read only OS/launcher settings, never credential or injection variables."""
    env = {key: os.environ[key] for key in ENVIRONMENT_KEYS if key in os.environ}
    env.update(PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", DSH_TELEMETRY_DISABLED="1")
    return env


def load_public_launcher() -> ModuleType:
    """Load the original read_control without writing bytecode beside frozen files."""
    module = ModuleType("hippocampus_public_launcher")
    module.__file__ = str(LAUNCHER)
    exec(compile(LAUNCHER.read_bytes(), str(LAUNCHER), "exec"), module.__dict__)
    return module


def git_head(directory: Path) -> str:
    """Read an existing HEAD; no branch, index, or repository creation is allowed."""
    try:
        result = subprocess.run(
            ["git", "-C", str(directory), "rev-parse", "--verify", "HEAD"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=child_environment(), timeout=10, check=True,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        head = result.stdout.decode("ascii").strip()
    except (OSError, UnicodeError, subprocess.SubprocessError) as error:
        raise WorkerError("GIT_HEAD_REQUIRED") from error
    if not re.fullmatch(r"[0-9a-f]{40,64}", head):
        raise WorkerError("GIT_HEAD_REQUIRED")
    return head


def clean_text(value: str, limit: int = 1000) -> str:
    """Bound inspect-only labels and remove terminal/control characters."""
    value = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", value)
    return " ".join("".join(char if char.isprintable() else " " for char in value).split())[:limit]


@dataclass(frozen=True)
class Control:
    path: Path
    raw: bytes
    value: dict
    public: ModuleType
    dsh_head: str
    project_head: str

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.raw).hexdigest()

    @property
    def keys(self) -> list[str]:
        return [task["key"] for task in self.value["spec"]["tasks"]]

    def metadata(self) -> dict:
        spec, provider = self.value["spec"], self.value["provider"]
        return {
            "name": clean_text(spec["name"], 200), "project": str(Path(spec["project_root"])),
            "model": provider["model"], "origin": provider["origin"],
            "taskCount": len(spec["tasks"]),
            "goals": [clean_text(task["task"]["goal"]) for task in spec["tasks"]],
        }


def read_control(path: Path) -> Control:
    """Validate with the frozen reader and both existing Git HEADs, without a model call."""
    public = load_public_launcher()
    try:
        if not path.is_absolute() or path.resolve(strict=True) != path:
            raise WorkerError("CONTROL_PATH_INVALID")
        value = public.read_control(path)
        if "experiment" in value:
            raise WorkerError("EXPERIMENT_FROZEN")
        raw = path.read_bytes()
        if len(raw) > 100_000 or json.loads(raw) != value:
            raise WorkerError("CONTROL_CHANGED")
        project = public.directory(Path(value["spec"]["project_root"]))
        runtime = public.directory(Path(value["runtime"]))
        python = Path(value["python"])
        if not python.is_absolute() or not python.is_file() or not (runtime / "src/codex_memory").is_dir():
            raise WorkerError("RUNTIME_PATH_INVALID")
        spec, tasks = value["spec"], value["spec"]["tasks"]
        if (not isinstance(spec["name"], str) or not isinstance(tasks, list) or not 1 <= len(tasks) <= 128
                or any(not isinstance(row["key"], str) or not row["key"]
                       or not isinstance(row["task"]["goal"], str) for row in tasks)
                or len({row["key"] for row in tasks}) != len(tasks)):
            raise WorkerError("CONTROL_INVALID")
        from installation import release_at
        release = release_at(public.DSH)
        dsh_head = release["revision"] if release else git_head(public.DSH)
        if not release and dsh_head != public.PIN and subprocess.run(
            ["git", "-C", str(public.DSH), "merge-base", "--is-ancestor", public.PIN, dsh_head],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
        ).returncode:
            raise WorkerError("DSH_REVISION_MISMATCH")
        return Control(path, raw, value, public, dsh_head, git_head(project))
    except (KeyError, TypeError, ValueError, OSError) as error:
        raise WorkerError("CONTROL_INVALID") from error


def last_json_line(lines: Iterable[str]) -> dict:
    """Select the last JSON line, tolerating ordinary launcher logs on either side."""
    missing = object()
    value = missing
    for line in lines:
        try:
            parsed = json.loads(line)
        except (ValueError, RecursionError):
            continue
        value = parsed
    if value is missing or not isinstance(value, dict):
        raise WorkerError("COMMAND_JSON_MISSING")
    return value


def accepted_report(report: dict, run_id: str, keys: list[str]) -> bool:
    """Require the authoritative completed report and a receipt for every registered task."""
    if not isinstance(report, dict) or report.get("runId") != run_id or report.get("status") != "completed":
        return False
    tasks = report.get("tasks")
    return (isinstance(tasks, list) and bool(keys) and len(tasks) == len(keys)
            and all(isinstance(row, dict) and isinstance(row.get("receipt"), dict) for row in tasks)
            and [row.get("key") for row in tasks] == keys)


def public_report(report: dict | None) -> dict | None:
    """Project state and receipts only; raw diagnostics and attempt payloads stay in logs."""
    if report is None:
        return None
    result = {key: report[key] for key in ("runId", "status", "head", "stopRequested", "paidCalls",
                                          "networkScope", "downstreamCharges") if key in report}
    reason = report.get("reason")
    result["reason"] = reason if reason is None or (isinstance(reason, str) and re.fullmatch(r"[A-Z0-9_]{1,120}", reason)) else "RUNTIME_REPORTED_FAILURE"
    result["tasks"] = [{key: row[key] for key in ("key", "taskId", "attemptId", "state", "attempts", "receipt") if key in row}
                       for row in report.get("tasks", []) if isinstance(row, dict)]
    return result


class Cancellation:
    """Latch cancellation. A nonblocking reader returns None for no data, b'' for EOF."""

    def __init__(self, reader: Callable[[], bytes | None] | None = None):
        self.reader = reader
        self.reason: str | None = None
        self.pending = b""

    def request(self, reason: str = "cancel") -> None:
        if self.reason is None:
            self.reason = reason

    def feed(self, data: bytes) -> None:
        if not data:
            self.request("eof")
            return
        self.pending += data
        while b"\n" in self.pending:
            line, self.pending = self.pending.split(b"\n", 1)
            if line.strip() == b"cancel":
                self.request()
        if len(self.pending) > 4096:
            self.request("stdin_invalid")

    def is_set(self) -> bool:
        if self.reader is not None and self.reason is None:
            # A noisy parent cannot starve process settlement or grow an unbounded line.
            for _ in range(16):
                try:
                    data = self.reader()
                except OSError:
                    self.request("stdin_closed")
                    break
                if data is None:
                    break
                self.feed(data)
                if self.reason is not None:
                    break
        return self.reason is not None


def stdin_reader(fd: int) -> Callable[[], bytes | None]:
    """Poll the parent's pipe without a thread blocked in Python's buffered stdin."""
    if os.name != "nt" or stat.S_ISREG(os.fstat(fd).st_mode):
        def read_posix() -> bytes | None:
            if os.name != "nt" and not select.select([fd], [], [], 0)[0]:
                return None
            return os.read(fd, 4096)
        return read_posix
    import ctypes
    from ctypes import wintypes
    import msvcrt

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    peek = kernel.PeekNamedPipe
    peek.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                     wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD]
    peek.restype = wintypes.BOOL
    handle = msvcrt.get_osfhandle(fd)

    def read_windows() -> bytes | None:
        available = wintypes.DWORD()
        if not peek(handle, None, 0, None, ctypes.byref(available), None):
            # Broken/disconnected pipes and invalid handles all mean the owner is gone.
            return b""
        return os.read(fd, min(available.value, 4096)) if available.value else None
    return read_windows


@dataclass(frozen=True)
class Limits:
    command: float = 60
    stop: float = 15
    settle: float = 10
    kill: float = 5
    poll: float = 0.05


def terminate_owned(process: subprocess.Popen, timeout: float, *, windows: bool | None = None,
                    log=None) -> None:
    """Bounded fallback for a child launched in its own group by Commands.

    Windows taskkill is issued only while this retained Popen handle is live,
    always with its exact PID and /T. Never target a stale PID or an image name.
    POSIX signals only the session/process group created for this child.
    """
    if process.poll() is not None:
        return
    if windows is None:
        windows = os.name == "nt"
    if windows:
        try:
            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                           stdin=subprocess.DEVNULL, stdout=log or subprocess.DEVNULL,
                           stderr=log or subprocess.DEVNULL, env=child_environment(), timeout=timeout,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (OSError, subprocess.SubprocessError) as error:
            # Do not kill the root alone: that would lose ownership of its descendants.
            raise WorkerError("PROCESS_TREE_STOP_FAILED") from error
    else:
        try:
            if os.getpgid(process.pid) != process.pid or process.pid == os.getpgrp():
                raise WorkerError("PROCESS_GROUP_NOT_OWNED")
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                pass  # SIGKILL below settles this owned group, including descendants.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass  # The complete owned group already exited after SIGTERM.
        except ProcessLookupError:
            pass  # The retained child exited between poll and signal.
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise WorkerError("PROCESS_UNSETTLED") from error


def exclusive_write(path: Path, data: bytes) -> None:
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def write_json(path: Path, value: dict) -> None:
    exclusive_write(path, (json.dumps(value, ensure_ascii=True, allow_nan=False) + "\n").encode("utf-8"))


@dataclass
class CommandResult:
    code: int
    value: dict | None
    timed_out: bool = False


class Commands:
    """Own every launched process and its files; no inherited stdin or ambient secrets."""

    def __init__(self, control: Control, directory: Path, node: str, cancellation: Cancellation,
                 emit: Callable[[dict], None], limits: Limits, launcher: Path):
        self.control, self.directory, self.node = control, directory, node
        self.cancellation, self.emit, self.limits = cancellation, emit, limits
        self.launcher = launcher
        self.launcher_sha = hashlib.sha256(launcher.read_bytes()).hexdigest()
        self.copy = directory / "runtime-control.json"
        self.logs = directory / "runtime-logs"
        self.children: list[subprocess.Popen] = []
        self.sequence = 0

    def initialize(self) -> None:
        try:
            self.control.public.directory(self.directory)
            for root in (self.control.public.DSH, Path(self.control.value["spec"]["project_root"]),
                         Path(self.control.value["runtime"])):
                if self.directory.is_relative_to(root) or root.is_relative_to(self.directory):
                    raise WorkerError("TASK_DIRECTORY_NOT_SEPARATE")
            if any((self.directory / name).exists() or (self.directory / name).is_symlink()
                   for name in ("home", "export", "runtime-logs", "runtime-control.json", "runtime-binding.json")):
                raise WorkerError("TASK_DIRECTORY_ALREADY_USED")
            write_json(self.directory / "runtime-binding.json", {
                "schema": "hippocampus-workbench-task/v1", "controlSource": str(self.control.path),
                "controlSha256": self.control.sha256, "controlCopy": str(self.copy),
                "dsh": str(self.control.public.DSH), "dshHead": self.control.dsh_head, "dshBase": self.control.public.PIN,
                "projectHead": self.control.project_head, "launcherSha256": self.launcher_sha,
            })
            exclusive_write(self.copy, self.control.raw)
            self.logs.mkdir(mode=0o700)
        except (OSError, ValueError) as error:
            raise WorkerError("TASK_DIRECTORY_INVALID_OR_USED") from error

    def invoke(self, action: str, *identity: str, on_cancel: Callable[[], None] | None = None,
               ignore_cancel: bool = False, defer_cancel: bool = False, timeout: float | None = None) -> CommandResult:
        if action not in {"doctor", "prepare", "run", "stop", "report", "export"}:
            raise WorkerError("COMMAND_NOT_ALLOWED")
        if not ignore_cancel and self.cancellation.is_set():
            raise Cancelled()
        self.control.public.plain_leaf(self.copy)
        if self.copy.stat().st_nlink != 1 or self.copy.stat().st_size > 100_000:
            raise WorkerError("CONTROL_CHANGED")
        if hashlib.sha256(self.copy.read_bytes()).hexdigest() != self.control.sha256:
            raise WorkerError("CONTROL_CHANGED")
        if hashlib.sha256(self.launcher.read_bytes()).hexdigest() != self.launcher_sha:
            raise WorkerError("LAUNCHER_CHANGED")
        self.emit({"type": "progress", "stage": action})
        if not ignore_cancel and self.cancellation.is_set():
            raise Cancelled()
        self.sequence += 1
        stem = f"{self.sequence:03d}-{action}"
        stdout_path, stderr_path = self.logs / (stem + ".stdout.log"), self.logs / (stem + ".stderr.log")
        revision = ["--revision", self.control.dsh_head] if self.launcher == REGISTERED_CLI else []
        argv = [self.control.value["python"], "-I", "-B", str(self.launcher), *revision, "--home", str(self.directory / "home"),
                "--node", self.node, action, str(self.copy), *identity]
        with os.fdopen(os.open(stdout_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stdout, \
                os.fdopen(os.open(stderr_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stderr:
            process = subprocess.Popen(
                argv, cwd=self.directory, env=child_environment(), stdin=subprocess.DEVNULL,
                stdout=stdout, stderr=stderr, close_fds=True, start_new_session=os.name != "nt",
                creationflags=(subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW) if os.name == "nt" else 0,
            )
            self.children.append(process)
            deadline = None if action == "run" else time.monotonic() + (self.limits.command if timeout is None else timeout)
            cancel_deadline = None
            timed_out = False
            try:
                while process.poll() is None:
                    if not ignore_cancel and not defer_cancel and cancel_deadline is None and self.cancellation.is_set():
                        if on_cancel is not None:
                            on_cancel()
                        cancel_deadline = time.monotonic() + self.limits.settle
                    now = time.monotonic()
                    if deadline is not None and now >= deadline:
                        timed_out = True
                        if on_cancel is not None and cancel_deadline is None:
                            on_cancel()
                        terminate_owned(process, self.limits.kill, log=stderr)
                        break
                    if cancel_deadline is not None and now >= cancel_deadline:
                        terminate_owned(process, self.limits.kill, log=stderr)
                        break
                    time.sleep(self.limits.poll)
            finally:
                if process.poll() is None:
                    terminate_owned(process, self.limits.kill, log=stderr)
            code = process.wait(timeout=self.limits.kill)
        try:
            with stdout_path.open(encoding="utf-8", errors="replace") as output:
                value = last_json_line(output)
        except WorkerError:
            value = None  # The caller still needs exit status and any prepared identity.
        self.emit({"type": "progress", "stage": action, "exitCode": code, "timedOut": timed_out})
        return CommandResult(code, value, timed_out)

    def settle(self) -> None:
        for process in self.children:
            if process.poll() is None:
                terminate_owned(process, self.limits.kill)


class RuntimeWorker:
    """Drive one registration. Internal launcher/limits injection is for offline tests only."""

    def __init__(self, control: Control, directory: Path, node: str, cancellation: Cancellation,
                 emit: Callable[[dict], None], *, launcher: Path = REGISTERED_CLI, limits: Limits = Limits()):
        self.control, self.cancellation, self.emit = control, cancellation, emit
        self.commands = Commands(control, directory, node, cancellation, emit, limits, launcher)
        self.run_id: str | None = None
        self.report: dict | None = None
        self.report_after_stop = False
        self.stop_attempted = False
        self.error: str | None = None
        self.export_directory: str | None = None

    def stop(self) -> None:
        if self.run_id is None or self.stop_attempted:
            return
        self.stop_attempted = True
        try:
            stopped = self.commands.invoke("stop", self.run_id, ignore_cancel=True, timeout=self.commands.limits.stop)
            if (stopped.code != 0 or stopped.timed_out or stopped.value is None
                    or stopped.value.get("runId") != self.run_id or stopped.value.get("stopRequested") is not True):
                self.error = "DURABLE_STOP_NOT_CONFIRMED"
        except Exception:
            self.error = "DURABLE_STOP_FAILED"

    def get_report(self) -> None:
        result = self.commands.invoke("report", self.run_id, ignore_cancel=True)
        if (result.code != 0 or result.timed_out or not result.value or result.value.get("runId") != self.run_id
                or not isinstance(result.value.get("status"), str) or not isinstance(result.value.get("tasks"), list)
                or any(not isinstance(row, dict) for row in result.value["tasks"])):
            raise WorkerError("REPORT_FAILED")
        self.report = result.value
        self.report_after_stop = self.stop_attempted

    def execute(self) -> dict:
        try:
            if self.cancellation.is_set():
                raise Cancelled()
            self.commands.initialize()
            doctor = self.commands.invoke("doctor")
            if self.cancellation.is_set():
                raise Cancelled()
            if doctor.code != 0 or doctor.timed_out or not doctor.value or doctor.value.get("status") != "ready":
                raise WorkerError("DOCTOR_FAILED")
            # A prepare must settle even after EOF: its ID is needed by the public stop CLI.
            prepared = self.commands.invoke("prepare", defer_cancel=True)
            run_id = prepared.value.get("runId") if prepared.value else None
            if not isinstance(run_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}", run_id):
                raise WorkerError("PREPARE_OUTCOME_UNKNOWN")
            self.run_id = run_id
            write_json(self.commands.directory / "runtime-prepared.json", {
                "runId": run_id, "controlSha256": self.control.sha256,
            })
            self.emit({"type": "prepared", "runId": run_id})
            if self.cancellation.is_set():
                raise Cancelled()
            if prepared.code != 0 or prepared.timed_out:
                raise WorkerError("PREPARE_FAILED")
            run = self.commands.invoke("run", run_id, on_cancel=self.stop)
            if self.cancellation.is_set():
                raise Cancelled()
            if run.code != 0 or run.timed_out:
                raise WorkerError("RUN_FAILED")
        except Cancelled:
            pass  # The terminal result reports cancellation independently of cleanup errors.
        except WorkerError as error:
            self.error = str(error)
        except Exception:
            self.error = "WORKER_FAILED"

        if self.run_id is not None and (self.cancellation.is_set() or self.error is not None):
            self.stop()
        try:
            self.commands.settle()
            if self.run_id is not None:
                self.get_report()
                if self.cancellation.is_set():
                    if not self.stop_attempted:
                        self.stop()
                        self.get_report()
                elif self.error is None:
                    if not accepted_report(self.report, self.run_id, self.control.keys):
                        raise WorkerError("RUN_NOT_ACCEPTED")
                    target = self.commands.directory / "export"
                    exported = self.commands.invoke("export", self.run_id, str(target), on_cancel=self.stop)
                    if exported.code != 0 or exported.timed_out or exported.value is None or not target.is_dir():
                        raise WorkerError("EXPORT_FAILED")
                    if not self.cancellation.is_set():
                        self.export_directory = str(target)
        except Cancelled:
            pass  # Cancellation between report and export must never start an export.
        except WorkerError as error:
            self.error = self.error or str(error)
        except Exception:
            self.error = self.error or "REPORT_OR_EXPORT_FAILED"
        finally:
            # This is the terminal cancellation checkpoint. Do not observe a new
            # cancellation after cleanup and label it stopped without a durable stop.
            cancelled = self.cancellation.is_set()
            if cancelled and self.run_id is not None:
                self.stop()
                if not self.report_after_stop:
                    try:
                        self.get_report()
                    except Exception:
                        self.error = self.error or "REPORT_FAILED"
            try:
                self.commands.settle()
            except WorkerError as error:
                self.error = str(error)

        return {
            "type": "result", "ok": self.error is None and not cancelled and self.export_directory is not None,
            "cancelled": cancelled, "runId": self.run_id, "report": public_report(self.report),
            "exportDirectory": self.export_directory if not cancelled else None, "error": self.error,
        }


def emit_json(value: dict) -> None:
    print(json.dumps(value, ensure_ascii=True, allow_nan=False), flush=True)


def empty_result(error: str | None, cancelled: bool = False) -> dict:
    return {"type": "result", "ok": False, "cancelled": cancelled, "runId": None,
            "report": None, "exportDirectory": None, "error": error}


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise WorkerError("ARGUMENTS_INVALID")


def main(argv: list[str] | None = None) -> int:
    cancellation = Cancellation()

    def emit(value: dict) -> None:
        try:
            emit_json(value)
        except (OSError, ValueError):
            cancellation.request("stdout_closed")

    try:
        parser = ArgumentParser(description=__doc__)
        mode = parser.add_mutually_exclusive_group(required=True)
        mode.add_argument("--inspect", type=Path)
        mode.add_argument("--control", type=Path)
        parser.add_argument("--directory", type=Path)
        parser.add_argument("--node")
        args = parser.parse_args(argv)
        if args.inspect is not None:
            if args.directory is not None or args.node is not None:
                raise WorkerError("ARGUMENTS_INVALID")
            emit(read_control(args.inspect).metadata())
            return 0
        if args.directory is None or not args.directory.is_absolute() or not args.node:
            raise WorkerError("ARGUMENTS_INVALID")
        cancellation.reader = stdin_reader(sys.stdin.fileno())
        if cancellation.is_set():
            emit(empty_result(None, cancelled=True))
            return 130
        control = read_control(args.control)
        node = shutil.which(args.node)
        if node is None:
            raise WorkerError("NODE_NOT_FOUND")
        worker = RuntimeWorker(control, args.directory, node, cancellation, emit)
        result = worker.execute()
    except WorkerError as error:
        result = empty_result(str(error), cancellation.is_set())
    except Exception:
        result = empty_result("WORKER_FAILED", cancellation.is_set())
    emit(result)
    return 0 if result["ok"] else 130 if result["cancelled"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
