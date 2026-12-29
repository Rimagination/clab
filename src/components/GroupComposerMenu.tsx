import { configuredModelExtras, modelName, modelReasoning, uniqueCatalogModels } from '../modelPresentation';
import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronRight } from 'lucide-react';
import type { Model, RegisteredAgent } from '../types';
import { useNavigate } from 'react-router-dom';
import { agentCatalogKey, loadAgentCatalog, probeAgentModel, type AgentCatalog } from '../agentModels';
import { ModelSelectPopup } from './ModelSelectPopup';
import { useTranslation } from '../i18n';
import { api } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { ModelAvatar } from './ModelAvatar';

type GroupComposerModel = Pick<Model, 'modelId' | 'name' | 'providerName'>;
export type GroupModelSelection = { modelId?: string; reasoningEffort?: string; displayModel?: GroupComposerModel };
export type GroupModelSettings = { defaults: Record<string, string>; efforts?: Record<string, string> };

export function selectedGroupEffort(selection: GroupModelSelection | undefined, pinned?: string, saved?: string) {
  // An explicit empty string requests the agent default just for this turn.
  return selection?.reasoningEffort ?? (!selection?.modelId || selection.modelId === pinned ? saved : undefined);
}

export function ComposerMemberAvatar({ member, size = 22 }: { member: RegisteredAgent; size?: number }) {
  return <AgentAvatar id={member.id} name={member.name} icon={member.icon} src={member.logoUrl}
    color={member.color} tileSize={size} availability={member.status.availability} />;
}


export type GroupCatalog = AgentCatalog;

export function groupModelName(id: string) {
  return modelName(id);
}

export async function loadGroupCatalog(member: RegisteredAgent, signal: AbortSignal, refresh = false): Promise<GroupCatalog> {
  let data = await loadAgentCatalog(member.id, refresh, signal);
  if (member.kind === 'sdk' && (member.sdkProvider ?? 'tencent') === 'tencent' && !data.models.length && !data.sharedProvider) {
    const platform = await api.get(refresh ? '/api/models?refresh=1' : '/api/models', { signal });
    if (platform.ok) {
      const { models, defaultModel, error } = await platform.json();
      if (Array.isArray(models)) data = { ...data, models: uniqueCatalogModels(models), defaultModel: defaultModel || data.defaultModel,
        selectable: true, source: 'catalog', manual: false, note: typeof error === 'string' ? error : undefined };
    }
  }
  const models: Model[] = data.models ?? [];
  // Resolve duplicates before search can hide the catalog entry or its provider.
  return { ...data, models, configured: configuredModelExtras(models, data.configured) };
}

export function GroupComposerMenu({ sessionId, members, activeIndex, selected, selections, modelMemberId, onModel, onSelect, onDone }: {
  sessionId?: string;
  members: RegisteredAgent[];
  activeIndex: number;
  selected: RegisteredAgent[];
  selections: ReadonlyMap<string, GroupModelSelection>;
  modelMemberId?: string;
  onModel: (id?: string) => void;
  onSelect: (member: RegisteredAgent, selection?: GroupModelSelection) => void;
  onDone: () => void;
}) {
  const en = useTranslation().locale === 'en';
  const member = members.find(agent => agent.id === modelMemberId);
  return <div className="group-composer-menu group-composer-models" data-composer-mentions
    data-group-model-menu={member ? '' : undefined}>
    {member ? <GroupMentionModels key={member.id} member={member} sessionId={sessionId}
      selection={selections.get(member.id)} onBack={() => onModel()} onSelect={onSelect} onDone={onDone} /> :
      <div className="group-composer-menu-scroll" role="listbox" aria-label={en ? 'Group members' : '可提及的群成员'}>
        {members.map((agent, index) => {
          const choice = selections.get(agent.id);
          const model = choice?.displayModel;
          const modelLabel = en ? `Choose model for ${agent.name}` : `选择 ${agent.name} 的模型`;
          return <div key={agent.id} className="flex items-center">
            <button type="button" role="option" className="group-composer-option min-w-0"
              aria-selected={index === activeIndex} data-mention-name={agent.name}
              onPointerDown={event => event.preventDefault()} onClick={() => onSelect(agent)}>
              <ComposerMemberAvatar member={agent} /><span>{agent.name}</span>
              {selected.some(item => item.id === agent.id) && <Check size={15} aria-hidden="true" />}
            </button>
            <button type="button" className="tc-icon-btn group-composer-model-choice h-8 shrink-0 gap-1 px-2 text-secondary"
              aria-label={modelLabel} title={model ? `${modelLabel} (${model.name})` : modelLabel} onClick={() => onModel(agent.id)}>
              {model && <ModelAvatar agentId={agent.id} id={model.modelId} name={model.name} provider={model.providerName} size={16} />}
              <span className="truncate">{model?.name || choice?.modelId || (en ? 'Model' : '模型')}</span>
              <ChevronRight className="shrink-0" size={14} aria-hidden="true" />
            </button>
          </div>;
        })}
        {!members.length && <p className="group-composer-menu-heading" role="status">{en ? 'No matching members' : '没有匹配的群成员'}</p>}
      </div>}
  </div>;
}

