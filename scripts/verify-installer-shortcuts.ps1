#Requires -Version 5.1
# Developer regression test. The NSIS probe only sees files in a new test directory.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$cache = if ($env:ELECTRON_BUILDER_CACHE) { $env:ELECTRON_BUILDER_CACHE } else { "$env:LOCALAPPDATA\electron-builder\Cache" }
$compiler = Get-ChildItem -LiteralPath $cache -Filter makensis.exe -Recurse |
    Where-Object { Test-Path -LiteralPath "$($_.DirectoryName)\Include\Win\COM.nsh" } | Select-Object -First 1
if (!$compiler) { throw 'Build the Windows installer first to populate the NSIS cache.' }
$plugin = Get-ChildItem -LiteralPath $cache -Filter nsProcess.dll -Recurse |
    Where-Object { $_.Directory.Name -eq 'x86-unicode' } | Select-Object -First 1
if (!$plugin) { throw 'Missing nsProcess plugin' }
$dir = (New-Item -ItemType Directory -Path "$root\.tmp\links-$([guid]::NewGuid().ToString('N'))").FullName
$desktop = (New-Item -ItemType Directory -Path "$dir\Desktop").FullName
$install = (New-Item -ItemType Directory -Path "$dir\old location").FullName
$probe = @'
Unicode true
!addplugindir "__PLUGINS__"
RequestExecutionLevel user
OutFile "verify.exe"
!define SHORTCUT_NAME "Clab"
!define APP_EXECUTABLE_FILENAME "Probe.exe"
!define UNINSTALL_FILENAME "Uninstall Probe.exe"
!define BUILD_RESOURCES_DIR "__BUILD__"
!include "${BUILD_RESOURCES_DIR}\clab-installer.nsh"
Var hasPerUserInstallation
Var hasPerMachineInstallation
Var perUserInstallationFolder
Var perMachineInstallationFolder
Var isForceCurrentInstall
Var isForceMachineInstall

Function .onInit
  StrCpy $INSTDIR "$EXEDIR\old location"
  StrCpy $perUserInstallationFolder "$INSTDIR"
  StrCpy $hasPerUserInstallation 1
  StrCpy $hasPerMachineInstallation 0
  !insertmacro customInit
  IfSilent isSilent
  SetErrorLevel 2
  Quit
  isSilent:
FunctionEnd
Section
  !insertmacro customCheckAppRunning
  Call ClabCreateStage
  ReadEnvStr $0 TMP
  ReadEnvStr $1 TEMP
  StrCmp $0 $clabStage 0 fail
  StrCmp $1 $clabStage 0 fail
  ${GetParent} "$clabStage" $2
  StrCmp $2 "$EXEDIR" 0 fail
  StrCpy $3 "$clabStage"
  Call ClabCleanStage
  IfFileExists "$3\*.*" fail
  Call ClabSaveWork
  IfFileExists "$INSTDIR.clab-work\work.txt" 0 fail
  Call ClabRestoreWork
  IfFileExists "$INSTDIR\.tmp\work.txt" 0 fail
  !insertmacro customInstallMode
  StrCmp $isForceCurrentInstall 1 0 fail
  StrCpy $hasPerMachineInstallation 1
  !insertmacro customInit
  StrCmp $clabUpgradeMode "" 0 fail
  StrCpy $hasPerUserInstallation 0
  StrCpy $perMachineInstallationFolder "$INSTDIR"
  !insertmacro customInit
  !insertmacro customInstallMode
  StrCmp $isForceMachineInstall 1 0 fail
  StrCpy $perMachineInstallationFolder "$EXEDIR\stale"
  !insertmacro customInit
  StrCmp $clabUpgradeMode "" 0 fail
  StrCpy $hasPerMachineInstallation 0
  !insertmacro customInit
  StrCmp $clabUpgradeMode "" 0 fail

  StrCpy $R0 "$EXEDIR\Desktop\Clab.lnk"
  StrCpy $R1 "$INSTDIR\Probe.exe"
  StrCpy $R2 "$EXEDIR\Desktop"
  StrCpy $R3 "$EXEDIR\Archive"
  Call ClabCollectDesktopCopies
  SetErrorLevel 0
  Quit
fail:
  SetErrorLevel 1
