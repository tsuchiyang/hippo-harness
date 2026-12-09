"""Launch the Hippocampus Harness profile without opening the normal DSH home."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
DSH = HERE.parents[3]
PIN = "2e39e70496aa02986ca6a820c5d497e816b69d7e"
COMMANDS = ("doctor", "prepare", "run", "resume", "status", "report", "stop", "export")
MANIFEST = '{"name":"hippocampus-harness-profile","private":true,"dsh":{"profile":{"bundles":[]}}}\n'
EMPTY_LAYER = "[]\n"
HOME_MARKER = 'hippocampus-harness/home-v1\n'
CONTROL_SCHEMA = "hippocampus-harness/v2"


def inside(path: Path, root: Path) -> bool:
    return path.is_relative_to(root) and path != root


def plain_leaf(path: Path) -> None:
    detail = path.lstat()
    attributes = getattr(detail, "st_file_attributes", 0)
    if path.is_symlink() or attributes & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400):
        raise ValueError(f"Redirected path: {path}")


def directory(path: Path, *, create: bool = False) -> Path:
    if not path.is_absolute():
        raise ValueError(f"Absolute directory required: {path}")
    if not path.exists() and create:
        if path.parent.resolve(strict=True) != path.parent:
            raise ValueError(f"Noncanonical parent: {path.parent}")
        path.mkdir()
    plain_leaf(path)
    if not path.is_dir() or path.resolve(strict=True) != path:
        raise ValueError(f"Noncanonical directory: {path}")
    return path


def pinned_file(path: Path, expected: str) -> None:
    raw = expected.encode("utf-8")
    if not path.exists():
        with path.open("xb") as stream:
            stream.write(raw)
    plain_leaf(path)
    if not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_size != len(raw) or path.read_bytes() != raw:
        raise ValueError(f"Unexpected profile content: {path}")


def private_home(home: Path, project: Path) -> Path:
    if (home == project or inside(home, project) or inside(project, home)
            or home == DSH or inside(DSH, home) or inside(home, DSH)):
        raise ValueError("Use a separate Harness home outside the project and DSH checkout")
    home = directory(home, create=True)
    marker = home / "hippocampus-home"
    if not marker.exists() and any(home.iterdir()):
        raise ValueError("Existing nonempty directory is not an owned Hippocampus home")
    pinned_file(marker, HOME_MARKER)
    profiles = directory(home / "profiles", create=True)
    profile = directory(profiles / "hippocampus", create=True)
    launch = directory(home / "launch", create=True)
    directory(home / "sessions", create=True)
    pinned_file(home / "cordis.patch.yml", EMPTY_LAYER)
    pinned_file(profile / "cordis.patch.yml", EMPTY_LAYER)
    pinned_file(profile / "package.json", MANIFEST)
    if (home / ".env").exists() or any(launch.iterdir()) or (profile / "node_modules").exists():
        raise ValueError("Unexpected environment or plug-in files in the isolated Harness home")
    return launch


def read_control(path: Path) -> dict:
    plain_leaf(path)
    if not path.is_file() or path.stat().st_size > 100_000:
        raise ValueError("Control must be a bounded JSON file")
    value = json.loads(path.read_bytes())
    if (not isinstance(value, dict) or value.get("schema") != CONTROL_SCHEMA
            or value["provider"]["kind"] != "loopback-chat" or "scenario" in value):
        raise ValueError("The product profile requires a loopback-chat v2 control file")
    provider = value["provider"]
    origin = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})", provider["origin"])
    if (set(provider) != {"kind", "origin", "model", "timeoutSeconds"} or not origin or int(origin[1]) > 65535
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}", provider["model"])
            or type(provider["timeoutSeconds"]) is not int or not 1 <= provider["timeoutSeconds"] <= 600):
        raise ValueError("Only a literal, credential-free localhost Chat endpoint is permitted")
    return value


def environment(home: Path, window: dict, experiment=None) -> dict:
    retained = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "TEMP", "TMP",
                "PROGRAMFILES", "PROGRAMDATA", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA"}
    env = {key: value for key, value in os.environ.items() if key.upper() in retained}
    env.update({"DSH_HOME": str(home), "DSH_TELEMETRY_DISABLED": "1", "PYTHONUTF8": "1",
                "TSX_TSCONFIG_PATH": str(DSH / "tsconfig.json"), "HPC_WINDOW_POLICY": window["policy"],
                "HPC_OFFLINE_COMPACTION_RATIO": str(window["compactionRatio"])})
    if experiment:
        if experiment.get("kind") != "abc/v1" or experiment.get("arm") not in {"A", "B", "C"}:
            raise ValueError("Invalid registered ABC protocol")
        env["HPC_ABC_ARM"] = experiment["arm"]
    return env


def main() -> int:
    parser = argparse.ArgumentParser(prog="hippocampus-harness", description=__doc__)
    parser.add_argument("--home", type=Path, required=True, help="Absolute path to a separate, dedicated state directory")
    parser.add_argument("--node", default=shutil.which("node"), help="Node.js 24 executable")
    parser.add_argument("action", choices=COMMANDS)
    parser.add_argument("control", type=Path)
    parser.add_argument("identity", nargs="*")
    options = parser.parse_args()
    try:
        expected = 0 if options.action in {"doctor", "prepare"} else 2 if options.action == "export" else 1
        if len(options.identity) != expected:
            raise ValueError("Expected a run ID, plus a new absolute output directory only for export")
        control_path = options.control.absolute()
        control = read_control(control_path)
        project = directory(Path(control["spec"]["project_root"]))
        runtime = directory(Path(control["runtime"]))
        python = Path(control["python"])
        if not options.node or not python.is_absolute() or not python.is_file() or not (runtime / "src/codex_memory").is_dir():
            raise ValueError("Select Node and an existing Python executable plus Runtime source checkout")
        commit = subprocess.check_output(["git", "-C", str(DSH), "rev-parse", "HEAD"], text=True).strip()
        if subprocess.run(["git", "-C", str(DSH), "merge-base", "--is-ancestor", PIN, commit]).returncode:
            raise ValueError("DSH source is not the registered revision")
        subprocess.run(["git", "-C", str(project), "rev-parse", "--verify", "HEAD"], check=True, stdout=subprocess.DEVNULL)
        loader = (DSH / "node_modules/tsx/dist/esm/index.mjs").resolve(strict=True).as_uri()
        argv = [options.node, "--import", loader, str(DSH / "apps/cli/src/bin.ts")]
        if options.action == "doctor":
            panel = {"status": "ready", "dsh": commit,
                     "cli": subprocess.check_output([*argv, "--version"], cwd=DSH, text=True).strip(),
                     "node": subprocess.check_output([options.node, "--version"], text=True).strip(),
                     "runtime": str(runtime), "project": str(project),
                     "mode": "loopback-chat", "providerConnected": False}
            print(json.dumps(panel, ensure_ascii=True))
            return 0
        launch = private_home(options.home, project)
        env = environment(options.home, control["window"], control.get("experiment"))
        return subprocess.call([*argv, "--profile", "hippocampus", "--patch", str(HERE / "profile.patch.yml"),
                                options.action, str(control_path), *options.identity], cwd=launch, env=env)
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError) as error:
        print(f"hippocampus-harness: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
