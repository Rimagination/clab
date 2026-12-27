import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { ChevronRight, Eraser, X, UserPlus, UserRound, Pencil, LayoutGrid } from 'lucide-react';
import { CompactButton } from './CompactButton';
import { bootPref, pushPrefs } from '../prefs';
import { paneWidthFromKey } from '../uiPrefs';
import { ActivityAvatar } from './ActivityAvatar';
import { AgentAvatar } from './AgentAvatar';
import { CommunicationTimeline } from './CommunicationTimeline';
import { AgentHoverCard } from './AgentHoverCard';
import { ConfirmDialog } from './ConfirmDialog';
import { AvatarCropDialog } from './AvatarCropDialog';
import { removeGroupAvatar, uploadGroupAvatar } from '../avatarApi';
import { useAgentRemarks } from '../agentRemarks';
import { useOverflowY } from '../hooks/useOverflowY';
import {
  groupNickname,
  setGroupAvatar,
  setGroupAvatarImage,
  setGroupNickname,
  useGroupAvatar,
  useGroupAvatarImage,
} from '../sessionFlags';
import { GroupAvatar, AvatarPickerGrid } from './UserAvatar';
import { useTranslation, type MessageKey } from '../i18n';
import { agentStatusViewOf, availabilityLabelOf, type RegisteredAgent } from '../types';
import './group-work-settings.css';

// 桌面端与消息区并排。窄窗时面板覆盖在会话区右侧，内容独立滚动。
const PANEL_WIDTH = 320;
const PANEL_MIN = 264;
const PANEL_MAX = 680;
let savedPanelWidth: number | undefined;
export type GroupSettingsTarget = 'settings' | 'timeline';

interface GroupSettingsPanelProps {
  request?: { view: GroupSettingsTarget };
  onHome?: () => void;
  activeRuns?: import('../hooks/useBackgroundTasks').BackgroundTask[];
  running: boolean;
  latestMessageId?: string;
  tools?: ReactNode;
  onClose: () => void;
  title: string;
  members: RegisteredAgent[];
  /**
   * 注册表里的**全部** Agent —— 「邀请」要据此算出谁还没进群。
   * 只传 members 的话，这个面板就只能减人、不能加人。
   */
  allAgents: RegisteredAgent[];
  /** 成员变动（本地 + PATCH 持久化，与成员栏走同一个回调） */
  onMembersChange: (agentIds: string[]) => void;
  sessionId: string | null;
  /** 清空聊天记录；返回删除条数，-1 表示失败 */
  onClearMessages: (sessionId: string) => Promise<number>;
}

