import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, ChevronDown, ChevronRight, Search, X, Check } from 'lucide-react';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import { GroupAvatar, groupAvatarMembersOf } from './UserAvatar';
import { useAgentRemarks } from '../agentRemarks';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useTranslation } from '../i18n';
import { useSessionFlags } from '../sessionFlags';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { groupReplyOwnerOf, usesGroupReplyOwner } from '../../shared/group-reply-owner';
import { GroupReplyOwnerSelect, type GroupAssistantBinding } from './GroupReplyOwnerSelect';
import { agentStatusViewOf, groupModeLabel, type OrchestrationMode, type RegisteredAgent, type Session } from '../types';
import { GroupModePicker, GroupVerification } from './GroupModePicker';
import { MemberModel } from './GroupDefaultModels';
import { usesGroupModelDefaults } from '../../shared/orchestration';

type GroupModelSelections = Record<string, { model: string; reasoningEffort: string }>;
export type CreateGroup = (
  agentIds: string[],
  options: { title: string; mode: OrchestrationMode; groupReplyOwner?: string; groupAutoReview?: boolean; groupModels?: GroupModelSelections },
) => Promise<boolean>;

/**
 * 发起群聊弹窗（A45 反馈：会话栏的「+」要弹出「发起群聊 / 重新探测」，
 * 点发起群聊后按 IM 的建群弹窗做）。
 *
 * ## 版式（ui-review C-1~C-5，24/25 号效果图）
 *
 * 宽屏（≥1100px）左右两栏、**左边挑人、右边看已选**：
 *   · 左：搜索框 → AGENT 列表（每行「勾选圈 + 头像 + 名字」）。
 *   · 右：标题「发起群聊」+「已选择 N 个 AGENT」+ 已选名单（可逐个 ×）；
 *     未选人时显示引导与建群规则，不再是一大片空白（C-2）。
 *   · 底部操作条横贯整个弹窗：左侧「或打开一个已有群 →」次级文字链（C-4，
 *     原来它折叠在主区顶部，与「发起群聊」主任务混淆），右侧「取消 / 完成」
 *     ——次级在左、主操作在右，与确认框、权限卡同一顺序（C-5）。
 *
 * 窄屏（<1100px）右栏整体收起，只留左栏 + 底部「已选条」：
 *   「已选择 N 个 AGENT」+ 已选头像 chips（C-1）。原来的 `min(880px,100%)`
 *   在 1024×640 的小窗口里占宽 86%、几乎全屏；现在宽度
 *   `min(720px, calc(100vw - 48px))`、高度 `min(600px, calc(100vh - 48px))`，
 *   任何窗口下四周都留 24px。
 *
 * ## Agent 列表的字母分组（C-3）
 *
 * 分组是导航辅助，前提是「分组头比内容少」。6 个 Agent 配 C/G/H/O/W 五个
 * 字母组头是本末倒置，所以 **≤ 12 个时直接平铺**，超过才按首字母分段
 * （中文名落到 `#`，没有引拼音库——为几个名字加一个依赖不值）。
 */
/** C-1：右栏收起为底部已选条的断点（<1100px 单栏） */
const NARROW_QUERY = '(max-width: 1099.98px)';
/** C-3：不超过这个数不显示字母组头，直接平铺 */
const FLAT_LIST_MAX = 12;

