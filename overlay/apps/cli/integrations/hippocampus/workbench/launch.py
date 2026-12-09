"""Start Hippo's DSH profile and its isolated Electron window. No model requests at startup."""
from __future__ import annotations
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import threading
import sys
import time
import urllib.request

HERE = Path(__file__).resolve().parent
DSH = HERE.parents[4]
sys.path.insert(0, str(HERE))
from installation import COGNITIVE_WHEEL, PIN, PRODUCT_PROFILE, release_at
from launcher_logs import diagnostic_root, follow_output


def clean_env() -> dict[str, str]:
    keep = {"path", "pathext", "systemroot", "windir", "comspec", "temp", "tmp", "localappdata", "appdata", "userprofile", "homedrive", "homepath", "programfiles", "programfiles(x86)", "programdata", "number_of_processors", "processor_architecture", "lang"}
    return {key: value for key, value in os.environ.items() if key.lower() in keep}


def canonical(path: Path) -> Path:
    value = path.absolute()
    if value.is_symlink() or value.resolve() != value:
        raise ValueError("Redirected paths are not supported")
    return value


def owned_home(path: Path) -> Path:
    home = canonical(path)
    if home == DSH or home.is_relative_to(DSH) or DSH.is_relative_to(home):
        raise ValueError("Select a separate Hippo state home outside the source checkout")
    marker = home / ".hippo-workbench"
    if home.exists() and not marker.exists() and any(home.iterdir()):
        raise ValueError("Refusing an existing non-Hippo directory")
    home.mkdir(parents=True, exist_ok=True)
    if marker.exists() and marker.read_text() != "hippo-workbench/v1\n":
        raise ValueError("Incompatible Hippo home")
    if not marker.exists():
        marker.write_text("hippo-workbench/v1\n", encoding="utf-8")
    return home


def acquire_lock(home: Path):
    stream = (home / "instance.lock").open("a+b")
    stream.seek(0)
    if not stream.read(1):
        stream.write(b"1")
        stream.flush()
    stream.seek(0)
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        stream.close()
        raise ValueError("This Hippo home is already open") from None
    return stream


def post(origin: str, token: str, body: dict, timeout=60):
    request = urllib.request.Request(origin + "/api", data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "X-Hippo-Token": token})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=timeout) as reply:
        return json.load(reply)


def main() -> int:
    with ExitStack() as leases:
        preview = None
        if (DSH.parent / "hippo-preview-build.json").is_file():
            from preview_overlay import build_record, lease, verify_assets
            leases.enter_context(lease(DSH.parent.parent))
            preview = build_record(DSH.parent)
            verify_assets(DSH.parent, preview)
        return start(leases, preview)


