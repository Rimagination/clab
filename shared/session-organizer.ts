export type OrganizerRules = {
  idleDays: number;
  pr: 'off' | 'merged' | 'closed';
  keepPr: boolean;
  archiveDays: number;
  cleanupDays: number;
};
export const defaultRules: OrganizerRules = { idleDays: 0, pr: 'off', keepPr: true, archiveDays: 0, cleanupDays: 0 };
export const dayOptions = [0, 1, 3, 7, 14, 30, 60, 90] as const;
export type OrganizerStage = 'later' | 'done';
export type SessionRef = { host: string; id: string };
export const refKey = ({ host, id }: SessionRef) => JSON.stringify([host, id]);
export type OrganizerItem = {
  id: string; stage: OrganizerStage | null; due: number | null; exempt: boolean; reason: 'manual' | 'idle' | 'merged' | 'closed' | null;
};
export type LocalChange = { id: string; sidebarSection: string | null; archivedAt: string | null; cwd: string | null; projectId: string | null };
export type OrganizerStatus = {
  items: OrganizerItem[]; remote: (SessionRef & { section: string })[]; rules: OrganizerRules;
  changes: LocalChange[]; revision: string;
};
export type OrganizerReport = {
  idle: number; pr: number; archive: number; protected: number;
  worktrees: { eligible: number; cleaned: number; kept: number };
};
export type OrganizerAction = 'move' | 'rename' | 'dissolve' | 'later' | 'done' | 'wake' | 'archive' | 'restore' | 'exempt' | 'include';
export type OrganizerRequest = {
  action: OrganizerAction; refs?: SessionRef[]; section?: string; from?: string; due?: number;
};

