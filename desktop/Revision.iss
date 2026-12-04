#ifndef AppVersion
  #error AppVersion must be supplied
#endif
#ifndef SourceDir
  #error SourceDir must be supplied
#endif
#ifndef OutputDir
  #error OutputDir must be supplied
#endif
#ifndef IconFile
  #error IconFile must be supplied
#endif
#ifndef WebViewBootstrap
  #error WebViewBootstrap must be supplied
#endif

[Setup]
AppId={{61F8161F-2B70-4F6A-B327-97500C8226BF}
AppName=Revision
AppVersion={#AppVersion}
AppPublisher=Mixlazer
AppPublisherURL=https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review
DefaultDirName={localappdata}\Programs\Revision
DefaultGroupName=Revision
DisableDirPage=no
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=Revision-Setup-{#AppVersion}-win-x64
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\Revision.exe
AppMutex=Local\RevisionDesktop
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#WebViewBootstrap}"; DestName: "MicrosoftEdgeWebView2Setup.exe"; Flags: dontcopy

[Icons]
Name: "{autoprograms}\Revision"; Filename: "{app}\Revision.exe"; WorkingDir: "{app}"; AppUserModelID: "Mixlazer.Revision"
Name: "{autodesktop}\Revision"; Filename: "{app}\Revision.exe"; WorkingDir: "{app}"; AppUserModelID: "Mixlazer.Revision"

[Run]
Filename: "{app}\Revision.exe"; Description: "{cm:LaunchProgram,Revision}"; Flags: nowait postinstall skipifsilent

[Code]
const
  RuntimeKey = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function HasRuntime(Root: Integer): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(Root, RuntimeKey, 'pv', Version)
    and (Version <> '') and (Version <> '0.0.0.0');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Result := '';
  if HasRuntime(HKLM32) or HasRuntime(HKLM64) or HasRuntime(HKCU) then
    Exit;
  ExtractTemporaryFile('MicrosoftEdgeWebView2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebView2Setup.exe'),
    '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Result := 'Microsoft Edge WebView2 Runtime could not start.'
  else if ResultCode <> 0 then
    Result := 'Microsoft Edge WebView2 Runtime setup failed. Connect to the internet or install WebView2 first.';
end;
