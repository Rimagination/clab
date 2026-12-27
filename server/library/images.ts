import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { chatImageFile, citesChatImage, codexImageTags, manuscriptImageFile } from '../../shared/markdown-image.js';
import { readFileInside, resolveInside } from '../fs.js';
import type { LibraryConversation, LibraryMessage } from './store.js';

let codexVisualizations: string[] | undefined;

function codexImageRoots() {
  if (codexVisualizations) return codexVisualizations;
  let windowsHome: string | undefined;
  // A desktop process started before the setting changed can have an older environment.
  if (process.platform === 'win32' && !process.env.CODEX_HOME) {
    try {
      const result = execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', 'CODEX_HOME'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 1500,
      });
      windowsHome = /^\s*CODEX_HOME\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im.exec(result)?.[1]
        ?.replace(/%([^%]+)%/g, (literal, name: string) => process.env[name] ?? literal);
    } catch {
      // Use the default if the preference is absent.
    }
  }
  codexVisualizations = [process.env.CODEX_HOME, windowsHome, path.join(homedir(), '.codex')]
    .filter((root): root is string => Boolean(root && path.isAbsolute(root) && !/^[\\/]{2}/.test(root)))
    .map(root => path.join(root, 'visualizations'));
  return codexVisualizations;
}

function normalizeImageSource(source: string): string | null {
  const file = manuscriptImageFile(source);
  if (!file || (/^[a-z]:\//i.test(file) && !path.isAbsolute(file))) return null;
  return file;
}

export function resolveMessageImage(
  project: string | null, codex: boolean,
  message: Pick<LibraryMessage, 'role' | 'content' | 'segments'>, source: string, referencedByReply = false,
  ownsAntigravityThread?: (id: string) => boolean,
) {
  const filename = normalizeImageSource(source);
  if (!filename) return null;
  const isAttachment = codex && message.role === 'user' &&
    [...message.content.matchAll(codexImageTags())].some(tag => chatImageFile(tag[1]) === filename);
  const bodies = [message.content, ...(message.segments ?? [])
    .flatMap(segment => segment?.kind === 'text' && typeof segment.text === 'string' ? [segment.text] : [])];
  if (!referencedByReply && !isAttachment && !bodies.some(body => citesChatImage(body, source))) return null;

  const roots = project && path.isAbsolute(project) && !/^[\\/]{2}/.test(project) ? [project] : [];
  const absolute = path.isAbsolute(filename);
  if (absolute && codex) {
    if (/[/\\]visualizations[/\\]/i.test(filename)) roots.push(...codexImageRoots());
    if (isAttachment && /^codex-clipboard-[\da-f-]+\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(path.basename(filename))) {
      if (path.relative(tmpdir(), path.dirname(filename)) === '') roots.push(tmpdir());
    }
  }
  for (const root of roots) {
    const relative = absolute ? path.relative(root, filename) : filename;
    const result = readFileInside(root, relative);
    if (!('error' in result) && result.kind === 'image') return result;
  }
  // Antigravity saves generated images outside the project. Neither the link nor
  // the author alone authorizes a file from a different native conversation.
  if (absolute && ownsAntigravityThread && message.role === 'assistant' && chatImageFile(source)) {
    const home = homedir();
    const relative = path.relative(home, filename);
    const match = /^\.gemini\/(?:antigravity-cli|antigravity)\/brain\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\//i
      .exec(relative.replace(/\\/g, '/'));
    if (!match || !ownsAntigravityThread(match[1])) return null;
    const checked = resolveInside(home, relative);
    if ('error' in checked || path.relative(path.join(checked.rootReal, relative), checked.abs)) return null;
    const result = readFileInside(home, relative);
    if (!('error' in result) && result.kind === 'image') return result;
  }
  return null;
}

export function resolveLibraryImage(conversation: LibraryConversation,
  message: Pick<LibraryMessage, 'role' | 'content' | 'segments'>, source: string, project = conversation.project_dir) {
  const image = resolveMessageImage(project, conversation.agent === 'codex' || conversation.source === 'codex', message, source,
    false, conversation.source === 'antigravity' ? id => conversation.source_id === id : undefined);
  if (image || conversation.source !== 'qoder' || message.role !== 'user' || !project) return image;
  // Qoder stores pasted images outside the project. Only accept an explicitly cited image
  // in this project's original thread. Do not treat the whole temp tree as a file root.
  const file = normalizeImageSource(source);
  if (!file || !path.isAbsolute(file) || !/^[\w-]+$/.test(conversation.source_id) ||
      !citesChatImage(message.content, source)) return null;
  const projectKey = path.resolve(project).replace(/[\\/:]/g, '-');
  const folder = path.join('tmp', projectKey, 'images', conversation.source_id);
  for (const base of [process.env.QODER_CONFIG_DIR, '.qoder', '.qoder-cn']) {
    if (!base) continue;
    const root = path.resolve(homedir(), base);
    const rel = path.join(folder, path.basename(file));
    if (path.relative(path.join(root, rel), file)) continue;
    const checked = resolveInside(root, rel);
    if ('error' in checked || path.relative(path.join(checked.rootReal, rel), checked.abs)) continue;
    const result = readFileInside(root, rel);
    if (!('error' in result) && result.kind === 'image') return result;
  }
  return null;
}
