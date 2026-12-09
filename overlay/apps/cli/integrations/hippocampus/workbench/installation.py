"""Identify the application from its own installation, independently of developer worktrees."""
import hashlib
import json
from pathlib import Path
import re

PIN = "2e39e70496aa02986ca6a820c5d497e816b69d7e"
LEGACY_ARTIFACTS = ("apps/cli/integrations/hippocampus/workbench/hippo.mjs", "apps/cli/integrations/hippocampus/harness.mjs",
             "node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js", "node_modules/@deepseek-ai/dsh-session/lib/index.js",
             "node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js")


WORKBENCH = "apps/cli/integrations/hippocampus/workbench/"
ARTIFACTS = LEGACY_ARTIFACTS + ("node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js",
    "apps/cli/integrations/hippocampus/responses_gateway.py", WORKBENCH + "model_responses.py") + tuple(WORKBENCH + name for name in (
    "desktop.cjs", "preload.cjs", "ui/compose.html", "ui/compose.js", "ui/settings.js", "ui/settings-pages.js", "ui/inspector.js",
    "ui/workspace-events.js", "ui/language.js", "ui/task-panel.js", "ui/workspace.css", "ui/compose.css"))

V11_ARTIFACTS = ARTIFACTS
ARTIFACTS = V11_ARTIFACTS + tuple(WORKBENCH + name for name in (
    "pdf-preview.ps1", "ui/navigation.js", "ui/file-view.js", "ui/material.js", "ui/vendor/liquid-glass.js",
    "ui/vendor/liquid-glass.LICENSE", "ui/desktop.css", "ui/hippo-mark.svg", "ui/hippo-mark.ico"))

H35_ARTIFACTS = ARTIFACTS + tuple("node_modules/@deepseek-ai/" + name + "/lib/index.js" for name in (
    "dsh-tools", "dsh-tool-executor-native", "dsh-llm", "dsh-llm-deepseek")) + (
    "node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js", WORKBENCH + "execution_trace.py")


APPROVAL_MODULE = "node_modules/@deepseek-ai/dsh-user-approval/lib/index.js"
PI_AI_MODULE = "node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js"
COGNITIVE_WHEEL = WORKBENCH + "codex_memory_runtime-0.1.0a1+hippo.preview.1-py3-none-any.whl"
COGNITIVE_IDENTITY = {
    "version": "0.1.0a1+hippo.preview.1",
    "revision": "3d397361cab804ae1e752464220aab1203f5b39b",
    "tree": "db2c53c12fdf8c2a97cbf7886b01015a30995319",
    "sha256": "6c2215bd571845a8749f1a6fe55d610022fb7fa8acca5a44e57a8e234d8dbf9e",
}


W3_DESKTOP_ARTIFACTS = tuple(WORKBENCH + name for name in (
    'ui/app.js', 'ui/compose.css', 'ui/compose.html',
    'ui/compose.js', 'ui/composer-menu.js', 'ui/desktop.css', 'ui/execution-timeline.js',
    'ui/file-view.js', 'ui/form-controls.js', 'ui/hippo-mark.ico',
    'ui/hippo-mark.svg', 'ui/index.html', 'ui/inspector.js',
    'ui/language.js', 'ui/locale.js', 'ui/material.js',
    'ui/navigation.js', 'ui/parallel.js', 'ui/reasoning.js',
    'ui/reply-actions.js', 'ui/settings-pages.js', 'ui/settings.js',
    'ui/startup.css', 'ui/startup.html', 'ui/startup.js',
    'ui/style.css', 'ui/task-panel.js', 'ui/team-access.js',
    'ui/team-room.css', 'ui/team-room.js', 'ui/vendor/liquid-glass.LICENSE',
    'ui/vendor/liquid-glass.js', 'ui/workspace-events.js', 'ui/workspace.css',
    'ui/workspaces.js',
))

WORKBENCH_MCP = WORKBENCH + "workbench-mcp.mjs"
CHAT_SKILL = WORKBENCH + "skills/hippo-chat/SKILL.md"
PRODUCT_VERSION = "1.2.0-preview.8"
PRODUCT_PROFILE = "workbench-product-preview"
PROJECT_MAP_WORKER = "project-map-worker.cjs"
PRODUCT_CARRIERS = ("cognition_manager.py", "catalog-readiness-mcp.mjs",
                    "maintenance_launcher.py", "maintenance_build.py", "maintenance_probe.cjs", "maintenance_loader.mjs")
