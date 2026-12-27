import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { loadPrefs } from '../server/preferences.js';

// The desktop's Electron powerSaveBlocker goes away with its process. For the
// remainder of an active turn, use a process-scoped OS inhibitor. Pipe EOF
// releases it even if the service crashes. Never change system power settings.
let helper: ChildProcess | undefined;
let unavailable = false;
export function holdBackgroundPower(working: boolean) {
  if (!working || loadPrefs().keepAwakeWhileWorking === false) {
    if (helper) {
      helper.stdin?.end();
      if (process.platform === 'darwin') helper.kill();
      helper = undefined;
    }
    return;
  }
  if (helper || unavailable) return;
  const opts = { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] } as const;
  const winCommand = [
    "Add-Type -Namespace Clab -Name Power -MemberDefinition '[System.Runtime.InteropServices.DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
    '[void][Clab.Power]::SetThreadExecutionState(2147483649)',
    '[void][Console]::ReadLine()',
  ].join('; ');
  try {
    const child = process.platform === 'win32'
      ? spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
          ['-NoProfile', '-NonInteractive', '-Command', winCommand], { ...opts, stdio: [...opts.stdio] })
      : process.platform === 'darwin'
        ? spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { ...opts, stdio: [...opts.stdio] })
        : spawn('/usr/bin/systemd-inhibit', ['--what=idle:sleep', '--who=Clab', '--why=Running tasks', '/bin/cat'],
            { ...opts, stdio: [...opts.stdio] });
    helper = child;
    const failed = () => {
      if (helper === child) { helper = undefined; unavailable = true; }
    };
    child.stdin?.on('error', () => {});
    child.once('error', failed);
    child.once('exit', failed);
  } catch { unavailable = true; }
}
