import { useEffect, useMemo, useState } from 'react';
import { Plus, ScanSearch } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { acceptsProvider, activeModels, modelSelection, sharedProviderAgents, soleModel,
  type ProviderDiscovery, type ProviderSource, type ProviderSettings, type ProviderView, type SharedAgent } from '../../shared/shared-providers';
import { endpointForAgent } from '../../shared/provider-endpoints';
import type { RegisteredAgent } from '../types';
import { useTranslation } from '../i18n';
import { discoveredService, serviceCatalog } from '../serviceCatalog';
import { emitSharedModelsChanged } from '../lib/credentialEvents';
import { useOverflowY } from '../hooks/useOverflowY';
import { AgentCredentialEditor } from './AgentCredentialEditor';
import { AgentAvatar } from './AgentAvatar';
import { FeatureDialog } from './FeatureDialog';
import { SharedServiceEditor, serviceRequest } from './SharedServiceEditor';
import { ServicePicker } from './ServicePicker';
import { EnumSelect } from './EnumSelect';
import './model-services.css';

type Mode = 'official' | 'compatible';
const official: Partial<Record<SharedAgent, string>> = {
  codex: 'openai', claude: 'anthropic', zcode: 'zhipu', 'deepseek-harness': 'deepseek',
};
const nativeServices: Partial<Record<string, string>> = {
  gemini: 'Gemini API', 'muse-code': 'Meta API', 'glm-acp-agent': 'GLM Coding Plan',
};

export function AgentApiAccess({ agent, onSaved }: { agent: RegisteredAgent; onSaved?: () => void }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<Mode>();
  const scroll = useOverflowY<HTMLDivElement>();
  const id = Object.prototype.hasOwnProperty.call(sharedProviderAgents, agent.id) ? agent.id as SharedAgent : undefined;
  const brand = useMemo(() => id && official[id] ? serviceCatalog(t).find(p => p.id === official[id]) : undefined, [id, t]);
  if (agent.custom || (!id && !agent.apiAccess)) return null;
  const close = () => setMode(undefined);
  const saved = () => { close(); onSaved?.(); };
  const service = brand ? brand.name + ' API' : nativeServices[agent.id] ?? t('service.apiKeyMethod');
  const title = t('login.api.configure', { agent: agent.name, service: mode === 'official' ? service : t('login.api.compatible') });
  return <div className="contents" data-agent-api-access>
    {(id ? !!brand : agent.id !== 'codebuddy-code') &&
      <button type="button" className="tc-btn-secondary" data-api-mode="official" onClick={() => setMode('official')}>{service}</button>}
    {(id || agent.apiAccess?.customEndpoint) &&
      <button type="button" className="tc-btn-secondary" data-api-mode="compatible" onClick={() => setMode('compatible')}>{t('login.api.compatible')}</button>}
    {mode && <FeatureDialog title={title} width={id ? 560 : 424} height={id ? mode === 'official' ? 520 : 628 : mode === 'official' ? 252 : 332}
      anchor="data-agent-api-dialog" onClose={close}
      heading={<div className="flex min-w-0 items-center gap-3">
        <AgentAvatar id={agent.id} name={agent.name} icon={agent.icon} src={agent.logoUrl} color={agent.color} showTooltip={false} />
        <span className="truncate text-title-lg font-semibold" title={title}>{title}</span>
      </div>}>
      <div ref={scroll.ref} data-fade={scroll.overflowing ? '1' : undefined}
        className="clab-feature-body tc-scroll-fade flex-1 [container-type:inline-size]">
        {id ? <div className="ms-root"><SharedAccess id={id} mode={mode} onSaved={saved} onCancel={close} /></div>
          : <AgentCredentialEditor agentId={agent.id} quickAccess={mode} onSaved={saved} />}
      </div>
    </FeatureDialog>}
  </div>;
}

