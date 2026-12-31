/**
 * 回答内容分级渲染（A174）—— 纯计划层。
 *
 * planAnswer 只按「整行」这种最粗的边界把答案切成
 * 正文、资源、证据、表格和代码改动等片段。`md` 片段在显示时
 * 经 normalizeAnswerMarkdown 兼容处理后交给 ChatMarkdown（Cherry）；
 * 卡片把本来就自成一块的内容换成更紧凑的呈现。
 *
 * 表格是唯一的例外 —— 它必须被解析成行列才能做吸顶、对齐与折叠，因此
 * 这里实现了一个**严格受限**的 GFM 表解析（必须有分隔行、至少两列、至少
 * 一行数据）。任何不满足这些条件的 `|` 文本都原样留在 markdown。
 *
 * 之所以坚持行级切分而不是解析 AST：Cherry 的解析结果在 web component 的
 * shadow DOM 里，外部拿不到节点；而卡片必须由 React 渲染（要可展开、要可点）。
 * 行级切分的好处是永远切在段落边界上，不会把一句话拆成两半。
 *
 * 所有判定都是**确定性前缀/整行匹配**，不猜语义：
 *   1. 证据块：```evidence / console / shell / bash / sh 围栏，且首行是 `$ 命令`
 *   2. 链接卡：整行一个链接，保留正文里的引用编号
 *   3. 代码改动卡：整行形如 `path L128–L176 +42 −7`
 *   4. 推测标签：行内 `[推测]`，由装饰层（linkDecor）处理，不在这一层
 *
 * 流式期间只把「已经确定闭合」的块转成卡片（围栏要有收尾、链接组后面要有
 * 非链接行），否则保持 markdown —— 避免流到一半突然从句子变成卡片。
 */

import { Lexer } from 'marked';
import { RESEARCH_CITATION_ID } from '../../shared/research-experiment';
import { chatAudioLink, chatDocumentLink, answerFileReferences, localFileReferences, isCodeFile, isFenceLine, isClosingFence } from '../../shared/chat-media';
import { chatFilePath, desktopFileTarget } from '../../shared/chat-files';

export interface AnswerLinkItem {
  /** 网络链接已规范化。本地文件仅用原始路径向会话接口申请下载。 */
  url: string;
  localFile?: string;
  /** Explicit Markdown link, as distinct from a filename mentioned in prose. */
  linkedFile?: boolean;
  inlineOnly?: boolean;
  revealOnly?: boolean;
  fileIndex?: number;
  lineNumber?: number;
  mediaType?: string;
  /** 卡片标题；纯链接行没有标题时退化成 URL 本身 */
  label: string;
  /** 域名（含端口），11px 等宽那一行用 */
  host: string;
}

export type TableAlign = 'left' | 'center' | 'right';

export type AnswerTableSegment = {
  kind: 'table';
  /** 表头单元格（原始行内文本，渲染层再处理强调/链接） */
  header: string[];
  /** 已按表头列数补齐/截断的数据行 */
  rows: string[][];
  /** 最终对齐：显式分隔符优先，未写则数值列右对齐、其余左对齐 */
  align: TableAlign[];
  /** 该列是否为数值列（用于 data 锚点与图表判定，不代表对齐方式） */
  numeric: boolean[];
  note?: string;
  /** Preserve the original cells for copying. Only registered citations get actions. */
  files?: Map<string, { from: number; to: number; index: number; label: string; line?: number; href: string }[]>;
};

import { chatImageFile, manuscriptImageFile, MARKDOWN_IMAGE_LINE } from '../../shared/markdown-image';

export type AnswerImageLayout = 'row' | 'inline' | 'table';
type ImageGallery = { kind: 'image-gallery'; layout: AnswerImageLayout; title?: string;
  images: { source: string; alt: string; note?: string }[] };
import { chatVideoLink } from '../../shared/chat-video';

export type AnswerSegment =
  | { kind: 'md'; text: string }
  | { kind: 'figure'; source: string; alt: string; caption?: string }
  | ImageGallery
  | { kind: 'video'; source: string; label: string; note?: string }
  | { kind: 'audio'; source: string; label: string; note?: string }
  | { kind: 'links'; items: AnswerLinkItem[] }
  | { kind: 'evidence'; command: string; output: string; lines: number }
  | AnswerTableSegment
  | {
      kind: 'coderef';
      path: string;
      from: number;
      to: number;
      added: number;
      removed: number;
      note?: string;
    };

