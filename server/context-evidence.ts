import { questionSet } from './context-records.js';
import type { ContextLine } from './context-policy.js';
import { estimateTokens } from './context-tokens.js';

interface Fact {
  heading: string;
  text: string;
  line: ContextLine;
  priority: number;
}

// Only connect a claim to a heading in the same message. Never carry a heading
// over to another speaker, a new upload, or the next section of a code fence.
const release = /^(?:#{1,5}\s*)?((?:v|version\s*)?\[?\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?\]?)\s*(?:[-–:：]|\()?\s*(\d{4}-\d\d-\d\d)\)?\s*$/i;
const heading = /^#{1,4}\s+(.{1,72})$/;
const signal = /^(?:[-*+]\s+|\d+[.)、]\s*)?(?:结论|决定|依据|负责人|日期|约束|原因|限制|状态|风险|截止|变更|修复|新增|支持|decision|status|owner|deadline|constraint|reason|evidence|risk|date)\s*[:：]/i;
const behavior = /\b(?:option|default|regression|breaking|incompatible|deprecated|no longer|now required|minimum|set to|can now)\b|默认|不兼容|不再|最低/i;
const feature = /^(?:add(?:ed)?|support|allow|default|implement|upgrade|update|introduce|enable|new|change|remove|deprecate|require|drop)\b|默认|新增|弃用|不再|支持|改为/i;

