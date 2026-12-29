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
  /** Original binding is eligible, but the selected host must confirm it before import. */
  needsCheck?: boolean;
  /** A listing without visible text has no safe summary fallback. */
  nativeOnly?: boolean;
  targeted?: boolean;
  problem?: 'missingThread' | 'account' | 'unsupported' | 'unverified' | 'directory';
  active?: NativeActivity;
  busy?: 'active' | 'recent';
  nativePermission?: 'plan' | 'acceptEdits' | 'bypassPermissions';
  antigravityDesktop?: boolean;
}

export function usesOriginalThread(plan: LocalContinuation, agentId: string, cwd: string, permission: string) {
  return (plan.native || !!plan.needsCheck) && agentId === plan.agentId && cwd === plan.cwd &&
    (!plan.nativePermission || permission === plan.nativePermission);
}
