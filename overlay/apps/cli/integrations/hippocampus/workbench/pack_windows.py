"""Build an offline Windows x64 Hippo distribution from the installed production module graph."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[4]
sys.path.insert(0, str(HERE))
from installation import APPROVAL_MODULE, governed_artifacts, PIN

def manifest(package):
    return json.loads((package / "package.json").read_bytes())

def copy(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)

def ignore(directory, names):
    return [n for n in names if n in {"node_modules", ".git", ".github", ".codex-memory", "__pycache__",
        ".pytest_cache", ".cache", "coverage", "tests", "__tests__", ".pnpm", ".DS_Store"}
        or n in {".npmrc", ".gitconfig", ".env"} or n.startswith(".env.")
        or n.endswith((".js.map", ".d.ts.map", ".tsbuildinfo", ".pyc", ".pdb"))]

def tree(source, target, ignore_files=ignore):
    shutil.copytree(source, target, dirs_exist_ok=True, ignore=ignore_files)

def resolve_dep(package, name):
    for parent in (package, *package.parents):
        dep = parent / "node_modules" / name
        if (dep / "package.json").is_file():
            return dep.resolve()
    return None

def modules(destination):
    """Materialize Node's lookup graph as real files, hoisting shared modules and shadowing version conflicts."""
    cli = REPO / "apps/cli"
    queue = [cli]
    edges, choices = {}, defaultdict(Counter)
    while queue:
        source = queue.pop()
        if source in edges:
            continue
        desc = manifest(source)
        required = desc.get("dependencies", {})
        peers, optional = desc.get("peerDependencies", {}), desc.get("optionalDependencies", {})
        names = sorted(required.keys() | peers.keys() | optional.keys())
        edges[source] = resolved = {}
        for name in names:
            target = resolve_dep(source, name)
            if not target:
                if name in required and name not in optional:
                    raise RuntimeError(f"Installed dependency missing: {desc['name']} -> {name}")
                continue
            project = manifest(target)
            if project.get("os") and "win32" not in project["os"] and not all(x.startswith("!") for x in project["os"]):
                continue
            if project.get("cpu") and "x64" not in project["cpu"] and not all(x.startswith("!") for x in project["cpu"]):
                continue
            resolved[name] = target
            choices[name][target] += 1
            if target not in edges:
                queue.append(target)
    defaults = {name: counts.most_common(1)[0][0] for name, counts in choices.items()}
    defaults.update(edges[cli])
    jobs = []
    def allocate(source, target, visible):
        jobs.append((source, target))
        overrides = {n:dep for n,dep in edges[source].items() if visible.get(n) != dep}
        inner = visible | overrides
        for name, dep in overrides.items():
            allocate(dep, target / "node_modules" / name, inner)
    for name, package in defaults.items():
        allocate(package, destination / name, defaults)
    def install(job):
        source, target = job
        workspace = not source.is_relative_to(REPO / "node_modules") and source.is_relative_to(REPO)
        if not workspace:
            tree(source, target)
            return
        # Keep publish-file resources, including browser assets, locales, native binaries and plugin schemas.
        desc = manifest(source)
        if "files" not in desc:
            tree(source, target)
            return
        items = {"package.json", "lib", "LICENSE", "LICENSE.md", "README.md"}
        items.update(desc["files"])
        seen = set()
        for item in sorted(items, key=lambda x:(len(Path(x).parts),len(x))):
            if item.startswith("!") or ".map" in item or item.startswith("lib/types") or item.startswith("src/") and "src" in seen:
                continue
            for path in source.glob(item):
                relative = path.relative_to(source)
                if any(parent in seen for parent in relative.parents) or relative in seen:
                    continue
                seen.add(relative)
                if path.is_dir():
                    tree(path, target / relative)
                elif path.is_file() and not ignore(str(source), [path.name]):
                    copy(path, target / relative)
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(install, jobs))
    return len(jobs)

