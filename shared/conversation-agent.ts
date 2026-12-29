export const UNASSIGNED_CONVERSATION_PROJECT = '@unassigned';

export const CONVERSATION_AGENT_ALIASES: Readonly<Record<string, string>> = {
  'claude-code': 'claude',
  'zcode-claude': 'claude',
  'zcode-codex': 'codex',
};

export function conversationAgent(agent?: string | null, source?: string | null): string {
  const key = (agent || source || '').trim().toLowerCase();
  if (!key || key === 'chatmem' || key === 'own' || key === 'app') return 'unknown';
  return Object.hasOwn(CONVERSATION_AGENT_ALIASES, key) ? CONVERSATION_AGENT_ALIASES[key]! : key;
}

const AGENT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', qoder: 'Qoder', 'qoder-cn': 'Qoder CN',
  workbuddy: 'WorkBuddy', pi: 'Pi', opencode: 'OpenCode', zcode: 'ZCode', cursor: 'Cursor', antigravity: 'Antigravity', 'deepseek-harness': 'DeepSeek Harness',
};

export function conversationAgentLabel(agent: string): string {
  return agent === 'unknown' ? '未识别 Agent' : Object.hasOwn(AGENT_LABELS, agent) ? AGENT_LABELS[agent]! : agent;
}

export function conversationProjectKey(project?: string | null): string {
  const key = (project ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^(?:[a-z]:|\/\/)/i.test(key) ? key.toLowerCase() : key;
}

export function matchesConversationProject(project: string, cwd?: string | null): boolean {
  if (project === UNASSIGNED_CONVERSATION_PROJECT) return !conversationProjectKey(cwd);
  return !project || conversationProjectKey(project) === conversationProjectKey(cwd);
}
