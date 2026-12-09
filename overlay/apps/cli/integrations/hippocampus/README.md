# Hippocampus registered tasks

This CLI drives a registered task against a dedicated DeepSeek Harness profile. The local provider accepts an operator-controlled HTTP endpoint on loopback. Hippocampus Runtime freezes task inputs and verification checks. The desktop launcher is in [workbench/](workbench/README.md).

Copy [example-control.json](example-control.json) outside the source checkout. Supply absolute paths to your Python interpreter, Runtime source checkout, Git work project and verification commands. The example registers a single edit to a fictional text file. Keep the state directory outside both the checked-out source and the target project.

From the assembled repository, run the following PowerShell commands after installing the dependencies described in the Hippo Harness repository README.

```powershell
$cli = 'apps/cli/integrations/hippocampus/hippocampus_harness.py'
$python = (Resolve-Path '../hippocampus-runtime/.venv/Scripts/python.exe').Path
$state = Join-Path $env:LOCALAPPDATA 'HippoHarness-registered'
$control = (Resolve-Path '../my-control.json').Path
& $python -I -B $cli --home $state doctor $control
$prepared = (& $python -I -B $cli --home $state prepare $control) | ConvertFrom-Json
& $python -I -B $cli --home $state run $control $prepared.runId
& $python -I -B $cli --home $state report $control $prepared.runId
```

The operator owns the checks configured in the control file. A task starts a provider request only when submitted. The CLI also supports stopping, resuming and exporting a registered run. Invoke it with `--help` for argument order.
