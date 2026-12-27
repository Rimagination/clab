import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { permissionLevels, type AssistantPolicy, type AssistantRoutingView } from '../../shared/assistant-routing';
import { PERMISSION_MODE_LABEL } from '../../shared/scenarios';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';

const path='/api/assistant/routing';
const english = { plan:'Read only', default:'Default', acceptEdits:'Auto edit', bypassPermissions:'Full access' };
const reasons:Record<string,string> = { chat:'对话',code:'编程',write:'写作',image:'图像',tools:'工具',search:'搜索',
  control:'协作',unknown:'额度未知',delegate:'委派',fixed:'主控',review:'复盘',planning:'规划' };

export function AssistantRouting({ revision, recovery = false }: {revision:number; recovery?:boolean}) {
  const en=useTranslation().locale==='en';
  const [open,setOpen]=useState(false);
  const [view,setView]=useState<AssistantRoutingView>();
  const [draft,setDraft]=useState<AssistantPolicy>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [all,setAll]=useState(false);
  const [saved,setSaved]=useState(false);
  useEffect(()=>{
    if (recovery && !open) return;
    const c=new AbortController();
    if (open) { setDraft(undefined); setError(''); setSaved(false); setAll(false); }
    api.get(path,{signal:c.signal,cache:'no-store'}).then(async r=>{
      if (!r.ok) throw new Error();
      const next:AssistantRoutingView=await r.json();
      if (!c.signal.aborted) {setView(next); if (open) setDraft(next.policy);}
    }).catch(()=>{if(!c.signal.aborted) setError(en?'Settings unavailable':'暂时无法读取授权设置');});
    return ()=>c.abort();
  },[open,open?0:revision,en,recovery]);
  async function submit(refresh=false) {
    if (busy || !draft) return;
    setBusy(true);setError('');setSaved(false);
    try {
      const res=refresh ? await api.get(path+'?refresh=1',{cache:'no-store'})
        : await api.put(path,{headers:{'Content-Type':'application/json'},body:JSON.stringify(draft)});
      const result=await res.json();
      if (!res.ok) throw new Error(result.error);
      setView(result);
      if (!refresh) {setDraft(result.policy);setSaved(true);}
    } catch (e) {setError((e as Error).message);}
    finally {setBusy(false);}
  }
  const patch=(v:Partial<AssistantPolicy>)=>{setSaved(false);setDraft(current=>current && {...current,...v});};
  const label=en?'Usage & access':'用量与授权';
  const modes=en?english:PERMISSION_MODE_LABEL;
  const name=(id:string)=>view?.agents.find(a=>a.id===id)?.name ?? id;
  const toggle=(key:'auto'|'delegate'|'allowUnknown'|'allowApi',text:string)=><label className="flex items-center gap-2 text-body">
    <input type="checkbox" checked={!!draft?.[key]} disabled={busy} onChange={e=>patch({[key]:e.target.checked})}/>{text}</label>;
  const numberField=(text:string,value:number,onChange:(v:number)=>void,max=10000)=>
    <input className="tc-input w-20 max-w-full text-right tabular-nums" type="number" aria-label={text} min={0}
      max={max} step={1} disabled={busy} value={value || ''} placeholder="0" onChange={e=>onChange(Number(e.target.value))}/>;
  const arranged=view?.agents.filter(a=>all||a.ready||draft?.agents.includes(a.id)||a.id===view.fixed||a.used)
    .sort((a,b)=>Number(b.id===view.fixed)-Number(a.id===view.fixed)||Number(b.ready)-Number(a.ready));
  return <>
    <CompactButton variant={recovery ? 'outline' : 'text'} aria-label={label} title={label} onClick={()=>setOpen(true)}>
      <span className="inline-flex items-center gap-1.5"><Gauge aria-hidden="true" /><span className="assistant-access-label">{label}</span></span>
    </CompactButton>
    {open && <FeatureDialog title={label} width={720} height={660} anchor="data-assistant-routing"
      subtitle={view && (en?`Controller: ${name(view.fixed)} / ${modes[view.mode]}`:`主控为 ${name(view.fixed)}，当前为${modes[view.mode]}`)}
      onClose={()=>!busy && setOpen(false)}>
      <div className="clab-feature-body flex-1 space-y-3">
        {view && draft && <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {toggle('auto',en?'Automatically choose an executor':'按任务、能力和剩余额度自动分派')}
            <span className="text-secondary">{en?`Today ${view.used} calls`:`今日共调用 ${view.used} 次`}</span>
          </div>
          <p className="tc-hint">{en?'Switch the controller in the composer. Follow-ups and handoffs stay with the controller. Mention an agent with @ to assign a separate task.':
            '在输入框切换主控。简短追问和交给助理的问题由主控接收。独立任务可自动分派，也可用 @成员名 指定执行者。'}</p>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {toggle('delegate',en?'Allow delegation':'允许委派')}
            {toggle('allowUnknown',en?'Allow unknown quota':'允许额度未知的成员')}
            {toggle('allowApi',en?'Allow direct and shared APIs':'允许直连和共享 API')}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-secondary">
            <label className="flex items-center gap-1">{en?'Daily calls':'每日总次数'}
              {numberField(en?'Daily calls':'每日总次数',draft.daily,daily=>patch({daily}))}</label>
            <label className="flex items-center gap-1">{en?'Keep':'保留额度'}
              {numberField(en?'Keep':'保留额度',draft.reserve,reserve=>patch({reserve}),100)}%</label>
          </div>
          <p className="tc-hint">{en?'All agents follow the permission mode in the composer. Auto-routing skips agents that cannot enforce it. Zero calls means unlimited. Calls include failed attempts, delegation and review.':
            '所有成员跟随输入框的权限模式。自动分派会跳过不支持该模式的成员。调用次数填 0 表示不限，按本机自然日统计，包含委派、复盘和失败尝试。原生客户端内部请求由服务商计量。'}</p>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tc-divider)] pt-2">
            <strong className="text-body font-medium">{en?'Authorized agents':'允许自动调用的成员'}</strong>
            <CompactButton variant="outline" disabled={busy} onClick={()=>void submit(true)}>{en?'Refresh quota':'刷新额度'}</CompactButton>
          </div>
          <div className="space-y-1">
            <div className="flex gap-2 text-caption">
              <span className="min-w-0 flex-1">{en?'Agent / supported modes':'成员和可执行权限'}</span>
              <span className="w-16 text-right">{en?'Left':'剩余'}</span>
              <span className="w-10 text-right">{en?'Used':'今日'}</span>
              <span className="w-20 text-right">{en?'Cap':'每日上限'}</span>
            </div>
            {arranged?.map(a=>{
              const selected=draft.agents.includes(a.id);
              const reason=!a.ready?(en?'Not ready':'未就绪'):a.api&&!draft.allowApi?(en?'API off':'API 已关闭'):
                !a.modes.includes(view.mode)?(en?'Unsupported mode':'不支持当前权限'):'';
              return <div key={a.id} data-route-agent={a.id} className="flex items-center gap-2 border-t border-[var(--tc-divider)] py-1 text-secondary">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <input type="checkbox" checked={selected} disabled={busy||(!selected&&a.api&&!draft.allowApi)}
                    onChange={()=>patch({agents:selected?draft.agents.filter(id=>id!==a.id):[...draft.agents,a.id]})}/>
                  <span className="min-w-0 break-words">{a.name}{a.api?' (API)':''}
                    <span className="block text-caption">{a.modes.map(m=>modes[m]).join(' / ')}</span>
                    {!!reason && <span className="block text-caption">{reason}</span>}
                  </span>
                </label>
                <span className="w-16 text-right tabular-nums">{a.remaining==null?(en?'Unknown':'未知'):Math.floor(a.remaining)+'%'}</span>
                <span className="w-10 text-right tabular-nums">{a.used}</span>
                <div className="w-20">{numberField(a.name+(en?' daily limit':'每日上限'),draft.limits[a.id]??0,
                  n=>patch({limits:{...draft.limits,[a.id]:n}}))}</div>
              </div>;
            })}
            <CompactButton variant="text" onClick={()=>setAll(!all)}>{all?(en?'Show fewer':'收起未就绪成员'):(en?'All agents':'查看全部成员')}</CompactButton>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--tc-divider)] pt-2 text-body">
            {en?'Private review':'独立复盘通道'}
            <EnumSelect size="compact" label={en?'Private review':'独立复盘通道'} value={draft.reviewAgent}
              options={view.agents.filter(a=>a.isolated&&(a.id==='codex'||draft.allowApi||a.id===draft.reviewAgent))
                .map(a=>({value:a.id,label:a.name}))} onChange={reviewAgent=>patch({reviewAgent})}/>
          </div>
          <p className="tc-hint">{en?'When enabled, sends redacted chat excerpts only to the selected reviewer. One attempt per day, 6,000 input characters maximum.':
            '开启复盘后，仅向此通道发送脱敏对话片段。每天最多 1 次，完整输入最多 6,000 字符。此授权独立于上方成员勾选。'}</p>
          {view.recent.length>0 && <div className="space-y-1 border-t border-[var(--tc-divider)] pt-2 text-secondary">
            <div className="font-medium">{en?'Recent tasks':'最近任务与选择依据'}</div>
            {view.recent.map(r=><div key={r.task} className="flex flex-wrap gap-x-3">
              <span>{new Date(r.at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</span>
              <span>{r.agent.split(',').map(name).join(' / ')}</span>
              <span>{r.reason.split(' ').map(k=>permissionLevels.includes(k as keyof typeof modes) ? modes[k as keyof typeof modes] : en?k:reasons[k]||k).join(' ')}</span>
              <span>{r.calls}{en?' calls':' 次'}{r.tokens!=null?' / '+r.tokens.toLocaleString()+' tokens':''}</span>
            </div>)}
          </div>}
        </>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--tc-divider)] px-4 py-2">
        {error && <span role="alert" className="mr-auto text-secondary text-[var(--td-error-color)]">{error}</span>}
        {saved && <span role="status" className="mr-auto text-secondary">{en?'Saved':'已保存，下次调用生效'}</span>}
        <CompactButton variant="outline" disabled={busy} onClick={()=>setOpen(false)}>{en?'Close':'关闭'}</CompactButton>
        <CompactButton theme="primary" disabled={busy||!draft} onClick={()=>void submit()}>{en?'Save':'保存设置'}</CompactButton>
      </div>
    </FeatureDialog>}
  </>;
}