export function NewGroupDialog({
  open,
  agents,
  groups,
  getAgent,
  onClose,
  onCreate,
  groupAssistant,
  onOpenGroup,
}: NewGroupDialogProps) {
  const { t, locale } = useTranslation();
  const navigate = useNavigate();
  const [keyword, setKeyword] = useState('');
  /** 勾选顺序无关，但已选名单按勾选先后排 —— 用户刚点的人在最后，能立刻看到 */
  const [selected, setSelected] = useState<string[]>([]);
  const [models, setModels] = useState<GroupModelSelections>({});
  const [mode, setMode] = useState<OrchestrationMode>('dispatch');
  const showModels = usesGroupModelDefaults(mode);
  const [autoReview, setAutoReview] = useState(false);
  const [replyOwner, setReplyOwner] = useState<string>();
  const [groupName, setGroupName] = useState('');
  const [creating, setCreating] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [contactsOpen, setContactsOpen] = useState(true);
  /** C-1：视口 <1100px 时右栏收起，已选名单落到底部已选条 */
  const narrow = useMediaQuery(NARROW_QUERY);
  const inputRef = useRef<HTMLInputElement>(null);
  const leftScrollRef = useRef<HTMLDivElement>(null);

  const remarks = useAgentRemarks();
  const flags = useSessionFlags();
  /** 显示名：备注优先 —— 与会话列表、通讯录、聊天头部同一套口径 */
  const nameOf = (a: RegisteredAgent) => remarks[a.id] || a.name;

  // 每次打开都从零开始：上次勾了谁、搜了什么，都不该带进这一次
  useEffect(() => {
    if (!open) return;
    setKeyword('');
    setSelected([]);
    setModels({});
    setMode('dispatch');
    setAutoReview(false);
    setReplyOwner(undefined);
    setGroupName('');
    setGroupsOpen(false);
    setContactsOpen(true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    // 锁定背景滚动；关闭时还原父级原来的值（不要硬写 ''）
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  // C-4：已有群入口挪到底部文字链后，展开的名单渲染在左栏顶部。
  // 触发点在屏幕底部，展开后把左栏滚回顶部，名单才真的在视线里。
  useEffect(() => {
    if (open && groupsOpen) leftScrollRef.current?.scrollTo({ top: 0 });
  }, [open, groupsOpen]);

  const kw = keyword.trim().toLowerCase();

  const filteredGroups = useMemo(
    () => (kw ? groups.filter(g => (g.title || '').toLowerCase().includes(kw)) : groups),
    [groups, kw]
  );

  // 与通讯录的「可用 / 已验证」一致。部分 Agent 单独配置群聊目标。
  const candidates = useMemo(() => new Map(agents
    .filter(a => a.capabilities.includes('chat') && a.status.groupReady !== false && (a.status.onDemand || agentStatusViewOf(a).key === 'ready'))
    .map(a => [a.id, a])), [agents]);
  const assistant = groupAssistant?.agentId && candidates.has(groupAssistant.agentId) ? groupAssistant : undefined;

  // 名册可能在弹窗打开时刷新。搜索只影响展示，不能清掉搜索范围外的勾选。
  useLayoutEffect(() => {
    const next = selected.filter(id => candidates.has(id));
    if (next.length !== selected.length) {
      setSelected(next);
      setModels(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => candidates.has(id))));
    }
    if (replyOwner && (replyOwner === ASSISTANT_SESSION_ID ? !assistant : !candidates.has(replyOwner))) {
      setReplyOwner(undefined);
    }
  }, [candidates, selected, replyOwner, assistant]);

  const filteredAgents = useMemo(
    () =>
      Array.from(candidates.values())
        .filter(a => !kw || nameOf(a).toLowerCase().includes(kw))
        // 按显示名排：分组之后每组内部的顺序也该是稳定的
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'zh-Hans-CN')),
    // nameOf 依赖 remarks，remarks 变了要重排
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [candidates, kw, remarks]
  );

  /** 首字母分段（只在 Agent 多于 FLAT_LIST_MAX 时用）：拉丁字母归自己，其余归 `#` */
  const buckets = useMemo(() => {
    if (filteredAgents.length <= FLAT_LIST_MAX) return null;
    const map = new Map<string, RegisteredAgent[]>();
    for (const a of filteredAgents) {
      const first = nameOf(a).trim().charAt(0).toUpperCase();
      const key = /[A-Z]/.test(first) ? first : '#';
      const list = map.get(key);
      if (list) list.push(a);
      else map.set(key, [a]);
    }
    // A→Z 在前，`#` 收尾（IM 的惯例）
    return [...map.entries()].sort(([a], [b]) => {
      if (a === '#') return 1;
      if (b === '#') return -1;
      return a.localeCompare(b);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredAgents, remarks]);

  const setMemberModel = (id: string, model: string, reasoningEffort = '') => {
    setModels(prev => {
      const next = { ...prev };
      if (model || reasoningEffort) next[id] = { model, reasoningEffort };
      else delete next[id];
      return next;
    });
  };

  const toggle = (id: string) => {
    if (creating) return;
    if (selected.includes(id)) {
      if (replyOwner === id) setReplyOwner(undefined);
      if (models[id]) setMemberModel(id, '');
    }
    setSelected(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const submit = async () => {
    if (selected.length === 0 || creating) return;
    setCreating(true);
    try {
      const groupReplyOwner = usesGroupReplyOwner(mode) ? groupReplyOwnerOf(replyOwner, selected) : undefined;
      if (await onCreate(selected, { title: groupName.trim(), mode, groupReplyOwner,
        groupModels: showModels && Object.keys(models).length ? models : undefined,
        groupAutoReview: mode === 'dispatch' && autoReview })) onClose();
    } finally {
      setCreating(false);
    }
  };

  function changeMode(next: OrchestrationMode) {
    if (!groupName || groupName === groupModeLabel(mode, locale === 'en')) {
      setGroupName(next === 'dispatch' ? '' : groupModeLabel(next, locale === 'en'));
    }
    setMode(next);
  }

  if (!open) return null;

  const selectedMember = (id: string) => {
    const member = getAgent(id);
    const name = member ? nameOf(member) : id;
    const remove = t('newGroup.remove', { name });
    return <div key={id} data-new-group-selected={id} className="flex min-w-0 items-start gap-1 px-1 py-1">
      {showModels && member ? <MemberModel compact onOpenSettings={onClose} member={member.name === name ? member : { ...member, name }}
        model={models[id]?.model || ''} effort={models[id]?.reasoningEffort} disabled={creating}
        onChange={(value, effort) => setMemberModel(id, value, effort)} /> :
        <div className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-body">
          <AgentAvatar id={id} name={name} icon={member?.icon} src={member?.logoUrl} color={member?.color}
            tileSize={22} availability={member?.status.availability} showStatus={false} />
          <span className="truncate" title={name}>{name}</span>
        </div>}
      <button type="button" disabled={creating} onClick={() => toggle(id)} title={remove} aria-label={remove}
        className="tc-icon-btn h-8 w-8 shrink-0 text-[var(--td-text-color-secondary)]">
        <X size={14} />
      </button>
    </div>;
  };

  /** 一行可勾选的 Agent（左栏与字母分组共用同一行结构） */
  const agentRow = (a: RegisteredAgent) => {
    const checked = selected.includes(a.id);
    return (
      <button
        key={a.id}
        type="button"
        onClick={() => toggle(a.id)}
        aria-pressed={checked}
        data-new-group-agent={a.id}
        className="tc-list-item flex w-full items-center gap-2.5 px-5 py-2.5 text-left"
      >
        {/* 勾选圈在**左边**：IM 的建群列表就是「圈 → 头像 → 名字」，
            圈在右边会跟「在线状态」抢行尾那一小块地方 */}
        <span
          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full transition-colors"
          style={{
            backgroundColor: checked ? 'var(--td-brand-color)' : 'transparent',
            // A115 续：未选中态的勾选框走 --tc-edge-strong
            // （7% 墨）—— 控件轮廓档。1.5px 保留：18px 的
            // 圆圈上 1px 显得太细。
            border: checked ? 'none' : '1.5px solid var(--tc-edge-strong)',
            color: 'var(--tc-on-brand)',
          }}
        >
          {checked && <Check size={11} />}
        </span>
        <AgentAvatar
          id={a.id}
          name={nameOf(a)}
          icon={a.icon}
          src={a.logoUrl}
          color={a.color}
          availability={a.status.availability}
        />
        <span className="min-w-0 flex-1 truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
          {nameOf(a)}
        </span>
      </button>
    );
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        // 只有点在遮罩本身才关闭：从面板里按下、拖到遮罩上松手不该关
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('contacts.newGroup')}
        data-new-group-dialog
        /* A115：统一走 `.tc-dialog` —— 半透明玻璃 + 四层立体影，遮罩是
           `--tc-mask-soft`（与另外四个弹窗同一套语言）。
           C-1：720 上限 + 视口四周 24px（高度同规则），小窗口不再近全屏；
           固定外框（A138：尺寸不许跟内容走），内容多了自己滚。 */
        className="tc-dialog flex h-[min(600px,calc(100vh-48px))] w-[min(720px,calc(100vw-48px))] flex-col overflow-x-hidden overflow-y-auto rounded-2xl"
      >
        <div className="shrink-0 space-y-2 border-b border-[var(--tc-divider)] px-5 py-3 max-sm:space-y-1.5 max-sm:px-3 max-sm:py-2">
          <GroupModePicker creating mode={mode} autoReview={autoReview} onChange={changeMode} />
          <input
            value={groupName}
            maxLength={100}
            onChange={e => setGroupName(e.target.value)}
            aria-label={t('newGroup.name')}
            placeholder={t('newGroup.name')}
            className="w-full rounded-md bg-[var(--tc-fill-hover)] px-2.5 py-1.5 text-body"
          />
          {usesGroupReplyOwner(mode) && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-body">
              {selected.length > 0 && <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="shrink-0">{t('chat.groupReply.default')}</span>
                <GroupReplyOwnerSelect
                  members={selected.map(id => ({ id, name: getAgent(id)?.name ?? id }))}
                  assistant={assistant}
                  owner={replyOwner}
                  onChange={setReplyOwner}
                  disabled={creating}
                />
              </div>}
              {['dispatch','leader','supervisor'].includes(mode) && <GroupVerification compact disabled={creating}
                checked={autoReview}
                onChange={next => {
                  setAutoReview(next);
                  if (mode !== 'dispatch') changeMode(next ? 'supervisor' : 'leader');
                }} />}
            </div>
          )}
        </div>
        {/* ── 中段：左栏（挑人）+ 宽屏右栏（已选）── */}
        <div className="flex min-h-[178px] flex-1">
          <div
            className="flex min-w-0 flex-1 flex-col"
            style={{ backgroundColor: 'var(--tc-surface-chrome)' }}
          >
            {/*
              A51（反馈「文字上下左右边距太窄」）：整块内距从 16/12 提到 20/16，
              行内距从 8 提到 10。头部高度**写死 72px**（= 16 + 40 搜索胶囊 + 16），
              宽屏右栏头部用同一个值：不写死的话两条底部分隔线差 16px 对不上。
            */}
            <div
              className="flex h-[72px] shrink-0 items-center px-5 max-lg:h-12 max-sm:px-2"
              style={{ borderBottom: '1px solid var(--tc-divider)' }}
            >
              <div
                // ⚠️ 必须 `w-full`：头部改成 flex 之后，这个胶囊成了 flex 项，
                // 不给宽度就按内容收缩（实测只剩 197px，搜索框窄得没法用）。
                className="flex h-10 w-full items-center gap-2 rounded-full bg-transparent px-3.5 transition-colors focus-within:bg-[var(--tc-fill-hover)]"
              >
                <Search size={14} style={{ color: 'var(--td-text-color-placeholder)' }} />
                <input
                  ref={inputRef}
                  value={keyword}
                  onChange={e => setKeyword(e.target.value)}
                  placeholder={t('newGroup.search')}
                  className="w-full bg-transparent text-body outline-none"
                  style={{ color: 'var(--td-text-color-primary)' }}
                  data-new-group-search
                />
                {/* E-3：有内容时显示 × 清除（同通讯录搜索框） */}
                {keyword && (
                  <button
                    type="button"
                    onClick={() => { setKeyword(''); inputRef.current?.focus(); }}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                    aria-label={t('contacts.clearSearch')}
                    data-new-group-search-clear
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>

            {/* C-2：列表底部 16px 留白（pb-4），末行不再被裁一半 */}
            <div ref={leftScrollRef} data-new-group-candidates className="min-h-0 flex-1 overflow-y-auto pb-4 pt-1.5">
              {/* 已有群名单（C-4）：入口挪到底部文字链，展开后渲染在左栏顶部。
                  它的用途是「接着上次那个群聊」，不是建群的主路径。 */}
              {groupsOpen && (
                <div className="pb-1" data-existing-groups-section>
                  <div
                    className="flex items-center gap-1.5 px-5 pb-1 pt-2 text-caption"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    {t('newGroup.existingSection')}
                    <span className="ml-auto">{groups.length}</span>
                  </div>
                  {filteredGroups.length === 0 ? (
                    <div className="px-12 py-2.5 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      <p>{groups.length === 0 ? t('newGroup.noGroups') : t('newGroup.noMatchGroups')}</p>
                      {/* 只有「搜出空」才给出口；一条群都没有时清搜索也没用 */}
                      {groups.length > 0 && kw && (
                        <button
                          type="button"
                          onClick={() => setKeyword('')}
                          className="mt-1.5 inline-flex h-8 items-center text-secondary underline"
                          style={{ color: 'var(--td-brand-color)' }}
                          data-new-group-clear-search
                        >
                          {t('contacts.clearSearch')}
                        </button>
                      )}
                    </div>
                  ) : (
                    filteredGroups.map(g => {
                      const members = (g.agentIds ?? [])
                        .map(id => getAgent(id)?.name)
                        .filter(Boolean) as string[];
                      const memberCount = g.agentIds?.length ?? 0;
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => onOpenGroup(g.id)}
                          data-existing-group={g.id}
                          className="tc-list-item flex w-full items-center gap-2.5 px-5 py-2.5 text-left"
                        >
                          <GroupAvatar
                            avatar={flags[g.id]?.avatar}
                            image={flags[g.id]?.avatarImage}
                            members={groupAvatarMembersOf(g.agentIds, getAgent)}
                          />
                          <span className="min-w-0 flex-1">
                            <span
                              className="block truncate text-body font-medium"
                              style={{ color: 'var(--td-text-color-primary)' }}
                            >
                              {g.title || members.join('、') || t('contacts.groupFallback')}
                            </span>
                            <span
                              className="block truncate text-caption"
                              style={{ color: 'var(--td-text-color-placeholder)' }}
                            >
                              {t(memberCount === 1 ? 'contacts.memberOne' : 'contacts.memberMany', {
                                n: memberCount,
                              })}
                            </span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              )}

              {/* AGENT */}
              <button
                type="button"
                onClick={() => setContactsOpen(v => !v)}
                aria-expanded={contactsOpen}
                className="flex w-full items-center gap-1.5 px-5 py-2.5 text-left text-body transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{ color: 'var(--td-text-color-primary)' }}
              >
                {contactsOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                {t('newGroup.agentSection')}
                <span className="ml-auto text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {filteredAgents.length}
                </span>
              </button>

              {contactsOpen &&
                (candidates.size === 0 ? (
                  <div className="flex flex-col items-center gap-2 px-5 py-3 text-center">
                    <p className="text-body">{t('newGroup.noAvailableAgents')}</p>
                    <p className="text-secondary text-[var(--td-text-color-secondary)]">{t('newGroup.setupHint')}</p>
                    <div className="flex flex-wrap justify-center gap-2">
                      <CompactButton variant="outline" onClick={() => { onClose(); navigate('/contacts'); }}>
                        {t('chat.first.contacts')}
                      </CompactButton>
                      <CompactButton variant="outline" onClick={() => { onClose(); navigate('/settings?section=providers&sources=1'); }}>
                        {t('settings.openSettings')}
                      </CompactButton>
                    </div>
                  </div>
                ) : filteredAgents.length === 0 ? (
                  <div className="px-12 py-3 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                    <p>{t('newGroup.noMatchAgents')}</p>
                    {kw && (
                      <button
                        type="button"
                        onClick={() => setKeyword('')}
                        className="mt-1.5 inline-flex h-8 items-center text-secondary underline"
                        style={{ color: 'var(--td-brand-color)' }}
                        data-new-group-clear-search
                      >
                        {t('contacts.clearSearch')}
                      </button>
                    )}
                  </div>
                ) : buckets ? (
                  /* C-3：Agent 多于 12 个才按首字母分段 */
                  buckets.map(([letter, list]) => (
                    <div key={letter}>
                      <div
                        className="px-6 pb-1 pt-3 text-caption"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                      >
                        {letter}
                      </div>
                      {list.map(agentRow)}
                    </div>
                  ))
                ) : (
                  filteredAgents.map(agentRow)
                ))}
            </div>
          </div>

          {/* ── 宽屏右栏：已选（C-1：<1100px 时整栏收起，落到底部已选条）── */}
          {!narrow && candidates.size > 0 && (
            <div
              className="flex w-[320px] shrink-0 flex-col"
              style={{
                // 显式给底色，不靠「父级是白的所以看起来是白的」：深色 + 玻璃态下
                // 父级是半透明的，不给的话右栏会透出弹窗背后那一层，与左栏的实色
                // 并排看就是「一半实、一半虚」。
                backgroundColor: 'var(--tc-surface-content)',
                borderLeft: '1px solid var(--tc-divider)',
              }}
            >
              <div
                className="flex h-[72px] shrink-0 flex-col justify-center gap-0.5 px-5"
                style={{ borderBottom: '1px solid var(--tc-divider)' }}
              >
                <h2 className="text-title-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                  {t('contacts.newGroup')}
                </h2>
                <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {t('newGroup.selectedCount', { n: selected.length })}
                </span>
              </div>

              <div data-new-group-selected-list className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2">
                {selected.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center">
                    <p className="text-body">{t('newGroup.pickFromLeft')}</p>
                    <p className="text-secondary text-[var(--td-text-color-secondary)]">{t('newGroup.ruleEditable')}</p>
                  </div>
                ) : (
                  <div className="min-w-0">{selected.map(selectedMember)}</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* ── 窄屏已选条（C-1）：右栏收起后，已选名单从这里看、从这里删 ── */}
        {narrow && candidates.size > 0 && (
          <div className="shrink-0 border-t border-[var(--tc-divider)] px-4 py-2" data-new-group-selected-bar>
            <div className="flex flex-wrap items-center justify-between gap-x-2 text-secondary">
              <span className="font-medium">{t('newGroup.selectedCount', { n: selected.length })}</span>
              {!selected.length && <span className="text-[var(--td-text-color-secondary)]">{t('newGroup.needOne')}</span>}
            </div>
            {!!selected.length && <div data-new-group-selected-list
              className="mt-1 max-h-[min(22vh,144px)] overflow-y-auto overscroll-contain">
              {selected.map(selectedMember)}
            </div>}
          </div>
        )}

        {/* ── 底部操作条：文字链在左，按钮在右（C-4 / C-5）── */}
        <div
          className="flex shrink-0 items-center gap-2.5 px-5 py-4 max-sm:gap-1 max-sm:px-3 max-sm:py-2"
          style={{ borderTop: '1px solid var(--tc-divider)' }}
        >
          <button
            type="button"
            onClick={() => setGroupsOpen(v => !v)}
            aria-expanded={groupsOpen}
            data-existing-groups-toggle
            className="inline-flex min-w-0 items-center gap-1 rounded text-body transition-colors hover:underline max-sm:text-secondary"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            {t('newGroup.openExisting')}
            {groupsOpen ? <ChevronDown size={14} /> : <ArrowRight size={14} />}
          </button>
          <div className="ml-auto flex items-center gap-2.5">
            <button type="button" onClick={onClose} className="tc-btn-secondary">
              {t('newGroup.cancel')}
            </button>
            <button
              type="button"
              onClick={submit}
              disabled={selected.length === 0 || creating}
              aria-busy={creating}
              /* A139：禁用态必须说明「为什么点不了」。原来只有一颗灰按钮 ——
                 用户（尤其第一次用的人）看不出是「还没选人」还是「坏了」。
                 `title` 是鼠标侧的解释，界面侧的解释写在右栏空态 /
                 窄屏已选条里。 */
              title={candidates.size === 0 ? t('newGroup.noAvailableAgents') : selected.length === 0 ? t('newGroup.submitHint') : undefined}
              data-new-group-submit
              className="tc-btn-brand"
            >
              {t('newGroup.submit')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

interface NewGroupDialogProps {
  open: boolean;
  /** 可见名册。建群仅从中选择可用成员，已有群仍按完整名册显示。 */
  agents: RegisteredAgent[];
  /** 已有的群聊会话：底部「或打开一个已有群」展开后就是这份数据 */
  groups: Session[];
  getAgent: (id: string | undefined) => RegisteredAgent | undefined;
  onClose: () => void;
  /** 点「完成」：把勾选到的成员 id 交给上层建群 */
  onCreate: CreateGroup;
  groupAssistant?: GroupAssistantBinding;
  /** 点已有群：直接进那个群，关掉弹窗 */
  onOpenGroup: (sessionId: string) => void;
}
