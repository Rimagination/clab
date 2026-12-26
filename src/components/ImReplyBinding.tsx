import { useEffect, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { api } from '../api';
import { copyText } from '../clipboard';
import { useTranslation } from '../i18n';
import { GroupSettingDisclosure } from './GroupSettingDisclosure';

type BindingTarget = { owner: 'session' | 'task'; id: string };

export function ImReplyBinding({ owner, id, expanded = false, label }: BindingTarget & { expanded?: boolean; label?: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(expanded);
  const content = open && <WebhookBinding owner={owner} id={id} />;
  if (expanded) return <div className="group-setting-content">{content}</div>;
  return <GroupSettingDisclosure icon={MessageSquare} label={label ?? t('imBinding.title')} open={open} onToggle={setOpen}>
    {content}
  </GroupSettingDisclosure>;
}

function WebhookBinding({ owner, id }: BindingTarget) {
  const { t } = useTranslation();
  const [binding, setBinding] = useState<string | null>();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<'rotate' | 'remove'>();
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const endpoint = binding ? `/api/im/replies/${binding}` : '';

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api.get(`/api/im/bindings?owner=${owner}&id=${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(t('imBinding.readFailed'));
        const result = await response.json();
        if (!controller.signal.aborted) setBinding(result.id);
      }).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [owner, id, attempt]);

  async function change(remove: boolean) {
    if (busy || binding === undefined) return;
    setPending(undefined);
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const response = remove
        ? await api.delete(`/api/im/bindings/${binding}`)
        : await api.post('/api/im/bindings', {
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner, id }),
          });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || t('imBinding.saveFailed'));
      setBinding(data.id ?? null);
      setToken(data.token ?? '');
      setFeedback(remove ? t('imBinding.revoked') : t('imBinding.newKey'));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-2">
    <p>{t(owner === 'task' ? 'imBinding.helpTask' : 'imBinding.helpChat')}</p>
    {binding === undefined && !error && <p role="status">{t('imBinding.loading')}</p>}
    {binding && <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 break-all">{endpoint}</code>
        <button type="button" className="tc-btn-secondary" onClick={() => void copyText(endpoint).then(ok => {
          setFeedback(ok ? t('imBinding.copiedPath') : t('chat.review.editor.copyFailed'));
        })}>{t('imBinding.copyPath')}</button>
      </div>
      <details>
        <summary className="cursor-pointer">{t('imBinding.apiUsage')}</summary>
        <p className="mt-1">{t(owner === 'task' ? 'imBinding.apiHelpTask' : 'imBinding.apiHelpChat')}</p>
      </details>
      {token && <button type="button" className="tc-btn-secondary" onClick={() => void copyText(token).then(ok => {
        setFeedback(ok ? t('imBinding.copiedKey') : t('chat.review.editor.copyFailed'));
      })}>{t('imBinding.copyKey')}</button>}
    </div>}
    {pending ? <div className="space-y-2" role="group" aria-label={t('imBinding.confirmChange')}>
      <p>{pending === 'remove' ? t('imBinding.revokeHint') : t('imBinding.rotateHint')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="tc-btn-secondary" onClick={() => setPending(undefined)}>{t('settings.common.cancel')}</button>
        <button type="button" className="tc-btn-brand" onClick={() => void change(pending === 'remove')}>
          {pending === 'remove' ? t('imBinding.confirmRevoke') : t('imBinding.confirmRotate')}
        </button>
      </div>
    </div> : <div className="flex flex-wrap gap-2">
      {binding !== undefined && <button type="button" className="tc-btn-secondary" disabled={busy}
        onClick={() => binding ? setPending('rotate') : void change(false)}>{binding ? t('imBinding.rotate') : t('imBinding.create')}</button>}
      {binding && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setPending('remove')}>{t('imBinding.revoke')}</button>}
      {binding === undefined && error && <button type="button" className="tc-btn-secondary" onClick={() => setAttempt(value => value + 1)}>{t('attention.activityRetry')}</button>}
    </div>}
    {busy && <p role="status">{t('imBinding.saving')}</p>}
    {error && <p role="alert" className="text-[var(--tc-status-danger)]">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}
