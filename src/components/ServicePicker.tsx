import { SearchField } from './SearchField';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, KeyRound, Plus, Search, Ticket, UserRound } from 'lucide-react';
import { useTranslation } from '../i18n';
import { planHint, popularServices, type ServiceBrand, type ServiceMethod } from '../serviceCatalog';
import { EnumSelect } from './EnumSelect';
import type { ProviderView } from '../../shared/shared-providers';
import { AgentAvatar } from './AgentAvatar';
import { SharedServiceEditor } from './SharedServiceEditor';

export function ServiceLogo({ brand }: { brand: ServiceBrand }) {
  if (brand.logo) return <img className="ms-logo" src={'/provider-logos/' + brand.logo} alt="" width={24} height={24} />;
  return <AgentAvatar id={brand.icon} name={brand.name} kind="model" noTile tileSize={24} showTooltip={false} />;
}

const pageSize = 24;
const normalize = (value: string) => value.toLowerCase().replace(/[\s_.-]+/g, '');
const initial = (p: ServiceBrand) => (p.name.match(/^[a-z]/i)?.[0] ?? p.id.match(/^[a-z]/i)?.[0] ?? '#').toUpperCase();

export function ServicePicker({ catalog, onCancel, onSaved, onLogin, forAgent, beforeCatalog }: {
  beforeCatalog?: React.ReactNode;
  forAgent?: import('../../shared/shared-providers').SharedAgent;
  catalog: ServiceBrand[];
  onCancel: () => void;
  onSaved: (provider: ProviderView) => void;
  onLogin: (id: string) => void;
}) {
  const { t, locale } = useTranslation();
  const [query, setQuery] = useState('');
  const [more, setMore] = useState(false);
  const [letter, setLetter] = useState('');
  const [page, setPage] = useState(0);
  const [provider, setProvider] = useState('');
  const [methodKey, setMethodKey] = useState('');
  const [busy, setBusy] = useState(false);
  const brand = catalog.find(p => p.id === provider);
  const method = brand?.methods.find(m => m.key === methodKey);
  const root = useRef<HTMLDivElement>(null);
  const savedScroll = useRef(0);
  const lastButton = useRef<HTMLButtonElement | null>(null);
  const isForm = (method && !method.external) || provider === 'custom';
  const multi = brand && brand.methods.length > 1;
  const sorted = useMemo(() => [...catalog].sort((a, b) => initial(a).localeCompare(initial(b)) ||
    a.name.localeCompare(b.name)), [catalog]);
  const terms = query.trim().split(/\s+/).map(normalize).filter(Boolean);
  const matches = more ? sorted.filter(p => {
    if (letter && initial(p) !== letter) return false;
    if (!terms.length) return true;
    const haystack = normalize([p.id, p.name, p.aliases, p.section === 'local' && t('service.local'),
      ...p.methods.flatMap(m => [m.key, m.label, m.plan && t('service.plans'), ...m.routes.map(r => r.baseUrl)])]
      .filter(Boolean).join('|'));
    return terms.every(term => haystack.includes(term));
  }) : popularServices.flatMap(id => catalog.filter(p => p.id === id));
  const rows = matches.slice(page * pageSize, (page + 1) * pageSize);
  const pages = Math.ceil(matches.length / pageSize);
  const letters = [...new Set(sorted.map(initial))];

  useLayoutEffect(() => {
    const scroll = root.current?.closest('.settings-scroll, .clab-feature-body');
    if (scroll) scroll.scrollTop = provider ? 0 : savedScroll.current;
    if (!provider) {
      lastButton.current?.focus({ preventScroll: true });
      lastButton.current = null;
      savedScroll.current = 0;
    }
  }, [provider, methodKey, more, page]);

  function choose(button: HTMLButtonElement, p?: ServiceBrand) {
    lastButton.current = button;
    savedScroll.current = root.current?.closest('.settings-scroll, .clab-feature-body')?.scrollTop ?? 0;
    setProvider(p?.id ?? 'custom');
    setMethodKey(p?.methods.length === 1 ? p.methods[0].key : '');
  }
  function back() {
    if (!provider && more) {
      setMore(false); setQuery(''); setLetter(''); setPage(0);
      return;
    }
    if (!provider) return onCancel();
    if (!method || !multi) setProvider('');
    setMethodKey('');
  }
  function hint(m: ServiceMethod) {
    if (m.agent) return t('service.nativeHint', { agent: m.agent === 'codex' ? 'Codex' : 'Claude Code' });
    return m.plan ? planHint(m, t) : m.key === 'ollama' ? t('service.localHint') : m.routes[0]?.baseUrl;
  }

  const listTitle = more ? t('service.more') : t('service.pickBrand');
  return <div className="ms-editor" ref={root} data-service-picker>
    <div className="ms-inline ms-crumb">
      <button type="button" className="ms-back" data-service-back onClick={back} disabled={busy}>
        <ChevronLeft size={16} />{provider ? method && multi ? brand.name : listTitle : t('service.back')}
      </button>
      <h3 className="tc-section-title ms-inline">{brand && <ServiceLogo brand={brand} />}
        {brand ? method && multi ? method.label : brand.name : t(provider ? 'service.custom' : more ? 'service.more' : 'service.add')}
      </h3>
    </div>
    {!provider && <>
      {!more && beforeCatalog}
      {more ? <div className="ms-inline ms-directory-tools">
        <SearchField className="ms-brand-search ms-grow" type="search" autoFocus
          value={query} label={t('service.searchProviders')}
          onChange={value => { setQuery(value); setLetter(''); setPage(0); }} />
        <EnumSelect label={t('service.initial')} value={letter} align="end"
          onChange={value => { setLetter(value); setPage(0); }}
          options={[{ value: '', label: t('service.allLetters') }, ...letters.map(value => ({ value, label: value }))]} />
        <span className="tc-hint" role="status">{t('service.total', { n: matches.length })}</span>
      </div> : <div className="ms-between">
        <h4 className="tc-section-title">{t('service.popular')}</h4>
        <button className="ms-inline ms-more" data-service-more type="button" onClick={() => setMore(true)}>
          <Search size={14} aria-hidden="true" />{t('service.more')}<ChevronRight size={15} aria-hidden="true" />
        </button>
      </div>}
      <div className="ms-brands">
        {rows.map(p => <button type="button" key={p.id} data-service-brand={p.id} className="tc-list-item ms-choice"
          onClick={e => choose(e.currentTarget, p)}>
          <ServiceLogo brand={p} />
          <span className="ms-grow"><strong>{p.name}</strong><span className="ms-sub">
            {[...new Set(p.methods.map(m => m.plan ?? (m.routes.length && m.key !== 'ollama' ? t('service.apiKeyMethod') : m.label)))].join(locale === 'en' ? ', ' : '、')}
          </span></span>
          <ChevronRight size={15} className="ms-arrow" aria-hidden="true" />
        </button>)}
      </div>
      {pages > 1 && <div className="ms-inline ms-pages">
        <button type="button" className="tc-icon-btn" aria-label={t('service.prevPage')} title={t('service.prevPage')} disabled={!page}
          onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
        <span className="tc-hint" aria-live="polite">{page + 1} / {pages}</span>
        <button type="button" className="tc-icon-btn" aria-label={t('service.nextPage')} title={t('service.nextPage')} disabled={page + 1 === pages}
          onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
      </div>}
      {!matches.length && <p className="tc-hint" role="status">{t('service.noBrand')}</p>}
      <button className="ms-choice ms-custom" data-service-brand="custom" type="button" onClick={e => choose(e.currentTarget)}>
        <Plus size={20} /><span className="ms-grow">{t('service.custom')}<span className="ms-sub">{t('service.customHint')}</span></span>
        <ChevronRight size={16} className="ms-arrow" />
      </button>
    </>}
    {method?.external && <div className="ms-editor" data-service-native>
      <p className="tc-hint">{t('service.nativeOnly', { name: brand!.name })}</p>
      <div className="clab-setting-surface ms-box">
        <a className="ms-choice" target="_blank" rel="noopener noreferrer" href={method.docs}>
          <span className="ms-grow">{t('service.instructions')}</span><ArrowUpRight size={16} />
        </a>
        <button className="ms-choice" type="button" onClick={() => { setProvider('custom'); setMethodKey(''); }}>
          <span className="ms-grow">{t('service.custom')}<span className="ms-sub">{t('service.alternateEndpoint')}</span></span>
          <ChevronRight size={16} />
        </button>
      </div>
    </div>}
    {brand && !method && <>
      <p className="tc-hint">{t('service.methodPrompt', { name: brand.name })}</p>
      <div className="clab-setting-surface ms-box">
        {brand.methods.map(m => {
          const Icon = m.agent ? UserRound : m.plan ? Ticket : KeyRound;
          return <button key={m.key} className="ms-choice" data-service-method={m.key} type="button"
            onClick={() => m.agent ? onLogin(m.agent) : setMethodKey(m.key)}>
            <Icon size={17} aria-hidden="true" />
            <span className="ms-grow"><strong>{m.label}</strong><span className="ms-sub">{hint(m)}</span></span>
            {m.agent ? <ArrowUpRight size={16} className="ms-arrow" /> : <ChevronRight size={16} className="ms-arrow" />}
          </button>;
        })}
      </div>
    </>}
    {isForm && <SharedServiceEditor key={methodKey || 'custom'} brand={brand} method={method} affected="" forAgent={forAgent}
      onCancel={onCancel} onSaved={onSaved} onBusy={setBusy} />}
  </div>;
}
