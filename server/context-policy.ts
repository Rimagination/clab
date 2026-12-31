import type { TaskHighlight } from '../shared/session-context.js';
import { estimateTokens } from './context-tokens.js';
import { asksForEvidence, evidenceTerms, linkedEvidence } from './context-evidence.js';
import { asksForRecords, foldRecords, questionSet, recallRecords, recordKeys } from './context-records.js';
import { locate, passageProofs, planRetrieval } from './context-retrieval.js';
import { cosineSimilarity, embedText, isVectorLayerEnabled } from './kb/embedding.js';

// Only accept visible, redacted text from a single authorized snapshot. Rebuild on
// each request so an edit, branch, deletion or retry cannot resurrect old state.
export interface ContextLine {
  index: number;
  role: 'user' | 'assistant';
  text: string;
  label: string;
  recallOnly?: boolean;
  semantic?: import('./context-semantic.js').SemanticMatch;
  taskPriority?: number;
  round?: number;
}

const change = /更正|纠正|修正为|改为|改成|改用|调整为|换成|换用|作废|撤销|取消|不再|以.{1,80}为准|最终(?:用|选|确定)|\b(?:correction|instead|replace|switch to|supersede[sd]?|cancel|revoke|no longer|change .{1,60} to)\b/i;
const choice = /确定|确认|决定|结论|就按|按你说的|同意|采纳|采用|选择|敲定|就用|\b(?:agreed|decided|confirmed|use|approved|go with)\b/i;
const rule = /必须|只改|仅限|不要|不[得许改动能]|严禁|禁止|请勿|限定|约束|保留|始终|务必|\b(?:must|never|only|do not|don't|avoid|keep|required)\b/i;
const progress = /待办|下一步|未完成|已完成|已通过|已验证|验证|测试|阻塞|失败|尚未|剩余|待确认|未解决|\b(?:todo|next steps|tests?|failed|passed|pending|remaining|blocked|completed)\b/i;
const recall = /第\s*(?:[1-9]\d{0,4}|[一二三四五六七八九十])\s*轮|回查|前面|之前|上次|先前|此前|刚才|最初|原来|曾经|上面|回顾|回看|回忆|查找|找出|历史|提到过|还记得|\b(?:earlier|previous(?:ly)?|original(?:ly)?|history|recall|remember|last time)\b/i;
const tentative = /[?？]|是否|假设|如果|例如|比如|考虑|建议|可以吗|要不要|能否|也许|可能|\b(?:if|could|should we|example|maybe)\b/i;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const oldField = /^〔历史值，[^〕]+以后续更正为准〕/;

export function requestsRecall(query: string) {
  return explicitRecall(query) || asksForEvidence(query);
}

export function explicitRecall(query: string) {
  return recall.test(query.slice(0, 800)) || asksForRecords(query.slice(0, 800));
}

// Recognize only explicit assignments. Mark the field, not the entire old message:
// a superseded format must not erase a still-valid independent constraint.
export function fieldOf(clause: string) {
  if (/^(?:请|必须|最终|只需)*(?:导出|输出)(?:为|成)?\s*[a-z0-9.]+$/i.test(clause)) return '输出格式';
  const match = clause.match(/^(?:(?:请|务必|必须|最终|更正|决定|就|本次|把|将|设置|统一|使用|采用|只需|请把|请将)\s*)*(.{1,30}?)(?:改为|改成|改用|换成|调整为|设为|定为|设置为|采用|使用|为|是|用|[=:：])\s*\S/u);
  const field = match?.[1]?.trim() ?? '';
  if (/^(?:导出|输出)(?:文件)?格式$/.test(field)) return '输出格式';
  if (/^[\p{L}\p{N}_. -]{2,24}$/u.test(field)) return field.toLowerCase();
  return clause.match(/^(?:change |switch |set )?([a-z][\w -]{1,25}?) (?:to|is|must be|should be) \S/i)?.[1].toLowerCase();
}

// Shared predicates for transient highlights and persistent source offsets.
export function taskKind(role: ContextLine['role'], text: string) {
  if (tentative.test(text)) return;
  if (role === 'assistant') {
    if (/未完成|尚未|仍未|未解决|还没|并未|\bnot (?:yet )?(?:completed|resolved|done)\b/i.test(text)) return 'pending';
    if (/已解除阻塞|阻塞已解决|不再阻塞|\bunblocked\b/i.test(text)) return 'done';
    if (/待办|下一步|剩余|待确认|\b(?:todo|pending|remaining|next steps?)\b/i.test(text)) return 'pending';
    if (/阻塞|失败|未通过|\b(?:blocked|failed)\b/i.test(text)) return 'blocked';
    if (/已完成|已通过|已验证|已解决|\b(?:completed|passed|resolved)\b/i.test(text)) return 'done';
    if (progress.test(text)) return 'progress';
    return;
  }
  if (/不要|请勿|不得|禁止|严禁|\b(?:never|do not|don't)\b/i.test(text)) return 'constraint';
  if (change.test(text)) return 'correction';
  if (rule.test(text)) return 'constraint';
  if (choice.test(text)) return 'decision';
}

function markUpdates(lines: ContextLine[]) {
  const newer = new Set<string>();
  const replaced = new Set<number>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.role !== 'user' || line.recallOnly) continue;
    const source = line.text.replace(oldField, '');
    const update = change.test(line.text);
    if (!update && !newer.size) continue;
    const marked = new Set<string>();
    const fields = new Set<string>();
    let independent = false;
    for (const sentence of source.split(/\n|[。！!；;]|(?<=[?？])/)) {
      if (sentence.length > 240 || tentative.test(sentence) || /[「“"\x60]/.test(sentence)) {
        if (rule.test(sentence)) independent = true;
        continue;
      }
      for (const part of sentence.split(/[，,]/)) {
        const field = fieldOf(part.trim());
        if ((!field || !newer.has(field)) && (rule.test(part) || choice.test(part) ||
            (change.test(part) && !/^(?:更正|纠正|原方案作废)$/.test(part.trim())))) independent = true;
        if (!field) continue;
        if (newer.has(field)) marked.add(field);
        if (change.test(part) || /^(?:更正|纠正|correction)\s*[,，:：]/i.test(sentence)) fields.add(field);
      }
    }
    if (marked.size) {
      line.text = '〔历史值，' + [...marked].slice(0, 3).join('、') + '以后续更正为准〕' + source;
      if (!independent) replaced.add(line.index);
    }
    for (const field of fields) newer.add(field);
  }
  return replaced;
}

// Excerpt original passages. Keep both ends, plus the passage that earned a
// place in the prompt, including the middle of a very long pasted message.
export function excerpt(text: string, budget: number, focus = -1): string {
  if (!text || budget < 1) return '';
  if (estimateTokens(text) <= budget) return text;
  if (budget < 8) return '';
  const chars = Array.from(text);
  const at = focus > 0 ? Array.from(text.slice(0, focus)).length : 0;
  let lo = 0, hi = Math.min(chars.length, budget * 4);
  let result = '';
  while (lo <= hi) {
    const n = Math.floor((lo + hi) / 2);
    const middle = at > n * 0.45 && at < chars.length - n * 0.35;
    const head = Math.ceil(n * (middle ? 0.18 : 0.55));
    const tail = Math.floor(n * (middle ? 0.18 : 0.45));
    const start = Math.max(head, Math.min(at - Math.floor(n * 0.1), chars.length - n + head));
    const gap = middle ? '…' + chars.slice(start, start + n - head - tail).join('') + '…' : '…（中间省略）…';
    const part = chars.slice(0, head).join('') + gap + chars.slice(chars.length - tail).join('');
    if (estimateTokens(part) <= budget) {
      result = part;
      lo = n + 1;
    } else hi = n - 1;
  }
  return result;
}

const noise = /^(?:我们|一下|这个|那个|什么|帮我|你们|怎么|哪个|可以|继续|完成|请问|提到|之前|the|that|what|was|can|you|please|from|about|our|did|this|with|and)$/i;

/** Keep the match in view instead of resending both ends of a long message. */
export function passageAround(text: string, focus: number, budget: number) {
  if (budget < 8) return '';
  if (focus < 0 || estimateTokens(text) <= budget) return excerpt(text, budget);
  const at = Math.min(focus, text.length);
  let lo = 1, hi = Math.min(text.length, budget * 4), result = '';
  while (lo <= hi) {
    const n = Math.floor((lo + hi) / 2);
    let left = Math.max(0, Math.min(text.length - n, at - Math.floor(n * 0.35)));
    let right = left + n;
    if (/[\uDC00-\uDFFF]/.test(text[left])) left--;
    if (right < text.length && /[\uDC00-\uDFFF]/.test(text[right])) right++;
    const part = (left ? '…' : '') + text.slice(left, right) + (right < text.length ? '…' : '');
    if (estimateTokens(part) <= budget) { result = part; lo = n + 1; }
    else hi = n - 1;
  }
  return result;
}

// One long message can hold several independent answers far apart. Reserve
// space for each original passage instead of repeatedly enlarging the first.
function focusedPassages(text: string, points: number[], budget: number) {
  if (estimateTokens(text) <= budget) return text;
  const offsets = points.slice(0, Math.max(1, Math.floor(budget / 24))).sort((a, b) => a - b);
  const share = Math.floor((budget - offsets.length + 1) / offsets.length);
  return offsets.map(pos => passageAround(text, pos, share)).filter(Boolean).join('\n');
}

function relevant(lines: ContextLine[], request: string, plan = planRetrieval(request)) {
  const query = (questionSet(request)?.text ?? request).slice(0, 800).toLowerCase();
  const lookBack = requestsRecall(request);
  const selectedRound = plan.round;
  const quotes = plan.exact;
  const strict = lookBack && quotes.length > 0 && !selectedRound;
  const words = [...new Set(Array.from(segmenter.segment(query), s => s.segment)
    .filter(w => w.length >= 2 && !noise.test(w) && !recall.test(w) && /[\p{L}\p{N}]/u.test(w)))].slice(0, 12);
  if (!words.length && !quotes.length && !plan.aliases.length && !selectedRound && !lines.some(l => l.semantic)) return [];
  const terms = [...new Set([...quotes, ...words, ...plan.subjects, ...plan.aliases])];
  const hits: { line: ContextLine; focus: number; points?: number[]; matches: string[]; body: string }[] = [];
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.recallOnly && !lookBack && !line.semantic) continue;
    if (selectedRound && line.round !== selectedRound) continue;
    const body = line.text.toLowerCase();
    if (strict && !quotes.some(t => locate(body, t) >= 0)) continue;
    const matches = terms.filter(t => quotes.includes(t) ? locate(body, t) >= 0 : body.includes(t));
    if (!matches.length && !selectedRound && !line.semantic) continue;
    for (const term of matches) counts.set(term, (counts.get(term) ?? 0) + 1);
    hits.push({ line, body, matches, focus: 0 });
  }
  const weight = (term: string) => (quotes.includes(term) ? 6 : words.includes(term) ? 1 : 0.6) *
    Math.log(1 + lines.length / counts.get(term)!);
  const vector = hits.length > 0 && !strict && !selectedRound && isVectorLayerEnabled() && embedText(query);
  const uncovered = new Set(lookBack && !selectedRound ? plan.goals : []);
  const duplicates = new Set<string>();
  const ranked = hits.map(hit => {
    hit.matches.sort((a, b) => weight(b) - weight(a));
    hit.focus = hit.matches.length ? (quotes.includes(hit.matches[0]) ? locate(hit.body, hit.matches[0]) :
      hit.body.indexOf(hit.matches[0])) : hit.line.semantic?.focus ?? 0;
    // Long answers often mention the same term in the introduction, the
    // actual evidence and the conclusion. Prefer the densest matching passage.
    if (!strict && hit.matches.length > 1 && hit.body.length > 240) {
      let best = -1;
      let pos = hit.focus;
      for (let i = 0; i < 12 && pos >= 0; i++) {
        const part = hit.body.slice(Math.max(0, pos - 80), pos + 160);
        const strength = hit.matches.reduce((sum, term) => sum + (part.includes(term) ? weight(term) : 0), 0);
        if (strength > best) { hit.focus = pos; best = strength; }
        pos = hit.body.indexOf(hit.matches[0], pos + hit.matches[0].length);
      }
    }
    const score = hit.matches.reduce((s, t) => s + weight(t), 0);
    return { ...hit, score };
  }).sort((a, b) => b.score - a.score || b.line.index - a.line.index)
    .filter((hit, i) => {
      // Keep a slot for each subject/field pair. A hundred different status
      // lines about A's owner must not crowd out A's deadline or B's owner.
      if (!lookBack || selectedRound) return i < 32 || hit.line.semantic;
      if (duplicates.has(hit.body) && !hit.line.semantic) return false;
      duplicates.add(hit.body);
      let reserved = false;
      for (const goal of uncovered) {
        if (goal.subject && !hit.matches.includes(goal.subject)) continue;
        if (goal.field.length && !goal.field.some(t => hit.matches.includes(t))) continue;
        if (tentative.test(hit.body.slice(Math.max(0, hit.focus - 16), hit.focus + 100))) continue;
        uncovered.delete(goal);
        reserved = true;
      }
      return duplicates.size <= 32 || hit.line.semantic || reserved;
    });
  for (const hit of ranked) {
    const passage = hit.body.slice(Math.max(0, hit.focus - 80), hit.focus + 160);
    if (vector) hit.score += cosineSimilarity(vector, embedText(passage));
    if (hit.line.role === 'user' && change.test(passage)) hit.score += 0.5;
  }
  ranked.sort((a, b) => b.score - a.score || b.line.index - a.line.index);
  if (!selectedRound && ranked.some(h => h.line.semantic)) {
    // Fuse ranks rather than comparing model-specific logits to lexical scores.
    let lex = 0;
    for (const hit of ranked) {
      const semantic = hit.line.semantic;
      const quoted = quotes.some(q => hit.body.includes(q));
      hit.score = (hit.matches.length ? 1 / (20 + ++lex) : 0) +
        (semantic ? 1 / (20 + semantic.rank) : 0) + (quoted ? 1 : 0);
    }
    ranked.sort((a,b) => b.score - a.score);
  }
  if (!lookBack || selectedRound || !plan.goals.length) return ranked.slice(0, 3);

  // Spend the first slots on independent answers. Keep competing values for
  // the same field visible, and let the previous fusion order break ties.
  const proofs = ranked.map(hit => passageProofs(plan, hit.body));
  const selected: typeof ranked = [];
  const seen = new Set<number>();
  const values = new Set<string>();
  const limit = Math.min(8, Math.max(3, plan.goals.length));
  for (const pass of ['coverage', 'conflict', 'fallback']) {
    for (const [i, hit] of ranked.entries()) {
      if (selected.length >= limit) return selected;
      if (selected.includes(hit)) continue;
      const proof = proofs[i].find(p => pass === 'coverage' ? !seen.has(p.goal) :
        p.value && !values.has(p.goal + ':' + p.value));
      if (!proof && pass !== 'fallback') continue;
      if (!proof && seen.size === plan.goals.length && !hit.line.semantic) continue;
      if (proof) hit.focus = proof.focus;
      const points = [hit.focus];
      for (const p of proofs[i]) {
        if (points.every(pos => Math.abs(p.focus - pos) > 96)) {
          if (seen.has(p.goal) || points.length >= 6) continue;
          points.push(p.focus);
        }
        seen.add(p.goal);
        if (p.value) values.add(p.goal + ':' + p.value);
      }
      if (points.length > 1) hit.points = points;
      selected.push(hit);
    }
  }
  return selected;
}

