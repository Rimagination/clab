export const nativeAgents = ['codex', 'claude'] as const;
export type NativeAgent = (typeof nativeAgents)[number];
export type NativeActivity = {
  id: string;
  agent: NativeAgent;
  state: 'running' | 'tool' | 'waiting' | 'finished' | 'failed' | 'stopped';
  at: number;
  since: number;
};
export function inNativeClient(item?: NativeActivity) {
  return item?.state === 'running' || item?.state === 'tool' || item?.state === 'waiting';
}

// A failed API request may leave Claude's original background process alive.
// Only inspection is available until the CLI confirms an exact, live match.
export function canInspectNative(item: NativeActivity) {
  return inNativeClient(item) || (item.agent === 'claude' && item.state === 'failed');
}

export type NativeAction = {
  kind: 'queue' | 'attach' | 'readonly';
  ticket?: string;
  pid?: number;
};
export interface NativeActivitySnapshot {
  enabled: NativeAgent[];
  unavailable: NativeAgent[];
  items: NativeActivity[];
}
