export const nativeAgents = ['codex', 'claude'] as const;
export type NativeAgent = (typeof nativeAgents)[number];
export type NativeActivity = {
  id: string;
  agent: NativeAgent;
  state: 'running' | 'tool' | 'waiting' | 'finished' | 'failed' | 'stopped';
  at: number;
  since: number;
};
export interface NativeActivitySnapshot {
  enabled: NativeAgent[];
  unavailable: NativeAgent[];
  items: NativeActivity[];
}
