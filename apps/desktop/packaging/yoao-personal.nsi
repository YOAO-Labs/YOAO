; YOAO Personal Desktop Per-User Windows Installer (Zero UAC)
; Installs strictly under %LOCALAPPDATA%\Programs\YOAO Personal.
; Application data lives separately under %LOCALAPPDATA%\YOAO Personal.
; Uninstaller preserves user data by default and NEVER deletes authorized original folders.

!include "MUI2.nsh"
!include "LogicLib.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "0.1.0"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined when invoking makensis"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined when invoking makensis"
!endif

Name "YOAO Personal ${APP_VERSION}"
OutFile "${OUT_FILE}"
Unicode True
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\YOAO Personal"
InstallDirRegKey HKCU "Software\YOAO\PersonalDesktop" "InstallDir"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Section "YOAO Personal Desktop" SecMain
  ; Pre-create resources\runtime with inheritable RX for the YOAO Windows runtime restricting SID
  ; (S-1-9-1498366287-1 in native/crates/yoao-os/src/windows_role.rs) so restricted service roles
  ; can execute bundled Python and read runtime libraries under per-user %LOCALAPPDATA%\Programs.
  CreateDirectory "$INSTDIR\resources\runtime"
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$p='$INSTDIR\resources\runtime'; $$acl=Get-Acl -LiteralPath $$p; $$sid=[System.Security.Principal.SecurityIdentifier]'S-1-9-1498366287-1'; $$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($$sid,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'); $$acl.AddAccessRule($$rule); Set-Acl -LiteralPath $$p -AclObject $$acl"`

  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateDirectory "$SMPROGRAMS\YOAO Personal"
  CreateShortcut "$SMPROGRAMS\YOAO Personal\YOAO Personal.lnk" "$INSTDIR\electron.exe" "" "$INSTDIR\resources\icons\yoao-personal.ico"
  CreateShortcut "$SMPROGRAMS\YOAO Personal\Uninstall YOAO Personal.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\YOAO Personal.lnk" "$INSTDIR\electron.exe" "" "$INSTDIR\resources\icons\yoao-personal.ico"

  WriteRegStr HKCU "Software\YOAO\PersonalDesktop" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\YOAO\PersonalDesktop" "Version" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal" "DisplayName" "YOAO Personal"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal" "Publisher" "YOAO Labs"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal" "NoRepair" 1
SectionEnd

Section "Uninstall"
  ; Remove shortcuts and application directory only.
  ; User data under $LOCALAPPDATA\YOAO Personal is preserved by default.
  ; Authorized user original folders are NEVER touched.
  Delete "$DESKTOP\YOAO Personal.lnk"
  RMDir /r "$SMPROGRAMS\YOAO Personal"
  RMDir /r "$INSTDIR"

  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal"
  DeleteRegKey HKCU "Software\YOAO\PersonalDesktop"

  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
    "YOAO Personal 程序已卸载。您的项目数据与已缓存模型默认保留在：$LOCALAPPDATA\YOAO Personal（已授权的本地原图目录永不删除）。$\r$\n$\r$\n是否同时删除应用数据目录（不含本地原图）？" \
    /SD IDNO IDYES remove_data IDNO keep_data
  remove_data:
    RMDir /r "$LOCALAPPDATA\YOAO Personal"
  keep_data:
SectionEnd
