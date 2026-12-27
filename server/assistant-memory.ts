import { ASSISTANT_MEMORY_LIMIT, ASSISTANT_MEMORY_SOURCE, ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import { preferencesIn, skipLearningText } from './assistant/observations.js';
import { redactForStorage } from './kb/redact.js';
import { createMemory, listMemories, normalizeClaim, invalidateMemory, supersedeMemory, type MemoryInput } from './memstore/store.js';

export const assistantMemoryScope = { scope: 'session', scopeKey: ASSISTANT_SESSION_ID } as const;

const preferences = () => listMemories({ ...assistantMemoryScope, status: 'active', limit: 500 });

export function confirmedPreferences() {
  return preferences().filter(row => row.author === 'user' && row.type === 'preference').map(row => row.claim);
}

// A single style choice can supersede a previous choice in the same dimension.
// Never automatically retire compound or task-scoped instructions.
function previousChoice(claim: string, rows: ReturnType<typeof preferences>) {
  const single = (s: string) => {
    if (/[，,；;。\n]|(?:以及|同时|并且|而且|另外)/.test(s)) return;
    const fields = preferencesIn(s);
    if (fields.length === 1 && !fields[0].key.startsWith('local:')) return fields[0];
  };
  const next = single(claim);
  if (!next) return;
  return rows.find(row => {
    if (row.subject !== 'personal:style') return false;
    const prev = single(row.claim);
    return prev?.key === next.key && prev.label !== next.label;
  });
}

const scopedHabit = /^(?:(?:以后|今后|从现在起)[^。！？?!；;]{1,35}都|每次[^。！？?!；;]{1,35}时[，,]?(?:都)?)(?:先|要|用|按|附|带|别|不要|尽量|保留|采用|遵循|标明|注明|请)[^。！？?!；;]{1,55}[。！!]?$/u;

export function saveLearningCorrection(value: unknown) {
  const claim = typeof value === 'string' ? value.trim() : '';
  if (!normalizeClaim(claim) || claim.length > 120 || /[\r\n]/.test(claim) || skipLearningText(claim)) {
    throw new Error('请填写一条简短的长期偏好，去掉临时要求、敏感信息和链接。');
  }
  const rows = preferences();
  if (rows.some(row => row.normalized_claim === normalizeClaim(claim))) return;
  const input: MemoryInput = {
    ...assistantMemoryScope, type: 'preference', subject: scopedHabit.test(claim) ? 'personal:habit' : 'personal:style', claim,
    author: 'user', status: 'active', confidence: 1, volatility: 'stable',
    evidence: [{ convKey: ASSISTANT_MEMORY_SOURCE, quote: claim }],
  };
  const old = previousChoice(claim, rows);
  if (!(old ? supersedeMemory(old.id, input, 'user').created : createMemory(input))) {
    throw new Error('偏好未保存，原判断保留。请在记忆页核对。');
  }
}

export function personalStyle(request?: string) {
  // Task-specific habits go through the relevance-ranked private recall path.
  return preferences().filter(row => row.subject?.startsWith('personal:') &&
    (request == null || row.subject !== 'personal:habit')).slice(0, 6).map(row => row.claim);
}

/** Only direct, explicit instructions establish enduring preferences. */
export function profileCommand(text: string, replay: boolean): string | undefined {
  if (/[？?]$/.test(text)) return;
  if (/^以后回答时[，,]?请?$/.test(text)) return '请补充你希望我怎样回答。';
  if (/^remember that i prefer$/i.test(text)) return 'Please add your preference.';
  if (text === '我的偏好' || text === '查看我的偏好') {
    const rows = preferences();
    return rows.length ? rows.slice(0, 20).map(row => row.claim).join('\n') : '暂时没有已启用的私有偏好。';
  }
  const forget = text.match(/^(?:忘掉|忘记|不再使用)(?:这条偏好|这条记忆|偏好)[：:，,\s]*(.+)$/);
  const replace = text.match(/^把偏好[：:\s]*[「“](.+)[」”]改成[「“](.+)[」”]$/);
  const nickname = text.match(/^(?:以后|今后|从现在起)(?:请)?叫我([^，,。！？?!]{1,24})$/);
  const style = /^(?:以后|今后|从现在起)(?:请)?(?:回答|回复|说话|跟我说话|和我说话|称呼我|用.{1,20}(?:回答|回复|跟我说话))[^。！？?!；;]{1,95}$/.test(text) ||
    /^Remember that I prefer .{1,150}$/i.test(text);
  const habit = !style && scopedHabit.test(text);
  if (!forget && !replace && !nickname && (style || habit) && skipLearningText(text)) return;
  if (!forget && !replace && !nickname && !style && !habit) return;
  if (replay) return '重新生成不会修改已保存的偏好。';
  if (redactForStorage(text).redactedCount) return '请去掉凭据信息再保存。';
  const oldText = forget?.[1] ?? replace?.[1];
  const subject = nickname ? 'personal:name' : habit ? 'personal:habit' : 'personal:style';
  const rows = preferences();
  const old = rows.find(row => oldText ? row.normalized_claim === normalizeClaim(oldText) :
    nickname && row.subject === subject) ?? (!oldText && style ? previousChoice(text, rows) : undefined);
  if (oldText && !old) return '没有找到完全匹配的私有记忆。可以先说「我的偏好」查看原文。';
  if (forget && old) {
    invalidateMemory(old.id, 'user');
    return '已停用这条私有记忆，今后不再使用。原聊天记录仍保留。';
  }
  const claim = replace?.[2] || text;
  if (claim.length > ASSISTANT_MEMORY_LIMIT) return '这条偏好太长了，请写短一些。';
  const input: MemoryInput = {
    ...assistantMemoryScope, type: 'preference', subject: oldText ? old?.subject : subject,
    claim, author: 'user', status: 'active', confidence: 1, volatility: 'stable',
    evidence: [{ convKey: ASSISTANT_MEMORY_SOURCE, quote: text }],
  };
  if (rows.some(row => row.normalized_claim === normalizeClaim(claim))) return '这条偏好已在使用。';
  const saved = old ? supersedeMemory(old.id, input, 'user').created : createMemory(input);
  return saved ? (nickname ? '好，以后就叫你' + nickname[1] + '。' : '记住了。' + claim + '。') + '已更新助理私有记忆。'
    : '未能保存，请在记忆页核对。';
}

export function assistantMemoryCommand(input: string, name: string): string | undefined {
  let text = input.trim();
  if (name && text.startsWith(name) && /^[\s，,:：]/u.test(text.slice(name.length))) {
    text = text.slice(name.length).replace(/^[\s，,:：]+/u, '');
  }
  if (/[？?]$/u.test(text) || /^记(?:住|下)(?:了)?(?:吗|没|没有)[。！!]?$/u.test(text)) return;
  return text.match(/^(?:(?:请(?:你)?|帮我|替我|麻烦你)\s*)*(?:记住|记下|记一下)[\s：:，,]*(.*)$/su)?.[1]?.trim();
}

export function rememberAssistantMemory(claim: string, source: string, save = true): string {
  if (!normalizeClaim(claim)) return '请告诉我要记住的具体内容。';
  if (claim.length > ASSISTANT_MEMORY_LIMIT) return `一条记忆最多 ${ASSISTANT_MEMORY_LIMIT} 个字，请把要点写短一些。`;
  try {
    const evidence = redactForStorage(source);
    if (evidence.redactedCount) return '这段话含有凭据信息。请去掉凭据，再告诉我想记住的内容。';
    const stored = save && createMemory({
      ...assistantMemoryScope,
      type: 'preference', claim, status: 'active', author: 'user', confidence: 1, volatility: 'stable',
      evidence: [{ convKey: ASSISTANT_MEMORY_SOURCE, quote: evidence.text }],
    });
    if (stored) return `记住了：${stored.claim}。已保存到助理私有记忆。`;
    const exists = listMemories({ ...assistantMemoryScope, status: 'active', limit: 500 })
      .some(item => item.normalized_claim === normalizeClaim(claim));
    return exists ? '这条已经在助理私有记忆里了。' : save ? '这条记忆未能保存。请在 Clab 的记忆页查看。' : '这条记忆目前未启用。';
  } catch (error) {
    console.warn('[Assistant] 保存私有记忆失败:', error instanceof Error ? error.name : 'Error');
    return '这次没能保存记忆，请稍后重试。';
  }
}

export function asksForAssistantMemory(text: string): boolean {
  return /还记得|记得我|让你记|记过|记住的|记下的|记住了什么|记下了什么|有哪些.{0,6}记忆|已保存.*记忆|回忆一下|我的.{0,12}偏好/u.test(text);
}

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const genericWords = new Set([
  '一下', '一个', '以后', '优先', '使用', '偏好', '喜欢', '帮忙', '怎样', '怎么', '提供', '相关', '记住', '需要', '默认',
  'about', 'always', 'could', 'from', 'help', 'please', 'prefer', 'should', 'that', 'this', 'what', 'when', 'with', 'would', 'your',
]);

function keywords(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase();
  const words = new Set(normalized.match(/[a-z0-9]{2,}/g) ?? []);
  for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = Array.from(run);
    for (let i = 1; i < chars.length; i++) words.add(chars[i - 1] + chars[i]);
  }
  return words;
}