/** 表格卡折叠阈值：超过这么多行就折起来，由「展开全部 N 行」收盘。 */
export const MAX_TABLE_ROWS = 8;

/** 数值列判定：非空单元格里至少这个比例能被解析成数字 */
const NUMERIC_RATIO = 0.8;

const CITATION_LABEL = new RegExp(`^(?:${RESEARCH_CITATION_ID}|\\d{1,3})$`, 'i');

export function isCitationLabel(label: string): boolean {
  return CITATION_LABEL.test(label.trim());
}

/** 只放行 http/https。`javascript:` / `data:` / `file:` 一律返回 null。 */
export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  // 控制字符 / 换行会让 URL 解析结果和显示文本对不上，直接拒
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** `- [标题](url)` / `1. <url>` / 裸 URL —— 整行必须只有一个链接。 */
const LINE_PREFIX = /^\s*(?:[-*+]|\d{1,3}[.)])\s+/;

export function parseLinkLine(line: string): AnswerLinkItem | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const body = trimmed.replace(LINE_PREFIX, '').trim();
  if (!body || body.length > 2048) return null;

  let label: string | null = null;
  let raw: string | null = null;

  const mdLink = /^\[([^\]]+)\]\(\s*(<[^>]+>|(?:[^\s()<>]|\([^()\s]*\))+)(?:\s+["'][^"']*["'])?\s*\)$/.exec(body);
  if (mdLink) {
    label = mdLink[1];
    raw = mdLink[2].replace(/^<|>$/g, '');
  } else {
    const angle = /^<(https?:\/\/[^>]+)>$/i.exec(body);
    if (angle) {
      raw = angle[1];
    } else if (/^https?:\/\/\S+$/i.test(body)) {
      raw = body;
    }
  }

  if (!raw) return null;
  const url = sanitizeHttpUrl(raw);
  if (!url) return null;
  // 标题里可能带强调符号，卡片标题要干净文本
  const clean = (label ?? '').replace(/\*\*/g, '').replace(/\[|\]/g, '').trim() || url;
  return { url, label: clean, host: hostOf(url) };
}

/** `路径 L128–L176 +42 −7`（路径可带反引号；区间与改动数可选但有就解析） */
const CODE_REF = /^`?([A-Za-z0-9_@./\\:-]+\.[A-Za-z0-9]{1,8})`?\s+L(\d+)\s*[–—–-]\s*L?(\d+)\s*\+\s*(\d+)\s*[−–-]\s*(\d+)(?:\s+(\S.*))?$/;

export function parseCodeRefLine(line: string):
  | (Omit<Extract<AnswerSegment, { kind: 'coderef' }>, 'kind'> & { kind: 'coderef' })
  | null {
  const m = CODE_REF.exec(line.trim());
  if (!m) return null;
  const from = Number(m[2]);
  const to = Number(m[3]);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  return {
    kind: 'coderef',
    path: m[1],
    from,
    to,
    added: Number(m[4]),
    removed: Number(m[5]),
    note: m[6]?.trim() || undefined,
  };
}

/* ══════════════ 表格（GFM） ══════════════
 *
 * 只认「表头行 + 分隔行 + 至少一行数据」的标准 GFM 表；其它带 `|` 的普通
 * 段落一律留在 markdown（误判会把用户的句子吞进表格）。分隔行是硬闸门：
 * 它必须**整行**都是 `:?-+:?` 形态，普通文本极难撞上。
 */

const DELIM_CELL = /^:?-{1,}:?$/;

