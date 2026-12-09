$ErrorActionPreference = 'Stop'
$desktopPath = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktopPath '海马体 Hippo.lnk'
$launcherPath = Join-Path $PSScriptRoot 'Start-Hippo.ps1'
$powershellPath = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$shellLink = New-Object -ComObject WScript.Shell
if (Test-Path -LiteralPath $shortcutPath) {
    $existingShortcut = $shellLink.CreateShortcut($shortcutPath)
    if ($existingShortcut.Arguments -notlike "*$launcherPath*") {
        throw 'The existing shortcut belongs to another application; it has not been changed.'
    }
}
$shortcut = $shellLink.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $powershellPath
$shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $launcherPath + '"'
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.Description = '在海马体中选择模型、输入任务、查看回复和文件'
$shortcut.WindowStyle = 7
$shortcut.Save()
Write-Output $shortcutPath
