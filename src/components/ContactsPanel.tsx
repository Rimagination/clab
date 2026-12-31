import { useEffect, useId, useMemo, useState } from 'react';
import {
  PackageSearch,
  Search,
  Plus,
  PencilLine,
  IdCard,
  ChevronDown,
  ChevronRight,
  Download,
  Terminal,
  Trash2,
  EyeOff,
  X,
  MessagesSquare,
  MessageSquarePlus,
  Pin,
  PinOff,
} from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { runtimeBusy, runtimeSetup } from '../../shared/agent-runtime';
import { changeRuntime, useAgentRuntimes, useRuntime } from '../agentRuntimes';
import { useAgentLogin } from '../agentLogin';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import { BatchConnectionTest } from './BatchConnectionTest';
import { AgentHoverCard } from './AgentHoverCard';
import { GetAgentsDialog, isInstallable } from './GetAgentsDialog';
import { ContextMenu } from './ContextMenu';
import { RemarkDialog } from './RemarkDialog';
import { ConfirmDialog } from './ConfirmDialog';
import { AddCustomCliDialog } from './AddCustomCliDialog';
import { AddAcpAgentDialog } from './AddAcpAgentDialog';
import { LoginTerminalDialog } from './LoginTerminalDialog';
import { EmptyState } from './EmptyState';
import { useAgentRemarks, setAgentRemark } from '../agentRemarks';
import { setNewChatAgent, useNewChatAgent } from '../newChatAgent';
import {
  SEARCH_PILL_CLASS,
  SEARCH_ROW_CLASS,
  ROUND_ADD_CLASS,
  SEARCH_ICON_SIZE,
  ADD_ICON_SIZE,
} from './columnHeader';
import {
  agentEntryAction, agentStatusViewOf, contactName, contactStatusKey, diagnosticActionOf,
  type AgentSetupSection, type ComingSoonAgent, type RegisteredAgent,
} from '../types';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';
import { useFleet } from '../fleet';
import { FleetContacts, remoteContacts } from './FleetLists';

interface ContactsPanelProps {
  /** 切换到单栏时保留添加目录和安装进度。 */
  hidden?: boolean;
  agents: RegisteredAgent[];
  /**
   * 被用户从列表移除的内置 Agent。与 `agents` 互斥：它们不出现在通讯录，
   * 只透传给「添加 Agent」目录供恢复。
   */
  hiddenAgents?: RegisteredAgent[];
  /** A210：只透传给「获取 Agent」弹窗的独立分组，不参与通讯录任何判定 */
  comingSoon?: ComingSoonAgent[];
  loading: boolean;
  probing: boolean;
  error: string | null;
  onProbe: () => Promise<RegisteredAgent[] | undefined>;
  onProbeOne?: (id: string) => Promise<unknown>;
  /** 把内置 Agent 从列表移除（可恢复） */
  onHideAgent?: (agentId: string) => void;
  /** 把已移除的内置 Agent 放回列表 */
  onShowAgent?: (agentId: string) => Promise<boolean>;
  onViewDetail: (agentId: string, section?: AgentSetupSection) => void;
  onStartChat: (agentId: string) => void;
  onStartConnectedAgent?: (agent: RegisteredAgent) => void;
  onLoginStatusChanged?: () => void;
  /** 窄屏单栏模式：铺满整宽、不要右边线 */
  compact?: boolean;
  /**
   * 跳到设置页某条 Agent 的凭据行（A71）。
   * 需要配置 API Key 的 Agent 可直接打开对应凭据项。
   */
  onOpenCredential?: (agentId: string) => void;
  /**
   * E-2：把「搜索无结果」抬给宿主（App 的右侧空态要用）。
   * `true` = 有关键词且当前列表没有匹配项。关键词变化 / 清空时回调 false。
   */
  onNoMatchChange?: (noMatch: boolean) => void;
  /**
   * 受控关键词（E-2）：右侧「清除搜索」按钮要能清掉左栏的搜索词，
   * 所以词的**唯一真源**上移到 App。不传 = 非受控，组件自己管（老行为）。
   */
  keyword?: string;
  onKeywordChange?: (keyword: string) => void;
  selectedAgentId?: string | null;
}

