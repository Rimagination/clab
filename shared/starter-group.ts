import { ASSISTANT_SESSION_ID } from './assistant-session.js';
import { AI_CROSS_SESSION_ID } from './ai-cross.js';

export const DISCUSSION_SESSION_ID = 'clab-discussion';
export const DISCUSSION_SESSION_TITLE = '一起讨论';
export const systemSessionIds: ReadonlySet<string> = new Set([
  ASSISTANT_SESSION_ID, AI_CROSS_SESSION_ID, DISCUSSION_SESSION_ID,
]);

// The starter group defaults to read-only, so its initial members must support it.
export function discussionCandidate(agent: {
  status: { availability: string };
  capabilities: readonly string[];
  permissionSupport?: { enforced: readonly string[] };
}) {
  return agent.status.availability === 'ready' && agent.capabilities.includes('chat')
    && agent.permissionSupport?.enforced.includes('plan') === true;
}

