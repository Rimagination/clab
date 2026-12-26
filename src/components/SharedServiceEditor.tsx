import { useState } from 'react';
import { api } from '../api';
import { useTranslation, t } from '../i18n';
import { sharedProviderProtocols, type ProviderEndpoint, type ProviderSource, type ProviderView } from '../../shared/shared-providers';
import { providerEndpoints, providerPresets } from '../../shared/provider-endpoints';
import { EnumSelect } from './EnumSelect';
import { PRESETS } from './ProviderSettings';
import { SettingDisclosure } from './SettingDisclosure';

export const protocols = {
  gemini: 'Gemini',
  'anthropic-messages': 'Anthropic Messages',
  'openai-chat-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
};

export async function serviceRequest<T>(path: string, method: 'get' | 'put' | 'post' | 'delete' = 'get', body?: unknown): Promise<T> {
  const res = await api[method]('/api/shared-providers' + path, body === undefined ? undefined : {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || t('sharedProvider.failed'));
  return data;
}

type Draft = Omit<ProviderView, 'id'> & { id?: string; source?: string; sourceId?: string };
const presets = [
  ...providerPresets.map(p => ({ key: p.key, label: p.label, route: p.routes[0] })),
  ...PRESETS.filter(p => !providerPresets.some(known => known.key === p.key))
    .map(p => ({ key: p.key, label: p.label ?? p.key, route: {
      protocol: p.dialect === 'gemini' ? 'gemini' as const : 'openai-chat-completions' as const,
      baseUrl: p.baseUrl, authType: 'api-key' as const } })),
];
const initial: Draft = { name: '', baseUrl: '', protocol: 'openai-chat-completions', model: '', authType: 'api-key' };

export function SharedServiceEditor({ item, affected, onCancel, onSaved }: {
  item?: ProviderView | ProviderSource;
  affected: string;
  onCancel: () => void;
  onSaved: (provider: ProviderView) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft>(item ?? initial);
  const [preset, setPreset] = useState(item ? presets.find(p => p.route.baseUrl === item.baseUrl)?.key ?? 'custom' : 'custom');
  const [key, setKey] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState<'loading' | 'saving'>();
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const label = (p: typeof presets[number]) => {
    if (p.key === 'paratera') return t('service.paratera');
    if (p.key === 'ark') return t('service.ark');
    if (p.key === 'bailian-plan') return t('service.bailianPlan');
    const key = PRESETS.find(old => old.key === p.key)?.labelKey;
    return key ? t(key) : p.label;
  };
  const routes = providerEndpoints(draft);
  const automatic = providerEndpoints({ ...draft, endpoints: undefined });
  const allowed = [...automatic, ...(item?.endpoints ?? [])];
  const newAddress = draft.endpoints?.some(r => !allowed.some(a => a.protocol === r.protocol && a.baseUrl === r.baseUrl.trim().replace(/\/+$/, '')));
  const needsKey = !draft.source && (!draft.id || item?.baseUrl !== draft.baseUrl.trim() || newAddress);

  function updateRoute(protocol: ProviderEndpoint['protocol'], value?: ProviderEndpoint) {
    const endpoints = routes.slice(1).filter(r => r.protocol !== protocol);
    if (value) endpoints.push(value);
    resetList();
    setDraft({ ...draft, endpoints });
  }

  function resetList() {
    setModels([]);
    setError('');
    setHint('');
  }
  function selectPreset(id: string) {
    const p = presets.find(x => x.key === id);
    const old = presets.find(x => x.key === preset);
    const name = !draft.name || (old && label(old) === draft.name) ? (p ? label(p) : '') : draft.name;
    setPreset(id);
    setKey('');
    resetList();
    setDraft({ ...initial, name, ...p?.route });
  }

  async function submit(loadModels: boolean) {
    if (busy) return;
    setError(''); setHint('');
    const data = { ...draft, endpoints: draft.endpoints ?? null, name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), key: key.trim(), model: draft.model.trim() };
    if (!data.baseUrl || (!loadModels && (!data.name || !data.model))) return setError(t('sharedProvider.required'));
    if (needsKey && !data.key) return setError(t('sharedProvider.keyRequired'));
    setBusy(loadModels ? 'loading' : 'saving');
    try {
      if (loadModels) {
        const result = await serviceRequest<{ ok: boolean; models: string[]; error?: string }>('/models', 'post', data);
        if (!result.ok) throw new Error(result.error || t('settings.provider.fetchFailed'));
        setModels([...new Set(result.models)]);
        if (!result.models.length) setHint(t('service.noModels'));
      } else {
        const saved = await serviceRequest<ProviderView>(draft.id ? '/' + draft.id : '', draft.id ? 'put' : 'post', data);
        onSaved(saved);
      }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(undefined); }
  }

  return <form data-shared-editor onSubmit={event => { event.preventDefault(); void submit(false); }}>
    <fieldset className="ms-editor" disabled={!!busy}>
      <h3 className="tc-section-title">{t(draft.id ? 'sharedProvider.editTitle' : 'service.add')}</h3>
      {!draft.id && <p className="tc-hint">{t('service.sharedHint')}</p>}
      {affected && <p className="tc-hint">{t('service.bindingNotice', { names: affected })}</p>}
      {!item && <div className="ms-field">
        <span>{t('service.preset')}</span>
        <EnumSelect size="field" label={t('service.preset')} value={preset} disabled={!!busy} onChange={selectPreset}
          options={[...presets.map(p => ({ value: p.key, label: label(p) })), { value: 'custom', label: t('service.custom') }]} />
      </div>}
      <label className="ms-field">{t('sharedProvider.name')}
        <input className="tc-input" name="serviceName" maxLength={80} value={draft.name} placeholder={t('sharedProvider.namePlaceholder')}
          onChange={e => setDraft({ ...draft, name: e.target.value })} />
      </label>
      {routes.length > 1 && <span className="ms-sub" data-auto-routes>{t('service.autoProtocols')} {routes.map(r => protocols[r.protocol]).join(' / ')}</span>}
      <SettingDisclosure key={preset} className="clab-setting-surface" label={t('service.options')} open={preset === 'custom' || undefined}>
        <div className="ms-editor">
          <label className="ms-field">{t('sharedProvider.baseUrl')}
            <input className="tc-input" name="baseUrl" readOnly={!!draft.source} value={draft.baseUrl}
              placeholder={t('sharedProvider.baseUrlPlaceholder')}
              onChange={e => { resetList(); setKey(''); setDraft({ ...draft, baseUrl: e.target.value }); }} />
          </label>
          <div className="ms-field">
            <span>{t('sharedProvider.protocol')}</span>
            <EnumSelect label={t('sharedProvider.protocol')} size="field" disabled={!!busy || !!draft.source}
              value={draft.protocol} onChange={protocol => {
                resetList();
                const next = routes.find(r => r.protocol === protocol);
                setDraft({ ...draft, ...(next ?? { protocol, authType: 'api-key' as const }),
                  endpoints: draft.endpoints ? routes.filter(r => r.protocol !== protocol) : undefined });
              }}
              options={sharedProviderProtocols.map(value => ({ value, label: protocols[value] }))} />
          </div>
          {draft.protocol === 'anthropic-messages' && <div className="ms-field">
            <span>{t('service.auth')}</span>
            <EnumSelect<Draft['authType']> label={t('service.auth')} size="field" disabled={!!busy || !!draft.source}
              value={draft.authType} onChange={authType => { resetList(); setDraft({ ...draft, authType }); }}
              options={[{ value: 'api-key', label: 'x-api-key' }, { value: 'bearer', label: 'Bearer token' }]} />
          </div>}
          {!draft.source && <>
            <div className="ms-between">
              <strong>{t('service.otherProtocols')}</strong>
              {draft.endpoints && <button type="button" className="tc-btn-secondary" onClick={() => {
                resetList(); setDraft({ ...draft, endpoints: undefined });
              }}>{t('service.restoreRoutes')}</button>}
            </div>
            <p className="tc-hint">{t('service.sameOrigin')}</p>
            {sharedProviderProtocols.filter(protocol => protocol !== draft.protocol).map(protocol => {
              const route = routes.find(r => r.protocol === protocol);
              const suggested = automatic.find(r => r.protocol === protocol);
              return <div className="ms-field" key={protocol} data-extra-route={protocol}>
                <label className="ms-inline">
                  <input type="checkbox" checked={!!route} onChange={e => updateRoute(protocol,
                    e.target.checked ? suggested ?? { protocol, baseUrl: '', authType: 'api-key' } : undefined)} />
                  {protocols[protocol]}
                </label>
                {route && <>
                  <input className="tc-input" aria-label={protocols[protocol] + ' Base URL'} placeholder={t('sharedProvider.baseUrlPlaceholder')}
                    value={route.baseUrl} onChange={e => updateRoute(protocol, { ...route, baseUrl: e.target.value })} />
                  {protocol === 'anthropic-messages' && <EnumSelect<ProviderEndpoint['authType']> size="field"
                    label={t('service.auth')} value={route.authType} disabled={!!busy}
                    onChange={authType => updateRoute(protocol, { ...route, authType })}
                    options={[{ value: 'api-key', label: 'x-api-key' }, { value: 'bearer', label: 'Bearer token' }]} />}
                </>}
              </div>;
            })}
          </>}
        </div>
      </SettingDisclosure>
      {draft.source ? <p className="tc-hint">{t('service.importKey')}</p> :
        <label className="ms-field">API Key
          <input className="tc-input" type="password" autoComplete="new-password" value={key}
            placeholder={t(needsKey ? 'sharedProvider.keyPlaceholder' : 'sharedProvider.keepKey')}
            onChange={e => { resetList(); setKey(e.target.value); }} />
        </label>}
      <div className="ms-field">
        <div className="ms-between"><label htmlFor="shared-model-id">{t('sharedProvider.modelId')}</label>
          <button type="button" className="tc-btn-secondary" data-service-models onClick={() => void submit(true)}>
            {t(busy === 'loading' ? 'settings.provider.loading' : 'service.loadModels')}
          </button>
        </div>
        {models.length > 0 && <EnumSelect size="field" label={t('service.loadModels')} disabled={!!busy}
          value={models.includes(draft.model) ? draft.model : ''}
          onChange={model => setDraft({ ...draft, model })}
          options={[{ value: '', label: t('service.manual') }, ...models.map(value => ({ value, label: value }))]} />}
        {!models.includes(draft.model) && <input id="shared-model-id" className="tc-input" maxLength={256} value={draft.model} placeholder={t('sharedProvider.modelIdPlaceholder')}
          onChange={e => setDraft({ ...draft, model: e.target.value })} />}
        {!models.length && <span className="tc-hint">{hint || t('service.modelHint')}</span>}
      </div>
      {error && <p role="alert" className="ms-danger">{error}</p>}
      <div className="ms-actions">
        <button className="tc-btn-secondary" type="button" onClick={onCancel}>{t('settings.common.cancel')}</button>
        <button className="tc-btn-brand" type="submit" data-service-save>{t(draft.id ? 'sharedProvider.save' : 'service.saveNext')}</button>
      </div>
    </fieldset>
  </form>;
}
