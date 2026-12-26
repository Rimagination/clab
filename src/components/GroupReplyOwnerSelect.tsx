import { useState } from 'react';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { groupReplyOwnerOf } from '../../shared/group-reply-owner';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';

export interface GroupAssistantBinding {
  name: string;
  agentName?: string;
}

export function GroupReplyOwnerSelect({ members, assistant, owner, onChange, disabled, field = false }: {
  members: readonly { id: string; name: string }[];
  assistant?: GroupAssistantBinding;
  owner?: string;
  onChange: (owner: string) => void | Promise<void>;
  disabled?: boolean;
  field?: boolean;
}) {
  const { t } = useTranslation();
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

  return <EnumSelect
    label={t('chat.groupReply.default')}
    value={selected}
    options={options}
    onChange={next => void save(next)}
    disabled={disabled || saving}
    size={field ? 'field' : 'compact'}
    align={field ? 'start' : 'end'}
    triggerAttrs={{ 'data-group-reply-owner': '' }}
  />;
}
