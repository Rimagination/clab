import type { AssistantTask } from './assistant-tasks.js';

export type ChildStatus = AssistantTask['status'] | 'pending' | 'stale' | 'waiting';
export interface ChildNode {
  id: string;
  parentId: string;
  sessionId: string;
  kind: 'delegated' | 'group' | 'native';
  title: string;
  agentId: string;
  status: ChildStatus;
  waiting?: AssistantTask['waiting'];
  waitingId?: AssistantTask['waitingId'];
  version: string;
  updated: string;
  count: number;
  pinned?: boolean;
  adopted?: number;
  readonly?: boolean;
  blocked?: string;
  memberName?: string;
  changed?: boolean;
  busy?: boolean;
}
export interface ChildStep { name: string; status: string; input?: string; output?: string; truncated?: boolean }
export interface ChildEntry {
  id: string;
  text: string;
  role: 'user' | 'assistant';
  time: string;
  agent?: string;
  steps?: ChildStep[];
  files?: string[];
  revision?: number;
}
export interface ChildDetail {
  node: ChildNode;
  parentTitle: string;
  entries: ChildEntry[];
  acceptance?: string;
  dependencies: {id:string;title:string}[];
  affected: {id:string;title:string}[];
  canAdopt: boolean;
  canCorrect: boolean;
  notice?: string;
  task?: AssistantTask;
  agents?: {id: string; name: string}[];
}
export const childAttention = (node: ChildNode) =>
  !!node.waiting || !!node.changed || ['failed','unanswered','interrupted','pending','stale'].includes(node.status);

