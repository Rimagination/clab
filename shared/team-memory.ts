export const TEAM_MEMORY_LIMIT = 280;
export const TEAM_MEMORY_CAPACITY = 100;
export interface TeamMemoryItem {
  id: string;
  kind: 'note' | 'success' | 'lesson';
  approved: boolean;
  text: string;
  createdAt: number;
  revision: string;
  source: null | {
    messageId: string;
    task: string;
    subtask: string;
    reviewer: string;
    member: string;
    score: number;
    evidence: string;
    completed: boolean;
  };
}
