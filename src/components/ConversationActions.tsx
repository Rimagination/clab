import { useEffect, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Archive, ArchiveRestore, Bell, BellOff, Copy, Download, ExternalLink, FileCode2, FolderInput, Forward, GitFork, List, Mail, MailOpen, PencilLine, Pin, PinOff, Share2, Trash2 } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { ConfirmDialog } from './ConfirmDialog';
import { RemarkDialog } from './RemarkDialog';
import { copyText } from '../clipboard';
import { useAgentRemarks, setAgentRemark } from '../agentRemarks';
import { markSessionRead, readLastReadMap } from './ConversationList';
import { setGroupRemark, setManuallyUnread, toggleMuted, useSessionFlags } from '../sessionFlags';
import { conversationProjectKey } from '../../shared/conversation-agent';
import type { Project, RegisteredAgent, Session } from '../types';
import { useTranslation } from '../i18n';

export type ConversationMenuTrigger = (
  id: string,
  event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
  local?: LocalConversation,
) => void;

export interface LocalConversation {
  conv_key: string;
  title: string | null;
  source: string;
  agent: string | null;
  project_dir: string | null;
  updated_at: number | null;
  created_at: number | null;
  message_count: number;
  archived?: number;
  pinned?: number;
}

export type LocalConversationPatch = { title?: string; archived?: boolean; pinned?: boolean };
export type ConversationMenuTarget = { id: string; x: number; y: number; local?: LocalConversation };

interface Props {
  menu: ConversationMenuTarget | null;
  onClose: () => void;
  sessions: Session[];
  selectedId: string | null;
  runningIds: string[];
  getAgent: (id: string | undefined) => RegisteredAgent | undefined;
  projects: Project[];
  projectsLoading: boolean;
  loadProjects: () => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, pinned: boolean) => void;
  onMoveProject: (id: string, cwd: string) => void;
  onSetSection: (id: string, section: string) => void;
  onFork: (id: string) => void;
  onForward: (id: string) => void;
  onCopyMarkdown: (id: string, local?: boolean) => void;
  onExport: (id: string, local?: boolean) => void;
  onOpenWindow: (id: string, local?: boolean) => void;
  onArchive: (id: string, archived: boolean) => void;
  onDelete: (id: string) => Promise<boolean>;
  onUpdateLocal: (key: string, patch: LocalConversationPatch) => void;
  onDeleteLocal: (key: string) => Promise<boolean>;
}

type Prompt = { id: string; kind: 'title' | 'section' | 'remark' | 'delete'; local?: LocalConversation };

