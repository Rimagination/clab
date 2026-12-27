import { useState } from 'react';
import { sharedProviderAgents as names, type ContactChange, type ProviderSettings, type ProviderView, type SharedAgent } from '../../shared/shared-providers';
import { contactEndpoint, endpointForAgent } from '../../shared/provider-endpoints';
import { protocols } from './SharedServiceEditor';
import { MessageCircle } from 'lucide-react';
import { useTranslation } from '../i18n';
import { AgentAvatar } from './AgentAvatar';
import { activeModels } from '../../shared/shared-providers';

export const agentIds = Object.keys(names) as SharedAgent[];
export const compatible = (a: SharedAgent, p: ProviderView) => !!endpointForAgent(a, p);
export const linked = (state: ProviderSettings, id: string) => agentIds.filter(a => state.bindings[a]?.providerId === id);
export const agentNames = (agents: SharedAgent[]) => agents.map(a => names[a]).join(', ');

export type BindingEdit = { agent: SharedAgent; providerId: string | null };
type Props = {
  state: ProviderSettings;
  save: (edits: BindingEdit[], contact?: ContactChange) => void;
  cancel: () => void;
};
function Actions({ cancel, save, changes, contact }: Omit<Props, 'state'> & { changes: BindingEdit[]; contact?: ContactChange }) {
  const { t } = useTranslation();
  return <div className="ms-actions">
    <button type="button" className="tc-btn-secondary" onClick={cancel}>{t('settings.common.cancel')}</button>
    <button type="button" className="tc-btn-brand" data-save-bindings disabled={!changes.length && !contact}
      onClick={() => save(changes, contact)}>{t('service.apply')}</button>
  </div>;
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
    return [{ agent, providerId: was ? null : provider.id }];
  });
  return <>
    <h3 className="tc-section-title ms-title">{provider.name}</h3>
    <div className="clab-setting-surface ms-box">
      <label className="ms-choice" data-available={!!direct}>
        <MessageCircle size={16} />
        <span className="ms-grow"><strong>{t('service.direct')}</strong>
          <span className="ms-sub">{t(direct ? 'service.contactHint' : 'service.contactUnavailable')}</span>
        </span>
        <input type="checkbox" data-service-contact checked={enabled} disabled={!direct}
          onChange={e => setEnabled(e.target.checked)} />
      </label>
      {enabled && <div className="ms-field ms-protocol">{t('service.directModels')}
        <span className="tc-hint">{available.join(', ') || t('service.noneActive')}</span>
      </div>}
    </div>
    <h3 className="tc-section-title">{t('service.bindings')}</h3>
    <p className="tc-hint">{t('service.linkHint', { name: provider.name })}</p>
    {canUse.length > 0 && <div className="clab-setting-surface ms-box" data-shared-bindings>
      {canUse.map(a => <div key={a} data-shared-binding={a}>
        <label className="ms-choice">
          <AgentAvatar id={a} name={names[a]} tileSize={22} />
          <span className="ms-grow">{names[a]}
            <span className="ms-sub">{t('service.current', { name: current(a) ?? t('service.ownShort') })}</span>
          </span>
          <span className="ms-route-name">{protocols[endpointForAgent(a, provider)!.protocol]}</span>
          <input type="checkbox" checked={checked.includes(a)}
            onChange={e => setChecked(e.target.checked ? [...checked, a] : checked.filter(id => id !== a))} />
        </label>
      </div>)}
    </div>}
    {excluded.length > 0 && <p className="tc-hint">{t('service.incompatible', { names: agentNames(excluded) })}</p>}
    {contact && !enabled && <p className="tc-hint">{t('service.contactOff')}</p>}
    {changes.length > 0 && <div role="status" className="ms-notice">
      {changes.map(({ agent, providerId }) => <p key={agent}>
        {t('service.switch', { agent: names[agent], from: current(agent) ?? t('service.ownShort'), to: providerId ? provider.name : t('service.ownShort') })}
      </p>)}
      {state.fallbackProviderId !== null && changes.some(c => !c.providerId) && <p>{t('service.fallbackHint')}</p>}
    </div>}
    <Actions changes={changes} contact={contact} save={save} cancel={cancel} />
  </>;
}
