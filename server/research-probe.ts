import { versionedRestrictions } from './agents/native-modes.js';
import type { AgentAvailability } from './agents/types.js';

/** Research startup may tolerate slow CLI/ACP initialization, but never wait without a cap. */
export const RESEARCH_PROBE_BUDGET_MS = 8_000;

export interface ResearchProbeResult {
  timedOut: string[];
}

export function ensureResearchMembersProbed(
  ids: string[],
  ensureProbed: (ids: string[], budgetMs?: number) => Promise<ResearchProbeResult>
): Promise<ResearchProbeResult> {
  return ensureProbed(ids, RESEARCH_PROBE_BUDGET_MS);
}

/**
 * Read-only support depends on the client version. A member that has never been probed, or whose
 * version is still unknown, must be checked first instead of being ruled out. Whether it may join
 * is decided again after the probe, by the same `canEnforce` gate as before.
 */
export function researchMembersToProbe(ids: string[], members: {
  canEnforce(id: string, mode: 'plan'): boolean;
  hasProbedResult(id: string): boolean;
  get(id: string): { status: { version?: string; onDemand?: boolean; availability?: string } } | undefined;
}, onDemand = false): string[] {
  return ids.filter(id => {
    const status = members.get(id)?.status;
    if (members.canEnforce(id, 'plan')) return !onDemand;
    if (onDemand && !status?.onDemand) return false;
    return versionedRestrictions(id) && (!members.hasProbedResult(id) || !status?.version);
  });
}

/** An unfinished check says nothing about read-only support, so do not claim it is missing. */
export function researchSkipReason(canPlan: boolean, status: Parameters<typeof researchProbeSkipReason>[0] & { version?: string }): string {
  const undecided = status.probeState === 'timeout' || !!status.availability && !['ready', 'unknown'].includes(status.availability);
  return canPlan || undecided ? researchProbeSkipReason(status) : '无法保证只读';
}

export function researchProbeSkipReason(status: {
  availability?: AgentAvailability;
  probeState?: string;
  statusSummary?: string;
  statusDetail?: string;
  message?: string;
}): string {
  if (status.probeState === 'timeout') return '检测超时';
  if (status.availability === 'needs-auth') return status.statusSummary || '需重新登录';
  if (status.availability === 'not-installed') return '未安装';
  if (status.availability === 'unreachable') return status.statusSummary || status.statusDetail || status.message || '连接不可达';
  if (status.availability === 'needs-setup') return status.statusSummary || status.statusDetail || '需完成配置';
  if (status.availability === 'unsupported') return status.statusSummary || status.statusDetail || '不支持当前能力';
  return '未就绪';
}
