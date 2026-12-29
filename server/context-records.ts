import type { ContextLine } from './context-policy.js';
import { estimateTokens } from './context-tokens.js';

const logStart = /^(?:\d{4}[-/]\d\d[-/]\d\d[T ]\d\d:\d\d:\d\d|\[?(?:INFO|DEBUG|TRACE|ERROR|WARN(?:ING)?|FATAL)\b)/i;
const exception = /\b(?:error|fail(?:ed)?|fatal|warn(?:ing)?|blocked)\b|失败|错误|异常|阻塞/i;
const lookup = /查找|查表|查出|查询|查一下|回查|检索|找出|回忆|第.{1,6}列|\b(?:lookup|find|retrieve|recall|look up)\b/i;

// A structured list of questions supplies search terms, not literal strings
// to match in the archive. Keep opaque values (CSV keys, ticket IDs) exact.
export function questionSet(request: string) {
  if (request.length > 32768) return;
  const at = request.search(/[\[{]/);
  if (at < 0) return;
  const end = request.lastIndexOf(request[at] === '{' ? '}' : ']');
  if (end <= at) return;
  let parsed: unknown;
  try { parsed = JSON.parse(request.slice(at, end + 1)); } catch { return; }
  if (!parsed || typeof parsed !== 'object') return;
  if (!Array.isArray(parsed) && !Object.keys(parsed).every(k =>
    /^(?:(?:q(?:uestion)?|问题|题号|第)[ _.-]*)?\d{1,6}题?$/i.test(k))) return;
  const values = Object.values(parsed);
  if (!values.length || values.length > 256 || !values.every(v => typeof v === 'string')) return;
  const prose = (v: string) => /[?？]|什么|多少|最早|首次|分别|何时|哪个|哪些|是否|\p{Script=Han}{5,}|\S+\s+\S+\s+\S+/u.test(v);
  if (!values.some(prose)) return;
  const text = [request.slice(0, at), ...values, request.slice(end + 1)].join('\n');
  return { text, multiple: values.length > 1, keys: values.filter(v => !prose(v) && v.trim()) as string[] };
}

export function asksForRecords(query: string) {
  const batch = questionSet(query);
  if (batch) return batch.keys.length > 0 || /(?:表格|行号|记录号|工单|编号|日志行|\b(?:row|ticket|record)\b)\s*[:：#]?\s*[\w.-]*\d/i.test(batch.text);
  const identified = /行号|记录号|表格|日志|第\s*\d+\s*行|\b(?:row|record|log|column)\b/i.test(query);
  return /[\d"'“「]/.test(query) && (lookup.test(query) || identified && /提取|多少|什么|[?？]|\bshow\b/i.test(query));
}

interface Block {
  start: number;
  end: number;
  header: string;
  keys: string[];
  log: boolean;
}

// Deliberately avoid parsing ambiguous multiline/escaped fields as separate rows.
// Headers and selected rows always use the original, already redacted strings.
function shape(line: string) {
  if (logStart.test(line)) return { kind: 'log', key: '' };
  if (line.length > 8192) return;
  const sep = line.includes('\t') ? '\t' : line.includes('|') ? '|' : ',';
  if (!line.includes(sep)) return;
  const body = sep === '|' ? line.trim().replace(/^\||\|$/g, '') : line;
  if (body.includes('\\|') || body.includes('"') && sep !== ',') return;
  let count = 1, quoted = false, first = -1;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '"') quoted = !quoted;
    if (!quoted && body[i] === sep) {
      if (first < 0) first = i;
      count++;
    }
  }
  if (quoted || first < 0 || count > 256) return;
  const key = body.slice(0, first).trim().replace(/^"(.*)"$/, '$1');
  // Calls, object literals, and assignments with commas are not data rows.
  if (!key || key.length > 128 || /[(){};=]/.test(key)) return;
  return { kind: sep + count, key };
}

function blocks(rows: string[]) {
  const result: Block[] = [];
  for (let i = 0; i < rows.length;) {
    const first = shape(rows[i]);
    if (!first) { i++; continue; }
    const start = i++;
    const keys = [first.key];
    while (i < rows.length) {
      const next = shape(rows[i]);
      if (next?.kind !== first.kind) break;
      keys.push(next.key);
      i++;
    }
    if (i - start < 2) continue;
    const log = first.kind === 'log';
    const divider = first.kind.startsWith('|') && /^[|:\s-]+$/.test(rows[start + 1]);
    const header = !log && (divider || (!/\d/.test(rows[start]) && /\d/.test(rows[start + 1])) ||
      /^(?:id|key|name|code|编号|序号|名称|代码|日期)$/i.test(first.key)) ? rows[start] : '';
    const skip = divider ? 2 : header ? 1 : 0;
    result.push({ start: start + skip, end: i, header, keys: keys.slice(skip), log });
  }
  return result;
}

export function recordKeys(query: string) {
  const keys = new Set<string>();
  if (!asksForRecords(query)) return keys;
  const batch = questionSet(query);
  if (batch) {
    for (const key of batch.keys) keys.add(key);
    query = batch.text;
  }
  for (const token of query.slice(0, 8192).matchAll(/["“「']([^"”」'\n]{1,128})["”」']|[a-z0-9_]+(?:[-./][a-z0-9_]+)*/gi)) {
    const key = token[1] || token[0];
    if (token[1] && /^\s*:/.test(query.slice(token.index! + token[0].length, token.index! + token[0].length + 10))) continue;
    if (token[1] || /\d/.test(key)) keys.add(key);
    if (keys.size >= 256) break;
  }
  return keys;
}

function matchKey(block: Block, rows: string[], i: number, keys: Set<string>) {
  if (!keys.size) return;
  if (!block.log) {
    const key = block.keys[i - block.start];
    return keys.has(key) ? key : undefined;
  }
  for (const hit of rows[i].matchAll(/[a-z0-9_]+(?:[-./][a-z0-9_]+)*/gi)) {
    if (keys.has(hit[0])) return hit[0];
  }
}

// Only called under pressure. Plain prose before and after the block is never
// part of its sample. Smaller budgets can discard the sample before losing facts.
export function foldRecords(text: string, keys: Set<string>, samples: boolean) {
  if (!text.includes('\n')) return { text, matched: '' };
  const rows = text.split(/\r?\n/);
  let cursor = 0, matched = '';
  const output: string[] = [];
  for (const block of blocks(rows)) {
    const { start, end, log } = block;
    const keep = new Set<number>();
    const errors: number[] = [];
    for (let i = start; i < end; i++) {
      if (matchKey(block, rows, i, keys)) { keep.add(i); matched ||= rows[i]; }
      if (exception.test(rows[i])) errors.push(i);
    }
    if (end - start < 10 || (!log && !block.header && !block.keys.some(k => /\d/.test(k)))) continue;
    if (samples) {
      for (const i of [start, start + 1, end - 2, end - 1]) keep.add(i);
    }
    for (const i of [...errors.slice(0, 1), ...errors.slice(-2)]) keep.add(i);
    if (keep.size === end - start) continue;
    for (; cursor < start; cursor++) output.push(rows[cursor]);
    output.push('〔省略' + (end - start - keep.size) + '行〕');
    for (let i = start; i < end; i++) if (keep.has(i)) output.push(rows[i]);
    cursor = end;
  }
  if (!cursor) return { text, matched };
  return { text: output.concat(rows.slice(cursor)).join('\n'), matched };
}

// An ambiguous key must not silently select whichever row happened to fit.
// Include all occurrences together, or omit the group with an explicit warning.
export function recallRecords(lines: ContextLine[], query: string, budget: number, present: string) {
  const keys = recordKeys(query);
  if (!keys.size) return;
  const groups = new Map<string, { line: ContextLine; text: string; row: string }[]>();
  for (const line of lines) {
    const rows = line.text.split(/\r?\n/);
    for (const block of blocks(rows)) {
      for (let i = block.start; i < block.end; i++) {
        const key = matchKey(block, rows, i, keys);
        if (!key) continue;
        const list = groups.get(key) ?? [];
        list.push({ line, text: [block.header, rows[i]].filter(Boolean).join('\n'), row: rows[i] });
        groups.set(key, list);
      }
    }
  }
  if (!groups.size) return;
  const selected: ContextLine[] = [];
  const available = new Set(present.split(/\r?\n/));
  for (const [key, list] of groups) {
    if (list.length === 1 && available.has(list[0].row)) continue;
    const notes = list.map(({ line, text }) => ({ ...line, text }));
    if (list.length > 1) notes[0].text = '〔编号重复，按来源核对〕\n' + notes[0].text;
    let cost = notes.reduce((sum, h) => sum + estimateTokens(h.label + h.text) + 1, 0);
    if (cost > budget) {
      const note = { ...list[0].line, text: '〔' + key + (list.length > 1 ? ' 有多处匹配，需指定来源' : ' 原行超出预算') + '〕' };
      cost = estimateTokens(note.label + note.text) + 1;
      if (cost > budget) continue;
      selected.push(note);
    } else selected.push(...notes);
    budget -= cost;
  }
  return selected.sort((a, b) => a.index - b.index);
}
