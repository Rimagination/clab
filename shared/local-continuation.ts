import type { NativeActivity } from './native-activity.js';

export interface LocalContinuation {
  key: string;
  draftId: string;
  revision: string;
  sessionId?: string;
  agentId: string;
  cwd: string;
  missingCwd: boolean;
  native: boolean;
  active?: NativeActivity;
  nativePermission?: string;
  antigravityDesktop?: boolean;
}

export function usesOriginalThread(plan: LocalContinuation, agentId: string, cwd: string, permission: string) {
  return plan.native && agentId === plan.agentId && cwd === plan.cwd &&
    (!plan.nativePermission || permission === plan.nativePermission);
}