export function ConversationActions({
  menu, onClose, sessions, selectedId, runningIds, getAgent, projects, projectsLoading, loadProjects,
  onRename, onTogglePin, onMoveProject, onSetSection, onFork, onForward, onCopyMarkdown, onExport, onOpenWindow, onArchive, onDelete,
  onUpdateLocal, onDeleteLocal,
}: Props) {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [deleting, setDeleting] = useState(false);
  const flags = useSessionFlags();
  const remarks = useAgentRemarks();
  const isMac = (window as unknown as { clab?: { platform?: string } }).clab?.platform === 'darwin';

  const target = sessions.find(session => session.id === menu?.id);
  const prompted = sessions.find(session => session.id === prompt?.id);
  const canManage = (session: Session) => !runningIds.includes(session.id);
  const unreadOf = (session: Session) => {
    if (flags[session.id]?.unread) return true;
    const lastRead = readLastReadMap()[session.id];
    const lastMessage = session.messages.at(-1)?.timestamp ?? session.updatedAt ?? session.createdAt;
    return session.id !== selectedId && session.messages.length > 0 && (!lastRead || new Date(lastRead) < lastMessage);
  };
  const toggleUnread = (session: Session) => {
    const unread = unreadOf(session);
    if (unread) markSessionRead(session.id);
    setManuallyUnread(session.id, !unread);
  };

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || prompt || !(event.ctrlKey || event.metaKey)) return;
      const element = event.target;
      if (!(element instanceof HTMLElement) || element.closest('input, textarea, [contenteditable="true"], [role="dialog"]')
        || event.composedPath().some(node => node instanceof HTMLElement && node.isContentEditable)) return;
      const row = element.closest<HTMLElement>('[data-conversation-item], [data-project-session-row]:not([data-project-archive-row])');
      const id = menu?.id ?? row?.dataset.conversationItem ?? row?.dataset.projectSessionRow ?? selectedId;
      const session = sessions.find(item => item.id === id);
      if (!session) return;
      // Option+R/P changes event.key on macOS (®/π); KeyboardEvent.code keeps the physical key.
      const key = event.altKey && !event.shiftKey && /^Key[A-Z]$/.test(event.code)
        ? event.code.slice(3).toLowerCase()
        : event.key.toLowerCase();
      if (event.altKey && !event.shiftKey && key === 'r') setPrompt({ id: session.id, kind: 'title' });
      else if (session.archivedAt) return;
      else if (event.altKey && !event.shiftKey && key === 'p') onTogglePin(session.id, !session.pinned);
      else if (event.shiftKey && !event.altKey && key === 'u') toggleUnread(session);
      else if (event.shiftKey && !event.altKey && key === 'a' && canManage(session)) onArchive(session.id, true);
      else return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  const copy = async (value: string, label: string) => {
    if (await copyText(value)) MessagePlugin.success(`已复制${label}`);
    else MessagePlugin.error('无法访问剪贴板');
  };

  const localItems = (local: LocalConversation): ContextMenuItem[] => {
    const id = local.conv_key;
    const archived = local.archived !== 0;
    const unread = flags[`library:${id}`]?.unread;
    return [
      { key: 'rename', label: '重命名', icon: <PencilLine size={14} />, onSelect: () => setPrompt({ id, kind: 'title', local }) },
      ...(!archived ? [
        { key: 'pin', label: local.pinned ? '取消置顶' : '置顶', icon: local.pinned ? <PinOff size={14} /> : <Pin size={14} />,
          onSelect: () => onUpdateLocal(id, { pinned: !local.pinned }) },
        { key: 'unread', label: unread ? '标记为已读' : '标记为未读', icon: unread ? <MailOpen size={14} /> : <Mail size={14} />,
          onSelect: () => setManuallyUnread(`library:${id}`, !unread) },
      ] : []),
      { key: 'share', label: '分享', icon: <Share2 size={14} />, divider: true, disabled: !local.message_count,
        children: [
          { key: 'copy-markdown', label: '复制 Markdown 对话全文', icon: <FileCode2 size={14} />, onSelect: () => onCopyMarkdown(id, true) },
          { key: 'export', label: '导出为 Markdown', icon: <Download size={14} />, onSelect: () => onExport(id, true) },
        ] },
      { key: 'copy', label: '复制', icon: <Copy size={14} />,
        children: [
          { key: 'copy-title', label: '复制会话名称', onSelect: () => void copy(local.title || '无标题会话', '会话名称') },
          { key: 'copy-id', label: '复制会话 ID', onSelect: () => void copy(id, '会话 ID') },
          { key: 'copy-link', label: '复制本机会话链接',
            onSelect: () => void copy(new URL(`/?${new URLSearchParams({ conversation: id })}`, location.origin).href, '本机会话链接') },
        ] },
      { key: 'new-window', label: '在新窗口中打开', icon: <ExternalLink size={14} />, divider: true, onSelect: () => onOpenWindow(id, true) },
      { key: 'archive', label: archived ? '取消归档' : '归档', divider: true,
        icon: archived ? <ArchiveRestore size={14} /> : <Archive size={14} />,
        onSelect: () => onUpdateLocal(id, { archived: !archived }) },
      { key: 'delete', label: '永久删除', icon: <Trash2 size={14} />, danger: true,
        onSelect: () => setPrompt({ id, kind: 'delete', local }) },
    ];
  };

  const itemsOf = (session: Session): ContextMenuItem[] => {
    const { id, archivedAt, sidebarSection, pinned } = session;
    const group = session.kind === 'group';
    const muted = flags[id]?.muted;
    const unread = unreadOf(session);
    const canChange = canManage(session);
    const hasHistory = Math.max(session.messageCount ?? 0, session.messages.length) > 0;
    const sections = [...new Set(sessions.flatMap(session => session.sidebarSection ? [session.sidebarSection] : []))]
      .sort((a, b) => a.localeCompare(b));
    const projectKey = conversationProjectKey(session.cwd);
    const primary: ContextMenuItem[] = [
      { key: 'rename', label: '重命名', icon: <PencilLine size={14} />, shortcut: isMac ? '⌘⌥R' : 'Ctrl+Alt+R',
        onSelect: () => setPrompt({ id, kind: 'title' }) },
    ];
    if (!archivedAt) {
      primary.push(
        { key: 'pin', label: pinned ? '取消置顶' : '置顶', icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
          shortcut: isMac ? '⌘⌥P' : 'Ctrl+Alt+P', onSelect: () => onTogglePin(id, !pinned) },
        { key: 'unread', label: unread ? '标记为已读' : '标记为未读', icon: unread ? <MailOpen size={14} /> : <Mail size={14} />,
          shortcut: isMac ? '⌘⇧U' : 'Ctrl+Shift+U', onSelect: () => toggleUnread(session) },
        { key: 'project', label: '项目', icon: <FolderInput size={14} />, disabled: !canChange, onOpen: loadProjects,
          children: [
            ...projects.filter(project => project.managed && conversationProjectKey(project.path) !== projectKey).map(project => ({
              key: project.id, label: project.name, onSelect: () => onMoveProject(id, project.path),
            })),
            ...(projectsLoading ? [{ key: 'loading', label: '正在读取项目…', disabled: true }] : []),
            { key: 'unassign', label: '移出项目', disabled: !session.cwd, onSelect: () => onMoveProject(id, '') },
          ] },
        { key: 'section', label: '分区', icon: <List size={14} />,
          children: [
            ...sections.filter(section => section !== sidebarSection || pinned).map(section => ({
              key: `section:${section}`, label: section, onSelect: () => onSetSection(id, section),
            })),
            { key: 'recent', label: '移到最近', disabled: !sidebarSection && !pinned, onSelect: () => onSetSection(id, '') },
            { key: 'new-section', label: '新建分区…', divider: true, onSelect: () => setPrompt({ id, kind: 'section' }) },
          ] },
      );
    }
    return [
      ...primary,
      { key: 'forward', label: t('chat.handoff'), icon: <Forward size={14} />, divider: true, disabled: !hasHistory,
        onSelect: () => onForward(id) },
      { key: 'fork', label: '分叉', icon: <GitFork size={14} />, divider: true, disabled: !hasHistory,
        children: [{ key: 'fork-full', label: '从完整对话分叉', onSelect: () => onFork(id) }] },
      { key: 'share', label: '分享', icon: <Share2 size={14} />, divider: true, disabled: !hasHistory,
        children: [
          { key: 'copy-markdown', label: '复制 Markdown 对话全文', icon: <FileCode2 size={14} />, onSelect: () => onCopyMarkdown(id) },
          { key: 'export', label: '导出为 Markdown', icon: <Download size={14} />, onSelect: () => onExport(id) },
        ] },
      { key: 'copy', label: '复制', icon: <Copy size={14} />,
        children: [
          { key: 'copy-title', label: '复制会话名称', onSelect: () => void copy(session.title, '会话名称') },
          { key: 'copy-id', label: '复制会话 ID', onSelect: () => void copy(id, '会话 ID') },
          { key: 'copy-link', label: '复制本机会话链接', onSelect: () => void copy(new URL(`/chat/${encodeURIComponent(id)}`, location.origin).href, '本机会话链接') },
        ] },
      { key: 'new-window', label: '在新窗口中打开', icon: <ExternalLink size={14} />, divider: true, onSelect: () => onOpenWindow(id) },
      ...(!archivedAt ? [
        { key: 'remark', label: '修改备注', icon: <PencilLine size={14} />, disabled: !group && !session.agentId,
          onSelect: () => setPrompt({ id, kind: 'remark' } as const) },
        ...(!group ? [{ key: 'mute', label: muted ? '取消免打扰' : '消息免打扰', icon: muted ? <Bell size={14} /> : <BellOff size={14} />,
          onSelect: () => toggleMuted(id) }] : []),
      ] : []),
      { key: 'archive', label: archivedAt ? '取消归档' : '归档', divider: true, disabled: !canChange,
        icon: archivedAt ? <ArchiveRestore size={14} /> : <Archive size={14} />,
        shortcut: archivedAt ? undefined : isMac ? '⌘⇧A' : 'Ctrl+Shift+A', onSelect: () => onArchive(id, !archivedAt) },
      { key: 'delete', label: '永久删除', icon: <Trash2 size={14} />, danger: true, disabled: !canChange,
        onSelect: () => setPrompt({ id, kind: 'delete' }) },
    ];
  };

  const cancel = () => { if (!deleting) setPrompt(null); };
  const agentId = prompted?.kind !== 'group' ? prompted?.agentId : undefined;
  const displayName = getAgent(agentId)?.name || prompted?.title || '';
  const remark = agentId ? remarks[agentId] : prompted ? flags[prompted.id]?.remark : undefined;
  const promptTitle = prompt?.local?.title || prompted?.title || '无标题会话';
  const hasPromptedConversation = !!(prompted || prompt?.local);
  const menuItems = menu?.local ? localItems(menu.local) : target ? itemsOf(target) : null;

  return (
    <>
      {menu && menuItems && <ContextMenu key={`${menu.id}:${menu.x}:${menu.y}`} x={menu.x} y={menu.y} items={menuItems} onClose={onClose} />}
      <RemarkDialog
        open={hasPromptedConversation && !!prompt && prompt.kind !== 'delete'}
        field={prompt?.kind === 'title' || prompt?.kind === 'section' ? prompt.kind : undefined}
        name={displayName}
        value={prompt?.kind === 'title' ? promptTitle : prompt?.kind === 'section' ? '' : remark ?? ''}
        onCancel={cancel}
        onSave={value => {
          if (!prompt) return;
          if (prompt.local) onUpdateLocal(prompt.id, { title: value });
          else if (!prompted) return;
          else if (prompt.kind === 'title') onRename(prompted.id, value);
          else if (prompt.kind === 'section') onSetSection(prompted.id, value);
          else if (agentId) setAgentRemark(agentId, value);
          else setGroupRemark(prompted.id, value);
          setPrompt(null);
        }}
      />
      <ConfirmDialog open={hasPromptedConversation && prompt?.kind === 'delete'} title="永久删除会话" danger
        confirmText={deleting ? '正在删除…' : '永久删除'} confirmDisabled={deleting} onCancel={cancel}
        onConfirm={async () => {
          if (!prompt || deleting) return;
          setDeleting(true);
          try {
            if (await (prompt.local ? onDeleteLocal(prompt.id) : onDelete(prompt.id))) setPrompt(null);
          } finally { setDeleting(false); }
        }}>
        <p>{prompt?.local
          ? `确定永久删除「${promptTitle}」在 Clab 中的副本吗？此副本无法恢复，也不会再被导入。原始日志由 ${getAgent(prompt.local.agent ?? undefined)?.name ?? prompt.local.agent ?? '来源工具'} 管理。`
          : `确定永久删除「${promptTitle}」吗？Clab 保存的会话消息和相关记录将被删除，无法恢复。`}</p>
      </ConfirmDialog>
    </>
  );
}
