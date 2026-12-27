import { createHash } from 'node:crypto';
import { cosineSimilarity, embedText } from '../kb/embedding.js';
import { listKnowledgeSources, openSourceIndex, type KnowledgeSource } from './source-index.js';
import { readEasyRag } from './easyrag.js';

export type NativeSource = KnowledgeSource['group'];
export interface NativeHit {
  source: NativeSource;
  sourceId: string;
  sourceLabel: string;
  id: string;
  title: string;
  snippet: string;
  locator: string;
  contentHash: string;
  easyRagEvidenceId?: string;
}
export interface NativeSearchResult { hits: NativeHit[]; warnings: string[] }
interface Row { key: string; title: string; body: string; locator: string }

export function nativeHitId(sourceId: string, key: string) {
  return createHash('sha256').update(JSON.stringify([sourceId, key])).digest('hex').slice(0, 24);
}

export function nativeCitationId(group: NativeSource, hitId: string) {
  return createHash('sha256').update(JSON.stringify([group, hitId])).digest('hex').slice(0, 16);
}

export function evidenceContentHash(body: string) {
  return createHash('sha256').update(body).digest('hex');
}

const stopWords = new Set('a an the of in for with and or to is about 的 了 和 与 关于 查找 是否 资料'.split(' '));
function queryTokens(query: string) {
  const separated = query.toLowerCase().replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu, ' $& ');
  const words = separated.match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens = words.flatMap(word => {
    if (stopWords.has(word)) return [];
    if (!/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(word)) return [word];
    const chars = Array.from(word);
    return chars.length < 2 ? chars : chars.slice(1).map((c,i) => chars[i] + c);
  });
  return [...new Set(tokens)].slice(0,32);
}

function excerpt(text: string, query: string, terms: string[]) {
  if (text.length <= 550) return text;
  const lower = text.toLowerCase();
  let at = lower.indexOf(query);
  if (at < 0) {
    const offsets = terms.map(t => lower.indexOf(t)).filter(i => i >= 0);
    at = offsets.length ? Math.min(...offsets) : 0;
  }
  const start = Math.max(0, Math.min(at - 120, text.length - 550));
  return (start ? '…' : '') + text.slice(start,start + 550) + (start + 550 < text.length ? '…' : '');
}