CREDENTIALS_MODULE = "node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js"
PWSH_MODULE = "node_modules/@deepseek-ai/dsh-pwsh-local/lib/index.js"


def product_resources(app: Path):
    """Product-owned UI modules are served and checked from this installation."""
    ui = app / WORKBENCH / "ui"
    return [WORKBENCH + "ui/" + path.name for path in sorted(ui.iterdir())
            if path.is_file() and not path.is_symlink() and path.suffix in {".js", ".css"}]


def governed_artifacts(app: Path, *, approval_receipts=False, desktop_assets=False, cognition=False, workbench_mcp=False,
                       chat_completions=False, product=False, chat_profile=False, bounded_logs=False, bound_shell_cwd=False, parallel_project_map=False):
    names = set(H35_ARTIFACTS)
    if approval_receipts:
        names.add(APPROVAL_MODULE)
    if desktop_assets:
        names.update(W3_DESKTOP_ARTIFACTS)
    if product:
        names.update(product_resources(app))
        names.update(WORKBENCH + item for item in PRODUCT_CARRIERS)
    if workbench_mcp:
        names.add(WORKBENCH_MCP)
    if parallel_project_map:
        names.add(WORKBENCH + PROJECT_MAP_WORKER)
    if chat_completions:
        names.add(PI_AI_MODULE)
    if chat_profile:
        names.update(product_resources(app))
        names.add(CHAT_SKILL)
        names.add(WORKBENCH + "handoff_cli.py")
    if bounded_logs:
        names.add(WORKBENCH + "launcher_logs.py")
    if bound_shell_cwd:
        names.add(PWSH_MODULE)
    if cognition:
        names.add(COGNITIVE_WHEEL)
        names.update(WORKBENCH + name for name in ("launch.py", "installation.py", "runtime_context.py", "cognitive_desktop.py",
                                                   "README.md", "THIRD_PARTY_NOTICES.md"))
    folder = "node_modules/@deepseek-ai/dsh-tools/lib/"
    for entry in ("index.js", "pipeline.js"):
        source = (app / folder / entry).read_text("utf-8")
        names.update(folder + chunk for chunk in re.findall(r"""["']\./(shared-[A-Za-z0-9_-]+\.js)["']""", source))
    return sorted(names)


def release_at(app: Path):
    manifest = app / "hippo-release.json"
    if not manifest.is_file():
        return None
    data = json.loads(manifest.read_bytes())
    format_version = data.get("format")
    version = data.get("version")
    cognition = "cognitiveRuntime" in data
    if cognition and (format_version not in (3, 4) or data["cognitiveRuntime"] != COGNITIVE_IDENTITY
                      or data.get("artifacts", {}).get(COGNITIVE_WHEEL) != COGNITIVE_IDENTITY["sha256"]):
        raise ValueError("Invalid Cognitive Runtime installation identity")
    if format_version in (2, 3, 4):
        expected = governed_artifacts(app, approval_receipts=data.get("nativeApprovalReceipts") is True,
                                      desktop_assets=format_version >= 3, cognition=cognition, product=format_version == 4,
                                      workbench_mcp=data.get("workbenchMcp") is True,
                                      chat_completions=data.get("genericChatCompletions") is True,
                                      chat_profile=data.get("nativeChatProfile") is True,
                                      bounded_logs=data.get("boundedDiagnostics") is True,
                                      bound_shell_cwd=data.get("boundPowerShellDirectory") is True,
                                      parallel_project_map=data.get("parallelProjectMap") is True)
    else:
        expected = LEGACY_ARTIFACTS if version == "0.7.0" else V11_ARTIFACTS if version in {"1.1.0", "1.1.1"} else ARTIFACTS
    if (format_version not in (1, 2, 3, 4) or data.get("dshBase") != PIN
            or not re.fullmatch(r"[a-f0-9]{40}", data.get("revision", ""))
            or set(data.get("artifacts", {})) != set(expected)):
        raise ValueError("Invalid Hippo installation manifest")
    for name in data["artifacts"]:
        if hashlib.sha256((app / name).read_bytes()).hexdigest() != data["artifacts"][name]:
            raise ValueError("Hippo kernel file changed: " + name)
    return data
