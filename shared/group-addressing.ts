export interface GroupReplyTarget {
  agentId: string;
  modelId?: string;
  reasoningEffort?: string;
}

/** Multiple addressees are resolved from the text. Only override explicitly selected models. */
export function groupReplyOptions(targets: GroupReplyTarget[] = []) {
  const efforts = targets.filter(target => target.reasoningEffort !== undefined);
  const overrides = targets.length > 1 ? targets.filter(target => target.modelId) : [];
  return {
    replyTarget: targets.length === 1 ? { agentId: targets[0].agentId, modelId: targets[0].modelId } : undefined,
    replyEfforts: efforts.length ? Object.fromEntries(efforts.map(t => [t.agentId, t.reasoningEffort])) : undefined,
    replyModels: overrides.length ? Object.fromEntries(overrides.map(t => [t.agentId, t.modelId])) : undefined,
  };
}

/** 只移除开头真正属于本群的 @ 称呼，支持显示名中的空格。 */
export function stripLeadingGroupMentions(prompt: string, names: string[]): string {
  const text = prompt.trimStart();
  if (!/^[@＠]/u.test(text)) return text;
  const known = [...new Set(names.map(name => name.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!known.length) return text;
  const prefix = new RegExp(`^(?:[@＠]\\s*(?:${known.join('|')})(?![\\w-])[\\s,，:：]*)+`, 'iu');
  return text.replace(prefix, '');
}

type Member = { id: string; name: string };

// 保留原文偏移，取消点名时不改动引用、代码或邮箱。别名重叠时优先完整名称。
function groupMentions(prompt: string, members: readonly Member[]) {
  if (!/[@＠]/.test(prompt) || !members.length) return [];
  const names = new Map<string, string>();
  for (const member of members) {
    if (member.name.trim()) names.set(member.name.trim().toLowerCase(), member.id);
  }
  for (const member of members) names.set(member.id.toLowerCase(), member.id);
  const aliases = [...names.keys()].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\w.+%@/-])[@＠][ \\t]*(${aliases.join('|')})(?![\\w-])`, 'gi');
  const text = prompt.replace(/^```[^\n]*\n[\s\S]*?(?:^```[^\n]*$|(?![\s\S]))|^\s*>[^\n]*|\x60[^\x60\n]+\x60/gm,
    part => '\0'.repeat(part.length));
  return Array.from(text.matchAll(pattern), match => ({
    id: names.get(match[1].toLowerCase())!,
    start: match.index!,
    end: match.index! + match[0].length,
  }));
}

export function groupMentionName(member: Member, members: readonly Member[]) {
  const name = member.name.trim() || member.id;
  return members.some(other => other.id !== member.id &&
    [other.id, other.name].some(value => value.trim().toLowerCase() === name.toLowerCase())) ? member.id : name;
}

/** 菜单勾选与手打 @ 共用草稿。省略成员时恢复群默认。 */
export function toggleGroupMention(prompt: string, members: readonly Member[], member?: Member): string {
  const matches = groupMentions(prompt, members);
  if (member && !matches.some(match => match.id === member.id)) {
    let at = 0;
    for (const match of matches) {
      if (match.start !== at) break;
      at = match.end;
      while (prompt[at] === ' ') at++;
    }
    const before = prompt.slice(0, at);
    const after = prompt.slice(at);
    const gap = at && !before.endsWith(' ') ? ' ' : '';
    const separator = /^(?:```|[ \t]*>)/.test(after) ? '\n' : ' ';
    return `${before}${gap}@${groupMentionName(member, members)}${separator}${after}`;
  }
  let next = prompt;
  for (const { id, start, end } of matches.reverse()) {
    if (member && id !== member.id) continue;
    next = next.slice(0, start) + next.slice(end + (prompt[end] === ' ' ? 1 : 0));
  }
  return next;
}

export function extractMentioned(
  prompt: string,
  members: string[],
  displayName: (id: string) => string,
): string[] {
  const ids = new Set(groupMentions(prompt, members.map(id => ({ id, name: displayName(id) }))).map(m => m.id));
  return members.filter(id => ids.has(id));
}

export function groupReplyTargets<M extends Member>(prompt: string, members: M[]): M[] {
  const byId = new Map(members.map(member => [member.id, member]));
  const ids = new Set(groupMentions(prompt, members).map(m => m.id));
  return [...ids].map(id => byId.get(id)!);
}
