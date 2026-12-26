import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Response } from 'express';
import { MAX_TEXT_BYTES, readFileInside, resolveInside } from './fs.js';

const version = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function inspectFile(root: string, rel: string) {
  const target = resolveInside(root, rel);
  if ('error' in target || !fs.statSync(target.abs, { throwIfNoEntry: false })?.isFile()) return;
  const file = readFileInside(root, rel);
  if ('error' in file || file.kind !== 'text') return;
  const bytes = fs.readFileSync(file.abs);
  if (bytes.length > MAX_TEXT_BYTES) return;
  const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  const content = file.content ?? '';
  return { target: file.abs, bytes, bom, content, editable: (bom ? bytes.subarray(3) : bytes).equals(Buffer.from(content)) };
}

export function registerWorkspaceTextEditor(app: Express, route: string, rootOf: (res: Response) => string) {
  app.get(route, (req, res) => {
    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    try {
      const current = inspectFile(rootOf(res), rel);
      if (!current) return res.status(404).json({ error: '无法读取此文本文件。' });
      res.set('Cache-Control', 'no-store').json({ content: current.content, revision: version(current.bytes), editable: current.editable });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  app.put(route, express.json({ limit: '7mb' }), (req, res) => {
    const { content, revision } = req.body ?? {};
    if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > MAX_TEXT_BYTES ||
        typeof revision !== 'string') return res.status(400).json({ error: '保存需要文件版本和有效文本。' });
    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    const changed = () => res.status(409).json({ error: '文件已有新改动。请先复制草稿，再重新打开文件核对。' });
    try {
      const root = rootOf(res);
      const current = inspectFile(root, rel);
      if (!current?.editable) return res.status(409).json({ error: '当前文件无法编辑，请重新打开。' });
      if (version(current.bytes) !== revision) return changed();
      const eol = current.content.includes('\r\n') && !current.content.replace(/\r\n/g, '').includes('\n')
        ? content.replace(/\r?\n/g, '\r\n') : content;
      const bytes = Buffer.from((current.bom ? '\ufeff' : '') + eol);
      if (bytes.length > MAX_TEXT_BYTES) return res.status(400).json({ error: '文件超出编辑大小上限。' });
      const tmp = path.join(path.dirname(current.target), `.clab-save-${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: fs.statSync(current.target).mode });
        const resolved = resolveInside(root, rel);
        if ('error' in resolved || resolved.abs !== current.target || version(fs.readFileSync(current.target)) !== revision) return changed();
        fs.renameSync(tmp, current.target);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
      res.json({ revision: version(bytes), content: eol });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
}
