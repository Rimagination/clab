import { useEffect, useState, type RefObject } from 'react';
import { Activity, Clock3, CircleAlert } from 'lucide-react';
import { formatHandledDurationText } from '../../shared/trace';
import { oldestProgress, QUIET_MS, type BackgroundTask } from '../hooks/useBackgroundTasks';
import type { Session } from '../types';
import { usePermissionSnapshot } from '../permissions/permissionStore';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

interface Props {
  runs: BackgroundTask[];
  session: Session;
  loading: boolean;
  container: RefObject<HTMLDivElement>;
  onLocate: () => void;
  onReconnect?: () => void;
}

export function RunWatch({ runs, session, loading, container, onLocate, onReconnect }: Props) {
  const { t, locale } = useTranslation();
  const { items } = usePermissionSnapshot();
  const requests = items.filter(item => item.sessionId === session.id && item.state !== 'stale');
  const active = !!(runs.length || requests.length || loading);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => tick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  if (!active) return null;

  const now = Date.now();
  const waiting = Math.max(requests.length, runs.reduce((sum, run) => sum + (run.approvals ?? 0), 0));
  const since = Math.min(now, ...requests.map(item => item.receivedAt), ...runs.map(run => run.approvalSince ?? now));
  const run = oldestProgress(runs);
  const message = session.messages.at(-1);
  const quietFor = now - (run?.lastProgressAt ?? run?.startedAt ??
    (message?.isStreaming ? message.timestamp.getTime() : now));
  const quiet = quietFor >= QUIET_MS && !waiting;
  const elapsed = (ms: number) => formatHandledDurationText(ms, locale) || t('chat.turnUsage.zeroTime');
  const tools = !!(run?.completed || run?.pending || run?.failed);
  // Short text replies already show their phase and timer in the message.
  if (!waiting && !quiet && !tools && !onReconnect) return null;

  const label = waiting ? t('chat.watch.approval', { n: waiting }) :
    quiet ? t('chat.watch.quiet', { time: elapsed(quietFor) }) :
    onReconnect ? t('chat.watch.reattach') : t('chat.watch.progress');
  const details = waiting ? t('chat.watch.wait', { time: elapsed(now - since) }) : [
    run?.completed && t('chat.watch.completed', { n: run.completed }),
    run?.failed && t('chat.watch.failed', { n: run.failed }),
    run?.pending && t('chat.watch.pending', { n: run.pending }),
    quiet && !tools && t(run?.lastProgressAt ? 'chat.flow.waitingNext' : 'chat.status.firstOutput'),
  ].filter(Boolean).join(' · ');

  const locate = () => {
    const root = container.current;
    if (!root) return;
    const reply = run?.messageId ? document.getElementById('msg-' + run.messageId) : null;
    const target = waiting ? root.querySelector<HTMLElement>('[data-permission-dock]') :
      (reply && root.contains(reply) ? reply : root).querySelector<HTMLElement>('[data-stream-status] [data-flow-summary]');
    if (!target) {
      if (onReconnect) onReconnect();
      else root.scrollTop = root.scrollHeight;
      return;
    }
    if (!waiting && target.getAttribute('aria-expanded') === 'false') target.click();
    requestAnimationFrame(() => {
      if (!root.contains(target) || root.scrollHeight <= root.clientHeight) return;
      onLocate();
      target.scrollIntoView({ block: 'center' });
    });
  };
  const Icon = waiting ? Clock3 : quiet ? CircleAlert : Activity;
  return <div className="flex min-w-0 items-center gap-2 text-secondary"
    data-run-watch={waiting ? 'approval' : quiet ? 'quiet' : 'active'}>
    <Icon size={16} strokeWidth={1.75} className="shrink-0" aria-hidden="true"
      style={{ color: waiting || quiet ? 'var(--td-warning-color)' : 'var(--td-text-color-secondary)' }} />
    <div className="min-w-0 truncate" title={[label, details].filter(Boolean).join(' · ')}>
      <span className="text-[var(--td-text-color-primary)]">{label}</span>
      {details && <span className="ml-2 tabular-nums text-[var(--td-text-color-secondary)]">{details}</span>}
    </div>
    {(waiting > 0 || onReconnect || tools) && <CompactButton className="shrink-0" variant="text" onClick={locate}>
      {t(waiting ? 'chat.watch.review' : onReconnect ? 'chat.watch.connect' : 'chat.watch.open')}
    </CompactButton>}
  </div>;
}
