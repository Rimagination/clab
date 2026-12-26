import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { FleetHost, FleetSnapshot } from '../shared/fleet';
import { MessagePlugin } from 'tdesign-react';
import { api } from './api';
import { t } from './i18n';

export type WorkspaceHost = FleetHost & { data?: FleetSnapshot; error?: string };
export type FleetDialog = { kind: 'dispatch'; hostId?: string; agentId?: string; prompt?: string }
  | { kind: 'transfer'; hostId: string; sessionId: string };
export function refreshFleet() { window.dispatchEvent(new Event('clab:fleet')); }
export async function openWorkspace(host: { id: string; url?: string }, target: { sessionId?: string; agentId?: string } = {}) {
  try {
    if (!host.url || !/^http:\/\/clab-[a-f0-9]{24}\.localhost:\d+\/clab-ssh\/open$/.test(host.url)) throw new Error();
    const response = await api.post('/api/remote-access/ssh-hosts/' + encodeURIComponent(host.id) + '/open', {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: host.url, ...target }),
      cache: 'no-store', redirect: 'error',
    });
    if (!response.ok) throw new Error();
    const { url } = await response.json();
    if (typeof url !== 'string' || !url.startsWith(host.url + '#') || !/^[\w-]{32}$/.test(url.slice(host.url.length + 1))) throw new Error();
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  } catch {
    refreshFleet();
    void MessagePlugin.error(t('sshHosts.openFailed'));
    return false;
  }
}

export async function fleetRequest<T>(route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const url = '/api/fleet/' + route;
  const response = await (body === undefined ? api.get(url, { cache: 'no-store', signal }) :
    api.post(url, { signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || '连接失败，请检查工作区状态。');
  return data;
}

const Fleet = createContext<{
  hosts: WorkspaceHost[]; dialog?: FleetDialog; showDialog: (next?: FleetDialog) => void;
}>({ hosts: [], showDialog: () => {} });
export const useFleet = () => useContext(Fleet);

export function FleetProvider({ children }: { children: ReactNode }) {
  const [hosts, setHosts] = useState<WorkspaceHost[]>([]);
  const [dialog, showDialog] = useState<FleetDialog>();
  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const fingerprints = new Map<string, string>();
    async function refresh() {
      clearTimeout(timer);
      controller?.abort();
      if (document.hidden) return;
      const { signal } = controller = new AbortController();
      let connected = true;
      try {
        const { hosts: links } = await fleetRequest<{ hosts: FleetHost[] }>('hosts', undefined, signal);
        if (signal.aborted || !Array.isArray(links)) return;
        connected = links.length > 0;
        for (const id of fingerprints.keys()) if (!links.some(link => link.id === id)) fingerprints.delete(id);
        setHosts(previous => {
          const next = links.map(link => previous.find(h => h.id === link.id && h.url === link.url && h.name === link.name) ?? link);
          return next.length === previous.length && next.every((item, i) => item === previous[i]) ? previous : next;
        });
        await Promise.all(links.map(async link => {
          let next: WorkspaceHost;
          try {
            const data = await fleetRequest<FleetSnapshot>('hosts/' + link.id, undefined, signal);
            next = { ...link, data };
          } catch (error) { next = { ...link, error: (error as Error).message }; }
          if (signal.aborted) return;
          const signature = JSON.stringify(next);
          if (fingerprints.get(link.id) === signature) return;
          fingerprints.set(link.id, signature);
          setHosts(previous => previous.map(item => item.id === link.id && item.url === link.url ? next : item));
        }));
      } catch {
        if (!signal.aborted) {
          fingerprints.clear();
          setHosts(previous => previous.map(({ data: _, ...host }) => ({ ...host, error: '连接中断' })));
        }
      } finally {
        if (!signal.aborted && connected) timer = setTimeout(refresh, location.pathname === '/attention' ? 4500 : 12000);
      }
    }
    void refresh();
    window.addEventListener('clab:fleet', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller?.abort(); clearTimeout(timer);
      window.removeEventListener('clab:fleet', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return <Fleet.Provider value={{ hosts, dialog, showDialog }}>{children}</Fleet.Provider>;
}

