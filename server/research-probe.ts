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
