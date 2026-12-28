; Native IShellLink inspection. No shell command, script interpreter or link
; execution. All paths are supplied by the installer, never by the shortcut.
!include LogicLib.nsh
!include FileFunc.nsh
!include Win\COM.nsh

; Input $R6 = filename returned by FindFirst, output $0 = 1 for Windows copy
; suffixes only. Accept repeated " - 副本", " - Copy" and numbered copies.
Function ClabIsCopyName
  StrCpy $0 0
  StrCpy $1 $R6 -4
  StrLen $2 "${SHORTCUT_NAME}"
  StrCpy $1 $1 "" $2
  loop:
    StrCpy $2 $1 5
    StrCpy $3 $1 7
    StrCpy $4 $1 2
    ${If} $2 == " - 副本"
      StrCpy $1 $1 "" 5
    ${ElseIf} $3 == " - Copy"
      StrCpy $1 $1 "" 7
    ${ElseIf} $4 == " ("
      StrCpy $1 $1 "" 2
      StrCpy $4 0
      digits:
        StrCpy $2 $1 1
        StrCpy $1 $1 "" 1
        IntOp $3 $2 + 0
        StrCmp $2 $3 0 endDigits
        StrCpy $4 1
        Goto digits
      endDigits:
        StrCmp $4 1 0 done
        StrCmp $2 ")" 0 done
    ${Else}
      Return
    ${EndIf}
    StrCmp $1 "" 0 loop
    StrCpy $0 1
  done:
FunctionEnd

; Input $0 = .lnk path, $R1 = installed exe. Return 1 in $0 only for a
; plain launch of this installation. Fail closed on every COM/read error.
Function ClabIsPlainLink
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r1'
  IntOp $1 $1 & 0x410 ; directory or reparse point
  StrCpy $5 0
  StrCmp $1 0 0 done
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r1 ""
  StrCmp $1 0 done
  ${IUnknown::QueryInterface} $1 '("${IID_IPersistFile}",.r2)'
  StrCmp $2 0 release
  ${IPersistFile::Load} $2 '(r0,0).r3'
  ${IUnknown::Release} $2 ""
  StrCmp $3 0 0 release
  ${IUnknown::QueryInterface} $1 '("${IID_IShellLinkDataList}",.r2)'
  StrCmp $2 0 release
  ${IShellLinkDataList::GetFlags} $2 '(.r4).r3'
  ${IUnknown::Release} $2 ""
  StrCmp $3 0 0 release
  IntOp $4 $4 & ${SLDF_RUNAS_USER}
  StrCmp $4 0 0 release
  ${IShellLink::GetPath} $1 '(.r4,${NSIS_MAX_STRLEN},0,4).r3'
  StrCmp $3 0 0 release
  StrCmp $4 $R1 0 release
  ${IShellLink::GetArguments} $1 '(.r4,${NSIS_MAX_STRLEN}).r3'
  StrCmp $3 0 0 release
  StrCmp $4 "" 0 release
  ${IShellLink::GetWorkingDirectory} $1 '(.r4,${NSIS_MAX_STRLEN}).r3'
  StrCmp $3 0 0 release
  ${GetParent} "$R1" $2
  StrCmp $4 "" +2
  StrCmp $4 $2 0 release
  ${IShellLink::GetIconLocation} $1 '(.r4,${NSIS_MAX_STRLEN},.r2).r3'
  StrCmp $3 0 0 release
  StrCmp $2 0 0 release
  StrCmp $4 "" +2
  StrCmp $4 $R1 0 release
  ${IShellLink::GetHotkey} $1 '(.r4).r3'
  StrCmp $3 0 0 release
  StrCmp $4 0 0 release
  ${IShellLink::GetShowCmd} $1 '(.r4).r3'
  StrCmp $3 0 0 release
  StrCmp $4 1 0 release
  StrCpy $5 1
  release:
    ${IUnknown::Release} $1 ""
  done:
    StrCpy $0 $5
FunctionEnd

; $R0 primary link, $R1 executable, $R2 desktop, $R3 backup root.
; Never remove the last shortcut. MoveFileEx permits redirected desktops
; on a different volume, without replacing any existing backup.
Function ClabCollectDesktopCopies
  System::Store S
  IfFileExists "$R1" 0 done
  StrCpy $0 "$R0"
  Call ClabIsPlainLink
  StrCmp $0 1 0 done
  ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
  StrCpy $R4 "$R3\$2$1$0-$4$5$6"
  FindFirst $R5 $R6 "$R2\${SHORTCUT_NAME} *.lnk"
  loop:
    StrCmp $R6 "" close
    Call ClabIsCopyName
    StrCmp $0 1 0 next
    StrCpy $0 "$R2\$R6"
    Call ClabIsPlainLink
    StrCmp $0 1 0 next
    CreateDirectory "$R4"
    IfFileExists "$R0" 0 close
    StrCpy $0 "$R2\$R6"
    StrCpy $1 "$R4\$R6"
    System::Call 'kernel32::MoveFileExW(w r0,w r1,i 2)i.r2'
    StrCmp $2 0 next
    DetailPrint "$0 -> $1"
    next:
      FindNext $R5 $R6
      Goto loop
  close:
    FindClose $R5
  done:
    System::Store L
    ClearErrors
FunctionEnd
