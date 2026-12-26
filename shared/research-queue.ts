import type { ResearchRole, ResearchTeamProfile } from './research-team.js';
import type { Blueprint } from './team-lab.js';
import type { ResearchAssignmentProposal } from './research-assignment-proposal.js';
import type { ResearchExperiment, ResearchExperimentCheckpoint, ResearchExperimentMode } from './research-experiment.js';

export { isStandaloneGreeting as isResearchGreeting } from './greeting.js';

export type ResearchFollowUpMode = 'queue' | 'steer';

export interface ResearchSource {
  url: string;
  title: string;
  excerpt: string;
  finding: string;
  locator: string;
}

export interface ResearchSourceRevision {
  sourceId: string;
  records: ResearchSource[];
}

export interface ResearchClaimBinding {
  start: number;
  end: number;
  versions: Record<string, string>;
}

export interface ResearchEvidence {
  sources: ResearchSource[];
  gaps: string;
}

export interface ResearchAssignment {
  agentId: string;
  subtask: string;
  acceptance?: string;
}

export interface ResearchLane {
  agentId: string;
  scope: string;
  evidence: ResearchEvidence;
  failed: boolean;
  followUp: boolean;
}

export interface ResearchReview {
  assessment: string;
  followUp: string;
  reason: string;
  through: number;
}

export interface ResearchDecision {
  id: string;
  question: string;
  reason: string;
  options: string[];
  through: number;
  requestedAt: string;
  answer?: { text: string; at: string };
}

export interface ResearchAttentionItem {
  sessionId: string;
  sessionTitle: string;
  taskId: string;
  chapterId?: string;
  source?: 'assistant';
  messageId?: string;
  decision: ResearchDecision;
}

export interface ResearchReportDraft {
  body: string;
  through: number;
  accepted?: boolean;
  issue?: string;
  claims?: ResearchClaimBinding[];
  candidate?: { body: string; blocks: { id: number; text: string }[] };
}

export interface ResearchProgress {
  teamProfile?: ResearchTeamProfile | null;
  assignments?: Partial<Record<ResearchRole, string>>;
  /** The version selected when this task began. Never resolve a different template on resume. */
  blueprint?: {
    id: string;
    version: number;
    spec: Omit<Blueprint, 'notes' | 'tools'>;
    stages: ResearchRole[];
    conflicts?: ResearchRole[];
    workers?: string[];
    reviewers?: string[];
  };
  controllerAgentId?: string;
  plan: ResearchAssignment[];
  lanes: ResearchLane[];
  review?: ResearchReview;
  decisions?: ResearchDecision[];
  reportDraft?: ResearchReportDraft;
  reportMessageId?: string;
  sourceRevisions?: ResearchSourceRevision[];
  evidenceRefresh?: { sourceId: string; url: string };
  experiment?: ResearchExperiment;
  experimentRequest?: { cwd: string; mode: ResearchExperimentMode; checkpoint?: ResearchExperimentCheckpoint; reviewing?: boolean };
  experimentReportPending?: boolean;
  experimentIssue?: string;
}

export type ResearchTaskStatus = 'running' | 'interrupted' | 'partial' | 'complete';

export interface ResearchTask extends Omit<ResearchProgress, 'blueprint' | 'decisions' | 'reportDraft' | 'sourceRevisions' | 'evidenceRefresh' | 'experiment' | 'experimentRequest' | 'experimentReportPending'> {
  id: string;
  goal: string;
  status: ResearchTaskStatus;
  decision?: ResearchDecision;
  reportIssue?: string;
  canRefreshEvidence?: boolean;
  canRunExperiment?: boolean;
  experimentPending?: { reviewing: boolean; total: number; saved: number; currentStep?: string };
  experiment?: Omit<ResearchExperiment, 'steps'> & {
    steps: (Omit<ResearchExperiment['steps'][number], 'outputs'> & {
      outputs: Omit<ResearchExperiment['steps'][number]['outputs'][number], 'excerpt'>[];
    })[];
  };
  sources?: { id: string; title: string; url: string; locator: string; version: string }[];
}

export interface ResearchQueueState {
  proposal?: ResearchAssignmentProposal | null;
  delegated?: boolean;
  active: boolean;
  steering: boolean;
  paused: boolean;
  revision: string | null;
  task: ResearchTask | null;
  items: { id: string; text: string; mode: ResearchFollowUpMode; status: 'pending' | 'running' | 'interrupted' }[];
}

export function pendingResearchDecision(progress: ResearchProgress | undefined) {
  return progress?.decisions?.find(decision => !decision.answer);
}