// Local retrieval only. Keep the excerpts grounded in their original turn
// and exclude passages already present in the handoff or another hit.
export function recallPassages(lines: ContextLine[], query: string, budget: number, present: string) {
  const plan = planRetrieval(query);
  const round = plan.round;
  const exact = recallRecords(round ? lines.filter(l => l.round === round) : lines, query, budget, present);
  if (exact) return exact;
  const proactive = !explicitRecall(query);
  const current = !round && !/最初|原来|变更前|更正前|最早|原始|历次|original|before/i.test(query);
  const visible = current ? lines.map(l => ({ ...l, recallOnly: false })) : lines;
  const stale = current ? markUpdates(visible) : new Set<number>();
  const candidates = visible.filter(l => !stale.has(l.index) && !present.includes(l.text) && (!round || l.round === round));
  const accepts = !round && plan.exact.length
    ? (text: string) => plan.exact.some(t => locate(text, t) >= 0) : undefined;
  const targeted = accepts ? candidates.filter(l => accepts(l.text.toLowerCase())) : candidates;
  const split = !plan.multiple && plan.subjects.length > 1;
  const linked = linkedEvidence(targeted, split ? Math.floor(budget * 0.7) : budget, query, present, true, accepts);
  const selected = targeted.filter(l => linked.has(l.index)).map(l => ({ ...l, text: linked.get(l.index)! }));
  let pending = targeted;
  if (selected.length) {
    if (!split) return selected;
    const sent = selected.map(l => l.text.toLowerCase());
    const missing = plan.subjects.filter(s => !sent.some(text => locate(text, s) >= 0));
    if (!missing.length) return selected;
    pending = targeted.filter(l => missing.some(s => locate(l.text.toLowerCase(), s) >= 0));
    for (const line of selected) {
      budget -= estimateTokens(line.label + line.text) + 1;
      present += '\n' + line.text;
    }
  }
  const terms = proactive ? [...evidenceTerms(query), ...plan.aliases, ...plan.subjects] : [];
  const matches = relevant(proactive ? pending.filter(l => {
    const body = l.text.toLowerCase();
    return l.semantic || terms.some(term => body.includes(term));
  }) : pending, query, plan);
  for (const [i, { line, focus, points }] of matches.entries()) {
    if (proactive) {
      const window = line.text.slice(Math.max(0, focus - 96), focus + 160).toLowerCase();
      if (!line.semantic && !terms.some(term => window.includes(term))) continue;
      const start = line.text.lastIndexOf('\n', focus) + 1;
      const end = line.text.indexOf('\n', focus);
      const sentence = line.text.slice(start, end < 0 ? undefined : end).trim();
      if (sentence && present.includes(sentence)) continue;
    }
    const free = budget - estimateTokens(line.label) - 1;
    if (free < 8) break;
    const remaining = matches.length - i;
    const share = plan.goals.length > 1 && remaining > 1 ? Math.max(32, Math.floor(free / remaining)) : free;
    const text = focusedPassages(line.text, points ?? [focus], Math.min(free, share, 320));
    if (!text) continue;
    const core = line.text.slice(Math.max(0, focus - 24), focus + 72);
    if ((!points && present.includes(core)) || present.includes(text.replace(/^…|…$/g, ''))) continue;
    selected.push({ ...line, text });
    present += '\n' + text;
    budget -= estimateTokens(line.label + text) + 1;
  }
  return selected.sort((a, b) => a.index - b.index);
}

