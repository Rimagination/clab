import { useId } from 'react';
import { effortLabel } from '../../shared/model-effort';
import { ChevronRight, Split, Users } from 'lucide-react';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { useTranslation } from '../i18n';
import { modelName } from '../modelPresentation';
import { groupModeLabel, type OrchestrationMode, type RegisteredAgent } from '../types';
import { ComposerMemberAvatar, selectedGroupEffort, type GroupModelSelection } from './GroupComposerMenu';
import { MemberModel, type useGroupDefaultModels } from './GroupDefaultModels';
import { GroupReplyOwnerSelect, type GroupAssistantBinding } from './GroupReplyOwnerSelect';
import { ModelAvatar } from './ModelAvatar';

export interface GroupControls {
  mode: OrchestrationMode;
  owner?: string;
  members: Pick<RegisteredAgent, 'id' | 'name' | 'icon' | 'logoUrl' | 'color'>[];
  assistant?: GroupAssistantBinding;
  models: ReturnType<typeof useGroupDefaultModels>;
  profileModels?: Readonly<Record<string, string>>;
  disabled: boolean;
  onOwnerChange: (id: string) => Promise<void>;
  onSettings: () => void;
}

export function GroupComposerControls({ controls, members, targets, selections }: {
  controls: GroupControls;
  members: RegisteredAgent[];
  targets: RegisteredAgent[];
  selections: ReadonlyMap<string, GroupModelSelection>;
}) {
  const en = useTranslation().locale === 'en';
  const { mode, owner, assistant, models, disabled, onOwnerChange, onSettings } = controls;
  const coordinator = members.find(member => member.id === owner);
  const personal = owner === ASSISTANT_SESSION_ID;
  const modeLabel = groupModeLabel(mode, en);
  const modeLabelId = useId();
  const settingsTitle = en ? `Open collaboration settings (${modeLabel})` : `智能体协作（${modeLabel}）`;
  const named = targets.length === 1 ? targets[0] : undefined;
  const selection = named && selections.get(named.id);
  const namedModel = named && (selection?.modelId || models.defaults?.[named.id] || selection?.displayModel?.modelId);
  const namedEffort = named && selectedGroupEffort(selection, models.defaults?.[named.id], models.efforts?.[named.id]);
  const namedLabel = namedModel && modelName(namedModel, selection?.displayModel?.modelId === namedModel ? selection.displayModel.name : undefined);

  return <div className="group-composer-controls" data-group-controls>
    {(targets.length > 0 || owner) && <div className="group-composer-scope">
      {targets.length ? <div className="flex h-8 min-w-0 items-center gap-1.5 px-2 text-body" data-group-this-turn
        title={targets.map(member => member.name).join(en ? ', ' : '、')}>
        <span className="group-coordinator-label">{en ? 'This turn' : '本轮'}</span>
        {named ? <>
          <ComposerMemberAvatar member={named} size={18} /><span className="truncate">{named.name}</span>
          {namedModel && namedLabel && <>
            <ModelAvatar agentId={named.id} id={namedModel} name={namedLabel} size={18} />
            <span className="truncate" title={namedLabel}>{namedLabel}</span>
            {namedEffort && <span className="shrink-0 text-[var(--td-text-color-secondary)]">
              {effortLabel(namedEffort, namedEffort, en)}
            </span>}
          </>}
        </> : <>
          <Users size={16} className="shrink-0" />
          <span className="truncate">{en ? `${targets.length} separate replies` : `${targets.length} 人分别回复`}</span>
        </>}
      </div> : <>
        <GroupReplyOwnerSelect composer members={controls.members} assistant={assistant} owner={owner}
          disabled={disabled || models.saving} onChange={onOwnerChange} />
        {personal ? <span className="flex min-w-0 items-center gap-1.5 px-2 text-body text-[var(--td-text-color-secondary)]"
          title={assistant?.agentName}>
          {assistant?.agentId && assistant.model && <ModelAvatar agentId={assistant.agentId} id={assistant.model} size={18} />}
          <span className="truncate">{!assistant?.agentName ? (en ? 'No agent bound' : '未绑定 Agent')
            : assistant.model ? modelName(assistant.model) : assistant.agentName}</span>
          {assistant?.model && assistant.reasoningEffort && <span className="shrink-0">
            {effortLabel(assistant.reasoningEffort, assistant.reasoningEffort, en)}
          </span>}
        </span> : coordinator && models.defaults ?
          <MemberModel key={coordinator.id} composer member={coordinator} model={models.defaults[coordinator.id] || ''}
            profileModel={controls.profileModels?.[coordinator.id]}
            effort={models.efforts?.[coordinator.id]} disabled={disabled || models.saving}
            onChange={(id, effort) => void models.save(coordinator.id, id, effort)} />
          : models.error && <button type="button" className="clab-chip h-8 truncate rounded-lg px-2 text-secondary"
              title={models.error} onPointerDown={event => { if (event.button === 0) { event.preventDefault(); models.reload(); } }}
              onClick={event => { if (event.detail === 0) models.reload(); }}>{en ? 'Retry models' : '重新读取模型'}</button>}
      </>}
    </div>}
    <button type="button" className="clab-chip group-composer-settings" data-group-mode-link={mode}
      onPointerDown={event => { if (event.button === 0) { event.preventDefault(); onSettings(); } }}
      onClick={event => { if (event.detail === 0) onSettings(); }}
      aria-label={en ? 'Open collaboration settings' : '智能体协作'} aria-describedby={modeLabelId}
      aria-haspopup="dialog" title={settingsTitle}>
      <Split size={16} aria-hidden="true" /><span id={modeLabelId}>{modeLabel}</span><ChevronRight size={14} aria-hidden="true" />
    </button>
  </div>;
}
