"""Drain each launcher child into two bounded, profile-owned diagnostic files."""
from __future__ import annotations

import os
from pathlib import Path
import stat
import sys
import threading


LOG_LIMIT = 1024 * 1024
MARKER = b"hippo-launcher-diagnostics/v1\n"


def diagnostic_root(home):
    """Claim a dedicated directory under the already-locked profile; preserve legacy log paths."""
    root = home / "launcher-logs"
    root.mkdir(exist_ok=True)
    if root.resolve(strict=True) != root or root.stat().st_dev != home.stat().st_dev:
        raise ValueError("Redirected launcher diagnostics directory")
    marker = root / ".hippo-diagnostics"
    if not any(root.iterdir()):
        with marker.open("xb") as stream:
            stream.write(MARKER)
            stream.flush()
            os.fsync(stream.fileno())
    info = marker.lstat()
    if (marker.resolve(strict=True) != marker or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_size != len(MARKER) or marker.read_bytes() != MARKER):
        raise ValueError("Unrecognized launcher diagnostics directory")
    return root


def _existing(file, limit):
    try:
        info = file.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or file.resolve(strict=True) != file or info.st_nlink != 1
            or info.st_dev != file.parent.stat().st_dev or info.st_size > limit):
        raise ValueError(f"Unexpected launcher diagnostic file: {file}")
    return info


def copy_diagnostics(source, path: Path, limit=LOG_LIMIT):
    previous = path.with_suffix(".previous.log")
    current = _existing(path, limit)
    output = path.open("ab" if current is not None else "xb", buffering=0)
    try:
        if current is not None and not os.path.samestat(current, os.fstat(output.fileno())):
            raise ValueError("Launcher diagnostic file changed")
        size = output.tell()
        read = getattr(source, "read1", source.read)
        while chunk := read(64 * 1024):
            pending = memoryview(chunk)
            while pending:
                if size == limit:
                    _existing(previous, limit)
                    source_info = _existing(path, limit)
                    if source_info is None or not os.path.samestat(source_info, os.fstat(output.fileno())):
                        raise ValueError("Launcher diagnostic file changed")
                    output.close()
                    os.replace(path, previous)
                    output = path.open("xb", buffering=0)
                    size = 0
                written = output.write(pending[:limit-size])
                if not written:
                    raise OSError("Launcher diagnostic write made no progress")
                size += written
                pending = pending[written:]
    finally:
        output.close()


def follow_output(child, path, stack, available=True):
    """Keep draining a failed or full diagnostic sink so the child can finish its durable work."""
    def pump():
        with child.stdout as stream:
            if available:
                try:
                    copy_diagnostics(stream, path)
                    return
                except (OSError, ValueError) as error:
                    print(f"Hippo diagnostics: {error}", file=sys.stderr, flush=True)
            try:
                while stream.read(64 * 1024):
                    pass
            except OSError:
                pass

    worker = threading.Thread(target=pump, daemon=True, name="hippo-" + path.name)
    worker.start()
    stack.callback(worker.join, 2)