/** 按 GFM 规则切单元格：支持 `\|` 转义，首尾竖线可有可无。 */
export function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return null;
  let body = trimmed;
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells: string[] = [];
  let buf = '';
  for (let k = 0; k < body.length; k++) {
    const ch = body[k];
    if (ch === '\\' && body[k + 1] === '|') {
      buf += '|';
      k += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

/** 只接受「纯数字」形态：千分位、百分号、货币前缀、正负号、小数。
 *  带单位（`12ms`）不算 —— 单位不同无法比较，右对齐意义也就没了。 */
export function parseNumericCell(raw: string): number | null {
  const t = raw.replace(/`/g, '').trim();
  if (!t) return null;
  const m = /^(?:[¥$€]\s*)?([+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?|[+-]?\d+(?:\.\d+)?)(?:\s*%)?$/.exec(t);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** 渲染层用的纯文本：去掉行内强调/反引号，保留可见字符 */
export function plainCellText(raw: string): string {
  return raw
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/__([^_]*?)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim();
}

function isNumericColumn(rows: string[][], col: number): boolean {
  let filled = 0;
  let numeric = 0;
  for (const row of rows) {
    const cell = row[col] ?? '';
    if (!cell.trim()) continue;
    filled += 1;
    if (parseNumericCell(cell) !== null) numeric += 1;
  }
  return filled > 0 && numeric / filled >= NUMERIC_RATIO;
}

export interface ParsedTable {
  header: string[];
  rows: string[][];
  align: TableAlign[];
  numeric: boolean[];
  /** 表格结束后的下一行下标（不含空行） */
  next: number;
  /** 表格是否已经确定结束（后面还有别的内容）。流式末尾未结束就不转卡。 */
  terminated: boolean;
}

export function parseTableBlock(lines: string[], start: number): ParsedTable | null {
  const headLine = lines[start];
  const delimLine = lines[start + 1];
  if (headLine === undefined || delimLine === undefined) return null;
  const header = splitTableRow(headLine);
  const delim = splitTableRow(delimLine);
  if (!header || !delim) return null;
  // 单列表格不认：那是「带竖线的段落」，不是表格
  if (header.length < 2 || delim.length !== header.length) return null;
  if (!delim.every(cell => DELIM_CELL.test(cell))) return null;

  const explicit = delim.map<TableAlign | null>(cell =>
    cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : null,
  );

  const rows: string[][] = [];
  let j = start + 2;
  for (; j < lines.length; j++) {
    const line = lines[j];
    if (!line.trim()) break;
    const cells = splitTableRow(line);
    if (!cells || cells.length < 2) break;
    // 按表头列数补齐/截断，渲染层不用再关心列数不一致
    const normalized = cells.slice(0, header.length);
    while (normalized.length < header.length) normalized.push('');
    rows.push(normalized);
  }
  // 只有表头没有数据行 → 不当表格卡（渲染出来是一块空壳）
  if (rows.length === 0) return null;

  const numeric = header.map((_, col) => isNumericColumn(rows, col));
  const align = explicit.map<TableAlign>((a, col) => a ?? (numeric[col] ? 'right' : 'left'));
  return { header, rows, align, numeric, next: j, terminated: j < lines.length };
}

function tablePresentation(header: string[], precedingMarkdown: string[]): Pick<AnswerTableSegment, 'header' | 'note'> {
  const from = header.findIndex(cell => /^起始日\s*[（(]含[）)]$/.test(cell));
  const until = header.findIndex(cell => /^结束日\s*[（(]不含[）)]$/.test(cell));
  if (from < 0 || until < 0) return { header };

  // Previous replies may already state the same rule in the paragraph above the table.
  // Move only the unambiguous duplicate. Leave any accompanying explanation in place.
  for (let i = precedingMarkdown.length - 1; i >= 0; i--) {
    if (!precedingMarkdown[i].trim()) continue;
    precedingMarkdown[i] = precedingMarkdown[i].replace(
      /^日期筛选采用左闭右开区间，采集日等于起始日时纳入，等于结束日时排除。\s*/,
      '',
    );
    break;
  }
  return {
    header: header.map((cell, index) => {
      if (index === from) return '起始日';
      if (index === until) return '结束日';
      return cell === '命中的采集日' ? '采集日' : cell;
    }),
    note: '起始日计入，结束日不计入。',
  };
}

export interface AnswerChartData {
  labelHeader: string;
  valueHeader: string;
  max: number;
  rows: Array<{ label: string; value: number; text: string }>;
}

/**
 * 表格驱动的图表候选：**只有**「两列、第二列全是非负数值、至少 3 行」才画。
 *
 * 这是 A174 图表的收敛口径 —— 不引入 mermaid（那是 1.5 MB+ 的渲染器依赖，
 * 还要拖 d3 与联网加载），而是把「标签 + 数值」这种最常见的对比表直接画成
 * 横向条形。任何一条不满足就返回 null，渲染层回退到普通表格卡。
 */
export function chartOf(table: AnswerTableSegment): AnswerChartData | null {
  if (table.header.length !== 2 || table.rows.length < 3) return null;
  if (!table.numeric[1]) return null;
  const rows: AnswerChartData['rows'] = [];
  for (const row of table.rows) {
    const value = parseNumericCell(row[1] ?? '');
    if (value === null || value < 0) return null;
    rows.push({ label: plainCellText(row[0] ?? ''), value, text: plainCellText(row[1] ?? '') });
  }
  const max = Math.max(...rows.map(r => r.value));
  if (max <= 0) return null;
  return {
    labelHeader: plainCellText(table.header[0]),
    valueHeader: plainCellText(table.header[1]),
    max,
    rows,
  };
}

const EVIDENCE_INFO = new Set(['evidence', 'console', 'shell', 'bash', 'sh']);

function padInlineCodeClosers(line: string): string {
  if (!line.includes('\\`')) return line;
  const runs = [...line.matchAll(/`+/g)];
  let start = 0;
  let result = '';
  for (let i = 0; i < runs.length; i++) {
    const opener = runs[i];
    let before = opener.index;
    while (before > 0 && line[before - 1] === '\\') before--;
    // A backslash can escape the first opening tick. Inside code it is literal.
    const width = opener[0].length - (opener.index - before) % 2;
    if (!width) continue;
    let closer = i + 1;
    while (closer < runs.length && runs[closer][0].length !== width) closer++;
    if (closer === runs.length) continue;
    const end = runs[closer].index;
    if (line[end - 1] === '\\') {
      // Cherry mistakes the closing tick for an escape. It trims this padding from <code>.
      result += line.slice(start, end) + ' ';
      start = end;
    }
    i = closer;
  }
  return result + line.slice(start);
}

// Cherry 会把 ***期刊*（出版信息）** 里的三个星号拆错。只对已经配对的
// 嵌套强调换用等价的下划线，跳过行内代码、转义、链接地址和未闭合的流式片段。
function separateNestedEmphasis(line: string): string {
  if (!/(?:^|[^*])\*{3}(?!\*)/.test(line) || /\$[^$]*\$/.test(line)) return line;
  return Lexer.lexInline(line).map(token => {
    const { raw } = token;
    if (token.type !== 'strong' && token.type !== 'em') return raw;
    const { tokens } = token;
    if (!tokens || tokens.length < 2) return raw;
    const innerType = token.type === 'strong' ? 'em' : 'strong';
    const first = tokens[0];
    const last = tokens[tokens.length - 1];
    const atStart = raw.startsWith('***') && first.type === innerType;
    const atEnd = raw.endsWith('***') && last.type === innerType;
    if (!atStart && !atEnd) return raw;
    // 下划线紧挨中英文正文时不会生效。优先改内层，内层与正文连写时改外层。
    const outer = token.type === 'strong' ? '**' : '*';
    const inner = innerType === 'strong' ? '__' : '_';
    const body = raw.slice(outer.length, -outer.length);
    const rest = body.slice(atStart ? first.raw.length : 0, atEnd ? -last.raw.length : undefined);
    if ((atStart && /^[\p{L}\p{N}]/u.test(rest)) || (atEnd && /[\p{L}\p{N}]$/u.test(rest))) {
      const marker = '_'.repeat(outer.length);
      return marker + body + marker;
    }
    const wrap = (value: string) => inner + value.slice(inner.length, -inner.length) + inner;
    return outer + (atStart ? wrap(first.raw) : '') + rest + (atEnd ? wrap(last.raw) : '') + outer;
  }).join('');
}

/** Normalize Markdown for Cherry while preserving the original message. */
export function normalizeAnswerMarkdown(text: string): string {
  if (!text.includes('***') && !text.includes('\\`') && !/\\[(\[]/.test(text)) return text;
  let fence: { marker: string; size: number; quoted: boolean } | null = null;
  let display: 'bracket' | 'dollar' | null = null;
  return text.split('\n').map(line => {
    const unquoted = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
    const quoted = line !== unquoted;
    if (fence && (!fence.quoted || quoted)) {
      if (isClosingFence(fence.quoted ? unquoted : line, fence.marker, fence.size)) fence = null;
      return line;
    }
    fence = null;
    if (display) {
      if (display === 'dollar') {
        if (unquoted.trim() === '$$') display = null;
        return line;
      }
      if (!/^[ \t]*\\\][ \t\r]*$/.test(line)) return line;
      display = null;
      return '$$';
    }
    const opening = isFenceLine(unquoted);
    if (opening) {
      fence = { ...opening, quoted };
      return line;
    }
    if (/^(?: {4}|\t)/.test(unquoted)) return line;
    if (unquoted.trim() === '$$') {
      display = 'dollar';
      return line;
    }
    if (/^[ \t]*\\\[[ \t\r]*$/.test(line)) {
      display = 'bracket';
      return '$$';
    }
    const oneLine = /^[ \t]*\\\[([^\r\n]+?)\\\][ \t\r]*$/.exec(line);
    if (oneLine) return `$$\n${oneLine[1]}\n$$`;
    const normalized = padInlineCodeClosers(line.replace(/(`+)(.*?)\1|(^|[^\\])\\\(([^\n]+?)\\\)/g,
      (whole, ticks, _code, before, latex) => ticks ? whole : `${before}$${latex}$`));
    return separateNestedEmphasis(normalized);
  }).join('\n');
}

const PARAGRAPH_MARKER = /^[ \t]*\[P\d{2,}\][ \t]+/;

/** 旧章节审稿回复保留了分段编号。只识别成组的编辑标记，保留代码与行内引用。 */
export function readAnswerDocument(text: string): { text: string; document: boolean; manuscript: boolean } {
  const startsWithTitle = /^\s*\[P01\][ \t]+#{1,6}[ \t]+/.test(text);
  const manuscript = startsWithTitle || (/^\s*\[P01\][ \t]+/.test(text) && /(?:^|\n)\[P02\][ \t]+/.test(text));
  if (!manuscript) return { text, document: /^\s*#\s+\S/.test(text) && /\n##\s+\S/.test(text), manuscript };

  let fence: ReturnType<typeof isFenceLine> = null;
  const body = text.split('\n').map(line => {
    if (fence) {
      if (isClosingFence(line, fence.marker, fence.size)) fence = null;
      return line;
    }
    const unmarked = line.replace(PARAGRAPH_MARKER, '');
    fence = isFenceLine(unmarked);
    return unmarked;
  }).join('\n');
  return { text: body, document: true, manuscript };
}

/** Book drafts keep image links relative to their drafts directory. */
export function answerImagePath(source: string, manuscript: boolean): string | null {
  const file = manuscript ? manuscriptImageFile(source) : chatImageFile(source);
  return file && !/^(?:[A-Za-z]:)?\//.test(file) ? file : null;
}

const FIGURE_CAPTION = /^\*(图\s*[\d一二三四五六七八九十]|Figure\s+\d).*\*$/i;

function imageSource(source: string) {
  return chatImageFile(source) ?? sanitizeHttpUrl(source) ?? undefined;
}

function imageTable({ header, rows }: ParsedTable): ImageGallery | undefined {
  if (rows.length !== 1 || header.some(label => !label || /[\[\]`<>]/.test(label))) return;
  const images: ImageGallery['images'] = [];
  for (const [index, cell] of rows[0].entries()) {
    const match = MARKDOWN_IMAGE_LINE.exec(cell);
    if (!match) return;
    const source = match[2] ?? match[3];
    if (!imageSource(source)) return;
    images.push({ source, alt: match[1], note: header[index].replace(/\*\*|__/g, '') });
  }
  return { kind: 'image-gallery', layout: 'table', images };
}

function imageRow(part?: AnswerSegment): ImageGallery['images'] | undefined {
  if (part?.kind === 'figure' && !part.caption) return [{ source: part.source, alt: part.alt }];
  if (part?.kind === 'image-gallery' && part.layout === 'row') return part.images;
}

function galleryLine(line: string) {
  const links = localFileReferences(line, imageSource).filter(link => link.embed);
  if (!links.length) return;
  const prefix = line.slice(0, links[0].from).replace(/^\s*(?:[-+*]|\d{1,3}[.)])\s+/, '').trim();
  const named = /^(.{1,120})[:：]$/.exec(prefix);
  let onlyImages = !prefix || !!named;
  const images = links.map(({ source, alt, to }, index) => {
    const gap = line.slice(to, links[index + 1]?.from).trimStart();
    const note = /^(?:（([^）]{1,100})）|\(([^()]{1,100})\))/.exec(gap);
    if (!/^[\s、,，;；。]*$/.test(gap.slice(note?.[0].length ?? 0))) onlyImages = false;
    return { source, alt, note: (note?.[1] ?? note?.[2])?.trim() };
  });
  const segment: ImageGallery = { kind: 'image-gallery', layout: onlyImages && !prefix ? 'row' : 'inline',
    images: onlyImages ? images : images.map(({ source, alt }) => ({ source, alt })),
    title: onlyImages ? named?.[1].replace(/\*\*|__/g, '').trim() : undefined };
  if (onlyImages) return { segment };
  let text = '';
  let start = 0;
  for (const link of links) {
    text += line.slice(start, link.from) + link.alt;
    start = link.to;
  }
  return { segment, text: text + line.slice(start) };
}

function countLines(body: string): number {
  if (!body) return 0;
  return body.split('\n').length;
}

export function planAnswer(text: string, opts: { streaming?: boolean; figures?: boolean; videos?: boolean; imageLinks?: boolean; localFiles?: boolean; inlineFilesOnly?: boolean;
  desktopLinks?: boolean; includeMention?: (source: string) => boolean } = {}): AnswerSegment[] {
  const streaming = !!opts.streaming;
  const lines = text.split('\n');
  const files = new Map<string, AnswerLinkItem>();
  const rendered = new Set<string>();
  function fileItem(source: string, file: string, label: string, explicit: boolean): AnswerLinkItem {
    const key = file.replace(/^(?:\.\/)+/, '');
    let item = files.get(key);
    if (!item) {
      item = { url: source, label, host: '', localFile: file, fileIndex: files.size };
      files.set(key, item);
    }
    if (explicit) item.linkedFile = true;
    return item;
  }
  function fileRefs(line: string) {
    return answerFileReferences(line, opts.desktopLinks ? source => desktopFileTarget(source)?.file : chatFilePath)
      .filter(ref => ref.explicit || (!opts.inlineFilesOnly && (!opts.desktopLinks || chatFilePath(ref.source)) &&
        (!opts.includeMention || opts.includeMention(ref.source))));
  }
  function registerFile(ref: ReturnType<typeof fileRefs>[number]) {
    const item = fileItem(ref.source, ref.file, ref.alt, ref.explicit);
    // Image paths and Markdown links share the inline viewer. Only ![] creates a figure.
    if (opts.desktopLinks && !chatFilePath(ref.source)) item.revealOnly = true;
    if (opts.inlineFilesOnly || item.revealOnly || chatImageFile(ref.source)) item.inlineOnly = true;
    if (ref.line && !item.lineNumber) item.lineNumber = ref.line;
    const format = item.revealOnly ? 'file' : isCodeFile(ref.file) ? 'code' : ref.file.split('.').at(-1)!.toLowerCase();
    const href = '#clab-file-' + item.fileIndex + '-' + format + (ref.line ? '-L' + ref.line : '');
    return { index: item.fileIndex!, href };
  }
  function resource(line: string): AnswerLinkItem | null {
    if (/^(?: {4}|\t)/.test(line)) return null;
    const link = parseLinkLine(line);
    if (link) return isCitationLabel(link.label) ? null : link;
    const doc = opts.localFiles && !streaming && !line.includes('![') && chatDocumentLink(line);
    // A Markdown link to an image stays in its sentence, even on a line of its own.
    // Only explicit ![] embeds should request pixels before the reader clicks.
    return doc ? fileItem(doc.source, doc.file, doc.label, true) : null;
  }
  const out: AnswerSegment[] = [];
  let md: string[] = [];

  const flushMd = () => {
    if (!md.length) return;
    const joined = md.join('\n');
    md = [];
    if (!joined.trim()) return;
    // 合并到上一个 md 片段，减少 ChatMarkdown 实例（否则每个空行都会切一刀）
    const last = out[out.length - 1];
    if (last && last.kind === 'md') last.text = `${last.text}\n${joined}`;
    else out.push({ kind: 'md', text: joined });
  };

  let i = 0;
  // Soft line breaks keep image-only lines in one paragraph. A blank line or a
  // manuscript caption starts a separate preview with its own navigation.
  function pushImages(segment: ImageGallery | Extract<AnswerSegment, { kind: 'figure' }>) {
    const before = opts.imageLinks && !streaming && lines[i - 1]?.trim() && imageRow(out.at(-1));
    const next = imageRow(segment);
    if (before && next) {
      before.push(...next);
      out[out.length - 1] = { kind: 'image-gallery', layout: 'row', images: before };
    } else out.push(segment);
  }
  while (i < lines.length) {
    const line = lines[i];

    // ① 围栏块：只有「命令 + 输出」形态才转证据，其它一律留给 markdown
    const fence = isFenceLine(line);
    if (fence) {
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        if (isClosingFence(lines[j], fence.marker, fence.size)) {
          closed = true;
          break;
        }
      }
      const body = lines.slice(i + 1, closed ? j : lines.length);
      const isEvidence =
        closed &&
        EVIDENCE_INFO.has(fence.info) &&
        body.length > 1 &&
        /^\s*\$ /.test(body[0] ?? '');
      if (isEvidence) {
        flushMd();
        const output = body
          .slice(1)
          .join('\n')
          .replace(/[ \t\n]+$/, '');
        out.push({
          kind: 'evidence',
          command: body[0].replace(/^\s*\$ /, '').trim(),
          output,
          lines: countLines(output),
        });
        i = j + 1;
        continue;
      }
      if (!closed && streaming) {
        // 还没收尾：整段留在 markdown，等闭合再说
        md.push(...lines.slice(i));
        i = lines.length;
        continue;
      }
      md.push(...lines.slice(i, closed ? j + 1 : lines.length));
      i = closed ? j + 1 : lines.length;
      continue;
    }

    const audio = opts.localFiles && !streaming && chatAudioLink(line);
    if (audio) {
      flushMd();
      out.push({ kind: 'audio', ...audio });
      i++;
      continue;
    }
    const video = opts.videos && !streaming && chatVideoLink(line);
    if (video) {
      flushMd();
      out.push({ kind: 'video', ...video });
      i++;
      continue;
    }

    const figure = opts.figures && MARKDOWN_IMAGE_LINE.exec(line);
    if (figure) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const following = lines[j]?.trim();
      const caption = following && FIGURE_CAPTION.test(following) ? following.slice(1, -1) : undefined;
      flushMd();
      pushImages({ kind: 'figure', alt: figure[1], source: figure[2] ?? figure[3], caption });
      i = caption ? j + 1 : i + 1;
      continue;
    }

    // ② GFM 表格 → 表格卡（或表格驱动的图表卡）
    const table = parseTableBlock(lines, i);
    if (table) {
      // 流式期间表格还在往下长：先留 markdown，等它确定结束再换卡，
      // 否则每来一行都会「表格卡 → markdown → 表格卡」闪一次。
      if (!table.terminated && streaming) {
        md.push(...lines.slice(i));
        i = lines.length;
        continue;
      }
      const gallery = opts.imageLinks && !streaming && imageTable(table);
      if (gallery) {
        flushMd();
        out.push(gallery);
        i = table.next;
        continue;
      }
      const presentation = tablePresentation(table.header, md);
      flushMd();
      const segment: AnswerTableSegment = { kind: 'table', ...presentation, rows: table.rows, align: table.align, numeric: table.numeric };
      if (opts.inlineFilesOnly || (opts.localFiles && !streaming)) {
        for (const row of [segment.header, ...segment.rows]) for (const cell of row) {
          if (!cell.includes('](') || segment.files?.has(cell)) continue;
          const links = fileRefs(cell).filter(ref => ref.explicit).map(ref => ({
            from: ref.from, to: ref.to, ...registerFile(ref), label: ref.alt, line: ref.line,
          }));
          if (links.length) (segment.files ??= new Map()).set(cell, links);
        }
      }
      out.push(segment);
      i = table.next;
      continue;
    }

    // A change summary already has its own card. Don't register its path a second time.
    const ref = parseCodeRefLine(line);
    if (ref) {
      flushMd();
      out.push(ref);
      i++;
      continue;
    }

    // Keep the prose in place. Only an opaque index, never a file URL, reaches the Markdown host.
    const head = resource(line);
    let body = line;
    if (!head && (opts.inlineFilesOnly || (opts.localFiles && !streaming))) {
      // While the author is still writing, bind only complete Markdown links.
      // Do not probe filenames, create delivery cards or preload media.
      const refs = fileRefs(line);
      let start = 0;
      if (refs.length) {
        body = '';
        for (const ref of refs) {
          const { href } = registerFile(ref);
          const label = ref.alt.replace(/\\/g, '/').replace(/[\[\]]/g, '\\$&');
          body += line.slice(start, ref.from) + '[' + label + '](' + href + ')';
          start = ref.to;
        }
        body += line.slice(start);
      }
    }
    const gallery = opts.imageLinks && !streaming && galleryLine(body);
    if (gallery) {
      if (gallery.text) md.push(gallery.text);
      flushMd();
      pushImages(gallery.segment);
      i++;
      continue;
    }

    // ③ 连续整行链接
    if (head) {
      let j = i + 1;
      const items: AnswerLinkItem[] = [head];
      while (j < lines.length) {
        const next = !lines[j].trim() ? j + 1 : j;
        const parsed = next < lines.length && resource(lines[next]);
        if (!parsed) break;
        items.push(parsed);
        j = next + 1;
      }
      const terminated = j < lines.length;
      if (terminated || !streaming) {
        flushMd();
        const unique = items.filter(item => {
          if (!item.localFile) return true;
          if (rendered.has(item.localFile)) return false;
          rendered.add(item.localFile);
          return true;
        });
        if (unique.length) out.push({ kind: 'links', items: unique });
        i = j;
        continue;
      }
      // 流式末尾仍可能继续补充标题或链接。
      md.push(...lines.slice(i, j));
      i = j;
      continue;
    }

    md.push(body);
    i++;
  }

  flushMd();
  const attachments = [...files.values()].filter(item => !rendered.has(item.localFile!));
  if (attachments.length) out.push({ kind: 'links', items: attachments });
  return out;
}

/** 单元格里的可用链接数：`[标题](http…)` 与裸 URL 都算，伪协议不计。
 *  与渲染层 `renderCell` 的识别口径一致（那边同样把裸 http(s) 变成可点面）。 */
function countCellLinks(cell: string): number {
  const re = /\[[^\]]+\]\(\s*(<[^>]+>|https?:\/\/[^)\s>]+)\s*\)|https?:\/\/[^\s`|<>()]+/gi;
  let n = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cell))) {
    const raw = (m[1] ?? m[0]).replace(/^<|>$/g, '').replace(/[.,;:!?，。；：！？]+$/, '');
    if (sanitizeHttpUrl(raw)) n += 1;
  }
  return n;
}

/** 只给 UI 用的聚合值：一条答案里有多少个可点的外部链接（闸门断言用） */
export function countHttpLinks(segments: AnswerSegment[]): number {
  let n = 0;
  for (const seg of segments) {
    if (seg.kind === 'links') n += seg.items.filter(item => !item.localFile).length;
    else if (seg.kind === 'table') {
      for (const cell of [...seg.header, ...seg.rows.flat()]) n += countCellLinks(cell);
    } else if (seg.kind === 'md') {
      const re = /\]\(\s*(?:<)?(https?:\/\/[^)\s>]+)/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(seg.text))) if (sanitizeHttpUrl(m[1])) n++;
    }
  }
  return n;
}
