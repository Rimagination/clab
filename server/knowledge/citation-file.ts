import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { getMessage } from '../db.js';
import { resolveInside } from '../fs.js';
import { evidenceContentHash, nativeCitationId, nativeHitId } from './native-sources.js';
import { paperHtmlAnchorText } from './paper-file.js';
import { citationPdfLocation, zoteroAnnotationLocator } from '../../shared/kb-location.js';
import type { KbCitationRef } from '../../shared/blocks.js';
import { listKnowledgeSources, openSourceIndex, SourceInputError, type KnowledgeSource } from './source-index.js';
import { columns, openSourceDb } from './source-utils.js';
import { readEasyRag } from './easyrag.js';

function unavailable() { return new SourceInputError('原页已不在可读取的资料源中，可以继续核对保存的片段。', 404); }

// Older messages do not carry the binding UUID. An identical label on a
// newly bound folder must not grant access to an old citation.
function indexedCitation(ref: KbCitationRef, source: KnowledgeSource) {
  const index = openSourceIndex(source.id);
  if (!index) return;
  try {
    const rows = index.prepare('SELECT key,body FROM evidence WHERE locator=?').iterate(ref.locator ?? '');
    for (const { key, body } of rows) {
      if (typeof key !== 'string' || typeof body !== 'string') continue;
      if (nativeCitationId(source.group, nativeHitId(source.id, key)) === ref.citationId &&
        (!ref.sourceContentHash || evidenceContentHash(body) === ref.sourceContentHash)) return body;
    }
  } finally { index.close(); }
}

function samePath(a: string, b: string) { return path.relative(a, b) === ''; }

function boundFile(source: KnowledgeSource, file: string) {
  try {
    const root = fs.realpathSync(source.path);
    if (!samePath(root, source.path)) return; // A registered directory itself was replaced by a junction.
    const isDirectory = fs.statSync(root).isDirectory();
    let base = isDirectory ? root : path.dirname(root);
    if (source.kind === 'zotero') base = path.join(base, 'storage');
    else if (source.kind === 'endnote' && root.toLowerCase().endsWith('.enl')) base = path.join(root.slice(0,-4) + '.Data', 'PDF');
    else if (source.kind !== 'mendeley' && !isDirectory) return samePath(root, file) ? root : undefined;
    if (!samePath(base, fs.realpathSync(base))) return;
    const candidate = resolveInside(base, path.relative(base, file));
    if (!('error' in candidate) && path.extname(candidate.abs).toLowerCase() === path.extname(file).toLowerCase()) return candidate.abs;
  } catch { /* Source was moved, removed, or lost permission. */ }
}

/** An annotation's printed page label need not equal its physical PDF page.
 * Read only the already identified attachment/annotation in the bound Zotero library. */
function zoteroPdf(source: KnowledgeSource, locator: string) {
  const ids = zoteroAnnotationLocator(locator);
  if (source.kind !== 'zotero' || !ids || !samePath(source.path, fs.realpathSync(source.path))) return;
  const database = fs.statSync(source.path).isDirectory() ? path.join(source.path, 'zotero.sqlite') : source.path;
  if (!samePath(database, fs.realpathSync(database))) return;
  const db = openSourceDb(database);
  try {
    if (!columns(db, 'itemAnnotations').includes('position')) return;
    const hasGroups = columns(db, 'groups').includes('libraryID');
    if (ids.group && !hasGroups) return;
    const row = db.prepare(`SELECT a.position, f.path FROM itemAnnotations a
      JOIN items n ON n.itemID = a.itemID JOIN items t ON t.itemID = a.parentItemID AND n.libraryID = t.libraryID
      JOIN itemAttachments f ON f.itemID = t.itemID
      ${hasGroups ? 'LEFT JOIN groups g ON g.libraryID = t.libraryID' : ''}
      WHERE n.key=? AND t.key=? ${hasGroups ? ids.group ? 'AND g.groupID=?' : 'AND g.groupID IS NULL' : ''}
      ${columns(db, 'deletedItems').length ? 'AND NOT EXISTS (SELECT 1 FROM deletedItems WHERE itemID IN (n.itemID,t.itemID,f.parentItemID))' : ''}`)
      .get(ids.annotation, ids.attachment, ...(ids.group ? [ids.group] : []));
    if (!row || typeof row.position !== 'string' || typeof row.path !== 'string' || !row.path.startsWith('storage:')) return;
    const { pageIndex } = JSON.parse(row.position);
    if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) return;
    const attachmentRoot = path.join(path.dirname(database), 'storage', ids.attachment);
    if (!samePath(attachmentRoot,fs.realpathSync(attachmentRoot))) return;
    const resolved = resolveInside(attachmentRoot, row.path.slice(8));
    if (!('error' in resolved)) return { file: resolved.abs, page: pageIndex + 1 };
  } finally { db.close(); }
}

