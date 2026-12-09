"""Launch an ordinary registered desktop task against its recorded Hippo revision."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

# Isolated Python omits the script directory from imports.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from runtime_worker import WorkerError, read_control
from installation import release_at


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, required=True)
    parser.add_argument("--node", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("action", choices=["doctor", "prepare", "run", "stop", "report", "export"])
    parser.add_argument("control", type=Path)
    parser.add_argument("identity", nargs="*")
    args = parser.parse_args()
    control = read_control(args.control)
    if control.dsh_head != args.revision:
        raise WorkerError("DSH_REVISION_MISMATCH")
    expected = 0 if args.action in {"doctor", "prepare"} else 2 if args.action == "export" else 1
    if len(args.identity) != expected:
        raise WorkerError("ARGUMENTS_INVALID")
    public = control.public
    if release_at(public.DSH):
        cli = [args.node, str(public.DSH / "apps/cli/lib/bin.js")]
    else:
        loader = (public.DSH / "node_modules/tsx/dist/esm/index.mjs").resolve(strict=True)
        cli = [args.node, "--import", loader.as_uri(), str(public.DSH / "apps/cli/src/bin.ts")]
    if args.action == "doctor":
        version = subprocess.check_output([*cli, "--version"], cwd=public.DSH, text=True).strip()
        print(json.dumps({"status": "ready", "cli": version, "dsh": control.dsh_head, "dshBase": public.PIN,
                          "providerConnected": False}))
        return 0
    cwd = public.private_home(args.home, Path(control.value["spec"]["project_root"]))
    env = public.environment(args.home, control.value["window"], None)
    return subprocess.call([*cli, "--profile", "hippocampus", "--patch", str(public.HERE / "profile.patch.yml"),
                            args.action, str(control.path), *args.identity], cwd=cwd, env=env)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (WorkerError, ValueError, OSError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2)
