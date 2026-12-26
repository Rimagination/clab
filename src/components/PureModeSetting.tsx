import { useCallback, useEffect, useState } from 'react';
import { Button, MessagePlugin, Switch } from 'tdesign-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { defaultPureModeEnabled, isPureModeAgentEnabled } from '../../shared/pure-mode';
import '../settings-select.css';

interface AgentOption {
  id: string;
  name: string;
}

export function PureModeSetting() {
  const { t } = useTranslation();
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const [prefsRes, agentsRes] = await Promise.all([
        api.get('/api/preferences'),
        api.get('/api/agents'),
      ]);
      if (!prefsRes.ok || !agentsRes.ok) throw new Error('HTTP error');
      const prefs = await prefsRes.json();
      const roster = await agentsRes.json();
      const list: AgentOption[] = [];
      const seen = new Set<string>();
      for (const item of Array.isArray(roster?.agents) ? roster.agents : []) {
        if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        list.push({ id: item.id, name: typeof item.name === 'string' && item.name ? item.name : item.id });
      }
      setAgents(list);
      const saved = prefs?.pureModeAgents;
      setOverrides(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {});
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (agentId: string, enabled: boolean) => {
    if (busyId) return;
    setBusyId(agentId);
    const nextMap = { ...overrides, [agentId]: enabled };
    try {
      const res = await api.patch('/api/preferences', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pureModeAgents: nextMap }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`);
      }
      const saved = await res.json();
      setOverrides(saved?.pureModeAgents && typeof saved.pureModeAgents === 'object' ? saved.pureModeAgents : nextMap);
    } catch (err) {
      MessagePlugin.error(
        t('settings.pureMode.saveFailed', { error: err instanceof Error ? err.message : String(err) })
      );
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="mt-10" data-pure-mode-setting>
      <h2 className="tc-section-title">{t('settings.pureMode.title')}</h2>
      <p className="mt-2 text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
        {t('settings.pureMode.desc')}
      </p>
      {loading ? (
        <p className="mt-4 text-body" role="status" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.pureMode.loading')}
        </p>
      ) : loadFailed ? (
        <div className="mt-4 flex items-center gap-3" role="alert">
          <span className="text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
            {t('settings.pureMode.loadFailed')}
          </span>
          <Button variant="outline" className="tc-btn-secondary" onClick={() => void load()}>
            {t('settings.pureMode.retry')}
          </Button>
        </div>
      ) : (
        <div className="clab-setting-surface mt-4" data-pure-mode-agents>
          {agents.map(agent => {
            const enabled = isPureModeAgentEnabled(agent.id, overrides);
            return (
              <div className="clab-setting-row" key={agent.id} data-pure-mode-agent={agent.id}>
                <div className="clab-setting-row__text">
                  <h3 className="clab-setting-row__heading">{agent.name}</h3>
                  <p className="clab-setting-row__hint">
                    {t(defaultPureModeEnabled(agent.id) ? 'settings.pureMode.defaultOn' : 'settings.pureMode.defaultOff')}
                  </p>
                </div>
                <div className="clab-setting-row__control">
                  <Switch
                    className="tc-switch-hit"
                    value={enabled}
                    disabled={busyId !== null}
                    onChange={next => void toggle(agent.id, !!next)}
                    aria-label={t('settings.pureMode.toggleLabel', { name: agent.name })}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className="mt-3 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
        {t('settings.pureMode.tradeoff')}
      </p>
    </section>
  );
}