export function GroupSettingsPanel({
  request,
  onHome,
  activeRuns,
  running,
  latestMessageId,
  tools,
  onClose,
  title,
  members,
  allAgents,
  onMembersChange,
  sessionId,
  onClearMessages,
}: GroupSettingsPanelProps) {
  const open = !!request;
  const [timelineRequest, setTimelineRequest] = useState<typeof request>();
  const timeline = !!sessionId && open && request === timelineRequest;
  const triggerRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(() => savedPanelWidth ?? bootPref('groupSettingsWidth') ?? PANEL_WIDTH);
  const drag = useRef<{ pointerId: number; x: number; width: number; next?: number }>();
  const widthLimits = () => {
    const available = wrapRef.current?.parentElement?.clientWidth ?? PANEL_MAX;
    const max = Math.min(PANEL_MAX, window.matchMedia('(min-width: 1024px)').matches
      ? Math.min(available, Math.max(PANEL_MIN, available - 320)) : available);
    return [Math.min(PANEL_MIN, max), max] as const;
  };
  const saveWidth = (value: number) => {
    const next = Math.max(PANEL_MIN, Math.min(PANEL_MAX, Math.round(value)));
    savedPanelWidth = next;
    wrapRef.current?.style.setProperty('--tc-group-settings-width', `${next}px`);
    setWidth(next);
    pushPrefs({ groupSettingsWidth: next });
  };
  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    const next = drag.current.next;
    drag.current = undefined;
    delete document.body.dataset.resizing;
    delete event.currentTarget.dataset.dragging;
    if (next !== undefined) saveWidth(next);
  };
  useEffect(() => () => { if (drag.current) delete document.body.dataset.resizing; }, []);
  /** Agent 备注：成员格子里显示备注优先（与通讯录、消息列表同一套规则） */
  const remarks = useAgentRemarks();
  // G-1：内容区改成滚动后，溢出要给「还有更多」的信号（A134 硬规矩：
  // Windows 的 overlay 滚动条静止时不画，被硬切的一行字读起来像渲染坏了）
  const { ref: scrollRef, overflowing: contentOverflowing } = useOverflowY<HTMLDivElement>();

  // 昵称支持回车或失焦保存。
  const [editingNickname, setEditingNickname] = useState(false);
  const [nicknameDraft, setNicknameDraft] = useState('');
  const settledRef = useRef(false);

  const [confirmClear, setConfirmClear] = useState(false);

  /**
   * 邀请区是否展开。
   *
   * 用「就地展开一段候选列表」而不是再叠一层浮层：面板本身已经是滑出的
   * 浮层，在里面再弹一个绝对定位的列表，滚动时会被面板的滚动容器裁掉
   * （成员区不在滚动区顶部时尤其明显）。就地展开跟着内容滚，位置永远对。
   */
  const [inviteOpen, setInviteOpen] = useState(false);

  /** 还没进群的 Agent（在线的排前面，先看到能用的） */
  const inviteCandidates = useMemo(() => {
    const inside = new Set(members.map(m => m.id));
    return allAgents
      .filter(a => !inside.has(a.id))
      .sort((a, b) => {
        const ra = a.status.availability === 'ready' ? 0 : 1;
        const rb = b.status.availability === 'ready' ? 0 : 1;
        return ra - rb;
      });
  }, [allAgents, members]);

  const addMember = (id: string) => {
    if (members.some(m => m.id === id)) return;
    onMembersChange([...members.map(m => m.id), id]);
  };

  const removeMember = (id: string) => {
    // 至少留一位：空群既发不出消息（编排器没有可派对象），也会让用户
    // 从群聊里凭空失去这个会话的入口。按钮本身也会禁用，这里再兜一层。
    if (members.length <= 1) return;
    onMembersChange(members.filter(m => m.id !== id).map(m => m.id));
  };

  const [nickname, setNicknameState] = useState(() => (sessionId ? groupNickname(sessionId) : ''));
  // A115：群头像。**订阅**而不是 useState 快照 —— 用户在别处（比如会话列表
  // 将来也放一个入口）改完，这个面板要立刻跟上；useState 只会在挂载时读一次。
  const groupAvatar = useGroupAvatar(sessionId);
  // 2026-11-12：自定义图片头像（覆盖层，优先于预设与拼贴）。同一套订阅口径。
  const groupAvatarImage = useGroupAvatarImage(sessionId);
  const portraits = members.map(({ id, name, icon, logoUrl, color }) => ({ id, name, icon, src: logoUrl, color }));
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const { t } = useTranslation();
  // 上传走 A160 同款「选文件 → 裁剪 → dataUrl」流程
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);

  /** 服务的图片引用登记也要跟着清： presets/图片/默认三态切换都从这里走 */
  const releaseImage = (sid: string) => {
    void removeGroupAvatar(sid).catch(err =>
      MessagePlugin.error(
        t('groupAvatar.removeFailed', { error: err instanceof Error ? err.message : String(err) })
      )
    );
    setGroupAvatarImage(sid, '');
  };

  useLayoutEffect(() => {
    if (!request) return;
    triggerRef.current = document.activeElement?.closest<HTMLElement>('[data-group-settings-entry], [data-right-panel-toggle]') ?? null;
    setTimelineRequest(request.view === 'timeline' ? request : undefined);
    closeRef.current?.focus({ preventScroll: true });
  }, [request]);

  const dismiss = useCallback(() => {
    onClose();
    triggerRef.current?.focus({ preventScroll: true });
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('dialog[open], [data-confirm-dialog], [data-avatar-crop], .clab-feature-modal')) return;
      if ((e.target as Element | null)?.closest?.('.workflow-dialog')) return;
      e.stopPropagation();
      dismiss();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, dismiss]);

  /**
   * 点面板以外的地方收起。
   *
   * 必须放过的：
   *   1. 面板自己（含它内部的确认框）—— 那是正常操作；
   *   2. 标题栏开关和群聊设置由各自的 click 处理；这里若不放过，
   *      mousedown 先关、click 再开，用户会觉得「点了没反应」；
   *   3. 从本面板打开、**portal 到 body 的弹层**（确认框 / 头像裁切 /
   *      定时任务）—— 它们的点击在 DOM 树上不在面板里，但语义上是
   *      「面板内操作」。2026-11-14 实测踩过：裁切弹层居中到窗口中央后，
   *      点「使用这张图」把整个设置面板关掉了。
   */
  useEffect(() => {
    if (!open) return;
    // A118：pointerdown 而非 mousedown —— 输入框（t-chat-sender 的 shadow）
    // 会吞掉 mousedown / click，导致「点输入框关不掉这个面板」。
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t) return;
      if (wrapRef.current?.contains(t)) return;
      if (t.closest?.('[data-chat-more], [data-group-settings-entry]')) return;
      if (t.closest?.('[data-confirm-dialog]')) return;
      if (t.closest?.('[data-avatar-crop]')) return;
      if (t.closest?.('.clab-feature-modal')) return;
      if (t.closest?.('dialog[open], .workflow-dialog')) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const saveNickname = (save: boolean) => {
    if (settledRef.current) return;
    settledRef.current = true;
    setEditingNickname(false);
    if (!save) return;
    const next = nicknameDraft.trim();
    if (sessionId && next !== nickname) {
      setGroupNickname(sessionId, next);
      setNicknameState(next);
    }
  };

  const startEditNickname = () => {
    setNicknameDraft(nickname);
    settledRef.current = false;
    setEditingNickname(true);
  };

  return (
    <div
      ref={wrapRef}
      className="group-settings-wrap absolute inset-y-0 right-0 z-50 shrink-0 lg:relative lg:inset-y-auto lg:right-auto lg:z-auto"
      style={{ '--tc-group-settings-width': `${width}px` } as CSSProperties}
      data-group-settings
      data-open="true"
    >
      <aside
        role="dialog"
        // 没有蒙层、也不拦背景点击 —— 所以不是 aria-modal（那会让读屏
        // 把面板以外的一切都当成不可用，与实际的交互模型不符）
        aria-label={t('groupSettings.panelAria')}
        className="absolute inset-0 flex flex-col overflow-hidden border-l border-[var(--tc-split)] bg-[var(--tc-overlay-surface)] shadow-popup lg:bg-[var(--tc-surface-content)] lg:shadow-none"
      >
        <div
          className="flex shrink-0 items-center gap-2 px-3 py-2"
        >
          <GroupAvatar avatar={groupAvatar} image={groupAvatarImage} members={portraits} />
          <h2 className="min-w-0 flex-1 truncate text-body font-semibold" title={title}>{title}</h2>
          {onHome && (
            <button type="button" className="tc-pane-button" aria-label={t('groupSidebar.home')} title={t('groupSidebar.home')} onClick={onHome}>
              <LayoutGrid size={16} aria-hidden="true" />
            </button>
          )}
          <button
            ref={closeRef}
            type="button"
            onClick={dismiss}
            title={t('groupSettings.close')}
            aria-label={t('groupSettings.closeAria')}
            className="tc-icon-btn h-8 w-8 shrink-0"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <X size={16} />
          </button>
        </div>
        <div role="tablist" aria-label={title} className="flex shrink-0 gap-1 px-2 pb-2">
          {([false, true] as const).map(showTimeline => {
            const active = timeline === showTimeline;
            return <button key={String(showTimeline)} type="button" role="tab" aria-selected={active}
              tabIndex={active ? 0 : -1} aria-controls={showTimeline ? 'group-timeline' : 'group-settings'}
              className={'tc-list-item min-h-8 flex-1 px-1 text-secondary font-medium ' +
                (active ? 'is-active' : 'text-[var(--td-text-color-secondary)]')}
              onClick={() => setTimelineRequest(showTimeline ? request : undefined)}
              onKeyDown={e => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                e.preventDefault();
                const next = e.key === 'Home' ? false : e.key === 'End' ? true : !timeline;
                const tab = e.currentTarget.parentElement?.querySelectorAll('button')[Number(next)];
                tab?.focus();
                tab?.click();
              }}>
              {t(showTimeline ? 'groupSettings.timeline' : 'groupSettings.panelAria')}
            </button>;
          })}
        </div>
        {timeline && sessionId && <CommunicationTimeline key={sessionId} sessionId={sessionId}
          agents={allAgents} running={running} latestMessageId={latestMessageId} />}

        {/* `[&>*]:shrink-0` 防止设置项被压缩到刚好塞进面板 ——
            flex 列默认会压缩子项来「塞进」容器，那样内容就永远不溢出、
            也就没有滚动条了。溢出时挂 `.tc-scroll-fade`（A134 硬规矩）。 */}
        <div
          ref={scrollRef}
          id="group-settings" role="tabpanel" aria-label={t('groupSettings.panelAria')}
          style={timeline ? { display: 'none' } : undefined}
          className="tc-scroll-fade flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [&>*]:shrink-0"
          data-fade={contentOverflowing ? '1' : undefined}
        >
          <section aria-label={t('groupSettings.members')} className="px-3 pb-3 pt-2">
            <div className="mb-1 flex items-center justify-between gap-2 pl-1">
              <h3 className="flex min-w-0 items-baseline gap-1.5 text-body font-medium">
                {t('groupSettings.members')}
                <span className="text-caption font-normal tabular-nums text-[var(--td-text-color-secondary)]">{members.length}</span>
              </h3>
              <CompactButton variant="text" icon={<UserPlus size={14} aria-hidden="true" />} onClick={() => setInviteOpen(v => !v)}
                aria-expanded={inviteOpen} data-settings-invite-toggle="" className="shrink-0">
                {t('groupSettings.inviteAria')}
              </CompactButton>
            </div>
          {/* 候选名单：就地展开，跟着内容滚（见 inviteOpen 的注释） */}
          {inviteOpen && (
            <div className="px-1 py-2" data-settings-invite-list>
              {inviteCandidates.length === 0 ? (
                <div
                  className="rounded-lg px-3 py-2.5 text-caption"
                  style={{
                    backgroundColor: 'var(--tc-surface-raised)',
                    color: 'var(--td-text-color-placeholder)',
                  }}
                >
                  {t('groupSettings.allInGroup')}
                </div>
              ) : (
                <div
                  className="max-h-[190px] overflow-y-auto overscroll-contain rounded-lg py-1"
                  style={{
                    backgroundColor: 'var(--tc-surface-raised)',
                    // A115 续：被动容器的描边走 --tc-edge（4.5% 墨）——
                    // 「边界保险」档。这个浮层有自己的底色，不再需要
                    // 10% 的墨线来声明边界。
                    border: '1px solid var(--tc-edge)',
                  }}
                >
                  {inviteCandidates.map(a => (
                    <div
                      key={a.id}
                      className="flex items-center gap-2 px-2.5 py-1.5"
                      data-settings-invite-item={a.id}
                    >
                      <AgentAvatar
                        id={a.id}
                        name={a.name}
                        icon={a.icon}
                        src={a.logoUrl}
                        color={a.color}
                        availability={a.status.availability}
                      />
                      <span
                        className="min-w-0 flex-1 truncate text-secondary"
                        style={{ color: 'var(--td-text-color-primary)' }}
                      >
                        {a.name}
                      </span>
                      {/* 未就绪的标出来：邀请一个连不上的成员，下次编排会因为它不可用而整轮失败 */}
                      {a.status.availability !== 'ready' && (
                        <span
                          className="max-w-[32%] truncate text-caption"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {a.status.message?.slice(0, 6) || t('groupSettings.notReady')}
                        </span>
                      )}
                      <CompactButton variant="outline" onClick={() => addMember(a.id)}
                        aria-label={t('groupSettings.inviteOne', { name: a.name })} className="shrink-0">
                        {t('groupSettings.invite')}
                      </CompactButton>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
            <div data-group-members>
            {members.map(m => {
              const lastOne = members.length <= 1;
              const mMeta = agentStatusViewOf(m);
              const statusKey = mMeta.key === 'ready' ? 'status.ready' : mMeta.labelKey;
              return (
                <div
                  key={m.id}
                  className="flex items-center gap-2.5 rounded-lg px-1 py-1.5 hover:bg-[var(--tc-fill-hover)]"
                  title={m.name}
                  data-settings-member={m.id}
                >
                  <div className="shrink-0" data-group-mention-avatar={m.id}>
                    <ActivityAvatar phase={activeRuns?.find(run => run.sessionId === sessionId && run.agentId === m.id)?.activity}>
                    <AgentHoverCard agent={m}>
                      <AgentAvatar
                        id={m.id}
                        name={remarks[m.id] || m.name}
                        icon={m.icon}
                        src={m.logoUrl}
                        color={m.color}
                        availability={m.status.availability}
                      />
                    </AgentHoverCard>
                    </ActivityAvatar>
                  </div>
                  <div className="min-w-0 flex-1">
                    {/* 全名：竖排之后不再截断 */}
                    <span
                      className="block truncate text-body"
                      style={{ color: 'var(--td-text-color-primary)' }}
                    >
                      {remarks[m.id] || m.name}
                    </span>
                    <span
                      className="block truncate text-caption"
                      style={{ color: mMeta.color }}
                    >
                      {statusKey ? t(statusKey as MessageKey) : availabilityLabelOf(m)}
                    </span>
                  </div>
                  <CompactButton tag="button" variant="text" disabled={lastOne} onClick={() => removeMember(m.id)}
                    title={lastOne ? t('groupSettings.lastMember') : t('groupSettings.removeMember', { name: remarks[m.id] || m.name })}
                    aria-label={lastOne ? t('groupSettings.lastMember') : t('groupSettings.removeMember', { name: remarks[m.id] || m.name })}
                    className="group-member-remove shrink-0" data-settings-remove-member={m.id}>
                    {t('groupSettings.remove')}
                  </CompactButton>
                </div>
              );
            })}
            </div>
          </section>

          {tools && <div className="border-t border-[var(--tc-edge)] px-2 pt-2">{tools}</div>}
          <details className="px-2 pb-2" data-group-profile>
            <summary className="group-setting-row">
              <UserRound size={16} aria-hidden="true" />
              <span>{t('groupSettings.profile')}</span>
              <ChevronRight size={14} aria-hidden="true" className="group-setting-chevron" />
            </summary>
          <Section label={t('groupSettings.avatar')} />
          <div className="px-4 pb-3" data-group-avatar-section>
            <AvatarCropDialog
              file={cropFile}
              title={t('groupAvatar.hoverChange')}
              onCancel={() => setCropFile(null)}
              onConfirm={dataUrl => {
                setCropFile(null);
                if (!sessionId) return;
                setUploadingImage(true);
                void uploadGroupAvatar(sessionId, dataUrl)
                  .then(url => setGroupAvatarImage(sessionId, url))
                  .catch(err =>
                    MessagePlugin.error(
                      t('groupAvatar.uploadFailed', {
                        error: err instanceof Error ? err.message : String(err),
                      })
                    )
                  )
                  .finally(() => setUploadingImage(false));
              }}
            />
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              data-group-avatar-file
              onChange={e => {
                const f = e.target.files?.[0] ?? null;
                // 清空 value：同一张图再选一次也要能触发 onChange
                e.target.value = '';
                if (f) setCropFile(f);
              }}
            />
            <div className="flex flex-col">
              {/* 点击头像可上传图片 */}
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  data-group-avatar-preview
                  title={t('groupAvatar.uploadHint')}
                  aria-label={t('groupAvatar.hoverChange')}
                  className="group/av relative inline-flex shrink-0 rounded-[var(--tc-avatar-radius)]"
                  style={{ padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}
                >
                  <GroupAvatar
                    avatar={groupAvatar}
                    image={groupAvatarImage}
                    members={portraits}
                    title={title}
                  />
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 flex items-center justify-center rounded-[var(--tc-avatar-radius)] text-secondary opacity-0 transition-opacity group-hover/av:opacity-100"
                    style={{ backgroundColor: 'var(--tc-mask-soft)', color: '#fff' }}
                  >
                    <Pencil size={14} />
                  </span>
                </button>
              </div>
              {/* G-4（ui-review）：两个动作上下堆叠全宽 —— 236→260 加宽了，
                  但横排在窄栏里仍然拥挤，竖排后每个按钮都有完整的可点宽度 */}
              <div className="mt-3 flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={uploadingImage}
                  data-group-avatar-upload
                  className="tc-btn-brand w-full"
                >
                  {uploadingImage ? t('groupAvatar.uploading') : t('groupAvatar.upload')}
                </button>
                <button
                  type="button"
                  onClick={() => setAvatarPickerOpen(v => !v)}
                  aria-expanded={avatarPickerOpen}
                  data-group-avatar-toggle
                  className="tc-btn-secondary w-full"
                >
                  {t('groupAvatar.usePreset')}
                </button>
              </div>
              {/* 纠正动作：一行居中小链接。
                  · 有自定义图 → 「移除自定义」（覆盖层语义：图盖在预设上，先揭图）；
                  · 有预设 → 「恢复默认（成员拼贴）」一键清空图片与预设（B7 契约）。
                  两者都设时并存；都没有时不渲染——没有「撤销没做过的选择」的按钮。 */}
              {(groupAvatarImage || groupAvatar) && (
                <div className="mt-2 flex items-center justify-center gap-3">
                  {groupAvatarImage && (
                    <button
                      type="button"
                      onClick={() => sessionId && releaseImage(sessionId)}
                      data-group-avatar-remove-image
                      className="inline-flex h-8 items-center text-secondary underline-offset-2 transition-opacity hover:opacity-80 hover:underline"
                      style={{ color: 'var(--td-text-color-placeholder)' }}
                    >
                      {t('groupAvatar.remove')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      if (!sessionId) return;
                      if (groupAvatarImage) releaseImage(sessionId);
                      setGroupAvatar(sessionId, '');
                    }}
                    data-group-avatar-reset
                    className="inline-flex h-8 items-center text-secondary underline-offset-2 transition-opacity hover:opacity-80 hover:underline"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    {t('groupAvatar.reset')}
                  </button>
                </div>
              )}
            </div>
            {avatarPickerOpen && (
              <div className="mt-3">
                <AvatarPickerGrid
                  value={groupAvatar}
                  onChange={id => {
                    if (!sessionId) return;
                    setGroupAvatar(sessionId, id);
                    // A160 同款覆盖层语义：改选预设 = 放弃自定义图片。
                    // 只清标记的话，服务端的引用登记会留着一张永远无人显示的图。
                    if (groupAvatarImage) releaseImage(sessionId);
                  }}
                />
              </div>
            )}
          </div>

          <Divider />

          <Section label={t('groupSettings.nickname')} />
          <div className="px-4 pb-4">
            {editingNickname ? (
              <input
                autoFocus
                value={nicknameDraft}
                onChange={e => setNicknameDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    saveNickname(true);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    saveNickname(false);
                  }
                }}
                onBlur={() => saveNickname(true)}
                aria-label={t('groupSettings.nickname')}
                placeholder={t('groupSettings.nicknamePlaceholder')}
                className="w-full rounded-lg px-3 py-2 text-body outline-none"
                style={{
                  backgroundColor: 'var(--tc-surface-raised)',
                  border: '1px solid var(--td-brand-color)',
                  color: 'var(--td-text-color-primary)',
                }}
              />
            ) : (
              <button
                type="button"
                onClick={startEditNickname}
                data-group-nickname
                className="w-full rounded-lg px-3 py-2 text-left text-body transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{
                  backgroundColor: 'var(--tc-surface-raised)',
                  color: nickname ? 'var(--td-text-color-primary)' : 'var(--td-text-color-placeholder)',
                }}
              >
                {nickname || t('groupSettings.nicknamePlaceholder')}
              </button>
            )}
            <p className="tc-hint mt-1.5">{t('groupSettings.nicknameHint')}</p>
          </div>
          </details>

          {/* 只清空记录，保留群聊。删除整个会话由会话列表统一处理。 */}
          <div className="px-4 py-4" data-settings-footer>
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              data-clear-messages
              className="tc-btn-secondary w-full"
              style={{ color: 'var(--td-error-color)' }}
            >
              <Eraser size={14} aria-hidden="true" />
              {t('groupSettings.clearHistory')}
            </button>
          </div>
        </div>

      </aside>
      <div className="group-settings-resizer" role="separator" aria-orientation="vertical"
        aria-label={t('groupSettings.resize')} title={t('groupSettings.resize')}
        aria-valuemin={PANEL_MIN} aria-valuemax={PANEL_MAX} aria-valuenow={width} tabIndex={0}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointerId: event.pointerId, x: event.clientX, width: wrapRef.current?.clientWidth ?? width };
          document.body.dataset.resizing = '1';
          event.currentTarget.dataset.dragging = '1';
        }}
        onPointerMove={event => {
          const active = drag.current;
          if (!active || active.pointerId !== event.pointerId) return;
          const [min, max] = widthLimits();
          active.next = Math.max(min, Math.min(max, active.width + active.x - event.clientX));
          wrapRef.current?.style.setProperty('--tc-group-settings-width', `${active.next}px`);
        }}
        onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
        onDoubleClick={() => saveWidth(PANEL_WIDTH)}
        onKeyDown={event => {
          const [min, max] = widthLimits();
          const next = paneWidthFromKey(event.key, wrapRef.current?.clientWidth ?? width, min, max, 'right');
          if (next === undefined) return;
          event.preventDefault();
          saveWidth(next);
        }}
      />

      <ConfirmDialog
        open={confirmClear}
        title={t('groupSettings.clearHistory')}
        confirmText={t('groupSettings.confirmDelete')}
        danger
        onConfirm={() => {
          setConfirmClear(false);
          if (sessionId) void onClearMessages(sessionId);
        }}
        onCancel={() => setConfirmClear(false)}
      >
        {t('groupSettings.clearDesc')}
      </ConfirmDialog>
    </div>
  );
}

// ── 内部小件 ──────────────────────────────────────────────────────────

function Section({ label, count }: { label: string; count?: number }) {
  return (
    <div className="flex items-baseline gap-1.5 px-4 pb-2 pt-4">
      <span className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
        {label}
      </span>
      {typeof count === 'number' && (
        <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          {count}
        </span>
      )}
    </div>
  );
}

function Divider() {
  return <div className="my-1 h-px" style={{ backgroundColor: 'var(--tc-divider)' }} />;
}

/** 面板宽度。导出它，好让测试脚本与将来的窄屏适配共用同一个数 */
export const GROUP_SETTINGS_WIDTH = PANEL_WIDTH;

