export interface ReviewWorkspace {
  id: string;
  agentId: string;
  directory: string;
  branch: string;
  sessionId: string | null;
  status: 'running' | 'ready' | 'merged';
}

export interface WorkspaceChanges {
  revision: string;
  patch: string;
  files: string[];
  truncated: boolean;
  canOpenPullRequest: boolean;
  stagedFiles: string[];
  unstagedFiles: string[];
  hasCommits: boolean;
  github?: { repository: string; base: string; url?: string };
}

export interface WorkspaceFileDiff {
  path: string;
  revision: string;
  staged: { patch: string; hunks: WorkspaceFileHunk[] };
  unstaged: { patch: string; hunks: WorkspaceFileHunk[] };
}

export interface WorkspaceFileHunk {
  id: string;
  header: string;
  patch: string;
}

export interface GitWorkspaceOverview {
  inUse?: boolean;
  managed?: boolean;
  branch: string;
  head: string;
  branches: string[];
  stagedFiles: string[];
  unstagedFiles: string[];
  conflicted: boolean;
  revision: string;
  commits: { sha: string; subject: string }[];
  github?: string;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  headRefName: string;
  isDraft: boolean;
}

export interface PullRequestReview extends PullRequestSummary {
  body: string;
  headRefOid: string;
  baseRefName: string;
  state: string;
  reviewDecision: string;
  mergeStateStatus?: string;
  isCrossRepository?: boolean;
  changedFiles: number;
  statusCheckRollup: PullRequestCheck[];
  latestReviews: { author?: { login: string }; state: string; body: string }[];
}

export interface PullRequestCheck {
  name?: string;
  context?: string;
  conclusion?: string;
  state?: string;
  status?: string;
  detailsUrl?: string;
  targetUrl?: string;
}

export interface PullRequestFeedback {
  comments: { author: string; body: string; path?: string; line?: number }[];
  checks: { name: string; outcome: string; details: string; url?: string }[];
  statusCheckRollup: PullRequestCheck[];
}

export type PullRequestMergeMethod = 'merge' | 'squash' | 'rebase';

export function failedPullRequestCheck(check: PullRequestCheck) {
  return ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(check.conclusion || check.state || '');
}

export interface PullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export type PullRequestReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
