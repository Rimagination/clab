import { execFile } from 'node:child_process';
import { realpath, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { imageMimeOf, MAX_IMAGE_BYTES } from '../server/fs.js';
import { desktopFileTarget } from '../shared/chat-files.js';

const canonical = promisify(realpath.native);

// Video projects reuse source images via NTFS hard links. Accept a shared
// image only if an actual name for the same file is inside this workspace.
// Do not follow a junction or search by basename. Windows IDs exceed 53 bits.
async function workspaceImage(abs: string, before: BigIntStats, workspace?: string) {
  if (process.platform !== 'win32' || !workspace || !/^[a-z]:[\\/]/i.test(workspace) || !process.env.SystemRoot) return false;
  try {
    const root = await canonical(workspace);
    const drive = path.parse(abs).root;
    if (path.relative(path.parse(root).root, drive)) return false;
    const { stdout } = await promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'fsutil.exe'),
      ['hardlink', 'list', abs], { windowsHide: true, timeout: 3000, maxBuffer: 128 * 1024 });
    for (const name of stdout.split(/\r?\n/)) {
      if (!/^\\[^\\]/.test(name)) continue;
      const candidate = path.join(drive, name);
      const rel = path.relative(root, candidate);
      if (path.isAbsolute(rel) || rel.split(path.sep)[0] === '..' || path.extname(candidate).toLowerCase() !== path.extname(abs).toLowerCase()) continue;
      if (path.relative(await canonical(candidate), candidate)) continue;
      const stat = await lstat(candidate, { bigint: true });
      if (stat.isFile() && stat.dev === before.dev && stat.ino === before.ino) return true;
    }
  } catch { /* An unverifiable alias cannot authorize a cross-project read. */ }
  return false;
}

// This fallback lives only in the desktop process. The HTTP service verifies
// the message, but gets neither a new file root nor a reusable permission.
export async function requestChatFile(url: URL, headers: Record<string, string>, activated: boolean) {
  const request = new URL(url);
  if (activated) request.searchParams.set('desktop', '1');
  const response = await fetch(request, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!activated || response.status !== 403 || !response.headers.get('content-type')?.includes('application/json')) {
    return response;
  }
  const ref = await response.json() as { error?: string; sessionId?: string; workspace?: string };
  const target = desktopFileTarget(url.searchParams.get('source') ?? '');
  if (ref.error !== 'desktop-file-reference' || !ref.sessionId || !target || target.endpoint !== url.pathname) return response;
  const { file, kind } = target;
  if (!path.isAbsolute(file) || /^\/{2}/.test(file) || /[\u202a-\u202e\u2066-\u2069]/u.test(file) ||
      file.split('/').some(part => (part.startsWith('.') && part !== '.tmp') || /[. ]$/.test(part)) ||
      /\/(?:AppData|Library\/Application Support|proc|sys|dev)\//i.test(file)) return response;
  const abs = await canonical(file);
  if (path.relative(abs, file) || /^[/\\]{2}/.test(abs)) return response;
  const before = await lstat(abs, { bigint: true });
  if (kind === 'reveal') {
    if (!before.isDirectory() && (!before.isFile() || before.nlink !== 1n)) return response;
    return Response.json({ path: abs, directory: before.isDirectory() });
  }
  if (!before.isFile() || (before.nlink !== 1n && (kind !== 'image' || !await workspaceImage(abs, before, ref.workspace))) ||
      (kind === 'image' && before.size > MAX_IMAGE_BYTES) ||
      (kind === 'document' && before.size > 64 * 1024 * 1024)) return response;
  if (url.searchParams.get('locate') === '1') {
    return Response.json({ path: abs, relative: null, size: Number(before.size), sessionId: ref.sessionId, external: true });
  }
  const mime = kind === 'image' ? imageMimeOf(abs) : kind === 'document' ? 'application/octet-stream' : null;
  if (!mime) return response;
  const handle = await open(abs, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== before.nlink || stat.size !== before.size) return response;
    const data = await handle.readFile();
    if (BigInt(data.length) !== stat.size) return response;
    return new Response(data, { headers: { 'Content-Type': mime, 'X-Clab-External': '1' } });
  } finally {
    await handle.close();
  }
}
