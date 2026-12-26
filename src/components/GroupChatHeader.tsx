import { useRef, useState, type ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import { GroupAvatar } from './UserAvatar';
import { PanelHeader } from './PanelHeader';
import type { RegisteredAgent } from '../types';

interface GroupChatHeaderProps {
  title: string;
  members: RegisteredAgent[];
  collaboration?: ReactNode;
  onlineCount: number;
  onRename: (title: string) => void;
  onShowAgentDetail: (agentId: string) => void;
  onBack?: () => void;
  groupAvatar?: string;
  groupAvatarImage?: string;
}

export function GroupChatHeader({
  title, members, collaboration, onlineCount, onRename, onShowAgentDetail,
  onBack, groupAvatar, groupAvatarImage,
}: GroupChatHeaderProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const settled = useRef(false);

  function settleRename(save: boolean) {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    const next = draft.trim();
    if (save && next && next !== title) onRename(next);
  }

  return (
    <PanelHeader
      compact
      rowClassName="chat-row group-chat-row"
      surface="content"
      onBack={onBack}
      backLabel="返回消息列表"
      leading={
        <GroupAvatar
          className="group-chat-header-avatar"
          avatar={groupAvatar}
          image={groupAvatarImage}
          members={members.map(({ id, name, icon, logoUrl, color }) => ({ id, name, icon, src: logoUrl, color }))}
          title={title}
          onMemberClick={onShowAgentDetail}
        />
      }
      title={editing ? (
        <input
          autoFocus
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' && e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            settleRename(e.key === 'Enter');
          }}
          onBlur={() => settleRename(true)}
          aria-label="群聊名称"
          className="w-[180px] max-w-full rounded-md border border-[var(--td-brand-color)] bg-[var(--tc-surface-raised)] px-1.5 py-0.5 text-title-lg font-semibold outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            setDraft(title);
            settled.current = false;
            setEditing(true);
          }}
          title="点击修改群名"
          aria-label={`群名：${title}，${members.length} 人，${onlineCount} 在线，点击修改`}
          className="group/name group-chat-name flex min-w-0 max-w-full items-center gap-2 rounded-md px-1 py-0.5 text-left hover:bg-[var(--tc-hover-chrome)]"
        >
          <span className="min-w-0 max-w-full truncate" title={title}>{title}</span>
          <span data-chat-status data-online={onlineCount > 0} className="group-chat-status"
            title={`${members.length} 位群成员，${onlineCount} 位在线`}>
            <span>{members.length} 人</span>
            <span className="group-chat-online">{onlineCount} 在线</span>
          </span>
          <Pencil size={12} aria-hidden="true" className="shrink-0 text-[var(--td-text-color-placeholder)] opacity-0 group-hover/name:opacity-100" />
        </button>
      )}
      actions={collaboration}
    />
  );
}
