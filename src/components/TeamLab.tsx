import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from '../i18n';
import type { RegisteredAgent, Session } from '../types';
import { dimensions, strategies, checkLabels, researchCriteria, type LabHome, type LabTask, type LabView } from '../../shared/team-lab';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { downloadTeamJSON, teamRequest } from './teamTools';
import researchCases from '../../research/deep-research/cases.json';
import './group-work-settings.css';

const input = 'tc-input min-w-0 w-full';
const line = 'flex flex-wrap items-center gap-2';

const empty = {title:'',task:'',material:'',rubric:''};
const status = { running:'运行中', grading:'待盲评', graded:'已结束', stopped:'已停止', waiting:'等待', done:'已交付', failed:'失败' };

export function TeamLab({ sessions, currentSessionId, agents }: {
  sessions: Session[];
  currentSessionId?: string;
  agents: RegisteredAgent[];
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState(currentSessionId);
  const names = new Map(agents.map(agent => [agent.id, agent.name]));
  const groups = sessions.filter(s => s.kind === 'group' && !s.archivedAt && !s.isLocal);
  const options = groups.map(group => ({
    value: group.id,
    label: group.title.trim() || group.agentIds?.map(id => names.get(id) || id).join(t('contacts.memberSeparator')) || t('chat.groupFallback'),
  }));
  const counts = new Map<string, number>();
  for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
  for (const option of options) {
    if (counts.get(option.label)! > 1) option.label += ' (' + option.value.slice(-6) + ')';
  }
  const active = groups.find(s => s.id === selected);
  return <section data-team-lab>
    <h3 className="tc-section-title">{t('settings.labs.evaluation')}</h3>
    <p className="group-form-hint mb-3">{t('settings.labs.description')}</p>
    <div className="clab-setting-surface">
      {groups.length ? <div className="clab-setting-row">
        <div className="clab-setting-row__text">
          <div className="clab-setting-row__heading">{t('settings.labs.group')}</div>
          <p className="clab-setting-row__hint">{t('settings.labs.scope')}</p>
        </div>
        <div className="min-w-0 flex-[1_1_220px]">
          <EnumSelect label={t('settings.labs.group')} size="field" value={active?.id ?? ''}
            options={active ? options : [{ value:'', label:t('settings.labs.choose'), disabled:true }, ...options]}
            onChange={setSelected} />
        </div>
      </div> : <p className="group-form-hint p-4">{t('settings.labs.empty')}</p>}
      {active && <Lab key={active.id} sessionId={active.id} />}
    </div>
  </section>;
}
function Lab({sessionId}: {sessionId:string}) {
  const path = '/api/team-lab/' + encodeURIComponent(sessionId);
  const [home,setHome] = useState<LabHome>();
  const [samples,setSamples] = useState<LabTask[]>(researchCases.tasks);
  const [task,setTask] = useState<LabTask>(empty);
  const [sample,setSample] = useState('');
  const [choosingMembers,setChoosingMembers] = useState(false);
  const stepTitle = useRef<HTMLParagraphElement>(null);
  const [members,setMembers] = useState(['','']);
  const [models,setModels] = useState<Record<string,string>>({});
  const [agreed,setAgreed] = useState(false);
  const [run,setRun] = useState<LabView>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [deleting,setDeleting] = useState(false);
  const agents = home?.agents.filter(a => a.isolated && a.ready) ?? [];
  const solo = run?.cells.find(c => c.stats?.strategy === 'solo')?.stats?.score;
  const comparable = run?.state === 'graded' && run.cells.every(c => c.state === 'done' && c.stats?.checked);
  useEffect(() => {
    const c = new AbortController();
    teamRequest<LabHome>(path,undefined,c.signal).then(data => {
      setHome(data);
      const ready = data.agents.filter(a => a.isolated && a.ready);
      setMembers(prev => prev[0] ? prev : [ready[0]?.id ?? '',(ready.find(a => a.vendor && a.vendor !== ready[0]?.vendor) ?? ready[1])?.id ?? '']);
    }).catch(e => { if (!c.signal.aborted) setError(e.message); });
    fetch('/benchmarks/clab-v1.json',{signal:c.signal}).then(r => r.json()).then(v => setSamples([...v.tasks, ...researchCases.tasks])).catch(() => {});
    return () => c.abort();
  },[path,run?.state]);
  useEffect(() => {
    if (run?.state !== 'running') return;
    const c = new AbortController();
    const timer = setTimeout(() => {
      teamRequest<LabView>(path+'?id='+run.id,undefined,c.signal).then(setRun).catch(e => { if (!c.signal.aborted) setError(e.message); });
    },1500);
    return () => { clearTimeout(timer); c.abort(); };
  },[open,path,run]);

  async function request(action:string, body:object = {}) {
    setBusy(true); setError(''); setDeleting(false);
    try {
      if (action === 'open') setRun(await teamRequest<LabView>(path+'?id='+(body as {id:string}).id));
      else {
        const data = await teamRequest<LabView>(path,{action,id:run?.id,...body});
        if (action === 'stop') setRun(await teamRequest<LabView>(path+'?id='+run?.id));
        else setRun(data);
      }
      setAgreed(false);
      setChoosingMembers(false);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const criteria = researchCriteria(run?.task.rubric ?? '');
  function grade(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const grades = Object.fromEntries(run!.cells.filter(c => c.state === 'done').map(c => [c.id,{
      ...(criteria.length ? {
        checks:criteria.map((_,i) => form.get(c.id+'-check-'+i) ?? 'unknown'),
        critical:form.has(c.id+'-critical'),
      } : {}),
      marks:dimensions.map((_,i) => Number(form.get(c.id+i))),interventions:Number(form.get(c.id)),
    }]));
    void request('grade',{grades});
  }
  const ready = Object.values(task).every(v => v.trim());
  const sameMember = members[0] && members[0] === members[1];
  const unavailable = home && (agents.length < 2 || home.limits.calls < 4);
  function changeStep(next: boolean) {
    setChoosingMembers(next);
    setAgreed(false);
    setError('');
    requestAnimationFrame(() => {
      stepTitle.current?.focus({preventScroll:true});
      stepTitle.current?.closest('[data-team-lab]')?.scrollIntoView({block:'start'});
    });
  }
  return <div className="border-t border-[var(--tc-edge)] p-4">
    <fieldset className="group-tool-form" disabled={busy}>
      {!home && !error && <p className="group-form-hint">正在读取可用成员…</p>}
      {!run && home && <>
        {(!choosingMembers || unavailable) && home.history.length > 0 && <EnumSelect size="field" label="历史评测" value="" onChange={id => request('open',{id})} options={[
          {value:'',label:'查看历史评测',disabled:true},...home.history.map(h => ({value:h.id,label:h.title + ' / ' + status[h.state] + ' / ' + new Date(h.created).toLocaleString()})),
        ]} />}
        {unavailable ? <div className="space-y-2">
      {agents.length < 2 && <p className="group-form-hint">{agents.length ? '本群仅一名在线成员支持隔离审阅。' : '本群暂无支持隔离审阅的在线成员。'}评测需要两名支持隔离审阅的在线成员，分别使用不同厂商的模型。普通分工不受影响。</p>}
          {home.limits.calls < 4 && <p className="group-form-hint">每组评测至少需要 4 次调用。请在本群「智能体协作 → 高级设置 → 运行预算与调度」检查每轮调用上限。</p>}
        </div> : !choosingMembers ? <>
          <p ref={stepTitle} tabIndex={-1} className="font-medium">评测任务</p>
          <div className="group-form-grid">
            <div className="group-form-field">任务来源
              <EnumSelect size="field" label="任务来源" value={sample} options={[{value:'',label:'自有任务'},...samples.map((s,i) => ({ value:String(i),label:(researchCases.tasks.includes(s) ? '科研样题 / ' : '模拟样题 / ')+s.title }))]}
                onChange={s => { setSample(s); setTask(s === '' ? empty : samples[Number(s)]); }} />
            </div>
            <label className="group-form-field">任务名
              <input className={input} value={task.title} maxLength={100} placeholder="输入评测名称"
                onChange={e => setTask({...task,title:e.target.value})} /></label>
          </div>
          <label className="group-form-field">任务要求
            <textarea className={input} rows={3} value={task.task} maxLength={4000} placeholder="描述要完成的工作和交付要求"
              onChange={e => setTask({...task,task:e.target.value})} /></label>
          <div className="group-form-grid">
            <label className="group-form-field">授权材料
              <textarea className={input} rows={4} value={task.material} maxLength={18000} placeholder="仅填写允许发送给模型的材料"
                onChange={e => setTask({...task,material:e.target.value})} /></label>
            <label className="group-form-field">盲评参考（仅评分人可见）
              <textarea className={input} rows={4} value={task.rubric} maxLength={3000} placeholder="填写评分标准或参考答案"
                onChange={e => setTask({...task,rubric:e.target.value})} /></label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="group-form-hint">{ready ? '下一步确认模型和费用' : '请填写全部四项，或选用模拟样题'}</span>
            <button type="button" className="tc-btn-brand" disabled={!ready || agents.length < 2}
              onClick={() => changeStep(true)}>选择成员</button>
          </div>
        </> : <>
          <div>
            <p ref={stepTitle} tabIndex={-1} className="font-medium">{task.title}</p>
            <p className="group-form-hint">请选择两家不同厂商的模型。四组分别由单个助手、同厂商团队、跨厂商团队和带独立验收的跨厂商团队完成。</p>
          </div>
          {members.map((id,i) => <div key={i} className="group-form-grid">
            <div className="group-form-field">{i ? '对照成员' : '主成员'}
              <EnumSelect size="field" label={i ? '对照成员' : '主成员'} value={id} options={agents.map(a => ({value:a.id,label:a.name}))}
                onChange={v => { setMembers(i ? [members[0],v] : [v,members[1]]); setAgreed(false); }} />
            </div>
            <label className="group-form-field">模型 ID<input className={input} value={models[id] ?? agents.find(a => a.id === id)?.model ?? ''} placeholder="填写实际可用的模型 ID"
              onChange={e => { setModels({...models,[id]:e.target.value}); setAgreed(false); }} /></label>
          </div>)}
          <p className="group-form-hint group-form-section">四组最多调用 11 次。每组最多调用 {home.limits.calls} 次，费用{home.limits.usd == null ? '未设上限' : '上限为 '+home.limits.usd+' 美元'}，Token {home.limits.tokens == null ? '未设上限' : '上限为 '+home.limits.tokens.toLocaleString()}。</p>
          {sameMember && <p role="alert">请选择两名不同的成员。</p>}
          <label className="group-form-check"><input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} />确认可向所选模型发送任务、材料和当前模板，并承担调用费用</label>
          <div className="flex flex-wrap justify-between gap-2">
            <button type="button" className="tc-btn-secondary" onClick={() => changeStep(false)}>上一步</button>
            <button type="button" className="tc-btn-brand" disabled={!agreed || agents.length < 2 || !members[0] || !members[1] || !!sameMember || !ready}
              onClick={() => request('start',{ task,primary:members[0],peer:members[1],models,confirm:true })}>开始四组评测</button>
          </div>
        </>}
      </>}
      {run && <>
        <strong>{run.task.title} / {status[run.state]}</strong>
        {run.templateName && <p>共用模板为 {run.templateName}</p>}
        <SettingDisclosure label="查看原任务与材料"><p className="whitespace-pre-wrap">{run.task.task + '\n' + run.task.material}</p></SettingDisclosure>
        <p>评分参考为{run.task.rubric}</p>
        {run.state === 'grading' && <p>每项 0 至 5 分，等权折算到百分制。请根据交付物评分。</p>}
        {run.state === 'graded' && !comparable && <p>有成员未交付或实际模型厂商未经确认，本次不计算组间分差。</p>}
        <form key={run.id} onSubmit={grade} className="space-y-3">
          {run.cells.map(({id,state,answer,stats,error},index) =>
            <div key={id} className="space-y-2">
              <strong>{stats ? strategies[stats.strategy] : '成果 '+String.fromCharCode(65+index)} / {status[state]}</strong>
              {error && <p>{error}</p>}
              {answer && <p className="max-h-64 overflow-auto whitespace-pre-wrap">{answer}</p>}
              {!!criteria.length && state === 'done' && (run.state === 'grading' || stats?.checks) &&
                <div className="space-y-2">
                  {criteria.map((point,i) => <div key={i}>
                    <p>{point}</p>
                    {stats?.checks ? <strong>{checkLabels[stats.checks[i]]}</strong> :
                      <div className={line} role="radiogroup" aria-label={point}>
                        {Object.entries(checkLabels).map(([value,label]) => <label key={value} className={line}>
                          <input type="radio" name={id+'-check-'+i} value={value} defaultChecked={value==='unknown'} />{label}
                        </label>)}
                      </div>}
                  </div>)}
                  {stats?.checks ? <p>通过 {stats.checks.filter(s => s==='pass').length}/{criteria.length}
                    {stats.critical && '，出现严重错误'}</p> :
                    <label className={line}><input type="checkbox" name={id+'-critical'} />出现严重错误，单独记录</label>}
                </div>}
              {run.state === 'grading' && state === 'done' && <div className="group-form-grid">
                {dimensions.map((d,i) => <label key={d} className="group-form-field">{d}<input required name={id+i} type="number" min={0} max={5} className={input} /></label>)}
                <label className="group-form-field">人工干预次数<input required name={id} type="number" min={0} max={999} defaultValue={0} className={input} /></label>
              </div>}
              {stats && <>
                {stats.score !== undefined && <p>总分 {stats.score}，分项 {stats.marks?.join(' / ')}，人工干预 {stats.interventions} 次
                  {comparable && stats.strategy !== 'solo' && solo !== undefined && '，相对单 Agent 分差 '+(stats.score-solo)}</p>}
                <p>{stats.calls} 次调用，{(stats.elapsedMs/1000).toFixed(1)} 秒，Token {stats.tokens ?? '未报告'}，USD {stats.usd ?? '未报告'}</p>
                <p>{stats.models.join(' / ')}</p>
                {stats.reviewReason && <p>独立验收{stats.accepted ? '通过' : '未通过'}，{stats.reviewReason}</p>}
              </>}
            </div>)}
          {run.state === 'grading' && <button type="submit" className="tc-btn-brand">确认评分并揭晓</button>}
        </form>
        <div className={line}>
          {run.state === 'running' ? <button className="tc-btn-secondary" type="button" onClick={() => request('stop')}>停止评测</button> : <>
            {run.state === 'graded' && <button className="tc-btn-secondary" type="button" onClick={() => downloadTeamJSON('clab-scores.json',{
              created:run.created,template:run.templateName,limits:run.limits,dimensions,comparable,cells:run.cells.map(c => ({state:c.state,stats:{...c.stats,reviewReason:undefined}})),
            })}>导出匿名统计</button>}
            <button className="tc-btn-secondary" type="button" onClick={() => deleting ? request('delete') : setDeleting(true)}>{deleting ? '确认删除评测' : '删除评测'}</button>
          </>}
          <button className="tc-btn-secondary" type="button" onClick={() => {setRun(undefined);setDeleting(false);setError('');}}>返回列表</button>
        </div>
      </>}
      {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
    </fieldset>
  </div>;
}