/** A linked Zotero PDF can be outside storage/. Require the exact live
 * attachment under the cited parent, never grant access to its directory. */
function linkedZoteroFile(source: KnowledgeSource, file: string, parent: string) {
  if (source.kind !== 'zotero' || !/^[A-Z0-9]{8}$/.test(parent) ||
      !samePath(file, fs.realpathSync(file)) || !samePath(source.path, fs.realpathSync(source.path))) return;
  const database = fs.statSync(source.path).isDirectory() ? path.join(source.path, 'zotero.sqlite') : source.path;
  if (!samePath(database, fs.realpathSync(database))) return;
  const db = openSourceDb(database);
  try {
    const attachment = db.prepare(`SELECT 1 FROM itemAttachments a JOIN items p ON p.itemID=a.parentItemID
      WHERE p.key=? AND a.linkMode=2 AND a.path=?
      AND NOT EXISTS (SELECT 1 FROM deletedItems WHERE itemID IN (a.itemID,p.itemID))`).get(parent, file);
    if (attachment) return file;
  } finally { db.close(); }
}

export function savedKnowledgeCitation(sessionId: string, messageId: string, citationId: string) {
  const message = getMessage(messageId);
  if (message?.role !== 'assistant' || message.session_id !== sessionId || !message.kb_refs) throw unavailable();
  const refs = JSON.parse(message.kb_refs) as KbCitationRef[];
  const ref = Array.isArray(refs) ? refs.find(r => r?.sourceType === 'native' && r.citationId === citationId) : undefined;
  if (!ref?.locator) throw unavailable();
  return ref;
}

function citationBinding(ref: KbCitationRef, bindings: KnowledgeSource[]) {
  const source = ref.sourceId ? bindings.find(s => s.id === ref.sourceId)
    : bindings.find(s => s.label === ref.sourceLabel && indexedCitation(ref,s));
  if (!source) throw unavailable();
  return source;
}

async function openPdf(ref: KbCitationRef, source: KnowledgeSource, bindings: KnowledgeSource[], zoteroKey?: string) {
  // A bibliography database's directory can contain unrelated PDFs. Only
  // attachment records actually indexed from that database may be opened.
  if (ref.sourceId && (source.kind === 'mendeley' || source.kind === 'endnote') && !indexedCitation(ref,source)) throw unavailable();
  const location = citationPdfLocation(ref) ?? zoteroPdf(source, ref.locator ?? '');
  if (!location || !path.isAbsolute(location.file) || path.extname(location.file).toLowerCase() !== '.pdf') throw unavailable();
  let file: string | undefined;
  if (source.kind === 'paper-archive') {
    if (!indexedCitation(ref, source)) throw unavailable();
    // An archive can remember the old Zotero path through a directory
    // junction. The canonical file must still be inside a bound source.
    const canonical = fs.realpathSync(location.file);
    file = [source, ...bindings.filter(item => ['folder', 'papers', 'zotero'].includes(item.kind))]
      .map(item => boundFile(item, canonical)).find(Boolean);
  } else if (['papers', 'folder', 'zotero', 'endnote', 'mendeley'].includes(source.kind)) {
    file = boundFile(source, location.file);
    if (!file && zoteroKey) file = linkedZoteroFile(source, location.file, zoteroKey);
  }
  if (!file) throw unavailable();
  const { handle, size } = await openBoundFile(file, 256);
  try {
    const head = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (!head.subarray(0, bytesRead).includes('%PDF-')) throw unavailable();
    return { handle, size, page:location.page };
  } catch (error) { await handle.close(); throw error; }
}