function GroupMentionModels({ sessionId, member, selection, onBack, onSelect, onDone }: {
  sessionId?: string;
  member: RegisteredAgent;
  selection?: GroupModelSelection;
  onBack: () => void;
  onSelect: (member: RegisteredAgent, selection: GroupModelSelection) => void;
  onDone: () => void;
}) {
  const { locale, t } = useTranslation();
  const navigate = useNavigate();
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState(false);
  const en = locale === 'en';
  const catalogKey = agentCatalogKey(member);
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<GroupCatalog>();
  const [settings, setSettings] = useState<GroupModelSettings>();
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    void api.get('/api/team-blueprints/' + encodeURIComponent(sessionId) + '/models', {signal:controller.signal})
      .then(r => r.ok ? r.json() : undefined)
      .then(data => { if (!controller.signal.aborted) setSettings(data); }).catch(() => {});
    return () => controller.abort();
  }, [sessionId]);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    setError(false);
    void (async () => {
      try {
        const data = await loadGroupCatalog(member, controller.signal, refresh > 0);
        if (!controller.signal.aborted) setCatalog(data);
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setPending(false);
      }
    })();
    return () => controller.abort();
  }, [catalogKey, refresh]);

  const models = new Map<string, GroupComposerModel>();
  for (const { modelId, name, providerName, enabled } of catalog?.models ?? []) {
    if (enabled !== false) models.set(modelId, { modelId, name: modelName(modelId, name), providerName });
  }
  for (const { id, label } of catalog?.configured ?? []) {
    models.set(id, { modelId: id, name: modelName(id, label) });
  }
  const pinned = settings?.defaults?.[member.id];
  const defaultId = pinned || catalog?.defaultModel;
  const defaultModel = defaultId ? models.get(defaultId) ?? { modelId: defaultId, name: groupModelName(defaultId) } : undefined;
  const activeId = selection?.modelId || defaultId || '';
  const reasoning = modelReasoning(member.id, activeId, catalog?.models ?? [], en);
  const effort = selectedGroupEffort(selection, pinned, settings?.efforts?.[member.id]);
  const currentEffort = reasoning?.levels.find(level => level.value === effort);
  const filter = query.trim().toLowerCase();
  const readonly = catalog?.selectable === false;
  const matches = (id: string, name: string) => !filter || (modelName(id, name) + ' ' + name + ' ' + id).toLowerCase().includes(filter);
  const choices = readonly ? [] : catalog?.models.filter(m => m.enabled !== false && matches(m.modelId, m.name)) ?? [];
  const configured = readonly ? [] : catalog?.configured.filter(m => matches(m.id, m.label)) ?? [];
  function pick(model?: GroupComposerModel) {
    // 默认选项只展示当前名称，由服务端按本群设置解析。
    onSelect(member, { modelId: model?.modelId, displayModel: model ?? defaultModel,
      reasoningEffort: (model?.modelId || defaultId) === activeId ? selection?.reasoningEffort : undefined });
  }
  const refreshModels = () => setRefresh(n => n + 1);
  const empty = !choices.length && !configured.length && !catalog?.manual;
  const shared = catalog?.sharedProvider;
  const hint = shared ? t(!shared.available ? 'chat.input.sharedModelUnavailable'
    : shared.automatic ? 'chat.input.sharedModelFallback' : 'chat.input.sharedModelBound', { provider: shared.name })
    : filter && empty ? (en ? 'No matching models' : '没有匹配的模型')
    : catalog?.note || (empty && !readonly ? t('chat.input.noDiscoveredModels') : undefined);

  return <>
    <div className="group-composer-menu-heading">
      <button type="button" className="tc-icon-btn h-8 w-8" onClick={onBack}
        aria-label={en ? 'Back to members' : '返回成员列表'} title={en ? 'Back to members' : '返回成员列表'}><ArrowLeft size={16} /></button>
      <span className="truncate">{member.name}</span>
    </div>
    <button type="button" className="group-composer-option" onClick={() => pick()}
      disabled={member.id === 'qoder' && catalog?.models?.some(model => model.modelId.toLowerCase() === 'auto' && model.enabled === false)}>
      {defaultModel && <ModelAvatar agentId={member.id} id={defaultModel.modelId} name={defaultModel.name} provider={defaultModel.providerName} size={18} />}
      <span>{en ? 'Default model' : '默认模型'}</span>
      {defaultModel && <small title={defaultModel.name}>{defaultModel.name}</small>}
      {!selection?.modelId && <Check size={15} aria-hidden="true" />}
    </button>
    {error ? <div className="group-composer-menu-heading" role="status">
      {en ? 'Model list unavailable' : '暂时无法读取模型清单'}
      <button type="button" className="tc-btn-secondary ml-auto" onClick={refreshModels}>{t("chat.input.refreshModels")}</button>
    </div> : !catalog ? <p className="group-composer-menu-heading" role="status">{t("chat.input.discoveringModels")}</p> : <>
      {!readonly && models.size > 7 && <input type="search" className="tc-input group-composer-search"
        aria-label={en ? 'Search models' : '搜索模型'} placeholder={en ? 'Search models' : '搜索模型'}
        value={query} onChange={event => setQuery(event.target.value)} />}
      <ModelSelectPopup inline agentId={member.id} models={choices} configuredModels={configured} value={selection?.modelId ?? ""}
        reasoning={reasoning && activeId ? {
          ...reasoning, value: currentEffort?.value ?? '', modelName: models.get(activeId)?.name || modelName(activeId),
          onChange: value => onSelect(member, { modelId: selection?.modelId,
            displayModel: models.get(activeId) ?? defaultModel, reasoningEffort: value }),
        } : undefined}
        manual={catalog.manual} readonly={readonly} note={hint} refreshing={pending} onRefresh={refreshModels}
        onClose={onDone} onSelectUnverified={id => probeAgentModel(member.id, id)}
        onChange={id => pick(models.get(id) ?? { modelId: id, name: modelName(id) })}
        onAddModel={() => { onDone(); navigate('/settings?section=providers&sources=1'); }} />
    </>}
  </>;
}
