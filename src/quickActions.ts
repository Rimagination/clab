export type QuickAction = 'search' | 'reference' | 'file' | 'workspace' | 'worktree' | 'compare'
  | 'dispatch' | 'transfer' | 'organize' | 'task-board' | 'chat-find' | 'chat-files'
  | 'inbox' | 'new-chat' | 'settings' | 'branch' | 'agent' | 'project' | 'model' | 'tasks';

export interface QuickActionRequest {
  action: QuickAction;
  query?: string;
}

export function runQuickAction(action: QuickAction, query?: string) {
  window.dispatchEvent(new CustomEvent<QuickActionRequest>('clab:quick-action', { detail: { action, query } }));
}
