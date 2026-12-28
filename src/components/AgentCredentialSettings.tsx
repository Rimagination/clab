import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Tag } from 'tdesign-react';
import { Check, ChevronDown, Search } from 'lucide-react';
import { AgentCredentialEditor } from './AgentCredentialEditor';
import { agentEntryAction, agentStatusViewOf, type RegisteredAgent } from '../types';
import { AgentAvatar } from './AgentAvatar';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';

/**
 * 登录配置中的 Agent 列表。
 *
 * 单行的**编辑表单**已经抽到 `AgentCredentialEditor` 里（详情页也用同一份），
 * 这里只负责：列出行、收起/展开、把展开后的那一行交给 Editor。
 *
 * 这样「设置 → 登录配置」与「Agent 详情页 → 填写 API Key」是同一块代码、
 * 同一份数据（都打 `/api/agent-credentials`），改一个等于改两个。
 */

interface CredentialView {
  sharedProviderName?: string;
  agentId: string;
  name: string;
  keyEnvs: string[];
  configured: boolean;
  masked: string;
  fromEnv: boolean;
  activeProfile?: string;
}

interface AgentCredentialSettingsProps {
  agents: RegisteredAgent[];
  hiddenAgents: RegisteredAgent[];
  workbuddyStatus: string;
  workbuddyContent: ReactNode;
  onOpenWorkbuddy: () => void;
  onViewAgent: (agentId: string) => void;
  onSaved?: () => void;
  onStartChat?: (agent: RegisteredAgent) => void;
  children?: ReactNode;
}

export function AgentCredentialSettings({
  agents, hiddenAgents, workbuddyStatus, workbuddyContent, onOpenWorkbuddy, onViewAgent, onSaved, onStartChat, children,
}: AgentCredentialSettingsProps) {
  const { t } = useTranslation();
  const [list, setList] = useState<CredentialView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get('/api/agent-credentials');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setList(Array.isArray(data.credentials) ? data.credentials : []);
    } catch (err) {
      setError((err as Error).message || t('settings.credential.loadFailedShort'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const credentials = new Map(list.map(item => [item.agentId, item]));
  const visibleAgents = agents.filter(agent => !agent.custom && (agent.kind !== 'http' || credentials.has(agent.id))).sort((a, b) =>
    Number(agentEntryAction(b) === 'chat') - Number(agentEntryAction(a) === 'chat'));
  const roster = new Map<string, { id: string; name: string; agent?: RegisteredAgent }>(
    visibleAgents.map(agent => [agent.id, { id: agent.id, name: agent.name, agent }]),
  );
  const hidden = new Set(hiddenAgents.map(agent => agent.id));
  for (const item of list) {
    if (!roster.has(item.agentId) && !hidden.has(item.agentId)) {
      roster.set(item.agentId, { id: item.agentId, name: item.name, agent: undefined });
    }
  }
  if (!roster.has('workbuddy') && !hidden.has('workbuddy')) {
    roster.set('workbuddy', { id: 'workbuddy', name: 'WorkBuddy', agent: undefined });
  }

  const query = filter.trim().toLowerCase();
  const rows = [...roster.values()];
  const matches = ({id,name}: typeof rows[number]) => !query || (name+' '+id).toLowerCase().includes(query);
  return (
    <div className="space-y-2" data-agent-credentials>
      <div className="settings-accounts-tools pb-1" data-agent-credentials-title>
        <h3 className="tc-section-title">{t('settings.login.agentCredentials')}</h3>
        <label className="settings-find">
          <Search size={16} aria-hidden="true" />
          <input type="search" placeholder={t('settings.findAgent')} aria-label={t('settings.findAgent')}
            value={filter} onChange={event=>setFilter(event.target.value)} />
        </label>
      </div>
      {loading && <p className="text-xs text-[var(--td-text-color-placeholder)]">{t('settings.credential.loading')}</p>}
      {error && <p className="text-xs text-[var(--td-error-color)]">{t('settings.credential.loadFailed', { error })}</p>}
      {!loading && !error && !rows.some(matches) && <p className="tc-hint" role="status">{t('settings.noResults')}</p>}
      {rows.map(({ id, name, agent }) => {
        const item = credentials.get(id);
        const isEditing = editing === id;
        const workbuddy = id === 'workbuddy';
        const status = agent && agentStatusViewOf(agent);
        const statusLabel = status?.labelKey ? t(status.labelKey as MessageKey) : status?.label;
        return (
          <div
            key={id}
            hidden={!matches({id,name})}
            className="rounded-lg"
            style={{
              backgroundColor: 'var(--tc-surface-raised)',
              border: '1px solid var(--tc-edge)',
            }}
            data-credential-row={id}
            data-credential-key-configurable={item ? '' : undefined}
          >
            <button
              type="button"
              onClick={() => {
                setEditing(isEditing ? null : id);
                // 登录探测会启动 WorkBuddy CLI，查看其他服务时沿用助手列表的状态。
                if (workbuddy && !isEditing) onOpenWorkbuddy();
              }}
              aria-expanded={isEditing}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
              data-credential-toggle={id}
            >
              <AgentAvatar id={id} name={name} icon={agent?.icon} src={agent?.logoUrl} tileSize={22} />
              <span
                className="min-w-0 flex-1 truncate text-sm"
                style={{ color: 'var(--td-text-color-primary)' }}
              >
                {name}
              </span>
              {item?.sharedProviderName ? <span className="max-w-[46%] truncate text-secondary">{t('settings.credential.sharedProvider', { name: item.sharedProviderName })}</span> : workbuddy || !item ? (
                <span className="max-w-40 truncate text-caption text-[var(--td-text-color-secondary)]">
                  {workbuddy && isEditing ? workbuddyStatus : statusLabel}
                </span>
              ) : item.agentId === 'claude' && item.configured ? (!isEditing && (
                <span className="max-w-36 truncate text-caption text-[var(--td-text-color-secondary)]">
                  {item.activeProfile && item.activeProfile !== 'default' ? item.activeProfile : t('settings.credential.configured')}
                </span>
              )) : item.configured ? (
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
              <ChevronDown
                size={14}
                style={{
                  color: 'var(--td-text-color-placeholder)',
                  transform: isEditing ? 'rotate(180deg)' : 'none',
                  transition: 'transform 150ms',
                }}
              />
            </button>

            {isEditing && (
              <div className="space-y-4 px-3 pb-3">
                {workbuddy && workbuddyContent}
                {item && <AgentCredentialEditor
                  agentId={id}
                  onStartChat={onStartChat}
                  onSaved={() => {
                    onSaved?.();
                    void load();
                  }}
                />}
                {!workbuddy && !item && (
                  <button type="button" className="tc-btn-secondary" onClick={() => onViewAgent(id)}>
                    {t('agentDetail.connectionDetails')}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
      {children}
    </div>
  );
}
