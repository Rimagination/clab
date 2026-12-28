import type { OrchestrationMode } from './orchestration.js';
import type { PermissionMode } from './types.js';
import type { TeamLimitView } from './team-limits.js';

export interface AssistantTeamChoice {
  id: string;
  title: string;
}

export interface AssistantTeamPreview extends AssistantTeamChoice {
  members: { id: string; name: string; warning?: string }[];
  coordinator: string;
  orchestration: OrchestrationMode;
  review: boolean;
  template?: string;
  permission: PermissionMode;
  cwd?: string;
  head?: string;
  tests: number;
  calls: number;
  concurrency: number;
  limits: TeamLimitView['limits'];
  forecast: TeamLimitView['forecast'];
  blocked?: string;
  revision: string;
}

export interface AssistantTeamStart {
  revision: string;
  allowTests: boolean;
}
