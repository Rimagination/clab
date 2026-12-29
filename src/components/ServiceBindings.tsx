import { useState } from 'react';
import { sharedProviderAgents as names, type ContactChange, type ProviderSettings, type ProviderView, type SharedAgent } from '../../shared/shared-providers';
import { contactEndpoint, endpointForAgent } from '../../shared/provider-endpoints';
import { protocols } from './SharedServiceEditor';
import { EnumSelect } from './EnumSelect';
import { ChevronLeft, MessageCircle } from 'lucide-react';
import { useTranslation } from '../i18n';
import { AgentAvatar } from './AgentAvatar';
import { activeModels } from '../../shared/shared-providers';

export const agentIds = Object.keys(names) as SharedAgent[];
export const compatible = (a: SharedAgent, p: ProviderView) => !!endpointForAgent(a, p);
export const linked = (state: ProviderSettings, id: string) => agentIds.filter(a => state.bindings[a]?.providerId === id);
export const agentNames = (agents: SharedAgent[]) => agents.map(a => names[a]).join(', ');

export type BindingEdit = { agent: SharedAgent; providerId: string | null; nativeOnly?: boolean };
type Props = {
  state: ProviderSettings;
  save: (edits: BindingEdit[], contact?: ContactChange) => void;
  cancel: () => void;
};

function requiredProtocol(a: SharedAgent, keyLabel: string) {
  if (a === 'codex') return 'OpenAI Responses';
  if (a === 'opencode') return 'OpenAI Chat Completions';
  if (a === 'claude') return 'Anthropic Messages';
  return 'Chat Completions / Responses / Messages' + (a === 'deepseek-harness' ? ' (' + keyLabel + ')' : '');
}

export function AgentSources({ state, save }: Pick<Props, 'state' | 'save'>) {
  const { t } = useTranslation();
  return <>
    <p className="tc-hint">{t('service.sourcesHint')}</p>
    <div className="clab-setting-surface ms-box" data-agent-sources>
      {agentIds.map(a => {
        const binding = state.bindings[a];
        const allowFallback = a !== 'opencode' && state.fallbackProviderId !== null;
        const fallback = allowFallback && !state.nativeOnly?.includes(a);
        const value = binding?.providerId ?? (fallback ? 'auto' : 'native');
        const selected = state.providers.find(p => p.id === binding?.providerId);
        const hint = selected ? activeModels(selected).join(', ') || t('service.noneActive')
          : t(a === 'opencode' ? 'service.openCodeHint' : a === 'codex' ? 'service.codexHint' : 'service.sourceHint');
        return <div key={a} className="ms-inline ms-source-row" data-agent-source={a}>
          <AgentAvatar id={a} name={names[a]} tileSize={22} />
          <div className="ms-grow">{names[a]}<span className="ms-sub ms-clip" title={hint}>{hint}</span></div>
          <EnumSelect showHints label={names[a] + ' ' + t('service.sources')} value={value}
            onChange={next => {
              if (next !== value) save([{ agent: a, providerId: next === 'native' || next === 'auto' ? null : next, nativeOnly: next === 'native' }]);
            }}
            options={[
              { value: 'native', label: t('service.native'), hint: t('service.sourceOnly') },
              ...(allowFallback ? [{ value: 'auto', label: t('service.autoSource'), hint: t('service.autoSourceHint') }] : []),
              ...state.providers.map(p => {
                const models = activeModels(p);
                const supported = compatible(a, p);
                return { value: p.id, label: p.name, disabled: !supported || !models.length,
                  hint: !supported ? t('service.requires', { protocol: requiredProtocol(a, t('service.apiKeyMethod')) })
                    : models.length ? models.join(', ') : t('service.noneActive') };
              }),
            ]} />
        </div>;
      })}
    </div>
    <p className="tc-hint">{t('service.scope')}</p>
  </>;
}

