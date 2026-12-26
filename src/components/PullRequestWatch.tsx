import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bell, BellOff } from 'lucide-react';
import type { PullRequestChange, PullRequestWatchItem } from '../../shared/pull-request-watch';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

const url = '/api/pull-request-watches';
const refreshEvent = 'clab:pull-request-watch-changed';
export const changeLabels: Record<PullRequestChange, [string, string]> = {
  head: ['有新提交', 'New commits'],
  checks: ['检查状态已更新', 'Checks updated'],
  failure: ['有检查失败', 'Checks failed'],
  reviews: ['审查已更新', 'Review updated'],
  comments: ['评论已更新', 'Comments updated'],
  conflict: ['出现合并冲突', 'Merge conflict'],
  closed: ['PR 已关闭，跟踪结束', 'PR closed, tracking ended'],
  merged: ['PR 已合并，跟踪结束', 'PR merged, tracking ended'],
  moved: ['工作区已变更，跟踪结束', 'Workspace changed, tracking ended'],
  unavailable: ['连续读取失败，跟踪结束', 'Repeated read failures, tracking ended'],
};

async function change(path: string, body?: object) {
  const response = body ? await api.post(url + path, {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) : await api.delete(url + path);
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '无法更新 PR 跟踪');
  window.dispatchEvent(new Event(refreshEvent));
}

export const markWatchRead = (item: PullRequestWatchItem) =>
  change('/' + item.id + '/read', { notificationId: item.notificationId });

export function useWatches() {
  const [items, setItems] = useState<PullRequestWatchItem[]>();
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let current: AbortController | undefined;
    async function refresh() {
      current?.abort();
      const controller = current = new AbortController();
      const signal = controller.signal;
      try {
        const response = await api.get(url, { signal, cache: 'no-store' });
        if (!response.ok) throw new Error();
        const { items } = await response.json();
        if (!Array.isArray(items)) throw new Error();
        if (!signal.aborted) { setItems(items); setOffline(false); }
      } catch { if (!signal.aborted) setOffline(true); }
    }
    void refresh();
    const timer = setInterval(refresh, 20_000);
    window.addEventListener('focus', refresh);
    window.addEventListener(refreshEvent, refresh);
    return () => {
      current?.abort();
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(refreshEvent, refresh);
    };
  }, []);
  return { items, offline };
}

export function PullRequestWatchButton({ base, repository, number, head }: {
  base: string; repository: string; number: number; head: string;
}) {
  const sessionId = /^\/api\/sessions\/([^/]+)\/workspace-git\/pull-requests$/.exec(base)?.[1];
  const workspaceId = /^\/api\/review-workspaces\/([^/]+)\/pull-requests$/.exec(base)?.[1];
  // Paired devices have their own restricted API and cannot create host watches.
  if (!sessionId && !workspaceId) return null;
  return <Toggle key={base + number} repository={repository} number={number} head={head}
    sessionId={sessionId && decodeURIComponent(sessionId)} workspaceId={workspaceId} />;
}

function Toggle(props: { sessionId?: string; workspaceId?: string; repository: string; number: number; head: string }) {
  const { items, offline } = useWatches();
  const en = useTranslation().locale === 'en';
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const active = items?.find(item => item.active && item.number === props.number && item.repository === props.repository &&
    (props.workspaceId ? item.workspaceId === props.workspaceId : !item.workspaceId && item.sessionId === props.sessionId));
  async function toggle() {
    setPending(true); setError('');
    try { await (active ? change('/' + active.id) : change('', props)); }
    catch (err) { setError((err as Error).message); }
    finally { setPending(false); }
  }
  const Icon = active ? BellOff : Bell;
  return <>
    <CompactButton variant="outline" disabled={!items || offline || pending} loading={pending} aria-pressed={!!active}
      title={en ? 'Check every two minutes and notify without sending to the agent' : '每两分钟检查一次，有变化时提醒，不自动发给 Agent'}
      icon={<Icon size={14} aria-hidden="true" />} onClick={() => void toggle()}>
      {active ? (en ? 'Stop tracking' : '停止跟踪') : (en ? 'Track PR' : '跟踪 PR')}
    </CompactButton>
    {(error || offline) && <span role="alert" className="pr-review-error text-secondary break-words">
      {error || (en ? 'Tracking unavailable' : '暂时无法读取跟踪状态')}
    </span>}
  </>;
}

export function PullRequestWatchAlerts({ onOpen, items }: {
  items?: PullRequestWatchItem[];
  onOpen: (sessionId: string, item: PullRequestWatchItem) => void | Promise<void>;
}) {
  const en = useTranslation().locale === 'en';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const seen = useRef<Set<string>>();
  useEffect(() => {
    if (!items) return;
    const ids = items.flatMap(item => item.notificationId ? [item.notificationId] : []);
    if (seen.current && (document.hidden || !document.hasFocus()) && ids.some(id => !seen.current?.has(id))) {
      const bridge = (window as Window & { clab?: { notifyAttention?: () => void } }).clab;
      bridge?.notifyAttention?.();
    }
    seen.current = new Set(ids);
  }, [items]);
  const unread = items?.filter(item => item.notificationId);
  const first = unread?.[0];
  if (!first) return null;
  async function act(item: PullRequestWatchItem, action: 'open' | 'read' | 'stop') {
    setBusy(true); setError('');
    try {
      if (action === 'open') await onOpen(item.sessionId, item);
      if (action === 'stop') await change('/' + item.id);
      else await markWatchRead(item);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return createPortal(<aside data-pr-watch-alert role="status"
    className="tc-card fixed right-3 top-12 z-50 grid w-80 max-w-[calc(100vw-24px)] gap-2 p-3 text-body shadow-lg">
    <strong className="break-all">{first.repository} #{first.number}{unread.length > 1 && ` (+${unread.length - 1})`}</strong>
    <p>{first.changes.map(key => changeLabels[key][en ? 1 : 0]).join(en ? ', ' : '，')}</p>
    {error && <p role="alert" className="pr-review-error">{error}</p>}
    <div className="flex flex-wrap gap-1">
      <CompactButton variant="outline" disabled={busy} onClick={() => void act(first, 'open')}>{en ? 'Open chat' : '回到原会话'}</CompactButton>
      <CompactButton variant="text" disabled={busy} onClick={() => void act(first, 'read')}>{en ? 'Dismiss' : '已读'}</CompactButton>
      {first.active && <CompactButton variant="text" disabled={busy} onClick={() => void act(first, 'stop')}>{en ? 'Stop tracking' : '停止跟踪'}</CompactButton>}
    </div>
  </aside>, document.body);
}