SectionEnd
'@
Set-Content -LiteralPath "$dir\probe.nsi" -Value $probe.Replace('__BUILD__', "$root\build").Replace('__PLUGINS__', $plugin.DirectoryName) -Encoding UTF8
& $compiler.FullName /V2 "$dir\probe.nsi"
if ($LASTEXITCODE) { throw 'NSIS compile failed' }

function Invoke-LinkTest {
    $process = Start-Process -FilePath "$dir\verify.exe" -ArgumentList '--clab-update' -Wait -WindowStyle Hidden -PassThru
    if ($process.ExitCode) { throw "Upgrade selection failed: $($process.ExitCode)" }
}
$shell = New-Object -ComObject WScript.Shell
function New-ProbeShortcut($name, $target, $arguments = '') {
    $link = $shell.CreateShortcut("$desktop\$name.lnk")
    $link.TargetPath = $target
    $link.WorkingDirectory = Split-Path $target
    $link.Arguments = $arguments
    $link.IconLocation = "$target,0"
    $link.Save()
}

$exe = "$install\Probe.exe"
Set-Content -LiteralPath $exe -Value 'old'
Set-Content -LiteralPath "$install\Uninstall Probe.exe" -Value 'fixture'
New-Item -Path "$install\.tmp" -ItemType Directory | Out-Null
Set-Content -LiteralPath "$install\.tmp\work.txt" -Value 'preserve'
New-ProbeShortcut 'Clab' $exe
$copies = 'Clab - 副本', 'Clab - 副本 (2)', 'Clab - 副本 - 副本', 'Clab - 副本 - 副本 - 副本', 'Clab - Copy', 'Clab (2)'
foreach ($name in $copies) { Copy-Item -LiteralPath "$desktop\Clab.lnk" -Destination "$desktop\$name.lnk" }
New-ProbeShortcut 'Clab 轻量模式' $exe '--clab-lightweight'
New-ProbeShortcut 'Clab 续聊' "$dir\verify.exe" 'https://localhost/'
New-ProbeShortcut 'Clab - 副本 (3)' "$dir\verify.exe"
New-ProbeShortcut 'Clab - 副本 (4)' $exe '--custom'
New-ProbeShortcut 'Clab - 副本 (x)' $exe
New-ProbeShortcut 'Clab - Copy personal' $exe
New-ProbeShortcut 'Clab 个人入口' $exe
New-ProbeShortcut 'Clab - 副本 (5)' "$dir\missing\Probe.exe"
$custom = $shell.CreateShortcut("$desktop\Clab - 副本 (6).lnk")
$custom.TargetPath = $exe
$custom.IconLocation = "$dir\verify.exe,0"
$custom.Save()
Set-Content -LiteralPath "$desktop\Clab - 副本 (7).lnk" -Value 'invalid shortcut'
$busyApp = @'
Unicode true
SilentInstall silent
RequestExecutionLevel user
OutFile "old location\Probe.exe"
Section
  Sleep 2200
  SetErrorLevel 7
SectionEnd
'@
Set-Content -LiteralPath "$dir\busy.nsi" -Value $busyApp -Encoding UTF8
& $compiler.FullName /V2 "$dir\busy.nsi"
if ($LASTEXITCODE) { throw 'Busy app fixture compile failed' }
$busy = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru
Invoke-LinkTest
if (!$busy.HasExited -or $busy.ExitCode -ne 7) { throw 'Installer did not wait for the running app to exit normally' }
if ((Get-Content -LiteralPath "$install\.tmp\work.txt") -ne 'preserve') { throw 'Lost work files' }
Invoke-LinkTest
foreach ($name in $copies) {
    $found = @(Get-ChildItem -LiteralPath "$dir\Archive" -Recurse -Filter "$name.lnk")
    if ($found.Count -ne 1 -or (Test-Path -LiteralPath "$desktop\$name.lnk")) { throw "Expected one backup for $name" }
}
if (@(Get-ChildItem -LiteralPath $desktop -File).Count -ne 11) { throw 'A protected link moved.' }
Rename-Item -LiteralPath "$desktop\Clab.lnk" -NewName 'Clab - 副本.lnk'
Invoke-LinkTest
if (!(Test-Path -LiteralPath "$desktop\Clab - 副本.lnk")) { throw 'Last link moved.' }
Write-Output 'PASS: wait for busy app, preserve work, silent upgrade, fresh install, user/machine upgrade, ambiguous/stale path, 6 copies, 11 preserved links, second run, missing original'
