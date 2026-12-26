import { useCallback, useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { SSH_SCHEDULE_API, type RemoteScheduleInbox, type ScheduleArtifact, type ScheduleAttention } from '../../shared/schedule';
import { api } from '../api';
import { useTranslation, type MessageKey } from '../i18n';

export function useRemoteScheduleAttention(active = true) {
  const [hosts, setHosts] = useState<RemoteScheduleInbox[]>([]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await api.get(`${SSH_SCHEDULE_API}/inbox`, { signal, cache: 'no-store' });
      if (!response.ok) return;
      const body = await response.json();
      if (!signal?.aborted && Array.isArray(body.hosts)) setHosts(body.hosts);
    } catch { /* Keep the last result while the local client reconnects. */ }
  }, []);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refresh(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
    }
    void poll();
    const focus = () => { void refresh(controller.signal); };
    window.addEventListener('focus', focus);
    return () => { controller.abort(); clearTimeout(timer); window.removeEventListener('focus', focus); };
  }, [refresh, active]);
  return { hosts, refresh };
}

export function ScheduleAttentionDetail({ host, item, onUpdate, history }: {
  history: boolean; host: RemoteScheduleInbox; item: ScheduleAttention; onUpdate: () => Promise<void>;
}) {
  const { t, locale } = useTranslation();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const { run } = item;
  const prefix = host.hostId ? `${SSH_SCHEDULE_API}/hosts/${encodeURIComponent(host.hostId)}` : '/api/schedules';
  const base = `${prefix}/${encodeURIComponent(item.taskId)}/runs/${encodeURIComponent(run.id)}`;
  const step = (run.steps?.findIndex(entry => entry.status !== 'ok') ?? -1) + 1;

  async function resume() {
    if (busy) return;
    setBusy('resume'); setError('');
    try {
      const response = await api.post(`${base}/resume`);
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || t('sched.remoteResumeFailed'));
      await onUpdate();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(''); }
  }

  async function download(file: ScheduleArtifact) {
    if (busy) return;
    setBusy(file.id); setError('');
    try {
      const response = await api.get(`${base}/artifacts/${encodeURIComponent(file.id)}`);
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || t('sched.downloadFailed'));
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = file.path.split('/').at(-1) || 'artifact';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(''); }
  }

  return <>
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-secondary text-[var(--td-text-color-secondary)]">
      <span>{host.hostName}</span>
      <time dateTime={new Date(run.startedAt).toISOString()}>{new Date(run.startedAt).toLocaleString(locale)}</time>
      {item.sessionTitle && item.sessionTitle !== item.title && <span>{item.sessionTitle}</span>}
    </p>
    {run.error && <p className="whitespace-pre-wrap">{run.error}</p>}
    {(run.steps?.length ?? 0) > 1 && <ol className="flex list-none flex-wrap gap-x-4 gap-y-1 text-secondary text-[var(--td-text-color-secondary)]">
      {run.steps?.map((entry, index) => <li key={index} data-schedule-step={index + 1} data-status={entry.status}>
        {t('sched.step', { n: index + 1 })} {t(`sched.stepStatus.${entry.status}` as MessageKey)}
      </li>)}
    </ol>}
    {item.artifacts.length > 0 && <div>
      <h3 className="text-secondary font-medium">{t('sched.artifacts')}</h3>
      <ul className="mt-1 flex list-none flex-wrap gap-2">
        {item.artifacts.map(file => <li key={file.id} className="min-w-0 max-w-full">
          <button type="button" title={t('sched.downloadStep', { n: file.step })} className="tc-btn-secondary"
            data-schedule-artifact={file.path} disabled={!!busy} onClick={() => void download(file)}>
            <Download size={14} aria-hidden="true" /><span className="min-w-0">{file.path}</span>
          </button>
        </li>)}
      </ul>
    </div>}
    {error && <p role="alert" className="text-secondary text-[var(--tc-status-danger)]">{error}</p>}
    {!history && run.status === 'error' && <button type="button" data-schedule-resume className="tc-btn-secondary w-fit"
      disabled={!!busy || !!host.error} onClick={() => void resume()}>{busy === 'resume' ? t('sched.resuming') :
        step && (run.steps?.length ?? 0) > 1 ? t('sched.resumeStep', { n: step }) : t('attention.activityRetry')}</button>}
  </>;
}
