import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToChat } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { dataDirPath } from '../paths.js';
import { feishuDocument, oneNoteId } from '../../shared/knowledge-notes.js';

export const sourceKinds = ['zotero', 'folder', 'obsidian', 'notion', 'onenote', 'feishu', 'endnote', 'mendeley', 'citavi', 'papers', 'paper-archive'] as const;
export type SourceKind = typeof sourceKinds[number];
export interface KnowledgeSource {
  id: string;
  kind: SourceKind;
  label: string;
  path: string;
  group: 'materials' | 'papers';
  documents: number;
  indexedAt: string | null;
  warnings: string[];
  warningCount: number;
  indexing: boolean;
  paused: boolean;
}
interface SourceRow {
  id: string;
  kind: SourceKind;
  label: string;
  path: string;
  generation: string | null;
  documents: number;
  indexed_at: string | null;
  warnings: string;
  warning_count: number;
  paused: number;
}
export class SourceInputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function storageDirectory() {
  if (process.env.CLAB_KNOWLEDGE_DIR) return path.resolve(process.env.CLAB_KNOWLEDGE_DIR);
  const file = path.join(dataDirPath, 'native-knowledge.json');
  if (fs.existsSync(file)) {
    const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof config.storageDirectory === 'string' && path.isAbsolute(config.storageDirectory)) return config.storageDirectory;
  }
  return path.join(dataDirPath, 'knowledge');
}

