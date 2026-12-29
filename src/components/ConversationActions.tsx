import { useEffect, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Archive, ArchiveRestore, Copy, Database, Download, ExternalLink, FileCode2, FolderInput, Forward, GitFork, List, Mail, MailOpen, PencilLine, Pin, PinOff, Share2, Trash2 } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { DeleteConversationDialog } from './DeleteConversationDialog';
import { RemarkDialog } from './RemarkDialog';
import { copyText } from '../clipboard';
import { patchKbSession } from './kb/kbApi';
import { useAgentRemarks, setAgentRemark } from '../agentRemarks';
import type { UnreadReply } from '../hooks/useBackgroundTasks';
import { setGroupRemark, setManuallyUnread, useSessionFlags } from '../sessionFlags';
import { conversationProjectKey } from '../../shared/conversation-agent';
import type { Project, RegisteredAgent, Session } from '../types';
import { useTranslation } from '../i18n';
import { openOrganizer, useOrganizer } from '../sessionOrganizer';
import { openGuest } from './GuestSharing';
import { guestEligible } from '../../shared/guest';
import type { ChildNode } from '../../shared/child-chats';
import { changeChildRecord, readChildDetail, type ChildHub } from './ChildChats';
import { buildSessionMarkdown, downloadSessionMarkdown, safeFileName } from '../utils/exportSession';

export type ConversationMenuTrigger = (
  id: string,
  event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
  source?: LocalConversation | ChildNode,
) => void;

