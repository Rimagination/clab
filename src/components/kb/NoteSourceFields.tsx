import { useEffect, useRef, useState } from 'react';
import { feishuAppId, type FeishuAuthIssue, type FeishuCredentials, type FeishuSetupIssue } from '../../../shared/knowledge-notes';
import { useTranslation } from '../../i18n';
import { notesBridge } from '../../workspace';
import { fetchFeishuStatus, fetchOneNoteSections } from './kbApi';

export function OneNoteSections({ selected, onChoose }: {
  selected: string; onChoose: (id: string, name: string) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [sections, setSections] = useState<{ id: string; name: string }[]>([]);
  const [hint, setHint] = useState('');
  async function load() {
    setBusy(true);
    setHint('');
    try {
      const result = await fetchOneNoteSections();
      setSections(result.sections);
      if (!result.sections.length) setHint(t('settings.kb.onenote.empty'));
    } catch { setHint(t('settings.kb.onenote.empty')); }
    finally { setBusy(false); }
  }
  return <>
    <div className="kb-inline-actions">
      <button type="button" className="tc-btn-secondary" disabled={busy} onClick={load}>
        {t(busy ? 'settings.kb.rag.checking' : 'settings.kb.onenote.list')}
      </button>
    </div>
    {hint && <p role="status" className="kb-section-desc">{hint}</p>}
    {sections.length > 0 && <div className="kb-notebook-sections">
      {sections.map(section => <label key={section.id}>
        <input type="radio" name="section" checked={selected === section.id} disabled={busy}
          onChange={() => onChoose(section.id, section.name)} />
        <span>{section.name}</span>
      </label>)}
    </div>}
  </>;
}

export function FeishuAccess({ onAddDocument }: { onAddDocument: () => void }) {
  const { t } = useTranslation();
  const [access, setAccess] = useState<Awaited<ReturnType<typeof fetchFeishuStatus>>>();
  const [issue, setIssue] = useState<FeishuAuthIssue | FeishuSetupIssue>();
  const [busy, setBusy] = useState<'check' | 'save' | 'authorize'>();
  const [appId, setAppId] = useState<string>();
  const bridge = notesBridge();
  const state = access?.state;

  async function editCredentials() {
    if (!bridge) return;
    setBusy('check');
    setIssue(undefined);
    try {
      const profile = await bridge('profile');
      if (!profile) setIssue('profile');
      else if ('error' in profile) setIssue(profile.error);
      else setAppId(profile.appId);
    } catch { setIssue('profile'); }
    finally { setBusy(undefined); }
  }

  async function check() {
    setBusy('check');
    setIssue(undefined);
    setAppId(undefined);
    try {
      const latest = await fetchFeishuStatus();
      setAccess(latest);
      if (latest.state === 'setup') await editCredentials();
    } catch { setAccess(undefined); setIssue('failed'); }
    finally { setBusy(undefined); }
  }
  useEffect(() => { void check(); }, []);

  async function authorize(credentials?: FeishuCredentials) {
    if (!bridge || busy) return;
    setIssue(undefined);
    try {
      if (credentials) {
        setBusy('save');
        const saved = await bridge('configure', credentials);
        if (saved !== true) {
          setIssue(saved ? saved.error : 'saveFailed');
          return;
        }
        setAppId(undefined);
        setAccess(prev => prev && { ...prev, state: 'login' });
      }
      setBusy('authorize');
      const result = await bridge('authorize');
      if (result && typeof result === 'object') {
        if (result.error === 'setup') {
          setAccess(prev => prev && { ...prev, state: 'setup' });
          await editCredentials();
          setIssue(prev => prev ?? 'invalidCredentials');
        } else {
          setIssue(result.error);
        }
        return;
      }
      await check();
      if (!result) setIssue('failed');
    } catch { setIssue('failed'); }
    finally { setBusy(undefined); }
  }

  const ready = state === 'ready';
  const editing = appId !== undefined;
  return <div data-feishu-access className="kb-binding-fields" aria-busy={!!busy}>
    {(state || busy) && <p className="kb-section-desc" role="status">
      {access?.desktop && t('settings.kb.feishu.desktop')}
      {busy === 'authorize' ? t('settings.kb.feishu.wait') : busy === 'save' ? t('settings.kb.feishu.saving')
        : busy || !state ? t('settings.kb.rag.checking') : t(`settings.kb.feishu.${state}`)}
    </p>}
    {issue && <p className="kb-feedback is-error" role="alert">{t(`settings.kb.feishu.${issue}`)}</p>}
    {editing && <FeishuApplication appId={appId} busy={!!busy} onSave={authorize} />}
    {!bridge && (state === 'setup' || state === 'login') &&
      <p className="kb-section-desc">{t('settings.kb.feishu.desktopOnly')}</p>}
    <div className="kb-inline-actions">
      {ready && !editing && <button type="button" className="tc-btn-brand" disabled={!!busy} onClick={onAddDocument}>
        {t('settings.kb.feishu.addDocument')}
      </button>}
      {bridge && !editing && (state === 'login' || ready) &&
        <button type="button" className={ready ? 'tc-btn-secondary' : 'tc-btn-brand'} disabled={!!busy} onClick={() => void authorize()}>
          {t(ready ? 'settings.kb.feishu.reauthorize' : 'settings.kb.feishu.authorize')}
        </button>}
      {bridge && !editing && state === 'login' &&
        <button type="button" className="kb-link" disabled={!!busy} onClick={editCredentials}>
          {t('settings.kb.feishu.edit')}
        </button>}
      {state === 'missing' && <a className="kb-link" target="_blank" rel="noopener noreferrer"
        href="https://github.com/larksuite/cli">{t('settings.kb.feishu.install')}</a>}
      {(state || issue) && <button type="button" className="kb-link" disabled={!!busy} onClick={check}>
        {t(editing && state === 'login' ? 'settings.kb.cancel' : 'settings.kb.feishu.recheck')}
      </button>}
    </div>
  </div>;
}

function FeishuApplication({ appId, busy, onSave }: {
  appId: string; busy: boolean; onSave: (credentials: FeishuCredentials) => void;
}) {
  const { t } = useTranslation();
  const id = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);

  return <form className="kb-feishu-application" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (busy || !secret.current) return;
    const value = id.current?.value.trim() ?? '';
    const appSecret = secret.current.value.trim();
    if (!feishuAppId.test(value) || !appSecret || /\s/.test(appSecret)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    secret.current.value = '';
    onSave({ appId: value, appSecret });
  }}>
    <label>App ID
      <input ref={id} required className="kb-input" placeholder="cli_…" defaultValue={appId}
        readOnly={!!appId} disabled={busy} autoComplete="off" spellCheck={false} />
    </label>
    <label>App Secret
      <input ref={secret} required className="kb-input" type="password" autoComplete="new-password"
        maxLength={512} disabled={busy} placeholder={t('settings.kb.feishu.secret')} />
    </label>
    {invalid && <p role="alert" className="kb-feedback is-error">{t('settings.kb.feishu.invalidCredentials')}</p>}
    <p className="kb-section-desc">{t('settings.kb.feishu.configure')}</p>
    <div className="kb-inline-actions">
      <button type="submit" className="tc-btn-brand" disabled={busy}>{t('settings.kb.feishu.save')}</button>
      <a className="kb-link" target="_blank" rel="noopener noreferrer"
        href="https://open.feishu.cn/app">{t('settings.kb.feishu.console')}</a>
    </div>
  </form>;
}
