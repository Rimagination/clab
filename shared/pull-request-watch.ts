export type PullRequestChange = 'head' | 'checks' | 'failure' | 'reviews' | 'comments' |
  'conflict' | 'merged' | 'closed' | 'unavailable' | 'moved';

export interface PullRequestWatchItem {
  id: string;
  sessionId: string;
  workspaceId?: string;
  taskId?: string;
  projectId?: string;
  repository: string;
  number: number;
  active: boolean;
  notificationId?: string;
  changes: PullRequestChange[];
}
