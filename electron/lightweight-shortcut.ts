import { app, shell } from 'electron';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const LIGHTWEIGHT_SWITCH = '--clab-lightweight';

// The renderer cannot supply a path, executable or arguments. Portable builds
// must point back to the launcher instead of the extracted temporary copy.
export function createLightweightShortcut() {
  if (process.platform !== 'win32') return false;
  const shortcut = join(app.getPath('desktop'), 'Clab 轻量模式.lnk');
  const target = app.isPackaged ? process.env.PORTABLE_EXECUTABLE_FILE || process.execPath : process.execPath;
  const cwd = app.isPackaged ? dirname(target) : app.getAppPath();
  const args = app.isPackaged ? LIGHTWEIGHT_SWITCH : '"' + cwd + '" ' + LIGHTWEIGHT_SWITCH;
  try {
    const exists = existsSync(shortcut);
    if (exists && !shell.readShortcutLink(shortcut).args?.split(' ').includes(LIGHTWEIGHT_SWITCH)) return false;
    return shell.writeShortcutLink(shortcut, exists ? 'replace' : 'create', {
      target, cwd, args, icon: app.isPackaged ? target : join(cwd, 'build', 'icon.ico'), iconIndex: 0,
      description: 'Clab 轻量模式',
    });
  } catch (err) {
    console.warn('[Clab] Cannot create desktop shortcut', err);
    return false;
  }
}
