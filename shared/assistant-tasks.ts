export type AssistantTaskStatus = 'idle' | 'starting' | 'running' | 'paused' | 'stopped' | 'failed' | 'interrupted' | 'finished' | 'unanswered';
export type AssistantTaskAction = 'pause' | 'resume' | 'stop' | 'retry' | 'reassign' | 'supplement';

export interface AssistantTask {
  id: string;
  parentId: string;
  title: string;
  agentId: string;
  agentName: string;
  status: AssistantTaskStatus;
  activity?: 'thinking' | 'writing' | 'tool' | 'idle';
  waiting?: 'approval' | 'question';
  waitingId?: string;
  elapsedMs?: number;
  prompt?: string;
  requestedAt?: string;
  requestId?: string;
  resultId?: string;
  resultAt?: string;
  tokens?: number;
  version: string;
}

export interface AssistantTaskSnapshot {
  tasks: AssistantTask[];
  agents: { id: string; name: string }[];
  personalCount?: number;
  communications?: import('./agent-messages').CommunicationEvent[];
}

export function retryableTask(task: AssistantTask) {
  return !!task.prompt && ['failed', 'interrupted', 'stopped', 'unanswered'].includes(task.status);
}
