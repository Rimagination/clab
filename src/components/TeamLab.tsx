import { useEffect, useState, type FormEvent } from 'react';
import { ChartNoAxesColumn } from 'lucide-react';
import { dimensions, strategies, type LabHome, type LabTask, type LabView } from '../../shared/team-lab';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { downloadTeamJSON, teamRequest } from './teamTools';

const input = 'tc-input min-w-0 w-full';
const line = 'flex flex-wrap items-center gap-2';
const empty = {title:'',task:'',material:'',rubric:''};
const status = { running:'运行中', grading:'待盲评', graded:'已结束', stopped:'已停止', waiting:'等待', done:'已交付', failed:'失败' };

export function TeamLab({sessionId}: {sessionId:string}) {
  return <Lab key={sessionId} sessionId={sessionId} />;
}
function Lab({sessionId}: {sessionId:string}) {
  const path = '/api/team-lab/' + encodeURIComponent(sessionId);
  const [open,setOpen] = useState(false);
  const [home,setHome] = useState<LabHome>();
  const [samples,setSamples] = useState<LabTask[]>([]);
  const [task,setTask] = useState<LabTask>(empty);
  const [sample,setSample] = useState('');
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
    if (!open) return;
    const c = new AbortController();
    teamRequest<LabHome>(path,undefined,c.signal).then(data => {
      setHome(data);
      const ready = data.agents.filter(a => a.isolated && a.ready);
      setMembers(prev => prev[0] ? prev : [ready[0]?.id ?? '',(ready.find(a => a.vendor && a.vendor !== ready[0]?.vendor) ?? ready[1])?.id ?? '']);
    }).catch(e => { if (!c.signal.aborted) setError(e.message); });
    fetch('/benchmarks/clab-v1.json',{signal:c.signal}).then(r => r.json()).then(v => setSamples(v.tasks)).catch(() => {});
    return () => c.abort();
  },[open,path,run?.state]);
  useEffect(() => {
    if (!open || run?.state !== 'running') return;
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
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function grade(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const grades = Object.fromEntries(run!.cells.filter(c => c.state === 'done').map(c => [c.id,{
      marks:dimensions.map((_,i) => Number(form.get(c.id+i))),interventions:Number(form.get(c.id)),
    }]));
    void request('grade',{grades});
  }
  return <SettingDisclosure label="真实任务评测" icon={ChartNoAxesColumn} className="clab-setting-surface"
    onToggle={e => setOpen(e.currentTarget.open)}>
    <fieldset className="min-w-0 space-y-3 break-words text-secondary" disabled={busy}>
      {!run && home && <>
        {home.history.length > 0 && <EnumSelect size="field" label="历史评测" value="" onChange={id => request('open',{id})} options={[
          {value:'',label:'查看历史评测',disabled:true},...home.history.map(h => ({value:h.id,label:h.title + ' / ' + status[h.state] + ' / ' + new Date(h.created).toLocaleString()})),
        ]} />}
        <p>同一任务分别交给单 Agent、同厂商、跨厂商和跨厂商加独立验收四组。结果打乱顺序，评分后显示策略与用量。</p>
        <EnumSelect size="field" label="任务来源" value={sample} options={[{value:'',label:'自有任务'},...samples.map((s,i) => ({ value:String(i),label:'模拟样题 / '+s.title }))]}
          onChange={s => { setSample(s); setTask(s === '' ? empty : samples[Number(s)]); setAgreed(false); }} />
        {([['title','任务名',100],['task','任务要求',4000],['material','授权材料',18000],['rubric','盲评参考，仅评分人可见',3000]] as const).map(([key,label,max]) =>
          <label key={key} className="block">{label}<textarea className={input} rows={key === 'title' ? 1 : 3} value={task[key]} maxLength={max}
            onChange={e => { setTask({...task,[key]:e.target.value}); setAgreed(false); }} /></label>)}
        {agents.length < 2 ? <p>请先在群内添加两家不同厂商、支持隔离审阅的就绪成员。</p> :
          members.map((id,i) => <div key={i} className="space-y-1">
            <EnumSelect size="field" label={i ? '对照成员' : '主成员'} value={id} options={agents.map(a => ({value:a.id,label:(i?'对照成员 ':'主成员 ')+a.name}))}
              onChange={v => { setMembers(i ? [members[0],v] : [v,members[1]]); setAgreed(false); }} />
            <label className="block">模型 ID<input className={input} value={models[id] ?? agents.find(a => a.id === id)?.model ?? ''} placeholder="填写实际可用的模型 ID"
              onChange={e => { setModels({...models,[id]:e.target.value}); setAgreed(false); }} /></label>
          </div>)}
        <p>每组上限为 {home.limits.calls} 次调用，费用 {home.limits.usd ?? '未设上限'} USD，Token {home.limits.tokens ?? '未设上限'}。四组共最多调用 11 次。</p>
        <label className={line}><input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} />确认可向所选模型发送任务、材料和当前模板，并承担调用费用</label>
        <button type="button" className="tc-btn-brand" disabled={!agreed || agents.length < 2 || !members[1] || members[0] === members[1] || Object.values(task).some(v => !v.trim())}
          onClick={() => request('start',{ task,primary:members[0],peer:members[1],models,confirm:true })}>开始四组评测</button>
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
              {run.state === 'grading' && state === 'done' && <div className="grid grid-cols-2 gap-2">
                {dimensions.map((d,i) => <label key={d}>{d}<input required name={id+i} type="number" min={0} max={5} className={input} /></label>)}
                <label>人工干预次数<input required name={id} type="number" min={0} max={999} defaultValue={0} className={input} /></label>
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
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </SettingDisclosure>;
}
