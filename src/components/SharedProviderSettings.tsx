import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, CircleCheck, CircleDashed, CircleAlert, Download, MessageCircle, Plus, Unplug } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { sharedProviderAgents as names, type ProviderSettings as SharedState, type ProviderSource, type ProviderView } from '../../shared/shared-providers';
import { dialectLabel } from '../../shared/providerUrl';
import { endpointForAgent, providerEndpoints } from '../../shared/provider-endpoints';
import { contactAgentId, type ContactChange, type ProviderProtocol } from '../../shared/shared-providers';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { emitCredentialsChanged } from '../lib/credentialEvents';
import { AgentAvatar } from './AgentAvatar';
import { ModelAvatar } from './ModelAvatar';
import { EnumSelect } from './EnumSelect';
import { ProviderSettings, type ProviderSpec } from './ProviderSettings';
import { SharedServiceEditor, protocols, serviceRequest } from './SharedServiceEditor';
import { ServiceBindings, agentIds, agentNames, compatible, linked, type BindingEdit } from './ServiceBindings';
import './model-services.css';

type Item = ProviderView | ProviderSpec;
type Test = { ok: boolean; detail?: string };
type TestResult = { ok: boolean; steps?: { step?: string; ok: boolean; detail?: string; latencyMs?: number }[]; error?: string };
type Page =
  | { kind: 'list' }
  | { kind: 'import'; sources?: ProviderSource[] }
  | { kind: 'detail' | 'remove'; item: Item }
  | { kind: 'shared'; item?: ProviderView | ProviderSource }
  | { kind: 'direct'; item: ProviderSpec }
  | { kind: 'manage'; item: ProviderView };

const list: Page = { kind: 'list' };
const direct = (item: Item): item is ProviderSpec => 'models' in item;
const modelName = (item: Item) => direct(item) ? item.models.join(', ') : item.model;
const icon = (item: Item) => <ModelAvatar size={26} id={item.name} name={direct(item) ? item.models[0] : item.model} />;
const arrow = <ChevronRight size={16} className="ms-arrow" aria-hidden="true" />;

function TestStatus({ result }: { result?: Test }) {
  const { t } = useTranslation();
  const Icon = !result ? CircleDashed : result.ok ? CircleCheck : CircleAlert;
  return <span className="ms-status" data-shared-provider-test={!result ? undefined : result.ok ? 'ok' : 'error'}>
    <Icon size={14} />{t(!result ? 'service.untested' : result.ok ? 'service.testOk' : 'sharedProvider.testFailed')}
  </span>;
}

function isFallback(state: SharedState, p: ProviderView) {
  if (state.fallbackProviderId !== undefined) return state.fallbackProviderId === p.id;
  return agentIds.some(a => !state.bindings[a] && compatible(a, p) && !state.providers.some(other => other !== p && compatible(a, other)));
}

