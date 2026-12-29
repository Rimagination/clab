import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, CircleCheck, CircleDashed, CircleAlert, FileUp, MessageCircle, Plus, RefreshCw, ScanSearch, Unplug } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { AssistantHandoffButton, connectionFailure } from './AssistantHandoff';
import { sharedProviderAgents as names, type ProviderSettings as SharedState, type ProviderDiscovery, type ProviderSource, type ProviderView } from '../../shared/shared-providers';
import { dialectLabel } from '../../shared/providerUrl';
import { endpointForAgent, providerEndpoints } from '../../shared/provider-endpoints';
import { contactAgentId, type ContactChange, type ProviderProtocol } from '../../shared/shared-providers';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { emitSharedModelsChanged, subscribeCredentialChanges } from '../lib/credentialEvents';
import { AgentAvatar } from './AgentAvatar';
import { ModelAvatar } from './ModelAvatar';
import { brandForUrl, discoveredService, serviceCatalog } from '../serviceCatalog';
import { SettingDisclosure } from './SettingDisclosure';
import { ServiceLogo, ServicePicker } from './ServicePicker';
import { EnumSelect } from './EnumSelect';
import { ProviderSettings, type ProviderSpec } from './ProviderSettings';
import { SharedServiceEditor, protocols, serviceRequest } from './SharedServiceEditor';
import { AgentSources, ServiceBindings, agentIds, agentNames, compatible, linked, type BindingEdit } from './ServiceBindings';
import './model-services.css';
import { ServiceModels } from './ServiceModels';
import { activeModels, modelSelection, soleModel } from '../../shared/shared-providers';

type Item = ProviderView | ProviderSpec;
type Test = { ok: boolean; detail?: string; model?: string };
type TestResult = { ok: boolean; steps?: { step?: string; ok: boolean; detail?: string; latencyMs?: number }[]; error?: string };
type Page =
  | { kind: 'list' }
  | { kind: 'import' }
  | { kind: 'detail' | 'remove'; item: Item }
  | { kind: 'shared'; item?: ProviderView | ProviderSource }
  | { kind: 'direct'; item: ProviderSpec }
  | { kind: 'manage'; item: ProviderView; fromList?: boolean };

const list: Page = { kind: 'list' };
const direct = (item: Item): item is ProviderSpec => 'models' in item;
const modelName = (item: Item) => (direct(item) ? item.models : activeModels(item)).join(', ');
const arrow = <ChevronRight size={16} className="ms-arrow" aria-hidden="true" />;

function DiscoveredModels({ models, query }: { models: string[]; query: string }) {
  const { t } = useTranslation();
  if (!models.length) return null;
  const preview = models.slice(0, 2).join(', ');
  if (models.length <= 2) return <div className="ms-source-preview">{preview}</div>;
  const hiddenMatch = !!query && !preview.toLowerCase().includes(query)
    && models.slice(2).some(m => m.toLowerCase().includes(query));
  return <SettingDisclosure className="ms-source-models" open={hiddenMatch} label={<>
    <span className="ms-source-preview">{preview}</span>
    <span className="ms-source-expand">{t('service.showAllModels', { n: models.length })}</span>
    <span className="ms-source-collapse">{t('service.collapseModels')}</span>
  </>}>
    <ul className="ms-discovered-models list-none">
      {models.map(model => <li key={model}>
        <ModelAvatar size={16} id={model} />
        <span>{model}</span>
      </li>)}
    </ul>
  </SettingDisclosure>;
}

function TestStatus({ result }: { result?: Test }) {
  const { t } = useTranslation();
  const Icon = !result ? CircleDashed : result.ok ? CircleCheck : CircleAlert;
  return <span className="ms-status" data-shared-provider-test={!result ? undefined : result.ok ? 'ok' : 'error'}>
    <Icon size={14} />{t(!result ? 'service.untested' : result.ok ? 'service.testOk' : 'sharedProvider.testFailed')}
  </span>;
}

