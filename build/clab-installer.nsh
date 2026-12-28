; Included only by the assisted Windows installer. Keep electron-builder's
; app ID, previous uninstaller, elevation and user-data handling intact.
!ifndef BUILD_UNINSTALLER
  !include "${BUILD_RESOURCES_DIR}\clab-shortcuts.nsh"
  Var clabUpgradeMode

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
