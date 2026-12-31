import { listExternalEditors, openInExternalEditor } from './external-editor.js';
import { BrowserWindow, dialog, protocol, session, ShareMenu, shell, type WebContents } from 'electron';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { isCodeFile } from '../shared/chat-media.js';
import { desktopFileTarget, type DeliveryWindow } from '../shared/chat-files.js';
import { previewReferences, readPreviewAssets, type PreviewAssets } from './chat-preview-assets.js';
import { requestChatFile } from './chat-file-request.js';

// Enable relative URL resolution only. Each preview has its own host and session.
protocol.registerSchemesAsPrivileged([{ scheme: 'clab-preview', privileges: { standard: true } }]);

export interface ChatPreview {
  name: string;
  data: Uint8Array;
  type: string;
  key: string;
  assets?: PreviewAssets;
}

export function samePreview(a: ChatPreview, b: ChatPreview) {
  if (a.type !== b.type || a.assets?.size !== b.assets?.size || Buffer.compare(a.data, b.data)) return false;
  for (const [url, asset] of a.assets ?? []) {
    const other = b.assets?.get(url);
    if (!other || other.type !== asset.type || Buffer.compare(asset.data, other.data)) return false;
  }
  return true;
}

// A fixed-size scene with scrolling disabled can show just an empty corner in the
// side panel. Fit only a lone, untransformed canvas. Keep its drawing buffer intact.
const fitCanvas = `(() => {
  const clipped = el => ['hidden', 'clip'].includes(getComputedStyle(el).overflow);
  if (!document.body || !(clipped(document.body) || clipped(document.documentElement))) return;
  const [canvas, other] = document.querySelectorAll('canvas');
  if (!canvas || other || !canvas.width || !canvas.height) return;
  for (let node = canvas; node && node !== document.body; node = node.parentElement) {
    if (getComputedStyle(node).transform !== 'none' ||
        [...node.parentElement.children].some(el => el !== node && el.getClientRects().length)) return;
  }
  if (canvas.offsetWidth !== canvas.width || canvas.offsetHeight !== canvas.height) return;
  Object.assign(canvas.style, {
    position: 'fixed', inset: '0', margin: 'auto', height: 'auto',
    width: 'min(100vw, ' + (100 * canvas.width / canvas.height) + 'vh, ' + canvas.width + 'px)'
  });
})()`;

// A preview has no app preload, cookies, network, file access or privileged origin.
// Serve only the selected snapshot, even if the files on disk later change.
export function createChatPreviewSession({ data, type, assets }: ChatPreview) {
  const id = randomUUID();
  const isolated = session.fromPartition('clab-preview-' + id, { cache: false });
  const origin = 'clab-preview://' + id;
  const url = origin + '/document';
  const resources: PreviewAssets = new Map([[url, { data, type }]]);
  for (const [path, asset] of assets ?? []) resources.set(origin + path, asset);
  isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.on('will-download', event => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, done) => done({ cancel: !resources.has(request.url) }));
  isolated.protocol.handle('clab-preview', request => {
    const resource = resources.get(request.url);
    if (!resource) return new Response(null, { status: 404 });
    return new Response(resource.data, { headers: {
      'Content-Type': resource.type,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    } });
  });
  return { isolated, url, attach(wc: WebContents) {
    wc.on('will-attach-webview', event => event.preventDefault());
    if (type.startsWith('text/html')) wc.on('dom-ready', () => {
      void wc.executeJavaScriptInIsolatedWorld(1001, [{ code: fitCanvas }]).catch(() => {});
    });
    wc.once('destroyed', () => {
      resources.clear();
      isolated.protocol.unhandle('clab-preview');
    });
  } };
}

