param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Setup = Join-Path $Root "dist\windows\release\Revision-Setup-$Version-win-x64.exe"
$Temp = Join-Path $env:RUNNER_TEMP "revision-test-$([Guid]::NewGuid().ToString('N'))"
$Install = Join-Path $Temp 'Установленная Ревизия'
$Report = Join-Path $Temp 'smoke.json'
$Log = Join-Path $Temp 'install.log'
$Shortcut = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Revision.lnk'
New-Item $Temp -ItemType Directory | Out-Null
$Installer = Start-Process $Setup -Wait -PassThru -ArgumentList @(
    '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/DIR=""$Install""", "/LOG=""$Log"""
)
if ($Installer.ExitCode -ne 0) { Get-Content $Log -Tail 35; throw "Installer exit $($Installer.ExitCode)" }
$Exe = Join-Path $Install 'Revision.exe'
if (-not (Test-Path $Shortcut)) { throw 'Desktop shortcut is missing.' }
$Link = (New-Object -ComObject WScript.Shell).CreateShortcut($Shortcut)
if ($Link.TargetPath -ne $Exe) { throw "Shortcut target is not the installed application: $($Link.TargetPath)" }
if (-not (Get-ChildItem $Install -Recurse -Filter WebView2Loader.dll)) { throw 'WebView2 loader is missing.' }
$Process = Start-Process $Exe -Wait -PassThru -ArgumentList @('--smoke-test', """$Report""")
if (-not (Test-Path $Report)) { throw "No installed application report, exit $($Process.ExitCode)" }
$Details = Get-Content $Report -Raw | ConvertFrom-Json
if ($Process.ExitCode -ne 0 -or -not $Details.ok -or $Details.version -ne $Version) {
    throw "Installed application smoke test failed: $($Details.error)"
}
$Uninstaller = Get-ChildItem $Install -Filter 'unins*.exe' | Select-Object -First 1
$Result = Start-Process $Uninstaller.FullName -Wait -PassThru -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART')
if ($Result.ExitCode -ne 0 -or (Test-Path $Exe) -or (Test-Path $Shortcut)) {
    throw 'Installed executable or shortcut remained after uninstall.'
}
Write-Host "Verified Windows setup, desktop shortcut, bundled launcher, Unicode workspace, and uninstall."
