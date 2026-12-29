; The wizard (including UAC) must have selected the final directory first.
; Keep the bootstrap DLLs in NSIS's own $PLUGINSDIR. The payload and the old
; uninstaller's rollback tree must live outside the tree it is about to remove.
Var clabStage
Var clabTemp
Var clabTmp
!define CUSTOM_UNINSTALLER_DIR "$clabStage"

Function ClabCleanStage
  ${If} $clabStage != ""
    System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", w "$clabTemp")'
    System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w "$clabTmp")'
    SetOutPath "$EXEDIR"
    RMDir /r "$clabStage"
    StrCpy $clabStage ""
  ${EndIf}
FunctionEnd

!macro clabStop CODE MESSAGE
  MessageBox MB_OK|MB_ICONSTOP "${MESSAGE}" /SD IDOK
  SetErrorLevel ${CODE}
  Abort
!macroend

Function ClabCreateStage
  ${GetParent} "$INSTDIR" $0
  StrCpy $0 "$0\"
  ClearErrors
  CreateDirectory "$0"
  IfErrors stageError
  GetTempFileName $1 "$0"
  IfErrors stageError
  Delete "$1"
  ; Only claim a newly created directory. Never reuse or clean a pre-existing one.
  System::Call 'kernel32::CreateDirectoryW(w r1, p 0) i.r2'
  StrCmp $2 0 stageError
  StrCpy $clabStage "$1"
  ReadEnvStr $clabTemp TEMP
  ReadEnvStr $clabTmp TMP
  ; Old versions use GetTempPath at startup to initialize their own $PLUGINSDIR.
  System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w r1) i.r2'
  StrCmp $2 0 stageError
  System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", w r1) i.r2'
  StrCmp $2 0 stageError
  Return
stageError:
  !insertmacro clabStop 34 "无法在 $0 创建安装临时目录。请检查可用空间和写入权限。$\r$\nCannot create a temporary directory in $0. Check disk space and write access."
FunctionEnd

!macro customStageApplication
  Call ClabCreateStage
  ; Peak: one archive, one expanded tree and a margin for metadata. The old
  ; files are renamed on the same volume, not copied to another disk.
  System::Call 'kernel32::GetDiskFreeSpaceExW(w "$clabStage", *l .r1, p 0, p 0) i.r2'
  ${If} $2 == 0
    !insertmacro clabStop 35 "无法读取 $INSTDIR 所在磁盘的可用空间。$\r$\nCannot check free space for $INSTDIR."
  ${EndIf}
  System::Int64Op $1 / 1048576
  Pop $1
  FileOpen $2 "$EXEPATH" r
  FileSeek $2 0 END $3
  FileClose $2
  IntOp $3 $3 / 1048576
  IntOp $4 ${APP_64_UNPACKED_SIZE} / 1024
  IntOp $3 $3 + $4
  IntOp $3 $3 + 18
  ${If} $1 < $3
    !insertmacro clabStop 36 "$INSTDIR 所在磁盘空间不足。安装需要 $3 MB，当前可用 $1 MB。请释放空间后重新安装。$\r$\nInsufficient space for $INSTDIR. Need $3 MB, available $1 MB."
  ${EndIf}

  SetOutPath "$clabStage"
  SetCompress off
  File /oname=app.7z "${APP_64}"
  !ifdef COMPRESS
    SetCompress "${COMPRESS}"
  !endif
  ClearErrors
  SetOutPath "$clabStage\app"
  IfErrors clabExtractError
  Nsis7z::Extract "$clabStage\app.7z"
  SetOutPath "$clabStage"
  Delete "$clabStage\app.7z"
  ; Nsis7z does not report a reliable result. Check electron-builder's size
  ; (rounded up to KiB) before invoking the previous uninstaller.
  ${GetSize} "$clabStage\app" "/S=0B" $1 $2 $3
  IntOp $1 $1 + 1023
  IntOp $1 $1 / 1024
  ${If} $1 != ${APP_64_UNPACKED_SIZE}
  ${OrIfNot} ${FileExists} "$clabStage\app\${APP_EXECUTABLE_FILENAME}"
  ${OrIfNot} ${FileExists} "$clabStage\app\resources\app.asar"
    clabExtractError:
    !insertmacro clabStop 37 "安装文件未能完整解压到 $clabStage。请检查磁盘空间和写入权限，或重新下载安装包。$\r$\nIncomplete extraction to $clabStage. Check space and permissions or download again."
  ${EndIf}
  File "/oname=$clabStage\app\${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
  ${If} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    Call ClabSaveWork
  ${EndIf}
  ClearErrors
!macroend

!macro customUninstallRetry
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "旧版卸载失败（退出码 $R0）。请检查 $installationDir 的写入权限和文件占用，然后重试。$\r$\nPrevious uninstaller failed (exit $R0). Check permissions and open files in $installationDir." /SD IDCANCEL IDRETRY OneMoreAttempt
  SetErrorLevel 38
  Abort
!macroend

!macro customUnInstallCheck
  ${If} ${Errors}
    !insertmacro clabStop 39 "无法启动旧版卸载程序。请检查 $INSTDIR 中的卸载程序及执行权限。$\r$\nCannot start the previous uninstaller. Check the files and permissions in $INSTDIR."
  ${EndIf}
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro customUnInstallCheck
!macroend

!macro customInstallApplication
  !define CLAB_STAGING_ENABLED
  ; A new install or a successful uninstall normally leaves no destination.
  ; Preserve unrelated files if a directory already exists.
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\*.*"
    CopyFiles /SILENT "$clabStage\app\*" "$INSTDIR"
  ${Else}
    Rename "$clabStage\app" "$INSTDIR"
  ${EndIf}
  ${If} ${Errors}
    !insertmacro clabStop 40 "无法写入 $INSTDIR。请检查磁盘空间、写入权限和文件占用后重新安装。$\r$\nCannot install to $INSTDIR. Check space, permissions and open files."
  ${EndIf}
  Call ClabCleanStage
  SetOutPath "$INSTDIR"
!macroend
