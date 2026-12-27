import { api } from './api';
import { uniqueCatalogModels } from './modelPresentation';
import type { CliConfiguredModel, Model, AgentModelSource, RegisteredAgent } from './types';

/** 仅在运行环境、登录状态变化时重读当前菜单，不跟随名册轮询的时间戳。 */
export function agentCatalogKey(agent?: RegisteredAgent): string {
  const status = agent?.status;
  return JSON.stringify([agent?.id, status?.installed, status?.availability, status?.version, status?.binaryPath, status?.catalogRevision]);
}

export type AgentCatalog = {
  models: Model[]; configured: CliConfiguredModel[]; defaultModel?: string;
  selectable?: boolean; manual?: boolean; source?: string; note?: string;
  sharedProvider?: AgentModelSource['sharedProvider']; provenance?: unknown;
};

export async function loadAgentCatalog(agentId: string, refresh = false, signal?: AbortSignal): Promise<AgentCatalog> {
  const response = await api.get('/api/agents/' + encodeURIComponent(agentId) + '/models' + (refresh ? '?refresh=1' : ''), { signal });
  if (!response.ok) throw new Error('未能读取模型清单。');
  const data = await response.json();
  const configured = Array.isArray(data.configured) ? data.configured.filter((m: CliConfiguredModel) =>
    m && Array.isArray(m.agentIds) && m.agentIds.includes(agentId)) : [];
  return { ...data, configured, models: Array.isArray(data.models) ? uniqueCatalogModels(data.models) : [],
    manual: (data.source === 'manual' || data.manual === true) && data.manual !== false && data.selectable !== false };
}

export async function probeAgentModel(agentId: string, modelId: string): Promise<{
  ok: boolean; message?: string; verdict?: 'ok' | 'routed' | 'invalid' | 'unknown';
}> {
  if (!agentId) return { ok: false, message: '当前没有绑定 Agent，无法标定' };
  try {
    const res = await api.post(
      `/api/agents/${encodeURIComponent(agentId)}/models/probe`,
      {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models: [modelId] }),
      }
    );
    const data: any = await res.json().catch(() => null);
    if (!res.ok) {
      return { ok: false, message: data?.error || `标定失败（HTTP ${res.status}）` };
    }
    const rec = data?.results?.[modelId];
    if (!rec) return { ok: false, message: '标定没有返回结果' };
    if (rec.verdict === 'ok' || rec.verdict === 'routed') {
      return { ok: true, verdict: rec.verdict };
    }
    if (rec.verdict === 'invalid') {
      return {
        ok: false,
        verdict: 'invalid',
        message: `该模型在本机不可用：${rec.evidence || 'CLI 说这个名字不存在'}`,
      };
    }
    /* unknown 与 invalid 必须分开报：invalid 是「CLI 明确说没这个名字」，
       unknown 是「CLI 没给出可判读的回应」（超时 / 没装 / 没登录）。
       手动模式（P3）下前者不许选中，后者允许用户自己决定 —— 比如
       claude 本机缺 native binary，永远判 unknown，一刀切会把这个功能
       直接锁死。 */
    return {
      ok: false,
      verdict: 'unknown',
      message: `CLI 没有给出可判读的回应：${rec.evidence || '无输出'}`,
    };
  } catch (e: any) {
    return { ok: false, message: e?.message || '标定请求失败' };
  }
}
