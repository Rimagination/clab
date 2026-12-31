export const RESEARCH_EXPERIMENT_MANIFEST = 'research-experiment.json';
export const RESEARCH_CITATION_ID = String.raw`(?:S\d+(?:\.\d+)?|A-[a-z][a-z0-9_-]{0,39})`;

export type ResearchExperimentMode = 'dependency' | 'full';

export interface ResearchArtifact {
  id: string;
  path: string;
  kind: 'table' | 'figure';
  version: string;
  excerpt?: string;
}

export interface ResearchExperimentStep {
  id: string;
  script: string;
  scriptVersion: string;
  runtime?: { name: 'Rscript' | 'Python'; flags: string[]; binaryVersion: string };
  signature: string;
  inputs: Record<string, string>;
  outputs: ResearchArtifact[];
  ran: boolean;
  ms: number;
}

export interface ResearchExperimentCheckpoint {
  total: number;
  steps: ResearchExperimentStep[];
  currentStep?: string;
}

export interface ResearchExperiment {
  mode: ResearchExperimentMode;
  manifestVersion: string;
  data: { id: string; path: string; version: string }[];
  steps: ResearchExperimentStep[];
  ms: number;
}

export function artifactCitation(id: string): string {
  return `A-${id.toUpperCase()}`;
}
