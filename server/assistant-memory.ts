import { ASSISTANT_MEMORY_LIMIT, ASSISTANT_MEMORY_SOURCE, ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import { preferencesIn, skipLearningText, temporaryInstruction } from './assistant/observations.js';
import { redactForStorage } from './kb/redact.js';
import { createMemory, getMemory, listMemories, memDb, normalizeClaim, invalidateMemory, supersedeMemory, type MemoryInput } from './memstore/store.js';

export const assistantMemoryScope = { scope: 'session', scopeKey: ASSISTANT_SESSION_ID } as const;

const preferences = () => listMemories({ ...assistantMemoryScope, status: 'active', type: 'preference', limit: 500 })
  .filter(row => row.scope_key === ASSISTANT_SESSION_ID && row.author === 'user');

export function confirmedPreferences() {
  return preferences().map(row => row.claim);
}

/** Remove only the selected private preference and its own revision chain. Chat stays intact. */
export function deleteAssistantPreference(id: string) {
  const db = memDb();
  db.exec('SAVEPOINT delete_preference');
  try {
    let row = getMemory(id);
    let child: string | undefined;
    while (row && row.scope === assistantMemoryScope.scope && row.scope_key === assistantMemoryScope.scopeKey &&
        row.type === 'preference' && row.author === 'user' &&
        (child ? row.status === 'superseded' && row.superseded_by === child : row.status === 'active')) {
      db.prepare('DELETE FROM evidence_link WHERE memory_id = ?').run(row.id);
      db.prepare('DELETE FROM memory_version WHERE memory_id = ?').run(row.id);
      db.prepare('DELETE FROM conflict WHERE memory_id_a = ? OR memory_id_b = ?').run(row.id, row.id);
      db.prepare('DELETE FROM memory WHERE id = ?').run(row.id);
      child = row.id;
      row = row.supersedes ? getMemory(row.supersedes) : null;
    }
    db.exec('RELEASE delete_preference');
    return Boolean(child);
  } catch (error) {
    db.exec('ROLLBACK TO delete_preference; RELEASE delete_preference');
    throw error;
  }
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

const scopedHabit = /^(?:(?:以后|今后|从现在起)([^。！？?!；;]{1,35}?)都|每次([^。！？?!；;]{1,35}?)时[，,]?(?:都)?)((?:先|要|用|按|附|带|别|不要|尽量|保留|采用|遵循|标明|注明|请)[^。！？?!；;]{1,55})[。！!]?$/u;
const nicknameChoice = /^(?:以后|今后|从现在起)(?:请)?叫我([^，,。！？?!]{1,24})$/;
const styleChoice = /^(?:(?:以后|今后|从现在起)(?:请)?(?:(?:回答|回复|说话|跟我说话|和我说话|称呼我)[^。！？?!；;]{1,95}|用.{1,20}(?:回答|回复|跟我说话)[^。！？?!；;]{0,95})|Remember that I prefer .{1,150})$/i;

export function preferenceSubject(claim: string, fallback?: string | null) {
  const text = claim.replace(/[。！!]$/, '').trim();
  if (nicknameChoice.test(text)) return 'personal:name';
  if (styleChoice.test(text)) return 'personal:style';
  if (scopedHabit.test(text)) return 'personal:habit';
  if (/^(?:以后|今后|从现在起|我更?偏好|我更?喜欢)/u.test(text) &&
      preferencesIn(text).some(field => !field.key.startsWith('local:'))) return 'personal:style';
  return fallback;
}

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
  if (request == null) return preferences().filter(row =>
    (row.subject ?? preferenceSubject(row.claim))?.startsWith('personal:')).slice(0, 6).map(row => row.claim);
  return assistantPreferencePlan(request).style;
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
  if (replace && temporaryInstruction(replace[2])) return '原偏好已保留。临时要求直接写在本次提问中即可。';
  const nickname = text.match(nicknameChoice);
  const subject = preferenceSubject(text);
  if (!forget && !replace && (!subject || (!nickname && skipLearningText(text)))) return;
  if (replay) return '重新生成不会修改已保存的偏好。';
  if (redactForStorage(text).redactedCount) return '请去掉凭据信息再保存。';
  const oldText = forget?.[1] ?? replace?.[1];
  const rows = preferences();
  const old = rows.find(row => oldText ? row.normalized_claim === normalizeClaim(oldText) :
    nickname && row.subject === subject) ?? (!oldText && subject === 'personal:style' ? previousChoice(text, rows) : undefined);
  if (oldText && !old) return '没有找到完全匹配的私有记忆。可以先说「我的偏好」查看原文。';
  if (forget && old) {
    invalidateMemory(old.id, 'user');
    return '已停用这条私有记忆，今后不再使用。原聊天记录仍保留。';
  }
  const claim = replace?.[2] || text;
  if (claim.length > ASSISTANT_MEMORY_LIMIT) return '这条偏好太长了，请写短一些。';
  const input: MemoryInput = {
    ...assistantMemoryScope, type: 'preference', subject: oldText ? preferenceSubject(claim, old?.subject) : subject,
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
  const claim = text.match(/^(?:(?:请(?:你)?|帮我|替我|麻烦你)\s*)*(?:记住|记下|记一下)[\s：:，,]*(.*)$/su)?.[1]?.trim();
  // A one-off request still needs an answer. Let it follow the normal chat path.
  if (claim && temporaryInstruction(claim)) return;
  return claim;
}

export function rememberAssistantMemory(claim: string, source: string, save = true): string {
  if (!normalizeClaim(claim)) return '请告诉我要记住的具体内容。';
  if (temporaryInstruction(claim)) return '这条要求只限本轮，未保存为长期偏好。';
  if (claim.length > ASSISTANT_MEMORY_LIMIT) return `一条记忆最多 ${ASSISTANT_MEMORY_LIMIT} 个字，请把要点写短一些。`;
  try {
    const evidence = redactForStorage(source);
    if (evidence.redactedCount) return '这段话含有凭据信息。请去掉凭据，再告诉我想记住的内容。';
    // “记住，以后回答…” and “以后回答…” are the same confirmed choice.
    const choice = claim.replace(/[。！!]$/, '').trim();
    if (preferenceSubject(choice)) {
      const saved = profileCommand(choice, !save);
      if (saved) return saved;
    }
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
  // “还记得刚才的编号吗” refers to the transcript, even with no saved preferences.
  return /让你记(?:住|下)|记过|记住的|记下的|记住了什么|记下了什么|有哪些.{0,6}记忆|已保存.*记忆|私有记忆|我的.{0,12}偏好|(?:记得|回忆一下).{0,16}(?:偏好|习惯|称呼|叫我|我的名字)/u.test(text);
}

// Older versions answered these ambiguous questions from private memory alone.
// An old reply may quote a since-deleted value even when the prompt did not.
const possiblePreferenceRecall = /还记得|记得我|让你记|回忆一下/u;

/** Local preference exchanges are visible in chat, but only current records belong in model context. */
export function assistantModelRows<T extends { role: string; content: string | null; steered_run_id?: string | null }>(rows: T[], name: string): T[] {
  let skipReply = false;
  return rows.filter((row, index) => {
    if (row.role === 'user') {
      const text = row.content?.trim() ?? '';
      const reply = rows[index + 1];
      skipReply = assistantMemoryCommand(text, name) !== undefined || asksForAssistantMemory(text) || possiblePreferenceRecall.test(text) ||
        (reply?.role === 'assistant' && /(?:已更新助理私有记忆。|已保存到助理私有记忆。|这条偏好已在使用。|重新生成不会修改已保存的偏好。)$/u.test(reply.content?.trim() ?? '')) ||
        /^(?:[^\n，,:：]{1,40}[，,:：\s]+)?(?:(?:请你?|麻烦你?|帮我|替我)\s*)*(?:忘掉|忘记|不再使用|把)(?:这条)?(?:偏好|记忆)/u.test(text);
      return !skipReply;
    }
    if (row.role !== 'assistant') return true;
    // Standalone reminders and inbox notices are not replies to the preceding
    // user prompt. Pairing backwards would otherwise replace the real answer.
    return !skipReply && rows[index - 1]?.role === 'user' && !rows[index - 1].steered_run_id;
  });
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

/** Resolve confirmed preferences once for a direct assistant turn. Both model
 * inputs and the local preview must see the same subset of each record. */
export function assistantPreferencePlan(query: string) {
  const asking = asksForAssistantMemory(query) || possiblePreferenceRecall.test(query);
  const text = query.slice(0, 1200);
  const hints = keywords(text);
  const topics = new Set(topicWords(text));
  const listRequest = asking && /记住了什么|记下了什么|有哪些.{0,6}记忆|已保存的.{0,6}记忆/u.test(query);
  const threshold = asking || /用什么|怎么写|什么格式|哪种/u.test(query) ? 1 : 2;
  const requested = new Set(preferencesIn(query.slice(0, 1500), true).map(p => p.key));
  if (/(?:这次|本轮|今天|暂时|请|别再?|不要再?)(?:请)?叫我/u.test(text)) requested.add('name');
  const newer = new Set<string>();
  const decisions = preferences().map(row => {
    if (temporaryInstruction(row.claim) && preferencesIn(row.claim, true).some(field => !field.key.startsWith('local:'))) {
      return { row, value: '', general: false, reason: '仅当时有效', rank: 0 };
    }
    const subject = row.subject ?? preferenceSubject(row.claim);
    const general = subject === 'personal:style' || subject === 'personal:name';
    const habit = subject === 'personal:habit' ? scopedHabit.exec(row.claim) : null;
    const task = habit?.[1] ?? habit?.[2];
    // Project only the unaffected clauses of a compound preference. Do not
    // rewrite the original evidence or promote a scoped habit to global style.
    const parts = general ? row.claim.split(/(?:[，,；;。\n]|并且|同时|另外|而且|以及|[并、](?=先|用|分点|简洁|详细))+/)
      .map(s => s.trim()).filter(Boolean) : [row.claim];
    const keys = new Set<string>();
    let reason = '';
    const kept = parts.filter(part => {
      const fields = subject === 'personal:name' ? ['name']
        : preferencesIn(habit?.[3] ?? part).map(p => p.key).filter(key => !key.startsWith('local:'));
      const slots = task ? fields.map(field => task + ':' + field) : fields;
      if (general || task) for (const key of slots) keys.add(key);
      if (fields.some(key => requested.has(key))) reason = '本次要求优先';
      else if ((general || task) && slots.some(key => newer.has(key))) reason ||= '较新的偏好优先';
      else return true;
      return false;
    });
    for (const key of keys) newer.add(key);
    const value = kept.length === parts.length ? row.claim : kept.join('，');
    // For “写报告都用表格”, match 写报告, not every request that mentions 表格.
    const topic = task && !asking ? task : value;
    const overlap = [...keywords(topic)].filter(term => hints.has(term) && !genericWords.has(term)).length;
    const topicMatch = topics.size > 0 && topicWords(topic).some(word => topics.has(word));
    return { row, value, general, reason, rank: overlap + Number(topicMatch) };
  });
  const styles = decisions.filter(item => item.general && item.value).slice(0, 6);
  const recalls = decisions.filter(item => item.value && (listRequest || item.rank >= threshold) &&
    (asking || !styles.includes(item))).sort((a, b) => b.rank - a.rank).slice(0, 4);
  return {
    style: styles.map(item => item.value),
    memories: recalls.map(item => item.value.slice(0, 300)),
    preview: () => decisions.map(item => {
      const style = styles.includes(item);
      const effective = style ? item.value : recalls.includes(item) ? item.value.slice(0, 300) : '';
      const reason = item.reason || (style ? '日常偏好' : effective ? '与提问相关'
        : item.general || item.rank >= threshold ? '本轮偏好数量已满' : '与提问无关');
      return { ...item.row, preview: { effective, reason } };
    }).sort((a, b) => Number(!!b.preview.effective) - Number(!!a.preview.effective)),
  };
}

export function assistantReplyPreferences(query: string) {
  try {
    const { style, memories } = assistantPreferencePlan(query);
    return { style, memories };
  } catch (error) {
    console.warn('[Assistant] 读取私有记忆失败:', error instanceof Error ? error.name : 'Error');
    return { style: [], memories: [] };
  }
}

export function recallAssistantMemory(query: string): string[] {
  return assistantReplyPreferences(query).memories;
}
