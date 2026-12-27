import { useEffect, useSyncExternalStore } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { runtimeBusy, type AgentRuntime } from '../shared/agent-runtime';
import { api } from './api';

// One polling loop per window, including when the user closes the setup wizard.
const listeners = new Set<() => void>();
let rows: AgentRuntime[] = [];
let timer: number | undefined;
let queue = Promise.resolve();

function sync(id?: string, action?: 'install' | 'cancel' | 'check' | 'update') {
  queue = queue.then(async () => {
    window.clearTimeout(timer);
    try {
      const res = id
        ? await api.post('/api/agent-runtimes/' + encodeURIComponent(id) + '/' + action, {
            headers: { 'x-clab-runtime': '1' },
          })
        : await api.get('/api/agent-runtimes');
      const result = await res.json() as { runtimes?: AgentRuntime[]; error?: string };
      if (!res.ok || !Array.isArray(result.runtimes)) {
        if (id) void MessagePlugin.error(result.error || '无法操作运行环境，请重新检测。');
        return;
      }
      const next = result.runtimes;
      for (const item of next) {
        if (item.reused && rows.find(row => row.id === item.id)?.phase === 'detecting') {
          void MessagePlugin.success('已找到本机组件，无需再次安装。');
        }
      }
      const settled = rows.some(prev => runtimeBusy(prev) && prev.phase !== 'checking' &&
        !runtimeBusy(next.find(r => r.id === prev.id)));
      rows = next;
      if (id && action === 'install') {
        window.dispatchEvent(new CustomEvent('clab:agent-install-started', { detail: id }));
      }
      listeners.forEach(fn => fn());
      if (settled || (id && action !== 'check' && !runtimeBusy(rows.find(r => r.id === id)))) {
        window.dispatchEvent(new Event('clab:agent-runtime-settled'));
      }
    } catch {
      if (id) void MessagePlugin.error('连接 Clab 失败，请稍后再试。');
    } finally {
      if (rows.some(runtimeBusy)) timer = window.setTimeout(() => void sync(), 900);
    }
  });
  return queue;
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
const snapshot = () => rows;

export function useAgentRuntimes(enabled = true) {
  const runtimes = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => { if (enabled) void sync(); }, [enabled]);
  return runtimes;
}
export function useRuntime(id: string) {
  return useSyncExternalStore(subscribe, snapshot).find(item => item.id === id);
}
export const changeRuntime = (id: string, action: 'install' | 'cancel' | 'check' | 'update') => sync(id, action);
