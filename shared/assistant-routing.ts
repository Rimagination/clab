import type { PermissionMode } from './types.js';

export const permissionLevels: PermissionMode[] = ['plan', 'default', 'acceptEdits', 'bypassPermissions'];
export function assistantPermission(mode: unknown): PermissionMode {
  return permissionLevels.includes(mode as PermissionMode) ? mode as PermissionMode : 'plan';
}

export interface AssistantPolicy {
  auto: boolean;
  agents: string[];
  delegate: boolean;
  /** Receives independent tasks first. Falls back to ranking when it cannot take one. */
  preferred?: string;
  /** Wake the controller to check finished assignments. Requires explicit opt-in. */
  autoReview?: boolean;
  allowApi: boolean;
  /** Explicit member grants, scoped to the connection in use when selected. */
  apiGrants?: Record<string, string>;
  allowUnknown: boolean;
  reserve: number;
  reviewAgent: string;
}
export interface AssistantRouteMember {
  id: string;
  name: string;
  ready: boolean;
  api: boolean;
  apiRoute?: string;
  providerName?: string;
  capabilities: string[];
  modes: PermissionMode[];
  control: boolean;
  isolated: boolean;
  remaining: number | null;
  used: number;
}

export function memberApiAllowed(policy: AssistantPolicy, row: AssistantRouteMember) {
  return !row.api || policy.allowApi ||
    (!!row.apiRoute && policy.agents.includes(row.id) && policy.apiGrants?.[row.id] === row.apiRoute);
}

/** A manually selected controller does not need to participate in automatic dispatch. */
export function memberBlock(policy: AssistantPolicy, row: AssistantRouteMember, mode: PermissionMode, requireSelection = true) {
  if (!memberApiAllowed(policy, row)) return 'api';
  if (requireSelection && !policy.agents.includes(row.id)) return 'member';
  if (!row.ready) return 'ready';
  if (!row.modes.includes(mode)) return 'mode';
  if (row.remaining === null) return policy.allowUnknown ? undefined : 'unknown';
  if (row.remaining <= policy.reserve) return 'reserve';
}

export function memberBlockReason(block: ReturnType<typeof memberBlock>, row: AssistantRouteMember,
  policy: AssistantPolicy, en = false) {
  switch (block) {
    case 'api': return row.apiRoute?.startsWith('shared:')
      ? (en ? 'Shared API access is off. Select this agent to grant access.' : '尚未获准使用共享 API，请勾选该成员并保存')
      : (en ? 'Direct API access is off. Select this agent to grant access.' : '尚未获准使用直连 API，请勾选该成员并保存');
    case 'member': return en ? 'Not authorized. Select this agent and save.' : '未授权，请勾选该成员并保存';
    case 'ready': return en ? 'Not ready. Check the connection.' : '尚未就绪，请检查连接';
    case 'mode': return en ? 'Unsupported mode. Change it in the composer.' : '不支持当前权限，请在输入框切换权限模式';
    case 'unknown': return en ? 'Quota unknown. Allow unknown quota to continue.' : '额度未知，请开启「允许未知额度」或更换成员';
    case 'reserve': return en ? `${row.remaining}% left, at or below the ${policy.reserve}% reserve`
      : `剩余额度 ${row.remaining}%，已达 ${policy.reserve}% 保留线`;
  }
}

export interface AssistantRoutingView {
  policy: AssistantPolicy;
  configured: boolean;
  fixed: string;
  mode: PermissionMode;
  used: number;
  agents: AssistantRouteMember[];
  recent: { agent: string; at: number; reason: string; tokens?: number; task: string; calls: number }[];
}
