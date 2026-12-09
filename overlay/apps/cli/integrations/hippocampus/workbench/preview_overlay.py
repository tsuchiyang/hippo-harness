"""Read and lease a bounded Hippo development preview backed by an installed carrier."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile

WORKBENCH = Path("apps/cli/integrations/hippocampus/workbench")
INDEX = "preview.json"
MARKER = "hippo-preview-build.json"
FORMAT = "hippo-preview/v1"
LIMIT = 16 * 1024 * 1024


class RecoveryPinError(ValueError):
    """The referenced generation must remain available to an unfinished profile."""


def encode(value):
    return (json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":")) + "\n").encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(path):
    info = path.lstat()
    if path.resolve(strict=True) != path or not path.is_file() or info.st_nlink != 1:
        raise ValueError(f"Expected an independent preview file: {path}")
    return path


def atomic_file(path, data):
    stream = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    temporary = Path(stream.name)
    try:
        with stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        if os.name != "nt":
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    finally:
        temporary.unlink(missing_ok=True)


def initialize(root):
    if root != root.resolve():
        raise ValueError("Choose a local preview directory without redirected ancestors")
    if root.exists():
        regular(root / "preview-lock.sqlite")
        return
    root.mkdir(parents=True)
    with contextlib.closing(sqlite3.connect(root / "preview-lock.sqlite")) as db:
        db.execute("CREATE TABLE owner(format TEXT PRIMARY KEY)")
        db.execute("INSERT INTO owner VALUES(?)", (FORMAT,))
        db.commit()


@contextlib.contextmanager
def lease(root, *, writer=False):
    """An OS-backed SQLite lock covers all readers through exit and all publication/cleanup."""
    file = regular(root / "preview-lock.sqlite")
    with contextlib.closing(sqlite3.connect(file.as_uri() + "?mode=rw", uri=True, timeout=0.15)) as db:
        try:
            db.execute("BEGIN EXCLUSIVE" if writer else "BEGIN")
            if db.execute("SELECT format FROM owner").fetchone() != (FORMAT,):
                raise ValueError("Unrecognized preview directory")
        except sqlite3.OperationalError as exc:
            raise ValueError("This preview is open or another build is publishing; the installed Hippo is independent") from exc
        try:
            yield
        finally:
            db.rollback()


def build_path(root, build):
    if not isinstance(build, str) or not re.fullmatch(r"[0-9a-f]{64}", build):
        raise ValueError("Invalid preview identity")
    return root / ("g-" + build)


def build_record(generation):
    data = regular(generation / MARKER).read_bytes()
    if build_path(generation.parent, digest(data)) != generation:
        raise ValueError("Preview manifest identity differs from the generation")
    return json.loads(data)


def verify_assets(generation, record, *, allow_missing=False):
    """Check every registered file and reject unexpected, redirected or cross-volume content."""
    if not generation.exists() and allow_missing:
        return []
    device = generation.parent.stat().st_dev
    if generation != generation.resolve(strict=True) or generation.stat().st_dev != device:
        raise ValueError("Redirected preview generation")
    expected = {**record["files"], MARKER: digest(encode(record))}
    names = set()
    dirs = {p for name in expected for p in (generation / name).parents if p.is_relative_to(generation)}
    total = 0
    paths = []
    def fail_walk(error):
        raise error

    for root, subdirs, files in os.walk(generation, followlinks=False, onerror=fail_walk):
        for child in subdirs:
            folder = Path(root) / child
            if folder not in dirs or folder != folder.resolve(strict=True) or folder.stat().st_dev != device:
                raise ValueError(f"Unexpected preview directory: {folder}")
        for child in files:
            path = Path(root) / child
            name = path.relative_to(generation).as_posix()
            if name not in expected or regular(path).stat().st_dev != device:
                raise ValueError(f"Unregistered preview file: {name}")
            total += path.stat().st_size
            if total > LIMIT or digest(path.read_bytes()) != expected[name]:
                raise ValueError(f"Preview content changed: {name}")
            names.add(name)
            paths.append(path)
    if not allow_missing and names != expected.keys():
        raise ValueError("Preview generation is incomplete")
    return paths


def pin(root, generation, home):
    refs = root / "references"
    refs.mkdir(exist_ok=True)
    if refs.resolve() != refs:
        raise ValueError("Redirected preview references")
    identity = {"generation": generation.name, "home": str(home)}
    file = refs / (digest(encode(identity)) + ".json")
    if not file.exists():
        atomic_file(file, encode(identity))
    return file


def release_pin(home, file):
    if not needs_recovery(home):
        file.unlink(missing_ok=True)


def needs_recovery(home):
    """Check persisted tasks after taking the build lease. Ambiguous profiles keep their pin."""
    if not home.exists():
        return True
    if home.resolve() != home or not (home / ".hippo-workbench").is_file():
        return True
    workspaces = home / "workspaces"
    homes = [home, *(workspaces.iterdir() if workspaces.is_dir() else [])]
    for profile in homes:
        if profile.resolve() != profile:
            return True
        file = profile / "workbench.sqlite"
        if not file.exists():
            continue
        with contextlib.closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=.2)) as db:
            row = db.execute("SELECT body FROM state WHERE id=1").fetchone()
            if not row:
                return True
            for task in json.loads(row[0])["tasks"]:
                runtime = task.get("runtime") or {}
                if (task.get("state") not in ("completed", "failed", "canceled")
                        or any(o.get("status") in ("issued", "unknown") for o in runtime.get("operations", ()))
                        or any(j.get("status") in ("running", "unknown") for j in runtime.get("jobs", ()))
                        or any(o.get("phase") in ("ADMITTED", "EXECUTING", "UNKNOWN") for o in runtime.get("toolOperations", ()))
                        or any(c.get("state") != "observed" for c in runtime.get("charges", ()))):
                    return True
    return (home / "maintenance/handoff.json").exists()


def removable_refs(root, generation):
    refs = []
    for file in (root / "references").glob("*.json"):
        data = regular(file).read_bytes()
        item = json.loads(data)
        if file.stem != digest(data):
            raise ValueError("Preview reference contents changed")
        if item["generation"] == generation.name:
            if needs_recovery(Path(item["home"])):
                raise RecoveryPinError(f"Preview retained for an unfinished or unreconciled profile: {item['home']}")
            refs.append(file)
    return refs


def prune(root, record):
    generation = build_path(root, digest(encode(record)))
    refs = removable_refs(root, generation)
    paths = verify_assets(generation, record, allow_missing=True)
    for path in paths:
        path.unlink()
    if generation.exists():
        for folder, _, _ in os.walk(generation, topdown=False):
            Path(folder).rmdir()
    for file in refs:
        file.unlink()


def run(root, args):
    with lease(root):
        index = json.loads(regular(root / INDEX).read_bytes())
        generation = build_path(root, index["current"])
        record = build_record(generation)
        python = Path(record["carrier"]) / "python/python.exe"
        command = [str(python), "-I", "-B", str(generation / "app" / WORKBENCH / "launch.py"), *args]
        return subprocess.call(command)


if __name__ == "__main__":
    try:
        sys.exit(run(Path(__file__).resolve().parent, sys.argv[1:]))
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as exc:
        print(f"Hippo preview: {exc}", file=sys.stderr)
        sys.exit(1)
