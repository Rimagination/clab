import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Database, RefreshCw } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { KbSourceManager } from './KbSourceManager';
import { AgentAvatar } from '../AgentAvatar';
import {
  KbApiError,
  backfillKb,
  fetchKbStatus,
  fetchKbToolPolicy,
  fetchKnowledgeSources,
  fetchSessionSummaries,
  patchKbPolicy,
  patchKbSession,
  patchKbToolEnabled,
  rebuildKb,
} from './kbApi';
import type {
  KbBackfillResult,
  KbDisabledSession,
  KbSessionSummary,
  KbStatus,
  KbToolPolicy,
  KnowledgeBinding,
} from './types';
import { formatBytes, formatTime } from './format';
import './kb-settings.css';

type Feedback = { kind: 'ok' | 'err'; text: string };
type BusyKind = '' | 'recent' | 'full' | 'rebuild';

const POLICY_SCOPES = [
  {
    key: 'project',
    allowedKey: 'allowProject',
    labelKey: 'settings.kb.scopeProject',
    hintKey: 'settings.kb.scopeProjectHint',
  },
  {
    key: 'all',
    allowedKey: 'allowAll',
    labelKey: 'settings.kb.scopeAll',
    hintKey: 'settings.kb.scopeAllHint',
  },
] as const;

function FeedbackLine({ feedback, ...attrs }: { feedback: Feedback } & Record<`data-${string}`, string | undefined>) {
  return (
    <p
      className={`kb-feedback${feedback.kind === 'err' ? ' is-error' : ''}`}
      role={feedback.kind === 'err' ? 'alert' : 'status'}
      {...attrs}
    >
      {feedback.kind === 'ok'
        ? <Check size={13} strokeWidth={1.5} aria-hidden="true" />
        : <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />}
      {feedback.text}
    </p>
  );
}

