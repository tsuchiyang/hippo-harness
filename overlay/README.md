# Hippo Harness

This checkout contains the complete public source of the Windows Hippo Harness workbench on its pinned DeepSeek Harness base. The desktop entry is [hippo.ts](apps/cli/integrations/hippocampus/workbench/hippo.ts). The Python launcher is [launch.py](apps/cli/integrations/hippocampus/workbench/launch.py).

Use Python 3.12, Node 24 and pnpm 11.28.5. Run `corepack pnpm install --frozen-lockfile` and `corepack pnpm run build:artifacts`. Run `python apps/cli/integrations/hippocampus/workbench/build_workbench.py --verify-release`. Bind the wheel built from the matching public Hippocampus Runtime using `apps/cli/integrations/hippocampus/workbench/source_runtime.py`, then start the desktop launcher.

[Complete build and launch instructions](https://github.com/tsuchiyang/hippo-harness#build-and-open-the-windows-workbench) · [Registered tasks](apps/cli/integrations/hippocampus/README.md) · [Upstream DSH documentation](https://github.com/deepseek-ai/deepseek-harness/tree/2e39e70496aa02986ca6a820c5d497e816b69d7e/docs) · [License](LICENSE) · [DSH third-party notices](THIRD_PARTY_NOTICES.md) · [Desktop UI notices](apps/cli/integrations/hippocampus/workbench/THIRD_PARTY_NOTICES.md)
