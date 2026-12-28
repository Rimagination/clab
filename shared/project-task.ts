export type ProjectTaskRunState = 'queued' | 'running' | 'review' | 'failed' | 'accepted';

export interface ProjectTaskRun {
  id: string;
  agentId: string;
  sessionId: string | null;
  messageId: string | null;
  workspace: string | null;
  status: ProjectTaskRunState;
  progress: string | null;
  result: string | null;
  error: string | null;
  fileCount: number;
  startedAt: number;
  completedAt?: number | null;
  note?: string | null;
  hold?: string | null;
}

export type BoardTask = {
  id: string; title: string; projectId: string; agentId: string | null;
  runId: string | null; state: ProjectTaskRunState | 'todo'; hold: string | null;
  position?: number; progress?: string;
};
export interface TaskBoardData {
  tasks: BoardTask[];
  projects: { id: string; name: string; path: string }[];
  limit: number;
}
export type TaskToolRecord = { name: string; status: string; command?: string; output?: string; source?: string };
export type TaskSource = { citation: string; excerpt: string | null };

export type ProjectTaskLink = { id: string; title: string; projectId: string; projectName: string };

export interface ConnectProjectTask extends ProjectTaskLink {
  run: Pick<ProjectTaskRun, 'id' | 'agentId' | 'sessionId' | 'status' | 'result' | 'error' | 'fileCount' | 'progress'>;
}

export const CLAB_CONNECT_ORIGIN = 'https://connect.clab.work';

export function connectTaskUrl(taskId: string, origin = CLAB_CONNECT_ORIGIN, hostId?: string) {
  const url = new URL('/', origin);
  url.searchParams.set('task', taskId);
  if (hostId) url.searchParams.set('host', hostId);
  return url.toString();
}

export function desktopTaskPath(projectId: string, taskId: string) {
  return `/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(taskId)}`;
}
