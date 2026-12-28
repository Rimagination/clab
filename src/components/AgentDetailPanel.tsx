import './agent-profile.css';
import { contactAgentId } from '../../shared/shared-providers';
import { subscribeCredentialChanges } from '../lib/credentialEvents';
import { AssistantHandoffButton } from './AssistantHandoff';
import { findListedModel, modelName, uniqueCatalogModels } from '../modelPresentation';
import {
  ChevronDown,
  ChevronLeft,
  EyeOff,
  History,
  LoaderCircle,
  MessageSquarePlus,
  PencilLine,
  RotateCw,
  Send,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { MessagePlugin } from 'tdesign-react';
import { AgentRuntimeSetup } from './AgentRuntimeSetup';
import { useRuntime } from '../agentRuntimes';
import { agentCatalogKey } from '../agentModels';
import { RemarkDialog } from './RemarkDialog';
import { setAgentRemark, useAgentRemarks } from '../agentRemarks';
import { AgentAvatar } from './AgentAvatar';
import { StatusDot } from './StatusDot';
import { AgentDetailSections, kindLabel } from './AgentDetailSections';
import { AvatarCropDialog } from './AvatarCropDialog';
import { LoginTerminalDialog } from './LoginTerminalDialog';
import { ModelAvatar } from './ModelAvatar';
import { ModelSelectPopup } from './ModelSelectPopup';
import { removeAgentLogo, uploadAgentLogo } from '../avatarApi';
import { useFleet } from '../fleet';
import { api } from '../api';
import { getAgentDefaultModels, setAgentDefaultModel } from '../prefs';
import {
  CAPABILITY_META,
  agentEntryAction, contactName, contactStatusKey,
  agentStatusViewOf,
  type AgentSetupSection,
  type CliConfiguredModel,
  type Model,
  type RegisteredAgent,
} from '../types';
import { useTranslation } from '../i18n';
import { MiMoDesktopSessions } from './MiMoDesktopSessions';

interface AgentDetailPanelProps {
  agent: RegisteredAgent;
  onBack: () => void;
  onStartChat: (agentId: string) => void;
  onStartConnectedAgent?: (agent: RegisteredAgent) => void;
  setupFocus?: { section: AgentSetupSection };
  /** 点「同族关系」里的名字直接切到那条资料（A68）。不传则名字不可点。 */
  onSelectAgent?: (agentId: string, section?: AgentSetupSection) => void;
  personalAccountAgent?: RegisteredAgent;
  /** 装完之后的重新探测（A71/A177）。只探测**当前这一个** Agent */
  onReprobe?: (agentId: string) => unknown | Promise<unknown>;
  /** 跳设置页对应凭据行（A71，`method:'key'` 用） */
  onOpenCredential?: (agentId: string) => void;
  /** 删除自建 Agent（A114）。只有 `agent.custom` 为真时才出现 */
  onDeleteCustom?: (agentId: string) => void;
  /** 内置 Agent「从列表移除」（可恢复）。只有非自定义条目才出现 */
  onHideBuiltin?: (agentId: string) => void;
  /** A160：Logo 变更后刷新注册表（列表 / 名片 / 头部一起变） */
  onAvatarChanged?: () => void;
  /** 登录完成后刷新名册。 */
  onRequestRefresh?: () => void;
  /** 与该 Agent 真实相关的最近未归档会话（非空才渲染「最近协作」） */
  recentSessions?: Array<{ id: string; title: string }>;
  /** 点「最近协作」条目回到对应历史会话（与主按钮「发起新对话」区分） */
  onOpenSession?: (sessionId: string) => void;
}

type FoldKey = 'conn' | 'ident' | 'cap' | 'tech';
type OpenFolds = Record<FoldKey, boolean>;

interface CardStats {
  turns: number;
  avgMs: number | null;
  sampleN: number;
  week: number;
}

interface CardModels {
  provider?: { id: string; name: string };
  models: Model[];
  configured: CliConfiguredModel[];
  defaultModel: string;
  selectable: boolean;
  manual: boolean;
  note?: string;
  source: string;
}

function defaultOpenFolds(agent: RegisteredAgent, setupFocus?: { section: AgentSetupSection }): OpenFolds {
  const meta = agentStatusViewOf(agent);
  const entry = agentEntryAction(agent, meta.key);
  const conn = entry !== 'chat' || agent.status.availability !== 'ready' || Boolean(setupFocus);
  return { conn, ident: false, cap: false, tech: false };
}

/**
 * Agent 详细资料页 —— 通讯录点开某个 Agent 后的二级页面。
 *
 * 就绪时优先展示对话操作与默认模型，未接入时将设置放在资料前。
 */
export function AgentDetailPanel({
  agent,
  onBack,
  onStartChat,
  onStartConnectedAgent,
  setupFocus,
  onSelectAgent,
  personalAccountAgent,
  onReprobe,
  onOpenCredential,
  onDeleteCustom,
  onHideBuiltin,
  onRequestRefresh,
  onAvatarChanged,
  recentSessions,
  onOpenSession,
}: AgentDetailPanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const fleet = useFleet();
  const avail = agent.status.availability;
  const meta = agentStatusViewOf(agent);
  const entry = agentEntryAction(agent, meta.key);
  const qoderLoginLabel = avail === 'unknown' ? 'contacts.connectQoder' : 'contacts.authorizeCli';
  const [editingName, setEditingName] = useState(false);
  const remark = useAgentRemarks()[agent.id];
  const canChat = entry === 'chat';
  const setupFirst = !canChat && entry !== 'install';
  const personalEntry = personalAccountAgent && agentEntryAction(personalAccountAgent);
  const statusLabel = t(contactStatusKey(agent) as never);

  const detailColRef = useRef<HTMLDivElement>(null);
  const [openFolds, setOpenFolds] = useState<OpenFolds>(() => defaultOpenFolds(agent, setupFocus));

  const canDelete = !!agent.custom && !!onDeleteCustom;
  const canHide = !agent.custom && !!onHideBuiltin;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmHide, setConfirmHide] = useState(false);

  const [cropFile, setCropFile] = useState<File | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);
  const [loginAgent, setLoginAgent] = useState<RegisteredAgent | null>(null);
  const runtime = useRuntime(agent.id);
  const [setupId, setSetupId] = useState<string>();

  const [stats, setStats] = useState<CardStats | null>(null);
  const [probing, setProbing] = useState(false);

  const [modelInfo, setModelInfo] = useState<CardModels | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelEpoch, setModelEpoch] = useState(0);
  const catalogKey = agentCatalogKey(agent);
  const [modelAnchor, setModelAnchor] = useState<DOMRect | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const [savedDefault, setSavedDefault] = useState<string>(() => getAgentDefaultModels()[agent.id] ?? '');

  const refreshStats = useCallback(() => {
    let cancelled = false;
    api.get(`/api/agents/${encodeURIComponent(agent.id)}/card-stats`, { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : null))
      .then((data: CardStats | null) => {
        if (!cancelled && data && typeof data.turns === 'number') setStats(data);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [agent.id]);

  useEffect(() => {
    setStats(null);
    return refreshStats();
  }, [agent.id, refreshStats]);

  useEffect(() => subscribeCredentialChanges(change => {
    if (!change.agentId || change.agentId === agent.id) setModelEpoch(epoch => epoch + 1);
  }), [agent.id]);

  useEffect(() => {
    let alive = true;
    setModelInfo(null);
    setModelsLoading(true);
    api.get(`/api/agents/${encodeURIComponent(agent.id)}/models${modelEpoch > 0 ? '?refresh=1' : ''}`)
      .then(res => (res.ok ? res.json() : null))
      .then((data: Record<string, unknown> | null) => {
        if (!alive || !data) return;
        const kind = data.source === 'agent-config' || data.source === 'manual' || data.source === 'catalog'
          ? data.source
          : 'unknown';
        const shared = data.sharedProvider as {id?: string; name?: string; automatic?: boolean} | undefined;
        setModelInfo({
          provider: shared?.id && shared.name && !shared.automatic ? {id:shared.id, name:shared.name} : undefined,
          models: Array.isArray(data.models) ? uniqueCatalogModels(data.models) : [],
          configured: Array.isArray(data.configured) ? (data.configured as CliConfiguredModel[]) : [],
          defaultModel: typeof data.defaultModel === 'string' ? data.defaultModel : '',
          selectable: data.selectable !== false,
          manual: kind === 'manual' && data.manual !== false,
          note: typeof data.note === 'string' ? data.note : undefined,
          source: kind,
        });
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setModelsLoading(false);
      });
    return () => { alive = false; };
  }, [agent.id, catalogKey, modelEpoch]);

  useEffect(() => {
    if (detailColRef.current?.parentElement && !setupFocus) detailColRef.current.parentElement.scrollTop = 0;
    setOpenFolds(defaultOpenFolds(agent, setupFocus));
    setConfirmDelete(false);
    setConfirmHide(false);
    setModelAnchor(null);
    setSavedDefault(getAgentDefaultModels()[agent.id] ?? '');
    // 只在切换名片对象时重置折叠与未保存的本地状态
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id]);

  const focusConnection = useCallback((section?: AgentSetupSection) => {
    setOpenFolds(prev => (prev.conn ? prev : { ...prev, conn: true }));
    requestAnimationFrame(() => {
      const column = detailColRef.current;
      if (!column) return;
      const foldBody = column.querySelector<HTMLElement>('[data-profile-fold="conn"]');
      const scope = foldBody ?? column;
      const selector = section === 'install'
        ? '[data-agent-install] button, [data-agent-install]'
        : section === 'key'
          ? '[data-agent-credential-inline] input:not([type="hidden"]), [data-agent-credential-inline] button, [data-agent-credential-inline]'
          : '[data-agent-login-btn], [data-agent-login-guide], [data-agent-credential-inline] input, [data-agent-credential-inline], [data-agent-install] button, [data-agent-connection]';
      const keyInput = section === 'key' ? scope.querySelector<HTMLInputElement>(
        '[data-agent-credential-inline] input[type="password"]:not(:disabled)'
      ) : null;
      const target = keyInput ?? scope.querySelector<HTMLElement>(selector) ??
        column.querySelector<HTMLElement>('[data-agent-connection]');
      const details = target?.closest('details');
      if (details && !details.open) details.open = true;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }, []);

  // Only continue an explicit install in this card. Background checks, old receipts,
  // cancelled installs and switching contacts must never open a browser.
  useLayoutEffect(() => {
    setSetupId(undefined);
    const start = (event: Event) => {
      if ((event as CustomEvent<string>).detail === agent.id) setSetupId(agent.id);
    };
    window.addEventListener('clab:agent-install-started', start);
    return () => window.removeEventListener('clab:agent-install-started', start);
  }, [agent.id]);

  useEffect(() => {
    if (setupId !== agent.id) return;
    if (!runtime || runtime.phase === 'failed' || runtime.phase === 'cancelled') {
      setSetupId(undefined);
      return;
    }
    if (runtime.phase !== 'idle') return;
    if (!agent.status.installed || entry === 'install') {
      const timeout = window.setTimeout(() => setSetupId(undefined), 10000);
      return () => window.clearTimeout(timeout);
    }
    setSetupId(undefined);
    if (entry === 'login' && agent.login) setLoginAgent(agent);
    else if (entry === 'key' || entry === 'login') focusConnection(entry);
  }, [agent, entry, focusConnection, runtime, setupId]);

  useLayoutEffect(() => {
    if (!setupFocus) return;
    setOpenFolds(prev => (prev.conn ? prev : { ...prev, conn: true }));
    const selector = {
      install: '[data-agent-install]',
      login: '[data-agent-login-btn], [data-agent-login-guide], [data-agent-open-login]',
      key: '[data-agent-credential-inline]',
    }[setupFocus.section];
    const column = detailColRef.current;
    const target = column?.querySelector<HTMLElement>(selector) ??
      column?.querySelector<HTMLElement>('[data-agent-connection]');
    const group = target?.closest('details');
    if (group && !group.open) group.open = true;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [setupFocus, openFolds.conn]);

  const handleReprobe = async () => {
    if (!onReprobe || probing) return;
    setProbing(true);
    try {
      await Promise.resolve(onReprobe(agent.id));
      refreshStats();
      setModelEpoch(v => v + 1);
    } finally {
      setProbing(false);
    }
  };

  const capabilities = agent.capabilities
    .map(key => CAPABILITY_META[key])
    .filter((m): m is NonNullable<typeof m> => !!m);

  // Switching the source must not show the previous catalog's saved model as active.
  const savedAvailable = !modelInfo || modelInfo.manual ||
    findListedModel(modelInfo.models, savedDefault) || modelInfo.configured.some(m => m.id === savedDefault);
  const effectiveModelId = (savedAvailable && savedDefault) || modelInfo?.defaultModel || '';
  const manualModel = modelInfo?.manual ?? false;
  const readonlyModel = modelInfo ? !manualModel && !(modelInfo.selectable && (modelInfo.models.length > 0 || modelInfo.configured.length > 0)) : false;
  const matchedModel = findListedModel(modelInfo?.models, effectiveModelId);
  const matchedConfigured = modelInfo?.configured.find(m => m.id === effectiveModelId);
  const modelDisplayName = effectiveModelId
    ? modelName(effectiveModelId, matchedModel?.name || matchedConfigured?.label)
    : t(modelInfo && (modelInfo.selectable || modelInfo.configured.length > 0 || manualModel) ? 'chat.input.chooseModel' : 'chat.input.configureModels');

  const formatDuration = (ms: number | null | undefined): string => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
    const sec = Math.max(1, Math.round(ms / 1000));
    if (sec < 60) return t('contacts.durationSec', { s: sec });
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return t('contacts.durationMinSec', { m, s });
  };

  const capSummary = agent.eventCapabilities?.length
    ? t('contacts.eventCapCount', { count: agent.eventCapabilities.length })
    : agent.skills?.length
      ? t('contacts.skillCount', { count: agent.skills.length })
      : '';

  const foldDefs: Array<{
    key: FoldKey;
    title: string;
    summary: ReactNode;
    sections: string[];
  }> = [
    {
      key: 'conn',
      title: t(entry === 'key' ? 'contacts.keySetup' : entry === 'login' ? 'contacts.accountSetup' : 'contacts.foldConn'),
      summary: setupFirst ? '' : (
        <span className="flex items-center gap-1.5">
          <StatusDot color={meta.dot} shape={meta.dotShape} size={6} statusLabel={statusLabel} />
          <span className="truncate">{statusLabel}</span>
        </span>
      ),
      sections: ['connection'],
    },
    {
      key: 'ident',
      title: t('contacts.foldIdent'),
      summary: agent.authScopeName || agent.familyName || '',
      sections: ['identity', 'account'],
    },
    {
      key: 'cap',
      title: t('contacts.foldCap'),
      summary: capSummary,
      sections: ['capabilities', 'event-capabilities', 'skills'],
    },
    {
      key: 'tech',
      title: t('contacts.foldTech'),
      summary: t('contacts.foldTechSummary'),
      sections: ['tech'],
    },
  ];

  const renderFoldBody = (key: FoldKey, sections: string[]) => (
    <div
      className="profile-fold-body py-3"
      style={{
        borderTop: '1px solid var(--tc-edge)',
        backgroundColor: 'var(--tc-surface-content)',
      }}
    >
      <AgentDetailSections
        flat
        hideDescription
        onlySections={sections}
        agent={agent}
        onSelectAgent={key === 'ident' ? onSelectAgent : undefined}
        onReprobe={key === 'conn' ? onReprobe : undefined}
        onOpenCredential={key === 'conn' ? onOpenCredential : undefined}
        onStartChat={key === 'conn' ? onStartConnectedAgent : undefined}
      />

      {key === 'tech' && (
        <div className="mt-3 border-t px-4 pt-3" style={{ borderColor: 'var(--tc-edge)' }} data-profile-logo-manage>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>{t('contacts.changeLogo')}</div>
              <div className="mt-0.5 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                {t('contacts.logoManageHint')}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="tc-btn-secondary"
                onClick={() => logoInputRef.current?.click()}
              >
                {t('contacts.changeLogo')}
              </button>
              {agent.logoUrl && (
                <button
                  type="button"
                  className="inline-flex h-8 items-center text-secondary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-[var(--td-brand-color)]"
                  style={{ color: 'var(--td-text-color-secondary)' }}
                  data-agent-logo-reset
                  onClick={() => {
                    void removeAgentLogo(agent.id)
                      .then(() => onAvatarChanged?.())
                      .catch(err =>
                        MessagePlugin.error(
                          `恢复默认 Logo 失败：${err instanceof Error ? err.message : String(err)}`
                        )
                      );
                  }}
                >
                  {t('contacts.resetLogo')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {key === 'tech' && (canDelete || canHide) && (
        <div className="mt-3 flex justify-center border-t px-4 pt-3" style={{ borderColor: 'var(--tc-edge)' }}>
          {canDelete && (confirmDelete ? (
            <div
              className="flex flex-wrap items-center justify-center gap-2 rounded-lg px-3 py-1.5 text-secondary"
              style={{
                color: 'var(--td-error-color)',
                backgroundColor: 'var(--td-error-color-light)',
              }}
              data-custom-delete-confirm
            >
              <span>
                {t(
                  agent.customAcp?.source === 'registry'
                    ? 'agentDetail.deleteHintAcp'
                    : 'agentDetail.deleteHint'
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  onDeleteCustom?.(agent.id);
                  setConfirmDelete(false);
                }}
                className="font-medium underline"
                data-custom-delete-ok
              >
                {t('agentDetail.deleteConfirm')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                {t('addcli.cancel')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="flex min-h-8 items-center gap-1.5 rounded-lg px-3 py-1.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{ color: 'var(--td-text-color-secondary)' }}
              data-custom-delete
            >
              <Trash2 size={14} />
              {t('agentDetail.deleteCustom')}
            </button>
          ))}
          {canHide && (confirmHide ? (
            <div
              className="flex flex-wrap items-center justify-center gap-2 rounded-lg px-3 py-1.5 text-secondary"
              style={{
                color: 'var(--td-error-color)',
                backgroundColor: 'var(--td-error-color-light)',
              }}
              data-hide-agent-confirm
            >
              <span>{t('contacts.hideAgentFromDetailConfirm')}</span>
              <button
                type="button"
                onClick={() => {
                  onHideBuiltin?.(agent.id);
                  setConfirmHide(false);
                }}
                className="font-medium underline"
                data-hide-agent-ok
              >
                {t('contacts.confirmHide')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmHide(false)}
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                {t('addcli.cancel')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmHide(true)}
              className="flex min-h-8 items-center gap-1.5 rounded-lg px-3 py-1.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{ color: 'var(--td-text-color-secondary)' }}
              data-hide-agent
            >
              <EyeOff size={14} />
              {t('contacts.hideAgentFromDetail')}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const renderFold = (f: typeof foldDefs[number]) => (
    <details
      key={f.key}
      open={openFolds[f.key]}
      onToggle={e => {
        const isOpen = e.currentTarget.open;
        setOpenFolds(prev => (prev[f.key] === isOpen ? prev : { ...prev, [f.key]: isOpen }));
      }}
      className="tc-profile-group tc-profile-inline"
      data-profile-fold={f.key}
      data-profile-group={f.key}
    >
      <summary
        className="tc-profile-summary flex min-h-11 cursor-pointer items-center justify-between gap-3 px-4 py-2.5 select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--td-brand-color)]"
      >
        <span className="shrink-0 text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>{f.title}</span>
        <span className="flex min-w-0 items-center gap-2 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
          {typeof f.summary === 'string' ? (
            f.summary ? <span className="truncate">{f.summary}</span> : null
          ) : f.summary}
          <ChevronDown size={16} className="tc-profile-chevron shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} aria-hidden="true" />
        </span>
      </summary>
      {renderFoldBody(f.key, f.sections)}
    </details>
  );

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-agent-detail-page
      style={{
        backgroundColor: 'var(--tc-surface-content)',
        borderRadius: 'var(--tc-column-radius)',
      }}
    >
      <AvatarCropDialog
        file={cropFile}
        title={`更换 ${agent.name} 的 Logo`}
        onCancel={() => setCropFile(null)}
        onConfirm={dataUrl => {
          setCropFile(null);
          setUploadingLogo(true);
          void uploadAgentLogo(agent.id, dataUrl)
            .then(() => onAvatarChanged?.())
            .catch(err => MessagePlugin.error(`Logo 上传失败：${err instanceof Error ? err.message : String(err)}`))
            .finally(() => setUploadingLogo(false));
        }}
      />
      <div
        className="flex shrink-0 items-center px-3"
        style={{
          height: 'var(--tc-header-height)',
          borderBottom: '1px solid var(--tc-divider)',
        }}
      >
        <button
          type="button"
          onClick={onBack}
          title={t('contacts.detailBack')}
          aria-label={t('contacts.detailBack')}
          data-detail-back
          className="tc-icon-btn h-8 w-8"
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          <ChevronLeft size={20} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div ref={detailColRef} className="profile-column mx-auto w-full max-w-[800px] px-4 pb-8 sm:px-6" data-agent-detail-col>
          <div data-profile-hero data-setup-first={setupFirst || undefined}>
            {/* Hero：大头像（点击换 Logo）+ 名称/厂商 + 状态行 + 简介 */}
            <div className="profile-heading">
              <div className="relative shrink-0">
                <button
                  type="button"
                  title={uploadingLogo ? '上传中…' : t('contacts.logoManageHint')}
                  aria-label={uploadingLogo ? '上传中…' : `更换 ${agent.name} 的 Logo`}
                  disabled={uploadingLogo}
                  data-agent-logo-upload
                  onClick={() => logoInputRef.current?.click()}
                  className="block cursor-pointer rounded-[var(--tc-avatar-radius)] transition-shadow hover:ring-2 hover:ring-[var(--td-brand-color)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--td-brand-color)] disabled:cursor-wait disabled:opacity-60"
                >
                  <AgentAvatar
                    id={agent.id}
                    name={agent.name}
                    icon={agent.icon}
                    src={agent.logoUrl}
                    color={agent.color}
                    availability={avail}
                    tileSize={64}
                    showStatus={false}
                    showTooltip={false}
                  />
                </button>
                <input
                  ref={logoInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  data-agent-logo-file
                  onChange={e => {
                    const f = e.target.files?.[0] ?? null;
                    e.target.value = '';
                    if (f) setCropFile(f);
                  }}
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                  <h2 className="m-0 min-w-0 text-title-lg font-semibold [overflow-wrap:anywhere]" style={{ color: 'var(--td-text-color-primary)' }}>
                    {remark || contactName(agent)}
                  </h2>
                  <button type="button" className="tc-icon-btn size-8 self-center" title="修改备注" aria-label="修改备注"
                    onClick={() => setEditingName(true)}><PencilLine size={14} /></button>
                  {remark && <span className="text-secondary">{contactName(agent)}</span>}
                  {agent.vendor && !contactName(agent).toLowerCase().includes(agent.vendor.toLowerCase()) && (
                    <span className="text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {agent.vendor}
                    </span>
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-body" style={{ color: meta.color }}>
                  <StatusDot color={meta.dot} shape={meta.dotShape} size={8} statusLabel={meta.label} />
                  {statusLabel}
                  {meta.key !== 'ready' && <AssistantHandoffButton kind="agent"
                    items={[agent.name + ' (' + agent.id + ')  ' + statusLabel + '  ' + (agent.diagnostic?.class ?? avail)]} />}
                </div>
                {agent.description && (agent.custom || !/\b(?:CLI|SDK|ACP)\b/i.test(agent.description)) && (
                  <p
                    className="mb-0 mt-2 text-body leading-relaxed break-words"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                    data-profile-description
                  >
                    {agent.id === 'mimo-desktop' ? t('mimo.description') : agent.description}
                  </p>
                )}
              </div>
            <div
              className="profile-actions"
              data-profile-actions
            >
              {canChat && (
                <button
                  type="button"
                  onClick={() => onStartChat(agent.id)}
                  className="tc-btn-brand"
                  data-start-chat
                >
                  <MessageSquarePlus size={16} />
                  {t('contacts.newChatFull')}
                </button>
              )}
              {entry !== 'install' && agent.login && (
                <button
                  type="button"
                  className={entry === 'login' ? 'tc-btn-brand' : 'tc-btn-secondary'}
                  data-agent-open-login
                  onClick={() => setLoginAgent(agent)}
                >
                  {t(agent.id === 'qoder' ? qoderLoginLabel : 'contacts.login')}
                </button>
              )}
              {agent.id !== 'mimo-desktop' && entry !== 'install' && !canChat && entry !== 'key' && !(entry === 'login' && agent.login) && (
                <button
                  type="button"
                  className="tc-btn-brand"
                  data-profile-setup-cta
                  onClick={() => focusConnection('login')}
                >
                  {t('contacts.connectSetup')}
                </button>
              )}

              <div className="contents">
                {entry !== 'install' && entry !== 'key' && <button
                  type="button"
                  className="tc-btn-secondary"
                  disabled={!canChat}
                  title={canChat ? t('contacts.dispatchTaskHint') : t('contacts.dispatchNeedSetup')}
                  data-profile-dispatch
                  onClick={() => {
                    if (canChat) fleet.showDialog({ kind: 'dispatch', agentId: agent.id });
                  }}
                >
                  <Send size={16} />
                  {t('contacts.dispatchTask')}
                </button>}
                {onReprobe && (
                  <button
                    type="button"
                    className="tc-icon-btn size-8"
                    aria-label={t(probing ? 'contacts.rechecking' : 'contacts.recheckConnection')}
                    disabled={probing}
                    title={t('contacts.recheckConnection')}
                    data-profile-reprobe
                    onClick={() => void handleReprobe()}
                  >
                    {probing ? <LoaderCircle size={16} className="motion-safe:animate-spin" /> : <RotateCw size={16} />}
                  </button>
                )}
              </div>
            </div>
            </div>

            {agent.id === 'gemini' && !agent.custom && (
              <section className="min-w-0 space-y-2 px-4 pb-4" data-gemini-access>
                <p className="text-secondary leading-5 text-[var(--td-text-color-secondary)]">
                  {t('agentDetail.geminiAccess')}
                </p>
                <div className="flex flex-wrap gap-2">
                  {personalAccountAgent && onSelectAgent && (
                    personalEntry === 'chat' && personalAccountAgent.status.availability === 'ready'
                      ? <button type="button" className="tc-btn-secondary" onClick={() => onStartChat(personalAccountAgent.id)}>
                          {t('agentDetail.antigravityChat')}
                        </button>
                      : personalEntry === 'login' && personalAccountAgent.login && personalAccountAgent.status.installed
                        ? <button type="button" className="tc-btn-secondary" onClick={() => setLoginAgent(personalAccountAgent)}>
                            {t('agentDetail.googlePersonalLogin')}
                          </button>
                        : <button type="button" className="tc-btn-secondary" onClick={() => onSelectAgent(personalAccountAgent.id)}>
                            {t('agentDetail.openAntigravity')}
                          </button>
                  )}
                  <button type="button" className="tc-btn-secondary"
                    onClick={() => window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer')}>
                    {t('agentDetail.openGeminiWeb')}
                  </button>
                  {entry === 'key' && !openFolds.conn && <button type="button" className="tc-btn-secondary" onClick={() => focusConnection('key')}>
                    {t('contacts.fillKey')}
                  </button>}
                </div>
              </section>
            )}
            <AgentRuntimeSetup agent={agent} />
            {setupFirst && <div className="tc-profile-folds profile-setup">{renderFold(foldDefs[0])}</div>}
            {entry !== 'install' && <>
            {/* 平铺信息行：左标签右值 */}
            <div className="tc-profile-flat-rows" style={{ borderTop: '1px solid var(--tc-edge)' }}>
              <div className="profile-preferences">
              {agent.id === 'mimo-desktop' ? <MiMoDesktopSessions revision={modelEpoch} /> : (
              <div
                className="profile-model"
                data-profile-default-model
              >
                <span className="shrink-0 text-body">
                  {t('contacts.defaultModel')}
                  <small className="profile-model-scope">{t('contacts.modelScope')}</small>
                </span>
                <button
                  ref={modelTriggerRef}
                  type="button"
                  className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-md px-2.5 text-body transition-colors hover:bg-[var(--tc-hover-chrome)] focus-visible:outline-2 focus-visible:outline-[var(--td-brand-color)]"
                  style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)', color: 'var(--td-text-color-primary)' }}
                  title={t('contacts.defaultModelHint')}
                  aria-expanded={!!modelAnchor}
                  data-profile-model-trigger
                  onClick={e => {
                    if (modelInfo) setModelAnchor(modelAnchor ? null : e.currentTarget.getBoundingClientRect());
                    else setModelEpoch(v => v + 1);
                  }}
                >
                  {effectiveModelId && (
                    <ModelAvatar
                      agentId={agent.id}
                      id={effectiveModelId}
                      name={modelDisplayName}
                      provider={matchedModel?.providerName}
                      size={16}
                    />
                  )}
                  <span className="truncate">{modelDisplayName}</span>
                  {modelsLoading && <LoaderCircle size={13} className="shrink-0 motion-safe:animate-spin" aria-hidden="true" />}
                  <ChevronDown size={14} className="shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} aria-hidden="true" />
                </button>
              </div>)}
              {modelInfo?.provider && (
                <div className="profile-provider" data-profile-provider>
                  <span className="text-body text-[var(--td-text-color-secondary)]">{t('service.providers')}</span>
                  <button type="button" className="tc-btn-secondary min-w-0 max-w-full"
                    title={t('settings.goProvider')}
                    onClick={() => navigate('/settings?section=providers&provider=' + encodeURIComponent(contactAgentId(modelInfo.provider!.id)))}>
                    <span className="truncate">{modelInfo.provider.name}</span>
                    <ChevronDown size={14} className="-rotate-90 shrink-0" aria-hidden="true" />
                  </button>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3" data-profile-transport>
                <span className="shrink-0 text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('contacts.accessMethod')}
                </span>
                <span className="min-w-0 break-words text-right text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                  {agent.kind === 'http' || agent.kind === 'mcp' || agent.custom ? kindLabel(agent.status.transport ?? agent.kind, t('agentDetail.apiConnection')) : t('contacts.runtimeLocal')}
                </span>
              </div>

              </div>

              {capabilities.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3" data-profile-capabilities>
                  <span className="shrink-0 text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('contacts.goodAt')}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap justify-end gap-1.5">
                    {capabilities.map(cm => (
                      <span
                        key={cm.label}
                        className="rounded-md px-2 py-1 text-secondary"
                        style={{ backgroundColor: 'var(--td-bg-color-secondarycontainer)', color: 'var(--td-text-color-secondary)' }}
                      >
                        {cm.label}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {recentSessions && recentSessions.length > 0 && onOpenSession && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3" data-profile-recent>
                  <span className="shrink-0 text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
                    {t('contacts.recentChats')}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap justify-end gap-1.5">
                    {recentSessions.map(s => (
                      <button
                        key={s.id}
                        type="button"
                        title={s.title}
                        aria-label={t('contacts.openSession', { title: s.title })}
                        onClick={() => onOpenSession(s.id)}
                        className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md px-2.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)] focus-visible:outline-2 focus-visible:outline-[var(--td-brand-color)]"
                        style={{
                          backgroundColor: 'var(--td-bg-color-secondarycontainer)',
                          color: 'var(--td-text-color-secondary)',
                        }}
                        data-profile-recent-session={s.id}
                      >
                        <History size={14} className="shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
                        <span className="truncate">{s.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {(canChat || !!stats?.turns) && (
            <div className="profile-metrics" data-profile-stats>
              <div className="profile-metric">
                <div className="text-secondary leading-snug" style={{ color: 'var(--td-text-color-secondary)' }}>{t('contacts.statTurns')}</div>
                <div className="mt-1 text-page font-semibold tabular-nums" style={{ color: 'var(--td-text-color-primary)' }} data-stat-turns>
                  {stats ? stats.turns : '—'}
                </div>
              </div>
              <div className="profile-metric">
                <div className="text-secondary leading-snug" style={{ color: 'var(--td-text-color-secondary)' }}>{t('contacts.statAvg20')}</div>
                <div className="mt-1 text-page font-semibold tabular-nums" style={{ color: 'var(--td-text-color-primary)' }} data-stat-avg>
                  {stats ? formatDuration(stats.sampleN > 0 ? stats.avgMs : null) : '—'}
                </div>
              </div>
              <div className="profile-metric">
                <div className="text-secondary leading-snug" style={{ color: 'var(--td-text-color-secondary)' }}>{t('contacts.statWeek')}</div>
                <div className="mt-1 text-page font-semibold tabular-nums" style={{ color: 'var(--td-text-color-primary)' }} data-stat-week>
                  {stats ? stats.week : '—'}
                </div>
              </div>
            </div>
            )}
            </>}

            <div className="tc-profile-folds">
              {foldDefs.filter(f => f.key !== 'conn' || canChat).map(renderFold)}
            </div>
          </div>
        </div>
      </div>

      {modelAnchor && modelInfo && (
        <ModelSelectPopup
          agentId={agent.id}
          models={modelInfo.models}
          configuredModels={modelInfo.configured}
          value={effectiveModelId}
          readonly={readonlyModel}
          manual={manualModel}
          note={modelInfo.note}
          currentId={readonlyModel ? (effectiveModelId || modelInfo.defaultModel || undefined) : undefined}
          onChange={modelId => {
            setAgentDefaultModel(agent.id, modelId);
            setSavedDefault(modelId);
            setModelAnchor(null);
            void MessagePlugin.success(t('contacts.defaultModelSaved'));
          }}
          onSelectUnverified={async modelId => {
            try {
              const res = await api.post(`/api/agents/${encodeURIComponent(agent.id)}/models/probe`, {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ models: [modelId] }),
              });
              const data = await res.json().catch(() => null);
              if (!res.ok) return { ok: false, message: data?.error || `HTTP ${res.status}` };
              const rec = data?.results?.[modelId];
              if (!rec) return { ok: false, message: '标定没有返回结果' };
              if (rec.verdict === 'ok' || rec.verdict === 'routed') {
                setModelEpoch(v => v + 1);
                return { ok: true, verdict: rec.verdict };
              }
              if (rec.verdict === 'invalid') {
                return { ok: false, verdict: 'invalid', message: `该模型在本机不可用：${rec.evidence || 'CLI 说这个名字不存在'}` };
              }
              return { ok: false, verdict: 'unknown', message: `CLI 没有给出可判读的回应：${rec.evidence || '无输出'}` };
            } catch (e) {
              return { ok: false, message: e instanceof Error ? e.message : '标定请求失败' };
            }
          }}
          onClose={() => setModelAnchor(null)}
          onAddModel={() => {
            setModelAnchor(null);
            navigate('/settings?section=providers&sources=1');
          }}
          onRefresh={() => setModelEpoch(v => v + 1)}
          refreshing={modelsLoading}
          anchor={modelAnchor}
          triggerRef={modelTriggerRef}
        />
      )}

      <RemarkDialog open={editingName} name={agent.name} value={remark || ''} onCancel={() => setEditingName(false)}
        onSave={next => { setAgentRemark(agent.id, next); setEditingName(false); }} />
      {loginAgent && (
        <LoginTerminalDialog agent={loginAgent} onClose={() => setLoginAgent(null)} onStatusChanged={onRequestRefresh} />
      )}
    </div>
  );
}
