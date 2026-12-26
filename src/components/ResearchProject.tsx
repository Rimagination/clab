import { useEffect, useRef, useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import type { ResearchProjectTask, ResearchProjectView } from '../../shared/research-project';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { ClaimLedger, EvidenceList, ExperimentView, ProjectDelivery, type ResearchContext } from './ResearchProjectTrace';
import './research-project.css';

type Page = 'plan' | 'claims' | 'sources' | 'experiment' | 'report';

export function ResearchProject({ sessionId }: { sessionId: string }) {
  return <Project key={sessionId} sessionId={sessionId} />;
}

function Project({ sessionId }: { sessionId: string }) {
  const en = useTranslation().locale === 'en';
  const path = '/api/research/' + encodeURIComponent(sessionId);
  const [data, setData] = useState<ResearchProjectView>();
  const [target, setTarget] = useState('');
  const [page, setPage] = useState<Page>('plan');
  const [epoch, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [draft, setDraft] = useState('');
  const composer = useRef<HTMLTextAreaElement>(null);
  const running = useRef(false);
  const mounted = useRef(true);
  const task = data?.task;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const response = await api.get(path + '/project' + (target ? '?taskId=' + encodeURIComponent(target) : ''), {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const view = await response.json() as ResearchProjectView;
        if (controller.signal.aborted || running.current || view.sessionId !== sessionId) return;
        setData(view);
        if (view.active || (view.queueLength && !view.paused)) timer = setTimeout(update, 4500);
      } catch {
        if (!controller.signal.aborted) setFailure(en ? 'Could not load the local research project.' : '请在原主机打开研究项目，或刷新后重试。');
      }
    }
    void update();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, sessionId, target, epoch, en]);

  function reload() { setFailure(''); refresh(old => old + 1); }
  async function post(suffix: string, body: object = {}) {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setFailure('');
    try {
      const response = await api.post(path + suffix, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || (en ? 'Action failed.' : '操作失败。'));
      if (suffix.includes('/decision/')) window.dispatchEvent(new Event('clab:attention-changed'));
      return true;
    } catch (error) {
      if (mounted.current) setFailure((error as Error).message);
      return false;
    } finally {
      running.current = false;
      if (mounted.current) { setBusy(false); refresh(old => old + 1); }
    }
  }

  function followUp(question: string) {
    setDraft(old => (old.trim() ? old.trim() + '\n\n' : '') + question);
    requestAnimationFrame(() => composer.current?.focus());
  }
  const context: ResearchContext | undefined = task && {
    en, path, task, post, busy, followUp, taskPath: '/task/' + encodeURIComponent(task.id),
  };
  const pages: [Page, string][] = [
    ['plan', en ? 'Plan & team' : '问题与分工'],
    ['claims', en ? 'Claims' : '逐条复核'],
    ['sources', en ? 'Sources' : '证据清单'],
    ['experiment', en ? 'Analysis' : '实验与图表'],
    ['report', en ? 'Report & export' : '报告与交付'],
  ];
  const linked = task?.claims.filter(claim => claim.state === 'linked').length ?? 0;
  const disputed = task?.claims.filter(claim => claim.review?.verdict === 'disputed').length ?? 0;
  const status = en ? { running: 'Running', complete: 'Complete', partial: 'Partial', interrupted: 'Interrupted' } :
    { running: '进行中', complete: '已完成', partial: '待继续', interrupted: '已中断' };

  return <section className="research-project" aria-label={en ? 'Research project' : '研究项目'} data-research-project>
    <div className="rp-row">
      {task && data && <div className="rp-choose">
        <EnumSelect label={en ? 'Research question' : '研究问题'} size="field" align="start" value={task.id}
          options={data.tasks.map(item => ({ value: item.id, label: item.goal.slice(0, 100),
            hint: new Date(item.createdAt).toLocaleString() + '  ' + status[item.status] }))}
          showHints disabled={busy} onChange={id => {
            setData(undefined); setTarget(id === data.tasks[0]?.id ? '' : id); setPage('plan'); reload();
          }} />
      </div>}
      <button type="button" className="tc-icon-btn size-8" aria-label={en ? 'Refresh' : '刷新项目'}
        title={en ? 'Refresh' : '刷新项目'} onClick={reload} disabled={busy}><RefreshCw size={16} aria-hidden="true" /></button>
    </div>
    {failure && <p role="alert" className="rp-warning">{failure}</p>}
    {!data && !failure && <p role="status">{en ? 'Loading project…' : '正在读取研究项目…'}</p>}
    {data && <>
      {data.queueLength > 0 && <p role="status" className="rp-muted">{en ? 'Research queue' : '研究队列'} {data.queueLength}
        {data.paused ? (en ? '  Paused' : '  已暂停') : data.active ? (en ? '  Running' : '  执行中') : ''}</p>}
      {!task && <p>{en ? 'Start with a question. Sources and reviews work without a numerical experiment.' :
        '从研究问题开始。定性分析和文献研究可直接整理证据、复核和交付，无需配置实验。'}</p>}
      {task && context && <div className="rp-stack" key={task.id}>
        <header className="rp-stack">
          <h3 className="font-semibold">{task.goal}</h3>
          <p className="rp-muted">{status[task.status]}　{task.current ? '' : en ? 'Historical task  ' : '历史任务　'}
            {en ? 'Sources' : '来源'} {task.sources.length}　{en ? 'Linked statements' : '关联证据'} {linked}/{task.claims.length}　
            {en ? 'Disputed' : '有异议'} {disputed}</p>
        </header>
        <div className="rp-row" role="group" aria-label={en ? 'Project sections' : '项目分区'}>
          {pages.map(([value, title]) => <button key={value} type="button" aria-pressed={page === value}
            className="rp-tab" onClick={() => setPage(value)}>{title}</button>)}
        </div>
        {page === 'plan' && <Plan {...context} />}
        {page === 'claims' && <ClaimLedger {...context} />}
        {page === 'sources' && <EvidenceList {...context} />}
        {page === 'experiment' && <ExperimentView {...context} />}
        {page === 'report' && <ProjectDelivery {...context} />}
        {task.current && <CurrentActions {...context} active={data.active} paused={data.paused} />}
      </div>}
      <div className="rp-stack rp-footer">
        <label className="font-medium" htmlFor="rp-question">{task || data.queueLength ?
          (en ? 'New question or follow-up' : '新问题或补查') : en ? 'Research question' : '研究问题'}</label>
        <textarea ref={composer} id="rp-question" rows={3} value={draft} onChange={e => setDraft(e.currentTarget.value)}
          maxLength={20000} disabled={busy} placeholder={en ? 'Describe the question, scope, evidence needed and review criteria.' :
            '写下问题、范围、材料要求和判断标准。'} />
        <div className="rp-row">
          <button type="button" className="tc-btn-brand" disabled={!draft.trim() || busy || draft.length > 20000}
            onClick={async () => {
              if (await post('/follow-up', { text: draft.trim(), mode: 'queue' })) {
                setDraft(''); setTarget(''); setPage('plan');
              }
            }}>{en ? 'Queue research' : '加入研究队列'}</button>
          <span className="rp-muted">{en ? 'Starts a separate task.' : '作为独立任务执行，保留原记录。'}</span>
        </div>
      </div>
    </>}
  </section>;
}

