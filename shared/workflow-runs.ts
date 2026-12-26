export interface WorkflowRecovery {
  runId: string;
  attempt: number;
  confirmRetry: boolean;
}

export interface WorkflowRunSummary {
  id: string;
  sessionId: string;
  attempt: number;
  state: 'running' | 'complete' | 'failed' | 'interrupted';
  startedAt: number;
  updatedAt: number;
  error?: string;
  completed: number;
  pending: number;
}

export interface WorkflowRunDetail extends WorkflowRunSummary {
  source: string;
  steps: Array<{
    sequence: number;
    member: string;
    phase: string;
    preview: string;
    state: 'started' | 'complete' | 'failed';
    error?: string;
  }>;
}
