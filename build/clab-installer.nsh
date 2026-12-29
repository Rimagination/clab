; Included only by the assisted Windows installer. Keep electron-builder's
; app ID, previous uninstaller, elevation and user-data handling intact.
!include LogicLib.nsh

  ; Do not let the stock silent installer terminate an active agent or
  ; another copy of Clab. Wait for the normal shutdown, including the
  ; background service. nsProcess returns 603 only when no match exists.
  !macro customCheckAppRunning
    StrCpy $R8 0
    clabWaitForExit:
      nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
      Pop $R9
      StrCmp $R9 603 clabExited
      ${If} ${Silent}
        IntOp $R8 $R8 + 1
        IntCmp $R8 240 clabBusy 0 clabBusy
        Sleep 250
        Goto clabWaitForExit
      ${Else}
        ${If} $R9 == 0
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Clab.exe 仍在运行。请等待任务结束，退出 Clab 后重试。$\r$\nClab.exe is running. Wait for tasks to finish, quit Clab and retry." IDRETRY clabWaitForExit
        ${Else}
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法检查 Clab 的运行状态（错误码 $R9）。请重试。$\r$\nCould not check for Clab.exe (code $R9). Please retry." IDRETRY clabWaitForExit
        ${EndIf}
      ${EndIf}
    clabBusy:
      SetErrorLevel 32
      Quit
    clabExited:
  !macroend

!ifndef BUILD_UNINSTALLER
  !include "${BUILD_RESOURCES_DIR}\clab-shortcuts.nsh"
  Var clabUpgradeMode
  Var clabSavedWork
  !include "${BUILD_RESOURCES_DIR}\clab-staging.nsh"

  ; Some older agents wrote work to .tmp relative to the installed EXE.
  ; The old uninstaller removes its entire tree. Move this directory intact
  ; on the same volume, and never overwrite a previous backup.
  Function ClabSaveWork
    ${If} ${FileExists} "$INSTDIR\.tmp\*.*"
      ClearErrors
      Rename "$INSTDIR\.tmp" "$INSTDIR.clab-work"
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONSTOP "无法保留 $INSTDIR\.tmp，已停止安装。$\r$\nCannot preserve .tmp. Installation stopped." /SD IDOK
        SetErrorLevel 33
        Abort
      ${EndIf}
      StrCpy $clabSavedWork "$INSTDIR.clab-work"
    ${EndIf}
  FunctionEnd

  Function ClabRestoreWork
    ${If} $clabSavedWork != ""
      CreateDirectory "$INSTDIR"
      ClearErrors
      Rename "$clabSavedWork" "$INSTDIR\.tmp"
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONEXCLAMATION "工作文件已保留在 $clabSavedWork。$\r$\nWork files saved in $clabSavedWork." /SD IDOK
      ${Else}
        StrCpy $clabSavedWork ""
      ${EndIf}
    ${EndIf}
  FunctionEnd

  Function .onInstFailed
    Call ClabRestoreWork
    Call ClabCleanStage
  FunctionEnd

  ; initMultiUser has already resolved HKCU/HKLM and any explicit /D override.
  ; Never choose between two existing installs or trust a stale registry entry.
  !macro customInit
    StrCpy $clabUpgradeMode ""
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${AndIf} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
      ${If} $hasPerUserInstallation == 1
      ${AndIf} $hasPerMachineInstallation == 0
      ${AndIf} $INSTDIR == $perUserInstallationFolder
        StrCpy $clabUpgradeMode "current"
      ${ElseIf} $hasPerMachineInstallation == 1
      ${AndIf} $hasPerUserInstallation == 0
      ${AndIf} $INSTDIR == $perMachineInstallationFolder
        StrCpy $clabUpgradeMode "all"
      ${EndIf}
    ${EndIf}
    ; In-app upgrades may skip the wizard only for a unique, registered
    ; installation. Never infer an install directory from a portable copy.
    ${If} $clabUpgradeMode != ""
      ${GetParameters} $R8
      ClearErrors
      ${GetOptions} $R8 "--clab-update" $R9
      ${IfNot} ${Errors}
        SetSilent silent
      ${EndIf}
      ClearErrors
    ${EndIf}
    ; The stock install section skips CHECK_APP_RUNNING in the elevated child.
    !ifdef UAC_IsInnerInstance
      ${If} ${UAC_IsInnerInstance}
        !insertmacro customCheckAppRunning
      ${EndIf}
    !endif
  !macroend

  !macro customInstallMode
    ${If} $clabUpgradeMode == "current"
      StrCpy $isForceCurrentInstall 1
    ${ElseIf} $clabUpgradeMode == "all"
      StrCpy $isForceMachineInstall 1
    ${EndIf}
  !macroend

  ; Show the directory picker only for a new install. The stock page also
  ; rewrites an existing directory if its name does not contain "Clab".
  !macro customPageAfterChangeDir
    Function ClabDirectoryPre
      ${If} $clabUpgradeMode != ""
      ${OrIf} ${isUpdated}
        Abort
      ${EndIf}
    FunctionEnd
    ; MUI commits the selected directory after the leave callback. Normalize
    ; it on entry to the install page, like the stock assisted installer.
    Function ClabInstallPre
      ${If} $clabUpgradeMode != ""
      ${OrIf} ${isUpdated}
        Return
      ${EndIf}
      ${GetFileName} "$INSTDIR" $0
      ${If} $0 != "${APP_FILENAME}"
        StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
      ${EndIf}
    FunctionEnd
    !define MUI_PAGE_CUSTOMFUNCTION_PRE ClabDirectoryPre
    !insertmacro MUI_PAGE_DIRECTORY
    !define MUI_PAGE_CUSTOMFUNCTION_PRE ClabInstallPre
  !macroend

  ; Users may have copied the public shortcut to their own desktop. Process
  ; those copies in the original user's context, not the elevated admin's.
  Function ClabCollectPersonalCopies
    SetShellVarContext current
    StrCpy $R2 "$DESKTOP"
    StrCpy $R3 "$LOCALAPPDATA\Clab\ShortcutBackups"
    Call ClabCollectDesktopCopies
    SetShellVarContext all
  FunctionEnd

  ; Runs after installApplicationFiles, registryAddInstallInfo and addDesktopLink.
  !macro customInstall
    !ifndef CLAB_STAGING_ENABLED
      !error "Missing Clab NSIS hooks. Apply patches/app-builder-lib with patch-package."
    !endif
    Call ClabRestoreWork
    ${IfNot} ${isNoDesktopShortcut}
      StrCpy $R0 "$newDesktopLink"
      StrCpy $R1 "$appExe"
      StrCpy $R2 "$DESKTOP"
      StrCpy $R3 "$LOCALAPPDATA\Clab\ShortcutBackups"
      Call ClabCollectDesktopCopies
      ${If} $installMode == "all"
        ${If} ${UAC_IsInnerInstance}
          !insertmacro UAC_AsUser_Call Function ClabCollectPersonalCopies ${UAC_SYNCREGISTERS}
        ${Else}
          Call ClabCollectPersonalCopies
        ${EndIf}
      ${EndIf}
      ClearErrors
    ${EndIf}
  !macroend
!endif
