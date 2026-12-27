import { useEffect, useState } from 'react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';

type Kind = 'direct' | 'group';
interface SessionList {
  targets: Record<Kind, string>;
  sessions: { id: string; title: string; busy: boolean }[];
}
const endpoint = '/api/agents/mimo-desktop/sessions';

export function MiMoDesktopSessions({ revision }: { revision: number }) {
  const { t } = useTranslation();
  const [data, setData] = useState<SessionList>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    api.get(endpoint, { signal: controller.signal, cache: 'no-store' })
      .then(async res => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error);
        if (!controller.signal.aborted) setData(body);
      })
      .catch(err => { if (!controller.signal.aborted) { setData(undefined); setError(err.message); } })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [revision]);

  async function select(kind: Kind, id: string) {
    setBusy(true);
    setError('');
    try {
      const res = await api.post(endpoint, {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, id }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      setData(body);
      window.dispatchEvent(new Event('clab:agent-runtime-settled'));
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  const sessions = data?.sessions ?? [];
  return (
    <div className="min-w-0 space-y-2 px-4 py-3" data-mimo-sessions aria-busy={busy}>
      {(['direct', 'group'] as const).map(kind => {
        const id = data?.targets[kind] ?? '';
        const other = data?.targets[kind === 'direct' ? 'group' : 'direct'];
        const label = t(kind === 'group' ? 'mimo.group' : 'mimo.direct');
        const missing = id && !sessions.some(s => s.id === id);
        return (
          <div key={kind} className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-body text-[var(--td-text-color-secondary)]">{label}</span>
            <div className="w-72 min-w-0 max-w-full sm:max-w-[62%]">
              <EnumSelect label={label} value={id} size="field" disabled={busy || !data}
                triggerAttrs={{ 'data-mimo-target': kind }}
                options={[
                  { value: '', label: t('mimo.choose') },
                  ...(missing ? [{ value: id, label: t('mimo.unavailable'), disabled: true }] : []),
                  ...sessions.map(s => {
                    const duplicate = !s.title || sessions.some(x => x.title === s.title && x.id !== s.id);
                    const title = duplicate ? (s.title || 'MiMo') + ' (' + s.id.slice(-6) + ')' : s.title;
                    return { value: s.id, label: title, disabled: s.id === other };
                  }),
                ]}
                onChange={next => void select(kind, next)} />
            </div>
          </div>
        );
      })}
      <p className="text-secondary leading-5 text-[var(--td-text-color-secondary)]">{t('mimo.hint')}</p>
      {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
    </div>
  );
}