// This view is derived from the same visible snapshot for both the picker
// and the model. It contains references, never a second copy of task history.
function taskSignals(eligible: ContextLine[], replaced: Set<number>) {
  const users = eligible.filter(line => line.role === 'user');
  const recentUsers = users.filter(line => !replaced.has(line.index)).reverse();
  const edits = recentUsers.filter(line => change.test(line.text) && !tentative.test(line.text));
  const constraints = recentUsers.filter(line => rule.test(line.text));
  const decision = recentUsers.find(line => choice.test(line.text) && !tentative.test(line.text));
  const checkpoint = eligible.findLast(line => line.role === 'assistant' && progress.test(line.text));
  return { users, recentUsers, edits, constraints, decision, checkpoint };
}

export function taskHighlights(lines: ContextLine[], ids: string[]): TaskHighlight[] {
  const { users, edits, constraints, decision, checkpoint } = taskSignals(lines, markUpdates(lines));
  const result: TaskHighlight[] = [];
  const used = new Set<number>();
  function add(kind: TaskHighlight['kind'], line?: ContextLine, pattern?: RegExp) {
    if (!line || used.has(line.index) || !ids[line.index]) return;
    const at = pattern ? line.text.search(pattern) : 0;
    const text = passageAround(line.text, Math.max(0, at), 96);
    if (!text) return;
    used.add(line.index);
    result.push({ kind, text, messageId: ids[line.index] });
  }
  add('goal', users[0]);
  add('correction', edits[0], change);
  add('constraint', constraints.find(line => !used.has(line.index)), rule);
  add('decision', decision, choice);
  add('progress', checkpoint, progress);
  return result;
}

