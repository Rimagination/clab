import { systemSessionIds } from '../shared/starter-group';
import { agentEntryAction, agentStatusViewOf, contactName, type RegisteredAgent, type Session } from './types';
import { t } from './i18n';

export type FirstTaskAction = { label: string; run: () => void };

// The pre-created assistant and discussion group are present even on a clean install.
// Count real messages too, as the sidebar count can lag a streamed reply.
export function isFirstTask(sessions: Session[]) {
  return sessions.length > 0 && sessions.every(s => !s.messages.length &&
    (s.isLocal || (systemSessionIds.has(s.id) && s.messageCount === 0)));
}

export function readyForFirstTask(agent: RegisteredAgent) {
  return agent.capabilities.includes('chat') && (agent.status.onDemand || agentStatusViewOf(agent).key === 'ready');
}

export function firstTaskSetup(agent: RegisteredAgent) {
  const section = agentEntryAction(agent);
  if (section !== 'install' && section !== 'login' && section !== 'key') return;
  const name = contactName(agent);
  return { section, label: t(`chat.first.${section}`, { name }) } as const;
}

export function firstTaskAgent(agents: RegisteredAgent[]) {
  // Only suggest an existing installation for setup. A missing runtime or a
  // timed-out probe is not proof that the user wants that particular agent.
  return agents.find(readyForFirstTask) ?? agents.find(agent =>
    agent.kind !== 'http' && agent.capabilities.includes('chat') && agent.status.installed &&
    ['login', 'key'].includes(agentEntryAction(agent)));
}
