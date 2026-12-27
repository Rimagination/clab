import { listExternalEditors, openInExternalEditor } from './external-editor.js';
import { BrowserWindow, dialog, session, ShareMenu, shell } from 'electron';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { isCodeFile } from '../shared/chat-media.js';
import { chatFileTarget } from '../shared/chat-files.js';

export interface ChatPreview {
  name: string;
  data: Uint8Array;
  type: string;
  key: string;
}

// A preview has no app preload, cookies, network, file access or privileged origin.
// Serve only the selected bytes, even if the file on disk later changes.
export function createChatPreviewSession({ data, type }: ChatPreview) {
  const id = randomUUID();
  const isolated = session.fromPartition('clab-preview-' + id, { cache: false });
  const url = 'clab-preview://local/' + id + '/document';
  isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.on('will-download', event => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, done) => done({ cancel: request.url !== url }));
  isolated.protocol.handle('clab-preview', request => request.url === url
    ? new Response(data, { headers: {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    } }) : new Response(null, { status: 404 }));
  return { isolated, url, dispose: () => isolated.protocol.unhandle('clab-preview') };
}

async function preview(owner: BrowserWindow, file: ChatPreview) {
  const { isolated, url, dispose } = createChatPreviewSession(file);
  const win = new BrowserWindow({
    title: file.name, parent: owner, width: 1060, height: 760, show: false, autoHideMenuBar: true,
    webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.once('closed', dispose);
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
  editor?: unknown, line?: unknown) {
  if (typeof messageId !== 'string' || !messageId || typeof source !== 'string') return false;
  const target = chatFileTarget(source);
  if (!target) return false;
  const { file, kind, endpoint } = target;
  const image = kind === 'image';
  const name = basename(file);
  const url = new URL(endpoint, origin);
  url.search = new URLSearchParams({ messageId, source }).toString();
  const share = action === 'share' || action === 'copy-file';
  const code = isCodeFile(file);
  const targetLine = typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? line : undefined;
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
  const locate = share || action === 'editor' || action === 'reveal' || action === 'save';
  if (!locate && (kind === 'audio' || kind === 'video')) return false;
  if (locate) url.searchParams.set('locate', '1');
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) return false;
  if (locate) {
    const { path } = await response.json() as { path: string };
    if (typeof path !== 'string' || !isAbsolute(path)) return false;
    if (action === 'reveal') {
      shell.showItemInFolder(path);
      return true;
    }
    if (action === 'save') {
      const result = await dialog.showSaveDialog(owner, { defaultPath: name, properties: ['showOverwriteConfirmation'] });
      if (result.canceled || !result.filePath || path === result.filePath) return true;
      // Recheck after the native dialog. Copy directly so large videos never enter the renderer heap.
      const checked = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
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
  const doc = { name, data: bytes, type, key: JSON.stringify([messageId, source]) };
  if (action === 'image-tab' && image && openInPanel) return openInPanel({ ...doc, key: randomUUID() });
  if (action === 'browser') return openInPanel ? openInPanel(doc) : false;
  return (action === 'preview' || action === 'source') && preview(owner, doc);
}
