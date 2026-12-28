import type { GroupReplyTarget } from './group-addressing.js';

export interface QueuedGroupOptions {
  targets?: GroupReplyTarget[];
  worktree?: boolean;
}

export interface ChatFollowup {
  id: string;
  message: string;
  version: number;
  directed?: boolean;
}

export type FollowupPause = 'stopped' | 'failed' | 'restart' | 'changed' | 'manual';

export interface FollowupSnapshot {
  steerRunId?: string;
  items: ChatFollowup[];
  paused?: FollowupPause;
  dispatching?: string;
  lastSent?: string;
  active?: { runId: string; userId: string; message: string; startedAt?: number; messageId?: string };
}
