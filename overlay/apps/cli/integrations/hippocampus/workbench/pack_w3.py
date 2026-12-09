"""Build the W3 portable Windows candidate from Git and the frozen W2 dependency archive."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[4]
WORKBENCH = HERE.relative_to(REPO)
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
from installation import CHAT_SKILL, COGNITIVE_IDENTITY, COGNITIVE_WHEEL, CREDENTIALS_MODULE, PI_AI_MODULE, PRODUCT_CARRIERS, PRODUCT_PROFILE, PRODUCT_VERSION, PROJECT_MAP_WORKER, PWSH_MODULE, governed_artifacts, release_at

BASE = "d44be70d23132953118f79ca77df8a6757896483"
BASE_ARCHIVE = "54b54616d8f5e2eb57e490a9407ebca3ab1ce6be5fd54e22996cc0664ecf0395"
ESBUILD = "c7bee37877d0aa6a046e52783fa0a2cf1a9ce5579d68bb3083bda99d4bff18ef"
VERSION = "1.2.0-w3.13-preview"


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def git(*args):
    return subprocess.check_output(["git", *args], cwd=REPO, text=True).strip()


def backend_command(compiler):
    command = [str(compiler), (WORKBENCH / "hippo.ts").as_posix(), "--bundle", "--packages=external",
               "--format=esm", "--platform=node", "--target=node24", "--log-level=error",
               "--external:@deepseek-ai/dsh/profile-boot",
               "--external:@deepseek-ai/dsh-llm", "--external:@deepseek-ai/dsh-credentials",
               "--external:@deepseek-ai/dsh-llm-pi-ai"]
    for hook in ("codex", "claude-code"):
        command.append(f"--alias:@deepseek-ai/dsh-hooks-{hook}/src/config.ts=./packages/experimental/hooks-{hook}/src/config.ts")
    return command


def build(base_archive, compiler, output, archive=None, runtime_wheel=None):
    if sha(base_archive) != BASE_ARCHIVE or sha(compiler) != ESBUILD:
        raise ValueError("W2 runtime archive or esbuild differs from the pinned input")
    if runtime_wheel is not None and sha(runtime_wheel) != COGNITIVE_IDENTITY["sha256"]:
        raise ValueError("Cognitive Runtime wheel differs from the pinned SHA-256")
    if output.exists() or archive is not None and (archive.exists() or output == archive or archive.is_relative_to(output)):
        raise ValueError("Use new, separate paths for the portable directory and ZIP")
    revision, tree = git("rev-parse", "HEAD", "HEAD^{tree}").splitlines()
    if git("status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude,top).codex-memory"):
        raise ValueError("Build from a clean checkout of the candidate commit")
    # Rebuild changed provider and Windows vault modules while reusing the pinned runtime.
    adapter = "packages/llm/llm-pi-ai/src/"
    if git("diff", "--name-only", BASE, revision, "--", ".", f":(exclude,top){WORKBENCH.as_posix()}",
           f":(exclude,top){adapter}", ":(exclude,top)packages/credentials/credentials-local/src/index.ts",
           ":(exclude,top)packages/shell/pwsh-local/src/index.ts", ":(exclude,top)packages/shell/pwsh-local/tests/executor.spec.ts",
           ":(exclude,top)docs/hippo-productization", ":(exclude,top)DESIGN.md", ":(exclude,top)AGENTS.md"):
        raise ValueError("The frozen dependency archive cannot be reused with changes outside the workbench")
    subprocess.run(["git", "merge-base", "--is-ancestor", BASE, revision], cwd=REPO, check=True)

    with zipfile.ZipFile(base_archive) as source:
        # Include changed application modules and independently compiled verification output.
        extracted = sum(member.file_size for member in source.infolist()) + 32 * 1024 * 1024
    required = {}
    destinations = [(output, extracted)]
    if archive is not None:
        destinations.append((archive, extracted + extracted // 50))
    for target, size in destinations:
        parent = next(path for path in target.parents if path.exists())
        volume = parent.stat().st_dev
        required[volume] = (parent, size + required.get(volume, (None, 0))[1])
    if any(shutil.disk_usage(path).free < size for path, size in required.values()):
        raise ValueError("Insufficient space for this explicit release and requested archive")
    output.mkdir(parents=True)
    with zipfile.ZipFile(base_archive) as source:
        source.extractall(output)  # Archive SHA is pinned before extraction.
    app = output / "app"
    packaged = app / WORKBENCH
    baseline = release_at(app)
    if baseline["revision"] != BASE:
        raise ValueError("Unexpected W2 runtime revision")

    # Copy Git object bytes so checkout line-ending conversion cannot change resource digests.
    resources = git("ls-files", "--", (WORKBENCH / "ui").as_posix()).splitlines()
    resources.append(CHAT_SKILL)
    carriers = ["launch.py", "launcher_logs.py", "handoff_cli.py", "installation.py", "desktop.cjs", "preload.cjs", "workbench-mcp.mjs", "README.md",
                "THIRD_PARTY_NOTICES.md", "model_responses.py", PROJECT_MAP_WORKER]
    if runtime_wheel is not None:
        carriers.extend(("runtime_context.py", "cognitive_desktop.py", *PRODUCT_CARRIERS))
    for item in resources + [(WORKBENCH / name).as_posix() for name in carriers]:
        target = app / item
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(subprocess.check_output(["git", "show", f"{revision}:{item}"], cwd=REPO))
    if runtime_wheel is not None:
        shutil.copyfile(runtime_wheel, app / COGNITIVE_WHEEL)
        design = subprocess.check_output(["git","show",f"{revision}:DESIGN.md"],cwd=REPO)
        (output / "DESIGN.md").write_bytes(design.replace(b"](apps/cli/", b"](app/apps/cli/"))

    bundle = packaged / "hippo.mjs"
    command = backend_command(compiler)
    subprocess.run([*command, "--outfile=" + str(bundle)], cwd=REPO, check=True)
    with tempfile.TemporaryDirectory(prefix="hippo-w3-build-", dir=output.parent) as directory:
        independent = Path(directory) / "hippo.mjs"
        subprocess.run([*command, "--outfile=" + str(independent)], cwd=REPO, check=True)
        if sha(independent) != sha(bundle):
            raise ValueError("Two bundle compiles produced different bytes")
    pi_ai = [str(compiler), adapter + "index.ts", "--bundle", "--packages=external", "--format=esm",
             "--platform=node", "--target=node24", "--log-level=error", "--external:@deepseek-ai/*"]
    subprocess.run([*pi_ai, "--outfile=" + str(app / PI_AI_MODULE)], cwd=REPO, check=True)
    subprocess.run([pi_ai[0], "packages/credentials/credentials-local/src/index.ts", *pi_ai[2:],
                    "--outfile=" + str(app / CREDENTIALS_MODULE)], cwd=REPO, check=True)
    subprocess.run([pi_ai[0], "packages/shell/pwsh-local/src/index.ts", *pi_ai[2:],
                    "--outfile=" + str(app / PWSH_MODULE)], cwd=REPO, check=True)

    csc = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    launcher = [str(csc), "/nologo", "/target:winexe", "/platform:x64", "/reference:System.Windows.Forms.dll",
                "/reference:System.Web.Extensions.dll", "/win32icon:" + str(packaged / "ui/hippo-mark.ico"),
                "/out:" + str(output / "Hippo.exe"), str(HERE / "Hippo.cs")]
    if runtime_wheel is not None:
        launcher.insert(2, "/define:HIPPO_PRODUCT")
    subprocess.run(launcher, cwd=REPO, check=True)
    art = {name: sha(app / name) for name in governed_artifacts(app, approval_receipts=True, desktop_assets=True,
                                                              cognition=runtime_wheel is not None, workbench_mcp=True,
                                                              chat_completions=True, product=runtime_wheel is not None,
                                                              chat_profile=True, bounded_logs=True, bound_shell_cwd=True, parallel_project_map=True)}
    for item in resources:
        if item not in art:
            raise ValueError("Unregistered desktop asset: " + item)
    version = PRODUCT_VERSION if runtime_wheel is not None else VERSION
    release = {**baseline, "format": 4 if runtime_wheel is not None else 3, "version": version, "revision": revision, "sourceTree": tree,
               "baseRevision": BASE, "nativeApprovalReceipts": True, "workbenchMcp": True,
               "genericChatCompletions": True, "nativeChatProfile": True, "boundedDiagnostics": True,
               "boundPowerShellDirectory": True, "parallelProjectMap": True, "artifacts": art}
    if runtime_wheel is not None:
        release["cognitiveRuntime"] = COGNITIVE_IDENTITY
    (app / "hippo-release.json").write_text(json.dumps(release, indent=2) + "\n", "utf-8")
    if release_at(app) != release:
        raise ValueError("Install did not validate the new manifest")
    profile = PRODUCT_PROFILE if runtime_wheel is not None else "workbench-w3-startup-fast"
    (output / "使用说明.txt").write_text(
        f"Hippo Desktop {version} · Windows x64\n\n双击此目录中的 Hippo.exe。\n"
        f"配置与数据保存在 %LOCALAPPDATA%\\HippocampusHarness\\{profile}。\n"
        "左下角设置管理模型与 API。启动后可选择或新建工作区。\n\n"
        f"源码提交 {revision}\n", "utf-8-sig")
    node = subprocess.check_output([str(output / "bin/node.exe"), "--version"], text=True).strip()
    version_file = output / "electron/dist/version"
    info = {"revision": revision, "tree": tree, "w2": BASE, "w2ArchiveSHA256": BASE_ARCHIVE,
            "lockfileSHA256": sha(REPO / "pnpm-lock.yaml"), "esbuildSHA256": sha(compiler),
            "esbuildVersion": subprocess.check_output([str(compiler), "--version"], text=True).strip(),
            "node": node, "python": sys.version.split()[0], "electron": version_file.read_text("ascii").strip() if version_file.exists() else None,
            "bundleSHA256": sha(bundle), "secondBundleIdentical": True, "launcherSHA256": sha(output / "Hippo.exe"),
            "cscSHA256": sha(csc), "buildArguments": command, "piAiBuildArguments": pi_ai,
            "launcherArguments": launcher, "artifacts": art}
    if runtime_wheel is not None:
        info["cognitiveRuntime"] = COGNITIVE_IDENTITY
    (output / "W3-build.json").write_text(json.dumps(info, indent=2) + "\n", "utf-8")
    if archive is None:
        print(json.dumps(info, indent=2))
        return
    archive.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive, "x", zipfile.ZIP_DEFLATED, compresslevel=3) as target:
        for file in sorted(output.rglob("*")):
            if file.is_file():
                target.write(file, file.relative_to(output).as_posix())
    print(json.dumps({"archive": str(archive), "sha256": sha(archive), **info}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-zip", type=Path, required=True)
    parser.add_argument("--esbuild", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--zip", dest="archive", type=Path)
    parser.add_argument("--runtime-wheel", type=Path)
    args = parser.parse_args()
    build(args.base_zip.resolve(strict=True), args.esbuild.resolve(strict=True), args.output.resolve(),
          args.archive.resolve() if args.archive else None, args.runtime_wheel.resolve(strict=True) if args.runtime_wheel else None)
