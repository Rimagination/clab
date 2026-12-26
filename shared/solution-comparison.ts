export type SolutionStatus = 'preparing' | 'running' | 'ready' | 'failed' | 'interrupted' | 'removed';

export interface SolutionVariant {
  id: string;
  agentId: string;
  sessionId: string | null;
  messageId?: string;
  status: SolutionStatus;
  error?: string;
  answer?: string;
  model?: string;
  durationMs?: number;
  workspaceId?: string;
  branch?: string;
  files: string[];
  checks: Array<{ label: string; status: string; version: string | null }>;
}

export interface SolutionSummary {
  id: string;
  prompt: string;
  createdAt: number;
}

export interface SolutionBatch extends SolutionSummary {
  baseCommit: string | null;
  adoptedId: string | null;
  variants: SolutionVariant[];
}

export interface SolutionCatalog {
  agents: Array<{ id: string; name: string; ready: boolean }>;
  history: SolutionSummary[];
  baseCommit: string | null;
}