type CustomRemoveKind = 'cli' | 'http' | 'acp-registry' | 'acp-local';

export function ContactsPanel({
  hidden = false,
  agents,
  hiddenAgents = [],
  comingSoon = [],
  loading,
  probing,
  error,
  onProbe,
  onProbeOne,
  onHideAgent,
  onShowAgent,
  onViewDetail,
  onStartChat,
  onStartConnectedAgent,
  onLoginStatusChanged,
  compact = false,
  onOpenCredential,
  onNoMatchChange,
  keyword: keywordProp,
  onKeywordChange,
  selectedAgentId,
}: ContactsPanelProps) {
  const { t } = useTranslation();
  // 关键词真源：受控（App 抬走了）或本地。两条路径都同步回调宿主。
  const [keywordInner, setKeywordInner] = useState('');
  const keyword = keywordProp !== undefined ? keywordProp : keywordInner;
  const { hosts } = useFleet();
  const remote = useMemo(() => remoteContacts(hosts, keyword), [hosts, keyword]);
  const setKeyword = (next: string) => {
    setKeywordInner(next);
    onKeywordChange?.(next);
  };
  const runtimes = useAgentRuntimes();
  const managed = runtimes.filter(r => r.managed && agents.some(a => a.id === r.id));
  const updates = managed.filter(r => r.update && !r.blocked);
  const [checkedSince, setCheckedSince] = useState(0);
  const componentsCurrent = checkedSince > 0 && managed.every(r => !r.error && !r.blocked &&
    !r.update && r.checkedAt && r.checkedAt >= checkedSince);
  const [getAgentsOpen, setGetAgentsOpen] = useState(false);
  /**
   * A223：手动添加 CLI Agent 弹窗。editingId 非空 = 编辑模式
   * （从自定义条目的右键菜单进入）。
   */
  const [addCliOpen, setAddCliOpen] = useState(false);
  const [editingCliId, setEditingCliId] = useState<string | null>(null);
  const [acpOpen, setAcpOpen] = useState(false);
  /** ACP Registry / 本地 ACP 添加弹窗的移除目标 */
  const [removeTarget, setRemoveTarget] = useState<{
    id: string;
    name: string;
    kind: CustomRemoveKind;
  } | null>(null);
  /** 内置 Agent「从列表移除」确认（可恢复，不是删除） */
  const [hideTarget, setHideTarget] = useState<{ id: string; name: string } | null>(null);
  /** P2：登录代管终端（open_login 且该 Agent 有已核实登录命令时直开） */
  const [loginTerminalAgent, setLoginTerminalAgent] = useState<RegisteredAgent | null>(null);

  const visibleAgents = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    return agents.filter(agent => !query || [agent.name, agent.id, agent.vendor, agent.familyName, agent.description]
      .some(value => value?.toLowerCase().includes(query)));
  }, [agents, keyword]);

  const total = agents.length;
  /** 一条都没就绪 = 真正的新用户场景（安装包里不带任何 CLI），值得在列表顶上提示 */
  const readyCount = agents.filter(a => agentEntryAction(a) === 'chat').length;
  const installableCount = agents.filter(isInstallable).length;

  // ── 自建条目的编辑 / 移除 ────────────────────────────────────────
  // 移除走确认框：删的是「联系人」，误触右键直接删没有后悔药。
  const removeCustomAgent = async (target: { id: string; name: string; kind: CustomRemoveKind }) => {
    const base =
      target.kind === 'cli'
        ? '/api/agents/custom-cli'
        : target.kind === 'http'
          ? '/api/agents/custom'
          : '/api/agents/custom-acp';
    try {
      const r = await api.delete(`${base}/${encodeURIComponent(target.id)}`);
      const data = (await r.json().catch(() => ({}))) as {
        error?: string;
        runtimeWarning?: string;
      };
      if (!r.ok) {
        MessagePlugin.warning(data.error || t('acp.errGeneric'));
        return;
      }
      if (data.runtimeWarning) MessagePlugin.warning(data.runtimeWarning);
    } catch (e: unknown) {
      MessagePlugin.warning(e instanceof Error && e.message ? e.message : t('acp.errGeneric'));
    } finally {
      setRemoveTarget(null);
      (onLoginStatusChanged ?? onProbe)();
    }
  };

  const customMenuOf = (
    agent: RegisteredAgent
  ): Pick<ContactRowProps, 'onEdit' | 'onRemove'> => {
    if (agent.id.startsWith('customacp-')) {
      const kind: CustomRemoveKind =
        agent.customAcp?.source === 'registry' ? 'acp-registry' : 'acp-local';
      return {
        onRemove: () => setRemoveTarget({ id: agent.id, name: agent.name, kind }),
      };
    }
    if (agent.id.startsWith('customcli-')) {
      return {
        onEdit: () => {
          setEditingCliId(agent.id);
          setAddCliOpen(true);
        },
        onRemove: () => setRemoveTarget({ id: agent.id, name: agent.name, kind: 'cli' }),
      };
    }
    return {
      ...(onOpenCredential ? { onEdit: () => onOpenCredential(agent.id) } : {}),
      onRemove: () => setRemoveTarget({ id: agent.id, name: agent.name, kind: 'http' }),
    };
  };

  /** 内置 Agent 的「从列表移除」：可恢复，所以不需要重新探测 */
  const hideBuiltin = (target: { id: string; name: string }) => {
    setHideTarget(null);
    onHideAgent?.(target.id);
  };
  /** 内置条目的右键菜单项（自建条目走编辑/删除，不出现这一项） */
  const hideMenuOf = (agent: RegisteredAgent) =>
    onHideAgent && !agent.custom
      ? { onHide: () => setHideTarget({ id: agent.id, name: agent.name }) }
      : {};

  // 已确认在线的优先，其次是仍可发消息的条目。同族只在同一排序档内合组。
  const sections = useMemo(() => {
    const rankedAgents = visibleAgents.map(agent => {
      const status = agentStatusViewOf(agent).key;
      const priority = status === 'ready' ? 0 : agentEntryAction(agent, status) === 'chat' ? 1 : 2;
      return { agent, priority, groupKey: agent.family ? `${priority}:${agent.family}` : undefined };
    }).sort((a, b) => a.priority - b.priority);

    const byFamily = new Map<string, RegisteredAgent[]>();
    for (const { agent, groupKey } of rankedAgents) {
      if (!groupKey) continue;
      const members = byFamily.get(groupKey) ?? [];
      members.push(agent);
      byFamily.set(groupKey, members);
    }

    type Section =
      | { type: 'single'; agent: RegisteredAgent }
      | { type: 'family'; key: string; family: string; label: string; members: RegisteredAgent[] };

    const out: Section[] = [];
    const emitted = new Set<string>();
    for (const { agent, groupKey } of rankedAgents) {
      const members = groupKey ? byFamily.get(groupKey) : undefined;
      if (groupKey && agent.family && members && members.length > 1) {
        if (emitted.has(groupKey)) continue;
        emitted.add(groupKey);
        out.push({
          type: 'family',
          key: groupKey,
          family: agent.family,
          label: agent.familyName ?? agent.family,
          members,
        });
      } else {
        out.push({ type: 'single', agent });
      }
    }
    return out;
  }, [visibleAgents]);

  /** 折叠状态：默认全部展开 —— 要展开才能看见谁在线，那就不是名单了 */
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // E-2：搜索无结果要抬给宿主 —— 右侧空态不能再说「从左侧选一个 Agent」
  //（左侧明明一条都没匹配上）。关键词为空 / 有匹配时回调 false。
  useEffect(() => {
    onNoMatchChange?.(keyword.trim().length > 0 && visibleAgents.length === 0 && remote.length === 0);
  }, [keyword, visibleAgents.length, remote.length, onNoMatchChange]);

  return (
    <div
      className={`flex flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        display: hidden ? 'none' : undefined,
        // 与会话列表同一个宽度令牌，切栏不跳宽
        width: compact ? undefined : 'var(--tc-sidebar-width)',
        // A103：微圆角，与 ConversationList 同规格（见那里的注释）。
        // A26 的 `.tc-split-hairline` 分栏线随缝的出现一并移除。
        borderRadius: 'var(--tc-column-radius)',
      }}
    >
      <div
        className="shrink-0"
        style={{
          backgroundColor: 'var(--tc-surface-chrome)',
          borderBottom: '1px solid var(--tc-divider)',
          // A110：与 ConversationList 栏头同因同治 —— 铺满栏宽的不透明块
          // 会把父容器的圆角直角填平（父级 overflow 是 visible，不裁剪）。
          // 详见 ConversationList.tsx 里那段注释。
          borderRadius: 'var(--tc-column-radius) var(--tc-column-radius) 0 0',
        }}
      >
        <div className={SEARCH_ROW_CLASS}>
          {/* 搜索胶囊：圆角全圆，与 IM 的搜索框同一形态。
              尺寸类名来自 columnHeader.ts —— 与会话栏共用一份真源，
              两栏切换时搜索框不能有任何跳动。
              A84：底色已收进 SEARCH_PILL_CLASS（常态透明、hover/聚焦才浮现），
              这里不再内联 backgroundColor —— 两栏各写一份正是当初不一致的根因。 */}
          <div className={SEARCH_PILL_CLASS}>
            <Search size={SEARCH_ICON_SIZE} style={{ color: 'var(--td-text-color-placeholder)' }} />
            <input
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder={t('contacts.search')}
              className="w-full bg-transparent text-body outline-none"
              style={{ color: 'var(--td-text-color-primary)' }}
            />
            {/* E-3：有内容时显示 × 清除按钮 —— 不用让用户一个个删字。
                无内容时不渲染（而不是摆一个禁用的 ×）：空搜索框里放一个
                点不动的叉是噪声。 */}
            {keyword.length > 0 && (
              <button
                type="button"
                onClick={() => setKeyword('')}
                title={t('contacts.clearSearch')}
                aria-label={t('contacts.clearSearch')}
                data-contacts-search-clear
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                <X size={14} />
              </button>
            )}
          </div>

          <button type="button" onClick={() => setGetAgentsOpen(true)}
            title={t('contacts.getAgents')} aria-label={t('contacts.getAgents')} aria-haspopup="dialog"
            aria-expanded={getAgentsOpen} className={ROUND_ADD_CLASS} data-contacts-get-agents
            style={{ color: 'var(--td-text-color-secondary)' }}>
            <Plus size={ADD_ICON_SIZE} />
          </button>
        </div>

      </div>

      {error && (
        <div
          className="mx-3 mt-2 rounded-lg px-2.5 py-1.5 text-secondary"
          style={{ backgroundColor: 'var(--td-error-color-1)', color: 'var(--td-error-color-6)' }}
        >
          {t('contacts.loadFailed', { error })}
        </div>
      )}

      <div className="mx-3 flex flex-wrap items-center justify-between gap-1 py-1 text-secondary"
        style={{ color: 'var(--td-text-color-secondary)' }} data-runtime-updates>
        <BatchConnectionTest onProbe={onProbe} probing={probing} />
        {managed.length > 0 && <>
          <CompactButton type="button" variant="text" disabled={managed.some(runtimeBusy) || managed.every(r => r.blocked)}
            title={t('contacts.checkComponentsHint', { count: managed.length })}
            icon={<PackageSearch size={14} aria-hidden="true" />}
            onClick={() => {
              setCheckedSince(Date.now());
              managed.filter(r => !r.blocked).forEach(r => void changeRuntime(r.id, 'check'));
            }}>
            {t(managed.some(r => r.phase === 'checking') ? 'contacts.checkingComponents' : 'contacts.checkComponents')}
          </CompactButton>
          {componentsCurrent && <span role="status" className="text-caption">{t('contacts.componentsCurrent')}</span>}
          {updates.length > 0 ? <CompactButton type="button" variant="text" disabled={managed.some(runtimeBusy)}
            onClick={() => updates.forEach(r => void changeRuntime(r.id, 'update'))}>
            {t('contacts.updateComponents', { count: updates.length })}</CompactButton>
            : managed.some(r => r.error || r.blocked) && <span>{t('contacts.checkComponentError')}</span>}
        </>}
      </div>

      {/* 列表区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {/* A71：一条都没就绪时给一条提示。这是**新用户的第一屏** ——
            安装包里只有定义、没有任何 CLI，所以他看到的是整列灰点。
            不提示的话，用户会以为应用坏了，而不是"需要自己装"。
            只在这一种情况下出现（readyCount === 0）：只要有一条能用，
            这条提示就变成噪音，改从「+ → 获取 Agent」进。 */}
        {total > 0 && readyCount === 0 && (
          <button
            type="button"
            onClick={() => setGetAgentsOpen(true)}
            className="mb-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left"
            style={{
              backgroundColor: 'var(--td-brand-color-light)',
              color: 'var(--td-brand-color)',
            }}
            data-get-agents-banner
          >
            <Download size={14} />
            {/* 不 truncate：英文「11 agents are not ready yet · See how to get them」
                在 264px 栏宽下会被截掉后半句（恰好是入口文案）。允许折行，
                中文仍是单行，英文最多两行；这是自适应而不是固定高度。 */}
            <span className="min-w-0 flex-1 text-caption">
              {installableCount > 0
                ? t(installableCount === 1 ? 'contacts.notReadyOne' : 'contacts.notReadyMany', {
                    n: installableCount,
                  })
                : t('contacts.noneReady')}
              {t('contacts.howToGet')}
            </span>
          </button>
        )}
        {loading && total === 0 ? (
          <div
            className="px-3 py-10 text-center text-body"
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            {t('contacts.loading')}
          </div>
        ) : (
          <div data-contacts-list>
            <FleetContacts groups={remote} />
            {visibleAgents.length === 0 && !remote.length ? (
              /* 共性 3 / E-1：搜索无结果走统一空态（图标 + 标题 + 一行说明 +
                 「清除搜索」出口）；没关键词的空名册同样收进组件，不再各写一套。 */
              <EmptyState
                icon={keyword ? Search : MessagesSquare}
                fill
                compact
                title={
                  keyword
                    ? t('contacts.noMatchAgents')
                    : hiddenAgents.length > 0
                      ? t('contacts.allHidden')
                      : t('contacts.noAgents')
                }
                description={
                  keyword
                    ? t('contacts.noMatchDesc')
                    : hiddenAgents.length > 0
                      ? t('contacts.allHiddenDesc')
                      : undefined
                }
                action={
                  keyword
                    ? t('contacts.clearSearch')
                    : hiddenAgents.length > 0
                      ? t('contacts.getAgents')
                      : undefined
                }
                onAction={
                  keyword
                    ? () => setKeyword('')
                    : hiddenAgents.length > 0
                      ? () => setGetAgentsOpen(true)
                      : undefined
                }
              />
            ) : (
              <div className="flex flex-col gap-0.5">
                {sections.map(s =>
                  s.type === 'single' ? (
                    <ContactRow
                      key={s.agent.id}
                      agent={s.agent}
                      selected={selectedAgentId === s.agent.id}
                      onViewDetail={section => onViewDetail(s.agent.id, section)}
                      onProbeOne={onProbeOne}
                      onStartChat={() => onStartChat(s.agent.id)}
                      onOpenCredential={onOpenCredential}
                      onOpenLogin={() => setLoginTerminalAgent(s.agent)}
                      {...(s.agent.custom ? customMenuOf(s.agent) : hideMenuOf(s.agent))}
                    />
                  ) : (
                    /* 同族分组：标题可折叠。标题行本身不是 Agent，不可点开资料页 ——
                       点它只做一件事：收起/展开。 */
                    <section key={s.key} className="pt-1 first:pt-0" data-family-group={s.family}>
                      <button
                        type="button"
                        onClick={() => setCollapsed(c => ({ ...c, [s.key]: !c[s.key] }))}
                        aria-expanded={!collapsed[s.key]}
                        className="flex w-full items-center gap-1 rounded-md px-2.5 py-1 text-left"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                        title={t('contacts.family', {
                          label: s.label,
                          n: s.members.length,
                          action: collapsed[s.key] ? t('contacts.expand') : t('contacts.collapse'),
                        })}
                      >
                        {collapsed[s.key] ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        <span className="truncate text-caption">{s.label}</span>
                        <span className="shrink-0 text-caption">{s.members.length}</span>
                      </button>
                      {!collapsed[s.key] &&
                        s.members.map(agent => (
                          <ContactRow
                            key={agent.id}
                            agent={agent}
                            selected={selectedAgentId === agent.id}
                            onViewDetail={section => onViewDetail(agent.id, section)}
                            onProbeOne={onProbeOne}
                            onStartChat={() => onStartChat(agent.id)}
                            onOpenCredential={onOpenCredential}
                            onOpenLogin={() => setLoginTerminalAgent(agent)}
                            {...(agent.custom ? customMenuOf(agent) : hideMenuOf(agent))}
                          />
                        ))}
                    </section>
                  )
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <GetAgentsDialog
        open={getAgentsOpen}
        agents={agents}
        hiddenAgents={hiddenAgents}
        comingSoon={comingSoon}
        onClose={() => setGetAgentsOpen(false)}
        onReprobe={onProbe}
        probing={probing}
        onAddCli={() => {
          setGetAgentsOpen(false);
          setEditingCliId(null);
          setAddCliOpen(true);
        }}
        onViewDetail={onViewDetail}
        onRestore={onShowAgent}
        onOpenAcpSearch={() => {
          setGetAgentsOpen(false);
          setAcpOpen(true);
        }}
      />

      {/* A223：手动添加 / 编辑本地 CLI Agent。保存成功后重探一次名册，
          新条目的状态（就绪/未安装）立刻可见，而不是等 TTL。 */}
      <AddCustomCliDialog
        open={addCliOpen}
        editingId={editingCliId}
        onClose={() => setAddCliOpen(false)}
        onSaved={onLoginStatusChanged ?? onProbe}
        onStartChat={onStartConnectedAgent}
      />

      <AddAcpAgentDialog
        open={acpOpen}
        onClose={() => setAcpOpen(false)}
        onSaved={onLoginStatusChanged ?? onProbe}
      />

      {/* P2：登录代管终端。退出后服务端自动 canary 复检，名册经轮询自动更新 */}
      {loginTerminalAgent && (
        <LoginTerminalDialog
          agent={loginTerminalAgent}
          onClose={() => setLoginTerminalAgent(null)}
          onStatusChanged={onLoginStatusChanged}
        />
      )}

      {/* 自建 / 手动 / ACP 条目的移除确认：按来源说明清理范围 */}
      <ConfirmDialog
        open={removeTarget !== null}
        title={t('contacts.removeCliAgent')}
        danger
        confirmText={t('contacts.removeCliAgent')}
        cancelText={t('addcli.cancel')}
        onConfirm={() => {
          if (removeTarget) void removeCustomAgent(removeTarget);
        }}
        onCancel={() => setRemoveTarget(null)}
      >
        <p>
          {removeTarget?.kind === 'acp-registry'
            ? t('contacts.removeAcpRegistryConfirm', { name: removeTarget.name })
            : removeTarget?.kind === 'http'
              ? t('contacts.removeHttpConfirm', { name: removeTarget.name })
              : t('contacts.removeCliConfirm', { name: removeTarget?.name ?? '' })}
        </p>
      </ConfirmDialog>

      {/* 内置 Agent 从列表移除：可恢复，文案必须和「删除接入声明」区分开 */}
      <ConfirmDialog
        open={hideTarget !== null}
        title={t('contacts.hideAgentConfirmTitle')}
        confirmText={t('contacts.confirmHide')}
        cancelText={t('addcli.cancel')}
        onConfirm={() => {
          if (hideTarget) hideBuiltin(hideTarget);
        }}
        onCancel={() => setHideTarget(null)}
      >
        <p>
          {t('contacts.hideAgentConfirm', { name: hideTarget?.name ?? '' })}
        </p>
      </ConfirmDialog>
    </div>
  );
}

interface ContactRowProps {
  agent: RegisteredAgent;
  selected?: boolean;
  onViewDetail: (section?: AgentSetupSection) => void;
  onProbeOne?: (id: string) => Promise<unknown>;
  onStartChat: () => void;
  onOpenCredential?: (agentId: string) => void;
  /**
   * A223：仅自定义条目（descriptor.custom）携带。缺省 = 内置条目，
   * 菜单里不出现「编辑 / 移除」—— 内置条目没有可编辑的声明。
   */
  onEdit?: () => void;
  onRemove?: () => void;
  /**
   * 内置条目的「从列表移除」：只是从 Agent 列表隐藏，可在「+ → 获取 Agent」
   * 里恢复 —— 与自定义条目的 `onRemove`（删接入声明）是两件事。
   */
  onHide?: () => void;
  /** P2：open_login 直开登录终端（仅 agent.login 存在时被调用） */
  onOpenLogin?: () => void;
}

function ContactRow({
  agent, selected = false, onViewDetail, onProbeOne, onStartChat, onOpenCredential, onEdit, onRemove, onHide, onOpenLogin,
}: ContactRowProps) {
  const { t } = useTranslation();
  const remarks = useAgentRemarks();
  const runtime = useRuntime(agent.id);
  const sdkLogin = useAgentLogin(agent.id, agent.status.authUrl,
    ok => { if (ok) void onProbeOne?.(agent.id); }, agent.id === 'workbuddy');
  const [checking, setChecking] = useState(false);
  const statusId = useId();
  const isNewChatDefault = useNewChatAgent() === agent.id;
  const remark = remarks[agent.id] ?? '';
  const displayName = remark || contactName(agent);
  const view = agentStatusViewOf(agent);
  const entry = agentEntryAction(agent, view.key);
  const canChat = entry === 'chat';
  const keyInvalid = view.key === 'credential-invalid' || view.key === 'diag-auth_expired';
  const profileLabel = t('contacts.viewProfile', { name: displayName });
  const newChatLabel = t('contacts.newChatWith', { name: displayName });
  const statusLabel = t(view.key === 'ready' ? 'contacts.runtimeReady' : contactStatusKey(agent) as MessageKey);
  const openProfile = () => onViewDetail();

  let followUp: { label: string; run: () => void } | undefined;
  switch (entry) {
    case 'install': {
      const setup = runtimeSetup(agent.status, runtime, !!agent.custom);
      const direct = setup === 'install';
      const desktop = setup === 'manual' && agent.id === 'zcode' && !agent.custom && !!agent.install?.url;
      followUp = {
        label: checking ? t('contacts.rechecking') : setup === 'busy' ? (runtime?.phase === 'detecting' ? '检测中' : '安装中')
          : direct ? (agent.login ? '安装并登录' : '安装') : desktop ? '官网下载'
          : t(setup === 'review' ? 'contacts.runtimeCheck' : 'contacts.installGuide'),
        run: () => {
          onViewDetail('install');
          if (direct) void changeRuntime(agent.id, 'install');
          else if (desktop) window.open(agent.install!.url!, '_blank', 'noopener');
          else if (setup === 'review' && onProbeOne) {
            setChecking(true);
            void onProbeOne(agent.id).catch(() => MessagePlugin.error('检测失败，请稍后重试。'))
              .finally(() => setChecking(false));
          }
        },
      };
      break;
    }
    case 'login':
      followUp = agent.id === 'workbuddy' && !agent.custom
        ? { label: sdkLogin.label || t('contacts.login'), run: sdkLogin.openLogin }
        : agent.login && onOpenLogin
        ? { label: t(agent.id === 'qoder' && agent.status.availability === 'unknown' ? 'contacts.connectQoder' : 'login.account'), run: onOpenLogin }
        : { label: t('contacts.loginGuide'), run: () => onViewDetail('login') };
      break;
    case 'key':
      if (agent.id === 'gemini' && !agent.custom && !keyInvalid) {
        followUp = { label: t('contacts.accessMethod'), run: openProfile };
        break;
      }
      followUp = {
        label: t(keyInvalid ? 'contacts.updateKey' : 'contacts.fillKey'),
        run: () => {
          if (!agent.apiKeyOnly && agent.install?.method !== 'key' && onOpenCredential) {
            onOpenCredential(agent.id);
          }
          else onViewDetail('key');
        },
      };
      break;
    case 'details': {
      const action = diagnosticActionOf(agent);
      if (view.key !== 'diag-checking') {
        followUp = { label: t((action?.labelKey ?? 'contacts.viewDetail') as MessageKey), run: openProfile };
      }
      break;
    }
  }

  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState(false);

  return (
    <>
      <div
        className={`tc-list-item flex w-full items-center gap-1 pr-2${selected ? ' is-active' : ''}`}
        onContextMenu={e => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <button
          type="button"
          onClick={openProfile}
          data-agent-row={agent.id}
          data-agent-profile={agent.id}
          aria-label={profileLabel}
          aria-current={selected ? 'true' : undefined}
          aria-describedby={statusId}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--td-brand-color)]"
        >
          <AgentHoverCard
            agent={agent}
            onViewDetail={openProfile}
            loginAction={agent.id === 'qoder' && entry === 'login' && agent.login && onOpenLogin ? followUp : undefined}
          >
            <AgentAvatar
              id={agent.id}
              name={displayName}
              icon={agent.icon}
              src={agent.logoUrl}
              color={agent.color}
              statusView={agentStatusViewOf(agent)}
              showTooltip={false}
            />
          </AgentHoverCard>
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 text-body-lg font-medium [overflow-wrap:anywhere]" title={displayName} style={{ color: 'var(--td-text-color-primary)' }}>
              {displayName}
            </span>
            <span id={statusId} className="block text-caption [overflow-wrap:anywhere]" style={{ color: view.color }} data-agent-status={view.key}>
              {statusLabel}{runtime?.update ? '（有更新）' : ''}{isNewChatDefault ? `（${t('contacts.newChatDefault')}）` : ''}
            </span>
          </span>
        </button>
        {canChat && (
          <CompactButton
            type="button"
            variant="text"
            icon={<MessageSquarePlus size={14} aria-hidden="true" />}
            onClick={onStartChat}
            data-agent-new-chat={agent.id}
            aria-label={newChatLabel}
            title={newChatLabel}
            className="shrink-0"
          >
            {t('contacts.newChat')}
          </CompactButton>
        )}
        {followUp && (
          <button
            type="button"
            onClick={followUp.run}
            disabled={checking}
            title={followUp.label === '安装' ? '检查并安装 ' + contactName(agent) + ' 的运行组件' : undefined}
            data-agent-diag-action={agent.id}
            className="tc-btn-secondary min-h-8 max-w-[46%] shrink-0 px-2 py-1 text-secondary leading-snug"
          >
            {followUp.label}
          </button>
        )}
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            {
              key: 'remark',
              label: t('contacts.editRemark'),
              icon: <PencilLine size={14} />,
              onSelect: () => setEditing(true),
            },
            {
              key: 'detail',
              label: t('contacts.viewDetail'),
              icon: <IdCard size={14} />,
              onSelect: openProfile,
            },
            ...(canChat
              ? [{
                  key: 'new-chat',
                  label: t('contacts.newChatFull'),
                  icon: <MessageSquarePlus size={14} />,
                  onSelect: onStartChat,
                }]
              : []),
            // 已设为默认的条目即使暂时不可用，也要能取消
            ...(canChat || isNewChatDefault
              ? [{
                  key: 'new-chat-default',
                  label: t(isNewChatDefault ? 'contacts.unsetNewChatDefault' : 'contacts.setNewChatDefault'),
                  icon: isNewChatDefault ? <PinOff size={14} /> : <Pin size={14} />,
                  onSelect: () => setNewChatAgent(isNewChatDefault ? null : agent.id),
                }]
              : []),
            // 自定义条目才有声明可编辑（ACP 本地/Registry 条目只提供移除）；
            // 内置条目的接入方式是核实过的，不提供编辑入口
            ...(onEdit
              ? [
                  {
                    key: 'edit-cli',
                    label: t('contacts.editCliAgent'),
                    icon: <Terminal size={14} />,
                    onSelect: onEdit,
                  },
                ]
              : []),
            ...(onRemove
              ? [
                  {
                    key: 'remove-cli',
                    label: t('contacts.removeCliAgent'),
                    icon: <Trash2 size={14} />,
                    ...(onEdit ? {} : { divider: true }),
                    onSelect: onRemove,
                  },
                ]
              : []),
            // 内置条目：只从列表隐藏（可恢复），与上面的「移除接入声明」分开
            ...(onHide
              ? [
                  {
                    key: 'hide-builtin',
                    label: t('contacts.hideAgent'),
                    icon: <EyeOff size={14} />,
                    danger: true,
                    divider: true,
                    onSelect: onHide,
                  },
                ]
              : []),
          ]}
        />
      )}

      <RemarkDialog
        open={editing}
        name={agent.name}
        value={remark}
        onCancel={() => setEditing(false)}
        onSave={next => {
          setAgentRemark(agent.id, next);
          setEditing(false);
        }}
      />
    </>
  );
}
