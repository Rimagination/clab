import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronRight } from 'lucide-react';
import type { CliConfiguredModel, Model, RegisteredAgent } from '../types';
import { useTranslation } from '../i18n';
import { api } from '../api';
import clabCollaborationLogo from '../assets/agent-logos/clab-collaboration.svg';
import { AgentAvatar } from './AgentAvatar';
import { ModelAvatar } from './ModelAvatar';

type GroupComposerModel = Pick<Model, 'modelId' | 'name' | 'providerName'>;
export type GroupModelSelection = { modelId?: string; displayModel?: GroupComposerModel };

export function ComposerMemberAvatar({ member }: { member: RegisteredAgent }) {
  return <AgentAvatar id={member.id} name={member.name} icon={member.icon} src={member.logoUrl}
    color={member.color} tileSize={22} availability={member.status.availability} />;
}

function CollaborationModeAvatar() {
  return <span data-avatar-frame aria-hidden="true" className="relative inline-flex shrink-0 select-none"
    style={{ width: 22, height: 22 }}>
    <img src={clabCollaborationLogo} alt="" draggable={false}
      style={{ display: 'block', width: '100%', height: '100%' }} />
  </span>;
}

export type GroupCatalog = {
  models: Model[]; configured?: CliConfiguredModel[]; defaultModel?: string;
  selectable?: boolean; manual?: boolean; source?: string; note?: string;
};

export async function loadGroupCatalog(member: RegisteredAgent, signal: AbortSignal, refresh = false): Promise<GroupCatalog> {
  const response = await api.get('/api/agents/' + encodeURIComponent(member.id) + '/models' + (refresh ? '?refresh=1' : ''), { signal });
  if (!response.ok) throw new Error('未能读取模型清单。');
  let data = await response.json();
  if (member.kind === 'sdk' && (member.sdkProvider ?? 'tencent') === 'tencent' && !data.models?.length) {
    const platform = await api.get('/api/models', { signal });
    if (platform.ok) data = { ...data, ...await platform.json(), selectable: true };
  }
  return { ...data, models: data.models ?? [] };
}

