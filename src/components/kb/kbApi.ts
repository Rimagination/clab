import type {
  KbBackfillResult,
  KbScopePolicy,
  KbSessionPatchResult,
  KbSessionSummary,
  KbStatus,
  KbToolPolicy,
  KnowledgeBinding,
} from './types';
import { api } from '../../api';

interface ApiErrorBody {
  error?: string;
  detail?: string;
  code?: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const { method = 'GET', ...rest } = init ?? {};
  const send =
    method === 'POST' ? api.post :
    method === 'PUT' ? api.put :
    method === 'PATCH' ? api.patch :
    method === 'DELETE' ? api.delete :
    api.get;
  const res = await send(url, {
    headers: { 'Content-Type': 'application/json' },
    ...rest,
  });
  if (!res.ok) {
    let body: ApiErrorBody = {};
    try {
      body = (await res.json()) as ApiErrorBody;
    } catch {
      /* 非 JSON 错误体：保留状态码即可 */
    }
    throw new KbApiError(body.error || `请求失败（HTTP ${res.status}）`, res.status, body.code);
  }
  return res.status === 204 ? undefined as T : (await res.json()) as T;
}

export class KbApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'KbApiError';
    this.status = status;
    this.code = code;
  }
}

export function fetchKbStatus(signal?: AbortSignal): Promise<KbStatus> {
  return request<KbStatus>('/api/kb/status', { signal });
}

export function patchKbPolicy(patch: Partial<KbScopePolicy>): Promise<KbScopePolicy> {
  return request<KbScopePolicy>('/api/kb/policy', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function fetchKbToolPolicy(signal?: AbortSignal): Promise<KbToolPolicy> {
  return request<KbToolPolicy>('/api/kb/tool-policy', { signal });
}

export function patchKbToolEnabled(agentId: string, enabled: boolean): Promise<KbToolPolicy> {
  return request<KbToolPolicy>('/api/kb/tool-policy', {
    method: 'PATCH',
    body: JSON.stringify({ agentId, enabled }),
  });
}

export async function fetchKnowledgeSources(signal?: AbortSignal) {
  const result = await request<{sources: KnowledgeBinding[]}>('/api/knowledge/sources', { signal });
  if (!Array.isArray(result?.sources)) throw new KbApiError('资料源列表暂不可用', 503);
  return result;
}

export function addKnowledgeSource(options: {kind: string; path: string; label?: string}) {
  return request<{source: KnowledgeBinding}>('/api/knowledge/sources', {
    method: 'POST', body: JSON.stringify(options),
  });
}

export function fetchOneNoteSections() {
  return request<{ sections: {id: string; name: string}[] }>('/api/knowledge/onenote/sections');
}

export function fetchFeishuStatus() {
  return request<{ desktop: boolean; state: import('../../../shared/knowledge-notes').FeishuAccessState }>('/api/knowledge/feishu/status');
}

export function pauseKnowledgeSource(id: string, paused: boolean) {
  return request<{source: KnowledgeBinding}>(`/api/knowledge/sources/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify({ paused }),
  });
}

export function removeKnowledgeSource(id: string) {
  return request<unknown>(`/api/knowledge/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

const indexJobs = new Map<string, Promise<{source: KnowledgeBinding}>>();
export const isSourceIndexing = (id: string) => indexJobs.has(id);

export function indexKnowledgeSource(id: string) {
  const active = indexJobs.get(id);
  if (active) return active;
  const job = request<{source: KnowledgeBinding}>(`/api/knowledge/sources/${encodeURIComponent(id)}/index`, {
    method: 'POST',
  }).finally(() => {
    indexJobs.delete(id);
    window.dispatchEvent(new Event('clab-knowledge-sources-changed'));
  });
  indexJobs.set(id, job);
  return job;
}

export function patchKbSession(
  sessionId: string,
  indexed: boolean
): Promise<KbSessionPatchResult> {
  return request<KbSessionPatchResult>(`/api/kb/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ indexed }),
  });
}

export function backfillKb(mode: 'recent' | 'full'): Promise<KbBackfillResult> {
  return request<KbBackfillResult>('/api/kb/backfill', {
    method: 'POST',
    body: JSON.stringify({ mode, days: 90 }),
  });
}

export function rebuildKb(): Promise<KbBackfillResult> {
  return request<KbBackfillResult>('/api/kb/rebuild', { method: 'POST' });
}

/** 会话列表只用来把 source 卡里的 sessionId 映射成标题，失败时退回时间。 */
export async function fetchSessionSummaries(signal?: AbortSignal): Promise<KbSessionSummary[]> {
  try {
    const data = await request<{ sessions?: Array<Record<string, unknown>> }>('/api/sessions', { signal });
    return (data.sessions ?? [])
      .filter(s => typeof s.id === 'string')
      .map(s => ({
        id: s.id as string,
        title: typeof s.title === 'string' ? s.title : '',
        kind: s.kind === 'group' ? 'group' : 'direct',
        createdAt: typeof s.created_at === 'string' ? s.created_at : undefined,
      }));
  } catch {
    return [];
  }
}