export function KbSettingsPanel() {
  const { t, locale } = useTranslation();
  const [section, setSection] = useState<'sources' | 'history' | 'access'>('sources');
  const nLocale = locale === 'en' ? 'en-US' : 'zh-CN';
  const [status, setStatus] = useState<KbStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [statusRevision, setStatusRevision] = useState(0);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState<BusyKind>('');
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [pendingScope, setPendingScope] = useState<'project' | 'all' | null>(null);
  const [policyBusy, setPolicyBusy] = useState<'project' | 'all' | ''>('');
  const [scopeFeedback, setScopeFeedback] = useState<Feedback | null>(null);
  const [toolPolicy, setToolPolicy] = useState<KbToolPolicy | null>(null);
  const [toolLoading, setToolLoading] = useState(true);
  const [toolError, setToolError] = useState('');
  const [toolRevision, setToolRevision] = useState(0);
  const [toolBusy, setToolBusy] = useState('');
  const [toolFeedback, setToolFeedback] = useState<Feedback | null>(null);
  const [bindings, setBindings] = useState<KnowledgeBinding[] | null>(null);
  const [sourceLoading, setSourceLoading] = useState(true);
  const [sourceError, setSourceError] = useState('');
  const [sourceRevision, setSourceRevision] = useState(0);
  const [summaries, setSummaries] = useState<KbSessionSummary[]>([]);
  const [sessionBusy, setSessionBusy] = useState('');
  const [sessionFeedback, setSessionFeedback] = useState<Feedback | null>(null);
  const statusSeq = useRef(0);

  const messageOf = (fallback: string) => (cause: unknown) =>
    cause instanceof Error && cause.message ? cause.message : fallback;

  const refreshStatus = useCallback(async (signal?: AbortSignal) => {
    const seq = ++statusSeq.current;
    const next = await fetchKbStatus(signal);
    if (!next || typeof next.chunkCount !== 'number' || !next.policy) {
      throw new KbApiError(t('settings.kb.statusUnavailable'), 503);
    }
    if (signal?.aborted || seq !== statusSeq.current) return;
    setStatus(next);
  }, [t]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError('');
    void refreshStatus(signal).catch(cause => {
      if (!signal.aborted) setError(messageOf(t('settings.kb.loadFailed'))(cause));
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [refreshStatus, statusRevision, t]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setToolLoading(true);
    setToolError('');
    void fetchKbToolPolicy(signal).then(next => {
      if (!signal.aborted) setToolPolicy(next);
    }).catch(cause => {
      if (!signal.aborted) setToolError(messageOf(t('settings.kb.toolLoadFailed'))(cause));
    }).finally(() => {
      if (!signal.aborted) setToolLoading(false);
    });
    return () => controller.abort();
  }, [toolRevision, t]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchKnowledgeSources(controller.signal).then(({ sources }) => {
      if (controller.signal.aborted) return;
      setBindings(sources);
      setSourceError('');
    }).catch(cause => {
      if (!controller.signal.aborted) setSourceError(messageOf(t('settings.kb.sourcesLoadFailed'))(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setSourceLoading(false);
    });
    return () => controller.abort();
  }, [sourceRevision, t]);

  useEffect(() => {
    const onSourcesChanged = () => setSourceRevision(value => value + 1);
    window.addEventListener('clab-knowledge-sources-changed', onSourcesChanged);
    return () => window.removeEventListener('clab-knowledge-sources-changed', onSourcesChanged);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchSessionSummaries(controller.signal).then(next => {
      if (!controller.signal.aborted) setSummaries(next);
    });
    return () => controller.abort();
  }, []);

  const summaryById = useMemo(() => new Map(summaries.map(item => [item.id, item])), [summaries]);
  const sessionTitle = (sessionId: string) => {
    const title = summaryById.get(sessionId)?.title?.trim();
    return title || t('settings.kb.excludedUntitled', { id: sessionId.slice(0, 8) });
  };

  function reloadStatus() {
    if (loading || busy) return;
    setStatusRevision(value => value + 1);
  }

  function describeBackfill(result: KbBackfillResult, mode: 'recent' | 'full', rebuilt = false) {
    const base = t(
      rebuilt ? 'settings.kb.rebuildDone' : mode === 'recent' ? 'settings.kb.backfillDoneRecent' : 'settings.kb.backfillDoneFull',
      { sessions: result.indexedSessions, chunks: result.chunks }
    );
    return result.skippedSessions > 0
      ? `${base}${t('settings.kb.skipped', { count: result.skippedSessions })}`
      : base;
  }

  async function runBackfill(mode: 'recent' | 'full') {
    if (busy) return;
    setBusy(mode);
    setFeedback(null);
    setError('');
    try {
      const result = await backfillKb(mode);
      await refreshStatus();
      setFeedback({ kind: 'ok', text: describeBackfill(result, mode) });
    } catch (cause) {
      setFeedback({ kind: 'err', text: messageOf(t('settings.kb.backfillFailed'))(cause) });
    } finally {
      setBusy('');
    }
  }

  async function runRebuild() {
    if (busy) return;
    setConfirmRebuild(false);
    setBusy('rebuild');
    setFeedback(null);
    try {
      const result = await rebuildKb();
      await refreshStatus();
      setFeedback({ kind: 'ok', text: describeBackfill(result, 'full', true) });
    } catch (cause) {
      setFeedback({ kind: 'err', text: messageOf(t('settings.kb.rebuildFailed'))(cause) });
    } finally {
      setBusy('');
    }
  }

  async function setPolicy(scope: 'project' | 'all', enabled: boolean) {
    if (policyBusy) return;
    setPolicyBusy(scope);
    setScopeFeedback(null);
    try {
      const patch = scope === 'project' ? { allowProject: enabled } : { allowAll: enabled };
      const next = await patchKbPolicy(patch);
      setStatus(current => current ? { ...current, policy: next, scopePolicy: next } : current);
      setPendingScope(null);
      setScopeFeedback({
        kind: 'ok',
        text: t(enabled ? 'settings.kb.scopeSavedOn' : 'settings.kb.scopeSavedOff', {
          scope: t(scope === 'project' ? 'settings.kb.scopeProject' : 'settings.kb.scopeAll'),
        }),
      });
    } catch (cause) {
      setScopeFeedback({ kind: 'err', text: messageOf(t('settings.kb.scopeSaveFailed'))(cause) });
    } finally {
      setPolicyBusy('');
    }
  }

  async function restoreSession(item: KbDisabledSession) {
    if (sessionBusy) return;
    setSessionBusy(item.sessionId);
    setSessionFeedback(null);
    try {
      await patchKbSession(item.sessionId, true);
      await refreshStatus();
      setSessionFeedback({ kind: 'ok', text: t('settings.kb.restoreDone', { title: sessionTitle(item.sessionId) }) });
    } catch (cause) {
      setSessionFeedback({ kind: 'err', text: messageOf(t('settings.kb.restoreFailed'))(cause) });
    } finally {
      setSessionBusy('');
    }
  }

  async function toggleAgentTool(agentId: string, enabled: boolean) {
    if (toolBusy) return;
    setToolBusy(agentId);
    setToolFeedback(null);
    try {
      const next = await patchKbToolEnabled(agentId, enabled);
      setToolPolicy(next);
      setToolFeedback({ kind: 'ok', text: t(enabled ? 'settings.kb.toolEnabledMsg' : 'settings.kb.toolDisabledMsg') });
    } catch (cause) {
      setToolFeedback({ kind: 'err', text: messageOf(t('settings.kb.toolSaveFailed'))(cause) });
    } finally {
      setToolBusy('');
    }
  }

  const notIndexed = !!status && status.chunkCount === 0;
  const disabledSessions = status?.disabledSessions ?? [];

  return (
    <div className="kb-settings-panel">
      <div className="kb-settings-nav" role="group" aria-label={t('settings.section.knowledge')}>
        {(['sources', 'history', 'access'] as const).map(id => (
          <button key={id} type="button" data-kb-page={id} aria-pressed={section === id}
            onClick={() => setSection(id)}>{t(`settings.kb.page.${id}`)}</button>
        ))}
      </div>

      <div className="kb-settings-page" data-kb-view="sources" hidden={section !== 'sources'}>
        <section className="kb-settings-section" data-kb-sources-section>
          {sourceLoading && bindings === null ? (
            <p className="kb-settings-loading" role="status">{t('settings.kb.sourcesLoading')}</p>
          ) : null}
          {sourceError ? (
            <p className="kb-inline-error" role="alert" data-kb-sources-error>
              <span>{sourceError}</span>
              <button
                type="button"
                className="kb-link"
                data-kb-sources-retry
                disabled={sourceLoading}
                onClick={() => setSourceRevision(value => value + 1)}
              >
                {t('settings.kb.retry')}
              </button>
            </p>
          ) : null}
          {bindings !== null ? (
            <KbSourceManager
              sources={bindings}
              onRefresh={() => setSourceRevision(value => value + 1)}
              onRemove={id => setBindings(items => items ? items.filter(item => item.id !== id) : items)}
            />
          ) : null}
        </section>
      </div>
      <div className="kb-settings-page" data-kb-view="history" hidden={section !== 'history'}>
        <section className="kb-settings-section" data-kb-index-section>
          <div className="kb-settings-section-head">
            <div>
              <h2 className="tc-section-title">{t('settings.kb.indexTitle')}</h2>
              <p className="kb-section-desc">{t('settings.kb.indexDesc')}</p>
            </div>
            <button
              type="button"
              className="tc-icon-btn size-8 shrink-0"
              data-kb-refresh-status
              aria-label={t('settings.kb.refresh')}
              title={t('settings.kb.refresh')}
              aria-busy={loading}
              disabled={loading || !!busy}
              onClick={reloadStatus}
            >
              <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" className={loading ? 'motion-safe:animate-spin' : undefined} />
            </button>
          </div>
          {loading && !status ? (
            <div className="kb-skeleton" role="status" aria-label={t('settings.kb.loadingStatus')} data-kb-skeleton>
              <div className="kb-stats" aria-hidden="true">
                {[0, 1, 2, 3].map(index => (
                  <div className="kb-stat kb-skel-stat" data-kb-skel-stat key={index}>
                    <span className="kb-skel-fill kb-skel-line is-label" />
                    <span className="kb-skel-fill kb-skel-line is-value" />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {error ? (
            <div className="kb-error" role="alert" data-kb-error>
              <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>{error}</span>
              <button type="button" className="kb-link" disabled={loading} onClick={reloadStatus}>{t('settings.kb.retry')}</button>
            </div>
          ) : null}
          {status && !notIndexed ? (
            <div className="kb-stats" data-kb-stats>
              <div className="kb-stat" data-kb-stat="chunks">
                <span className="kb-stat-label">{t('settings.kb.statChunks')}</span>
                <span className="kb-stat-value">{status.chunkCount.toLocaleString(nLocale)}</span>
              </div>
              <div className="kb-stat" data-kb-stat="size">
                <span className="kb-stat-label">{t('settings.kb.statSize')}</span>
                <span className="kb-stat-value">{formatBytes(status.sizeBytes)}</span>
              </div>
              <div className="kb-stat" data-kb-stat="last">
                <span className="kb-stat-label">{t('settings.kb.statLast')}</span>
                <span className="kb-stat-value" title={formatTime(status.lastBackfillAt)}>{formatTime(status.lastBackfillAt)}</span>
              </div>
              <div className="kb-stat" data-kb-stat="sessions">
                <span className="kb-stat-label">{t('settings.kb.statSessions')}</span>
                <span className="kb-stat-value">{status.sessionCount.toLocaleString(nLocale)}</span>
              </div>
            </div>
          ) : null}
          {notIndexed ? (
            <div className="kb-empty" data-kb-empty>
              <Database size={20} strokeWidth={1.5} aria-hidden="true" />
              <div>
                <h3 className="kb-empty-title">{t('settings.kb.emptyTitle')}</h3>
                <p className="kb-empty-text">{t('settings.kb.emptyText')}</p>
                <button
                  type="button"
                  className="tc-btn-brand"
                  data-kb-empty-action
                  disabled={!!busy}
                  onClick={() => void runBackfill('recent')}
                >
                  {busy === 'recent' ? t('settings.kb.building') : t('settings.kb.emptyAction')}
                </button>
              </div>
            </div>
          ) : null}
        </section>

        {status ? (
          <section className="kb-settings-section" data-kb-maintenance>
            <div className="kb-settings-section-head">
              <div>
                <h2 className="tc-section-title">{t('settings.kb.maintenanceTitle')}</h2>
                <p className="kb-section-desc">{t('settings.kb.maintenanceDesc')}</p>
              </div>
            </div>
            <div className="kb-row-actions">
              <button
                type="button"
                className="tc-btn-secondary"
                data-kb-backfill="recent"
                disabled={!!busy}
                onClick={() => void runBackfill('recent')}
              >
                {busy === 'recent' ? t('settings.kb.backfillingRecent') : t('settings.kb.backfillRecent')}
              </button>
              <button
                type="button"
                className="tc-btn-secondary"
                data-kb-backfill="full"
                disabled={!!busy}
                onClick={() => void runBackfill('full')}
              >
                {busy === 'full' ? t('settings.kb.backfillingFull') : t('settings.kb.backfillFull')}
              </button>
              <button
                type="button"
                className="tc-btn-secondary kb-danger-action"
                data-kb-rebuild
                disabled={!!busy}
                onClick={() => setConfirmRebuild(true)}
              >
                {busy === 'rebuild' ? t('settings.kb.rebuilding') : t('settings.kb.rebuild')}
              </button>
            </div>
            {confirmRebuild ? (
              <div className="kb-notice kb-notice-danger" data-kb-rebuild-confirm>
                <p>{t('settings.kb.rebuildConfirm', { count: status.chunkCount.toLocaleString(nLocale) })}</p>
                <div className="kb-inline-actions">
                  <button type="button" className="tc-btn-secondary" onClick={() => setConfirmRebuild(false)}>
                    {t('settings.kb.cancel')}
                  </button>
                  <button
                    type="button"
                    className="tc-btn-secondary kb-danger-action"
                    disabled={!!busy}
                    onClick={() => void runRebuild()}
                  >
                    {t('settings.kb.confirmRebuild')}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {feedback ? <FeedbackLine feedback={feedback} data-kb-feedback="" /> : null}

        {status ? (
          <section className="kb-settings-section" data-kb-excluded-section>
            <div className="kb-settings-section-head">
              <div>
                <h2 className="tc-section-title">{t('settings.kb.excludedTitle')}</h2>
                <p className="kb-section-desc">{t('settings.kb.excludedDesc')}</p>
              </div>
            </div>
            <div className="clab-setting-surface">
              {disabledSessions.length === 0 ? (
                <p className="kb-settings-empty" data-kb-excluded-empty>{t('settings.kb.excludedEmpty')}</p>
              ) : disabledSessions.map(item => {
                const auto = item.reason === 'auto_failure';
                return (
                  <div
                    key={item.sessionId}
                    className="clab-setting-row kb-excluded-row"
                    data-kb-session={item.sessionId}
                    data-kb-stop-reason={auto ? 'auto' : 'user'}
                  >
                    <div className="clab-setting-row__text">
                      <div className="kb-excluded-title">
                        <span className={`kb-badge${auto ? ' kb-badge-warn' : ' kb-badge-quiet'}`}>
                          {auto ? t('settings.kb.stopAuto') : t('settings.kb.stopUser')}
                        </span>
                        <strong className="clab-setting-row__heading">{sessionTitle(item.sessionId)}</strong>
                      </div>
                      <p className="clab-setting-row__hint">
                        {auto
                          ? t('settings.kb.stopAutoText', { count: item.consecutiveFailures ?? 3 })
                          : t('settings.kb.stopUserText')}
                      </p>
                      {auto && item.lastError ? <p className="kb-session-error">{item.lastError}</p> : null}
                    </div>
                    <div className="clab-setting-row__control">
                      <button
                        type="button"
                        className="tc-btn-secondary"
                        data-kb-session-action
                        disabled={!!sessionBusy}
                        onClick={() => void restoreSession(item)}
                      >
                        {sessionBusy === item.sessionId ? t('settings.kb.saving') : t('settings.kb.restoreIndex')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            {sessionFeedback ? <FeedbackLine feedback={sessionFeedback} data-kb-session-feedback="" /> : null}
          </section>
        ) : null}
      </div>
      <div className="kb-settings-page" data-kb-view="access" hidden={section !== 'access'}>
        {status ? (
          <section className="kb-settings-section" data-kb-policy-section>
            <div className="kb-settings-section-head">
              <div>
                <h2 className="tc-section-title">{t('settings.kb.scopeTitle')}</h2>
                <p className="kb-section-desc">{t('settings.kb.scopeDesc')}</p>
              </div>
            </div>
            <div className="clab-setting-surface">
              <div className="clab-setting-row" data-kb-policy="workspace">
                <div className="clab-setting-row__text">
                  <h3 className="clab-setting-row__heading">{t('settings.kb.scopeWorkspace')}</h3>
                  <p className="clab-setting-row__hint">{t('settings.kb.scopeWorkspaceDesc')}</p>
                </div>
                <div className="clab-setting-row__control">
                  <span className="kb-badge kb-badge-quiet">{t('settings.kb.scopeDefault')}</span>
                </div>
              </div>
              {POLICY_SCOPES.map(scope => {
                const enabled = status.policy[scope.allowedKey];
                const busyHere = policyBusy === scope.key;
                return (
                  <div
                    key={scope.key}
                    className="clab-setting-row"
                    data-kb-policy={scope.key}
                    data-kb-policy-enabled={enabled ? 'true' : 'false'}
                  >
                    <div className="clab-setting-row__text">
                      <h3 className="clab-setting-row__heading">{t(scope.labelKey)}</h3>
                      <p className="clab-setting-row__hint">{t(scope.hintKey)}</p>
                    </div>
                    <div className="clab-setting-row__control kb-policy-control">
                      {enabled ? <span className="kb-badge">{t('settings.kb.scopeEnabled')}</span> : null}
                      <button
                        type="button"
                        className="tc-btn-secondary"
                        data-kb-policy-action
                        disabled={!!policyBusy}
                        onClick={() => enabled ? void setPolicy(scope.key, false) : setPendingScope(scope.key)}
                      >
                        {busyHere
                          ? t(pendingScope === scope.key ? 'settings.kb.scopeTurningOn' : 'settings.kb.scopeTurningOff')
                          : enabled ? t('settings.kb.scopeDisable') : t('settings.kb.scopeEnable')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            {pendingScope ? (
              <div className="kb-notice" data-kb-scope-notice={pendingScope}>
                <p>{t(pendingScope === 'project' ? 'settings.kb.scopeConfirmProject' : 'settings.kb.scopeConfirmAll')}</p>
                <div className="kb-inline-actions">
                  <button
                    type="button"
                    className="tc-btn-secondary"
                    disabled={!!policyBusy}
                    onClick={() => setPendingScope(null)}
                  >
                    {t('settings.kb.cancel')}
                  </button>
                  <button
                    type="button"
                    className="tc-btn-brand"
                    data-kb-scope-confirm
                    disabled={!!policyBusy}
                    onClick={() => void setPolicy(pendingScope, true)}
                  >
                    {policyBusy === pendingScope ? t('settings.kb.scopeTurningOn') : t('settings.kb.scopeConfirmAction')}
                  </button>
                </div>
              </div>
            ) : null}
            {scopeFeedback ? <FeedbackLine feedback={scopeFeedback} data-kb-scope-feedback="" /> : null}
          </section>
        ) : null}

        <section className="kb-settings-section" data-kb-tool-section>
          <div className="kb-settings-section-head">
            <div>
              <h2 className="tc-section-title">{t('settings.kb.toolTitle')}</h2>
              {toolPolicy ? (
                <p className="kb-section-desc">{t('settings.kb.toolDesc', { max: toolPolicy.maxPerTurn })}</p>
              ) : null}
            </div>
          </div>
          {toolLoading && !toolPolicy ? (
            <p className="kb-settings-loading" role="status" data-kb-tool-loading>{t('settings.kb.toolLoading')}</p>
          ) : null}
          {toolError ? (
            <p className="kb-inline-error" role="alert" data-kb-tool-error>
              <span>{toolError}</span>
              <button
                type="button"
                className="kb-link"
                disabled={toolLoading}
                onClick={() => setToolRevision(value => value + 1)}
              >
                {t('settings.kb.retry')}
              </button>
            </p>
          ) : null}
          {toolPolicy ? (
            <div className="clab-setting-surface kb-agent-list" data-kb-tool-agents>
              {toolPolicy.agents.map(agent => (
                <div className="clab-setting-row" data-kb-tool-agent={agent.id} key={agent.id}>
                  <AgentAvatar id={agent.id} icon={agent.id} name={agent.name || agent.id} tileSize={28} />
                  <div className="clab-setting-row__text">
                    <h3 className="clab-setting-row__heading">{agent.name || agent.id}</h3>
                    <p className="clab-setting-row__hint">
                      {agent.supported ? t('settings.kb.toolAllowedHint') : t('settings.kb.toolUnsupportedHint')}
                    </p>
                  </div>
                  <div className="clab-setting-row__control">
                    {agent.supported ? (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={agent.enabled}
                        aria-label={t('settings.kb.toolToggleLabel', { name: agent.name || agent.id })}
                        className={`kb-switch${agent.enabled ? ' is-on' : ''}`}
                        data-kb-tool-toggle
                        data-kb-tool-enabled={agent.enabled ? 'true' : 'false'}
                        disabled={toolBusy === agent.id}
                        onClick={() => void toggleAgentTool(agent.id, !agent.enabled)}
                      >
                        <span className="kb-switch-track" aria-hidden="true">
                          <span className="kb-switch-thumb" />
                        </span>
                        <span className="kb-switch-text">
                          {toolBusy === agent.id
                            ? t('settings.kb.saving')
                            : agent.enabled ? t('settings.kb.toolOn') : t('settings.kb.toolOff')}
                        </span>
                      </button>
                    ) : (
                      <span className="kb-agent-unsupported">{t('settings.kb.toolReceiveOnly')}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {toolFeedback ? <FeedbackLine feedback={toolFeedback} data-kb-tool-feedback="" /> : null}
        </section>
      </div>
    </div>
  );
}
