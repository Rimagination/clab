import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveInside } from '../fs.js';

// Call only for a file cited by the assistant. Grant the exact file, never
// the profile or a whole brain directory as a workspace for relative links.
export function resolveAntigravityFile(file: string, ownsThread: (id: string) => boolean) {
  if (!path.isAbsolute(file)) return null;
  const home = homedir();
  const relative = path.relative(home, file);
  const match = /^\.gemini\/(?:antigravity-cli|antigravity)\/brain\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\//i
    .exec(relative.replace(/\\/g, '/'));
  if (!match || !ownsThread(match[1])) return null;
  const checked = resolveInside(home, relative);
  if ('error' in checked || path.relative(path.join(checked.rootReal, relative), checked.abs)) return null;
  const stat = statSync(checked.abs, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 ? { ...checked, relative } : null;
}
