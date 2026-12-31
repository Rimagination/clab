import { useState } from 'react';
import { Popup } from 'tdesign-react';
import { Check, ChevronDown } from 'lucide-react';
import type { RegisteredAgent } from '../types';
import { AgentAvatar } from './AgentAvatar';
import { useTranslation } from '../i18n';

const triggerClass = 'clab-chip flex h-8 min-w-0 max-w-[min(240px,100%)] items-center gap-1.5 rounded-lg px-2 text-body text-[var(--td-text-color-secondary)] disabled:opacity-50';
const optionClass = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-[var(--tc-hover-chrome)]';
const menuClass = 'max-h-[min(50vh,20rem)] w-52 max-w-[80vw] overflow-y-auto p-1';

interface NewChatControlsProps {
  agents: RegisteredAgent[];
  agentId?: string;
  onSelectAgent: (id: string) => void;
  disabled?: boolean;
  existing?: boolean;
}

export function NewChatControls({ agents, agentId, onSelectAgent, disabled = false, existing = false }: NewChatControlsProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const agent = agents.find(entry => entry.id === agentId);
  const available = agents.filter(entry => entry.status.onDemand || entry.status.availability === 'ready' || entry.id === agentId);

  return (
    <Popup trigger="click" placement="top-left" destroyOnClose overlayClassName="chat-choice-popup"
      visible={open && !disabled} onVisibleChange={value => setOpen(!disabled && value)}
      content={
        <div className={menuClass}>
          {available.length ? available.map(entry => (
            <button key={entry.id} type="button" data-agent={entry.id} className={optionClass}
              aria-pressed={entry.id === agentId} onClick={() => { onSelectAgent(entry.id); setOpen(false); }}>
              <AgentAvatar id={entry.id} name={entry.name} icon={entry.icon} src={entry.logoUrl} color={entry.color} tileSize={20} />
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {entry.id === agentId && <Check size={14} aria-hidden="true" />}
            </button>
          )) : <div className="px-2 py-1.5 text-caption">{t('chat.new.noReadyAgent')}</div>}
        </div>
      }>
      <button type="button" className={triggerClass} title={agent?.name} aria-label={t(existing ? 'chat.input.switchAgent' : 'chat.new.chooseAgent')}
        aria-expanded={open && !disabled} disabled={disabled} data-draft-agent={existing ? undefined : ''} data-chat-agent-switch={existing ? '' : undefined}>
        <AgentAvatar id={agent?.id} name={agent?.name ?? t('chat.new.chooseAgent')} icon={agent?.icon}
          src={agent?.logoUrl} color={agent?.color} tileSize={18} showTooltip={false} />
        <span className="min-w-0 truncate">{agent?.name ?? t('chat.new.chooseAgent')}</span>
        <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
      </button>
    </Popup>
  );
}
