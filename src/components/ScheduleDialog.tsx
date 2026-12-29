import { AssistantHandoffButton, scheduleFailure } from './AssistantHandoff';
import { CompactButton } from './CompactButton';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlarmClock, ArrowUpRight, BookOpen, Bug, CalendarClock, ChartNoAxesCombined, CheckCircle2, ChevronDown,
  ChevronRight, CircleAlert, Clock3, Ellipsis, FileText, Folder, History, LayoutGrid, ListChecks,
  MessageSquare, MessageSquarePlus, Monitor, PauseCircle, Play, Plus, RefreshCw, ScrollText, Server, X } from 'lucide-react';
import { useOverflowY } from '../hooks/useOverflowY';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { ScheduleWeek, scheduleLabel } from './ScheduleWeek';
import './schedule.css';
import { Popconfirm, Switch } from 'tdesign-react';
import { FeatureDialog } from './FeatureDialog';
import { EnumSelect } from './EnumSelect';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';
import type { Session } from '../types';
import { MAX_SCHEDULE_STEPS, SSH_SCHEDULE_API, type ScheduleMode, type ScheduleOptions, type ScheduleRun, type ScheduleTiming } from '../../shared/schedule';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';

interface ScheduleManagerProps {
  scope: 'all' | 'settings' | { id: string; title: string; kind: 'direct' | 'group' };
  sessions?: Session[];
  onOpenSession: (id: string, messageId?: string) => void;
  onClose: () => void;
}

type ScheduleHost = { id: string; name: string };

export interface ScheduleTaskView extends ScheduleOptions {
  id: string;
  sessionId: string;
  sessionKind: 'direct' | 'group';
  prompt: string;
  steps?: string[];
  cron: string;
  timing?: ScheduleTiming;
  enabled: boolean;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: 'ok' | 'error' | 'skipped' | 'missed';
  lastError?: string;
  catchUp?: boolean;
  runs?: ScheduleRun[];
  runtime: { running: boolean };
}

const templates = [
  { key: 'summary', Icon: FileText, cron: '0 9 * * 1-5' },
  { key: 'bugs', Icon: Bug, cron: '0 9 * * *' },
  { key: 'follow', Icon: ListChecks, cron: '0 16 * * 1-5' },
  { key: 'weekly', Icon: ChartNoAxesCombined, cron: '0 17 * * 5' },
  { key: 'docs', Icon: BookOpen, cron: '0 10 * * 1' },
  { key: 'notes', Icon: ScrollText, cron: '0 16 * * 5' },
] as const;

function fmtTime(ms?: number, timeZone?: string): string {
  if (!ms) return '';
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  };
  try { return new Intl.DateTimeFormat('sv-SE', { ...options, timeZone: timeZone || undefined }).format(ms); }
  catch { return new Intl.DateTimeFormat('sv-SE', options).format(ms); }
}

const defaultCron: string = '0 9 * * 1-5';
const clientTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;

// Only the two global entry points may switch devices. Remount on a switch so a
// late response from one device cannot populate another device's list or form.
export function ScheduleManager(props: ScheduleManagerProps) {
  const [hosts, setHosts] = useState<ScheduleHost[]>([]);
  const [host, setHost] = useState<ScheduleHost>();
  const [view, setView] = useState<'plans' | 'recent'>('plans');
  const { scope } = props;
  const global = typeof scope === 'string';
  useEffect(() => {
    if (!global) return;
    const controller = new AbortController();
    void api.get(`${SSH_SCHEDULE_API}/hosts`, { signal: controller.signal }).then(async reply => {
      if (!reply.ok) return;
      const data = await reply.json();
      if (!controller.signal.aborted && Array.isArray(data.hosts)) setHosts(data.hosts);
    }).catch(() => {});
    return () => controller.abort();
  }, [global]);

  return <SchedulePanel key={global ? host?.id ?? 'local' : scope.id} {...props}
    view={view} setView={setView} hosts={hosts} host={global ? host : undefined}
    onHostChange={id => setHost(hosts.find(item => item.id === id))} />;
}