function facts(line: ContextLine): Fact[] {
  if (!line.text.includes('\n') || !/(?:^|\n)(?:#|\[?v?\d+\.\d+)/im.test(line.text)) return [];
  const result: Fact[] = [];
  let title = '', dated = false, fence = '';
  for (const raw of line.text.split('\n')) {
    const s = raw.trim();
    if (!s) continue;
    if (/^(?:~~~|```)/.test(s)) {
      if (!fence) { fence = s.slice(0, 3); title = ''; dated = false; }
      else if (s.startsWith(fence)) fence = '';
      continue;
    }
    if (fence) continue;
    const version = release.exec(s);
    if (version) {
      title = version[1] + ' ' + version[2];
      dated = true;
      continue;
    }
    if (/^#+\s/.test(s)) {
      if (dated && /^###\s+(?:bug fixes|new features|changes|breaking changes|fixes|added|fixed|removed|changed|security|修复|新增|变更)$/i.test(s)) continue;
      title = heading.exec(s)?.[1] ?? '';
      dated = false;
      continue;
    }
    if (!title || (!dated && !signal.test(s)) || s.length > 540 || /^\[[^\]]+\]:/.test(s)) continue;
    const text = s.replace(/^[-*+]\s+/, '');
    result.push({ line, heading: title, text, priority: signal.test(s) ? 5 : behavior.test(text) ? 4 : feature.test(text) ? 3 : 1 });
  }
  return result;
}

// Shared vocabulary for local expansion and for checking a returned passage.
// A query word and its aliases count as one requirement, never as separate votes.
export const concepts = [
  ['报错', '异常', '故障', '错误', 'error', 'failure'],
  ['卡住', '阻塞', '阻碍', '障碍', 'blocker', 'blocked'],
  ['测试', '验证', '验收', 'test', 'tests', 'verification'],
  ['交付物', '产物', '成果', 'artifact', 'deliverable'],
  ['费用', '成本', '开销', '花费', 'cost'],
  ['预算', 'budget'],
  ['截止日期', '截止时间', '截止', '期限', '交期', 'deadline', 'due date'],
  ['编号', '标识符', 'identifier'],
  ['负责人', '责任人', '负责', 'owner', 'assignee'],
  ['默认值', '默认', 'default'],
  ['版本', 'version'],
  ['原因', '成因', '根因', 'reason', 'cause'],
  ['超时时间', '超时', 'timeout'],
  ['输出格式', '导出格式', '格式', 'format'],
  ['进度', '状态', '进展', 'status', 'progress'],
  ['待办', '下一步', '剩余', '未完成', 'pending', 'remaining', 'next steps'],
];

const stop = /^(?:what|which|when|where|with|from|that|does|then|this|what's|please|version|date|the|and|are|was|has|how|you|for|can|\d{4}-\d\d-\d\d)$/i;
const chineseNoise = /^(?:今天|天气|结果|地方|情况|还有|继续|他人|要求|什么|多少|哪个|如何|我们|可以|请问|之前|这个|哪些|是否|分别|比较|首先|现在|版本|最低|对应|提供|支持|首次|日期|时候|问题|需要|确认|查询|一下|回答|进行|还是|当时|时间|根据|完成|内容|具体|怎么)$/;
const words = new Intl.Segmenter('zh', { granularity: 'word' });

export function evidenceTerms(query: string) {
  const input = (questionSet(query)?.text ?? query).slice(0, 2400).toLowerCase();
  const terms = [...input.matchAll(/[a-z][\w-]{2,}|\d+(?:\.\d+)+/g)].map(m => m[0]).filter(w => !stop.test(w));
  if (/\p{Script=Han}/u.test(input)) {
    for (const { segment } of words.segment(input)) {
      if (segment.length >= 2 && /^\p{Script=Han}+$/u.test(segment) && !chineseNoise.test(segment)) terms.push(segment);
    }
  }
  return [...new Set(terms)].slice(0, 48);
}

export function asksForEvidence(query: string) {
  const q = (questionSet(query)?.text ?? query).slice(0, 2400);
  return /哪些|哪个|哪一|哪天|多久|何时|多少|是什么|是多少|何种|最低|最早|首次|分别|比对|对比|对照|核对|回取|检索|搜索|定位|对应|依据|冲突|汇总|兼容|差异|[?？]|\b(?:compare|which|when|what|where|verify|reconcile|earliest|minimum|lookup|retrieve)\b/i.test(q)
    && (evidenceTerms(q).length > 0 || concepts.some(group => group.some(k => q.includes(k))));
}

// Multi-part comparisons often need several different passages even without
// an explicit request to search. Limit the larger reservation to a list of
// substantiated questions or a comparison with several distinct subjects.
export function multiFactRequest(query: string) {
  const batch = questionSet(query);
  const input = (batch?.text ?? query).slice(0, 2400);
  if (!asksForEvidence(input)) return false;
  if (batch?.multiple) return true;
  const terms = evidenceTerms(input);
  if (terms.length < 5) return false;
  const parts = input.split(/[。？?！!、；;，,\n]/).filter(part => part.trim().length > 3);
  return parts.length >= 3 || /分别|各自|对比|比较|差异|汇总|\b(?:compare|reconcile|versus)\b/i.test(input);
}

function concise(text: string) {
  const plain = text.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1').replace(/\x60/g, '')
    .replace(/^Add support for /i, 'Support ');
  return plain.length <= 100 ? plain : plain.slice(0, 96).replace(/\s+\S*$/, '') + '…';
}

// Select whole evidence units, spreading the first pass over source messages.
// Subsequent passes fill in other headings and only then secondary details.
export function linkedEvidence(lines: ContextLine[], budget: number, query = '', present = '', recall = false,
  accepts?: (body: string) => boolean) {
  const selected = new Map<number, string>();
  if (budget < 24 || !lines.length) return selected;
  const terms = evidenceTerms(query);
  const origins = new Map<number, ContextLine>();
  const buckets = lines.map(line => {
    const seen = new Set<string>();
    const ranked = facts(line).map(f => {
      const body = (f.heading + ' ' + f.text).toLowerCase();
      if (accepts && !accepts(body)) return { ...f, relevance: 0 };
      const identifiers = terms.length ? new Set(body.match(/[a-z][\w-]*|\d+(?:\.\d+)+/g)) : undefined;
      const matches = terms.filter(term => /^[a-z0-9]/.test(term) ? identifiers?.has(term) : body.includes(term));
      const relevance = matches.reduce((n, term) => n + Math.min(10, term.length), 0);
      return { ...f, relevance };
    }).filter(f => !recall || (f.relevance && !present.includes(f.text) &&
      !(present.includes(f.heading) && present.includes(concise(f.text)) && !concise(f.text).endsWith('…'))))
      .sort((a, b) => b.relevance - a.relevance || b.priority - a.priority || a.text.length - b.text.length);
    if (ranked.length) origins.set(line.index, line);
    return ranked.map(f => {
      const first = !seen.has(f.heading);
      seen.add(f.heading);
      return { ...f, first };
    }).sort((a, b) => b.relevance - a.relevance || Number(b.first) - Number(a.first));
  }).filter(b => b.length);
  const picked = new Map<number, Map<string, string[]>>();
  const queue = buckets.flatMap(bucket => bucket.map((f, position) => ({ f, position })));
  queue.sort((a, b) => b.f.relevance - a.f.relevance || Number(b.f.priority > 1) - Number(a.f.priority > 1) || a.position - b.position || b.f.priority - a.f.priority);
  for (const { f } of queue) {
    if (budget < 5) break;
    const { index, label } = f.line;
    const headings = picked.get(index) ?? new Map<string, string[]>();
    const claims = headings.get(f.heading) ?? [];
    const body = recall ? f.text : concise(f.text);
    const cost = estimateTokens((claims.length ? ' / ' : '\n' + f.heading + ' ') + body)
      + (headings.size ? 0 : estimateTokens(label) + (recall ? 3 : 11));
    if (cost > budget || claims.includes(body)) continue;
    budget -= cost;
    claims.push(body);
    headings.set(f.heading, claims);
    picked.set(index, headings);
  }
  for (const [index, entries] of picked) {
    const origin = origins.get(index);
    const source = !recall && origin?.round ? '〔第' + origin.round + '轮〕' : '';
    selected.set(index, source + [...entries].map(([name, items]) => name + ' ' + items.join(' / ')).join('\n'));
  }
  return selected;
}