function CurrentActions({ en, task, post, busy, active, paused, taskPath }: ResearchContext & { active: boolean; paused: boolean }) {
  const decision = task.decisions?.find(d => !d.answer);
  const [answer, setAnswer] = useState('');
  const experiment = task.experimentPending;
  if (decision) return <div className="rp-box rp-stack">
    <strong>{decision.question}</strong><p>{decision.reason}</p>
    <div className="rp-row">{decision.options.map((option, i) =>
      <CompactButton key={i} variant="outline" onClick={() => setAnswer(option)}>{option}</CompactButton>)}</div>
    <textarea rows={2} value={answer} maxLength={1000} aria-label={en ? 'Decision' : '研究决策'} onChange={e => setAnswer(e.target.value)} />
    <button type="button" className="tc-btn-brand" disabled={busy || active || !answer.trim()} onClick={async () => {
      if (await post(taskPath + '/decision/' + encodeURIComponent(decision.id), { text: answer })) setAnswer('');
    }}>{en ? 'Answer & continue' : '答复并继续'}</button>
  </div>;
  if (active) return <div><CompactButton tag="button" variant="outline" disabled={busy} onClick={() => void post('/stop')}>
    {en ? 'Stop research' : '停止研究'}</CompactButton></div>;
  if (experiment && !experiment.reviewing) return <p className="rp-muted">{en ? 'Check the pending analysis under Analysis.' :
    '实验尚未完成，请在「实验与图表」核对脚本后续跑。'}</p>;
  if (task.canContinue || paused) return <div>
    <CompactButton tag="button" variant="outline" disabled={busy} onClick={() => void post(task.canContinue ? taskPath + '/continue' : '/resume')}>
      {task.canContinue ? (en ? 'Continue research & review' : '继续研究与复核') : en ? 'Resume queue' : '恢复队列'}
    </CompactButton>
  </div>;
  return null;
}

