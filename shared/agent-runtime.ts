export type RuntimePhase = 'detecting' | 'idle' | 'checking' | 'installing' | 'verifying' | 'failed' | 'cancelled';
export interface AgentRuntime {
  id: string;
  source: string;
  dependency?: 'node' | 'uv';
  phase: RuntimePhase;
  managed?: string;
  bundled?: boolean;
  update?: string;
  checkedAt?: number;
  bytes?: number;
  total?: number;
  error?: string;
  blocked?: string;
  reused?: boolean;
}
type ProbeEvidence = {
  availability: string;
  installed: boolean;
  binaryPath?: string;
  sdkMissing?: boolean;
  version?: string;
  probeState?: string;
};

// A previous network or quota failure can recover. Retry installed agents in that
// state, but do not send prompts to an unconfigured or signed-out integration.
export function canBatchTest(agent: { kind: string; status: ProbeEvidence & { lastCanary?: { state: string } } }) {
  const { status } = agent;
  return agent.kind !== 'http' && status.lastCanary?.state !== 'checking' &&
    (status.availability === 'ready' || (status.installed && ['unknown', 'unreachable'].includes(status.availability)));
}

// A desktop shortcut alone is not evidence of a usable runtime. Conversely,
// a failed handshake must not lead to installing the same executable twice.
export function runtimeEvidence(status?: ProbeEvidence) {
  if (!status || status.probeState === 'timeout' || status.probeState === 'probe-failed') return 'uncertain';
  if (status.installed) return ['unsupported', 'needs-setup', 'not-installed'].includes(status.availability) ? 'incomplete' : 'present';
  if (status.binaryPath || (status.sdkMissing && status.version)) return 'incomplete';
  return status.availability === 'not-installed' ? 'missing' : 'uncertain';
}

export function runtimeSetup(status: ProbeEvidence, runtime?: AgentRuntime, custom = false) {
  if (runtimeBusy(runtime)) return 'busy';
  if (custom) return 'manual';
  if (runtime?.managed || runtime?.bundled || runtimeEvidence(status) !== 'missing') return 'review';
  return runtime && !runtime.blocked ? 'install' : 'manual';
}

export function runtimeBusy(runtime?: AgentRuntime) {
  return runtime?.phase === 'detecting' || runtime?.phase === 'installing' || runtime?.phase === 'verifying' || runtime?.phase === 'checking';
}