def build_kernel():
    # Both TypeScript declarations and the JS loaded by the profile come from this checkout.
    tools = REPO / "node_modules/.bin"
    subprocess.run([str(tools / "tsc.cmd"), "-b", "packages/core/tools", "packages/core/tool-executor-native", "packages/llm/llm",
                    "packages/llm/llm-deepseek", "packages/core/agent-loop",
                    "packages/compaction/compaction-basic", "packages/credentials/credentials-local", "apps/cli", "--pretty", "false"], cwd=REPO, check=True)
    for name in ("packages/llm/llm", "packages/llm/llm-deepseek", "packages/core/tools",
                 "packages/core/tool-executor-native", "packages/boot/app-boot", "packages/core/session", "packages/core/agent", "packages/core/agent-loop",
                 "packages/compaction/compaction-basic", "packages/credentials/credentials-local", "apps/cli"):
        package = REPO / name
        args = ["--config-loader", "native"] if (package / "tsdown.config.ts").exists() else [
            "--no-config", "--format", "esm", "--platform", "node", "--target", "es2024",
            "--no-clean", "--no-fixed-extension", "--out-dir", "lib", "lib/types/index.js"]
        subprocess.run([str(tools / "tsdown.cmd"), *args], cwd=package, check=True, stdout=subprocess.DEVNULL)
    subprocess.run([str(tools / "tsc.cmd"), "-p", str(HERE / "tsconfig.json"), "--pretty", "false"], cwd=REPO, check=True)

