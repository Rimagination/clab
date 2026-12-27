import type { PermissionMode } from './types.js';

export const permissionLevels: PermissionMode[] = ['plan', 'default', 'acceptEdits', 'bypassPermissions'];
export function assistantPermission(mode: unknown): PermissionMode {
  return permissionLevels.includes(mode as PermissionMode) ? mode as PermissionMode : 'plan';
}

export interface AssistantPolicy {
  auto: boolean;
  agents: string[];
  delegate: boolean;
  allowApi: boolean;
  allowUnknown: boolean;
  reserve: number;
  daily: number;
  limits: Record<string, number>;
  reviewAgent: string;
}
export interface AssistantRouteMember {
  id: string;
  name: string;
  ready: boolean;
  api: boolean;
  capabilities: string[];
  modes: PermissionMode[];
  control: boolean;
  isolated: boolean;
  remaining: number | null;
  used: number;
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