function registry() {
  const root = storageDirectory();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(root, 'sources.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, path TEXT NOT NULL,
        path_key TEXT NOT NULL, generation TEXT, documents INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT, warnings TEXT NOT NULL DEFAULT '[]', warning_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(kind, path_key)
      );
      CREATE TABLE IF NOT EXISTS paused_sources (
        source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE
      );`);
    return db;
  } catch (err) { db.close(); throw err; }
}

const builds = new Map<string, { result: Promise<KnowledgeSource>; controller: AbortController }>();
const selectSources = 'SELECT *, EXISTS(SELECT 1 FROM paused_sources WHERE source_id=sources.id) AS paused FROM sources';
const groupOf = (kind: SourceKind) => kind === 'papers' || kind === 'paper-archive' ? 'papers' as const : 'materials' as const;
function view(row: SourceRow): KnowledgeSource {
  return {
    id: row.id, kind: row.kind, label: row.label, path: row.path, paused: !!row.paused,
    group: groupOf(row.kind), indexedAt: row.indexed_at, documents: row.documents,
    warnings: JSON.parse(row.warnings), warningCount: row.warning_count, indexing: builds.has(row.id),
  };
}
function getRow(db: DatabaseSync, id: string) {
  const row = db.prepare(selectSources + ' WHERE id=?').get(id) as unknown as SourceRow | undefined;
  if (!row) throw new SourceInputError('资料来源不存在', 404);
  return row;
}
export function listKnowledgeSources(): KnowledgeSource[] {
  const db = registry();
  try { return (db.prepare(selectSources + ' ORDER BY label,id').all() as unknown as SourceRow[]).map(view); }
  finally { db.close(); }
}
export function pauseKnowledgeSource(id: string, paused: boolean) {
  const db = registry();
  try {
    getRow(db, id);
    if (paused) db.prepare('INSERT OR IGNORE INTO paused_sources(source_id) VALUES(?)').run(id);
    else db.prepare('DELETE FROM paused_sources WHERE source_id=?').run(id);
    return view(getRow(db, id));
  } finally { db.close(); }
}
function contains(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
export function addKnowledgeSource(kind: string, filePath: string, label?: string) {
  if (kind === 'feishu') {
    const doc = feishuDocument(filePath);
    if (!doc) throw new SourceInputError('请粘贴飞书新版文档或知识库页面的 HTTPS 链接。');
    return bind(kind, doc.url, doc.type + '/' + doc.token, label?.trim() || '飞书云文档 ' + doc.token.slice(-6));
  }
  if (kind === 'onenote') {
    if (!oneNoteId.test(filePath)) throw new SourceInputError('请选择一个 OneNote 分区。');
    return bind(kind, filePath, filePath.toLowerCase(), label?.trim() || 'OneNote');
  }
  if (!sourceKinds.includes(kind as SourceKind) || !filePath || !path.isAbsolute(filePath)) {
    throw new SourceInputError('请选择来源类型并填写本机绝对路径');
  }
  let location: string;
  try { location = fs.realpathSync(filePath); } catch { throw new SourceInputError('找不到此资料路径'); }
  const root = storageDirectory();
  if (contains(location, root) || contains(root, location)) throw new SourceInputError('资料路径与 Clab 自己的索引目录重叠');
  const key = process.platform === 'win32' ? location.toLowerCase() : location;
  const name = label?.trim() || path.basename(location) || kind;
  return bind(kind, location, key, name);
}
function bind(kind: string, location: string, key: string, name: string) {
  const db = registry();
  try {
    db.prepare('INSERT INTO sources(id, kind, label, path, path_key) VALUES(?,?,?,?,?) ON CONFLICT(kind,path_key) DO NOTHING')
      .run(randomUUID(), kind, name.slice(0, 160), location, key);
    return view(db.prepare(selectSources + ' WHERE kind=? AND path_key=?').get(kind,key) as unknown as SourceRow);
  } finally { db.close(); }
}
function indexPath(generation: string) {
  if (!/^[0-9a-f-]{36}$/i.test(generation)) throw new Error('索引版本无效');
  return path.join(storageDirectory(), generation + '.sqlite');
}
function retire(generation: string | null) {
  if (generation) {
    try { fs.unlinkSync(indexPath(generation)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[KB] 无法清理已停用的索引版本'); }
  }
}
export function removeKnowledgeSource(id: string) {
  const db = registry();
  try {
    const previous = db.prepare('DELETE FROM sources WHERE id=? RETURNING generation').get(id);
    if (!previous) throw new SourceInputError('资料来源不存在', 404);
    builds.get(id)?.controller.abort(new Error('资料来源已解除绑定'));
    retire(previous.generation as string | null);
  } finally { db.close(); }
}

// SQLite's unicode tokenizer treats continuous Han text as one word. Index
// overlapping character pairs as well, so Chinese terms inside a sentence match.
export function fullTextTokens(value: string) {
  return value.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu, run => {
    const chars = Array.from(run);
    const parts = chars.flatMap((c, i) => i+1 < chars.length ? [c, c + chars[i+1]] : [c]);
    return ' ' + parts.join(' ') + ' ';
  });
}

async function build(id: string, signal: AbortSignal): Promise<KnowledgeSource> {
  const catalog = registry();
  const version = randomUUID();
  let target: DatabaseSync | undefined;
  let published = false;
  try {
    const row = getRow(catalog, id);
    const warnings: string[] = [];
    let warningCount = 0;
    const warn = (message: string) => {
      warningCount++;
      if (warnings.length < 5) warnings.push(message.slice(0, 300));
    };
    const reader = groupOf(row.kind) === 'papers'
      ? (await import('./paper-sources.js')).readPaperSource : (await import('./source-readers.js')).readConnectedSource;
    target = new DatabaseSync(indexPath(version));
    // Only the private draft is writable. A failed refresh leaves the previous
    // published file available, even to readers in a second Clab process.
    target.exec(`PRAGMA journal_mode=DELETE; PRAGMA temp_store=MEMORY;
      CREATE TABLE evidence (key TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL, locator TEXT NOT NULL);
      CREATE VIRTUAL TABLE lookup USING fts5(title,body,content='',tokenize='porter unicode61'); BEGIN`);
    const insert = target.prepare('INSERT INTO evidence(key,title,body,locator) VALUES(?,?,?,?)');
    const terms = target.prepare('INSERT INTO lookup(rowid,title,body) VALUES(?,?,?)');
    let count = 0;
    let lastYield = Date.now();
    for await (const item of reader(view(row), signal, warn)) {
      signal.throwIfAborted();
      const text = item.text?.trim();
      if (!text || !item.id) continue;
      // Bound each evidence card; retain all of a long note and enough local
      // context at boundaries to check a passage against the source.
      let start = 0;
      while (start < text.length) {
        const maxEnd = Math.min(text.length, start + 2000);
        const boundary = maxEnd < text.length ? Math.max(
          text.lastIndexOf('\n', maxEnd), text.lastIndexOf('。', maxEnd), text.lastIndexOf('. ', maxEnd),
        ) : -1;
        let end = boundary > start + 1000 ? boundary + 1 : maxEnd;
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
        const part = text.slice(start,end);
        const key = JSON.stringify([item.id,start]);
        const locator = text.length > 2000 ? `${item.locator} · 字符 ${start + 1}–${end}` : item.locator;
        const result = insert.run(key, item.title, part, locator);
        terms.run(result.lastInsertRowid, fullTextTokens(item.title), fullTextTokens(part));
        count++;
        if (count % 1000 === 0) {
          target.exec('COMMIT; BEGIN');
          // Another Clab process can remove or refresh this binding as well.
          if (getRow(catalog,id).generation !== row.generation) {
            throw new SourceInputError('另一进程已更新该资料来源', 409);
          }
        }
        if (Date.now() - lastYield > 40) { await yieldToChat(); lastYield = Date.now(); }
        if (end === text.length) break;
        start = end - 80;
      }
    }
    if (!count && warningCount) throw new Error('没有产生可用证据。' + warnings.join('；'));
    target.exec('COMMIT');
    target.close();
    target = undefined;
    const result = catalog.prepare(`UPDATE sources SET generation=?,documents=?,indexed_at=?,warnings=?,warning_count=?
      WHERE id=? AND generation IS ? RETURNING *`).get(version,count,new Date().toISOString(),
        JSON.stringify(warnings),warningCount,id,row.generation) as unknown as SourceRow | undefined;
    if (!result) throw new SourceInputError('资料来源已移除或已由另一进程更新', 409);
    published = true;
    retire(row.generation);
    return { ...view(getRow(catalog, id)), indexing: false };
  } finally {
    target?.close();
    catalog.close();
    if (!published) retire(version);
  }
}
export function indexKnowledgeSource(id: string): Promise<KnowledgeSource> {
  const running = builds.get(id);
  if (running) return running.result;
  const controller = new AbortController();
  const result = build(id,controller.signal).finally(() => builds.delete(id));
  builds.set(id, { result,controller });
  return result;
}

export function openSourceIndex(id: string): DatabaseSync | undefined {
  const db = registry();
  try {
    const row = getRow(db,id);
    return row.generation ? new DatabaseSync(indexPath(row.generation), { readOnly:true }) : undefined;
  } finally { db.close(); }
}
