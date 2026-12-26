export type ScheduleTiming =
  | { kind: 'cron'; cron: string; timeZone?: string }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'once'; runAt: number; timeZone?: string };

export const MAX_SCHEDULE_STEPS = 10;

export type ScheduleMode = 'thread' | 'standalone';
export interface ScheduleOptions {
  name?: string;
  mode?: ScheduleMode;
  notifyOnFailureOnly?: boolean;
}

export interface ScheduleStepRun {
  status: 'pending' | 'running' | 'ok' | 'error';
  startedAt?: number;
  finishedAt?: number;
  messageId?: string;
  error?: string;
}

export interface ScheduleRun {
  id: string;
  /** The actual conversation, independent of later edits to the schedule. */
  sessionId?: string;
  trigger: 'timer' | 'manual' | 'catchup' | 'resume';
  status: 'running' | 'ok' | 'error' | 'skipped' | 'missed';
  startedAt: number;
  finishedAt?: number;
  messageId?: string;
  error?: string;
  resumedFrom?: string;
  steps?: ScheduleStepRun[];
}

export const SSH_SCHEDULE_API = '/api/ssh-schedules';

export interface ScheduleArtifact {
  id: string;
  path: string;
  size: number;
  step: number;
}

export interface ScheduleAttention {
  taskId: string;
  sessionTitle: string;
  title: string;
  run: ScheduleRun;
  artifacts: ScheduleArtifact[];
}

export interface RemoteScheduleInbox {
  hostId: string;
  hostName: string;
  items: ScheduleAttention[];
  error?: string;
}

export function scheduledStepError(text: string) {
  const report = /^CLAB_SCHEDULE_BLOCKED:[ \t]*([^\r\n]*)$/im.exec(text);
  return report ? report[1].trim().slice(0, 1000) || 'Agent 报告本步骤未完成' : undefined;
}
