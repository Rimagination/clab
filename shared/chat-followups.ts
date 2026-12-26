export interface ChatFollowup {
  id: string;
  message: string;
  version: number;
}

export type FollowupPause = 'stopped' | 'failed' | 'restart' | 'changed' | 'manual';

export interface FollowupSnapshot {
  items: ChatFollowup[];
  paused?: FollowupPause;
  dispatching?: string;
  lastSent?: string;
  active?: { runId: string; userId: string; message: string };
}