function topicWords(text: string): string[] {
  return Array.from(wordSegmenter.segment(text.normalize('NFKC').toLowerCase()))
    .filter(({ isWordLike, segment }) => isWordLike && /^(?:\p{Script=Han}{2,}|[a-z][a-z0-9]{3,})$/u.test(segment) && !genericWords.has(segment))
    .map(({ segment }) => segment);
}

/** User phrases choose a bounded subset of active, private records for this reply. */
export function recallAssistantMemory(query: string): string[] {
  const asking = asksForAssistantMemory(query);
  const text = query.slice(0, 1200);
  const hints = keywords(text);
  const topics = new Set(topicWords(text));
  const listRequest = asking && /记住了什么|记下了什么|有哪些.{0,6}记忆|已保存的.{0,6}记忆/u.test(query);
  try {
    const rows = listMemories({ ...assistantMemoryScope, status: 'active', limit: 500 });
    const matches = rows.map(row => {
      const overlap = [...keywords(row.claim)].filter(term => hints.has(term) && !genericWords.has(term)).length;
      const topicMatch = topics.size > 0 && topicWords(row.claim).some(word => topics.has(word));
      return { row, rank: overlap + Number(topicMatch) };
    });
    const threshold = asking || /用什么|怎么写|什么格式|哪种/u.test(query) ? 1 : 2;
    return matches.filter(({ rank }) => listRequest || rank >= threshold)
      .sort((a, b) => b.rank - a.rank).slice(0, 4).map(({ row }) => row.claim.slice(0, 300));
  } catch (error) {
    console.warn('[Assistant] 读取私有记忆失败:', error instanceof Error ? error.name : 'Error');
    return [];
  }
}
