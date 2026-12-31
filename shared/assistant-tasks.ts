import { isAssistantTopic } from './assistant-session.js';

// The everyday chat has the combined overview. Each topic shows only its own
// delegation subtree, even when a nested worker appears before its parent.
export function assistantTaskGroup<T extends { id:string; parentId:string }>(rows:T[], controller?:string) {
  if (!isAssistantTopic(controller)) return rows;
  const parents = new Map(rows.map(item => [item.id,item.parentId]));
  return rows.filter(item => {
    let id: string | undefined = item.parentId;
    for (let depth=0; id && depth<=parents.size; depth++) {
      if (id === controller) return true;
      id = parents.get(id);
    }
    return false;
  });
}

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
