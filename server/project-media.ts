import { constants, promises as io, type Stats } from 'node:fs';
import path from 'node:path';
import { resolveInside } from './fs.js';

const types = new Map([
  ['.pdf', 'application/pdf'], ['.png', 'image/png'], ['.jpeg', 'image/jpeg'], ['.jpg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
]);
export const deliveryMime = (file: string) => types.get(path.extname(file).toLowerCase());
export const deliveryFileLimit = 4 * 1024 * 1024;
type Info = { size: number; modified: number; changed: number };
type Scan = { files: Map<string, unknown>; outputs?: Map<string, Info> };

function matchesMime(bytes: Buffer, mime: string) {
  switch (mime) {
    case 'image/png': return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
    case 'image/gif': return /^GIF8[79]a/.test(bytes.toString('latin1', 0, 6));
    case 'application/pdf': return bytes.toString('latin1', 0, 5) === '%PDF-';
    default: return false;
  }
}

async function readMedia(root: string, rel: string, info: Info, mime: string) {
  const same = (stat: Stats) => stat.isFile() && stat.nlink === 1 && stat.size === info.size &&
    stat.mtimeMs === info.modified && stat.ctimeMs === info.changed;
  const resolved = resolveInside(root, rel);
  if ('error' in resolved || resolved.abs !== path.join(root, rel)) return;
  const file = await io.open(resolved.abs, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const stat = await file.stat();
    if (!same(stat) || await io.realpath(resolved.abs) !== resolved.abs) return;
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) return;
      offset += read.bytesRead;
    }
    const current = await io.lstat(resolved.abs);
    if (current.dev === stat.dev && current.ino === stat.ino && same(current) && same(await file.stat()) &&
        matchesMime(bytes, mime)) return bytes;
  } finally { await file.close(); }
}

// Only changed files from the same safe scan as text reviews may become snapshots.
// On failure keep the relative path and size, never fall back to serving live bytes.
export async function captureProjectMedia(root: string, before: Scan, after: Scan) {
  const items: { path: string; kind: string; size: number; bytes?: Buffer }[] = [];
  let budget = 12 * 1024 * 1024;
  let remaining = 40;
  const names = new Set([...before.files.keys(), ...after.files.keys()]);
  for (const rel of names) {
    const mime = deliveryMime(rel);
    if (!mime) continue;
    const prev = before.outputs?.get(rel), next = after.outputs?.get(rel);
    if ((!prev && before.files.has(rel)) || (!next && after.files.has(rel))) continue;
    if (prev && next && prev.size === next.size && prev.modified === next.modified && prev.changed === next.changed) continue;
    const kind = !next ? 'deleted' : prev ? 'edited' : 'added';
    const size = next?.size ?? 0;
    let bytes: Buffer | undefined;
    if (next && size > 0 && size <= Math.min(budget, deliveryFileLimit) && remaining > 0) {
      budget -= size;
      --remaining;
      bytes = await readMedia(root, rel, next, mime).catch(() => undefined);
    }
    items.push({ path: rel, kind, size, bytes });
  }
  return items;
}
