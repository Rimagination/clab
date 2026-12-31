import type { ResearchExperiment } from './research-experiment.js';
import type { ResearchProgress, ResearchSource, ResearchTask, ResearchTaskStatus } from './research-queue.js';

export interface ClaimReview {
  verdict: 'confirmed' | 'disputed';
  note: string;
  reviewedAt: string;
}

export interface ResearchClaim {
  key: string;
  start: number;
  end: number;
  text: string;
  state: 'linked' | 'uncited' | 'missing' | 'stale' | 'unversioned' | 'figureOnly';
  citations: { id: string; inherited?: boolean; bound?: string; current?: string }[];
  steps: string[];
  review?: ClaimReview;
}

export interface ResearchProjectSource {
  id: string;
  version: string;
  records: ResearchSource[];
  previous?: Array<{ version: string; records: ResearchSource[] }>;
}

export interface ResearchProjectSummary {
  id: string;
  goal: string;
  status: ResearchTaskStatus;
  createdAt: string;
}

export interface ResearchProjectTask extends ResearchProjectSummary {
  revision: string;
  current: boolean;
  teamProfile: ResearchProgress['teamProfile'];
  assignments: ResearchProgress['assignments'];
  controllerAgentId?: string;
  plan: ResearchProgress['plan'];
  lanes: { agentId: string; scope: string; failed: boolean; followUp: boolean; gaps: string; sourceIds: string[] }[];
  sources: ResearchProjectSource[];
  assessment: ResearchProgress['review'];
  decisions: ResearchProgress['decisions'];
  changes?: NonNullable<ResearchProgress['reportDraft']>['changes'];
  dependencies?: NonNullable<ResearchProgress['reportDraft']>['dependencies'];
  dispatch?: ResearchProgress['dispatch'];
  report?: { direct?: boolean; body: string; accepted: boolean; issue?: string; messageId?: string };
  claims: ResearchClaim[];
  experiment?: ResearchExperiment;
  experimentIssue?: string;
  experimentPending?: ResearchTask['experimentPending'];
  canRunExperiment: boolean;
  canRefreshEvidence: boolean;
  canContinue: boolean;
}

export interface ResearchProjectView {
  sessionId: string;
  active: boolean;
  queueLength: number;
  paused: boolean;
  tasks: ResearchProjectSummary[];
  task?: ResearchProjectTask;
}

export interface ResearchFileCheck {
  path: string;
  kind: 'input' | 'script' | 'manifest' | 'artifact';
  workspace?: 'same' | 'changed' | 'unavailable';
  archived?: 'same' | 'changed' | 'unavailable';
}
