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
# Read the Unicode shell-link interface. WScript.Shell can return an ANSI target on an en-US runner.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class RevisionShortcut
{
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path,
                     int capacity, IntPtr findData, uint flags);
    }

    public static string ReadTarget(string shortcut)
    {
        object link = new ShellLink();
        try
        {
            ((IPersistFile)link).Load(shortcut, 0);
            var path = new StringBuilder(260);
            ((IShellLinkW)link).GetPath(path, path.Capacity, IntPtr.Zero, 0);
            return path.ToString();
        }
        finally
        {
            Marshal.FinalReleaseComObject(link);
        }
    }
}
'@
$Target = [RevisionShortcut]::ReadTarget($Shortcut)
if (-not $Target -or -not (Test-Path -LiteralPath $Target -PathType Leaf)) {
    throw "Shortcut has no installed target: $Target"
}
python -c "import os,sys; raise SystemExit(0 if os.path.samefile(sys.argv[1],sys.argv[2]) else 1)" $Target $Exe
if ($LASTEXITCODE -ne 0) { throw "Shortcut points at a different application: $Target" }
if (-not (Get-ChildItem $Install -Recurse -Filter WebView2Loader.dll)) { throw 'WebView2 loader is missing.' }
$Process = Start-Process $Target -Wait -PassThru -ArgumentList @('--smoke-test', """$Report""")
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