export function GroupComposerMenu({ sessionId, members, defaultLabel, defaultReplyName, selected, selections, onToggle, onSelect, onDone }: {
  sessionId?: string;
  members: RegisteredAgent[];
  defaultLabel: string;
  defaultReplyName?: string;
  selected: RegisteredAgent[];
  selections: ReadonlyMap<string, GroupModelSelection>;
  onToggle: (member?: RegisteredAgent) => void;
  onSelect: (member: RegisteredAgent, selection: GroupModelSelection) => void;
  onDone: () => void;
}) {
  const { locale, t } = useTranslation();
  const en = locale === 'en';
  const [member, setMember] = useState<RegisteredAgent | undefined>();
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<GroupCatalog>();
  const [defaults, setDefaults] = useState<Record<string,string>>({});
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    void api.get('/api/team-blueprints/' + encodeURIComponent(sessionId) + '/models', {signal:controller.signal})
      .then(r => r.ok ? r.json() : undefined)
      .then(data => { if (!controller.signal.aborted) setDefaults(data?.defaults ?? {}); }).catch(() => {});
    return () => controller.abort();
  }, [sessionId]);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!member) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const data = await loadGroupCatalog(member, controller.signal);
        if (!controller.signal.aborted) setCatalog(data);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    })();
    return () => controller.abort();
  }, [member]);

  if (!member) return <>
    <div className="group-composer-menu-heading">
      <span>{selected.length > 1
        ? (en ? 'Separate replies this time' : '本轮由所选成员分别回复')
        : (en ? 'For this message' : '本轮点名')}</span>
      <button type="button" className="tc-icon-btn ml-auto shrink-0 px-2 text-secondary" onClick={onDone}>
        {en ? 'Done' : '完成'}
      </button>
    </div>
    <div className="group-composer-menu-scroll">
      <button type="button" className="group-composer-option" aria-pressed={!selected.length} title={defaultLabel}
        onClick={() => { onToggle(); onDone(); }}>
        <CollaborationModeAvatar /><span>{en ? 'Group default' : '群默认'} {defaultLabel}</span>
        {defaultReplyName && <small>{t('chat.groupReply.lead', { name: defaultReplyName })}</small>}
        {!selected.length && <Check size={15} aria-hidden="true" />}
      </button>
      {members.map(agent => {
        const checked = selected.some(item => item.id === agent.id);
        const choice = checked ? selections.get(agent.id) : undefined;
        const model = choice?.displayModel;
        const label = choice?.modelId ? model?.name || choice.modelId
          : checked ? (en ? 'Default' : '默认') : (en ? 'Model' : '模型');
        const modelLabel = en ? `Choose model for ${agent.name}` : `选择 ${agent.name} 的模型`;
        return <div key={agent.id} className="flex items-center">
          <button type="button" className="group-composer-option min-w-0" aria-pressed={checked}
            onClick={() => onToggle(agent)}>
            <ComposerMemberAvatar member={agent} />
            <span>{agent.name}</span>
            {checked && <Check size={15} className="text-[var(--td-brand-color)]" aria-hidden="true" />}
          </button>
          {(!selected.length || checked) &&
            <button type="button" className="tc-icon-btn group-composer-model-choice h-8 shrink-0 gap-1 px-2 text-secondary"
              aria-label={modelLabel} title={model ? `${modelLabel} (${model.name})` : modelLabel} onClick={() => {
                setCatalog(undefined);
                setError(false);
                setQuery('');
                setMember(agent);
              }}>
              {model && <ModelAvatar id={model.modelId} name={model.name} provider={model.providerName} size={16} />}
              <span className="truncate">{label}</span><ChevronRight className="shrink-0" size={14} aria-hidden="true" />
            </button>}
        </div>;
      })}
    </div>
  </>;

  const selection = selections.get(member.id);
  const models = new Map<string, GroupComposerModel>();
  for (const { modelId, name, providerName, enabled } of catalog?.models ?? []) {
    if (enabled !== false) models.set(modelId, { modelId, name: name || modelId, providerName });
  }
  for (const { id, label } of catalog?.configured ?? []) {
    models.set(id, { modelId: id, name: label || id });
  }
  const defaultId = defaults[member.id] || catalog?.defaultModel;
  const defaultModel = defaultId ? models.get(defaultId) ?? { modelId: defaultId, name: defaultId } : undefined;
  const filter = query.trim().toLowerCase();
  const choices = catalog?.selectable === false ? [] : [...models.values()].filter(({ modelId, name }) =>
    `${name} ${modelId}`.toLowerCase().includes(filter));
  function pick(model?: GroupComposerModel) {
    // 默认选项只展示当前名称，由服务端按本群设置解析。
    if (!member) return;
    onSelect(member, { modelId: model?.modelId, displayModel: model ?? defaultModel });
    if (selected.length > 1) setMember(undefined);
    else onDone();
  }
  const manualModel = { modelId: query.trim(), name: query.trim() };

  return <>
    <div className="group-composer-menu-heading">
      <button type="button" className="tc-icon-btn h-8 w-8" onClick={() => setMember(undefined)}
        aria-label={en ? 'Back to members' : '返回成员列表'}><ArrowLeft size={16} /></button>
      <span className="truncate">{member.name}</span>
    </div>
    <button type="button" className="group-composer-option" onClick={() => pick()}
      disabled={member.id === 'qoder' && catalog?.models?.some(model => model.modelId.toLowerCase() === 'auto' && model.enabled === false)}>
      {defaultModel && <ModelAvatar id={defaultModel.modelId} name={defaultModel.name} provider={defaultModel.providerName} size={18} />}
      <span>{en ? 'Default model' : '默认模型'}</span>
      {defaultModel && <small title={defaultModel.modelId}>{defaultModel.name}</small>}
      {selected.some(agent => agent.id === member.id) && !selection?.modelId && <Check size={15} aria-hidden="true" />}
    </button>
    {error ? <p className="group-composer-menu-heading" role="status">{en ? 'Model list unavailable' : '暂时无法读取模型清单'}</p>
      : !catalog ? <p className="group-composer-menu-heading" role="status">{en ? 'Loading models…' : '正在读取模型…'}</p>
      : <>
        {(catalog.selectable !== false && models.size > 7) || catalog.manual ? <input type="search" className="tc-input group-composer-search"
          aria-label={catalog.manual ? (en ? 'Model ID' : '模型名称或 ID') : (en ? 'Search models' : '搜索模型')}
          placeholder={catalog.manual ? (en ? 'Enter model ID' : '输入模型名称或 ID') : (en ? 'Search models' : '搜索模型')}
          value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && catalog.manual && query.trim()) { event.preventDefault(); pick(models.get(query.trim()) ?? manualModel); }
          }} /> : null}
        <div className="group-composer-menu-scroll">
          {choices.map(model => <button type="button" key={model.modelId} className="group-composer-option" title={model.modelId}
            onClick={() => pick(model)}>
            <ModelAvatar id={model.modelId} name={model.name} provider={model.providerName} size={18} />
            <span>{model.name}</span>
            {selection?.modelId === model.modelId && <Check size={15} aria-hidden="true" />}
          </button>)}
          {catalog.manual && query.trim() && !models.has(query.trim()) && <button type="button" className="group-composer-option"
            onClick={() => pick(manualModel)}>
            <ModelAvatar id={manualModel.modelId} size={18} />
            <span>{en ? 'Use' : '使用'} {query.trim()}</span>
          </button>}
          {!choices.length && !catalog.manual && <p className="group-composer-menu-heading" role="status">
            {filter ? (en ? 'No matching models' : '没有匹配的模型')
              : (en ? 'Model managed by the agent' : '模型由此成员的客户端管理')}
          </p>}
        </div>
      </>}
  </>;
}