export function ServiceBindings({ state, provider, save, cancel }: Props & { provider: ProviderView }) {
  const { t } = useTranslation();
  const original = linked(state, provider.id);
  const [checked, setChecked] = useState(original);
  const [enabled, setEnabled] = useState(!!provider.contactModels);
  const available = activeModels(provider);
  const previous = provider.contactModels ?? null;
  const models = enabled ? available.filter(id => id !== provider.model) : null;
  const contact = JSON.stringify(previous) === JSON.stringify(models) ? undefined : { providerId: provider.id, previous, models };
  const direct = contactEndpoint(provider);
  const canUse = agentIds.filter(a => compatible(a, provider));
  const excluded = agentIds.filter(a => !canUse.includes(a));
  const current = (a: SharedAgent) => state.providers.find(p => p.id === state.bindings[a]?.providerId)?.name;
  const changes: BindingEdit[] = canUse.flatMap(agent => {
    const was = original.includes(agent);
    if (was === checked.includes(agent)) return [];
    return [{ agent, providerId: was ? null : provider.id, nativeOnly: was }];
  });
  return <div className="ms-assign">
    <div className="ms-between">
      <div className="ms-inline ms-crumb ms-grow">
        <button type="button" className="ms-back" data-service-back onClick={cancel}>
          <ChevronLeft size={16} />{t('service.back')}
        </button>
        <h3 className="tc-section-title ms-title">{provider.name}</h3>
      </div>
      <button type="button" className="tc-btn-brand" data-save-bindings disabled={!changes.length && !contact}
        onClick={() => save(changes, contact)}>{t('service.apply')}</button>
    </div>
    <div className="ms-inline ms-active-models" data-service-enabled-models>
      <span className="ms-sub">{t('service.enabledModels')}</span>
      {available.length ? available.map(id => <span className="ms-model-chip" key={id}>{id}</span>) : t('service.noneActive')}
    </div>
    <div className="clab-setting-surface ms-options">
      <label className={direct ? 'ms-choice tc-list-item' : 'ms-choice'} data-available={!!direct}>
        <MessageCircle size={16} />
        <span className="ms-grow"><strong>{t('service.direct')}</strong>
          <span className="ms-sub">{t(direct ? 'service.contactHint' : 'service.contactUnavailable')}</span>
        </span>
        <input type="checkbox" data-service-contact checked={enabled} disabled={!direct}
          onChange={e => setEnabled(e.target.checked)} />
      </label>
    </div>
    <div>
      <h3 className="tc-section-title">{t('service.bindings')}</h3>
      <p className="ms-sub">{t('service.linkHint', { name: provider.name })}</p>
    </div>
    <div className="clab-setting-surface ms-options" data-shared-bindings>
      {canUse.map(a => <div key={a} data-shared-binding={a}>
        <label className={available.length || original.includes(a) ? 'ms-choice tc-list-item' : 'ms-choice'}>
          <AgentAvatar id={a} name={names[a]} tileSize={22} noTile />
          <span className="ms-grow">{names[a]}
            <span className="ms-sub">{original.includes(a) === checked.includes(a)
              ? t('service.current', { name: current(a) ?? t('service.ownShort') })
              : t('service.pending', { from: current(a) ?? t('service.ownShort'), to: checked.includes(a) ? provider.name : t('service.ownShort') })}</span>
          </span>
          <span className="ms-route-name">{protocols[endpointForAgent(a, provider)!.protocol]}</span>
          <input type="checkbox" disabled={!available.length && !original.includes(a)} checked={checked.includes(a)}
            onChange={e => setChecked(e.target.checked ? [...checked, a] : checked.filter(id => id !== a))} />
        </label>
      </div>)}
      {excluded.map(a => <div className="ms-choice" data-incompatible-agent={a} key={a} data-available="false">
        <AgentAvatar id={a} name={names[a]} tileSize={22} />
        <span className="ms-grow">{names[a]}<span className="ms-sub">{t('service.requires', { protocol: requiredProtocol(a, t('service.apiKeyMethod')) })}</span></span>
        <input type="checkbox" disabled aria-label={names[a]} />
      </div>)}
    </div>
    <p className="tc-hint">{t('service.scope')}</p>
    {contact && !enabled && <p className="tc-hint">{t('service.contactOff')}</p>}
  </div>;
}
