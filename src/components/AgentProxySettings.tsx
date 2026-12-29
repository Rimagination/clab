import { useEffect, useId, useRef, useState } from 'react';
import { agentProxyApi, DEFAULT_AGENT_PROXY, type AgentProxySettings as ProxySettings,
  type AgentProxyTestResult, type ProxyAgentId } from '../../shared/agent-proxy';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';

const messages = {
  connected: 'agentProxy.connected',
  'proxy-unreachable': 'agentProxy.proxyUnreachable',
  'google-unreachable': 'agentProxy.googleUnreachable',
  'meta-login-unreachable': 'agentProxy.metaLoginUnreachable',
  'meta-portal-unreachable': 'agentProxy.metaPortalUnreachable',
  'meta-access-denied': 'agentProxy.metaAccessDenied',
  'meta-region-unavailable': 'agentProxy.metaRegionUnavailable',
  'meta-api-unreachable': 'agentProxy.metaApiUnreachable',
  'test-unavailable': 'agentProxy.testUnavailable',
  'invalid-address': 'agentProxy.invalidAddress',
  'invalid-bypass': 'agentProxy.invalidBypass',
  'load-failed': 'agentProxy.loadFailed',
  'save-failed': 'agentProxy.saveFailed',
} as const;

export function AgentProxySettings({ agentId }: { agentId: ProxyAgentId }) {
  const { t } = useTranslation();
  const id = useId();
  const endpoint = agentProxyApi(agentId);
  const [draft, setDraft] = useState<ProxySettings>({ ...DEFAULT_AGENT_PROXY });
  const [loaded, setLoaded] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<keyof typeof messages>();
  const saved = useRef<ProxySettings>({ ...DEFAULT_AGENT_PROXY });
  const writes = useRef(Promise.resolve(true));

  useEffect(() => {
    const controller = new AbortController();
    void api.get(endpoint, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const settings = await response.json() as ProxySettings;
      if (controller.signal.aborted) return;
      saved.current = settings;
      setDraft(settings);
      setLoaded(true);
    }).catch(() => {
      if (!controller.signal.aborted) setMessage('load-failed');
    });
    return () => controller.abort();
  }, [endpoint]);

  const save = (next: ProxySettings) => {
    const request = writes.current.then(async () => {
      const settings = next.mode === 'custom'
        ? { ...next, address: next.address.trim(), bypass: next.bypass.trim() }
        : { ...saved.current, mode: next.mode };
      if (settings.mode === 'custom' && !settings.address) return false;
      if (settings.mode === saved.current.mode && settings.address === saved.current.address && settings.bypass === saved.current.bypass) return true;
      const response = await api.put(endpoint, {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings),
      });
      const result = await response.json();
      if (!response.ok) {
        if (writes.current === request) setMessage(result.error === 'invalid-address' || result.error === 'invalid-bypass' ? result.error : 'save-failed');
        return false;
      }
      saved.current = result as ProxySettings;
      return true;
    }).catch(() => {
      if (writes.current === request) setMessage('save-failed');
      return false;
    });
    writes.current = request;
    return request;
  };

  const edit = (next: ProxySettings) => {
    setDraft(next);
    setMessage(undefined);
  };

  const test = async () => {
    setTesting(true);
    setMessage(undefined);
    try {
      if (!await save(draft)) return;
      const response = await api.post(`${endpoint}/test`, {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: saved.current.address }),
      });
      if (!response.ok) throw new Error();
      const { result } = await response.json() as { result: AgentProxyTestResult };
      setMessage(result);
    } catch {
      setMessage('test-unavailable');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="flex flex-wrap gap-x-3 gap-y-2 px-4 py-3" data-agent-proxy={agentId}>
      <span id={`${id}-label`} className="w-[76px] shrink-0 pt-1.5 text-body text-[var(--td-text-color-secondary)]">
        {t('agentProxy.label')}
      </span>
      <div className="min-w-0 flex-1 basis-40 space-y-2">
        <div className="w-fit max-w-full">
          <EnumSelect<ProxySettings['mode']> labelledBy={`${id}-label`} size="compact" align="start" value={draft.mode} disabled={!loaded || testing}
            options={[
              { value: 'auto', label: t('agentProxy.auto') },
              { value: 'direct', label: t('agentProxy.direct') },
              { value: 'custom', label: t('agentProxy.custom') },
            ]}
            onChange={mode => {
              const next = { ...draft, mode };
              edit(next);
              void save(next);
            }} />
        </div>
        {draft.mode === 'custom' && <>
          <div className="flex flex-wrap items-center gap-2">
            <input className="tc-input min-h-8 min-w-0 max-w-[22rem] flex-1 basis-40 px-2 text-body" type="url" spellCheck={false}
              aria-label={t('agentProxy.address')} placeholder="http://127.0.0.1:7897" maxLength={512}
              value={draft.address} disabled={testing} aria-invalid={message === 'invalid-address' || undefined}
              onChange={event => edit({ ...draft, address: event.target.value })}
              onBlur={() => { if (draft.address.trim()) void save(draft); }}
              onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
            <button type="button" className="tc-btn-secondary whitespace-nowrap" disabled={testing || !draft.address.trim()}
              onClick={() => void test()}>{t(testing ? 'agentProxy.testing' : 'settings.provider.testConnection')}</button>
          </div>
          <SettingDisclosure label={t('agentProxy.advanced')} className="max-w-[22rem] text-secondary">
            <label className="block" htmlFor={`${id}-bypass`}>{t('agentProxy.bypass')}</label>
            <input id={`${id}-bypass`} className="tc-input mt-1 min-h-8 w-full max-w-[22rem] px-2 text-body" type="text" spellCheck={false}
              placeholder=".example.com, 192.168.1.0/24" maxLength={1024} disabled={testing} value={draft.bypass}
              aria-invalid={message === 'invalid-bypass' || undefined}
              onChange={event => edit({ ...draft, bypass: event.target.value })}
              onBlur={() => { if (draft.address.trim()) void save(draft); }}
              onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
            <p className="mt-1">{t('agentProxy.localBypass')}</p>
          </SettingDisclosure>
        </>}
        {message && <p role="status" className="text-secondary" style={{ color: message === 'connected' ? 'var(--tc-status-ok)' : 'var(--td-error-color)' }}>
          {t(message === 'connected' && agentId === 'muse-code' ? 'agentProxy.metaConnected' : messages[message])}
        </p>}
      </div>
    </div>
  );
}
