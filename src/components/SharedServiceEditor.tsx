import { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { api } from '../api';
import { useTranslation, t } from '../i18n';
import { acceptsProvider, modelSelection, sharedProviderProtocols, type ProviderEndpoint, type ProviderSource, type ProviderView, type SharedAgent } from '../../shared/shared-providers';
import { providerEndpoints } from '../../shared/provider-endpoints';
import { EnumSelect } from './EnumSelect';
import { planHint, type ServiceBrand, type ServiceMethod } from '../serviceCatalog';
import { SettingDisclosure } from './SettingDisclosure';
import { ServiceModelChoices } from './ServiceModelChoices';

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

type Draft = Omit<ProviderView, 'id'> & { id?: string; source?: string; sourceId?: string; needsKey?: boolean };
const initial: Draft = { name: '', baseUrl: '', protocol: 'openai-chat-completions', model: '', authType: 'api-key' };

export function SharedServiceEditor({ item, brand, method, onBusy, affected, onCancel, onSaved, forAgent }: {
  forAgent?: SharedAgent;
  item?: ProviderView | ProviderSource;
  brand?: ServiceBrand;
  method?: ServiceMethod;
  onBusy?: (busy: boolean) => void;
  affected: string;
  onCancel: () => void;
  onSaved: (provider: ProviderView) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft>(() => {
    if (item || !brand || !method) return item ?? { ...initial,
      protocol: forAgent === 'codex' ? 'openai-responses' : forAgent === 'claude' ? 'anthropic-messages' : initial.protocol };
    const name = method.plan ? brand.name + ' ' + method.label : brand.name;
    return { ...initial, name, ...(method.routes[0] ?? { baseUrl: method.template ?? '' }) };
  });
  const [key, setKey] = useState('');
  const balance = draft.balanceQuery ?? { path: '', field: '', currency: 'CNY' as const };
  const [models, setModels] = useState<string[]>([]);
  const [added, setAdded] = useState<string[]>(item && !('id' in item) ? item.savedModels ?? [] : []);
  const choices = [...new Set([draft.model.trim(), ...added].filter(Boolean))];
  const [busy, setBusy] = useState<'loading' | 'saving'>();
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const preset = method?.routes.some(r => r.baseUrl === draft.baseUrl && r.protocol === draft.protocol);
  const local = preset && method?.key === 'ollama';
  const inferred = providerEndpoints({ ...draft, endpoints: undefined });
  const suggestedRoutes = preset ? method?.routes.filter(r => r.protocol !== draft.protocol) : undefined;
  const automatic = suggestedRoutes ? [inferred[0], ...suggestedRoutes] : inferred;
  const routes = draft.endpoints ? providerEndpoints(draft) : automatic;
  const allowed = [...automatic, ...(item?.endpoints ?? [])];
  const newAddress = draft.endpoints?.some(r => !allowed.some(a => a.protocol === r.protocol && a.baseUrl === r.baseUrl.trim().replace(/\/+$/, '')));
  const needsKey = draft.source ? !!draft.needsKey : !draft.id || item?.baseUrl !== draft.baseUrl.trim() || newAddress;

  function updateRoute(protocol: ProviderEndpoint['protocol'], value?: ProviderEndpoint) {
    const endpoints = routes.slice(1).filter(r => r.protocol !== protocol);
    if (value) endpoints.push(value);
    resetList();
    setDraft({ ...draft, endpoints });
  }

  function resetList() {
    setModels([]);
    setAdded([]);
    setError('');
    setHint('');
  }

  async function submit(loadModels: boolean) {
    if (busy) return;
    setError(''); setHint('');
    const data = { ...draft, endpoints: draft.endpoints ?? suggestedRoutes ?? null,
      name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), key: local ? 'ollama' : key.trim(), model: undefined };
    if (/[{}]/.test(data.baseUrl)) return setError(t('service.templateRequired'));
    if (!data.baseUrl || (!loadModels && !data.name)) return setError(t('sharedProvider.required'));
    if (needsKey && !data.key) return setError(t('sharedProvider.keyRequired'));
    if (forAgent && !loadModels && !choices.length) return setError(t('login.api.model'));
    if (forAgent && !routes.some(route => acceptsProvider(forAgent, route.protocol, route.authType))) {
      return setError(t('login.api.incompatible'));
    }
    setBusy(loadModels ? 'loading' : 'saving');
    onBusy?.(true);
    try {
      if (loadModels) {
        const result = await serviceRequest<{ ok: boolean; models: string[]; error?: string }>('/models', 'post', data);
        if (!result.ok) throw new Error(result.error || t('settings.provider.fetchFailed'));
        setModels([...new Set(result.models)]);
        if (!result.models.length) setHint(t('service.noModels'));
      } else {
        const saved = await serviceRequest<ProviderView>(draft.id ? '/' + draft.id : '', draft.id ? 'put' : 'post', {
          ...data, addModels: draft.id ? [] : choices,
          previous: item && 'id' in item ? modelSelection(item) : undefined,
        });
        onSaved(saved);
      }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(undefined); onBusy?.(false); }
  }

  const quickCustom = forAgent && !item && (!method || method.template);
  const address = <label className="ms-field">{t(forAgent ? 'login.api.address' : 'sharedProvider.baseUrl')}
    <input className="tc-input" name="baseUrl" readOnly={!!draft.source} value={draft.baseUrl}
      placeholder={t('sharedProvider.baseUrlPlaceholder')}
      onChange={e => { resetList(); setKey(''); setDraft({ ...draft, baseUrl: e.target.value, balanceQuery: undefined,
        endpoints: method ? undefined : draft.endpoints }); }} />
  </label>;
  const credential = draft.source && !needsKey ? <p className="tc-hint">{t('service.importKey')}</p> : !local &&
    <label className="ms-field">{preset && method?.plan ? t('service.planKey', { plan: method.plan }) : t('service.apiKeyMethod')}
      <input className="tc-input" type="password" autoComplete="new-password" value={key}
        placeholder={t(needsKey ? 'sharedProvider.keyPlaceholder' : 'sharedProvider.keepKey')}
        onChange={e => { if (draft.source) setModels([]); else resetList(); setKey(e.target.value); }} />
    </label>;
  return <form data-shared-editor onSubmit={event => { event.preventDefault(); void submit(false); }}>
    <fieldset className="ms-editor" disabled={!!busy}>
      {item && <h3 className="tc-section-title">{t(draft.id ? 'sharedProvider.editTitle' : draft.source ? 'service.importReview' : 'service.add')}</h3>}
      {method && (preset || method.template) ? <div className="ms-between ms-connection">
        <span className="tc-hint ms-grow">{method.template ? t('service.templateHint') : local ? t('service.localHint') : method.plan
          ? planHint(method, t) : t(forAgent ? 'login.api.keyHint' : 'service.keyHint', { name: brand?.name ?? '' })}</span>
        {method.docs && <a className="ms-inline" target="_blank" rel="noopener noreferrer" href={method.docs}>
          {t('service.instructions')}<ArrowUpRight size={14} aria-hidden="true" />
        </a>}
      </div> : draft.source ? <p className="tc-hint" data-import-summary>{draft.baseUrl} {protocols[draft.protocol]}</p>
        : !draft.id && <p className="tc-hint">{forAgent ? t('login.api.customHint', { protocol: protocols[draft.protocol] }) : t('service.sharedHint')}</p>}
      {affected && <p className="tc-hint">{t('service.bindingNotice', { names: affected })}</p>}
      <label className="ms-field">{t('sharedProvider.name')}
        <input className="tc-input" name="serviceName" maxLength={80} value={draft.name} placeholder={t(forAgent ? 'sharedProvider.name' : 'sharedProvider.namePlaceholder')}
          onChange={e => setDraft({ ...draft, name: e.target.value })} />
      </label>
      {quickCustom && address}
      {(forAgent || (method && !method.template)) && credential}
      <SettingDisclosure className="clab-setting-surface" label={t('service.options')} open={(!forAgent && (!method || !!method.template) && !item) || undefined}
        hint={method ? routes[0].baseUrl : undefined}>
        <div className="ms-editor">
          {routes.length > 1 && <span className="ms-sub" data-auto-routes>{t('service.autoProtocols')} {routes.map(r => protocols[r.protocol]).join(' / ')}</span>}
          {!quickCustom && address}
          <div className="ms-field">
            <span>{t('sharedProvider.protocol')}</span>
            <EnumSelect label={t('sharedProvider.protocol')} size="field" disabled={!!busy || !!draft.source}
              value={draft.protocol} onChange={protocol => {
                resetList();
                const next = routes.find(r => r.protocol === protocol);
                setDraft({ ...draft, ...(next ?? { protocol, authType: 'api-key' as const }),
                  endpoints: draft.endpoints || (method && next) ? routes.filter(r => r.protocol !== protocol) : undefined });
              }}
              options={sharedProviderProtocols.map(value => ({ value, label: protocols[value] }))} />
          </div>
          {!local && /^https:\/\//i.test(draft.baseUrl) && <SettingDisclosure label={t('service.balanceQuery')}
              hint={balance.path || t('service.balanceHint')} className="clab-setting-surface">
            <div className="ms-editor">
              <label className="ms-field">{t('service.balancePath')}
                <input className="tc-input" value={balance.path} placeholder="/api/balance" maxLength={180}
                  onChange={e => setDraft({ ...draft, balanceQuery: { ...balance, path:e.target.value.trim() } })} />
              </label>
              <label className="ms-field">{t('service.balanceField')}
                <input className="tc-input" value={balance.field} placeholder="data.balance" maxLength={160}
                  onChange={e => setDraft({ ...draft, balanceQuery: { ...balance, field:e.target.value.trim() } })} />
              </label>
              <EnumSelect<'CNY' | 'USD'> label={t('service.currency')} size="field" value={balance.currency}
                onChange={currency => setDraft({...draft, balanceQuery: {...balance,currency}})}
                options={[{value:'CNY',label:'CNY'},{value:'USD',label:'USD'}]} />
              <p className="tc-hint">{t('service.balanceHint')}</p>
            </div>
          </SettingDisclosure>}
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
      {!forAgent && (!method || method.template) && credential}
      {!draft.id && <div className="ms-field">
        <div className="ms-between"><label htmlFor="shared-model-id">{t(forAgent ? 'settings.provider.modelsLabel' : 'service.manual')}</label>
          <button type="button" className="tc-btn-secondary" data-service-models onClick={() => void submit(true)}>
            {t(busy === 'loading' ? 'settings.provider.loading' : 'service.loadModels')}
          </button>
        </div>
        <input id="shared-model-id" className="tc-input" maxLength={256} value={draft.model}
          placeholder={t(forAgent ? 'login.api.model' : 'service.modelHint')}
          onChange={e => setDraft({ ...draft, model: e.target.value })} />
        {models.length > 0 && <>
          <span className="tc-hint">{t('service.multiSelect')}</span>
          <ServiceModelChoices models={models} existing={draft.model.trim() ? [draft.model.trim()] : []}
            selected={added} setSelected={ids => {
              setError('');
              setAdded(ids);
            }} />
        </>}
        {!!added.length && <span className="tc-hint ms-grow">{t('service.selectedModels', { names: added.join(', ') })}</span>}
        {!models.length && hint && <span className="tc-hint">{hint}</span>}
      </div>}
      {error && <p role="alert" className="ms-danger">{error}</p>}
      <div className="ms-actions">
        <button className="tc-btn-secondary" type="button" onClick={onCancel}>{t('settings.common.cancel')}</button>
        <button className="tc-btn-brand" type="submit" data-service-save>{t(draft.id ? 'sharedProvider.save' : forAgent ? 'login.api.next' : 'service.saveNext')}</button>
      </div>
    </fieldset>
  </form>;
}
