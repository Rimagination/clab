export interface MessageHit {
  id: string;
  sessionId: string;
  sessionTitle: string;
  role: 'user' | 'assistant';
  author?: string;
  at: string;
  text: string;
  archived: boolean;
}

export interface FileHit {
  name: string;
  path: string;
  abs: string;
  type: 'file';
}

export interface WorkNotice {
  id: string;
  sessionId: string;
  title: string;
  kind: 'question' | 'failed' | 'interrupted' | 'queue';
  detail?: string;
  at?: string;
  resolved?: boolean;
}

/** Inbox-only state. Deleted rows retain only an event key to suppress replays. */
export interface InboxRecord {
  id: string;
  state: 'ignored' | 'handled' | 'deleted';
  title: string | null;
  at: number;
}
