# Hippo Harness

Hippo Harness is a Windows desktop workbench for local software projects. The same workspace holds the conversation, project files, tools and approvals. DeepSeek Harness runs the agent loop. Hippocampus Runtime supplies task memory, evidence checks and recovery across context windows.

Hippo Harness 是面向本地项目的桌面工作台。对话、文件检查、工具审批和任务交接在同一工作区完成。下方命令从公开源码还原并启动 Windows 桌面版。

## Source release

The source release is based on Windows Phase 2A, product revision `2b4cf31c9cf65f96930c7e6f4815679d3b85eb3a`. Browse the desktop, renderer, provider adapters, modified DSH modules and offline tests in [overlay](overlay/). The rest of the workspace comes from the exact public DeepSeek Harness commit recorded in [source-lock.json](source-lock.json).

[Desktop entry](overlay/apps/cli/integrations/hippocampus/workbench/hippo.ts) · [Python launcher](overlay/apps/cli/integrations/hippocampus/workbench/launch.py) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/2e39e70496aa02986ca6a820c5d497e816b69d7e) · [Hippocampus Runtime](https://github.com/tsuchiyang/hippocampus-runtime)

## Assemble the source

From this release repository, choose a new directory. Python 3.12 and Git are required. On Windows, `py -3.12` may replace `python`. The assembler fetches the fixed public upstream, applies the included source files, verifies the complete Git tree and creates a local checkout.

```powershell
python assemble.py ../hippo-workbench
```

To work offline, supply a local Git checkout or bare mirror containing the upstream commit.

```powershell
python assemble.py ../hippo-workbench --local-upstream ../deepseek-harness
```

## Build and open the Windows workbench

Choose a short Windows checkout path for pnpm’s workspace links. Use Windows x64, Node 24.9 or later in the 24.x series, pnpm 11.28.5, Python 3.12, Git and uv. The reference desktop used Node 24.19.0. See the upstream development guide for Rust and host build prerequisites. [Development guide](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/docs/development.md)

Start from the release repository containing `assemble.py`. Build the public Runtime wheel, then install it in the Runtime's own environment. The workbench checks the wheel's version and packaged modules against the Runtime checkout and pins its digest in the local Git metadata.

```powershell
git clone https://github.com/tsuchiyang/hippocampus-runtime.git ../hippocampus-runtime
$lock = Get-Content source-lock.json -Raw | ConvertFrom-Json
$runtime = (Resolve-Path ../hippocampus-runtime).Path
git -C $runtime fetch --depth=1 origin $lock.runtime.publicCommit
git -C $runtime checkout --detach $lock.runtime.publicCommit
$workbench = (Resolve-Path ../hippo-workbench).Path
Push-Location $runtime
uv venv --python 3.12
uv build --no-sources --wheel
$wheel = (Get-Item 'dist/codex_memory_runtime-0.1.0a1+hippo.preview.1-py3-none-any.whl').FullName
if ((Get-FileHash $wheel -Algorithm SHA256).Hash -ne $lock.runtime.productWheelSHA256) { throw 'Runtime wheel digest mismatch' }
uv pip install --python .venv/Scripts/python.exe $wheel
Pop-Location

Set-Location $workbench
corepack pnpm install --frozen-lockfile
corepack pnpm run build:artifacts
$integration = 'apps/cli/integrations/hippocampus/workbench'
$python = Join-Path $runtime '.venv/Scripts/python.exe'
& $python -B "$integration/build_workbench.py" --verify-release
& $python -B "$integration/source_runtime.py" $runtime $wheel
& $python -I -B "$integration/launch.py" --runtime $runtime --python $python
```

If installation deferred Electron's binary download, run `node apps/desktop/node_modules/electron/install.js`. Use `--backend-only` to start the local profile without opening Electron. The optional `--home` argument selects a dedicated state directory. To submit model tasks, configure a provider in **Settings → Models and API**. The separate registered-task CLI accepts a loopback provider, a Git project and explicit verification checks. [Registered-task guide](overlay/apps/cli/integrations/hippocampus/README.md)

## Offline checks

From the assembled checkout, run these tests using synthetic inputs.

```powershell
python -B -m unittest discover -s apps/cli/integrations/hippocampus -p test_responses_gateway.py
python -B -m unittest discover -s apps/cli/integrations/hippocampus/workbench -p test_runtime_worker.py
node --import tsx/esm --test apps/cli/integrations/hippocampus/workbench/window-calibration-archive.test.mjs
```

On Windows x64, the source release passed all eight upstream artifact build stages. The rebuilt backend served the desktop homepage and reported the pinned Runtime version through its authenticated local API. The smoke test used a fresh profile and made zero model requests.

## Public-source changes

This release uses a neutral desktop mark, a verified wheel binding for source-built Runtime distributions, portable example paths and operator-supplied rates for offline archive calibration. The CLI declares the workbench’s direct dependencies for a standard pnpm workspace. The 300-file navigation fixture draws from public workbench and DSH sources. The standalone backend compiled with esbuild 0.28.2 matches the Windows delivery SHA-256, `c9879635dff5dff23127abef5e7ee0edac69798e1230531ce81671c2a29c6b44`. The archived Windows build used Runtime `0.1.0a1+hippo.preview.1` from `3d397361cab804ae1e752464220aab1203f5b39b`. This repository distributes source. It excludes workstation-specific evaluation suites, private histories, credentials and historical binary distributions.

## License

Hippo Harness contributors' changes and DeepSeek Harness use the MIT License. Third-party components retain their respective copyright and license notices. [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