function SharedAccess({ id, mode, onSaved, onCancel }: {
  id: SharedAgent; mode: Mode; onSaved: () => void; onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<ProviderSettings>();
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<ProviderView>();
  const [discovery, setDiscovery] = useState<ProviderDiscovery>();
  const [source, setSource] = useState<ProviderSource>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    serviceRequest<ProviderSettings>('').then(data => { if (live) setState(data); })
      .catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, []);
  if (!state) return <p role="status">{error || t('login.api.loading')}</p>;
  const catalog = serviceCatalog(t);
  const brand = catalog.find(p => p.id === official[id]);
  const method = brand?.methods.find(m => m.key === brand.id);
  const isOfficial = mode === 'official';
  const old = state.bindings[id];
  const matches = (p: ProviderView | ProviderSource) => {
    const endpoint = endpointForAgent(id, p);
    if (!endpoint) return false;
    const matched = method?.routes.some(r => r.baseUrl.replace(/\/+$/, '') === endpoint.baseUrl.replace(/\/+$/, ''));
    return !!matched === isOfficial;
  };
  const services = created ? [created] : state.providers.filter(p => matches(p) && activeModels(p).length);
  const save = (provider: ProviderView) => {
    emitSharedModelsChanged();
    setCreated(provider);
    setSource(undefined);
    setDiscovery(undefined);
    setAdding(false);
    setError('');
  };
  const discover = async () => {
    setBusy(true);
    setError('');
    try { setDiscovery(await serviceRequest<ProviderDiscovery>('/sources')); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  if (source) return <SharedServiceEditor item={source} affected="" forAgent={id} onSaved={save} onCancel={() => setSource(undefined)} />;
  if (discovery) {
    const choices = discovery.sources.filter(p => !p.existingId && matches(p));
    return <div className="ms-editor">
      <button type="button" className="tc-btn-secondary self-start" onClick={() => setDiscovery(undefined)}>{t('service.back')}</button>
      <p className="tc-hint">{t('service.discoverHint')}</p>
      {discovery.unreadable.length > 0 && <p role="alert">{t('service.scanFailed', { names: discovery.unreadable.join(', ') })}</p>}
      {!choices.length && <p role="status">{t('login.api.none')}</p>}
      {choices.map(p => {
        const { name, alias } = discoveredService(catalog, p);
        const origin = p.origins?.join(', ');
        return <button type="button" key={p.sourceId} className="tc-list-item ms-choice text-left" data-service-source
          onClick={() => setSource({ ...p, name: alias || name })}>
          <span className="ms-grow"><strong>{alias || name}</strong>
            <span className="ms-sub">{origin}</span><span className="ms-sub">{p.baseUrl}</span></span>
          {t(p.needsKey ? 'service.fillKey' : 'sharedProvider.importPick')}
        </button>;
      })}
    </div>;
  }
  const scan = <button type="button" className="tc-btn-secondary self-start" disabled={busy} onClick={() => void discover()}>
    <ScanSearch size={14} />{t(busy ? 'login.api.loading' : 'login.api.find')}
  </button>;
  if (adding || (!services.length && !old)) {
    const back = services.length || old ? () => setAdding(false) : onCancel;
    if (isOfficial) return brand && method ?
      <SharedServiceEditor brand={brand} method={method} affected="" forAgent={id} onSaved={save} onCancel={back} />
      : <p>{t('login.api.incompatible')}</p>;
    const compatible = catalog.map(p => ({ ...p, methods: p.methods.filter(m =>
      m !== method && !m.agent && !m.external && (m.template || m.routes.some(r => acceptsProvider(id, r.protocol, r.authType)))) }))
      .filter(p => p.methods.length);
    return <>
      {error && <p role="alert">{error}</p>}
      <ServicePicker catalog={compatible} forAgent={id} onLogin={() => {}} onSaved={save} onCancel={back}
        beforeCatalog={!adding && scan} />
    </>;
  }
  async function bind(p?: ProviderView, model?: string) {
    if (!state || busy) return;
    setBusy(true);
    setError('');
    try {
      await serviceRequest('/bindings', 'put', {
        changes: [{ agent: id, providerId: p?.id ?? null, model, nativeOnly: !p,
          previousNativeOnly: !!state.nativeOnly?.includes(id), previousId: old?.providerId ?? null, previousModel: old?.model ?? '' }],
        catalog: p && { id: p.id, previous: modelSelection(p) },
      });
      emitSharedModelsChanged();
      MessagePlugin.success(p ? t('login.api.updated', { agent: sharedProviderAgents[id], name: p.name }) : t('service.updated'));
      onSaved();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="grid gap-3 text-body">
    {error && <p role="alert">{error}</p>}
    {old && <p className="tc-hint">{t('login.api.active', { name: state.providers.find(p => p.id === old.providerId)?.name ?? old.providerId })}</p>}
    <p className="tc-hint">{t('login.api.scope', { agent: sharedProviderAgents[id] })}</p>
    {services.map(p => <ConnectionChoice key={p.id} provider={p} agent={id} busy={busy} bind={bind}
      current={old?.providerId === p.id ? old.model ?? (p.model || soleModel(p)) : undefined} />)}
    {!!services.length && <p className="tc-hint">{t('service.testHint')}</p>}
    {!created && <div className="flex flex-wrap gap-2">
      {!isOfficial && scan}
      <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setAdding(true)}>
        <Plus size={14} />{t('service.add')}
      </button>
      {old && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void bind()}>
        {t('login.api.restore')}
      </button>}
    </div>}
  </div>;
}

function ConnectionChoice({ provider, agent, current, busy, bind }: {
  provider: ProviderView; agent: SharedAgent; current?: string; busy: boolean;
  bind: (provider: ProviderView, model: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const models = activeModels(provider);
  const [model, setModel] = useState(current && models.includes(current) ? current : soleModel(provider));
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<string>();
  const endpoint = endpointForAgent(agent, provider);
  const selected = !!model && current === model;
  async function test() {
    if (!endpoint || !model || testing) return;
    setTesting(true);
    setResult(undefined);
    try {
      const response = await serviceRequest<{ ok: boolean; steps?: { step: string; detail: string }[] }>(
        '/' + encodeURIComponent(provider.id) + '/test', 'post', { model, protocol: endpoint.protocol });
      setResult(response.ok ? t('sharedProvider.testOk') : response.steps?.find(s => s.step === 'chat')?.detail || t('sharedProvider.testFailed'));
    } catch (e) { setResult((e as Error).message); }
    finally { setTesting(false); }
  }
  return <div className="grid gap-2 rounded-xl bg-[var(--tc-surface-raised-2)] p-3 [overflow-wrap:anywhere]">
    <div><strong>{provider.name}</strong><p className="tc-hint">{endpoint?.baseUrl}</p></div>
    {models.length > 1 ? <EnumSelect label={t('settings.provider.modelsLabel')} size="field" disabled={busy || testing}
      value={model} options={[{ value: '', label: t('login.api.choose') }, ...models.map(value => ({ value, label: value }))]}
      onChange={next => { setModel(next); setResult(undefined); }} /> : <p>{model}</p>}
    {result && <p role="status">{result}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" data-test-service className="tc-btn-secondary" disabled={!model || busy || testing} onClick={() => void test()}>
        {t(testing ? 'sharedProvider.testing' : 'sharedProvider.test')}
      </button>
      <button type="button" className="tc-btn-brand" disabled={!model || busy || testing || selected} onClick={() => void bind(provider, model)}>
        {selected ? t('login.api.current') : t('login.api.bind', { name: sharedProviderAgents[agent] })}
      </button>
    </div>
  </div>;
}
