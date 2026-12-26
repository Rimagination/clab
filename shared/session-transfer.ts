export interface TransferSelection {
  sourceHostId: string;
  targetHostId: string;
  sessionId: string;
  withWorkspace: boolean;
  targetDirectory?: string;
}

export interface TransferPreview {
  token: string;
  title: string;
  agents: string[];
  messageCount: number;
  redactions: number;
  bytes: number;
  workspace: null | {
    directory: string;
    head: string;
    omitted: number;
    skipped: string[];
    files: Array<{ path: string; index: string; working: string }>;
  };
}

export interface TransferResult {
  hostId: string;
  sessionId: string;
  cwd: string | null;
  branch: string | null;
}