export interface PackOptions {
  budget: number;
  query?: string;
  paired?: boolean;
  maxMessages?: number;
}

export function packContext(lines: ContextLine[], opts: PackOptions): ContextLine[] {
  const budget = Math.floor(opts.budget);
  const max = opts.maxMessages ?? Infinity;
  if (budget < 1 || max < 1) return [];
  lines = lines.map(line => ({ ...line }));
  const replaced = markUpdates(lines);
  let eligible = lines.filter(line => !line.recallOnly);
  const cost = (line: ContextLine) => estimateTokens(line.label + line.text) + (opts.paired ? 5 : 1);
  const lookBack = lines.length > eligible.length && requestsRecall(opts.query ?? '');
  function fits() {
    if (lookBack || eligible.length > max) return false;
    let left = budget;
    for (const line of eligible) {
      left -= cost(line);
      if (left < 0) break;
    }
    return left >= 0;
  }
  if (fits()) return eligible;

  // Shrink repetitive blocks before ranking messages. Keep the input snapshot
  // intact for coverage accounting, explicit recall, and later edits.
  const query = opts.query ?? '';
  const plan = planRetrieval(query);
  const round = plan.round;
  const keys = recordKeys(query);
  const exact = new Map<number, string>();
  const original = lines;
  for (const samples of [true, false]) {
    let folded = false;
    lines = original.map(line => {
      if (!line.text.includes('\n') || (line.recallOnly && !lookBack)) return line;
      const result = foldRecords(line.text, round && line.round !== round ? new Set() : keys, samples);
      if (result.matched) exact.set(line.index, result.matched);
      if (result.text === line.text) return line;
      folded = true;
      return { ...line, text: result.text };
    });
    eligible = lines.filter(line => !line.recallOnly);
    if (!folded) break;
    if (fits()) return eligible;
  }

  // Rebuild from the original visible rows, never yesterday's shortened text.
  const links = linkedEvidence(original.filter(l => !l.recallOnly && !replaced.has(l.index) && !exact.has(l.index)),
    Math.floor(budget * (opts.paired ? 0.54 : 0.69)), query);
  const byIndex = new Map(lines.map(line => [line.index, line]));
  const chosen = new Map<number, ContextLine>();
  const clipped = new Map<number, number>();
  let free = budget;
  // A single selection algorithm for serialized transcripts and paired chat
  // messages. Reserve the counterpart before committing either half of a pair.
  function put(line: ContextLine | undefined, share: number, focus = -1) {
    if (!line || chosen.has(line.index) || free < 5) return;
    const peer = opts.paired ? byIndex.get(line.index + (line.role === 'user' ? 1 : -1)) : undefined;
    if (opts.paired && !peer || chosen.size + (peer ? 2 : 1) > max) return;
    const limit = Math.min(free, Math.max(opts.paired ? 64 : 36, Math.floor(budget * share)));
    const room = limit - cost({ ...line, text: '' }) - (peer ? cost({ ...peer, text: '' }) : 0);
    if (room < (peer ? 16 : 5)) return;
    const peerSize = peer ? Math.min(estimateTokens(peer.text), Math.floor(room * 0.35)) : 0;
    const points = matches.find(m => m.line === line)?.points;
    const text = points ? focusedPassages(line.text, points, room - peerSize) :
      line.recallOnly ? passageAround(line.text, focus, room - peerSize) : excerpt(line.text, room - peerSize, focus);
    if (!text) return;
    const pair = [{ ...line, text }];
    if (peer) {
      const other = excerpt(peer.text, room - estimateTokens(text), peer.text.search(peer.role === 'user' ? change : progress));
      if (!other) return;
      pair.push({ ...peer, text: other });
    }
    const spent = pair.reduce((sum, entry) => sum + cost(entry), 0);
    if (spent > free) return;
    for (const entry of pair) {
      chosen.set(entry.index, entry);
      if (entry.text !== byIndex.get(entry.index)!.text) {
        clipped.set(entry.index, entry === pair[0] ? focus : byIndex.get(entry.index)!.text.search(entry.role === 'user' ? change : progress));
      }
    }
    free -= spent;
  }

  const { users, recentUsers, edits, constraints, decision, checkpoint } = taskSignals(eligible, replaced);
  const latest = eligible.findLast(line => line.role === 'assistant');
  const focusOf = (line?: ContextLine) => line ? [change, rule, choice].map(re => line.text.search(re)).find(i => i >= 0) ?? -1 : -1;
  // Protect the newest correction even under pressure. Full history stays in
  // the source store. The dispatch order below never changes transcript order.
  const terms = lookBack && !explicitRecall(query) ? [...evidenceTerms(query), ...plan.aliases] : [];
  const matches = relevant(explicitRecall(query) ? lines : lines.filter(line => !replaced.has(line.index) &&
    (!line.recallOnly || line.semantic || terms.some(term => line.text.toLowerCase().includes(term)))), query, plan);
  const anchor = (line?: ContextLine) => matches.find(m => m.line === line)?.focus ?? focusOf(line);
  const edit = edits.find(line => !links.has(line.index) || change.test(line.text.split(/\n#/, 1)[0]));
  put(edit, 0.15, focusOf(edit));
  for (const [index, match] of exact) {
    const line = byIndex.get(index)!;
    put(line, 0.14, line.text.indexOf(match));
  }
  if (requestsRecall(query)) {
    for (const match of matches) {
      if (!links.has(match.line.index)) put(match.line, Math.min(0.12, 0.46 / matches.length), match.focus);
    }
  }
  for (const match of matches) {
    if (match.line.semantic && !links.has(match.line.index)) put(match.line, 0.10, match.focus);
  }
  if (links.size) {
    if (constraints[0] && !links.has(constraints[0].index)) put(constraints[0], 0.08, focusOf(constraints[0]));
    if (!links.has(users[0]?.index)) put(users[0], 0.10, anchor(users[0]));
    if (checkpoint && !links.has(checkpoint.index)) put(checkpoint, 0.08, checkpoint.text.search(progress));
    for (const [index, text] of links) {
      const line = byIndex.get(index)!;
      const intro = line === users[0] && !line.text.startsWith('#') ? line.text.split('\n', 1)[0] : '';
      const lead = intro && estimateTokens(intro) <= 72 ? intro + '\n' : '';
      const fragment = { ...line, text: lead + text };
      const allowance = cost(fragment) + (opts.paired ? Math.ceil(cost(fragment) * 0.55) + 16 : 1);
      if (allowance > free) continue;
      put(fragment, allowance / budget);
      clipped.delete(index);
    }
  }
  put(users[0], 0.14, anchor(users[0]));
  put(users.at(-1), 0.13, anchor(users.at(-1)));
  put(latest, 0.16, matches.find(m => m.line === latest)?.focus ?? latest?.text.search(progress));
  for (const hit of matches) put(hit.line, 0.10, hit.focus);
  for (const line of eligible.filter(l => l.taskPriority && !replaced.has(l.index))
    .sort((a,b) => b.taskPriority! - a.taskPriority! || b.index - a.index).slice(0, 5)) {
    put(line, 0.07, line.role === 'user' ? focusOf(line) : line.text.search(progress));
  }
  put(decision, 0.075, focusOf(decision));
  put(checkpoint, 0.065, checkpoint?.text.search(progress));

  // Keep the actual sentence and its speaker. Never convert a proposal into
  // a decision or silently merge identifiers belonging to different branches.
  const statusOnly = /进度|做到哪|下一步|剩余|\bprogress\b/i.test(query) && !requestsRecall(query);
  const fact = statusOnly ? progress :
    /(?:编号|单号|工单|批次|票据|封签|代号|分支|标记|凭据|铭牌|追踪号|索引|回退点|回滚点|验收|验证结果|未通过|已通过)|\b(?:[a-z][a-z0-9]*[-_]\d[\w.-]*|PASS|FAIL|BLOCKED)\b/i;
  const factFloor = Math.max(0, free - Math.floor(budget * 0.22));
  for (let i = eligible.length - 1; i >= 0 && free > factFloor; i--) {
    const line = eligible[i];
    if (chosen.has(line.index) || replaced.has(line.index)) continue;
    const at = line.text.search(fact);
    if (at >= 0) put(line, 0.06, at);
  }

  const floor = Math.max(0, free - Math.floor(budget * 0.36));
  const seen = new Set<string>();
  for (const line of [...constraints, ...edits, ...recentUsers]) {
    if (free <= floor) break;
    const focus = focusOf(line);
    if (focus < 0 || seen.has(line.text)) continue;
    seen.add(line.text);
    put(line, 0.075, focus);
    // "Use that one" needs the concrete proposal, not an invented decision.
    const previous = byIndex.get(line.index - 1);
    if (choice.test(line.text) && line.text.length <= 100 && previous?.role === 'assistant' && !previous.recallOnly) {
      put(previous, 0.06);
    }
  }
  // Keep representative checkpoints from progressively older parts of the
  // task. Long logs and repeated status messages cannot occupy every slot.
  const checkpointFloor = Math.max(0, free - Math.floor(budget * 0.16));
  for (let end = eligible.length - 4, span = 8; end > 0 && free > checkpointFloor; end -= span, span *= 2) {
    for (let i = end - 1; i >= Math.max(0, end - span); i--) {
      const line = eligible[i];
      if (line.role !== 'assistant' || chosen.has(line.index) || seen.has(line.text)) continue;
      const at = line.text.search(progress);
      if (at < 0) continue;
      put(line, 0.055, at);
      seen.add(line.text);
      break;
    }
  }
  for (let i = eligible.length - 1; i >= 0 && free >= 5 && chosen.size < max; i--) {
    const line = eligible[i];
    if (replaced.has(line.index) || (opts.paired && line.role === 'assistant' && replaced.has(line.index - 1))) continue;
    put(line, 0.14);
  }
  // Shares are reservations, not hard per-message caps. Spend leftover room
  // on the most important clipped passages before giving up usable space.
  for (const [index, focus] of clipped) {
    if (free < 8) break;
    const old = chosen.get(index)!;
    const source = byIndex.get(index)!;
    const remaining = estimateTokens(old.text) + free - 1;
    const points = matches.find(m => m.line === source)?.points;
    const enlarged = { ...source, text: points ? focusedPassages(source.text, points, remaining) :
      source.recallOnly ? passageAround(source.text, focus, remaining) :
      excerpt(source.text, remaining, focus) };
    const extra = cost(enlarged) - cost(old);
    if (extra <= 0 || extra > free) continue;
    chosen.set(index, enlarged);
    free -= extra;
  }
  return [...chosen.values()].sort((a, b) => a.index - b.index);
}
