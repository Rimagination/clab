import { useEffect, useState, type RefObject } from 'react';
import { Activity, Clock3 } from 'lucide-react';
import { formatHandledDurationText } from '../../shared/trace';
import type { BackgroundTask } from '../hooks/useBackgroundTasks';
import { usePermissionSnapshot } from '../permissions/permissionStore';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

interface Props {
  runs: BackgroundTask[];
  sessionId: string;
  container: RefObject<HTMLDivElement>;
  onLocate: () => void;
  onReconnect?: () => void;
}

export function RunWatch({ runs, sessionId, container, onLocate, onReconnect }: Props) {
  const { t, locale } = useTranslation();
  const { items } = usePermissionSnapshot();
  const requests = items.filter(item => item.sessionId === sessionId && item.state !== 'stale');
  const waiting = Math.max(requests.length, runs.reduce((sum, run) => sum + (run.approvals ?? 0), 0));
  const [, tick] = useState(0);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => tick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);
  // ProcessFlow owns progress and step details. Only show actions here.
  if (!waiting && !onReconnect) return null;

  const now = Date.now();
  const since = Math.min(now, ...requests.map(item => item.receivedAt), ...runs.map(run => run.approvalSince ?? now));
  const label = waiting ? t('chat.watch.approval', { n: waiting }) : t('chat.watch.reattach');
  const details = waiting ? t('chat.watch.wait', {
    time: formatHandledDurationText(now - since, locale) || t('chat.turnUsage.zeroTime'),
  }) : '';

  const locateApproval = () => {
    const root = container.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>('[data-permission-dock]');
    if (!target) {
      if (onReconnect) onReconnect();
      else root.scrollTop = root.scrollHeight;
      return;
    }
    requestAnimationFrame(() => {
      if (!root.contains(target) || root.scrollHeight <= root.clientHeight) return;
      onLocate();
      target.scrollIntoView({ block: 'center' });
    });
  };
  const Icon = waiting ? Clock3 : Activity;
  return <div className="flex min-w-0 items-center gap-2 text-secondary"
    data-run-watch={waiting ? 'approval' : 'reconnect'}>
    <Icon size={16} strokeWidth={1.75} className="shrink-0" aria-hidden="true"
      style={{ color: waiting ? 'var(--td-warning-color)' : 'var(--td-text-color-secondary)' }} />
    <div className="min-w-0 truncate" title={[label, details].filter(Boolean).join(' ')}>
      <span className="text-[var(--td-text-color-primary)]">{label}</span>
      {details && <span className="ml-2 tabular-nums text-[var(--td-text-color-secondary)]">{details}</span>}
    </div>
    <CompactButton className="shrink-0" variant="text" onClick={waiting ? locateApproval : onReconnect}>
      {t(waiting ? 'chat.watch.review' : 'chat.watch.connect')}
    </CompactButton>
  </div>;
}
