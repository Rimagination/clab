import { concepts, evidenceTerms } from './context-evidence.js';
import { asksForRecords, questionSet, recordKeys } from './context-records.js';

export function requestedRound(query: string) {
  const n = query.match(/第\s*([1-9]\d{0,4}|[一二三四五六七八九十])\s*轮/)?.[1];
  return n ? Number(n) || '一二三四五六七八九十'.indexOf(n) + 1 : undefined;
}

// SQL trigram, substring and vector hits all require the same final boundary
// check. A prefix of a longer ticket, path component or version is not a hit.
export function locate(text: string, term: string, start = 0): number {
  let pos = text.indexOf(term, start);
  if (!/^[\w./-]+$/.test(term)) return pos;
  while (pos >= 0) {
    const end = pos + term.length;
    if (!/[\w-]/.test(text[pos - 1] ?? '') && !/[\w-]/.test(text[end] ?? '') &&
        !(text[end] === '.' && /\w/.test(text[end + 1] ?? ''))) return pos;
    pos = text.indexOf(term, end);
  }
  return -1;
}

const noise = /^(?:上次|此前|回忆|回查|回看|查找|找出|搜索|对比|对照|核对|历史|之前|提到|哪里|说的|项目|最终|决定|确定|交付|信息|现在|最新|记录|材料|当前|什么|有没有|我们|任务|为什么|记得|前面|提及|last|earlier|previous|original|final|compare|find|lookup|recall|history|please|about|current|latest|our|who|why|did|have|show|tell|list|value)$/i;

