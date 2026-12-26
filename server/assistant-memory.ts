import { ASSISTANT_MEMORY_LIMIT, ASSISTANT_MEMORY_SOURCE, ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import { redactForStorage } from './kb/redact.js';
import { createMemory, listMemories, normalizeClaim } from './memstore/store.js';

export const assistantMemoryScope = { scope: 'session', scopeKey: ASSISTANT_SESSION_ID } as const;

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
