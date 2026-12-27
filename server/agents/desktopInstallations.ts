import { homedir } from 'node:os';
import path from 'node:path';
import { statSync } from 'node:fs';
import { detectAntigravityDesktop } from './antigravityDesktop.js';
import { findOpenCodeDesktop, findWindowsDesktopExecutable } from './probe.js';

// Desktop evidence only. Never use a window, its account, or a similarly
// branded product as proof of a working CLI.
const desktops = new Map<string, string[]>([
  ['cursor', ['Cursor']], ['qoder', ['Qoder']], ['qoder-cn', ['Qoder CN', 'QoderWork CN']],
  ['zcode', ['ZCode']], ['opencode', ['OpenCode']], ['kimicli', ['Kimi']],
  ['trae', ['Trae', 'Trae CN']], ['deveco', ['DevEco Studio']],
  ['codebuddy-code', ['CodeBuddy']], ['mimo-code', ['Xiaomi MiMo']],
  ['minimax-code', ['MiniMax']], ['antigravity', ['Antigravity', 'Antigravity IDE']],
  ['grok-build', ['Grok']], ['devin-cli', ['Devin']], ['qwen-code', ['Qwen']],
]);

export function desktopInstallations(id: string) {
  if (process.platform === 'win32' && id === 'antigravity') return detectAntigravityDesktop();
  return (desktops.get(id) ?? []).flatMap(name => {
    let file: string | null = null;
    if (process.platform === 'darwin') {
      file = ['/Applications', path.join(homedir(), 'Applications')].map(root => path.join(root, name + '.app'))
        .find(dir => statSync(path.join(dir, 'Contents', 'Info.plist'), { throwIfNoEntry: false })?.isFile()) ?? null;
    } else if (process.platform === 'win32') {
      file = id === 'opencode' ? findOpenCodeDesktop() : findWindowsDesktopExecutable(name, name + '.exe', name + '.lnk');
      if (!file && id === 'qoder') file = findWindowsDesktopExecutable('Qoder/Qoder Launcher', 'Qoder Launcher.exe', 'Qoder.lnk');
    }
    return file ? [{ name: name + ' 桌面版', path: file }] : [];
  });
}
