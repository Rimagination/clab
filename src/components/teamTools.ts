import { api } from '../api';

export async function teamRequest<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = body ? await api.post(path, {
    signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) : await api.get(path, { signal, cache: 'no-store' });
  if (!response.ok) {
    const info = await response.json().catch(() => null);
    throw new Error(info?.error || (response.status === 409 ? '内容已变化，请刷新后再试。' : '操作未完成，请在本机重试。'));
  }
  if (response.status === 204 || response.headers.get('content-type')?.startsWith('text/plain')) return undefined as T;
  return response.json();
}

export function downloadTeamJSON(file: string, value: unknown) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(value,null,2)], { type: 'application/json' }));
  a.download = file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