async function openBoundFile(file: string, maxMb: number) {
  const before = fs.statSync(file, { bigint:true });
  if (!before.isFile()) throw unavailable();
  const handle = await open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat({ bigint:true });
    if (stat.ino !== before.ino || stat.dev !== before.dev || !samePath(fs.realpathSync(file),file)) throw unavailable();
    if (stat.size > BigInt(maxMb) * 1024n * 1024n) throw new SourceInputError(`原文件超过 ${maxMb} MB，仍可核对已保存的片段。`, 413);
    return { handle, size:Number(stat.size) };
  } catch (error) { await handle.close(); throw error; }
}

/** Resolve files only from a saved citation or a server-issued search receipt. */
export async function openCitationPdf(sessionId: string, messageId: string, citationId: string) {
  const ref = savedKnowledgeCitation(sessionId, messageId, citationId);
  const bindings = listKnowledgeSources();
  return openPdf(ref, citationBinding(ref, bindings), bindings);
}

function htmlLocation(locator: string) {
  const parts = locator.split(' · ');
  for (const [end, part] of parts.entries()) {
    const match = /\.html?#(.+)$/iu.exec(part);
    if (!match) continue;
    const anchor = match[1]!;
    for (let start = end; start >= 0; start--) {
      const file = parts.slice(start, end + 1).join(' · ').slice(0, -anchor.length - 1);
      if (path.isAbsolute(file)) return { file, anchor };
    }
  }
}

export async function openKnowledgeOriginal(ref: KbCitationRef) {
  if (ref.sourceType !== 'native' || !ref.locator) throw unavailable();
  const bindings = listKnowledgeSources();
  const source = citationBinding(ref, bindings);
  if (ref.easyRagEvidenceId) {
    const id = ref.easyRagEvidenceId;
    if (ref.citationId !== nativeCitationId(source.group, nativeHitId(source.id, 'easyrag:' + id))) throw unavailable();
    const [item] = await readEasyRag([source], { id });
    if (item?.id !== id || evidenceContentHash(item.text) !== ref.sourceContentHash) throw unavailable();
    if (item.page && item.file && ref.locator === 'PDF 第 ' + item.page + ' 页') {
      // Only a freshly checked, bound PDF may be opened. Never accept a
      // path from the saved message, a client, or the model.
      const location = { ...ref, locator: item.file + ' · 第 ' + item.page + ' 页' };
      try { return { kind: 'pdf' as const, ...await openPdf(location, source, bindings, item.zoteroKey) }; }
      catch { /* Other library formats can still show the verified text. */ }
    }
    return { kind: 'indexed' as const, text: item.text };
  }
  const body = indexedCitation(ref, source);
  if (!body) throw unavailable();
  if (citationPdfLocation(ref) || zoteroAnnotationLocator(ref.locator)) {
    try { return { kind:'pdf' as const, ...await openPdf(ref, source, bindings) }; }
    catch { return { kind:'indexed' as const, text:body }; }
  }
  const location = htmlLocation(ref.locator);
  if (location) {
    const roots = source.kind === 'paper-archive'
      ? [source, ...bindings.filter(item => item.kind === 'folder' || item.kind === 'papers')]
      : ['folder', 'papers'].includes(source.kind) ? [source] : [];
    const file = roots.map(root => boundFile(root, location.file)).find(Boolean);
    if (file) {
      try {
        const { handle, size } = await openBoundFile(file, 32);
        try {
          const data = Buffer.alloc(size);
          const { bytesRead } = await handle.read(data, 0, size, 0);
          const text = paperHtmlAnchorText(data.subarray(0, bytesRead), location.anchor);
          if (text?.replace(/\s+/gu, '').includes(body.replace(/\s+/gu, ''))) return { kind:'html' as const, text };
        } finally { await handle.close(); }
      } catch { /* The index retains the original evidence if the sidecar is unavailable. */ }
    }
  }
  return { kind:'indexed' as const, text:body };
}
