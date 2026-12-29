import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { ArrowUpRight, Check, ChevronRight, FileText, FlaskConical, Inbox, ListOrdered, ScanLine, Square, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { artifactCitation, RESEARCH_EXPERIMENT_MANIFEST } from '../../shared/research-experiment';
import type { ResearchDecision } from '../../shared/research-queue';
import type { useResearchQueue } from '../hooks/useResearchQueue';
import { useTranslation } from '../i18n';
import './research-review.css';

function DecisionForm({ decision, busy, onAnswer }: {
  decision: ResearchDecision;
  busy: boolean;
  onAnswer: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [answer, setAnswer] = useState('');
  const formId = `research-decision-${decision.id}`;
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (window.location.hash === `#${formId}`) input.current?.focus();
  }, [formId]);
  return (
    <form id={formId} className="tc-card tc-card--lg my-1 grid gap-2 p-3"
      onSubmit={event => { event.preventDefault(); if (answer.trim() && !busy) onAnswer(answer.trim()); }}>
      <div className="flex items-center gap-2 font-medium text-[var(--tc-sidebar-accent)]">
        <Inbox size={15} />{t('attention.waiting')}
      </div>
      <label htmlFor={`${formId}-answer`} className="break-words text-sm font-semibold">{decision.question}</label>
      <p className="break-words text-[var(--td-text-color-secondary)]">{decision.reason}</p>
      {!!decision.options.length && <div className="flex flex-wrap gap-2">
        {decision.options.map(option => (
          <button key={option} type="button" className="tc-btn-secondary h-auto max-w-full whitespace-normal text-left"
            disabled={busy} aria-pressed={answer === option} onClick={() => setAnswer(option)}>{option}</button>
        ))}
      </div>}
      <div className="flex flex-wrap items-end gap-2">
        <textarea ref={input} id={`${formId}-answer`} className="tc-input min-w-40 flex-1 resize-y py-1.5"
          rows={2} maxLength={1000} placeholder={t('attention.answerPlaceholder')} value={answer}
          onChange={event => setAnswer(event.target.value)} />
        <button type="submit" className="tc-btn-brand" disabled={busy || !answer.trim()}>{t('attention.answerAndResume')}</button>
      </div>
    </form>
  );
}