function isFallback(state: SharedState, p: ProviderView) {
  if (state.fallbackProviderId !== undefined) return state.fallbackProviderId === p.id;
  return !!(p.model || soleModel(p)) && agentIds.some(a => a !== 'opencode' && !state.nativeOnly?.includes(a) && !state.bindings[a] && compatible(a, p) &&
    !state.providers.some(other => other !== p && compatible(a, other)));
}

export function SharedProviderSettings({ targetId, onSaved, onLogin, initialSources = false }: {
  initialSources?: boolean;
  targetId: string | null; onSaved?: () => void; onLogin: (id: string) => void;
}) {
  const { t, locale } = useTranslation();
  const catalog = useMemo(() => serviceCatalog(t), [t, locale]);
  const icon = (item: Item) => {
    const brand = brandForUrl(catalog, item.baseUrl);
    return brand ? <ServiceLogo brand={brand} /> : <ModelAvatar size={24} id={item.name} />;
  };
  const [state, setState] = useState<SharedState>();
  const [sources, setSources] = useState(initialSources);
  const [contacts, setContacts] = useState<ProviderSpec[]>([]);
  const [contactError, setContactError] = useState(false);
  const [page, setPage] = useState<Page>(targetId === 'add' ? { kind: 'shared' } : list);
  const [discovery, setDiscovery] = useState<ProviderDiscovery>();
  const discovered = useMemo(() => discovery?.sources.map(source => ({
    source, ...discoveredService(catalog, source), models: activeModels(source),
    origin: source.origins?.map(s => s === 'File' ? t('service.uploaded') : s).join(locale === 'zh' ? '、' : ', '),
  })) ?? [], [discovery, catalog, locale, t]);
  const [search, setSearch] = useState('');
  const filePicker = useRef<HTMLInputElement>(null);
  const pendingTarget = useRef(targetId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tests, setTests] = useState<Record<string, Test>>({});
  const [testing, setTesting] = useState<ProviderProtocol>();
  const [testRoute, setTestRoute] = useState<ProviderProtocol>();
  const [reload, setReload] = useState(0);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    serviceRequest<SharedState>('').then(data => {
      if (!Array.isArray(data.providers) || !data.bindings) throw new Error(t('service.loadError'));
      if (!active) return;
      setState(data);
      if (pendingTarget.current?.startsWith('custom-shared-')) {
        const item = data.providers.find(p => contactAgentId(p.id) === pendingTarget.current);
        if (item) setPage({ kind: 'manage', item });
        pendingTarget.current = null;
      }
    }).catch(e => { if (active) setError(e.message); });
    api.get('/api/agents/custom').then(async r => {
      if (!r.ok) throw new Error();
      const data = await r.json();
      if (!active) return;
      setContactError(false);
      setContacts(data.agents ?? []);
      if (pendingTarget.current?.startsWith('custom-') && !pendingTarget.current.startsWith('custom-shared-')) {
        const item = data.agents?.find((p: ProviderSpec) => p.id === pendingTarget.current);
        if (item) setPage({ kind: 'direct', item });
        pendingTarget.current = null;
      }
    }).catch(() => { if (active) setContactError(true); });
    return () => { active = false; };
  }, [reload, t]);

  useEffect(() => {
    if (page.kind !== 'list' || busy) return;
    return subscribeCredentialChanges(event => {
      if (event.kind === 'credentials' && !event.agentId) setReload(n => n + 1);
    });
  }, [page.kind, busy]);

  useLayoutEffect(() => {
    const scroll = root.current?.closest('.settings-scroll');
    if (scroll) scroll.scrollTop = 0;
  }, [page.kind]);

  function go(next: Page) {
    setTestRoute(undefined);
    setError('');
    setPage(next);
  }
  function discover(file?: File) {
    void run(async () => {
      if (file && file.size > 1024 * 1024) throw new Error(t('service.fileOversize'));
      const result = file ? await serviceRequest<ProviderDiscovery>('/sources/file', 'post', {
        content: await file.text(), format: file.name.split('.').pop()?.toLowerCase(),
      }) : await serviceRequest<ProviderDiscovery>('/sources');
      if (!Array.isArray(result?.sources) || !Array.isArray(result.unreadable)) throw new Error(t('service.loadError'));
      setDiscovery(result);
      setSearch('');
      go({ kind: 'import' });
    });
  }
  function back() {
    if (page.kind === 'shared' && page.item && 'source' in page.item && discovery) return go({ kind: 'import' });
    if (page.kind === 'manage' && page.fromList) go(list);
    else if (page.kind === 'manage' || page.kind === 'remove') go({ kind: 'detail', item: page.item });
    else if ((page.kind === 'shared' || page.kind === 'direct') && page.item && 'id' in page.item)
      go({ kind: 'detail', item: page.item });
    else go(list);
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function changed(message?: string) {
    emitSharedModelsChanged();
    onSaved?.();
    if (message) MessagePlugin.success(message);
  }
  function refreshDirect() {
    setTests({});
    setReload(n => n + 1);
    go(list);
    changed();
  }
  function setFallback(value: string) {
    void run(async () => {
      const selected = standbyOptions.find(o => o.value === value);
      const providerId = value === 'off' ? null : value === 'auto' ? 'auto' : selected?.providerId;
      const model = selected?.model;
      const next = await serviceRequest<SharedState>('/fallback', 'put', { providerId, model });
      setState(next);
      changed(t('service.fallbackUpdated'));
    });
  }
  function saveBindings(edits: BindingEdit[], contact?: ContactChange) {
    if (!state) return;
    const changes = edits.map(edit => {
      const old = state.bindings[edit.agent];
      return { ...edit, previousNativeOnly: !!state.nativeOnly?.includes(edit.agent), previousId: old?.providerId ?? null, previousModel: old?.model ?? '' };
    });
    void run(async () => {
      const provider = page.kind === 'manage' ? page.item : state.providers.find(p => p.id === edits[0]?.providerId);
      const catalog = provider ? { id: provider.id, previous: modelSelection(provider) } : undefined;
      const next = await serviceRequest<SharedState>('/bindings', 'put', { changes, contact, catalog });
      setState(next);
      const updated = page.kind === 'manage' && next.providers.find(p => p.id === page.item.id);
      if (updated) go({ kind: 'detail', item: updated });
      else back();
      changed(t('service.updated'));
    });
  }
  function saveShared(provider: ProviderView, updated?: SharedState) {
    const existing = state?.providers.some(p => p.id === provider.id);
    if (updated) setState(updated);
    else setState(prev => prev && ({ ...prev, providers: existing
      ? prev.providers.map(p => p.id === provider.id ? provider : p)
      : [...prev.providers, provider] }));
    setTests(prev => {
      const next = { ...prev };
      delete next[provider.id];
      for (const protocol of Object.keys(protocols)) delete next[provider.id + '/' + protocol];
      return next;
    });
    go({ kind: existing ? 'detail' : 'manage', item: provider });
    changed(updated ? undefined : t('sharedProvider.saved'));
  }
  function test(item: Item, protocol?: ProviderProtocol, model?: string) {
    if (!direct(item) && !model && !soleModel(item)) return setTestRoute(protocol);
    setTestRoute(undefined);
    void run(async () => {
      let result: TestResult;
      if (direct(item)) {
        const res = await api.post('/api/agents/custom/test', { headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: item.id, baseUrl: item.baseUrl, dialect: item.dialect, model: item.models[0] }) }).catch(() => null);
        const data = await res?.json().catch(() => null);
        result = res?.ok && data ? data : { ok: false, error: data?.error || t('sharedProvider.testFailed') };
      } else {
        setTesting(protocol);
        try { result = await serviceRequest<TestResult>('/' + item.id + '/test', 'post', { protocol, model: model || soleModel(item) }); }
        catch (e) { result = { ok: false, error: (e as Error).message }; }
        finally { setTesting(undefined); }
      }
      const step = result.steps?.find(s => s.step === 'chat' && protocol) ?? result.steps?.find(s => !s.ok) ?? result.steps?.at(-1);
      const detail = result.error || step?.detail;
      const key = protocol ? item.id + '/' + protocol : item.id;
      const tested = direct(item) ? item.models[0] : model || soleModel(item);
      setTests(prev => ({ ...prev, [key]: { ok: result.ok, detail, model: tested } }));
    });
  }
  function remove(item: Item) {
    void run(async () => {
      if (direct(item)) {
        const res = await api.delete('/api/agents/custom/' + encodeURIComponent(item.id));
        if (!res.ok) throw new Error((await res.json()).error || t('settings.provider.deleteFailed'));
        setContacts(prev => prev.filter(p => p.id !== item.id));
      } else setState(await serviceRequest<SharedState>('/' + item.id, 'delete'));
      go(list);
      changed(t('sharedProvider.deleted'));
    });
  }

  const retry = <button className="tc-btn-secondary" onClick={() => { setError(''); setReload(n => n + 1); }}>{t('service.retry')}</button>;
  if (!state) return error ? <div role="alert">{error} {retry}</div> : <p className="tc-hint">{t('settings.provider.loading')}</p>;
  const home = page.kind === 'list';
  const services: Item[] = [...state.providers, ...contacts];
  const standby = state.providers.find(p => p.id === state.fallbackProviderId);
  const standbyOptions = state.providers.flatMap(p => activeModels(p).map(model => ({
    providerId: p.id, model, value: JSON.stringify([p.id, model]),
    label: t('service.fallbackOption', { name: p.name, model }),
  })));
  const fallback = standby ? JSON.stringify([standby.id, state.fallbackModel || standby.model || soleModel(standby)])
    : state.fallbackProviderId === undefined ? 'auto' : 'off';
  const item = page.kind === 'detail' || page.kind === 'remove' ? page.item : undefined;
  const used = item && !direct(item) ? linked(state, item.id) : [];
  const query = search.trim().toLowerCase();
  const matches = discovered.filter(({ source, name, origin, models }) =>
    !query || [name, source.name, source.baseUrl, origin, ...models].join(' ').toLowerCase().includes(query));
  function summary(p: Item) {
    if (direct(p)) return tests[p.id];
    const rows = providerEndpoints(p).map(route => tests[p.id + '/' + route.protocol]);
    return rows.find(r => r && !r.ok) ?? (rows.every(Boolean) ? rows[0] : undefined);
  }

  return <div ref={root} className="ms-root" data-shared-provider-settings>
    <fieldset disabled={busy} aria-busy={busy} className="ms-editor">
      {!home && page.kind !== 'manage' && page.kind !== 'direct' && (page.kind !== 'shared' || page.item) && <button type="button" className="ms-back" data-service-back onClick={back}>
        <ChevronLeft size={16} />{t('service.back')}
      </button>}
      {home && <>
        <div className="ms-bar">
          <div className="ms-inline ms-tabs" role="group" aria-label={t('settings.section.providers')}>
            <button type="button" data-sources-tab aria-pressed={sources} onClick={() => setSources(true)}>{t('service.sources')}</button>
            <button type="button" data-providers-tab aria-pressed={!sources} onClick={() => setSources(false)}>{t('service.providers')}</button>
          </div>
          <div className="ms-actions">
            <button className="tc-btn-secondary" data-service-import onClick={() => discover()}><ScanSearch size={14} />{t('service.import')}</button>
            <button className="tc-btn-brand" data-provider-add onClick={() => go({ kind: 'shared' })}><Plus size={16} />{t('service.add')}</button>
          </div>
        </div>
      </>}
      {home && sources && <AgentSources state={state} save={saveBindings} />}
      {home && !sources && <>
        <div data-service-list>
          {contactError && <div className="ms-between ms-danger">{t('service.directError')} {retry}</div>}
          {!services.length && !contactError && <div className="ms-empty">
            <h3 className="tc-section-title">{t('service.empty')}</h3><p className="tc-hint">{t('service.emptyHint')}</p>
          </div>}
          {services.map(p => {
            const agents = direct(p) ? [] : linked(state, p.id);
            return <div key={p.id} className="ms-inline ms-service-line">
            <button type="button" className="ms-row ms-service tc-list-item" onClick={() => go({ kind: 'detail', item: p })}
              data-shared-provider={direct(p) ? undefined : p.id} data-direct-provider={direct(p) ? p.id : undefined}>
              {icon(p)}
              <span className="ms-grow"><strong className="ms-clip" title={p.name}>{p.name}</strong>
                <span className="ms-clip ms-sub" title={modelName(p)}>{modelName(p) || t('service.noneActive')}</span>
              </span>
              <span className="ms-uses" title={agentNames(agents)}>
                {direct(p) || (p.contactModels && !agents.length) ? <><MessageCircle size={16} />{t('service.direct')}</> : agents.length
                  ? <><span className="ms-stack">{agents.slice(0, 3).map(a => <AgentAvatar key={a} id={a} name={names[a]} tileSize={17} noTile showTooltip={false} />)}</span>
                    {t('service.count', { n: agents.length })}{p.contactModels && <MessageCircle size={14} aria-label={t('service.direct')} />}</>
                  : <><Unplug size={16} />{t(isFallback(state, p) ? 'service.standby' : 'service.unused')}</>}
              </span>
              {!direct(p) && providerEndpoints(p).length > 1 && !summary(p)
                ? <span className="ms-status">{t('service.routeCount', { n: providerEndpoints(p).length })}</span>
                : <TestStatus result={summary(p)} />}{arrow}
            </button>
            {!direct(p) && <button type="button" className="tc-btn-secondary" data-assign-service={p.id}
              onClick={() => go({ kind: 'manage', item: p, fromList: true })}>{t('service.manage')}</button>}
            </div>;
          })}
        </div>
        <div data-service-fallback className="clab-setting-surface ms-box">
          <div className="ms-between ms-fallback">
            <div className="ms-grow"><strong>{t('service.fallback')}</strong><p className="ms-sub">{t('service.fallbackHint')}</p></div>
            <EnumSelect label={t('service.fallback')} value={fallback} disabled={busy} onChange={setFallback}
              options={[{ value: 'off', label: t('service.off') }, { value: 'auto', label: t('service.auto') },
                ...standbyOptions]} />
          </div>
        </div>
        <p className="tc-hint">{t(fallback === 'auto' ? 'service.autoHint' : fallback === 'off' ? 'service.offHint' : 'service.selectedHint')}</p>
      </>}
      {page.kind === 'import' && discovery && <>
        <div className="ms-bar">
          <h3 className="tc-section-title">{t('service.from')}</h3>
          <div className="ms-actions">
            <button type="button" className="tc-btn-secondary" data-rescan-sources onClick={() => discover()}><RefreshCw size={14} />{t('service.scanAgain')}</button>
            <button type="button" className="tc-btn-secondary" onClick={() => filePicker.current?.click()}><FileUp size={14} />{t('service.pickFile')}</button>
            <input ref={filePicker} hidden type="file" accept=".json,.jsonc,.json5,.toml,.yaml,.yml,.env" data-provider-file
              onChange={e => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                if (file) discover(file);
              }} />
          </div>
        </div>
        <p className="tc-hint">{t('service.discoverHint')}</p>
        {discovery.unreadable.length > 0 && <p className="tc-hint" role="status">{t('service.scanFailed', { names: discovery.unreadable.join(', ') })}</p>}
        {discovery.sources.length > 4 && <input className="tc-input" type="search" aria-label={t('service.importSearch')}
          placeholder={t('service.importSearch')} value={search} onChange={e => setSearch(e.target.value)} />}
        {matches.length ? <div className="clab-setting-surface ms-discovery">
          {matches.map(({ source, name, alias, brand, origin, models }) => {
            const existing = state.providers.find(p => p.id === source.existingId);
            return <div className="ms-discovery-item" key={source.sourceId}>
              <button type="button" className="ms-choice tc-list-item" data-service-source
                onClick={() => go(existing ? { kind: 'detail', item: existing } : { kind: 'shared', item: { ...source, name: alias ?? name } })}>
                {brand ? <ServiceLogo brand={brand} /> : <ModelAvatar size={24} id={name} />}
                <span className="ms-grow">
                  <strong>{name}</strong>{alias && <span className="ms-source-alias">{alias}</span>}
                  <span className="ms-sub ms-source-meta"><span>{origin}</span><span>{protocols[source.protocol]}</span></span>
                  <span className="ms-sub">{source.baseUrl}</span>
                </span>
                <span className="ms-sub">{t(existing ? 'service.foundExisting' : source.needsKey ? 'service.fillKey' : 'sharedProvider.importPick')}</span>{arrow}
              </button>
              <DiscoveredModels models={models} query={query} />
            </div>;
          })}
        </div> : <p className="tc-hint">{t(discovery.sources.length ? 'service.filterEmpty' : 'service.noSources')}</p>}
        <p className="tc-hint">{t('service.fileHint')}</p>
        <div className="ms-actions"><button type="button" className="tc-btn-secondary" onClick={() => go({ kind: 'shared' })}>
          <Plus size={14} />{t('service.importManual')}</button></div>
      </>}
      {page.kind === 'shared' && (page.item
        ? <SharedServiceEditor item={page.item} onCancel={back} onSaved={saveShared}
            affected={'id' in page.item ? agentNames(linked(state, page.item.id)) : ''} />
        : <ServicePicker catalog={catalog} onCancel={back} onSaved={saveShared} onLogin={onLogin} />)}
      {page.kind === 'direct' && <ProviderSettings item={page.item} onCancel={back} onChanged={refreshDirect} />}
      {page.kind === 'manage' && <ServiceBindings provider={page.item} state={state} save={saveBindings} cancel={back} />}
      {page.kind === 'detail' && item && <>
        <div className="ms-between">
          <div className="ms-inline ms-title">{icon(item)}<div className="ms-grow">
            <h3 className="tc-section-title">{item.name}</h3>{direct(item) && <TestStatus result={tests[item.id]} />}
          </div></div>
          <div className="ms-actions">
            {!direct(item) && <button className="tc-btn-brand" data-manage-service onClick={() => go({ kind: 'manage', item })}>{t('service.manage')}</button>}
            {direct(item) && <button className="tc-btn-secondary" data-test-service onClick={() => test(item)}>{t(busy ? 'sharedProvider.testing' : 'sharedProvider.test')}</button>}
            <button className="tc-btn-secondary" data-edit-service onClick={() => go(direct(item) ? { kind: 'direct', item } : { kind: 'shared', item })}>{t('sharedProvider.edit')}</button>
          </div>
        </div>
        {direct(item) && <p className="tc-hint">{tests[item.id]?.detail || t('service.testHint')}</p>}
        {direct(item) && tests[item.id]?.ok === false && <AssistantHandoffButton kind="model" disabled={busy}
          items={[[item.name, item.dialect, tests[item.id].model, connectionFailure(tests[item.id].detail)].join('  ')]} />}
        <div className="clab-setting-surface ms-box">
          {direct(item) && <>
            <div className="ms-info"><span>{t('sharedProvider.protocol')}</span><span>{dialectLabel(item.dialect)}</span></div>
            <div className="ms-info"><span>{t('sharedProvider.baseUrl')}</span><span>{item.baseUrl}</span></div>
          </>}
          {!direct(item) && <div className="ms-info" data-usage-summary>
            <span>{t('service.managed')}</span>
            <span>{[item.contactModels && t('service.direct'), agentNames(used)].filter(Boolean).join(', ') || t('service.unused')}</span>
          </div>}
          <div className="ms-info"><span>{t('service.apiKeyMethod')}</span><span>{t('service.noKey')}</span></div>
          {direct(item) && <div className="ms-info"><span>{t('service.directModels')}</span><span>{modelName(item)}</span></div>}
        </div>
        {direct(item) ? <p className="tc-hint">{t('service.directHint')}</p> : <>
          <ServiceModels key={item.id} provider={item} onSaved={saveShared} />
          <h3 className="tc-section-title">{t('service.autoProtocols')}</h3>
          <div className="clab-setting-surface ms-box" data-service-routes>
            {providerEndpoints(item).map(route => {
              const result = tests[item.id + '/' + route.protocol];
              const agents = agentIds.filter(a => endpointForAgent(a, item)?.protocol === route.protocol);
              return <div key={route.protocol} className="ms-between ms-protocol">
                <div className="ms-grow"><strong>{protocols[route.protocol]}</strong>
                  <span className="ms-sub">{route.baseUrl}</span>
                  {agents.length > 0 && <span className="ms-sub">{t('service.supported', { names: agentNames(agents) })}</span>}
                </div>
                <div className="ms-actions">
                  <TestStatus result={result} />
                  {testRoute === route.protocol
                    ? <EnumSelect label={t('service.testWith')} value="" onChange={model => test(item, route.protocol, model)}
                        options={[{ value: '', label: t('service.testWith'), disabled: true },
                          ...activeModels(item).map(value => ({ value, label: value }))]} />
                    : <button className="tc-btn-secondary" data-test-service={route.protocol} disabled={!activeModels(item).length}
                    aria-label={t('sharedProvider.test') + ' ' + protocols[route.protocol]}
                    onClick={() => test(item, route.protocol)}>
                    {t(testing === route.protocol ? 'sharedProvider.testing' : 'sharedProvider.test')}
                  </button>}
                </div>
                {result && !result.ok && <>
                  <span className="ms-danger" role="alert">{result.detail}</span>
                  <AssistantHandoffButton kind="model" disabled={busy}
                    items={[[item.name, route.protocol, result.model, connectionFailure(result.detail)].join('  ')]} />
                </>}
              </div>;
            })}
          </div>
          <p className="tc-hint">{t('service.testHint')}</p>
          {isFallback(state, item) && <p className="tc-hint">{t(fallback === 'auto' ? 'service.autoHint' : 'service.selectedHint')}</p>}
        </>}
        <div className="ms-between ms-delete">
          <span className="tc-hint">{!direct(item) && item.contactModels ? t('service.removeContactFirst') : used.length > 0 && t('service.removeUsed', { names: agentNames(used) })}</span>
          <button className="tc-btn-secondary ms-danger" data-remove-service disabled={!!used.length || (!direct(item) && !!item.contactModels)} onClick={() => go({ kind: 'remove', item })}>{t('service.remove')}</button>
        </div>
      </>}
      {page.kind === 'remove' && item && <>
        <h3 className="tc-section-title">{t('service.confirm', { name: item.name })}</h3>
        {direct(item) && <p className="tc-hint">{t('service.removeDirect')}</p>}
        {fallback === item.id && <p className="tc-hint">{t('service.removeFallback')}</p>}
        <div className="ms-actions">
          <button className="tc-btn-secondary" onClick={back}>{t('settings.common.cancel')}</button>
          <button className="tc-btn-secondary ms-danger" data-delete-confirm onClick={() => remove(item)}>{t('sharedProvider.confirmDeleteAction')}</button>
        </div>
      </>}
      {error && <p className="ms-danger" role="alert">{error}</p>}
    </fieldset>
  </div>;
}
