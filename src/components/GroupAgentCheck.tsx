import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ProviderFailure } from '../../shared/turn-provider-receipt';
import { api } from '../api';
import { useTranslation, type MessageKey } from '../i18n';
import { agentStatusViewOf, type RegisteredAgent } from '../types';

type Snapshot = {
  agent: RegisteredAgent;
  lastCall: { ended: number; status: string; failure?: ProviderFailure['kind'] } | null;
};

export function GroupAgentCheck({ agentId, agent, onReprobe, canReprobe = true, preferAgent = false }: {
  agentId: string;
  agent?: RegisteredAgent;
  onReprobe?: (agentId: string) => unknown | Promise<unknown>;
  canReprobe?: boolean;
  preferAgent?: boolean;
}) {
  const { t, locale } = useTranslation();
  const endpoint = `/api/agents/${encodeURIComponent(agentId)}`;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api.get(`${endpoint}?lastCall=1`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const result = await response.json() as Snapshot;
      if (!controller.signal.aborted) setSnapshot(result);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [endpoint, agent?.status.probedAt]);

  async function recheck() {
    setChecking(true);
    setFailed(false);
    try {
      if (onReprobe) {
        const outcome = await onReprobe(agentId);
        if (outcome === null) throw new Error();
      } else {
        const probe = await api.post(`${endpoint}/probe`, {});
        if (!probe.ok) throw new Error();
      }
      const next = await api.get(`${endpoint}?lastCall=1`);
      if (!next.ok) throw new Error();
      setSnapshot(await next.json() as Snapshot);
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  }

  const current = preferAgent ? (agent ?? snapshot?.agent) : (snapshot?.agent ?? agent);
  const name = current?.name ?? agentId;
  const view = current && agentStatusViewOf(current);
  const last = snapshot?.lastCall;
  return <section className="grid gap-2 text-body" data-group-agent-check={agentId} aria-label={t('chat.groupCheck.title', { name })}>
    <dl className="m-0 grid gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <dt className="text-[var(--td-text-color-secondary)]">{t('chat.groupCheck.connection')}</dt>
        <dd className="m-0" data-group-check-connection>
          {view ? t((view.labelKey ?? `status.${view.key}`) as MessageKey) : t('chat.groupCheck.unknown')}
        </dd>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-3">
        <dt className="text-[var(--td-text-color-secondary)]">{t('chat.groupCheck.latest')}</dt>
        <dd className="m-0 flex flex-wrap items-baseline gap-x-2" data-group-check-last>
          {last ? <>
            <span>{last.failure && last.failure !== 'unknown' ? t(`chat.receipt.failure.${last.failure}`)
              : t(last.status === 'ok' ? 'insights.usage.success' : ['aborted', 'interrupted', 'stopped'].includes(last.status)
                ? 'insights.usage.interrupted' : 'insights.usage.error')}</span>
            <time className="text-secondary text-[var(--td-text-color-secondary)]" dateTime={new Date(last.ended).toISOString()}>
              {new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(last.ended)}
            </time>
          </> : snapshot ? t('chat.groupCheck.noCall') : t('chat.groupCheck.unknown')}
        </dd>
      </div>
    </dl>
    {canReprobe && (
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="tc-btn-secondary" disabled={checking} data-group-check-recheck onClick={() => void recheck()}>
          <RefreshCw size={14} aria-hidden="true" />{t(checking ? 'chat.groupCheck.checking' : 'chat.groupCheck.recheck', { name })}
        </button>
      </div>
    )}
    {failed && <p className="m-0 text-secondary text-[var(--td-error-color)]" role="status">{t('chat.error.reprobeFailed')}</p>}
  </section>;
}