def start(leases, preview) -> int:
    install = Path(preview["carrier"]) if preview else DSH.parent
    carrier_app = install / "app" if preview else DSH
    release = release_at(carrier_app)
    if preview:
        if (not release or release["revision"] != preview["carrierRevision"]
                or hashlib.sha256((carrier_app / "hippo-release.json").read_bytes()).hexdigest() != preview["carrierManifest"]):
            raise ValueError("The carrier differs from the version used to build this preview")
        release = {**release, "revision": preview["revision"], "version": preview["version"]}
    parser = argparse.ArgumentParser(description=__doc__)
    source_binding = None
    if release is None:
        from source_runtime import read_binding
        source_binding = read_binding()
    use_cognition = (release is not None and "cognitiveRuntime" in release) or source_binding is not None
    profile_name = (PRODUCT_PROFILE if release and release["format"] == 4 else "workbench-preview-7" if use_cognition else
                    "workbench-w3-startup-fast" if release and release["format"] == 3 else "workbench")
    if source_binding:
        profile_name = "workbench-source"
    normal_home = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "HippocampusHarness" / profile_name
    output = DSH.parent.parent
    default_home = output.with_name(output.name + "-profile") if preview else normal_home
    parser.add_argument("--home", type=Path, default=default_home)
    default_runtime = Path(source_binding["runtime"]) if source_binding else install / ("runtime" if release else "hippocampus-runtime")
    parser.add_argument("--runtime", type=Path, default=default_runtime)
    parser.add_argument("--python", type=Path, default=install / "python/python.exe" if release else None)
    parser.add_argument("--node", default=str(install / "bin/node.exe") if release else shutil.which("node"))
    parser.add_argument("--backend-only", action="store_true", help="Keep the DSH profile running without an Electron window")
    parser.add_argument("--workspace-child", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--allow-model-connections", action="store_true", help="Permit explicitly submitted non-fixture loopback tasks; the service may charge money")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--operation-origin", help="Optional local operation service with lookup by client ID")
    parser.add_argument("--plugin-patch", action="append", type=Path, default=[], help="Add a native DSH plugin overlay after the workbench profile")
    parser.add_argument("--tool-binding", choices=("legacy", "h3", "rollback"), default=os.environ.get("HIPPO_TOOL_BINDING", "h3" if use_cognition else "legacy"), help=argparse.SUPPRESS)
    parser.add_argument("--request-binding", choices=("legacy", "h2", "rollback"), default=os.environ.get("HIPPO_REQUEST_BINDING", "h2" if use_cognition else "legacy"), help=argparse.SUPPRESS)
    parser.add_argument("--window-binding", choices=("legacy", "h1", "rollback"), default=os.environ.get("HIPPO_WINDOW_BINDING", "h1" if use_cognition else "legacy"), help=argparse.SUPPRESS)
    parser.add_argument("--window-bytes", type=int, default=96000, help="Tool history trim threshold in bytes when automatic handoff is disabled")
    args = parser.parse_args()
    runtime = canonical(args.runtime)
    python = canonical(args.python or runtime / ".venv/Scripts/python.exe")
    if not python.is_file() or not (runtime / "src/codex_memory").is_dir() or not args.node:
        raise ValueError("Select the existing Runtime checkout, Python and Node 24")
    revision = release["revision"] if release else subprocess.check_output(["git", "-C", str(DSH), "rev-parse", "HEAD"], text=True).strip()
    identity = subprocess.check_output([str(python), "-I", "-B", str(HERE / "runtime_context.py"), "--identity"],
                                       text=True, timeout=10).strip()
    cognitive_wheel = None
    if use_cognition:
        if source_binding:
            if runtime != Path(source_binding["runtime"]):
                raise ValueError("Selected Runtime differs from the source wheel binding")
            cognitive_wheel = canonical(Path(source_binding["wheel"]))
            cognitive_identity = source_binding["identity"]
        else:
            cognitive_wheel = canonical(carrier_app / COGNITIVE_WHEEL)
            cognitive_identity = release["cognitiveRuntime"]
        with cognitive_wheel.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != cognitive_identity["sha256"]:
                raise ValueError("Cognitive Runtime wheel checksum mismatch")
        identity = json.dumps({**json.loads(identity), "cognitive": cognitive_identity})
    if not release and subprocess.run(["git", "-C", str(DSH), "merge-base", "--is-ancestor", PIN, revision]).returncode:
        raise ValueError("The Hippo checkout does not descend from the registered DSH release")
    if preview and any(args.home.resolve().is_relative_to(p) or p.is_relative_to(args.home.resolve())
                       for p in (install, output, normal_home.resolve())):
        raise ValueError("Choose a separate profile outside the installed, preview and normal product directories")
    home = owned_home(args.home)
    lock = acquire_lock(home)
    leases.callback(lock.close)
    if preview:
        from preview_overlay import pin, release_pin
        pin_file = pin(output, DSH.parent, home)
        leases.callback(release_pin, home, pin_file)
    dsh_home = home / "dsh"
    profile = dsh_home / "profiles/hippo-workbench"
    profile.mkdir(parents=True, exist_ok=True)
    # Preserve installed dependencies, third-party bundles and all user settings on upgrade.
    target = profile / "package.json"
    manifest = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {"name": "hippo-workbench-profile", "private": True}
    settings = manifest.setdefault("dsh", {}).setdefault("profile", {})
    native = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
    bundles = native + [item for item in settings.get("bundles", []) if item not in native]
    if settings.get("bundles") != bundles:
        settings["bundles"] = bundles
        pending = target.with_suffix(".tmp")
        pending.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        pending.replace(target)
    patch = profile / "cordis.patch.yml"
    if not patch.exists():
        patch.write_text("[]\n", encoding="utf-8")
    token = os.environ.get("HIPPO_DESKTOP_TOKEN") or secrets.token_hex(32)
    if len(token) != 64 or any(c not in '0123456789abcdef' for c in token):
        raise ValueError("HIPPO_DESKTOP_TOKEN must contain 64 random lowercase hex characters")
    env = clean_env()
    if not args.workspace_child:
        for field in ("HIPPO_MAINTENANCE_KEY", "HIPPO_MAINTENANCE_RELEASE", "HIPPO_MAINTENANCE_EPOCH", "HIPPO_MAINTENANCE_TRIAL"):
            if field in os.environ:
                env[field] = os.environ[field]
    options_file = home / "desktop-options.json"
    options = json.loads(options_file.read_text("utf-8")) if options_file.is_file() else {}
    for key, value in os.environ.items():
        if key.lower() in {"http_proxy", "https_proxy", "no_proxy"}:
            env[key] = value
    if options.get("proxy"):
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
            env[key] = options["proxy"]
    if any(k.lower() in {"http_proxy", "https_proxy"} for k in env):
        env["NO_PROXY"] = env["no_proxy"] = ",".join(filter(None, [env.get("NO_PROXY", env.get("no_proxy", "")), "localhost", "127.0.0.1", "::1"]))
        env["NODE_USE_ENV_PROXY"] = "1"
    if release:
        # Preserve the user's project toolchain after the bundled tools. The app itself uses absolute paths.
        path_key = next(key for key in env if key.lower() == "path")
        env[path_key] = os.pathsep.join([str(install / part) for part in ("bin", "git/cmd", "shell", "python")] + [env[path_key]])
        env.update(HIPPO_CARRIER="development-overlay" if preview else "portable", HIPPO_PNPM=str(install / "pnpm/bin/pnpm.cjs"))

    # DSH provisions a private sandbox temp beneath this instance-owned directory.
    tool_temp = home / "tool-temp"
    tool_temp.mkdir(exist_ok=True)
    env.update({"TEMP": str(tool_temp), "TMP": str(tool_temp)})
    # The discovery override is only consumed by the workbench. Its model registry
    # validates the literal loopback origin before opening a connection.
    if os.environ.get("HIPPO_LOCAL_MODEL_ORIGIN"):
        env["HIPPO_LOCAL_MODEL_ORIGIN"] = os.environ["HIPPO_LOCAL_MODEL_ORIGIN"]
    env.update({"DSH_HOME": str(dsh_home), "DSH_TELEMETRY_DISABLED": "1", "DO_NOT_TRACK": "1", "HIPPO_DESKTOP_TOKEN": token,
                "HIPPO_PRODUCT_REVISION": revision, "HIPPO_PRODUCT_VERSION": release["version"] if release else "1.2.0-preview.8+source", "HIPPO_DSH_BASE": PIN, "HIPPO_RUNTIME_BUILD": identity})
    config = {"home": str(home), "python": str(python), "runtime": str(runtime), "node": str(Path(args.node).resolve()), "port": args.port,
              "allowModelConnections": args.allow_model_connections, "windowBytes": args.window_bytes, "windowBinding": args.window_binding, "requestBinding": args.request_binding, "toolBinding": args.tool_binding}
    if cognitive_wheel is not None:
        config["cognitiveWheel"] = str(cognitive_wheel)
    if not release:
        env["TSX_TSCONFIG_PATH"] = str(DSH / "tsconfig.json")
    if args.operation_origin:
        config["operationOrigin"] = args.operation_origin
    if args.workspace_child:
        descriptor = json.loads(os.environ["HIPPO_CHILD_WORKSPACE"])
        if not args.backend_only or descriptor["id"] != home.name or home.parent.name != "workspaces":
            raise ValueError("Workspace identity does not match the selected profile")
        # The restricted Windows token can run npm and its script but ChildProcess.spawn
        # in Node's per-file test runner may be refused. A single file already has its
        # own fresh script process. Preserve the actual npm entry, assertions and token.
        if os.name == "nt" and descriptor.get("experimentArm") in ("A", "B", "C", "D"):
            import re
            package = Path(descriptor["project"]) / "package.json"
            if package.is_file() and package.stat().st_size <= 65536:
                try:
                    test = json.loads(package.read_bytes()).get("scripts", {}).get("test", "")
                except (ValueError, AttributeError):
                    test = ""
                if isinstance(test, str) and re.fullmatch(r"node --test [a-zA-Z0-9_./-]+\.(?:cjs|mjs|js)", test):
                    env["npm_config_node_options"] = "--test-isolation=none"
        env["HIPPO_CHILD_WORKSPACE"] = json.dumps(descriptor)
    else:
        env["HIPPO_WORKSPACE_OVERLAYS"] = json.dumps([str(path.resolve(strict=True)) for path in args.plugin_patch])
    env["HIPPO_WORKBENCH_CONFIG"] = json.dumps(config)
    entry = carrier_app / HERE.relative_to(DSH) / "hippo.mjs"
    if release:
        command = [args.node, str(entry)]
    elif (HERE / "hippo.mjs").is_file():
        command = [args.node, str(HERE / "hippo.mjs")]
    else:
        command = [args.node, "--import", (DSH / "node_modules/tsx/dist/esm/index.mjs").resolve().as_uri(), str(HERE / "hippo.ts")]
    if preview:
        env["HIPPO_PREVIEW_WORKBENCH"] = str(HERE)
        env["HIPPO_PREVIEW_MODULES"] = json.dumps({(carrier_app / key).as_uri():
            [str(DSH / key), preview["files"]["app/" + key]] for key in preview["modules"]})
        command[1:1] = ["--import", (HERE / "maintenance_loader.mjs").as_uri()]
    if release and os.environ.get("HIPPO_MAINTENANCE_RELEASE"):
        from maintenance_build import select
        maintenance_home = home.parent.parent if args.workspace_child else home
        state = maintenance_home / "maintenance"
        selected_release = os.environ["HIPPO_MAINTENANCE_RELEASE"]
        files = select(state, selected_release)
        if "hippo.mjs" in files:
            env["HIPPO_APP_DELTA"] = str(state / "blobs" / files["hippo.mjs"]["sha"])
            command[1:1] = ["--import", (HERE / "maintenance_loader.mjs").as_uri()]
    command.extend(str(overlay.resolve(strict=True)) for overlay in args.plugin_patch)
    ready = home / "ready.json"
    if ready.exists():
        ready.unlink()
    origin = None
    window = None
    window_record = home / "desktop-window.json"
    window_record.unlink(missing_ok=True)
    logs = home / "launcher-logs"
    try:
        diagnostic_root(home)
        diagnostics_available = True
    except (OSError, ValueError) as error:
        print(f"Hippo diagnostics unavailable: {error}", file=sys.stderr, flush=True)
        diagnostics_available = False
    with ExitStack() as drains:
        backend = subprocess.Popen(command, cwd=profile, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        follow_output(backend, logs / "backend.log", drains, diagnostics_available)
        if args.workspace_child or env.get("HIPPO_MAINTENANCE_KEY"):
            def watch_supervisor():
                try:
                    sys.stdin.buffer.read(1)
                finally:
                    if backend.stdin and not backend.stdin.closed:
                        backend.stdin.close()
            threading.Thread(target=watch_supervisor, daemon=True).start()
        try:
            if not args.backend_only:
                electron = install / "electron" if release else DSH / "apps/desktop/node_modules/electron"
                path_file = electron / "path.txt"
                if not path_file.exists():
                    raise RuntimeError("Electron is missing; run node apps/desktop/node_modules/electron/install.js in the DSH checkout")
                executable = (electron / "dist" / path_file.read_text().strip()).resolve(strict=True)
                window_command = [str(executable), str(HERE / "desktop.cjs"), f"--await-endpoint={backend.pid}", "--home=" + str(home)]
                startup = None
                if os.name == "nt":
                    # The shortcut hides PowerShell. Its startup state must not minimize the GUI.
                    startup = subprocess.STARTUPINFO()
                    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
                    startup.wShowWindow = 1  # SW_SHOWNORMAL
                    window_command.append("--background-on-close")
                window_env = {key: value for key, value in env.items() if key != "HIPPO_MAINTENANCE_KEY"}
                window = subprocess.Popen(window_command, env=window_env, cwd=HERE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, startupinfo=startup)
                follow_output(window, logs / "desktop.log", drains, diagnostics_available)
                pending = home / "desktop-window.tmp"
                pending.write_text(json.dumps({"pid": window.pid, "executable": str(executable)}), encoding="utf-8")
                pending.replace(window_record)
            deadline = time.monotonic() + 90
            while not ready.exists():
                if window is not None and window.poll() is not None:
                    if window.returncode:
                        raise RuntimeError(f"Desktop startup failed. Read {logs / 'desktop.log'}")
                    return 0
                if backend.poll() is not None:
                    raise RuntimeError(f"DSH could not start. Read {logs / 'backend.log'}")
                if time.monotonic() >= deadline:
                    raise RuntimeError("DSH startup timed out")
                time.sleep(0.1)
            origin = json.loads(ready.read_text(encoding="utf-8"))["origin"]
            print(json.dumps({"ready": True, "origin": origin, "home": str(home)}, ensure_ascii=False), flush=True)
            if args.backend_only:
                backend.wait()
            else:
                while window.poll() is None:
                    if backend.poll() is not None:
                        window.terminate()
                        raise RuntimeError(f"Hippo backend stopped. Read {logs / 'backend.log'}")
                    time.sleep(0.25)
                if window.returncode != 0:
                    raise RuntimeError(f"Desktop startup failed. Read {logs / 'desktop.log'}")
        finally:
            if window is not None and window.poll() is None:
                window.terminate()
                window.wait(timeout=15)
            window_record.unlink(missing_ok=True)
            if backend.poll() is None:
                if backend.stdin:
                    backend.stdin.close()  # EOF is an owned shutdown request, including launcher crashes.
                try:
                    backend.wait(timeout=90)
                except subprocess.TimeoutExpired:
                    if os.name == "nt":
                        subprocess.run(["taskkill", "/PID", str(backend.pid), "/T", "/F"], capture_output=True, check=False)
                    else:
                        backend.terminate()
                    backend.wait(timeout=15)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        print(f"Hippo: {error}", file=sys.stderr)
        if os.name == 'nt' and '--backend-only' not in sys.argv and not os.environ.get('HIPPO_MAINTENANCE_KEY'):
            import ctypes
            ctypes.windll.user32.MessageBoxW(0, 'Hippo 未能启动。\n\n' + str(error), 'Hippo', 0x10)
        raise SystemExit(1)
