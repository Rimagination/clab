import type { PermissionOption } from './permissions.js';
import type { WorkNotice } from './workbench.js';

export interface FleetHost { id: string; name: string; url: string }
export interface FleetTargets {
  dispatchPeer?: string;
  agents: Array<{ id: string; name: string }>;
  directories: string[];
}
export interface FleetSession {
  id: string;
  title: string;
  agents: string[];
  cwd: string | null;
  updated: string;
  running: boolean;
  archived: boolean;
}
export interface FleetApproval {
  requestId: string;
  sessionId: string;
  timestamp: number;
  toolName: string;
  toolUseId: string;
  input: Record<string, unknown>;
  risk?: 'safe' | 'risky' | 'dangerous';
  rule?: string;
  expiresAt?: number;
  options: PermissionOption[];
}
export type FleetNotice = WorkNotice | (Omit<WorkNotice, 'kind'> & { kind: 'decision'; options: string[] });
export interface FleetSnapshot extends FleetTargets {
  sessions: FleetSession[];
  approvals: FleetApproval[];
  notices: FleetNotice[];
}
export interface DispatchTask {
  id: string;
  agentId: string;
  cwd: string;
  message: string;
}
export interface DispatchReceipt {
  sessionId: string;
  started: boolean;
  error?: string;
}

export type FleetJobState = 'queued' | 'blocked' | 'checking' | 'missing' | 'running' | 'paused' |
  'finished' | 'failed' | 'stopped' | 'interrupted' | 'deleted' | 'cancelled';
export interface FleetJob {
  id: string;
  hostId: string;
  hostName: string;
  agentId: string;
  cwd: string;
  title: string;
  created: number;
  state: FleetJobState;
  sessionId?: string;
  runId?: string;
  offline: boolean;
  reason?: 'identity' | 'offline' | 'busy' | 'rejected';
}

