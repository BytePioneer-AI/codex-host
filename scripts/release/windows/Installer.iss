[Setup]
AppId={{8A7B4E80-A650-4D47-9D05-8D4D7F13E67E}
AppName=CodexHost
AppVersion={#ProductVersion}
AppPublisher=CodexHost
DefaultDirName={localappdata}\Programs\codexhost
DefaultGroupName=CodexHost
DisableProgramGroupPage=yes
UsePreviousTasks=yes
PrivilegesRequired=lowest
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
Compression=lzma
SolidCompression=yes
WizardStyle=modern
WizardImageFile=wizard-banner.bmp
WizardSmallImageFile=wizard-small.bmp
WizardImageStretch=yes
UninstallDisplayName=CodexHost
SetupIconFile=..\..\..\crates\launcher\assets\codexhost.ico
UninstallDisplayIcon={app}\bin\codexhost-start.exe

#if Architecture == "x64"
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#else
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#endif

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
; Extract the new helper before touching an existing installation, including older versions.
Source: "{#PayloadRoot}\libexec\codexhost-updater.exe"; DestName: "codexhost-install-helper.exe"; Flags: dontcopy
; Recursively includes libexec\codexhost-shell\* (Electron desktop shell runtime and resources).
Source: "{#PayloadRoot}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[InstallDelete]
; Clean up legacy standalone shell binary and prior Electron shell files before extracting the new tree.
Type: files; Name: "{app}\libexec\codexhost-shell.exe"
Type: filesandordirs; Name: "{app}\libexec\codexhost-shell"
; Remove legacy lowercase shortcuts before [Icons] recreates them so NTFS updates filename casing.
Type: files; Name: "{userdesktop}\codexhost.lnk"; Check: ReplaceDesktopShortcut
Type: files; Name: "{userprograms}\codexhost.lnk"
Type: files; Name: "{userprograms}\codexhost console.lnk"

[Icons]
Name: "{userdesktop}\CodexHost"; Filename: "{app}\bin\codexhost-start.exe"; WorkingDir: "{app}"; Tasks: desktopicon
Name: "{userprograms}\CodexHost"; Filename: "{app}\bin\codexhost-start.exe"; WorkingDir: "{app}"; AppUserModelID: "com.codexhost.shell"
Name: "{userprograms}\CodexHost Console"; Filename: "{app}\bin\codexhost-start.exe"; Parameters: "--console"; WorkingDir: "{app}"

[Dirs]
Name: "{app}"

[UninstallRun]
Filename: "{app}\bin\codexhost.exe"; Parameters: "stop"; Flags: runhidden; RunOnceId: "StopCodexhostServices"
Filename: "{app}\bin\codexhost.exe"; Parameters: "autostart off"; Flags: runhidden; RunOnceId: "DisableCodexhostAutostart"
Filename: "{app}\bin\codexhost.exe"; Parameters: "shortcut remove --windows-taskbar"; Flags: runhidden; RunOnceId: "RemoveCodexhostTaskbarShortcut"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\libexec\codexhost-shell"
Type: filesandordirs; Name: "{app}"

[Messages]
UninstalledAll=%1 was successfully removed from your computer.%n%nTailscale Serve configuration is still retained. Run "tailscale serve status" to check it. If the HTTPS 443 root path points to CodexHost, remove only that path with "tailscale serve --https=443 --set-path=/ off" (use the actual HTTPS port if different).

[Code]
var
  DesktopTaskInitialized: Boolean;

procedure InitializeWizard;
var
  Dir, Drive: String;
begin
  { Released Updaters pass canonical Windows paths in /DIR. Both Inno's
    directory validation and the helper's trailing \. need a normal path. }
  Dir := WizardDirValue;
  if Copy(Dir, 1, 4) <> '\\?\' then
    Exit;
  { Do not redirect a verbatim-only name to a different directory. }
  if (Pos('.\', AddBackslash(Dir)) <> 0) or (Pos(' \', AddBackslash(Dir)) <> 0) then
    Exit;
  Drive := UpperCase(Copy(Dir, 5, 1));
  if SameText(Copy(Dir, 5, 4), 'UNC\') and (Length(Dir) > 8) then
    WizardForm.DirEdit.Text := '\\' + Copy(Dir, 9, MaxInt)
  else if (Drive >= 'A') and (Drive <= 'Z') and (Copy(Dir, 6, 2) = ':\') then
    WizardForm.DirEdit.Text := Copy(Dir, 5, MaxInt);
end;

function ExistingInstallation: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\bin\codexhost-start.exe'));
end;

function ReplaceDesktopShortcut: Boolean;
begin
  { A fresh install with the task unchecked must leave existing files alone. }
  Result := ExistingInstallation or WizardIsTaskSelected('desktopicon');
end;

procedure CurPageChanged(CurPageID: Integer);
var
  I: Integer;
  Arg: String;
begin
  { Inno has applied previous tasks by this point, including in silent mode.
    Only set the initial default so Back and Next keep the user's edits. }
  if (CurPageID <> wpSelectTasks) or DesktopTaskInitialized then
    Exit;
  DesktopTaskInitialized := True;
  for I := 1 to ParamCount do begin
    Arg := Uppercase(ParamStr(I));
    if (Pos('/TASKS=', Arg) = 1) or (Pos('/MERGETASKS=', Arg) = 1) or
       (Pos('/LOADINF=', Arg) = 1) then
      Exit;
  end;
  { Check before InstallDelete removes the legacy lowercase shortcut. }
  if ExistingInstallation and
     not FileExists(ExpandConstant('{userdesktop}\CodexHost.lnk')) then
    WizardSelectTasks('!desktopicon');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Result := '';
  try
    ExtractTemporaryFile('codexhost-install-helper.exe');
    { PrepareToInstall runs after Install is clicked, before the file-in-use check.
      Append a dot so even a drive-root destination has no trailing argument backslash. }
    if not ExecAndLogOutput(
      ExpandConstant('{tmp}\codexhost-install-helper.exe'),
      'prepare-install --install-root ' + AddQuotes(AddBackslash(ExpandConstant('{app}')) + '.'),
      ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ResultCode, nil) then
      Result := 'Could not start CodexHost installation preparation: ' + SysErrorMessage(ResultCode)
    else if ResultCode <> 0 then begin
      Log(Format('codexhost installation preparation failed with exit code %d', [ResultCode]));
      Result := 'Could not close the running CodexHost installation. Close CodexHost and try again.';
    end;
  except
    Result := 'Could not prepare CodexHost installation: ' + GetExceptionMessage;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ShellDir: String;
  ResultCode: Integer;
begin
  if CurStep <> ssPostInstall then
    Exit;
  ShellDir := ExpandConstant('{app}\libexec\codexhost-shell');
  if not ExecAndLogOutput(
    ExpandConstant('{sys}\icacls.exe'),
    AddQuotes(ShellDir) + ' /grant *S-1-15-2-1:(OI)(CI)(RX)',
    ExpandConstant('{sys}'), SW_HIDE, ewWaitUntilTerminated, ResultCode, nil) then
    Log('Could not start icacls for the Electron shell: ' + SysErrorMessage(ResultCode))
  else if ResultCode <> 0 then
    Log(Format('Could not grant Electron shell access to All Application Packages (exit code %d)', [ResultCode]));
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AumidSubKey: String;
  IconUri: String;
  NormalizedIconUri: String;
  AppPrefix: String;
begin
  if CurUninstallStep <> usPostUninstall then
    Exit;
  AumidSubKey := 'Software\Classes\AppUserModelId\com.codexhost.shell';
  if not RegKeyExists(HKEY_CURRENT_USER, AumidSubKey) then
    Exit;
  IconUri := '';
  if RegQueryStringValue(HKEY_CURRENT_USER, AumidSubKey, 'IconUri', IconUri) then begin
    NormalizedIconUri := Trim(IconUri);
    if CompareText(Copy(NormalizedIconUri, 1, 8), 'file:///') = 0 then
      Delete(NormalizedIconUri, 1, 8);
    StringChangeEx(NormalizedIconUri, '/', '\', True);
  end else
    NormalizedIconUri := '';
  AppPrefix := AddBackslash(ExpandConstant('{app}'));
  if (NormalizedIconUri <> '') and
     (CompareText(Copy(NormalizedIconUri, 1, Length(AppPrefix)), AppPrefix) = 0) then begin
    if RegDeleteKeyIncludingSubkeys(HKEY_CURRENT_USER, AumidSubKey) then
      Log('Removed HKCU\' + AumidSubKey)
    else
      Log('Could not remove HKCU\' + AumidSubKey);
  end else
    Log('Retained HKCU\' + AumidSubKey + ' because IconUri is missing or points outside this installation: ' + IconUri);
end;
