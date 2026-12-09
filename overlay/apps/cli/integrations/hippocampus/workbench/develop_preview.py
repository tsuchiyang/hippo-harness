"""Publish one small Workbench build against a verified installed Hippo carrier."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from installation import CHAT_SKILL, CREDENTIALS_MODULE, PI_AI_MODULE, PRODUCT_CARRIERS, PRODUCT_VERSION, PROJECT_MAP_WORKER, PWSH_MODULE, release_at
from pack_w3 import ESBUILD, REPO, WORKBENCH, backend_command, git, sha
from preview_overlay import INDEX, LIMIT, MARKER, RecoveryPinError, atomic_file, build_path, build_record, digest, encode, initialize, lease, prune, regular, removable_refs, verify_assets

# First-party runtime files only. The carrier provides all third-party modules, tools and wheels.
RUNTIME = ("desktop.cjs", "preload.cjs", "launch.py", "launcher_logs.py", "installation.py", "preview_overlay.py",
           "runtime_context.py", "runtime_worker.py", "cognitive_desktop.py", "registered_cli.py", "execution_trace.py",
           "composition_verify.py", "composition_verify.mjs", "model_responses.py", "pdf-preview.ps1", "profile.patch.yml",
           "workbench-mcp.mjs", "handoff_cli.py", PROJECT_MAP_WORKER, *PRODUCT_CARRIERS)


def sources(seed):
    names = [HERE / name for name in RUNTIME]
    names.extend((REPO / CHAT_SKILL, HERE.parent / "responses_gateway.py"))
    for folder in ("ui", "design"):
        for path in sorted((HERE / folder).rglob("*")):
            if path.is_file():
                names.append(path)
    result = {}
    size = 0
    for path in names:
        if path != path.resolve(strict=True):
            raise ValueError(f"Resource redirected outside the build: {path}")
        size += path.stat().st_size
        if size > LIMIT:
            raise ValueError("Workbench resources exceed the development preview size limit")
        result[(Path("app") / path.relative_to(REPO)).as_posix()] = path.read_bytes()
    # Stdio MCP programs start in their own Node process. Resolve the SDK beside the installed entry.
    for name in ("workbench-mcp.mjs", "catalog-readiness-mcp.mjs"):
        key = (Path("app") / WORKBENCH / name).as_posix()
        entry = json.dumps((seed / key).as_uri())
        body = result[key]
        setup = ""
        if digest(body) != sha(seed / key):
            implementation = name + ".source.mjs"
            result[(Path(key).parent / implementation).as_posix()] = body
            setup = ("import {fileURLToPath} from 'node:url'\n"
                     f"const source=fileURLToPath(new URL('./{implementation}',import.meta.url))\n"
                     f"process.env.HIPPO_PREVIEW_MODULES=JSON.stringify({{[{entry}]:[source,'{digest(body)}']}})\n"
                     "await import('./maintenance_loader.mjs')\n")
        result[key] = (setup + "await import(" + entry + ")\n").encode()
    return result


def compile_modules(compiler, seed, baseline):
    command = [*backend_command(compiler), "--define:import.meta.dirname=process.env.HIPPO_PREVIEW_WORKBENCH"]
    host = subprocess.check_output(command, cwd=REPO)
    key = (WORKBENCH / "hippo.mjs").as_posix()
    files = {"app/" + key: host}
    modules = [key]
    for folder, target in (("packages/llm/llm-pi-ai", PI_AI_MODULE),
                           ("packages/credentials/credentials-local", CREDENTIALS_MODULE),
                           ("packages/shell/pwsh-local", PWSH_MODULE)):
        source = folder + "/src"
        if not (git("diff", "--name-only", baseline["revision"], "--", source)
                or git("ls-files", "--others", "--exclude-standard", "--", source)):
            continue
        cmd = [str(compiler), source + "/index.ts", "--bundle", "--packages=external", "--format=esm",
               "--platform=node", "--target=node24", "--log-level=error", "--external:@deepseek-ai/*"]
        data = subprocess.check_output(cmd, cwd=REPO)
        if digest(data) != sha(seed / "app" / target):
            modules.append(target)
            files["app/" + target] = data
    return files, modules


def read_index(dest):
    if (dest / INDEX).exists():
        return json.loads(regular(dest / INDEX).read_bytes())
    return {"current": None, "previous": None}


def pending_cleanup(dest, index):
    journal = dest / "pending.json"
    if journal.exists():
        record = json.loads(regular(journal).read_bytes())
        if digest(encode(record)) not in (index["current"], index["previous"]):
            prune(dest, record)
        journal.unlink()
    if index.get("retired"):
        retired = build_path(dest, index["retired"])
        if retired.exists():
            prune(dest, index["retiredRecord"])
        del index["retired"], index["retiredRecord"]
        atomic_file(dest / INDEX, encode(index))


def develop(seed, dest, compiler):
    if (seed == dest or seed in dest.parents or dest in seed.parents or
            dest.is_relative_to(REPO) or REPO.is_relative_to(dest) or sha(compiler) != ESBUILD):
        raise ValueError("Use a separate preview directory and the pinned esbuild")
    baseline = release_at(seed / "app")
    if not baseline or baseline.get("format") != 4 or not baseline.get("cognitiveRuntime"):
        raise ValueError("Use an installed Cognitive Product Preview as the carrier")
    initialize(dest)
    with lease(dest, writer=True):
        index = read_index(dest)
        if index.get("carrier") and index["carrier"] != str(seed):
            raise ValueError("Preview directory belongs to a different carrier")
        pending_cleanup(dest, index)
        if shutil.disk_usage(dest).free < LIMIT + 1024 * 1024:
            raise OSError("Insufficient space for a bounded preview and its publication record")
        files = sources(seed)
        compiled, modules = compile_modules(compiler, seed, baseline)
        files.update(compiled)
        record = {"carrier": str(seed), "carrierRevision": baseline["revision"],
                  "carrierManifest": sha(seed / "app/hippo-release.json"), "version": PRODUCT_VERSION + "+dev",
                  "revision": git("rev-parse", "HEAD"), "tree": git("rev-parse", "HEAD^{tree}"),
                  "compiler": ESBUILD, "lockfile": sha(REPO / "pnpm-lock.yaml"), "modules": modules,
                  "files": {name: digest(data) for name, data in files.items()}}
        manifest = encode(record)
        logical = sum(map(len, files.values())) + len(manifest)
        if logical > LIMIT:
            raise ValueError("Development output exceeds the preview size limit")
        build = digest(manifest)
        generation = build_path(dest, build)
        if build != index["current"]:
            previous = index["previous"]
            recovery = index["current"]
            if previous and previous != build:
                retired = build_path(dest, previous)
                try:
                    removable_refs(dest, retired)
                except RecoveryPinError:
                    # A pinned older generation can fill the recovery slot. Replace only a verified free generation.
                    recovery = previous
                    retired = build_path(dest, index["current"])
                    removable_refs(dest, retired)
                retired_record = build_record(retired)
                verify_assets(retired, retired_record)
                index.update(retired=digest(encode(retired_record)), retiredRecord=retired_record)
            if build != previous:
                if generation.exists():
                    raise ValueError("Unregistered preview generation already exists")
                atomic_file(dest / "pending.json", manifest)
                generation.mkdir()
                try:
                    for name, data in {**files, MARKER: manifest}.items():
                        path = generation / name
                        path.parent.mkdir(exist_ok=True, parents=True)
                        atomic_file(path, data)
                except BaseException:
                    prune(dest, record)
                    (dest / "pending.json").unlink(missing_ok=True)
                    raise
            verify_assets(generation, record)
            index.update(carrier=str(seed), previous=recovery, current=build)
            atomic_file(dest / INDEX, encode(index))
            pending_cleanup(dest, index)
        else:
            verify_assets(generation, record)
        atomic_file(dest / "preview_overlay.py", (HERE / "preview_overlay.py").read_bytes())
        # Keep the launcher independent of the checkout and the user's Python associations.
        if any(c in str(seed) for c in '%"\r\n'):
            raise ValueError("The carrier path cannot be represented safely in a Windows command file")
        launcher = f'@echo off\r\n"{seed / "python/python.exe"}" -I -B "%~dp0preview_overlay.py" %*\r\n'
        atomic_file(dest / "Start-Hippo.cmd", launcher.encode("utf-8"))
        print(json.dumps({"version": record["version"], "build": build, "host": digest(compiled["app/" + modules[0]]),
                          "carrierRevision": baseline["revision"], "path": str(dest), "logicalBytes": logical,
                          "files": len(files), "launcher": str(dest / "Start-Hippo.cmd")}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--esbuild", type=Path, required=True)
    args = parser.parse_args()
    develop(args.seed.resolve(strict=True), args.output.absolute(), args.esbuild.resolve(strict=True))