export function SharedProviderSettings({ targetId, onSaved }: { targetId: string | null; onSaved?: () => void }) {
  const { t } = useTranslation();
  const [state, setState] = useState<SharedState>();
  const [contacts, setContacts] = useState<ProviderSpec[]>([]);
  const [contactError, setContactError] = useState(false);
  const [page, setPage] = useState<Page>(targetId === 'add' ? { kind: 'shared' } : list);
  const pendingTarget = useRef(targetId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tests, setTests] = useState<Record<string, Test>>({});
  const [testing, setTesting] = useState<ProviderProtocol>();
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

  useLayoutEffect(() => {
    const scroll = root.current?.closest('.settings-scroll');
    if (scroll) scroll.scrollTop = 0;
  }, [page]);

  function go(next: Page) {
    setError('');
    setPage(next);
  }
  function back() {
    if (page.kind === 'manage' || page.kind === 'remove') go({ kind: 'detail', item: page.item });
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
    emitCredentialsChanged();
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
      const next = await serviceRequest<SharedState>('/fallback', 'put', { providerId: value === 'off' ? null : value });
      setState(next);
      changed(t('service.fallbackUpdated'));
    });
  }
  function saveBindings(edits: BindingEdit[], contact?: ContactChange) {
    if (!state) return;
    const changes = edits.map(edit => {
      const old = state.bindings[edit.agent];
      return { ...edit, previousId: old?.providerId ?? null, previousModel: old?.model ?? '' };
    });
    void run(async () => {
      const next = await serviceRequest<SharedState>('/bindings', 'put', { changes, contact });
      setState(next);
      const updated = page.kind === 'manage' && next.providers.find(p => p.id === page.item.id);
      if (updated) go({ kind: 'detail', item: updated });
      else back();
      changed(t('service.updated'));
    });
  }
  function saveShared(provider: ProviderView) {
    const existing = state?.providers.some(p => p.id === provider.id);
    setState(prev => prev && ({ ...prev, providers: existing
      ? prev.providers.map(p => p.id === provider.id ? provider : p)
      : [...prev.providers, provider] }));
    setTests(prev => {
      const next = { ...prev };
      delete next[provider.id];
      for (const protocol of Object.keys(protocols)) delete next[provider.id + '/' + protocol];
      return next;
    });
    go({ kind: existing ? 'detail' : 'manage', item: provider });
    changed(t('sharedProvider.saved'));
  }
  function test(item: Item, protocol?: ProviderProtocol) {
    void run(async () => {
      let result: TestResult;
      if (direct(item)) {
        const res = await api.post('/api/agents/custom/test', { headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: item.id, baseUrl: item.baseUrl, dialect: item.dialect, model: item.models[0] }) });
        result = await res.json();
        if (!res.ok) throw new Error(result.error || t('sharedProvider.testFailed'));
      } else {
        setTesting(protocol);
        try { result = await serviceRequest<TestResult>('/' + item.id + '/test', 'post', { protocol }); }
        catch (e) { result = { ok: false, error: (e as Error).message }; }
        finally { setTesting(undefined); }
      }
      const step = result.steps?.find(s => s.step === 'chat' && protocol) ?? result.steps?.find(s => !s.ok) ?? result.steps?.at(-1);
      const detail = result.error || step?.detail;
      const key = protocol ? item.id + '/' + protocol : item.id;
      setTests(prev => ({ ...prev, [key]: { ok: result.ok, detail } }));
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
  const fallback = state.fallbackProviderId === null ? 'off' : state.fallbackProviderId ?? 'auto';
  const item = page.kind === 'detail' || page.kind === 'remove' ? page.item : undefined;
  const used = item && !direct(item) ? linked(state, item.id) : [];
  function summary(p: Item) {
    if (direct(p)) return tests[p.id];
    const rows = providerEndpoints(p).map(route => tests[p.id + '/' + route.protocol]);
    return rows.find(r => r && !r.ok) ?? (rows.every(Boolean) ? rows[0] : undefined);
  }

  return <div ref={root} className="ms-root" data-shared-provider-settings>
    <fieldset disabled={busy} aria-busy={busy} className="ms-editor">
      {!home && page.kind !== 'direct' && <button type="button" className="ms-back" data-service-back onClick={back}>
        <ChevronLeft size={16} />{t('service.back')}
      </button>}
      {home && <>
        <div className="ms-bar">
          <h3 className="tc-section-title">{t('service.providers')}</h3>
          <div className="ms-actions">
            <button className="tc-btn-secondary" data-service-import onClick={() => go({ kind: 'import' })}><Download size={14} />{t('service.import')}</button>
            <button className="tc-btn-brand" data-provider-add onClick={() => go({ kind: 'shared' })}><Plus size={16} />{t('service.add')}</button>
          </div>
        </div>
        <div data-service-list>
          {contactError && <div className="ms-between ms-danger">{t('service.directError')} {retry}</div>}
          {!services.length && !contactError && <div className="ms-empty">
            <h3 className="tc-section-title">{t('service.empty')}</h3><p className="tc-hint">{t('service.emptyHint')}</p>
          </div>}
          {services.map(p => {
            const agents = direct(p) ? [] : linked(state, p.id);
            return <button key={p.id} className="ms-row ms-service" onClick={() => go({ kind: 'detail', item: p })}
              data-shared-provider={direct(p) ? undefined : p.id} data-direct-provider={direct(p) ? p.id : undefined}>
              {icon(p)}
              <span className="ms-grow"><strong className="ms-clip" title={p.name}>{p.name}</strong>
                <span className="ms-clip ms-sub" title={modelName(p)}>{modelName(p)}</span>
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
            </button>;
          })}
        </div>
        <div data-service-fallback className="clab-setting-surface ms-box">
          <div className="ms-between ms-fallback">
            <div className="ms-grow"><strong>{t('service.fallback')}</strong><p className="ms-sub">{t('service.fallbackHint')}</p></div>
            <EnumSelect label={t('service.fallback')} value={fallback} disabled={busy} onChange={setFallback}
              options={[{ value: 'off', label: t('service.off') }, { value: 'auto', label: t('service.auto') },
                ...state.providers.map(p => ({ value: p.id, label: p.name }))]} />
          </div>
        </div>
        <p className="tc-hint">{t(fallback === 'auto' ? 'service.autoHint' : fallback === 'off' ? 'service.offHint' : 'service.selectedHint')}</p>
      </>}
      {page.kind === 'import' && <>
        <h3 className="tc-section-title">{t('service.from')}</h3>
        <div className="clab-setting-surface ms-box">
          {(['claude', 'zcode'] as const).map(source => <button className="ms-choice" data-import-from={source} key={source}
            onClick={() => void run(async () => go({ kind: 'import', sources: await serviceRequest<ProviderSource[]>('/sources/' + source) }))}>
            <AgentAvatar id={source} name={names[source]} tileSize={22} />
            <span className="ms-grow">{t(source === 'claude' ? 'sharedProvider.importClaude' : 'sharedProvider.importZCode')}</span>{arrow}
          </button>)}
        </div>
        {page.sources && (page.sources.length ? <div className="clab-setting-surface ms-box">
          {page.sources.map(source => <button className="ms-choice" key={source.source + source.sourceId} data-service-source
            onClick={() => go({ kind: 'shared', item: source })}>
            <span className="ms-grow">{source.name}<span className="ms-sub">{source.source === 'claude' ? 'Clab' : source.source === 'claude-local' ? 'Claude Code' : 'ZCode'} / {source.baseUrl}</span></span>
            {t('sharedProvider.importPick')}{arrow}
          </button>)}
        </div> : <p className="tc-hint">{t('sharedProvider.noImport')}</p>)}
      </>}
      {page.kind === 'shared' && <SharedServiceEditor item={page.item} onCancel={back} onSaved={saveShared}
        affected={page.item && 'id' in page.item ? agentNames(linked(state, page.item.id)) : ''} />}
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
        <div className="clab-setting-surface ms-box">
          {direct(item) && <>
            <div className="ms-info"><span>{t('sharedProvider.protocol')}</span><span>{dialectLabel(item.dialect)}</span></div>
            <div className="ms-info"><span>{t('sharedProvider.baseUrl')}</span><span>{item.baseUrl}</span></div>
          </>}
          {!direct(item) && <div className="ms-info" data-usage-summary>
            <span>{t('service.managed')}</span>
            <span>{[item.contactModels && t('service.direct'), agentNames(used)].filter(Boolean).join(', ') || t('service.unused')}</span>
          </div>}
          <div className="ms-info"><span>API Key</span><span>{t('service.noKey')}</span></div>
          <div className="ms-info"><span>{t(direct(item) ? 'service.directModels' : 'sharedProvider.modelId')}</span><span>{modelName(item)}</span></div>
        </div>
        {direct(item) ? <p className="tc-hint">{t('service.directHint')}</p> : <>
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
                  <button className="tc-btn-secondary" data-test-service={route.protocol}
                    aria-label={t('sharedProvider.test') + ' ' + protocols[route.protocol]}
                    onClick={() => test(item, route.protocol)}>
                    {t(testing === route.protocol ? 'sharedProvider.testing' : 'sharedProvider.test')}
                  </button>
                </div>
                {result && !result.ok && <span className="ms-danger" role="alert">{result.detail}</span>}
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
