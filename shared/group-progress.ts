export interface GroupProgressStep {
  taskId: string;
  agentId: string;
  task: string;
  status: 'waiting' | 'running' | 'done' | 'failed' | 'stopped' | 'pending';
  detail?: string;
}
export interface GroupProgressEvent extends GroupProgressStep {
  type: 'group_progress';
  roundId: string;
  mode: string;
  name: string;
}
