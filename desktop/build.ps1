param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$AppVersion = python -c "from review import __version__; print(__version__)"
if ($AppVersion -ne $Version) { throw "Release $Version does not match app version $AppVersion" }

$Iscc = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if (-not $Iscc) {
    $IsccPath = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Inno Setup 6\ISCC.exe'
} else {
    $IsccPath = $Iscc.Source
}
if (-not (Test-Path $IsccPath)) { throw 'Install Inno Setup 6 or add ISCC.exe to PATH.' }

$Destination = Join-Path $Root 'dist\windows\release'
# Inno Setup 6 still encounters Win32 path limits while traversing the bundled dependencies.
$BuildRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('rv-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
New-Item $BuildRoot -ItemType Directory | Out-Null
try {
    $Bundle = Join-Path $BuildRoot 'app'
    $Release = Join-Path $BuildRoot 'release'
    New-Item $Release -ItemType Directory | Out-Null
    $Icon = Join-Path $BuildRoot 'Revision.ico'
    python desktop/make_icon.py $Icon

    $Bootstrap = Join-Path $BuildRoot 'MicrosoftEdgeWebView2Setup.exe'
    Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $Bootstrap
    $Signature = Get-AuthenticodeSignature -FilePath $Bootstrap
    if ($Signature.Status -ne 'Valid' -or $Signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation') {
        throw 'The downloaded WebView2 bootstrapper does not have a valid Microsoft signature.'
    }

    $PyInstallerArgs = @(
        '--noconfirm', '--clean', '--windowed', '--onedir', '--name', 'Revision', '--icon', $Icon,
        '--workpath', (Join-Path $BuildRoot 'work'), '--specpath', $BuildRoot, '--distpath', $Bundle, '--paths', $Root,
        '--add-data', "$Root\web;web", '--add-data', "$Root\examples;examples",
        '--collect-all', 'webview', '--collect-all', 'pythonnet', '--collect-all', 'clr_loader',
        '--hidden-import', 'webview.platforms.edgechromium', '--hidden-import', 'webview.platforms.winforms',
        'desktop/launcher.py'
    )
    python -m PyInstaller @PyInstallerArgs
    $InnoArgs = @(
        "/DAppVersion=$Version", "/DSourceDir=$Bundle\Revision", "/DOutputDir=$Release",
        "/DIconFile=$Icon", "/DWebViewBootstrap=$Bootstrap", 'desktop/Revision.iss'
    )
    & $IsccPath @InnoArgs
    $Setup = Join-Path $Release "Revision-Setup-$Version-win-x64.exe"
    if (-not (Test-Path $Setup)) { throw 'The installer did not build.' }
    $Hash = (Get-FileHash $Setup -Algorithm SHA256).Hash.ToLowerInvariant()
    "$Hash  $(Split-Path -Leaf $Setup)" | Set-Content (Join-Path $Release 'SHA256SUMS.txt') -Encoding ascii
    New-Item $Destination -ItemType Directory -Force | Out-Null
    Copy-Item -LiteralPath $Setup, (Join-Path $Release 'SHA256SUMS.txt') -Destination $Destination -Force
} finally {
    Remove-Item -LiteralPath $BuildRoot -Recurse -Force
}