function Plan({ en, task, followUp }: ResearchContext) {
  const roles: [keyof NonNullable<ResearchProjectTask['assignments']>, string][] = [
    ['plan', en ? 'Plan' : '规划'], ['search', en ? 'Search' : '检索'],
    ['review', en ? 'Review' : '复核'], ['report', en ? 'Write' : '撰写'],
  ];
  return <>
    <section className="rp-stack">
      <h4 className="font-semibold">{en ? 'Recorded assignments' : '本任务的分工记录'}</h4>
      <div className="rp-grid">{roles.map(([key, title]) => {
        const member = task.assignments?.[key] ?? task.teamProfile?.roles[key];
        const model = member === 'codex' || member === 'gemini' ? task.teamProfile?.models[member] : undefined;
        return <div className="rp-box" key={key}><p className="rp-muted">{title}</p>
          <p>{member || (en ? 'Not recorded' : '未记录')}{model && '  ' + model}</p></div>;
      })}</div>
      {task.controllerAgentId && <p className="rp-muted">{en ? 'Coordinator' : '主控'} {task.controllerAgentId}</p>}
      {task.plan.map((p, index) => <div key={index}><strong>{p.agentId}</strong>　{p.subtask}
        {p.acceptance && <p className="rp-muted">{p.acceptance}</p>}</div>)}
    </section>
    <section className="rp-stack">
      <h4 className="font-semibold">{en ? 'Search paths and evidence gaps' : '检索方向与证据缺口'}</h4>
      {!task.lanes.length && <p className="rp-muted">{en ? 'No evidence collected yet.' : '尚未收集证据。'}</p>}
      {task.lanes.map((lane, i) => <article className="rp-box rp-stack" key={i}>
        <p><strong>{lane.agentId}</strong>　{lane.scope}</p>
        <p className="rp-muted">{lane.followUp && (en ? 'Follow-up  ' : '补查　')}
          {lane.failed ? (en ? 'Failed' : '执行失败') : lane.sourceIds.join(', ') || (en ? 'No source' : '暂无来源')}</p>
        {lane.gaps && <p>{lane.gaps}</p>}
        {(lane.failed || lane.gaps || !lane.sourceIds.length) && <div>
          <CompactButton variant="outline" onClick={() => followUp([task.goal, lane.scope, lane.gaps].filter(Boolean).join('\n'))}>
            {en ? 'Draft follow-up' : '拟定补查问题'}</CompactButton></div>}
      </article>)}
      {task.assessment && <div className="rp-box"><strong>{en ? 'Evidence review' : '证据复核'}</strong>
        <p>{task.assessment.assessment}</p><p>{task.assessment.reason}</p><p>{task.assessment.followUp}</p></div>}
      {task.decisions?.filter(d => d.answer).map(d => <details key={d.id}><summary><ChevronRight size={14} />{d.question}</summary>
        <p>{d.answer?.text}</p></details>)}
    </section>
  </>;
}
