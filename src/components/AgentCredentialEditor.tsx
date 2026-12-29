import { modelName } from '../modelPresentation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, MessagePlugin, Tag } from 'tdesign-react';
import { Check, CircleAlert, CircleCheck, Download, Eraser, LoaderCircle, Network, Pencil, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { CompactButton } from './CompactButton';
import { SettingDisclosure } from './SettingDisclosure';
import type { AgentAvailability, RegisteredAgent } from '../types';
import { useTranslation, type MessageKey } from '../i18n';
import { describeProvenance, asProvenance } from '../../shared/provenance';
import { emitCredentialsChanged, subscribeCredentialChanges } from '../lib/credentialEvents';
import { InfoHint } from './InfoHint';
import { ModelAvatar } from './ModelAvatar';
import { api } from '../api';

/**
 * 单个 Agent 的凭据编辑器（取 / 存 / 清 + 连通性 + 模型清单）。
 *
 * ## 为什么从 AgentCredentialSettings 里抽出来
 *
 * 原来只有设置页的「登录配置」能填 Key；Agent 详情页点「填写 API Key」
 * 会把人弹过去，上下文断掉。抽成独立组件后，详情页能就地展开一个一模一样
 * 的表单 —— 两处是**同一块代码、同一份数据**（都打 `/api/agent-credentials`），
 * 不存在"两边不同步"的问题：数据层本来就只有一份。
 *
 * ## 三个动作的边界
 *
 * - **保存**：写盘 + 立刻重探该 Agent（复用 `POST /api/agent-credentials` 已有的行为）。
 * - **检测连通性**：复用 `GET /api/agents/:id?probe=1`，把探测的真实状态
 *   （就绪 / 未登录 / 网络不通 …）吐出来，不写"连接成功"这种空话。
 * - **获取模型**：复用 `GET /api/agents/:id/models`，就地列清单。
 *   保存 Key 后服务端已 `invalidateCatalog()`，这里拿到的是新结果。
 *
 * 「检测连通性」与「获取模型」只在**已配置凭据**时出现 —— 没 Key 测了也
 * 只会是"未登录"，徒增一次无意义的等待。
 */

interface CredentialView {
  sharedProviderName?: string;
  sharedProviderId?: string;
  agentId: string;
  name: string;
  keyEnv: string;
  keyEnvs: string[];
  baseUrlEnv?: string;
  hint?: string;
  configured: boolean;
  masked: string;
  baseUrl: string;
  fromEnv: boolean;
  gatewayHost?: string;
  defaultModel?: string;
}

interface CcSwitchProvider {
  id: string;
  name: string;
  host: string;
  model?: string;
}

/** #15：账号列表里的每一项都只有掩码，明文 Key 从不进入前端。 */
interface ProfileItem {
  name: string;
  configured: boolean;
  masked: string;
  baseUrl?: string;
  defaultModel?: string;
}

interface ModelOption {
  modelId: string;
  name: string;
  description?: string;
  provider?: string;
  providerName?: string;
}

interface AgentCredentialEditorProps {
  agentId: string;
  quickAccess?: 'official' | 'compatible';
  /** 保存/清除成功后通知父级刷新名册等 */
  onSaved?: () => void;
  onStartChat?: (agent: RegisteredAgent) => void;
}

const AVAILABILITY_KEY: Record<AgentAvailability, MessageKey> = {
  ready: 'settings.credential.availability.ready',
  'needs-auth': 'settings.credential.availability.needsAuth',
  'needs-setup': 'settings.credential.availability.needsSetup',
  unreachable: 'settings.credential.availability.unreachable',
  'not-installed': 'settings.credential.availability.notInstalled',
  unsupported: 'settings.credential.availability.unsupported',
  unknown: 'settings.credential.availability.unknown',
};

const MODEL_ACCESS_RESULT: Record<string, string> = {
  'invalid-key': '服务商拒绝了模型清单请求',
  'no-credential': '缺少用于检查的密钥',
  'no-readonly-endpoint': '模型清单接口不可用',
  'network-error': '无法连接服务商',
  'unexpected-response': '服务商返回的模型清单无法读取',
  'rate-limited': '服务商暂时限流',
  'upstream-error': '服务商暂时无法返回模型清单',
};

export function AgentCredentialEditor({ agentId, onSaved, onStartChat, quickAccess }: AgentCredentialEditorProps) {
  const { t } = useTranslation();
  const [item, setItem] = useState<CredentialView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [draftKey, setDraftKey] = useState('');
  const [draftBaseUrl, setDraftBaseUrl] = useState('');
  const [busy, setBusy] = useState<'save' | 'clear' | null>(null);

  const [probe, setProbe] = useState<{
    loading: boolean;
    availability?: AgentAvailability;
    message?: string;
  }>({ loading: false });

  const [models, setModels] = useState<{
    loading: boolean;
    fetched: boolean;
    list: ModelOption[];
    note?: string;
  }>({ loading: false, fetched: false, list: [] });

  /** #16：真实只读鉴权校验的结论。与「检测连通性」不是一回事 —— 那条只
   *  读本地探测状态，这条是唯一可能给出 verified:true 的动作。 */
  const [verification, setVerification] = useState<{
    loading: boolean;
    result?: {
      verified: boolean;
      reason?: string;
      error?: string;
      models?: string[];
      source?: string;
      httpStatus?: number;
      provenance?: unknown;
    };
  }>({ loading: false });

  /** #15：多账号。老服务端没有 /profiles 端点时 list 为空，整块 UI 不出现。 */
  const [profiles, setProfiles] = useState<{ active: string; list: ProfileItem[] }>({
    active: 'default',
    list: [],
  });
  const [newProfileName, setNewProfileName] = useState('');
  const [profileBusy, setProfileBusy] = useState<string | null>(null);
  const [ccProviders, setCcProviders] = useState<CcSwitchProvider[] | null>(null);
  const [ccLoading, setCcLoading] = useState(false);
  const [ccImporting, setCcImporting] = useState<string | null>(null);
  const [ccError, setCcError] = useState('');
  const [claudePanel, setClaudePanel] = useState<'edit' | 'add' | 'checks' | null>(null);
  const claudeCheck = useRef<AbortController | null>(null);

  useEffect(() => () => claudeCheck.current?.abort(), []);

  const cancelClaudeCheck = () => {
    if (!claudeCheck.current) return;
    claudeCheck.current.abort();
    claudeCheck.current = null;
    setProbe({ loading: false });
    setVerification({ loading: false });
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get('/api/agent-credentials');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const list: CredentialView[] = Array.isArray(data.credentials) ? data.credentials : [];
      const found = list.find(c => c.agentId === agentId);
      setItem(found ?? null);
      if (found) {
        setDraftBaseUrl(quickAccess ? '' : found.baseUrl || '');
        setDraftKey('');
      }
    } catch (err) {
      setError((err as Error).message || t('settings.credential.loadFailedShort'));
    } finally {
      setLoading(false);
    }
  }, [agentId, t, quickAccess]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (startChat = false) => {
    if (!item) return;
    setBusy('save');
    try {
      const res = await api.post('/api/agent-credentials', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId,
          // 空串 = 不改动已保存的 Key（只改接入地址时不该把 Key 清掉）
          ...(draftKey.trim() ? { key: draftKey.trim() } : {}),
          baseUrl: draftBaseUrl.trim(),
          ...(quickAccess && (item.configured || item.baseUrl)
            ? { name: t(quickAccess === 'compatible' ? 'login.api.compatible' : 'service.apiKeyMethod') + ' ' + crypto.randomUUID().slice(0, 6) } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      MessagePlugin.success(t('settings.credential.saved', { name: item.name }));
      setClaudePanel(null);
      setDraftKey('');
      // 保存后探测结果与模型清单都可能变，清掉旧的，让用户重新点
      setProbe({ loading: false });
      setModels({ loading: false, fetched: false, list: [] });
      setVerification({ loading: false });
      // #16：服务端已清缓存，通知平台模型清单 / 账号卡 / 各 Agent 模型清单重拉
      emitCredentialsChanged(agentId);
      if (startChat && data.agent?.id === agentId && data.agent.status?.availability === 'ready') {
        onStartChat?.(data.agent);
        return;
      }
      await load();
      onSaved?.();
      if (startChat) MessagePlugin.info('配置已保存。请按 Agent 的状态提示完成接入。');
    } catch (err) {
      MessagePlugin.error((err as Error).message || t('settings.credential.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    if (!item) return;
    setBusy('clear');
    try {
      const res = await api.delete(`/api/agent-credentials/${agentId}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      MessagePlugin.success(t('settings.credential.cleared', { name: item.name }));
      setProbe({ loading: false });
      setModels({ loading: false, fetched: false, list: [] });
      setVerification({ loading: false });
      emitCredentialsChanged(agentId);
      await load();
      onSaved?.();
    } catch (err) {
      MessagePlugin.error((err as Error).message || t('settings.credential.clearFailed'));
    } finally {
      setBusy(null);
    }
  };

  const testConnectivity = async (signal?: AbortSignal) => {
    setProbe({ loading: true });
    try {
      const res = await api.get(`/api/agents/${encodeURIComponent(agentId)}?probe=1`, { signal });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const status = data?.agent?.status;
      if (signal?.aborted) return;
      setProbe({
        loading: false,
        availability: status?.availability,
        message: status?.message || status?.lastError,
      });
    } catch (err) {
      if (signal?.aborted) return;
      setProbe({ loading: false, message: (err as Error).message });
    }
  };

  const fetchModels = async () => {
    setModels(prev => ({ ...prev, loading: true }));
    try {
      const res = await api.get(`/api/agents/${encodeURIComponent(agentId)}/models`);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setModels({ loading: false, fetched: true, list: data.models ?? [], note: data.note });
    } catch (err) {
      setModels({ loading: false, fetched: true, list: [], note: (err as Error).message });
    }
  };

  /** #15：老服务端没有这个端点时静默降级 —— 整块多账号 UI 不出现，
   *  但保存 / 校验 / 清除这些既有能力一点不少。 */
  const loadProfiles = useCallback(async () => {
    try {
      const res = await api.get(
        `/api/agent-credentials/${encodeURIComponent(agentId)}/profiles`
      );
      if (!res.ok) return;
      const data = await res.json();
      setProfiles({
        active: typeof data.active === 'string' ? data.active : 'default',
        list: Array.isArray(data.profiles) ? data.profiles : [],
      });
    } catch {
      /* 拿不到就当没有多账号，不弹错误条 */
    }
  }, [agentId]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  // 详情页与设置页可能同时开着同一份编辑器；一处改了账号，另一处要跟着变
  useEffect(() => subscribeCredentialChanges(event => {
    if (event.agentId && event.agentId !== agentId) return;
    void load();
    void loadProfiles();
  }), [agentId, load, loadProfiles]);

  /** 用当前表单里的 Key 另存为一个新账号，并立刻激活它。 */
  const addAccount = async () => {
    const name = newProfileName.trim();
    if (!name) {
      MessagePlugin.warning(t('settings.credential.needAccountName'));
      return;
    }
    if (!draftKey.trim()) {
      // 新账号没有「沿用旧 Key」的语义 —— 那会造出一个看起来配好、其实是空的账号
      MessagePlugin.warning(t('settings.credential.needKeyForAccount'));
      return;
    }
    setProfileBusy('add');
    try {
      const res = await api.post('/api/agent-credentials', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId,
          name,
          key: draftKey.trim(),
          baseUrl: draftBaseUrl.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      MessagePlugin.success(t('settings.credential.saved', { name: item?.name ?? agentId }));
      setClaudePanel(null);
      setDraftKey('');
      setNewProfileName('');
      setVerification({ loading: false });
      emitCredentialsChanged(agentId);
      await Promise.all([load(), loadProfiles()]);
      onSaved?.();
    } catch (err) {
      MessagePlugin.error((err as Error).message || t('settings.credential.saveFailed'));
    } finally {
      setProfileBusy(null);
    }
  };

  const switchTo = async (name: string) => {
    if (!name || name === profiles.active || profileBusy) return;
    cancelClaudeCheck();
    setProfileBusy(name);
    try {
      const res = await api.post(
        `/api/agent-credentials/${encodeURIComponent(agentId)}/switch`,
        {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      MessagePlugin.success(t('settings.credential.switchedAccount', { name }));
      setVerification({ loading: false });
      setProbe({ loading: false });
      setModels({ loading: false, fetched: false, list: [] });
      setClaudePanel(null);
      emitCredentialsChanged(agentId);
      await Promise.all([load(), loadProfiles()]);
      onSaved?.();
    } catch (err) {
      MessagePlugin.error((err as Error).message || t('settings.credential.saveFailed'));
    } finally {
      setProfileBusy(null);
    }
  };

  const toggleCcSwitch = async () => {
    if (ccProviders !== null) {
      setCcProviders(null);
      setCcError('');
      return;
    }
    cancelClaudeCheck();
    setClaudePanel(null);
    setCcLoading(true);
    try {
      const res = await api.get('/api/agent-credentials/claude/cc-switch');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setCcProviders(data.providers);
    } catch (error) {
      MessagePlugin.error((error as Error).message || '无法读取 CC Switch 配置');
    } finally {
      setCcLoading(false);
    }
  };

  const importCcProvider = async (provider: CcSwitchProvider) => {
    setCcImporting(provider.id);
    setCcError('');
    try {
      const res = await api.post('/api/agent-credentials/claude/cc-switch', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: provider.id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setVerification({ loading: false });
      setModels({ loading: false, fetched: false, list: [] });
      setCcProviders(null);
      emitCredentialsChanged(agentId);
      await Promise.all([load(), loadProfiles()]);
      onSaved?.();
    } catch (error) {
      setCcError((error as Error).message || '导入失败');
    } finally {
      setCcImporting(null);
    }
  };

  const removeAccount = async () => {
    const name = profiles.active;
    if (!name || profileBusy) return;
    setProfileBusy('delete');
    try {
      const res = await api.delete(
        `/api/agent-credentials/${encodeURIComponent(agentId)}/profiles/${encodeURIComponent(name)}`
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      MessagePlugin.success(t('settings.credential.deletedAccount', { name }));
      setVerification({ loading: false });
      emitCredentialsChanged(agentId);
      await Promise.all([load(), loadProfiles()]);
      onSaved?.();
    } catch (err) {
      MessagePlugin.error((err as Error).message || t('settings.credential.clearFailed'));
    } finally {
      setProfileBusy(null);
    }
  };

  /**
   * #16：拿已保存的 Key 向厂商发一次只读请求。结论无论好坏都要显示 ——
   * 「这家没有只读端点，验不了」比一个永远不变灰的「未校验」有用得多。
   */
  const verifyNow = async (signal?: AbortSignal) => {
    setVerification({ loading: true });
    try {
      const res = await api.post(
        `/api/agents/${encodeURIComponent(agentId)}/credential/verify`, { signal }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data.verification) throw new Error(t('settings.credential.verifyFailed'));
      if (signal?.aborted) return;
      setVerification({ loading: false, result: data.verification });
    } catch (err) {
      if (signal?.aborted) return;
      setVerification({
        loading: false,
        result: { verified: false, error: (err as Error).message || t('settings.credential.verifyFailed') },
      });
    }
  };

  if (loading) {
    return (
      <div className="text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
        {t('settings.credential.loading')}
      </div>
    );
  }
  if (error) {
    return (
      <div className="text-xs" style={{ color: 'var(--td-error-color)' }}>
        {t('settings.credential.loadFailed', { error })}
      </div>
    );
  }
  if (!item) {
    return (
      <div className="text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
        {t('settings.credential.noInAppEntry')}
      </div>
    );
  }

  if (item.sharedProviderName) return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-2">
      <p className="tc-hint">{t('settings.credential.usingShared', {name:item.sharedProviderName})}</p>
    </div>
  );
  const configured = item.configured;
  const canProbe = configured || item.fromEnv;
  const claude = agentId === 'claude';
  const adding = claudePanel === 'add';
  const showForm = !claude || adding || claudePanel === 'edit';
  const showChecks = canProbe && !claude;
  if (quickAccess) return (
    <form className="grid gap-4 text-body" onSubmit={e => { e.preventDefault(); if (!busy && draftKey.trim()) void save(); }}>
      {item.configured && <p className="tc-hint">{t('login.api.profile')}</p>}
      {quickAccess === 'compatible' && <label className="grid gap-2">
        {t('login.api.address')}
        <input className="tc-input h-8 min-w-0 px-3" type="url" required pattern="https?://.+" autoComplete="off"
          value={draftBaseUrl} onChange={e => { setDraftBaseUrl(e.target.value); setDraftKey(''); }} />
      </label>}
      <label className="grid gap-2">{t('service.apiKeyMethod')}
        <input className="tc-input h-8 min-w-0 px-3" type="password" autoComplete="new-password"
          data-credential-key={agentId} value={draftKey} required onChange={e => setDraftKey(e.target.value)} />
      </label>
      <button type="submit" className="tc-btn-brand justify-self-end" disabled={!!busy || !draftKey.trim()}>
        {t('login.api.use')}
      </button>
    </form>
  );
  const showClaudeCheck = canProbe && claude && claudePanel === 'checks';
  const checkingClaude = probe.loading || verification.loading;
  const checkedModelAccess = verification.result;
  const checkTitle = checkingClaude ? '正在检查连接…'
    : checkedModelAccess?.verified ? '模型清单可访问' : MODEL_ACCESS_RESULT[checkedModelAccess?.reason ?? ''] || '暂时无法确认连接';
  const CheckIcon = checkingClaude ? LoaderCircle : checkedModelAccess?.verified ? CircleCheck : CircleAlert;
  const runClaudeCheck = () => {
    if (claudeCheck.current) return;
    const controller = new AbortController();
    claudeCheck.current = controller;
    void Promise.all([testConnectivity(controller.signal), verifyNow(controller.signal)]).finally(() => {
      if (claudeCheck.current === controller) claudeCheck.current = null;
    });
  };
  const providerName = configured && profiles.active !== 'default'
    ? profiles.active : item.gatewayHost || (configured ? '默认服务商' : item.fromEnv ? '本机连接' : '未配置服务商');
  const providerDetail = [item.gatewayHost !== providerName && item.gatewayHost, item.defaultModel].filter(Boolean).join('，');
  const chooseClaudePanel = (panel: typeof claudePanel) => {
    if (claudePanel === 'checks') cancelClaudeCheck();
    setCcProviders(null);
    setCcError('');
    setDraftBaseUrl(panel === 'add' ? '' : item.baseUrl);
    setDraftKey('');
    setNewProfileName('');
    setClaudePanel(claudePanel === panel ? null : panel);
  };

  return (
    <div
      data-credential-editor={agentId}
      className="space-y-2"
    >
      {/* 配置状态行：已配置则显示掩码，否则显示「未配置」 */}
      {!claude && (configured || item.fromEnv) && <div className="flex items-center gap-2">
        {configured ? (
          <Tag size="small" variant="light" theme="success" icon={<Check size={11} />}>
            {item.masked}
          </Tag>
        ) : item.fromEnv ? (
          <Tag size="small" variant="light" theme="primary">
            {t('settings.credential.fromEnv')}
          </Tag>
        ) : (
          <Tag size="small" variant="light">
            {t('settings.credential.notConfigured')}
          </Tag>
        )}
        {/* A222：原来这行下面常驻一句凭据说明。它只在第一次配置时需要，
            收进唯一的 info 图标里，标签行不再多占一行。 */}
        {item.hint && <InfoHint label={`${item.name} 凭据说明`} text={item.hint} />}
      </div>}

      {claude && <div className="space-y-2.5 border-t border-[var(--tc-edge)] pt-2.5" data-claude-service-provider>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="break-words text-body font-medium" data-credential-active-profile>{providerName}</span>
              {canProbe && <span className="inline-flex items-center gap-1 text-caption text-[var(--td-text-color-secondary)]">
                <Check size={14} aria-hidden="true" /> 当前使用
              </span>}
            </div>
            {providerDetail && <div className="truncate text-caption text-[var(--td-text-color-secondary)]" title={providerDetail}>{providerDetail}</div>}
          </div>
          {configured && <CompactButton variant="text" aria-expanded={claudePanel === 'edit'}
            icon={<Pencil size={14} aria-hidden="true" />} onClick={() => chooseClaudePanel('edit')}>编辑凭据</CompactButton>}
        </div>
        {profiles.list.some(profile => profile.configured && profile.name !== profiles.active) &&
          <div className="divide-y divide-[var(--tc-edge)] border-t border-[var(--tc-edge)]" data-credential-profiles={agentId}>
            {profiles.list.filter(profile => profile.configured && profile.name !== profiles.active).map(profile => {
              const detail = [profile.baseUrl?.replace(/^https?:\/\//, ''), profile.defaultModel].filter(Boolean).join('，');
              return <div className="flex items-center justify-between gap-3 py-2" key={profile.name}>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-body">{profile.name}</div>
                  {detail && <div className="truncate text-caption text-[var(--td-text-color-secondary)]" title={detail}>{detail}</div>}
                </div>
                <CompactButton variant="outline" loading={profileBusy === profile.name} disabled={profileBusy !== null}
                  data-credential-profile={profile.name} aria-label={`切换到 ${profile.name}`}
                  onClick={() => void switchTo(profile.name)}>切换</CompactButton>
              </div>;
            })}
          </div>}
        <div className="flex flex-wrap items-center gap-1.5">
          <CompactButton variant="outline" loading={ccLoading} disabled={ccImporting !== null}
            icon={<Download size={14} aria-hidden="true" />} aria-expanded={ccProviders !== null}
            onClick={() => void toggleCcSwitch()}>
            从 CC Switch 导入
          </CompactButton>
          <CompactButton variant="text" aria-expanded={adding} icon={<Plus size={14} aria-hidden="true" />}
            onClick={() => chooseClaudePanel('add')}>
            添加服务商
          </CompactButton>
          {canProbe && <CompactButton variant="text" aria-expanded={claudePanel === 'checks'}
            onClick={() => {
              chooseClaudePanel('checks');
              if (!showClaudeCheck) runClaudeCheck();
            }}>{showClaudeCheck ? '收起检查' : '检查连接'}</CompactButton>}
        </div>
        {ccProviders !== null && <div className="divide-y divide-[var(--tc-edge)]">
          {ccProviders.length === 0 && <p className="text-caption text-[var(--td-text-color-secondary)]">未找到可导入的 Claude Code 网关。</p>}
          {ccProviders.map(provider => {
            const saved = profiles.list.some(profile => profile.configured && profile.name === provider.name &&
              profile.defaultModel === provider.model && profile.baseUrl?.replace(/^https?:\/\//, '').split('/')[0] === provider.host);
            return <div key={provider.id} className="flex items-center gap-3 py-1.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-body">{provider.name}</div>
                <div className="truncate text-caption text-[var(--td-text-color-secondary)]">
                  {[provider.host, provider.model].filter(Boolean).join('，')}
                </div>
              </div>
              {saved ? <span className="px-2 text-caption text-[var(--td-text-color-secondary)]">已添加</span> :
                <CompactButton variant="outline" loading={ccImporting === provider.id} disabled={ccImporting !== null}
                  aria-label={`导入并使用 ${provider.name}`} onClick={() => void importCcProvider(provider)}>
                  导入并使用
                </CompactButton>}
            </div>;
          })}
          {ccError && <p role="alert" className="text-caption text-[var(--td-error-color)]">{ccError}</p>}
        </div>}
      </div>}

      {showClaudeCheck && <div className="border-t border-[var(--tc-edge)] pt-2.5" data-claude-connection-check aria-busy={checkingClaude}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-start gap-2 text-body font-medium" role="status">
            <CheckIcon size={16} aria-hidden="true" className={`mt-0.5 shrink-0 text-[var(--td-text-color-secondary)]${checkingClaude ? ' motion-safe:animate-spin' : ''}`} />
            <span>{checkTitle}</span>
          </div>
          {!checkingClaude && <CompactButton variant="text" icon={<RefreshCw size={14} aria-hidden="true" />}
            onClick={runClaudeCheck}>重新检查</CompactButton>}
        </div>
        {!checkingClaude && <SettingDisclosure key={checkedModelAccess?.source} label="检查详情"
          className="mt-1 ml-6 text-caption text-[var(--td-text-color-secondary)]">
          <dl className="space-y-1.5 pb-1 pl-5 pt-1">
            <div className="flex items-baseline gap-2">
              <dt className="shrink-0">本机 CLI</dt>
              <dd>{probe.availability === 'ready' ? '已就绪' : probe.availability ? t(AVAILABILITY_KEY[probe.availability]) : '状态未知'}</dd>
            </div>
            {checkedModelAccess?.source && <div className="flex items-baseline gap-2">
              <dt className="shrink-0">模型清单</dt>
              <dd className="min-w-0 break-all">GET {checkedModelAccess.source}{checkedModelAccess.httpStatus !== undefined && ` HTTP ${checkedModelAccess.httpStatus}`}</dd>
            </div>}
            {!!checkedModelAccess?.models?.length && <div className="flex items-baseline gap-2">
              <dt className="shrink-0">返回模型</dt>
              <dd className="min-w-0 break-all">{checkedModelAccess.models.join('、')}</dd>
            </div>}
          </dl>
        </SettingDisclosure>}
      </div>}

      {showForm && <>
      {adding && <label className="block text-caption text-[var(--td-text-color-secondary)]">
        服务商名称
        <Input value={newProfileName} onChange={value => setNewProfileName(value as string)}
          data-credential-profile-name={agentId} />
      </label>}
      {/* API Key */}
      <div>
        <label
          className="mb-1 block text-xs"
          style={{ color: 'var(--td-text-color-placeholder)' }}
        >
          <span className="text-body text-[var(--td-text-color-primary)]">{agentId === 'gemini' ? 'Google AI Studio ' : ''}{t('service.apiKeyMethod')}</span>
          {!claude && !configured && !item.fromEnv && item.hint && <InfoHint label={item.name + ' ' + t('service.apiKeyMethod')} text={item.hint} />}
          <span className="ml-2 break-all">{item.keyEnvs.join(' / ')}</span>
        </label>
        <Input
          type="password"
          value={draftKey}
          onChange={v => setDraftKey(v as string)}
          placeholder={
            configured && !adding ? t('settings.credential.keyKeepPlaceholder') : t('settings.credential.keyPlaceholder')
          }
          data-credential-key={agentId}
        />
      </div>

      {/* Base URL（仅支持自定义网关的 Agent） */}
      {item.baseUrlEnv && (
        <div>
          <label
            className="mb-1 block text-xs"
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            <span className="text-body text-[var(--td-text-color-primary)]">{t('settings.credential.endpoint')}</span>
            <span className="ml-2 break-all">{item.baseUrlEnv}</span>
          </label>
          <Input
            value={draftBaseUrl}
            onChange={v => setDraftBaseUrl(v as string)}
            placeholder={t('settings.credential.baseUrlPlaceholder')}
            data-credential-baseurl={agentId}
          />
        </div>
      )}

      {/* 保存 / 清除 */}
      <div className="flex flex-wrap items-center gap-2">
        <Button theme="primary" size={claude ? 'small' : undefined} loading={busy === 'save' || profileBusy === 'add'}
          onClick={() => void (adding ? addAccount() : save())}>
          {adding ? '添加并使用' : t('settings.credential.save')}
        </Button>
        {!adding && onStartChat && <CompactButton variant="outline"
          disabled={busy !== null || profileBusy !== null} onClick={() => void save(true)} data-credential-save-and-chat>{t('settings.credential.openChat')}</CompactButton>}
        {claude && <CompactButton variant="text" onClick={() => chooseClaudePanel(null)}>{t('settings.common.cancel')}</CompactButton>}
        {configured && !adding && (
          <Button
            variant="text"
            theme="danger"
            size={claude ? 'small' : undefined}
            disabled={busy !== null || profileBusy !== null}
            onClick={() => void (claude && profiles.list.length > 1 ? removeAccount() : clear())}
          >
            <Eraser size={14} />
            {claude ? '移除此服务商' : t('settings.credential.clear')}
          </Button>
        )}
      </div>
      </>}

      {/* #15 多账号：点账号名即切换，不用先开一个下拉再点确认。
          明文 Key 从不进前端，按钮上只显示掩码。 */}
      {!claude && profiles.list.length > 0 && profiles.list.some(p => p.configured) && (
        <div
          className="space-y-2 border-t pt-2"
          style={{ borderColor: 'var(--tc-edge)' }}
          data-credential-profiles={agentId}
          data-profile-count={profiles.list.length}
        >
          <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
            <span>
              {t('settings.credential.currentAccount')}:{' '}
              <strong data-credential-active-profile>{profiles.active}</strong>
              {'，'}{t('settings.credential.profileCount', { n: profiles.list.length })}
            </span>
            <InfoHint label="账号切换说明" text={t('settings.credential.accountHint')} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {profiles.list.map(p => (
              <Button
                key={p.name}
                variant={p.name === profiles.active ? 'base' : 'outline'}
                theme={p.name === profiles.active ? 'primary' : 'default'}
                disabled={profileBusy !== null || p.name === profiles.active}
                data-credential-profile={p.name}
                data-active={p.name === profiles.active ? 'true' : 'false'}
                onClick={() => void switchTo(p.name)}
              >
                {p.name}{p.masked ? `（${p.masked}）` : ''}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div style={{ flex: '1 1 160px', minWidth: 140, maxWidth: 240 }}>
              <Input
                value={newProfileName}
                onChange={v => setNewProfileName(v as string)}
                placeholder={t('settings.credential.accountNamePlaceholder')}
                data-credential-profile-name={agentId}
              />
            </div>
            <Button
              variant="outline"
              loading={profileBusy === 'add'}
              disabled={profileBusy !== null && profileBusy !== 'add'}
              onClick={() => void addAccount()}
            >
              <Plus size={14} />
              {t('settings.credential.addAccount')}
            </Button>
            {profiles.list.length > 1 && (
              <Button
                variant="text"
                theme="danger"
                loading={profileBusy === 'delete'}
                disabled={profileBusy !== null && profileBusy !== 'delete'}
                onClick={() => void removeAccount()}
              >
                <Trash2 size={14} />
                {t('settings.credential.deleteAccount')}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* 已配置后才出现：检测连通性 / 获取模型 */}
      {showChecks && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2" style={{ borderColor: 'var(--tc-edge)' }}>
          <Button variant="outline" loading={probe.loading} onClick={() => void testConnectivity()}>
            <Network size={14} />
            {t('settings.credential.testConnectivity')}
          </Button>
          <Button variant="outline" loading={models.loading} onClick={() => void fetchModels()}>
            <RefreshCw size={14} />
            {t('settings.credential.fetchModels')}
          </Button>
          <Button variant="outline" loading={verification.loading} onClick={() => void verifyNow()}>
            <ShieldCheck size={14} />
            {t('settings.credential.verify')}
          </Button>
        </div>
      )}

      {/* 连通性结果：只显示真实状态，不写「成功」」 */}
      {showChecks && (probe.availability || probe.message) && !probe.loading && (
        <div
          className="rounded-md px-2.5 py-2 text-xs leading-relaxed"
          style={{
            backgroundColor: 'var(--td-bg-color-component)',
            color:
              probe.availability === 'ready'
                ? 'var(--td-success-color, #2BA471)'
                : 'var(--td-text-color-secondary)',
          }}
          data-connectivity-result
        >
          {probe.availability && (
            <span style={{ fontWeight: 600 }}>
              {AVAILABILITY_KEY[probe.availability]
                ? t(AVAILABILITY_KEY[probe.availability])
                : probe.availability}
            </span>
          )}
          {probe.message && (
            <span className="ml-2" style={{ color: 'var(--td-text-color-placeholder)' }}>
              {probe.message}
            </span>
          )}
        </div>
      )}

      {/* #16 真实鉴权校验结论：verified 只可能来自一次真实只读请求；
          验不了也要把「为什么验不了」说清楚，绝不静默显示「未校验」。 */}
      {showChecks && verification.result && !verification.loading && (
        <div
          className="rounded-md px-2.5 py-2 text-xs leading-relaxed"
          style={{ backgroundColor: 'var(--td-bg-color-component)' }}
          data-credential-verify-result
          data-verified={verification.result.verified ? 'true' : 'false'}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Tag
              size="small"
              variant="light"
              theme={verification.result.verified ? 'success' : 'warning'}
              icon={verification.result.verified ? <Check size={11} /> : undefined}
            >
              {verification.result.verified
                ? t('settings.credential.verified')
                : t('settings.credential.notVerified')}
            </Tag>
            {verification.result.verified ? (
              <span style={{ color: 'var(--td-text-color-secondary)' }}>
                {t('settings.credential.verifiedModels', {
                  n: verification.result.models?.length ?? 0,
                })}
              </span>
            ) : (
              <span style={{ color: 'var(--td-text-color-secondary)' }}>
                {verification.result.error || t('settings.credential.verifyFailed')}
              </span>
            )}
          </div>
          <div
            className="mt-1"
            style={{ color: 'var(--td-text-color-placeholder)' }}
            data-credential-verify-provenance
          >
            {describeProvenance(asProvenance(verification.result.provenance))}
          </div>
        </div>
      )}

      {/* 模型清单：点过「获取模型」后一定给反馈 —— 有清单列清单，
          没有就给一句实话（HTTP 类通常没有预设模型，要手动填接入点）。 */}
      {showChecks && models.fetched && (
        <div
          className="rounded-md px-2.5 py-2"
          style={{ backgroundColor: 'var(--td-bg-color-component)' }}
          data-models-result
        >
          <div
            className="mb-1 text-xs"
            style={{ color: 'var(--td-text-color-placeholder)' }}
          >
            {t('settings.credential.modelCount', { n: models.list.length })}
          </div>
          {models.list.length > 0 ? (
            <>
              <div className="flex flex-wrap gap-1.5">
                {models.list.slice(0, 30).map(m => (
                  <Tag key={m.modelId} size="small" variant="light">
                    <span className="inline-flex items-center gap-1">
                      <ModelAvatar agentId={agentId} id={m.modelId} name={m.name || m.modelId} provider={m.providerName} size={14} />
                      {modelName(m.modelId, m.name)}
                    </span>
                  </Tag>
                ))}
              </div>
              {models.list.length > 30 && (
                <div
                  className="mt-1 text-xs"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                >
                  {t('settings.credential.modelsHidden', { n: models.list.length - 30 })}
                </div>
              )}
            </>
          ) : (
            <div
              className="text-xs leading-relaxed"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {models.note || t('settings.credential.noPresetModels')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
