import { useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { Plus } from 'lucide-react';
import { ASSISTANT_SESSION_ID, isAssistantChat, isAssistantTopic } from '../../shared/assistant-session';
import type { Session } from '../types';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';

export function AssistantTopics({ sessions, active, onOpen }: {
  sessions: Session[]; active: string; onOpen: (id: string) => Promise<void>;
}) {
  const en = useTranslation().locale === 'en';
  const [creating, setCreating] = useState(false);
  const root = sessions.find(s => s.id === ASSISTANT_SESSION_ID);
  const options = sessions.filter(s => isAssistantChat(s.id) && !s.archivedAt)
    .sort((a,b) => Number(isAssistantTopic(a.id))-Number(isAssistantTopic(b.id)) ||
      (b.updatedAt ?? b.createdAt).getTime()-(a.updatedAt ?? a.createdAt).getTime())
    .map(s => ({ value:s.id, label:s.id === ASSISTANT_SESSION_ID ? (en ? 'Everyday chat' : '日常对话') : s.title }));
  const create = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const response = await api.post('/api/assistant/topics', { headers:{'Content-Type':'application/json'},body:'{}' });
      const result = await response.json();
      if (!response.ok || !isAssistantTopic(result.session?.id)) throw new Error(result.error);
      await onOpen(result.session.id);
    } catch { MessagePlugin.error(en ? 'Could not open an assistant chat' : '新建失败，请确认「我的助理」未归档。'); }
    finally { setCreating(false); }
  };
  return <div className="assistant-topic-picker">
    <span className="truncate" title={root?.title}>{root?.title ?? (en ? 'My assistant' : '我的助理')}</span>
    <EnumSelect size="compact" align="start" value={active} label={en ? 'Switch assistant chat' : '切换助理对话'}
      options={options} onChange={id => void onOpen(id)} />
    <button type="button" className="tc-btn-secondary" disabled={creating} data-new-topic onClick={create}
      title={en ? 'New assistant chat' : '新建独立助理对话'} aria-label={en ? 'New chat' : '新对话'}>
      <Plus size={14} aria-hidden="true"/><span>{en ? 'New chat' : '新对话'}</span>
    </button>
  </div>;
}
