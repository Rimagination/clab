import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import {
  attachmentImageDirectory, CHAT_ATTACHMENT_IMAGE_DIRECTORY, CHAT_ATTACHMENT_IMAGE_ROUTE,
  LEGACY_PASTED_IMAGE_DIRECTORY, MAX_PASTED_IMAGE_BYTES, PASTED_IMAGE_EXTENSIONS,
} from '../../shared/pasted-image.js';
import { dataDirPath } from '../paths.js';

const attachmentDir = join(dataDirPath, CHAT_ATTACHMENT_IMAGE_DIRECTORY);

export function imageMatchesExtension(bytes: Buffer, ext: string): boolean {
  const startsWith = (hex: string) => bytes.toString('hex', 0, hex.length / 2) === hex;
  switch (ext) {
    case 'png': return startsWith('89504e470d0a1a0a');
    case 'jpg': return startsWith('ffd8ff');
    case 'gif': return ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6));
    case 'webp': return startsWith('52494646') && bytes.toString('latin1', 8, 12) === 'WEBP';
    case 'bmp': return bytes.length >= 14 && startsWith('424d');
    default: return false;
  }
}

export function registerPastedImageRoute(app: Express): void {
  app.get(`${CHAT_ATTACHMENT_IMAGE_ROUTE}/:file`, async (req, res) => {
    const { file } = req.params;
    const directory = attachmentImageDirectory(file);
    if (!directory) return res.sendStatus(404);
    const legacy = directory === LEGACY_PASTED_IMAGE_DIRECTORY;
    try {
      const root = await realpath(legacy ? join(tmpdir(), directory) : attachmentDir);
      const target = join(root, file);
      if (await realpath(target) !== target) return res.sendStatus(404);
      const info = await stat(target);
      if (!info.isFile() || info.size > MAX_PASTED_IMAGE_BYTES) return res.sendStatus(404);
      res.set('X-Content-Type-Options', 'nosniff');
      res.sendFile(target, { headers: { 'Cache-Control': legacy ? 'no-store' : 'private, max-age=31536000, immutable' } }, error => {
        if (error && !res.headersSent) res.sendStatus(404);
      });
    } catch {
      res.sendStatus(404);
    }
  });

  const readImage = express.raw({ limit: MAX_PASTED_IMAGE_BYTES, inflate: false, type: 'image/*' });
  app.post('/api/chat/pasted-image', (req, res, next) => {
    const fetchSite = req.get('Sec-Fetch-Site');
    if (fetchSite && fetchSite !== 'same-origin') return res.sendStatus(403);
    next();
  }, readImage, async (req, res) => {
    const mime = req.get('Content-Type')?.split(';')[0].trim().toLowerCase() ?? '';
    const ext = PASTED_IMAGE_EXTENSIONS.get(mime);
    if (!ext) return res.sendStatus(415);
    if (!Buffer.isBuffer(req.body) || !imageMatchesExtension(req.body, ext)) return res.sendStatus(400);

    const hash = createHash('sha256').update(req.body).digest('hex').slice(0, 32);
    const path = join(attachmentDir, `${hash}.${ext}`);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await mkdir(attachmentDir, { recursive: true });
      await writeFile(temp, req.body, { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
      res.set('Cache-Control', 'no-store').json({ path });
    } catch {
      await rm(temp, { force: true }).catch(() => {});
      res.sendStatus(500);
    }
  });
}