def build(output, runtime):
    build_kernel()
    output.mkdir(parents=True, exist_ok=False)
    app = output / "app"
    work = app / HERE.relative_to(REPO)
    work.mkdir(parents=True)
    cli = app / "apps/cli"
    node = Path(shutil.which("node")).resolve(strict=True)
    rev = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    subprocess.run(["git", "merge-base", "--is-ancestor", PIN, rev], cwd=REPO, check=True)
    print("Materializing production packages", flush=True)
    copies = modules(app / "node_modules")
    print(f"Installed {copies} production package locations", flush=True)
    copy(REPO / "apps/cli/package.json", cli / "package.json")
    for file in (REPO / "apps/cli/lib").glob("*.js"):
        copy(file, cli / "lib" / file.name)
    for label in ("LICENSE", "THIRD_PARTY_NOTICES.md"):
        copy(REPO / label, app / label)
    for name in ("launch.py","launcher_logs.py","installation.py","execution_trace.py","runtime_worker.py","registered_cli.py","runtime_context.py","model_responses.py",
                 "desktop.cjs","preload.cjs","pdf-preview.ps1","composition_verify.py","composition_verify.mjs","profile.patch.yml"):
        copy(HERE / name, work / name)
    tree(HERE / "ui", work / "ui")
    copy(HERE / "README.md", work / "README.md")
    tree(HERE / "design", work / "design")
    (output / "使用说明.txt").write_text("Hippo Desktop 1.2.0 · Windows x64\n\n双击同目录的 Hippo.exe。保留解压后的完整目录。\n左下角的设置管理模型和 API。首页选择模型及文件夹，输入任务即可发送。\nCtrl+K 搜索项目、会话和命令。左上角的版本号显示本次启动位置。\n源码提交 " + rev + "\n", encoding="utf-8-sig")
    integration = work.parent
    # The registered-task verifier hashes these exact source bytes on prepare and export.
    # Only the compiled harness.mjs is executed by the packaged profile.
    for name in ("hippocampus_harness.py","runtime_bridge.py","harness.ts","model.ts","local-provider.ts","abc_protocol.py","responses_gateway.py"):
        copy(HERE.parent / name, integration / name)
    profile = (HERE.parent / "profile.patch.yml").read_text("utf-8")
    (integration / "profile.patch.yml").write_text(profile.replace("'./harness.ts'","'./harness.mjs'"), "utf-8")
    esbuild_package = resolve_dep(resolve_dep(REPO, "tsx"), "esbuild")
    esbuild_bin = resolve_dep(esbuild_package, "@esbuild/win32-x64") / "esbuild.exe"
    for source, target in ((HERE / "hippo.ts",work / "hippo.mjs"),(HERE.parent / "harness.ts",integration / "harness.mjs"),
                           (REPO / "packages/interaction/user-approval/src/index.ts",app / APPROVAL_MODULE)):
        cmd = [str(esbuild_bin), str(source), "--bundle", "--packages=external", "--format=esm", "--platform=node",
               "--target=node24", "--log-level=error", "--outfile=" + str(target)]
        for kind in ("codex","claude-code"):
            name = "@deepseek-ai/dsh-hooks-" + kind + "/src/config.ts"
            path = REPO / ("packages/experimental/hooks-" + kind + "/src/config.ts")
            cmd.append("--alias:" + name + "=" + str(path))
        subprocess.run(cmd, cwd=REPO, check=True)
    copy(node, output / "bin/node.exe")
    # Project test commands use the npm distribution paired with the shipped Node.
    copy(node.parent / "npm.cmd", output / "bin/npm.cmd")
    tree(node.parent / "node_modules/npm", output / "bin/node_modules/npm",
         lambda path, names: [n for n in names if n == "__pycache__"])
    for name in ("LICENSE", "LICENSE.txt"):
        if (node.parent / name).is_file():
            copy(node.parent / name, output / "bin" / name)
    pnpm = (REPO / "node_modules/pnpm").resolve()
    tree(pnpm, output / "pnpm", lambda path,names: [n for n in names if n == "__pycache__"])
    electron = (REPO / "apps/desktop/node_modules/electron").resolve()
    tree(electron / "dist", output / "electron/dist")
    copy(electron / "LICENSE", output / "electron/LICENSE")
    copy(electron / "path.txt", output / "electron/path.txt")
    base_python = Path(sys.base_prefix)
    for name in ("python.exe","pythonw.exe","python3.dll","python312.dll","vcruntime140.dll","vcruntime140_1.dll","LICENSE.txt"):
        copy(base_python / name, output / "python" / name)
    def stdlib_ignore(path, names):
        return ignore(path,names) + [n for n in names if n in {"site-packages","test","idlelib","ensurepip","turtledemo"}]
    for directory in ("Lib","DLLs"):
        tree(base_python / directory, output / "python" / directory, stdlib_ignore)
    tree(runtime / "src/codex_memory", output / "runtime/src/codex_memory")
    site = output / "python/Lib/site-packages"
    site.mkdir()
    (site / "hippocampus.pth").write_text("../../../runtime/src\n","ascii")
    distinfo, = (runtime / ".venv/Lib/site-packages").glob("codex_memory_runtime-*.dist-info")
    for name in ("METADATA","WHEEL"):
        copy(distinfo / name, site / distinfo.name / name)
    for name in ("LICENSE","NOTICE.md"):
        copy(runtime / name, output / "runtime" / name)
    # Git and PowerShell are project tools used by native DSH on Windows.
    git = Path(shutil.which("git")).resolve().parents[1]
    def git_ignore(path, names):
        return ignore(path,names) + [n for n in names if n in {"gitconfig", "passwd", "group", "fstab", "private", ".bash_history"}
                                     or n.startswith("ssh_host_")]
    for name in ("cmd","bin","mingw64","usr","etc"):
        tree(git / name, output / "git" / name, git_ignore)
    copy(git / "LICENSE.txt", output / "git/LICENSE.txt")
    shell = Path(shutil.which("pwsh")).resolve().parent
    tree(shell, output / "shell", lambda path,names: ignore(path,names)
         + [n for n in names if n.lower() == "profile.ps1" or n.lower().endswith("_profile.ps1")])
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    subprocess.run([str(compiler),"/nologo","/target:winexe","/reference:System.Windows.Forms.dll","/reference:System.Web.Extensions.dll",
                    "/win32icon:" + str(HERE / "ui/hippo-mark.ico"),"/out:" + str(output / "Hippo.exe"), str(HERE / "Hippo.cs")], check=True)
    data = {"format":2, "version":"1.2.0", "revision":rev, "dshBase":PIN, "packages":copies,
            "nativeApprovalReceipts":True,"boundedDiagnostics":True,
            "artifacts":{name:hashlib.sha256((app / name).read_bytes()).hexdigest() for name in governed_artifacts(app,approval_receipts=True,bounded_logs=True)}}
    (app / "hippo-release.json").write_text(json.dumps(data, indent=2) + "\n","utf-8")
    print("Built " + str(output), flush=True)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--zip", type=Path, help="Create a distributable archive at a new path")
    parser.add_argument("--runtime", type=Path, default=REPO.parent / "codex-memory-runtime-alpha")
    args = parser.parse_args()
    output = args.output.resolve()
    archive = args.zip.resolve() if args.zip else None
    if archive and (archive.exists() or archive.is_relative_to(output)):
        parser.error("Choose a new zip path outside the output folder")
    build(output, args.runtime.resolve())
    if archive:
        with ZipFile(archive, "x", ZIP_DEFLATED, compresslevel=4) as zipped:
            for path in sorted(output.rglob("*")):
                if path.is_file():
                    zipped.write(path, path.relative_to(output).as_posix())
        print("Archive " + str(archive), flush=True)
