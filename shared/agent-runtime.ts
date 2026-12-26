export type RuntimePhase = 'idle' | 'checking' | 'installing' | 'verifying' | 'failed' | 'cancelled';
export interface AgentRuntime {
  id: string;
  source: string;
  phase: RuntimePhase;
  managed?: string;
  bundled?: boolean;
  update?: string;
  checkedAt?: number;
  bytes?: number;
  total?: number;
  error?: string;
  blocked?: string;
}
export function runtimeBusy(runtime?: AgentRuntime) {
  return runtime?.phase === 'installing' || runtime?.phase === 'verifying' || runtime?.phase === 'checking';
}