function SchedulePanel({ scope, sessions, onOpenSession, onClose, hosts, host, onHostChange, view, setView }: ScheduleManagerProps & {
  hosts: ScheduleHost[]; host?: ScheduleHost; onHostChange: (id: string) => void;
  view: 'plans' | 'recent'; setView: (next: 'plans' | 'recent') => void;
}) {
  const { t, locale } = useTranslation();
  const narrowSettings = useMediaQuery('(max-width: 735px)') && scope === 'settings';
  const hostId = host?.id ?? '';
  const [tasks, setTasks] = useState<ScheduleTaskView[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<ScheduleMode>('thread');
  const [notifyOnFailureOnly, setNotifyOnFailureOnly] = useState(false);
  const [choosingTemplate, setChoosingTemplate] = useState(false);
  const editor = creating && !choosingTemplate;
  const [supportsModes, setSupportsModes] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [steps, setSteps] = useState<string[]>([]);
  const [cron, setCron] = useState(defaultCron);
  const [kind, setKind] = useState<ScheduleTiming['kind']>('cron');
  const [interval, setIntervalMinutes] = useState('60');
  const [intervalUnit, setIntervalUnit] = useState<'minutes' | 'hours'>('minutes');
  const [dateTime, setDateTime] = useState('');
  const [timeZone, setTimeZone] = useState('');
  const [serverZone, setServerZone] = useState<string>();
  const [enabled, setEnabled] = useState(true);
  const [preview, setPreview] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState('');
  const [panel, setPanel] = useState<'time' | 'advanced'>();
  const toolbar = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [catchUp, setCatchUp] = useState(false);
  const [hostSessions, setHostSessions] = useState<Array<{ id: string; title: string; cwd: string; kind?: string }>>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [showGroup, setShowGroup] = useState(true);
  const group = typeof scope === 'object' && scope.kind === 'group';
  const session = typeof scope === 'object' && (!group || showGroup) ? scope : null;
  const targetSessionId = session?.id ?? selectedSessionId;
  const base = hostId ? `${SSH_SCHEDULE_API}/hosts/${encodeURIComponent(hostId)}` : '/api/schedules';
  const scheduleUrl = session ? `${base}?sessionId=${encodeURIComponent(session.id)}` : base;
  const defaultTimeZone = hostId && !editingId ? clientTimeZone : serverZone;
  const targetSessions = useMemo(() => hostId ? hostSessions : sessions?.filter(s => !s.isLocal && !s.archivedAt),
    [hostId, hostSessions, sessions]);
  const targetKind = session?.kind ?? tasks.find(item => item.id === editingId)?.sessionKind
    ?? targetSessions?.find(item => item.id === targetSessionId)?.kind;
  const allowStandalone = supportsModes && targetSessionId !== ASSISTANT_SESSION_ID && targetKind !== 'group';
  const effectiveMode = allowStandalone ? mode : 'thread';
  const targetLabel = t(effectiveMode === 'standalone' ? 'sched.source' : 'sched.target');
  const recentRuns = useMemo(() => view !== 'recent' ? [] : tasks.flatMap(task =>
    (task.runs ?? []).map(run => ({ task, run }))).sort((a, b) => b.run.startedAt - a.run.startedAt)
    .slice(0, 50), [view, tasks]);
  const request = useRef<AbortController | undefined>(undefined);
  const { ref: scrollRef, el: scroll, overflowing } = useOverflowY<HTMLDivElement>();
  const fieldsId = useId();

  const load = useCallback(async (silent = false) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!silent) setLoading(true);
    try {
      const r = await api.get(scheduleUrl, { cache: 'no-store', signal: controller.signal });
      const data = await r.json();
      if (controller.signal.aborted) return;
      if (!r.ok) throw new Error(data.error || t('sched.loadError'));
      setTasks(Array.isArray(data.tasks) ? data.tasks : []);
      setSupportsModes(data.supportsScheduleModes === true);
      if (typeof data.timeZone === 'string') setServerZone(data.timeZone);
    } catch (cause) {
      if (!controller.signal.aborted && !silent) setError((cause as Error).message);
    } finally {
      if (request.current === controller) request.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [scheduleUrl, t]);

  useEffect(() => {
    setTasks([]);
    setError('');
    setSupportsModes(false);
    setServerZone(undefined);
    setPanel(undefined);
    void load();
    return () => request.current?.abort();
  }, [load]);

  useEffect(() => {
    if (!hostId) return;
    const controller = new AbortController();
    setLoadingTargets(true);
    void api.get(`${base}/targets`, { signal: controller.signal }).then(async reply => {
      const data = await reply.json();
      if (controller.signal.aborted) return;
      if (!reply.ok) throw new Error(data.error || t('sched.targetsError'));
      setHostSessions(data.sessions ?? []);
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingTargets(false); });
    return () => controller.abort();
  }, [base, hostId, t]);

  useEffect(() => { if (scroll) scroll.scrollTop = 0; }, [scroll, editor, view, scheduleUrl]);

  useEffect(() => {
    if (!panel) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || !toolbar.current?.contains(event.target)) setPanel(undefined);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [panel]);

  function openForm(task?: ScheduleTaskView) {
    const timing = task?.timing ?? { kind: 'cron', cron: task?.cron ?? defaultCron };
    setEditingId(task?.id);
    setName(task?.name ?? '');
    setMode(task?.mode ?? 'thread');
    setNotifyOnFailureOnly(task?.notifyOnFailureOnly ?? false);
    setPrompt(task?.prompt ?? '');
    setSteps(task?.steps ?? []);
    setKind(timing.kind);
    setCron(timing.kind === 'cron' ? timing.cron : defaultCron);
    setTimeZone(timing.kind === 'interval' ? '' : timing.timeZone ?? '');
    setIntervalMinutes(timing.kind === 'interval' ? String(timing.everyMinutes) : '60');
    setIntervalUnit('minutes');
    setDateTime(timing.kind === 'once' ? fmtTime(timing.runAt, timing.timeZone ?? serverZone).replace(' ', 'T') : '');
    setSelectedSessionId(task?.sessionId ?? '');
    setEnabled(task?.enabled ?? true);
    setCatchUp(task?.catchUp ?? false);
    setPanel(undefined);
    setChoosingTemplate(false);
    setPreview([]);
    setPreviewError('');
    setError('');
    setCreating(true);
  }

  const timing = useMemo(() => {
    const zone = timeZone.trim() || (hostId && !editingId ? clientTimeZone : '');
    if (kind === 'cron') return { kind, cron, timeZone: zone };
    if (kind === 'once') return { kind, localDateTime: dateTime, timeZone: zone };
    return { kind, everyMinutes: Number(interval) * (intervalUnit === 'hours' ? 60 : 1) };
  }, [kind, cron, timeZone, dateTime, interval, intervalUnit, hostId, editingId]);

  const running = tasks.some(task => task.runtime.running);
  useEffect(() => {
    if (creating) return;
    const timer = setInterval(() => { if (!document.hidden && !request.current) void load(true); }, running ? 1200 : 15000);
    return () => clearInterval(timer);
  }, [creating, running, load]);

  // 表达式预览：300ms 防抖，选完就能看到下一次是几点
  useEffect(() => {
    if (!editor) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await api.post(`${base}/preview`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ timing }),
          signal: controller.signal,
        });
        const data = await r.json();
        if (!controller.signal.aborted) {
          setPreview(Array.isArray(data.runs) ? data.runs : []);
          setPreviewError(typeof data.error === 'string' ? data.error : '');
        }
      } catch {
        if (!controller.signal.aborted) setPreview([]);
      }
    }, 300);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [editor, timing, base]);

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError('');
    try {
      const endpoint = editingId ? `${base}/${editingId}` : base;
      const r = await (editingId ? api.patch : api.post)(endpoint, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: targetSessionId, prompt, steps, timing, enabled, catchUp,
          ...(supportsModes && { name, mode: effectiveMode, notifyOnFailureOnly }) }),
      });
      const data = await r.json();
      if (!r.ok) {
        setError(String(data.error ?? ''));
        return;
      }
      setCreating(false);
      setPanel(undefined);
      setView('plans');
      setPrompt('');
      await load(true);
    } catch (e: any) {
      setError(e?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (task: ScheduleTaskView) => {
    setError('');
    try {
      const response = await api.patch(`${base}/${task.id}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !task.enabled }),
      });
      if (!response.ok) throw new Error((await response.json()).error || t('sched.loadError'));
      await load(true);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const runNow = async (task: ScheduleTaskView, resume?: ScheduleRun) => {
    setError('');
    try {
      const target = `${base}/${task.id}`;
      const response = await api.post(resume ? `${target}/runs/${encodeURIComponent(resume.id)}/resume` : `${target}/run`);
      if (!response.ok) throw new Error((await response.json()).error || t('sched.loadError'));
      await load(true);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const doRemove = async () => {
    if (!editingId) return;
    try {
      const response = await api.delete(`${base}/${editingId}`);
      if (!response.ok) throw new Error((await response.json()).error || t('sched.loadError'));
      setCreating(false);
      setPanel(undefined);
      await load(true);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const cronError = useMemo(() => {
    // 轻校验只在 UI 侧提示形状；真正拦截（含高频上限）在服务端
    if (!creating || kind !== 'cron') return '';
    const parts = cron.trim().split(/\s+/);
    if (parts.length !== 5) return t('sched.errFiveFields');
    return '';
  }, [creating, kind, cron, t]);

  const timingError = cronError || previewError;
  const canSave = editor && !saving && !!targetSessionId && !!prompt.trim() && !steps.some(step => !step.trim())
    && !timingError && (kind !== 'once' || !!dateTime) && (kind !== 'interval' || Number(interval) > 0);
  const zone = kind === 'interval' ? undefined : timeZone.trim() || defaultTimeZone;
  const timeLabel = kind === 'interval' ? t('sched.everyMinutes', { n: Number(interval) * (intervalUnit === 'hours' ? 60 : 1) })
    : kind === 'once' ? dateTime.replace('T', ' ') || t('sched.kind.once') : scheduleLabel(cron, locale);
  const cancelForm = () => {
    setCreating(false);
    setPanel(undefined);
    setError('');
  };

  function renderRun(task: ScheduleTaskView, run: ScheduleRun, showName = false) {
    const steps = run.steps ?? [];
    const next = steps.findIndex(step => step.status !== 'ok') + 1;
    const canResume = run.status === 'error' && !task.runs?.some(attempt => attempt.resumedFrom === run.id);
    const Status = run.status === 'ok' ? CheckCircle2 : run.status === 'error' ? CircleAlert
      : run.status === 'running' ? RefreshCw : PauseCircle;
    const resultLink = (messageId?: string) => !hostId && messageId && (
      <CompactButton variant="text" onClick={() => {
        onClose();
        onOpenSession(run.sessionId ?? task.sessionId, messageId);
      }}>{t('sched.openResult')}<ArrowUpRight size={14} aria-hidden="true" /></CompactButton>
    );
    const stepList = <ol className="schedule-steps list-none">
      {steps.map((step, index) => <li key={index} data-schedule-step={index + 1} data-status={step.status}>
        <span>{t('sched.step', { n: index + 1 })}</span>
        {t(`sched.stepStatus.${step.status}` as MessageKey)}
        {resultLink(step.messageId)}
        {step.error && step.error !== run.error && <p>{step.error}</p>}
      </li>)}
    </ol>;
    return <li key={run.id} data-schedule-run={run.id} data-status={run.status} className="schedule-run">
      <Status className="schedule-status-icon" size={16} aria-hidden="true" />
      <div className="min-w-0">
        {showName && <h3 className="truncate" title={task.name || task.prompt}>{task.name || task.prompt.split(/\r?\n/)[0]}</h3>}
        <div className="schedule-meta">
          <time>{fmtTime(run.startedAt)}</time>
          <span>{t(`sched.trigger.${run.trigger}` as MessageKey)}，{run.status === 'running'
            ? t('sched.running') : t(`sched.result.${run.status}` as MessageKey)}</span>
        </div>
        {run.error && <p className="schedule-error">{run.error}</p>}
        {steps.length > 1 && (showName ? <details>
          <summary>{t('sched.stepCount', { n: steps.length })}<ChevronRight size={14} /></summary>
          {stepList}
        </details> : stepList)}
      </div>
      <div className="schedule-run-actions">
        {resultLink(run.messageId)}
        {!hostId && canResume && <AssistantHandoffButton kind="schedule" disabled={task.runtime.running}
          items={[scheduleFailure(task.name || task.id, run)]} />}
        {canResume && <CompactButton variant="outline" disabled={task.runtime.running}
          onClick={() => void runNow(task, run)}>{steps.length > 1 && next ? t('sched.resumeStep', { n: next }) : t('sched.resume')}</CompactButton>}
      </div>
    </li>;
  }

  function renderTask(task: ScheduleTaskView) {
    const when = task.timing;
    const repeat = when?.kind === 'interval' ? t('sched.everyMinutes', { n: when.everyMinutes })
      : when?.kind === 'once' ? fmtTime(when.runAt, when.timeZone ?? serverZone) : scheduleLabel(task.cron, locale);
    const Icon = when?.kind === 'once' ? AlarmClock : CalendarClock;
    const taskTitle = task.name || task.prompt.split(/\r?\n/)[0];
    const target = targetSessions?.find(entry => entry.id === task.sessionId);
    const finished = when?.kind === 'once' && !task.nextRunAt && task.lastStatus;
    return <li key={task.id} className="schedule-plan" data-schedule-row={task.id}>
      <div className="schedule-plan-row">
        <div className="schedule-plan-icon"><Icon size={20} /></div>
        <div className="schedule-plan-title" title={task.prompt}>
          <strong>{taskTitle}</strong>
          <span className="schedule-meta">
            <span>{repeat}{when?.kind !== 'interval' && when?.timeZone && when.timeZone !== clientTimeZone && ' ' + when.timeZone}</span>
            <span>{t(task.mode === 'standalone' ? 'sched.standalone' : 'sched.thread')}</span>
            {!session && <span>{target?.title ?? t('sched.missingSession')}</span>}
          </span>
        </div>
        <div className="schedule-next">
          {task.runtime.running ? t('sched.running') : finished ? t(`sched.result.${finished}` as MessageKey)
            : !task.enabled ? t('sched.paused') : task.nextRunAt && <>
              {t('sched.nextRun')} <time title={fmtTime(task.nextRunAt)}>{fmtTime(task.nextRunAt).slice(5)}</time>
            </>}
        </div>
        <div className="schedule-actions">
          <CompactButton variant="text" icon={<Play />} onClick={() => void runNow(task)}
            disabled={task.runtime.running}>{t('sched.runNow')}</CompactButton>
          <CompactButton variant="text" onClick={() => openForm(task)}>{t('sched.edit')}</CompactButton>
          {!finished && <Switch className="tc-switch-hit" size="small" aria-label={t('sched.enabled')}
            value={task.enabled} onChange={() => void toggleEnabled(task)} data-schedule-toggle={task.id} />}
        </div>
      </div>
      {!!task.runs?.length && <details className="schedule-history" open={task.lastStatus === 'error' || undefined}>
        <summary>
          <History size={14} /><span>{t('sched.history')}</span>
          {!finished && task.lastStatus && <span data-status={task.lastStatus}>{t(`sched.status.${task.lastStatus}` as MessageKey)}</span>}
          <ChevronRight size={14} />
        </summary>
        <ul className="list-none">{task.runs.map(run => renderRun(task, run))}</ul>
      </details>}
    </li>;
  }

  const templateGallery = <section className="schedule-gallery">
    <p>{t('sched.templateInfo')}</p>
    <div className="schedule-examples">
      {templates.map(({ key, Icon, cron: preset }) => <button type="button" key={key}
        data-schedule-template={key}
        onClick={() => {
          setChoosingTemplate(false);
          if (!name.trim()) setName(t(`sched.${key}.title`));
          setPrompt(t(`sched.${key}.prompt`));
          setKind('cron');
          setCron(preset);
          setMode(key === 'follow' ? 'thread' : 'standalone');
          setPreview([]);
          setPreviewError('');
        }}>
        <Icon size={20} aria-hidden="true" />
        <span><strong>{t(`sched.${key}.title`)}</strong>{t(`sched.${key}.text`)}</span>
        <span>{scheduleLabel(preset, locale)}</span>
      </button>)}
    </div>
  </section>;

  const views = <div className="schedule-views" role="group" aria-label={t('sched.title')}>
    {(['plans', 'recent'] as const).map(key => <button type="button" key={key} aria-pressed={view === key}
      onClick={() => setView(key)}>{t(`sched.${key}`)}</button>)}
  </div>;
  const hostChoice = typeof scope === 'string' && hosts.length > 0 && <div className="schedule-host">
    <span>{t('sched.host')}</span>
    <EnumSelect label={t('sched.host')} size="compact" value={hostId} showHints
      onChange={onHostChange} triggerAttrs={{ 'data-schedule-host': '' }}
      options={[{ value: '', label: t('sched.here'), hint: t('sched.localHint'), Icon: Monitor },
        ...hosts.map(host => ({ value: host.id, label: host.name, hint: t('sched.remoteHint'), Icon: Server }))]} />
  </div>;

  const editorActions = <>
    {editingId ? <Popconfirm placement="bottom-right" content={t('sched.deleteConfirm')}
      confirmBtn={t('sched.delete')} cancelBtn={t('sched.cancel')} onConfirm={doRemove}>
      <CompactButton theme="danger" variant="text" disabled={saving}>{t('sched.delete')}</CompactButton>
    </Popconfirm> : !prompt.trim() && !steps.length && <CompactButton variant="outline" icon={<LayoutGrid />}
      onClick={() => { setPanel(undefined); setChoosingTemplate(true); }}>{t('sched.useTemplate')}</CompactButton>}
  </>;

  const title = t(choosingTemplate ? 'sched.templateTitle' : editor ? (editingId ? 'sched.editTitle' : 'sched.new') : 'sched.title');
  const heading = editor && supportsModes && <input className="schedule-name" maxLength={80} aria-label={t('sched.name')}
    value={name} placeholder={t('sched.nameHint')} onChange={event => setName(event.target.value)} data-schedule-name />;
  const actions = editor ? editorActions : choosingTemplate
      ? <CompactButton variant="text" onClick={() => setChoosingTemplate(false)}>{t('sched.backToEditor')}</CompactButton>
      : <>
        <button type="button" className="tc-icon-btn size-8" title={t('sched.refresh')} aria-label={t('sched.refresh')}
          aria-busy={loading} disabled={loading} onClick={() => { setError(''); void load(); }}>
          <RefreshCw size={16} aria-hidden="true" />
        </button>
        <button type="button" className="tc-btn-brand" disabled={loading || (!!error && !tasks.length)} onClick={() => openForm()} data-schedule-create>
          <Plus size={16} aria-hidden="true" />{t('sched.newShort')}
        </button>
      </>;
  const content = !editor ? <div className="schedule-content">
      {!choosingTemplate && (!narrowSettings || hostChoice) && <div className="schedule-toolbar">
        {!narrowSettings && views}
        {group && <div className="schedule-views" role="group" aria-label={t('sched.scope')}>
          <button type="button" aria-pressed={showGroup} onClick={() => setShowGroup(true)}>{t('sched.groupTasks')}</button>
          <button type="button" aria-pressed={!showGroup} onClick={() => setShowGroup(false)}>{t('sched.allTasks')}</button>
        </div>}
        {hostChoice}
      </div>}
      <div className="clab-feature-body schedule-body tc-scroll-fade" ref={scrollRef} data-fade={overflowing ? '1' : undefined}>
        {error && <p role="alert" className="schedule-error" data-schedule-error>{error}</p>}
        {choosingTemplate ? templateGallery : view === 'recent' ?
          <ul data-schedule-recent className="list-none">
            {!error && !recentRuns.length && <li className="schedule-placeholder"><History size={20} />{t(loading ? 'sched.loading' : 'sched.noRuns')}</li>}
            {recentRuns.map(({ task, run }) => renderRun(task, run, true))}
          </ul> : <ul className="list-none">
            {!error && !tasks.length && <li className="schedule-placeholder" data-schedule-empty>
              {loading ? t('sched.loading') : <>
                <CalendarClock size={20} aria-hidden="true" />
                <h3>{t('sched.empty')}</h3>
                <p>{t('sched.emptyHint')}</p>
              </>}
            </li>}
            {tasks.map(renderTask)}
          </ul>}
      </div>
    </div> : <form className="schedule-content schedule-composer" data-schedule-form
      onSubmit={event => { event.preventDefault(); void save(); }}
      onKeyDown={event => {
        if (event.key === 'Escape' && panel) {
          event.stopPropagation();
          event.preventDefault();
          setPanel(undefined);
          toolbar.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus();
        }
      }}>
      <div className="clab-feature-body schedule-body tc-scroll-fade" ref={scrollRef} data-fade={overflowing ? '1' : undefined}>
        {steps.length > 0 && <span className="schedule-step-head">{t('sched.step', { n: 1 })}</span>}
        <textarea className="schedule-prompt" rows={steps.length ? 3 : 8} maxLength={4000} required
          aria-label={steps.length ? t('sched.step', { n: 1 }) : t('sched.prompt')}
          value={prompt} onChange={event => setPrompt(event.currentTarget.value)}
          placeholder={t('sched.promptPlaceholder')} data-schedule-prompt />
        {steps.map((step, index) => {
          const label = t('sched.step', { n: index + 2 });
          const remove = t('sched.removeStep', { n: index + 2 });
          return <div key={index} data-schedule-step-editor>
            <div className="schedule-step-head">{label}
              <button type="button" className="tc-icon-btn size-8" aria-label={remove} title={remove}
                onClick={() => setSteps(current => current.filter((_, at) => at !== index))}><X size={16} /></button>
            </div>
            <textarea rows={3} required maxLength={4000} className="schedule-prompt" aria-label={label} value={step}
              onChange={event => {
                const value = event.currentTarget.value;
                setSteps(current => current.map((previous, at) => at === index ? value : previous));
              }} />
          </div>;
        })}
      </div>
      {error && <p role="alert" className="schedule-error" data-schedule-error>{error}</p>}
      {hostId && !loadingTargets && !hostSessions.length && <p className="schedule-error">{t('sched.noTargets')}</p>}
      {!panel && timingError && <p role="alert" className="schedule-error">{timingError}</p>}
      <p className="schedule-device-note">{host
        ? t('sched.remoteNote', { name: host.name })
        : t('sched.localNote')}</p>
      <div className="schedule-footer" ref={toolbar}>
        <div className="schedule-controls">
          {allowStandalone && <EnumSelect<ScheduleMode> label={t('sched.mode')} size="compact" align="start"
            value={effectiveMode} onChange={setMode} showHints triggerAttrs={{ 'data-schedule-mode': '' }}
            options={[
              { value: 'thread', label: t('sched.thread'), hint: t('sched.threadHint'), Icon: MessageSquare },
              { value: 'standalone', label: t('sched.standalone'), hint: t('sched.standaloneHint'), Icon: MessageSquarePlus },
            ]} />}
          {session || editingId ? <span className="schedule-fixed" title={session?.title ?? targetSessions?.find(s => s.id === targetSessionId)?.title}>
            <Folder size={16} /><span>{session?.title ?? targetSessions?.find(s => s.id === targetSessionId)?.title ?? t('sched.missingSession')}</span>
          </span> : <EnumSelect label={targetLabel} size="compact" value={selectedSessionId} disabled={loadingTargets}
            align="start" onChange={setSelectedSessionId} showHints triggerAttrs={{ 'data-schedule-source': '' }}
            options={[{ value: '', label: loadingTargets ? t('sched.loading')
              : t(effectiveMode === 'standalone' ? 'sched.selectSource' : 'sched.selectSession'), Icon: Folder },
              ...(targetSessions ?? []).map(entry => ({ value: entry.id, label: entry.title, Icon: Folder }))]} />}
          <button type="button" className="schedule-timing" data-schedule-time title={timeLabel} aria-label={t('sched.clock')}
            aria-expanded={panel === 'time'} aria-controls={fieldsId}
            onClick={() => setPanel(panel === 'time' ? undefined : 'time')}>
            <Clock3 size={16} /><span>{timeLabel || t('sched.kind')}</span><ChevronDown size={14} />
          </button>
          <button type="button" className="tc-icon-btn size-8" aria-label={t('sched.advanced')} title={t('sched.advanced')}
            aria-expanded={panel === 'advanced'} aria-controls={fieldsId}
            onClick={() => setPanel(panel === 'advanced' ? undefined : 'advanced')}><Ellipsis size={16} /></button>
        </div>
        <div className="schedule-submit">
          <CompactButton variant="text" onClick={cancelForm}>{t('sched.cancel')}</CompactButton>
          <button type="submit" className="tc-btn-brand" aria-busy={saving}
            disabled={!canSave} data-schedule-save>{t(editingId ? 'sched.save' : 'sched.create')}</button>
        </div>
        {panel && <section id={fieldsId} className="schedule-options" data-schedule-panel={panel}
          aria-label={t(panel === 'time' ? 'sched.kind' : 'sched.advanced')}>
          <div className="schedule-time-line">
            <strong>{t(panel === 'time' ? 'sched.kind' : 'sched.advanced')}</strong>
            <CompactButton variant="text" onClick={() => setPanel(undefined)}>{t('sched.done')}</CompactButton>
          </div>
          {panel === 'time' ? <>
            <EnumSelect<ScheduleTiming['kind']> label={t('sched.kind')} size="field" value={kind} onChange={next => {
              setPreview([]); setPreviewError(''); setKind(next);
            }} options={[
              { value: 'cron', label: t('sched.kind.cron') },
              { value: 'interval', label: t('sched.kind.interval') },
              { value: 'once', label: t('sched.kind.once') },
            ]} />
            {kind === 'cron' && <ScheduleWeek cron={cron} onChange={setCron} />}
            {kind === 'interval' && <div className="schedule-interval">
              <input type="number" aria-label={t('sched.kind.interval')} min="1" step="1" className="tc-input" required
                value={interval} onChange={event => setIntervalMinutes(event.currentTarget.value)} />
              <EnumSelect label={t('sched.unit')} size="field" value={intervalUnit}
                onChange={setIntervalUnit} options={[
                  { value: 'minutes', label: t('sched.unit.minutes') },
                  { value: 'hours', label: t('sched.unit.hours') },
                ]} />
            </div>}
            {kind === 'once' && <label className="schedule-field">
              {t('sched.dateTime')}
              <input type="datetime-local" className="tc-input" value={dateTime} required
                onChange={event => setDateTime(event.currentTarget.value)} />
            </label>}
            {kind !== 'interval' && <label className="schedule-time-line">
              {t('sched.timeZone')}
              <input className="tc-input" list={fieldsId + '-zones'} spellCheck={false} value={timeZone}
                onChange={event => setTimeZone(event.currentTarget.value)} placeholder={defaultTimeZone} />
              <datalist id={fieldsId + '-zones'}>
                {['Asia/Shanghai', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo']
                  .map(zone => <option value={zone} key={zone} />)}
              </datalist>
            </label>}
            {timingError ? <p className="schedule-error" role="status">{timingError}</p> : preview.length > 0 &&
              <p className="schedule-preview" data-schedule-preview title={preview.map(date => fmtTime(Date.parse(date), zone)).join('\n')}>
                {t('sched.nextRun')} <time dateTime={preview[0]}>{fmtTime(Date.parse(preview[0]), zone)}</time>
              </p>}
          </> : <>
            <label><input type="checkbox" checked={enabled}
              onChange={event => setEnabled(event.currentTarget.checked)} />{t('sched.enabled')}</label>
            <label><input type="checkbox" checked={catchUp}
              onChange={event => setCatchUp(event.currentTarget.checked)} />{t('sched.catchUp')}</label>
            {supportsModes && <label><input type="checkbox" checked={notifyOnFailureOnly}
              onChange={event => setNotifyOnFailureOnly(event.currentTarget.checked)} />{t('sched.failureOnly')}</label>}
            {steps.length + 1 < MAX_SCHEDULE_STEPS && <CompactButton variant="outline" icon={<Plus />}
              onClick={() => {
                setSteps(current => [...current, '']);
                setPanel(undefined);
                requestAnimationFrame(() => scroll?.querySelector<HTMLTextAreaElement>('[data-schedule-step-editor]:last-child textarea')?.focus());
              }}>{t('sched.addStep')}</CompactButton>}
          </>}
        </section>}
      </div>
    </form>;

  if (scope === 'settings') return <section className="schedule-settings" data-settings-panel="schedules"
    aria-labelledby="settings-heading">
    <header className="settings-heading">
      <h2 id="settings-heading" className={heading || (narrowSettings && !creating) ? 'sr-only' : undefined}>{title}</h2>
      {narrowSettings && !creating && views}
      {heading}
      <div className="clab-feature-actions">{actions}</div>
    </header>
    {content}
  </section>;

  return <FeatureDialog title={title} heading={heading} actions={actions} subtitle={creating ? undefined : session?.title}
    anchor="data-schedule-dialog" width={864} height={editor ? 460 : 656}
    onClose={onClose} closeOnEscape={!panel}>
    {content}
  </FeatureDialog>;
}