async function preview(owner: BrowserWindow, file: ChatPreview) {
  const { isolated, url, attach } = createChatPreviewSession(file);
  const win = new BrowserWindow({
    title: file.name, parent: owner, width: 1060, height: 760, show: false, autoHideMenuBar: true,
    webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  attach(win.webContents);
  try {
    await win.loadURL(url);
    win.show();
    return true;
  } catch {
    if (!win.isDestroyed()) win.destroy();
    return false;
  }
}

export async function handleChatFile(owner: BrowserWindow, origin: string, headers: Record<string, string>,
  messageId: unknown, source: unknown, action: unknown, openInPanel?: (file: ChatPreview) => Promise<boolean>,
  editor?: unknown, line?: unknown, activated = false) {
  if (typeof messageId !== 'string' || !messageId || typeof source !== 'string') return false;
  const target = desktopFileTarget(source);
  if (!target) return false;
  const { file, kind, endpoint } = target;
  if (kind === 'reveal' && action !== 'reveal') return false;
  const image = kind === 'image';
  const name = basename(file);
  const url = new URL(endpoint, origin);
  url.search = new URLSearchParams({ messageId, source }).toString();
  const share = action === 'share' || action === 'copy-file';
  const targetLine = typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? line : undefined;
  const code = isCodeFile(file) || (!!targetLine && /\.(?:md|markdown|txt|jsonl?|geojson|html?|csv|tsv|log|tex)$/i.test(file));
  // Standalone conversation windows can operate on a cited file, never on an arbitrary renderer path.
  if (editor !== undefined && typeof editor !== 'string') return false;
  if (action === 'code') {
    if (!code) return false;
    const { editors, defaultId } = listExternalEditors();
    const target = editors.find(e => e.id === defaultId && e.id !== 'system' && (!targetLine || e.supportsLine))
      ?? editors.find(e => e.supportsLine);
    if (target) {
      action = 'editor';
      editor = target.id;
    } else action = 'source';
  }
  const locate = share || action === 'editor' || action === 'reveal' || action === 'save' ||
    action === 'locate' || action === 'external-media';
  if (!locate && (kind === 'audio' || kind === 'video')) return false;
  if (action === 'read-image' && !image) return false;
  if (locate) url.searchParams.set('locate', '1');
  const response = await requestChatFile(url, headers, activated);
  if (!response.ok) return false;
  if (locate) {
    const location = await response.json() as { path: string; external?: boolean; directory?: boolean };
    const { path } = location;
    if (typeof path !== 'string' || !isAbsolute(path)) return false;
    if (action === 'locate') return location;
    if (action === 'external-media') {
      if (!location.external || (kind !== 'audio' && kind !== 'video')) return false;
      return await openInExternalEditor(path, undefined, 'system') === 'file';
    }
    if (action === 'reveal') {
      if (location.directory && process.platform === 'win32') return !await shell.openPath(path);
      shell.showItemInFolder(path);
      return true;
    }
    if (action === 'save') {
      const result = await dialog.showSaveDialog(owner, { defaultPath: name, properties: ['showOverwriteConfirmation'] });
      if (result.canceled || !result.filePath || path === result.filePath) return true;
      // Recheck after the native dialog. Copy directly so large videos never enter the renderer heap.
      const checked = await requestChatFile(url, headers, activated);
      if (!checked.ok || (await checked.json() as { path: string }).path !== path) return false;
      await copyFile(path, result.filePath);
      return true;
    }
    if (action === 'editor') {
      if (typeof editor !== 'string' || (code && editor === 'system')) return false;
      const result = await openInExternalEditor(path, targetLine, editor);
      return result === 'file' || result === 'line';
    }
    if (action === 'share' && process.platform === 'darwin') {
      new ShareMenu({ filePaths: [path] }).popup({ window: owner });
      return true;
    }
    if (action !== 'copy-file' || process.platform !== 'win32') return false;
    // Windows expects a file drop list, not a string containing the path.
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-STA', '-Command',
      "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Windows.Forms; $files = New-Object System.Collections.Specialized.StringCollection; [void]$files.Add($env:CLAB_SHARE_FILE); [System.Windows.Forms.Clipboard]::SetFileDropList($files)"],
      { env: { ...process.env, CLAB_SHARE_FILE: path }, windowsHide: true, timeout: 10000 });
    return true;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = action === 'source' ? 'text/plain;charset=utf-8'
    : /\.html?$/i.test(file) ? 'text/html;charset=utf-8'
    : image ? response.headers.get('content-type') : null;
  if (!type || (image && action !== 'source' && !type.startsWith('image/'))) return false;
  if (action === 'read-image') return { bytes, type };
  const doc: ChatPreview = { name, data: bytes, type, key: JSON.stringify([messageId, source]) };
  if (type.startsWith('text/html') && !response.headers.has('X-Clab-External') && (action === 'preview' || action === 'browser')) {
    const refs = previewReferences(bytes);
    if (refs.size) {
      // Resolve the directory through the same message check, never from the renderer's source string.
      url.searchParams.set('locate', '1');
      const location = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (!location.ok) return false;
      const { path, delivery } = await location.json() as { path: string; delivery?: DeliveryWindow };
      if (typeof path !== 'string' || !isAbsolute(path)) return false;
      doc.assets = await readPreviewAssets(dirname(path), refs, delivery);
    }
  }
  if (action === 'image-tab' && image && openInPanel) return openInPanel({ ...doc, key: randomUUID() });
  if (action === 'browser') return openInPanel ? openInPanel(doc) : false;
  return (action === 'preview' || action === 'source') && preview(owner, doc);
}