export function planRetrieval(request: string) {
  const batch = questionSet(request);
  const raw = (batch?.text ?? request).slice(0, 2400);
  const query = raw.toLowerCase();
  const round = batch?.multiple ? undefined : requestedRound(query);
  const records = asksForRecords(request);
  const literals = [...query.matchAll(/["“「《\x60]([^"”」》\x60\n]{2,100})["”」》\x60]/g)].map(m => m[1]);
  for (const match of query.matchAll(/(?:编号|工单|记录号|单号|#|\b(?:id|ticket))\s*[:：#-]?\s*(\d{2,})/g)) literals.push(match[1]);
  for (const [word] of raw.matchAll(/[a-zA-Z0-9_]+(?:[.\/-][\w-]+)*/g)) {
    if (/[a-z][A-Z]|[_/.-]|[a-zA-Z].*\d|\d.*[a-zA-Z]|^[A-Z]{3,}$/.test(word)) literals.push(word.toLowerCase());
  }
  if (records) literals.push(...recordKeys(request.toLowerCase()));
  // A symbol in one subquestion must not exclude sources for the others.
  const exact = batch?.multiple ? [] : [...new Set(literals.filter(Boolean))].slice(0, 12);
  const fields = concepts.filter(group => group.some(k => locate(query, k) >= 0)).slice(0, 5);
  const terms = evidenceTerms(query).filter(t => !noise.test(t) &&
    !fields.some(g => g.some(k => k.includes(t) || t.includes(k))) && !exact.some(k => k.includes(t)));
  // ICU can split a short name into individual characters.
  if (!terms.length && !exact.length && fields.length) {
    const at = Math.min(...fields.flat().map(k => locate(query, k)).filter(i => i >= 0));
    const name = query.slice(0, at).trim().replace(/^(?:请|问|查|回忆|找出|之前|上次|提到|确定|最终|现在|确认|说|一下|的)+/, '')
      .replace(/(?:的|项目|最终)+$/, '');
    if (/^\p{Script=Han}{2,10}$/u.test(name) && !noise.test(name)) terms.push(name);
  }
  const subjects = exact.length ? exact : terms.slice(0, 6);
  const aliases = fields.flat();
  // Cost and budget are useful discovery terms for each other, but do
  // not count as the same answer when checking field coverage.
  if (aliases.includes('费用')) aliases.push('预算', 'budget');
  if (aliases.includes('预算')) aliases.push('费用', '成本', 'cost');
  const goals = (subjects.length ? subjects : ['']).flatMap(subject =>
    (fields.length ? fields : [[]]).map(field => ({ subject, field }))).filter(g => g.subject || g.field.length);
  const task = /进度|做到哪|剩余|待办|下一步|阻塞|未完成|决定|约束|\b(?:progress|remaining|pending|blocked|next steps)\b/i.test(query);
  const route = batch?.multiple ? 'multi' : round ? 'round' : records ? 'records' : exact.length ? 'literal' : task ? 'task' :
    goals.length > 1 ? 'multi' : 'topic';
  return { round, route, exact, multiple: !!batch?.multiple, aliases: [...new Set(aliases)], goals, subjects };
}
export type RetrievalPlan = ReturnType<typeof planRetrieval>;

const tentative = /[?？]|(?:未|待)确认|待定|未知|不确定|没有找到|无法确认|如果|建议|假设|请问|多少|是什么|哪天|是谁|是否|(?:尚未|还没)确定|\b(?:unknown|maybe|example|what|which|where|when|whether|could|tbd)\b/i;
const assignment = /^(?:改为|改成了?|换成|定为|设为|等于|是|为|[=:：]|\b(?:is|was|to|set)\b)\s*["'“\x60]?([\p{L}\p{N}_./%-]{1,64})/u;
const assertion = /[=:：]|已|通过|失败|采用|改为|定为|必须|不要|禁止|是|为|[0-9]|\b(?:is|was|passed|failed|must|confirmed)\b/;
const scalar = /^(?:负责人|默认值|超时时间|输出格式|截止日期|预算|费用|编号|版本)$/;
export type Proof = { goal: number; focus: number; value?: string };

// Only a short, affirmative passage can cover a goal. Do not join an entity
// from a question to a value from an unrelated message or another table row.
export function passageProofs(plan: RetrievalPlan, text: string) {
  const proofs: Proof[] = [];
  if (!plan.goals.length) return proofs;
  for (const match of text.toLowerCase().matchAll(/[^\n。；;！!?？]+[?？]?/g)) {
    const part = match[0];
    if (plan.subjects.length && !plan.subjects.some(s => part.includes(s))) continue;
    if (tentative.test(part) || /〔历史值|敏感内容已省略|原行超出预算|多处匹配|^【/.test(part)) continue;
    const positions = plan.subjects.map(s => locate(part, s));
    for (const [goal, { subject, field }] of plan.goals.entries()) {
      const at = subject ? positions[plan.subjects.indexOf(subject)] : 0;
      if (at < 0) continue;
      const start = at + subject.length;
      let end = subject ? start + 132 : part.length;
      for (const pos of positions) if (pos >= start && pos < end) end = pos;
      const window = part.slice(start, end);
      const key = field.find(k => locate(window, k) >= 0);
      if (field.length && !key) continue;
      const pos = key ? locate(window, key) : 0;
      const tail = window.slice(pos + (key?.length ?? 0)).split(/[，,]/, 1)[0].trim();
      if (!tail || /^[:：=]?\s*(?:…|\.{3}|[-—]|$)/.test(tail) || tail.endsWith('…')) continue;
      const value = tail.match(assignment)?.[1] ?? tail.match(/^([\w./%-]*\d[\w./%-]*)/)?.[1];
      if (!value && (!assertion.test(tail) || scalar.test(field[0]) || tail.length < 3)) continue;
      if (/^(?:多少|什么|待定|unknown|tbd|null|pending)$/.test(value ?? '')) continue;
      proofs.push({ goal, focus: match.index! + (subject ? at : pos), value: scalar.test(field[0]) ? value : undefined });
    }
    if (proofs.length >= 64) break;
  }
  return proofs;
}

export function assessEvidence(plan: RetrievalPlan, fragments: readonly string[]) {
  const covered = new Set<number>();
  const values = new Set<string>();
  const assigned = new Set<number>();
  let conflict = false;
  for (const fragment of fragments) {
    for (const { goal, value } of passageProofs(plan, fragment)) {
      covered.add(goal);
      if (!value) continue;
      const key = goal + ':' + value;
      if (!values.has(key) && assigned.has(goal)) conflict = true;
      assigned.add(goal);
      values.add(key);
    }
  }
  const missing = plan.goals.filter((_, i) => !covered.has(i));
  const reason = conflict ? 'conflict' : !covered.size ? 'weak' : missing.length ? 'partial' : 'complete';
  return { reason, covered, missing, values };
}
