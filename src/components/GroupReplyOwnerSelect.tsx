import { useRef, useState } from 'react';
import { Popup } from 'tdesign-react';
import { Check, ChevronDown } from 'lucide-react';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { groupReplyOwnerOf } from '../../shared/group-reply-owner';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';
import { ClabAvatar } from './ClabAvatar';
import { AgentAvatar } from './AgentAvatar';
import type { RegisteredAgent } from '../types';

export interface GroupAssistantBinding {
  name: string;
  agentName?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string | null;
}

export function GroupReplyOwnerSelect({ members, assistant, owner, onChange, disabled, field = false, label, composer }: {
  members: readonly Pick<RegisteredAgent, 'id' | 'name' | 'icon' | 'logoUrl' | 'color'>[];
  assistant?: GroupAssistantBinding;
  owner?: string;
  onChange: (owner: string) => void | Promise<void>;
  disabled?: boolean;
  field?: boolean;
  label?: string;
  composer?: boolean;
}) {
  const { t, locale } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const selected = groupReplyOwnerOf(owner, members.map(member => member.id));
  if (!selected) return null;
  const options = members.map(member => ({
    value: member.id, label: t('chat.groupReply.member', { name: member.name }),
  }));
  if (assistant?.agentName || selected === ASSISTANT_SESSION_ID) {
    options.unshift({
      value: ASSISTANT_SESSION_ID,
      label: assistant?.agentName
        ? t('chat.groupReply.withAgent', { name: assistant.name, agent: assistant.agentName })
        : t('chat.groupReply.unbound', { name: assistant?.name ?? t('chat.groupReply.assistant') }),
    });
  }

  async function save(next: string) {
    if (next === selected) return;
    setSaving(true);
    try { await onChange(next); }
    finally { setSaving(false); }
  }

  if (composer) {
    const name = selected === ASSISTANT_SESSION_ID ? assistant?.name ?? t('chat.groupReply.assistant')
      : members.find(member => member.id === selected)?.name ?? selected;
    const avatar = (id: string) => {
      if (id === ASSISTANT_SESSION_ID) return <ClabAvatar name={assistant?.name ?? name} tileSize={18} />;
      const member = members.find(item => item.id === id);
      return <AgentAvatar id={id} name={member?.name ?? id} icon={member?.icon} src={member?.logoUrl}
        color={member?.color} tileSize={18} showTooltip={false} />;
    };
    const blocked = disabled || saving;
    return <Popup trigger="click" placement="top-left" destroyOnClose overlayClassName="chat-choice-popup"
      visible={open && !blocked} onVisibleChange={value => setOpen(!blocked && value)}
      content={<div className="max-h-[min(50vh,20rem)] w-56 max-w-[80vw] overflow-y-auto p-1"
        data-coordinator-options onKeyDown={e => {
          if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
        }}>
        <div className="group-composer-menu-heading">{t('chat.groupReply.default')}</div>
        {options.map(option => <button type="button" key={option.value} aria-pressed={option.value === selected}
          className="group-composer-option" title={option.label} onClick={() => { setOpen(false); void save(option.value); }}>
          {avatar(option.value)}
          <span>{option.label}</span>
          {option.value === selected && <Check size={14} aria-hidden="true" />}
        </button>)}
      </div>}>
      <button type="button" ref={trigger} data-coordinator-picker disabled={blocked} aria-expanded={open && !blocked}
        aria-label={t('chat.groupReply.lead', { name })} title={t('chat.groupReply.lead', { name })}
        onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}
        className="clab-chip flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-body disabled:opacity-50">
        <span className="group-coordinator-label">{locale === 'en' ? 'Coordinator' : '协调人'}</span>
        {avatar(selected)}<span className="truncate">{name}</span>
        <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-[var(--td-text-color-secondary)]" />
      </button>
    </Popup>;
  }

  return <EnumSelect
    label={label ?? t('chat.groupReply.default')}
    value={selected}
    options={options}
    onChange={next => void save(next)}
    disabled={disabled || saving}
    size={field ? 'field' : 'compact'}
    align={field ? 'start' : 'end'}
    triggerAttrs={{ 'data-group-reply-owner': '' }}
  />;
}