export function ResearchQueueBar({ research, active, draft, process, localExperiment = false, onSubmit, onStop }: {
  research: ReturnType<typeof useResearchQueue>;
  active: boolean;
  draft: string;
  process?: ReactNode;
  localExperiment?: boolean;
  onSubmit?: (mode: 'queue' | 'steer') => void;
  onStop?: () => void;
}) {
  const { queue, pending, error } = research;
  const { t } = useTranslation();
  const task = queue?.task;
  const [refresh, setRefresh] = useState<{ taskId: string; sourceId: string; url: string }>();
  const editing = refresh?.taskId === task?.id ? refresh : undefined;
  const available = task?.sources;
  const selected = available?.find(source => source.id === editing?.sourceId);
  const decision = task?.decision;
  if (!task && !process && !active && !queue?.items.length && !queue?.paused && !error) return null;
  const sources = available ?? [...new Map(task?.lanes.flatMap(lane => lane.evidence.sources.map(source =>
    [source.url.split('#', 1)[0], { id: source.url, ...source, version: '' }] as const))).values()];
  const lastGap = task?.lanes.reduce((latest, lane) => lane.evidence.gaps || latest, '');
  const reportId = task?.reportMessageId;
  const experimentPending = task?.experimentPending;
  const canResumeHere = localExperiment || !experimentPending || experimentPending.reviewing;
  const canContinue = task && !decision && (task.status === 'partial' || task.status === 'interrupted') && !active &&
    !queue?.items.some(item => (item.id === task.id && item.status !== 'interrupted') || (item.mode === 'steer' && item.id !== task.id));
  const label = active ? t(queue?.steering ? 'chat.research.steering' : 'chat.research.task.running')
    : queue?.paused ? t('chat.research.paused') : task && task.status !== 'running' && !decision
      ? t(`chat.research.task.${task.status}`) : t('chat.research.details');
  const showDraftActions = active && draft.trim() && onSubmit;
  const canResumeQueue = queue?.paused && !decision && canResumeHere;
  const waitingItems = queue?.items.filter(item => item.status !== 'running') ?? [];
  const hasDetails = !!(task || process || waitingItems.length || queue?.paused || showDraftActions);

  return (
    <div data-research-queue data-research-task={task?.id} className="research-queue" data-active={active || undefined}>
      {active && <button type="button" className="tc-icon-btn research-stop"
        aria-label={t('chat.research.stop')} title={t('chat.research.stop')} disabled={pending}
        onClick={onStop ?? (() => void research.stop())}><Square size={13} aria-hidden="true" /></button>}
      {!hasDetails && active && <div className="flex min-h-8 items-center text-body text-[var(--td-text-color-secondary)]" role="status">{label}</div>}
      {hasDetails && <details data-research-activity>
        <summary className="research-summary" title={task?.goal} data-complete={task?.status === 'complete' && !active || undefined}>
          <span className="research-summary-icon" aria-hidden="true">{task?.status === 'complete' && !active ? <Check size={17} /> : <FlaskConical size={17} />}</span>
          <span className="research-summary-copy">
            <strong role={active ? 'status' : undefined}>{label}</strong>
            {!!sources.length && <span>{t('chat.research.task.sources', { count: sources.length })}</span>}
          </span>
          <ChevronRight size={17} className="research-chevron" aria-hidden="true" />
        </summary>
        <div className="research-detail">
        {(canResumeQueue || showDraftActions) && <div className="flex flex-wrap items-center gap-2">
          {canResumeQueue && <button type="button" className="tc-btn-secondary" disabled={pending || active}
            onClick={() => void research.resume()}>继续队列</button>}
          {showDraftActions && <>
            <button type="button" className="tc-btn-secondary" disabled={pending}
              onClick={() => onSubmit('queue')}><ListOrdered size={14} />排队下一项</button>
            <button type="button" className="tc-btn-secondary" disabled={pending || !!decision || !queue?.active || queue.steering || queue.paused}
              title="停止当前步骤，带着修正重新规划本轮研究"
              onClick={() => onSubmit('steer')}><ScanLine size={14} />纠正当前方向</button>
          </>}
        </div>}
        {task && <>
            <div className="research-notes">
              <p className="research-goal">{task.goal}</p>
              <div className="research-evidence-grid" data-paired={!!task.plan.length && !!sources.length || undefined}>
                {!!task.plan.length && <section className="research-evidence-block">
                  <h5><ListOrdered size={15} aria-hidden="true" />{t('chat.research.task.criteria')}</h5>
                  <ul className="research-plan" aria-label={t('chat.research.task.criteria')}>
                    {task.plan.map(item => <li key={item.subtask}><strong>{item.subtask}</strong>{item.acceptance && <p>{item.acceptance}</p>}</li>)}
                  </ul>
                </section>}
                {!!sources.length && <section className="research-evidence-block">
                  <h5><FileText size={15} aria-hidden="true" />{t('chat.research.task.evidence')}</h5>
                  <ul className="research-sources" aria-label={t('chat.research.task.evidence')}>
                    {sources.map(source => <li key={source.id}>
                      <a href={source.url} target="_blank" rel="noreferrer" title={source.version.slice(0, 12) || undefined}>{source.title}<ArrowUpRight size={12} aria-hidden="true" /></a>
                      {source.locator && <p>{source.locator}</p>}
                    </li>)}
                  </ul>
                </section>}
              </div>
              {task.review?.assessment && <p>{task.review.assessment}</p>}
              {task.review?.followUp && <p><strong>{t('chat.research.task.gap')}</strong> {task.review.followUp} {task.review.reason}</p>}
              {task.reportIssue && <p>{task.reportIssue}</p>}
              {!task.review?.assessment && !task.review?.followUp && task.status !== 'complete' && lastGap &&
                <p className="text-[var(--td-text-color-secondary)]">{lastGap}</p>}
            </div>
          <div className="flex flex-wrap gap-2 empty:hidden">
            {reportId && <button type="button" className="tc-btn-secondary research-report-jump" onClick={() => {
              document.querySelector(`[data-message-id="${CSS.escape(reportId)}"]`)?.scrollIntoView({ block: 'start' });
            }}><FileText size={15} aria-hidden="true" />{t('chat.research.task.report')}</button>}
            {canContinue && !experimentPending && <button type="button" className="tc-btn-secondary" disabled={pending}
              onClick={() => void research.continueTask(task.id)}>{t('chat.research.task.continue')}</button>}
            {task.canRefreshEvidence && !!available?.length && !active && !editing && <button type="button" className="tc-btn-secondary" disabled={pending}
              onClick={() => setRefresh({ taskId: task.id, sourceId: available[0].id, url: '' })}>{t('chat.research.task.updateEvidence')}</button>}
          </div>
        </>}
        {task?.canRefreshEvidence && editing && selected && available && !active && <form className="flex flex-wrap items-center gap-2"
          onSubmit={async event => {
            event.preventDefault();
            if (await research.refreshEvidence(task.id, selected.id, selected.version, editing.url.trim())) setRefresh(undefined);
          }}>
          <EnumSelect label={t('chat.research.task.evidence')} size="compact"
            value={editing.sourceId} onChange={sourceId => setRefresh({ ...editing, sourceId, url: '' })}
            options={available.map(source => ({ value: source.id, label: `${source.id} ${source.title}` }))} />
          <input className="tc-input min-w-40 flex-1" type="url" aria-label={t('chat.research.task.newEvidenceUrl')}
            placeholder={t('chat.research.task.newEvidenceUrl')} value={editing.url}
            onChange={event => setRefresh({ ...editing, url: event.target.value })} />
          <button type="submit" className="tc-btn-secondary" disabled={pending}>{t('chat.research.task.recheckEvidence')}</button>
          <button type="button" className="tc-icon-btn grid size-8 shrink-0 place-items-center" aria-label={t('settings.common.cancel')} title={t('settings.common.cancel')} onClick={() => setRefresh(undefined)}><X size={14} /></button>
        </form>}
        {process}
        {task && ((localExperiment && task.canRunExperiment) || task.experiment || experimentPending || task.experimentIssue) &&
          <details data-research-experiment className="research-experiment">
            <summary><FlaskConical size={15} aria-hidden="true" /><strong>{t('chat.research.experiment.title')}</strong><ChevronRight size={15} className="research-chevron" aria-hidden="true" /></summary>
            <div className="research-experiment-body">
            {experimentPending && <>
              <p role="status" className="break-words py-1">
                {experimentPending.reviewing ? t('chat.research.experiment.reviewing') : experimentPending.total
                  ? t('chat.research.experiment.checkpoint', { saved: experimentPending.saved, total: experimentPending.total })
                  : t('chat.research.experiment.preparing')}
                {experimentPending.currentStep && <> {experimentPending.currentStep}</>}
              </p>
              {canContinue && canResumeHere && <div className="my-1 flex flex-wrap items-center gap-2">
                <button type="button" className="tc-btn-secondary" disabled={pending}
                  onClick={() => void research.continueTask(task.id)}>{t(experimentPending.reviewing
                    ? 'chat.research.experiment.continueReview' : 'chat.research.experiment.resume')}</button>
                {localExperiment && !experimentPending.reviewing && <button type="button" className="tc-btn-secondary" disabled={pending}
                  onClick={() => void research.runExperiment(task.id, 'full')}>{t('chat.research.experiment.restart')}</button>}
              </div>}
            </>}
            {localExperiment && task.canRunExperiment && <div className="my-1 flex flex-wrap items-center gap-2">
              <button type="button" className="tc-btn-secondary" disabled={pending || active}
                onClick={() => void research.runExperiment(task.id, 'dependency')}>{t(task.experiment ? 'chat.research.experiment.rerun' : 'chat.research.experiment.run')}</button>
              {task.experiment && <button type="button" className="tc-btn-secondary" disabled={pending || active}
                onClick={() => void research.runExperiment(task.id, 'full')}>{t('chat.research.experiment.full')}</button>}
              <span className="text-[var(--td-text-color-secondary)]">{t('chat.research.experiment.manifest', { file: RESEARCH_EXPERIMENT_MANIFEST })}</span>
            </div>}
            {task.experimentIssue && <p role="status" className="break-words py-1">{task.experimentIssue}</p>}
            {task.experiment && <div className="research-experiment-results">
              <p className="research-experiment-timing">{t('chat.research.experiment.timing', {
                ran: task.experiment.steps.filter(step => step.ran).length,
                skipped: task.experiment.steps.filter(step => !step.ran).length,
                seconds: (task.experiment.ms / 1000).toFixed(2),
              })}</p>
              {!!task.experiment.data.length && <ul className="space-y-1" aria-label={t('chat.research.experiment.data')}>
                {task.experiment.data.map(input => <li key={input.id} title={input.version}>
                  {input.id} {input.path} <code>{input.version.slice(0, 12)}</code>
                </li>)}
              </ul>}
              <ul className="research-experiment-steps">
                {task.experiment.steps.map(step => <li key={step.id}>
                  <p title={step.scriptVersion}><strong>{step.id}</strong> {step.script} <code>{step.scriptVersion.slice(0, 12)}</code> {step.ran
                    ? `${(step.ms / 1000).toFixed(2)} s` : t('chat.research.experiment.reused')}</p>
                  {!!Object.keys(step.inputs).length && <p className="text-[var(--td-text-color-secondary)]">{t('chat.research.experiment.inputs')} {Object.keys(step.inputs).join(', ')}</p>}
                  <ul className="pl-3">
                    {step.outputs.map(output => <li key={output.id} title={output.version}>
                      <span>{artifactCitation(output.id)} </span>
                      {localExperiment ? <button type="button" className="underline" onClick={() => void research.downloadArtifact(task.id, output)}>{output.path}</button>
                        : output.path}
                      <code> {output.version.slice(0, 12)}</code>
                    </li>)}
                  </ul>
                </li>)}
              </ul>
            </div>}
            </div>
          </details>}
        {!!waitingItems.length && <ul className="max-h-24 space-y-1 overflow-y-auto" aria-label="待办研究任务">
          {waitingItems.map(item => <li key={item.id} className="flex items-center gap-2 text-[var(--td-text-color-secondary)]">
            <span className="shrink-0">{item.status === 'interrupted' ? '已中断' : item.mode === 'steer' ? '方向修正' : '待执行'}</span>
            <span className="min-w-0 flex-1 truncate" title={item.text}>{item.text}</span>
            <CompactButton theme="default" variant="text" className="shrink-0" aria-label="移除待办研究任务"
              disabled={pending} onClick={() => void research.remove(item.id)}>移除</CompactButton>
          </li>)}
        </ul>}
        </div>
      </details>}
      {task && decision && <DecisionForm key={decision.id} decision={decision} busy={pending || active}
        onAnswer={text => void research.answerDecision(task.id, decision.id, text)} />}
      {error && <p role="alert" className="mt-1 text-[var(--td-error-color)]">{error}</p>}
    </div>
  );
}
