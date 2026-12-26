export type OperationKind = 'dispatch' | 'transfer';

export type PendingOperation = {
  id: string;
  hostId: string;
  created: number;
};

export type OperationStatus = {
  state: 'missing' | 'pending' | 'complete' | 'paused' | 'interrupted' | 'deleted';
  sessionId?: string;
  cwd?: string | null;
  branch?: string | null;
};
