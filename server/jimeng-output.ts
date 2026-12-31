import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isJimeng } from '../shared/media.js';
import { dataDirPath } from './paths.js';
import { resolveInside } from './fs.js';

export function jimengSessionDir(contact: string, session: string) {
  return path.join(dataDirPath, 'jimeng', contact, createHash('sha256').update(session).digest('hex'));
}

// Only a cited media file from this author and conversation can leave the
// private output tree. Never expose job state or promote an app folder to cwd.
export function jimengOutput(author: string | null | undefined, session: string, file: string) {
  if (!author || !isJimeng(author) || !path.isAbsolute(file)) return;
  const root = path.join(jimengSessionDir(author, session), 'output');
  const parts = path.relative(root, file).split(path.sep);
  if (parts.length !== 2 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parts[0]) ||
      !/^[^./\\:][^/\\:]*\.(?:mp4|webm|m4v|mov|mp3|wav|aac|ogg|m4a|flac|png|jpe?g|webp|avif|glb|gltf|obj|fbx|zip|usdz)$/i.test(parts[1])) return;
  const rel = path.relative(dataDirPath, file);
  const checked = resolveInside(dataDirPath, rel);
  if ('error' in checked || path.relative(path.join(checked.rootReal, rel), checked.abs)) return;
  const stat = fs.statSync(checked.abs, {throwIfNoEntry:false});
  if (stat?.isFile() && stat.nlink === 1) return {abs:checked.abs, size:stat.size};
}