export async function searchNativeSources(options: {
  query: string;
  sources?: readonly NativeSource[];
  sourceIds?: readonly string[];
  sourceKinds?: readonly string[];
  sourceLabel?: string;
  limit?: number;
  /** Only explicit chat lookups may launch the optional plugin. */
  preferEasyRag?: boolean;
}): Promise<NativeSearchResult> {
  const query = options.query.trim().slice(0,2000).toLowerCase();
  if (!query || (!options.sources?.length && !options.sourceIds?.length)) return {hits:[],warnings:[]};
  const terms = queryTokens(query);
  if (!terms.length) return { hits: [], warnings: ['请输入能标识资料的关键词。'] };
  let catalog: KnowledgeSource[];
  try { catalog = listKnowledgeSources(); }
  catch { return { hits: [], warnings: ['Clab 暂时无法读取本机资料来源列表。'] }; }
  const label = options.sourceLabel?.trim().normalize('NFC').toLowerCase();
  const chosen = catalog.filter(s =>
    (!options.sources || options.sources.includes(s.group)) &&
    (!options.sourceIds || options.sourceIds.includes(s.id)) &&
    (!options.sourceKinds || options.sourceKinds.includes(s.kind)) &&
    (label === undefined || s.label.normalize('NFC').toLowerCase() === label));
  if (label !== undefined && chosen.length !== 1) {
    return { hits: [], warnings: [chosen.length ? '有多个同名来源，请在知识库面板选择具体来源。' : '没有匹配该名称的已绑定来源。'] };
  }
  const limit = Math.max(1,Math.min(options.limit ?? 6,20));
  const warnings: string[] = [];
  if (!chosen.length) warnings.push('所选范围尚未绑定资料来源。');
  const candidates: Array<{hit: NativeHit; score: number}> = [];
  const pluginHits: NativeHit[] = [];
  const active = chosen.filter(s => !s.paused && s.kind !== 'onenote' && s.kind !== 'feishu');
  if (options.preferEasyRag && active.length) {
    const rows = await readEasyRag(active, { query: options.query.trim().slice(0,2000), limit });
    // A source may have been paused or unbound while the plugin was running.
    let current: Map<string, KnowledgeSource>;
    try { current = new Map(listKnowledgeSources().map(s => [s.id, s])); }
    catch { return { hits: [], warnings: ['Clab 暂时无法读取本机资料来源列表。'] }; }
    for (const source of chosen.filter(s => !s.paused)) {
      const now = current.get(source.id);
      if (!now || now.paused || now.path !== source.path || now.kind !== source.kind || now.label !== source.label) {
        return { hits: [], warnings: ['检索期间资料来源有变更，请重新查询。'] };
      }
    }
    for (const row of rows) {
      const source = active.find(s => s.id === row.sourceId);
      if (!source) continue;
      pluginHits.push({
        source: source.group, sourceId: source.id, sourceLabel: source.label + '（EasyRAG）',
        easyRagEvidenceId: row.id, id: nativeHitId(source.id, 'easyrag:' + row.id),
        title: row.title, snippet: excerpt(row.text,query,terms), contentHash: evidenceContentHash(row.text),
        locator: row.page ? 'PDF 第 ' + row.page + ' 页' : 'EasyRAG',
      });
    }
  }
  const vector = embedText(query);
  const match = terms.map(term => '"' + term.replaceAll('"','""') + '"').join(' OR ');
  for (const source of chosen) {
    if (source.paused) {
      if (label !== undefined || options.sourceIds || options.sourceKinds) warnings.push(`${source.label} 已暂停检索。`);
      continue;
    }
    if (pluginHits.some(hit => hit.sourceId === source.id)) continue;
    if (!source.indexedAt) { warnings.push(`${source.label} 尚未建立索引。`); continue; }
    let db;
    try {
      db = openSourceIndex(source.id);
      if (!db) { warnings.push(`${source.label} 索引不可用。`); continue; }
      const rows = db.prepare(`SELECT e.key,e.title,e.body,e.locator FROM lookup
        JOIN evidence AS e ON e.rowid=lookup.rowid WHERE lookup MATCH ?
        ORDER BY bm25(lookup,4,1) LIMIT ?`).all(match,Math.max(24,limit*4)) as unknown as Row[];
      rows.forEach((row,rank) => {
        const snippet = excerpt(row.body,query,terms);
        const body = (row.title + ' ' + row.body).toLowerCase();
        const coverage = terms.filter(t => body.includes(t)).length / terms.length;
        const score = coverage + (body.includes(query) ? 0.45 : 0) +
          Math.max(0,cosineSimilarity(vector,embedText(row.title + ' ' + snippet))) * 0.3 + 1/(rank+4);
        const id = nativeHitId(source.id, row.key);
        candidates.push({
          score,
          hit: {
            source: source.group, sourceId: source.id, sourceLabel: source.label,
            id, title: row.title, snippet, locator: row.locator, contentHash: evidenceContentHash(row.body),
          },
        });
      });
    } catch {
      warnings.push(`${source.label} 的 Clab 索引暂时无法读取。`);
    } finally { db?.close(); }
  }
  candidates.sort((a,b) => b.score-a.score || a.hit.id.localeCompare(b.hit.id));
  const hits: NativeHit[] = [];
  const seen = new Set<string>();
  for (const {hit} of candidates) {
    const key = JSON.stringify([hit.sourceId,hit.locator,hit.snippet]);
    if (!seen.has(key)) { seen.add(key); hits.push(hit); }
    if (hits.length === limit) break;
  }
  // Scores from the two engines are not comparable. Interleave their ranked
  // results so a plugin hit cannot crowd out the requested local-only sources.
  const merged: NativeHit[] = [];
  for (let i = 0; i < limit; i++) {
    if (pluginHits[i]) merged.push(pluginHits[i]);
    if (hits[i]) merged.push(hits[i]);
  }
  return {hits: merged.slice(0,limit),warnings};
}
