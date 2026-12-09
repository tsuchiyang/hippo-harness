# Hippo desktop workbench

Hippo opens a local Electron workspace for conversations and project tasks. Messages, tool calls, project permissions, reviews and approvals use native DeepSeek Harness services. Hippocampus Runtime stores task context, verifies evidence and recovers work across windows. The Settings panel connects model providers and controls language, credentials, tools and MCP services.

In an assembled source checkout, run the app with Python 3.12 and Node 24. Compile the desktop backend with `build_workbench.py`. Use `source_runtime.py` to bind a wheel from the matching public Runtime checkout and enable cognitive memory. Then use `launch.py` or `Start-Hippo.ps1`. The `--backend-only` flag starts the local DSH profile without a desktop window. The `--home` option selects a separate state directory. Source installation, exact revisions and build commands are in the [Hippo Harness README](https://github.com/tsuchiyang/hippo-harness#readme).

[Third-party UI notices](THIRD_PARTY_NOTICES.md)