export interface LocalConversation {
  conv_key: string;
  preview?: string | null;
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
export type ConversationMenuTarget = { id: string; x: number; y: number; local?: LocalConversation; child?: ChildNode };

interface Props {
  childHub: ChildHub;
  unreadReplies: Map<string, UnreadReply>;
  markRead: (reply: UnreadReply) => void;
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
  onDelete: (id: string, nativeTarget?: string) => Promise<boolean>;
  onUpdateLocal: (key: string, patch: LocalConversationPatch) => void;
  onDeleteLocal: (key: string, nativeTarget?: string) => Promise<boolean>;
}

type Prompt = { id: string; kind: 'title' | 'section' | 'remark' | 'delete'; local?: LocalConversation; child?: ChildNode };

export function ConversationActions({
  unreadReplies, markRead, menu, onClose, sessions, selectedId, runningIds, getAgent, projects, projectsLoading, loadProjects,
  onRename, onTogglePin, onMoveProject, onSetSection, onFork, onForward, onCopyMarkdown, onExport, onOpenWindow, onArchive, onDelete,
  onUpdateLocal, onDeleteLocal, childHub,
}: Props) {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const flags = useSessionFlags();
  const organizer = useOrganizer();
  const remarks = useAgentRemarks();
  const isMac = (window as unknown as { clab?: { platform?: string } }).clab?.platform === 'darwin';

  const record = menu?.child && menu.child.kind !== 'delegated' ? menu.child : undefined;
  const target = !record && sessions.find(session => session.id === menu?.id);
  const prompted = prompt?.child ? undefined : sessions.find(session => session.id === prompt?.id);
  const canManage = (session: Session) => {
    const child = childHub.byId.get(session.id);
    return !runningIds.includes(session.id) && child?.status !== 'starting' && child?.status !== 'running';
  };
  const unreadOf = (session: Session) => !!flags[session.id]?.unread || unreadReplies.has(session.id);
  const toggleUnread = (session: Session) => {
    const unread = unreadOf(session);
    const reply = unreadReplies.get(session.id);
    if (reply) markRead(reply);
    setManuallyUnread(session.id, !unread);
  };

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || prompt || !(event.ctrlKey || event.metaKey)) return;
      const element = event.target;
      if (!(element instanceof HTMLElement) || element.closest('input, textarea, [contenteditable="true"], [role="dialog"]')
        || event.composedPath().some(node => node instanceof HTMLElement && node.isContentEditable)) return;
      const row = element.closest<HTMLElement>('[data-child-row], [data-conversation-item], [data-project-session-row]:not([data-project-archive-row])');
      const id = menu?.id ?? row?.dataset.childRow ?? row?.dataset.conversationItem ?? row?.dataset.projectSessionRow ?? selectedId;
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
    if (await copyText(value)) MessagePlugin.success(t('chat.actions.copied', { label }));
    else MessagePlugin.error(t('chat.review.editor.copyFailed'));
  };

  const changeRecord = async (node: ChildNode, change: Parameters<typeof changeChildRecord>[1]) => {
    try {
      await changeChildRecord(node, change);
      if ('remove' in change) MessagePlugin.success(t('chat.actions.childDeleted'));
      return true;
    } catch (error) {
      MessagePlugin.error(error instanceof Error ? error.message : t('chat.actions.saveFailed'));
      return false;
    } finally {
      await childHub.refresh();
    }
  };

  const shareRecord = async (id: string, download: boolean) => {
    try {
      const { node, entries } = await readChildDetail(id);
      const markdown = buildSessionMarkdown({
        id, title: node.title, agent_id: node.agentId, model: '', created_at: entries[0]?.time ?? node.updated,
      }, entries.map(entry => ({
        id: entry.id, role: entry.role, content: entry.text, created_at: entry.time,
        author_agent_id: entry.agent ?? node.agentId,
        tool_calls: entry.steps?.map(step => ({ name: step.name, status: step.status, result: step.output })),
      })), agent => getAgent(agent)?.name ?? agent);
      if (download) downloadSessionMarkdown({ fileName: safeFileName(node.title) + '.md', markdown });
      else if (await copyText(markdown)) MessagePlugin.success(t('chat.actions.copiedMarkdown'));
      else MessagePlugin.error(t('chat.review.editor.copyFailed'));
    } catch (error) {
      MessagePlugin.error(t('chat.actions.exportFailed', { error: String(error) }));
    }
  };

  // These rows share a transcript with the parent. Never pass their sessionId
  // to a session-level action such as delete, archive or share.
  const recordItems = (child: ChildNode): ContextMenuItem[] => {
    const { id, pinned, title } = child;
    return [
      { key: 'rename', label: t('chat.rename'), icon: <PencilLine size={14} />,
        onSelect: () => setPrompt({ id, child, kind: 'title' }) },
      { key: 'pin', label: pinned ? t('chat.actions.unpin') : t('chat.actions.pin'), icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
        onSelect: () => void changeRecord(child, { pinned: !pinned }) },
      { key: 'share', label: t('chat.actions.share'), icon: <Share2 size={14} />, divider: true, children: [
        { key: 'copy-markdown', label: t('chat.actions.copyMarkdown'), icon: <FileCode2 size={14} />, onSelect: () => void shareRecord(id, false) },
        { key: 'export', label: t('chat.actions.exportMarkdown'), icon: <Download size={14} />, onSelect: () => void shareRecord(id, true) },
      ] },
      { key: 'copy', label: t('chat.edit.copy'), icon: <Copy size={14} />, children: [
        { key: 'copy-title', label: t('chat.actions.copyTitle'), onSelect: () => void copy(title, t('chat.actions.conversationTitle')) },
        { key: 'copy-id', label: t('chat.actions.copyId'), onSelect: () => void copy(id, t('chat.actions.conversationId')) },
      ] },
      { key: 'delete', label: t('chat.actions.deleteChild'), icon: <Trash2 size={14} />, divider: true, danger: true,
        disabled: child.busy || child.status === 'running' || runningIds.includes(child.sessionId),
        onSelect: () => setPrompt({ id, child, kind: 'delete' }) },
    ];
  };

  const excludeFromKb = async (session: Session) => {
    try {
      await patchKbSession(session.id, false);
      MessagePlugin.success(t('chat.actions.kbExcluded'));
    } catch (error) {
      MessagePlugin.error(error instanceof Error && error.message ? error.message : t('chat.actions.kbExcludeFailed'));
    }
  };

  const localItems = (local: LocalConversation): ContextMenuItem[] => {
    const id = local.conv_key;
    const archived = local.archived !== 0;
    const unread = flags[`library:${id}`]?.unread;
    return [
      { key: 'rename', label: t('chat.rename'), icon: <PencilLine size={14} />, onSelect: () => setPrompt({ id, kind: 'title', local }) },
      ...(!archived ? [
        { key: 'pin', label: local.pinned ? t('chat.actions.unpin') : t('chat.actions.pin'), icon: local.pinned ? <PinOff size={14} /> : <Pin size={14} />,
          onSelect: () => onUpdateLocal(id, { pinned: !local.pinned }) },
        { key: 'unread', label: unread ? t('chat.actions.markRead') : t('chat.actions.markUnread'), icon: unread ? <MailOpen size={14} /> : <Mail size={14} />,
          onSelect: () => setManuallyUnread(`library:${id}`, !unread) },
      ] : []),
      { key: 'share', label: t('chat.actions.share'), icon: <Share2 size={14} />, divider: true, disabled: !local.message_count,
        children: [
          { key: 'copy-markdown', label: t('chat.actions.copyMarkdown'), icon: <FileCode2 size={14} />, onSelect: () => onCopyMarkdown(id, true) },
          { key: 'export', label: t('chat.actions.exportMarkdown'), icon: <Download size={14} />, onSelect: () => onExport(id, true) },
        ] },
      { key: 'copy', label: t('chat.edit.copy'), icon: <Copy size={14} />,
        children: [
          { key: 'copy-title', label: t('chat.actions.copyTitle'), onSelect: () => void copy(local.title || t('chat.history.untitled'), t('chat.actions.conversationTitle')) },
          { key: 'copy-id', label: t('chat.actions.copyId'), onSelect: () => void copy(id, t('chat.actions.conversationId')) },
          { key: 'copy-link', label: t('chat.actions.copyLink'),
            onSelect: () => void copy(new URL(`/?${new URLSearchParams({ conversation: id })}`, location.origin).href, t('chat.actions.localLink')) },
        ] },
      { key: 'new-window', label: t('chat.actions.openNewWindow'), icon: <ExternalLink size={14} />, divider: true, onSelect: () => onOpenWindow(id, true) },
      { key: 'archive', label: archived ? t('chat.actions.restore') : t('chat.actions.archive'), divider: true,
        icon: archived ? <ArchiveRestore size={14} /> : <Archive size={14} />,
        onSelect: () => onUpdateLocal(id, { archived: !archived }) },
      { key: 'delete', label: t('chat.actions.deletePermanently'), icon: <Trash2 size={14} />, danger: true,
        onSelect: () => setPrompt({ id, kind: 'delete', local }) },
    ];
  };

  const itemsOf = (session: Session): ContextMenuItem[] => {
    const { id, archivedAt, sidebarSection, pinned } = session;
    const group = session.kind === 'group';
    const unread = unreadOf(session);
    const canChange = canManage(session);
    const hasHistory = Math.max(session.messageCount ?? 0, session.messages.length) > 0;
    const sections = [...new Set([...sessions.flatMap(session => session.sidebarSection ? [session.sidebarSection] : []),
      ...(organizer?.remote.map(row => row.section) ?? [])])]
      .sort((a, b) => a.localeCompare(b));
    const projectKey = conversationProjectKey(session.cwd);
    const primary: ContextMenuItem[] = [
      { key: 'rename', label: t('chat.rename'), icon: <PencilLine size={14} />, shortcut: isMac ? '⌘⌥R' : 'Ctrl+Alt+R',
        onSelect: () => setPrompt({ id, kind: 'title' }) },
    ];
    if (!archivedAt) {
      primary.push(
        { key: 'pin', label: pinned ? t('chat.actions.unpin') : t('chat.actions.pin'), icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
          shortcut: isMac ? '⌘⌥P' : 'Ctrl+Alt+P', onSelect: () => onTogglePin(id, !pinned) },
        { key: 'unread', label: unread ? t('chat.actions.markRead') : t('chat.actions.markUnread'), icon: unread ? <MailOpen size={14} /> : <Mail size={14} />,
          shortcut: isMac ? '⌘⇧U' : 'Ctrl+Shift+U', onSelect: () => toggleUnread(session) },
        { key: 'project', label: t('chat.actions.project'), icon: <FolderInput size={14} />, disabled: !canChange, onOpen: loadProjects,
          children: [
            ...projects.filter(project => project.managed && conversationProjectKey(project.path) !== projectKey).map(project => ({
              key: project.id, label: project.name, onSelect: () => onMoveProject(id, project.path),
            })),
            ...(projectsLoading ? [{ key: 'loading', label: t('chat.actions.loadingProjects'), disabled: true }] : []),
            { key: 'unassign', label: t('chat.actions.removeFromProject'), disabled: !session.cwd, onSelect: () => onMoveProject(id, '') },
          ] },
        { key: 'section', label: t('chat.actions.section'), icon: <List size={14} />,
          children: [
            ...sections.filter(section => section !== sidebarSection || pinned).map(section => ({
              key: `section:${section}`, label: section, onSelect: () => onSetSection(id, section),
            })),
            { key: 'recent', label: t('chat.actions.moveToRecent'), disabled: !sidebarSection && !pinned, onSelect: () => onSetSection(id, '') },
            { key: 'new-section', label: t('chat.actions.newSectionAction'), divider: true, onSelect: () => setPrompt({ id, kind: 'section' }) },
          ] },
      );
    }
    return [
      ...primary,
      ...(!session.isLocal ? [{ key: 'organize', label: t('organize.title'), icon: <List size={14} />,
        onSelect: () => { openOrganizer(id); } }] : []),
      { key: 'forward', label: t('chat.handoff'), icon: <Forward size={14} />, divider: true, disabled: !hasHistory,
        onSelect: () => onForward(id) },
      { key: 'fork', label: t('chat.action.branch'), icon: <GitFork size={14} />, divider: true, disabled: !hasHistory,
        children: [{ key: 'fork-full', label: t('chat.actions.forkFull'), onSelect: () => onFork(id) }] },
      { key: 'share', label: t('chat.actions.share'), icon: <Share2 size={14} />, divider: true, disabled: !hasHistory,
        children: [
          { key: 'copy-markdown', label: t('chat.actions.copyMarkdown'), icon: <FileCode2 size={14} />, onSelect: () => onCopyMarkdown(id) },
          ...(!archivedAt && !session.isLocal && guestEligible(id, session.scenarioId, session.orchestration)
            ? [{ key: 'guest', label: t('guest.share'), icon: <Share2 size={14} />, onSelect: () => { openGuest(id); } }] : []),
          { key: 'export', label: t('chat.actions.exportMarkdown'), icon: <Download size={14} />, onSelect: () => onExport(id) },
        ] },
      { key: 'copy', label: t('chat.edit.copy'), icon: <Copy size={14} />,
        children: [
          { key: 'copy-title', label: t('chat.actions.copyTitle'), onSelect: () => void copy(session.title, t('chat.actions.conversationTitle')) },
          { key: 'copy-id', label: t('chat.actions.copyId'), onSelect: () => void copy(id, t('chat.actions.conversationId')) },
          { key: 'copy-link', label: t('chat.actions.copyLink'), onSelect: () => void copy(new URL(`/chat/${encodeURIComponent(id)}`, location.origin).href, t('chat.actions.localLink')) },
        ] },
      { key: 'new-window', label: t('chat.actions.openNewWindow'), icon: <ExternalLink size={14} />, divider: true, onSelect: () => onOpenWindow(id) },
      ...(!archivedAt ? [
        { key: 'remark', label: t('chat.actions.editRemark'), icon: <PencilLine size={14} />, disabled: !group && !session.agentId,
          onSelect: () => setPrompt({ id, kind: 'remark' } as const) },
      ] : []),
      ...(!session.isLocal ? [{ key: 'kb-exclude', label: t('chat.actions.kbExclude'), icon: <Database size={14} />,
        onSelect: () => void excludeFromKb(session) }] : []),
      { key: 'archive', label: archivedAt ? t('chat.actions.restore') : t('chat.actions.archive'), divider: true, disabled: !canChange,
        icon: archivedAt ? <ArchiveRestore size={14} /> : <Archive size={14} />,
        shortcut: archivedAt ? undefined : isMac ? '⌘⇧A' : 'Ctrl+Shift+A', onSelect: () => onArchive(id, !archivedAt) },
      { key: 'delete', label: t(group ? 'chat.actions.deleteGroup' : 'chat.actions.deletePermanently'), icon: <Trash2 size={14} />, danger: true, disabled: !canChange,
        onSelect: () => setPrompt({ id, kind: 'delete' }) },
    ];
  };

  const cancel = () => setPrompt(null);
  const agentId = prompted?.kind !== 'group' ? prompted?.agentId : undefined;
  const displayName = getAgent(agentId)?.name || prompted?.title || '';
  const remark = agentId ? remarks[agentId] : prompted ? flags[prompted.id]?.remark : undefined;
  const promptTitle = prompt?.child?.title || prompt?.local?.title || prompted?.title || t('chat.history.untitled');
  const deletingGroup = !prompt?.local && !prompt?.child && prompted?.kind === 'group';
  const hasPromptedConversation = !!(prompted || prompt?.local || prompt?.child);
  const menuItems = menu?.local ? localItems(menu.local) : record ? recordItems(record) : target ? itemsOf(target) : null;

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
          if (prompt.child) void changeRecord(prompt.child, { title: value });
          else if (prompt.local) onUpdateLocal(prompt.id, { title: value });
          else if (!prompted) return;
          else if (prompt.kind === 'title') onRename(prompted.id, value);
          else if (prompt.kind === 'section') onSetSection(prompted.id, value);
          else if (agentId) setAgentRemark(agentId, value);
          else setGroupRemark(prompted.id, value);
          setPrompt(null);
        }}
      />
      {hasPromptedConversation && prompt?.kind === 'delete' && <DeleteConversationDialog key={prompt.id}
        endpoint={prompt.child ? undefined : prompt.local ? `/api/library/conversations/${encodeURIComponent(prompt.id)}`
          : prompted?.kind === 'group' || prompted?.isLocal ? undefined : `/api/sessions/${encodeURIComponent(prompt.id)}`}
        title={t(prompt.child ? 'chat.actions.deleteChild' : deletingGroup ? 'chat.actions.deleteGroup' : 'chat.actions.deleteTitle')}
        confirmText={t(prompt.child ? 'chat.actions.deleteChild' : deletingGroup ? 'chat.actions.deleteGroup'
          : prompt.local ? 'chat.actions.deleteCopy' : 'chat.actions.deletePermanently')}
        imported={!!prompt.local}
        detail={prompt.child ? t('chat.actions.deleteChildBody', { title: promptTitle }) : prompt.local ? t('chat.actions.deleteLocalBody', {
          title: promptTitle,
          source: getAgent(prompt.local.agent ?? undefined)?.name ?? prompt.local.agent ?? t('chat.actions.sourceAgent'),
        }) : t(deletingGroup ? 'chat.actions.deleteGroupBody' : 'chat.actions.deleteBody', { title: promptTitle })}
        agentName={id => getAgent(id)?.name ?? id ?? t('chat.actions.sourceAgent')}
        onDelete={nativeTarget => prompt.child ? changeRecord(prompt.child, { remove: true })
          : prompt.local ? onDeleteLocal(prompt.id, nativeTarget) : onDelete(prompt.id, nativeTarget)} onClose={cancel} />}
    </>
  );
}
