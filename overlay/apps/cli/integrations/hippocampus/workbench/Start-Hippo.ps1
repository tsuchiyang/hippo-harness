param([string]$StateHome = "$env:LOCALAPPDATA/HippocampusHarness/workbench", [string]$RuntimePath, [string]$PythonPath, [switch]$AllowModelConnections, [string[]]$PluginPatch, [string]$OperationOrigin)
$ErrorActionPreference = 'Stop'
$windowRecord = Join-Path $StateHome 'desktop-window.json'
if (Test-Path -LiteralPath $windowRecord) {
    $windowInfo = Get-Content -LiteralPath $windowRecord -Raw | ConvertFrom-Json
    $desktop = Get-Process -Id $windowInfo.pid -ErrorAction SilentlyContinue
    if ($desktop -and $desktop.Path -eq $windowInfo.executable -and $desktop.MainWindowTitle -eq 'Hippo') {
        (New-Object -ComObject WScript.Shell).AppActivate($desktop.Id) | Out-Null
        exit 0
    }
}
if (-not $RuntimePath) { $RuntimePath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../../../../hippocampus-runtime')) }
if (-not $PythonPath) { $PythonPath = Join-Path $RuntimePath '.venv/Scripts/python.exe' }
$launchArgs = @('-I', '-B', (Join-Path $PSScriptRoot 'launch.py'), '--home', $StateHome, '--runtime', $RuntimePath, '--python', $PythonPath)
if ($AllowModelConnections) { $launchArgs += '--allow-model-connections' }
foreach ($overlay in $PluginPatch) { $launchArgs += @('--plugin-patch', (Resolve-Path -LiteralPath $overlay).Path) }
if ($OperationOrigin) { $launchArgs += @('--operation-origin', $OperationOrigin) }
& $pythonPath @launchArgs
exit $LASTEXITCODE
