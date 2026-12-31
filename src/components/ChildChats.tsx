import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpLeft, ChevronRight, GitBranch, LockKeyhole, Pin, PinOff, RotateCw } from 'lucide-react';
import { api } from '../api';
import { playSound } from '../sounds';
import { useTranslation } from '../i18n';
import { AnswerMarkdown } from './AnswerMarkdown';
import { CompactButton } from './CompactButton';
import { ConversationHoverRow } from './ConversationHoverRow';
import type { ConversationMenuTrigger } from './ConversationActions';
import { useForegroundWindow, type UnreadReply } from '../hooks/useBackgroundTasks';
import { setManuallyUnread } from '../sessionFlags';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';
import { childAttention, type ChildNode, type ChildDetail } from '../../shared/child-chats';
import { retryableTask, type AssistantTaskAction } from '../../shared/assistant-tasks';
import { readSseStream } from '../../shared/sse-parse';
import type { Session } from '../types';

const endpoint = '/api/child-chats';
const expandedChatsPreference = 'clab:expanded-child-chats:1';
const json = (value: unknown) => ({headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
async function result(response: Response) {
  const body = await response.json().catch(()=>null);
  if (!response.ok || !body) throw new Error(body?.error || '子对话已变更，请刷新');
  return body;
}
export const childStatusLabel = (n:ChildNode,en:boolean) => {
  if (n.changed) return en?'New delivery':'新交付待同步';
  const key = n.waiting || n.status;
  return (en ? {
    running:'Running',starting:'Starting',waiting:'Waiting',idle:'Idle',finished:'Done',failed:'Failed',
    paused:'Paused',unanswered:'No reply',interrupted:'Interrupted',stopped:'Stopped',pending:'Review revision',
    stale:'Update needed',approval:'Needs approval',question:'Question',
  } : {
    running:'执行中',starting:'正在启动',waiting:'等待前置任务',idle:'未开始',finished:'已完成',failed:'失败',
    paused:'已暂停',unanswered:'暂无回复',interrupted:'中断',stopped:'已停止',pending:'修订待采用',
    stale:'需更新',approval:'待审批',question:'待答复',
  })[key];
};
export function useChildChats(sessions:Session[], current:string|null, running:string[]) {
  const [nodes,setNodes] = useState<ChildNode[]>([]);
  const [selected,open] = useState('');
  const [expanded,setExpanded] = useState<Set<string>>(()=>{
    try { return new Set(JSON.parse(localStorage.getItem(expandedChatsPreference) || '[]')); } catch { return new Set(); }
  });
  const [offline,setOffline] = useState(false);
  const read = useRef<AbortController>();
  const refresh = useCallback(async()=>{
    read.current?.abort();
    const request = new AbortController();
    read.current = request;
    try {
      const data = await result(await api.get(endpoint,{cache:'no-store',signal:request.signal}));
      if (!request.signal.aborted && Array.isArray(data.nodes)) {
        setNodes(prev=>JSON.stringify(prev)===JSON.stringify(data.nodes)?prev:data.nodes);
        setOffline(false);
      }
    } catch { if (!request.signal.aborted) setOffline(true); }
  },[]);
  const active = !!selected || !!running.length || nodes.some(n=>n.status==='running' || n.status==='starting');
  const last = sessions.find(s=>s.id===current)?.messages.at(-1)?.id;
  useEffect(()=>{
    const load = () => { if (!document.hidden) void refresh(); };
    load();
    const timer = window.setInterval(load,active?2400:10000);
    document.addEventListener('visibilitychange',load);
    return ()=>{ clearInterval(timer); read.current?.abort(); document.removeEventListener('visibilitychange',load); };
  },[refresh,current,last,active,sessions.length]);
  const graph = useMemo(()=>{
    const byId = new Map(nodes.map(n=>[n.id,n]));
    const children = new Map<string,ChildNode[]>();
    const attention = new Map<string,number>();
    const working = new Map<string,number>();
    const pinned:ChildNode[]=[];
    for (const n of nodes) {
      if (n.pinned && n.kind!=='delegated') pinned.push(n);
      if (!n.pinned) {
        const siblings=children.get(n.parentId)??[];
        siblings.push(n);
        children.set(n.parentId,siblings);
      }
      const counts = childAttention(n)?attention:['running','starting'].includes(n.status)?working:null;
      if (!counts) continue;
      let id:string|undefined=n.parentId;
      const seen=new Set<string>();
      while (id && !seen.has(id)) {
        seen.add(id);
        counts.set(id,(counts.get(id) || 0)+1);
        id=byId.get(id)?.parentId;
      }
    }
    for (const siblings of children.values()) siblings.sort((a,b)=>Number(childAttention(b))-Number(childAttention(a)) || b.updated.localeCompare(a.updated));
    return {byId,children,pinned,attention,working};
  },[nodes]);
  const toggle = (id:string) => {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id); else next.add(id);
    setExpanded(next);
    try {localStorage.setItem(expandedChatsPreference,JSON.stringify([...next].slice(-500)));} catch { /* session only */ }
  };
  const sessionMap = useMemo(() => new Map(sessions.map(session => [session.id, session])), [sessions]);
  return {...graph,nodes,selected,open,expanded,toggle,refresh,offline,sessionMap};
}
export type ChildHub = ReturnType<typeof useChildChats>;
type SidebarHub = ChildHub & {
  onMenu: ConversationMenuTrigger;
  unread: { counts: Map<string, number>; totals: Map<string, number> };
};

export function ChildUnread({ count, summary }: { count?: number; summary?: boolean }) {
  const { t, locale } = useTranslation();
  if (!count) return null;
  const label = summary ? (locale === 'en' ? `${count} unread in subchats` : `子对话有 ${count} 条未读回复`)
    : t('chat.history.unreadCount', { count });
  return <span className="tc-unread-count text-caption tabular-nums" data-child-unread={count}
    role="img" aria-label={label}>{count > 99 ? '99+' : count}</span>;
}

export async function changeChildRecord(node: ChildNode, change: { pinned: boolean } | { title: string } | { remove: true }) {
  const action = 'pinned' in change ? 'pin' : 'title' in change ? 'rename' : 'delete';
  await result(await api.post(endpoint + '/' + encodeURIComponent(node.id) + '/' + action,
    json({ version: node.version, parentId: node.parentId, ...change })));
}

export async function readChildDetail(id: string, signal?: AbortSignal): Promise<ChildDetail> {
  return result(await api.get(endpoint + '/' + encodeURIComponent(id), { cache: 'no-store', signal }));
}

function ChildRow({node,hub,depth,flat}:{node:ChildNode;hub:SidebarHub;depth:number;flat?:boolean}) {
  const en=useTranslation().locale==='en';
  const label = node.title || node.memberName || node.agentId;
  const session = hub.sessionMap.get(node.sessionId);
  return <>
    <ConversationHoverRow className="min-w-0" data-child-row={node.id} preview={{
      title: label, updated: node.updated, cwd: session?.cwd ?? hub.sessionMap.get(node.parentId)?.cwd,
      url: node.kind === 'delegated' ? `/api/sessions/${encodeURIComponent(node.sessionId)}/preview` : undefined,
      fallback: [node.memberName || node.agentId, childStatusLabel(node, en)].filter(Boolean).join('  '),
    }}>
    <button type="button" className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-[var(--tc-fill-hover)]"
      aria-pressed={hub.selected===node.id} onClick={()=>hub.open(node.id)} aria-haspopup="menu"
      onContextMenu={event => hub.onMenu(node.id, event, node)}
      onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) hub.onMenu(node.id, event, node);
      }}>
      {node.readonly ? <LockKeyhole className="shrink-0" size={14}/> : <GitBranch className="shrink-0" size={14}/>}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-body">
          <span className="truncate">{label}</span>
          <ChildUnread count={hub.unread.counts.get(node.id)} />
        </span>
        <span className="flex min-w-0 gap-2 text-secondary text-[var(--td-text-color-secondary)]">
          <span className="truncate">{node.memberName || node.agentId || (en?'Unassigned':'待分配')}</span>
          <span className={childAttention(node)?'shrink-0 text-[var(--td-warning-color)]':'shrink-0'}>{childStatusLabel(node,en)}</span>
        </span>
      </span>
    </button>
    </ConversationHoverRow>
    {!flat && depth<40 && <ChildBranches parent={node.id} hub={hub} depth={depth+1}/>}
  </>;
}
function childCountLabel(count: number, en: boolean) {
  return en ? `${count} ${count === 1 ? 'subchat' : 'subchats'}` : `${count} 个子对话`;
}

export function ConversationBranch({ parent, hub, hover, children }: {
  parent: string; hub?: SidebarHub; hover: boolean; children: ReactNode;
}) {
  if (!hub?.children.has(parent)) return children;
  if (!hover) return <>{children}<ChildBranches parent={parent} hub={hub}/></>;
  return <HoverBranch parent={parent} hub={hub}>{children}</HoverBranch>;
}

// Keep the temporary disclosure local so filtering the tree also cancels pending hovers.
function HoverBranch({ parent, hub, children }: { parent: string; hub: SidebarHub; children: ReactNode }) {
  const [view, setView] = useState<'hidden' | 'collapsed' | 'expanded'>('hidden');
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);

  return <div className="flow-root min-w-0"
    onPointerEnter={event => {
      if (event.pointerType === 'touch' || event.buttons || view !== 'hidden') return;
      timer.current = window.setTimeout(() => {
        setView('expanded');
        playSound('expand');
      }, 260);
    }}
    onPointerLeave={event => {
      window.clearTimeout(timer.current);
      if (!event.currentTarget.matches(':has(:focus-visible)')) setView('hidden');
    }}
    onFocus={event => {
      if (event.target.matches(':focus-visible') && view === 'hidden') {
        window.clearTimeout(timer.current);
        setView('collapsed');
      }
    }}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(':hover')) setView('hidden');
    }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || view !== 'expanded') return;
      event.currentTarget.querySelector<HTMLElement>('.tc-task-row')?.focus({ preventScroll: true });
      setView('collapsed');
    }}>
    {children}
    {view !== 'hidden' && <ChildBranches parent={parent} hub={hub} expanded={view === 'expanded'}
      onToggle={() => setView(view === 'expanded' ? 'collapsed' : 'expanded')}/>}
  </div>;
}

function ChildBranches({parent,hub,depth=0,expanded=hub.expanded.has(parent),onToggle=()=>hub.toggle(parent)}:{
  parent:string;hub:SidebarHub;depth?:number;expanded?:boolean;onToggle?:()=>void;
}) {
  const en=useTranslation().locale==='en';
  const list=hub.children.get(parent);
  const [limit,setLimit]=useState(12);
  if (!list?.length) return null;
  const attention=hub.attention.get(parent);
  const working=hub.working.get(parent);
  return <div className="mb-1 min-w-0" data-child-tree={parent}>
    <button type="button" className="tc-child-toggle flex min-h-8 w-full items-center gap-1.5 rounded-md pr-2.5 text-left text-secondary hover:bg-[var(--tc-fill-hover)]"
      onClick={() => {
        onToggle();
        if (!expanded) playSound('expand');
      }} aria-expanded={expanded}>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span className="whitespace-nowrap">{childCountLabel(list.length, en)}</span>
        {!expanded && <ChildUnread count={hub.unread.totals.get(parent)} />}
        {!!working && <span className="text-[var(--td-text-color-secondary)]">{working} {en?'running':'执行中'}</span>}
        {!!attention && <span className="text-[var(--td-warning-color)]">{attention} {en?'need attention':'待处理'}</span>}
        {hub.offline && <span>{en?'Offline':'刷新失败'}</span>}
      </span>
      <ChevronRight size={16} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-hidden="true"/>
    </button>
    {expanded && <div className={depth<4?'tc-child-items':''}>
      {list.slice(0,limit).map(node=>
        <div key={node.id} className="tc-child-item">
          <ChildRow node={node} depth={depth} hub={hub}/>
        </div>
      )}
      {list.length>limit && <CompactButton variant="text" onClick={()=>setLimit(limit+24)}>{en?'Show more':'查看更多'}</CompactButton>}
    </div>}
  </div>;
}
export function PinnedChildren({hub}:{hub:SidebarHub}) {
  const en=useTranslation().locale==='en';
  return hub.pinned.length ? <div data-child-pinned="">
    <h2 className="tc-task-section">{en?'Pinned subchats':'置顶的子对话'}</h2>
    {hub.pinned.map(node=><ChildRow key={node.id} node={node} depth={0} hub={hub}/>)}
  </div>:null;
}

export function ChildMatches({hub,items}:{hub:SidebarHub;items:ChildNode[]}) {
  const en=useTranslation().locale==='en';
  const [limit,setLimit]=useState(12);
  if (!items.length) return null;
  return <div data-child-matches="">
    <h2 className="tc-task-section">{childCountLabel(items.length, en)}</h2>
    {items.slice(0,limit).map(node=><ChildRow key={node.id} node={node} depth={0} hub={hub} flat/>)}
    {items.length>limit && <CompactButton variant="text" onClick={()=>setLimit(limit+24)}>{en?'Show more':'查看更多'}</CompactButton>}
  </div>;
}

export function ParentLink({hub,id,go}:{hub:ChildHub;id:string;go:(id:string)=>void}) {
  const en=useTranslation().locale==='en';
  const own=hub.byId.get(id);
  const pending=hub.nodes.find(n=>n.parentId===id && (n.status==='pending'||n.status==='stale'||n.changed));
  if (!own && !pending) return null;
  return <div className="tc-chat-column flex flex-wrap items-center gap-2 px-4 py-1" data-child-links="">
    {own && <>
      <CompactButton variant="text" onClick={()=>go(own.parentId)}><ArrowUpLeft size={14}/>{en?'Parent chat':'返回上级'}</CompactButton>
      <CompactButton variant="outline" onClick={()=>hub.open(id)}>{en?'Task and revisions':'任务与修订'}</CompactButton>
    </>}
    {pending && <button type="button" className="min-h-8 min-w-0 flex-1 truncate text-left text-secondary" onClick={()=>hub.open(pending.id)}>
      {childStatusLabel(pending,en)}　{pending.title}
    </button>}
  </div>;
}

interface DialogProps {
  unread?: UnreadReply;
  manuallyUnread: boolean;
  markRead: (reply: UnreadReply) => void;
  hub:ChildHub;
  sessions:Session[];
  go:(id:string,message?:string)=>void;
  pin:(id:string,pinned:boolean)=>Promise<unknown>;
  update:(id:string)=>void;
  draft:(id:string,text:string)=>void;
}
export function ChildDialog({hub,go,pin,sessions,update,draft,unread,manuallyUnread,markRead}:DialogProps) {
  const en=useTranslation().locale==='en';
  const id=hub.selected;
  const url=endpoint+'/'+encodeURIComponent(id);
  const [detail,setDetail]=useState<ChildDetail>();
  const [text,setText]=useState('');
  const [target,setTarget]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [hint,setHint]=useState('');
  const [confirm,setConfirm]=useState<'adopt'|'stop'>();
  const [editing,setEditing]=useState(false);
  const [filter,setFilter]=useState('');
  const [compare,setCompare]=useState(false);
  const request=useRef<AbortController>();
  const latest=hub.byId.get(id);
  const load=useCallback(async()=>{
    request.current?.abort();
    const controller=new AbortController();
    request.current=controller;
    try {
      const record = await readChildDetail(id, controller.signal);
      if(!controller.signal.aborted) {
        setDetail(record);
        setConfirm(undefined);
      }
    } catch(e) { if(!controller.signal.aborted) {setDetail(undefined);setError((e as Error).message);} }
  },[id]);
  const changed=!!detail && latest?.version!==detail.node.version;
  useEffect(()=>{
    if (!editing && !busy && !confirm) void load();
    return ()=>request.current?.abort();
  },[load,latest?.version,latest?.busy,editing,busy,confirm]);
  const node=detail?.node;
  const task=detail?.task;
  const canWrite=!!node && !hub.offline && !changed && !busy && !error;
  const parent=node && sessions.find(s=>s.id===node.sessionId);
  const canSwitch=node?.kind==='group' || !!task && task.status!=='running' && !!task.prompt;
  const agents=(detail?.agents ?? []).filter(a=>node?.kind==='group' || a.id!==node?.agentId);
  const recipient=target || node?.agentId || '';
  const close=()=>hub.open('');
  const run=async(action:AssistantTaskAction|'adopt'|'pin'|'correct')=>{
    if(!detail || !node || !canWrite) return;
    setBusy(true);setError('');setHint('');setConfirm(undefined);
    try {
      if (action==='pin') {
        if(task) {
          if (await pin(node.id,!node.pinned)===false) throw new Error(en?'Could not update pin':'无法更改置顶状态，请刷新。');
        }
        else await changeChildRecord(node, {pinned:!node.pinned});
      } else if(action==='adopt') {
        await result(await api.post(url+'/adopt',json({version:node.version,parentId:node.parentId})));
        update(node.parentId);
        setHint(en?'Parent updated.':'已同步到上级，保留原记录。');
      } else if(task) {
        await result(await api.post('/api/assistant/tasks',json({action,targets:[{id,version:task.version}],
          message:action==='supplement'?text.trim():undefined,agentId:action==='reassign'?recipient:undefined})));
        setHint(action==='supplement' && task.status==='running' ? (en?'Queued for the next turn':'已加入该成员的后续队列') :
          (en?'Request accepted':'已受理，请查看任务状态'));
        update(node.sessionId);
      } else if(action==='correct') {
        if(!parent) throw new Error(en?'Reload the original group first.':'请先刷新原群聊。');
        const response=await api.stream('/api/group-chat',{method:'POST',...json({
          sessionId:parent.id,requireExistingSession:true,agentIds:parent.agentIds,orchestration:parent.orchestration || 'dispatch',
          message:text.trim(),replyTarget:{agentId:recipient},childRevision:{id,version:node.version}
        })});
        if(!response.ok) await result(response);
        let finished=false,issue='';
        await readSseStream(response,event=>{
          if(event.type==='error') issue=event.message || '修订失败';
          if(event.type==='done') finished=true;
        });
        update(node.sessionId);
        if(issue || !finished) throw new Error(issue || '执行中断，请核对最新交付。');
      }
      if(action!=='pin') {setEditing(false);setText('');setTarget('');setCompare(false);}
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);await hub.refresh();void load();}
  };
  const member=node?.memberName || node?.agentId || (en?'Unassigned':'待分配');
  const compareWith=node?.adopted && node.adopted!==node.count ? node.adopted : (node?.count || 0)-1;
  const matches=(detail?.entries || []).filter(row=>!compare || row.revision===node?.count || row.revision===compareWith).filter(row=>!filter.trim() ||
    [row.text,...(row.steps||[]).flatMap(s=>[s.name,s.input,s.output]),...row.files||[]].join(' ').toLowerCase().includes(filter.trim().toLowerCase()));
  const focused = useForegroundWindow();
  const showingSession = focused && node?.kind === 'delegated' && node.id === id;
  const showingReply = !!unread && matches.some(entry => entry.id === unread.messageId);
  useEffect(() => {
    if (!showingSession) return;
    if (manuallyUnread) setManuallyUnread(id, false);
    if (showingReply && unread?.sessionId === id) markRead(unread);
  }, [showingSession, showingReply, id, manuallyUnread, unread, markRead]);
  const title=node?.title || (en?'Subchat':'子对话');
  const reload=()=>{setError('');void hub.refresh();void load();};
  const pinText=node?.pinned?(en?'Unpin':'取消置顶'):(en?'Pin':'置顶');
  const refreshText=en?'Refresh':'刷新';
  const sending=task?.status==='starting' || busy;
  return <FeatureDialog title={title} width={820} height={680} anchor="data-child-dialog" onClose={close}
    subtitle={node && [member,childStatusLabel(node,en),node.readonly?(en?'Read only':'只读'):undefined].filter(Boolean).join('  ')}
    actions={<>
      {node && <button type="button" className="tc-icon-btn size-8" data-child-pin="" aria-label={pinText} title={pinText}
        disabled={!canWrite} onClick={()=>void run('pin')}>{node.pinned?<PinOff size={16}/>:<Pin size={16}/>}</button>}
      <button type="button" className="tc-icon-btn size-8" aria-label={refreshText} title={refreshText} onClick={reload}><RotateCw size={16}/></button>
    </>}>
    {detail && node && <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-[var(--tc-divider)] px-4 py-2">
      <button type="button" data-child-parent="" className="flex min-h-8 min-w-0 max-w-full items-center gap-1 text-secondary"
        onClick={()=>{close();go(node.kind==='delegated'?node.parentId:node.sessionId);}}>
        <ArrowUpLeft className="shrink-0" size={14}/><span className="truncate">{detail.parentTitle}</span>
      </button>
      {task && <CompactButton variant="outline" data-child-open="" onClick={()=>{close();go(id);}}>{en?'Open chat':'打开完整会话'}</CompactButton>}
      {node.count>1 && <button type="button" className="min-h-8 text-secondary" data-child-compare="" aria-pressed={compare}
        onClick={()=>{setCompare(!compare);setFilter('');}}>{compare?(en?'All entries':'全部记录'):(en?'Compare versions':'对照两版')}</button>}
      {node.kind==='native' && hub.byId.has(node.parentId) && <CompactButton variant="outline" onClick={()=>hub.open(node.parentId)}>{en?'Parent task':'上级任务'}</CompactButton>}
      <input type="search" className="tc-input ml-auto min-w-0 flex-1 basis-36" aria-label={en?'Search this chat':'搜索本条子对话'}
        value={filter} onChange={e=>setFilter(e.target.value)} placeholder={en?'Search this chat':'搜索本条子对话'}/>
    </div>}
    <div className="clab-feature-body min-h-0 flex-1 space-y-3 overflow-y-auto [overflow-wrap:anywhere]">
      {!detail && !error && (en?'Loading…':'正在读取…')}
      {node && node.title.length>40 && <p className="text-body">{node.title}</p>}
      {detail?.acceptance && detail.acceptance!==node?.title && <p className="text-secondary text-[var(--td-text-color-secondary)]">{en?'Acceptance criteria':'交付要求'}　{detail.acceptance}</p>}
      {detail && (['dependencies','affected'] as const).map(key=>!!detail[key].length &&
        <details key={key} data-child-related={key}><summary className="cursor-pointer text-secondary">
          {key==='dependencies'?(en?'Uses':'前置交付'):(en?'Downstream tasks':'后续任务')} {detail[key].length}</summary>
          {detail[key].map(dep=>{
            const related=hub.byId.get(dep.id);
            return <button type="button" key={dep.id} className="block min-h-8 text-left text-secondary" onClick={()=>hub.open(dep.id)}>
              {dep.title}　{related && childStatusLabel(related,en)} ↗
            </button>;
          })}</details>)}
      {detail?.notice && <p className="text-secondary">{detail.notice}</p>}
      {detail && !matches.length && <p className="text-secondary">{filter?(en?'No matches':'未找到匹配记录'):(en?'No recorded output yet':'暂未收到交付')}</p>}
      {matches.map(row=><article key={row.id} data-child-entry={row.id} className="border-b border-[var(--tc-divider)] pb-3">
        <div className="mb-1 flex flex-wrap items-center gap-2 text-secondary text-[var(--td-text-color-secondary)]">
          <strong>{row.role==='user'?(en?'Request':'要求'):row.agent||member}</strong>
          {row.revision && <span>{en?'Version ':'第 '}{row.revision}{en?'':' 版'}{node?.adopted===row.revision &&
            (node.status==='stale'?(en?'  Outdated':'  已过期'):(en?'  In use':'  当前采用'))}</span>}
          <time>{new Date(row.time).toLocaleString(en?'en':'zh-CN')}</time>
          {!node?.readonly && <button type="button" className="ml-auto min-h-7" onClick={()=>{close();go(node!.sessionId,row.id);}}>{en?'Source':'定位原文'}</button>}
        </div>
        {row.text && <div className="min-w-0 max-w-full break-words text-body">
          <AnswerMarkdown text={row.text} userText={row.role==='user'} streaming={false}
            cwd={parent?.cwd} at={row.time} sessionId={node?.sessionId}
            messageId={node?.kind==='native' ? undefined : row.id} />
        </div>}
        {!!row.files?.length && <details><summary className="cursor-pointer text-secondary">{en?'Files changed in this round':'本轮改动文件'} {row.files.length}</summary>
          {row.files.map(path=><p className="text-secondary" key={path}>{path}</p>)}</details>}
        {row.steps?.map((step,i)=><details key={i} className="my-1 rounded-md bg-[var(--tc-fill-hover)] p-2">
          <summary className="cursor-pointer text-secondary">{step.name}　{step.status}</summary>
          <pre className="whitespace-pre-wrap text-secondary">{step.input}{'\n'}{step.output}</pre>
          {step.truncated && <small>{en?'Partial output':'部分输出'}</small>}
        </details>)}
      </article>)}
    </div>
    {(error || changed || hub.offline || hint || busy) && <p role="status" className="px-4 py-1 text-secondary">
      {error || (busy?(en?'Working…':'正在处理…'):changed||hub.offline?(en?'Refresh to confirm the latest version.':'记录有变化，请刷新并核对后再操作。'):hint)}</p>}
    {detail && node && <div className="clab-feature-footer flex-wrap gap-2" data-child-controls="">
      {confirm ? <>
        <div className="w-full text-secondary [overflow-wrap:anywhere]">
          {confirm==='stop'?(en?'Stop this task and its children?':'停止本项和它派出的下级任务？'):
            (en?'Share the latest delivery with the parent? This keeps the original and does not pass any automated checks.':'将最新交付同步到上级会话？原版本保留，不代替独立验收。')}
          {confirm==='adopt' && !!detail.affected.length && <details><summary>{en?'Affected tasks':'将标记为需更新的任务'} {detail.affected.length}</summary>
            <div className="max-h-24 overflow-y-auto">{detail.affected.map(item=><p key={item.id}>{item.title}</p>)}</div></details>}
        </div>
        <CompactButton variant="outline" onClick={()=>setConfirm(undefined)}>{en?'Cancel':'取消'}</CompactButton>
        <CompactButton theme={confirm==='stop'?'danger':'primary'} disabled={!canWrite} data-child-confirm="" onClick={()=>void run(confirm)}>{en?'Confirm':'确认'}</CompactButton>
      </>: editing ? <>
        <textarea className="tc-input min-h-16 w-full" maxLength={12000} value={text}
          aria-label={en?'Correction':'纠正要求'} placeholder={en?'Describe the correction':'补充要求或说明需要纠正的地方'} onChange={e=>setText(e.target.value)}/>
        <CompactButton variant="outline" onClick={()=>setEditing(false)}>{en?'Cancel':'取消'}</CompactButton>
        <CompactButton theme="primary" data-child-send="" disabled={!canWrite || !text.trim() || sending} onClick={()=>{
          if(node.readonly){draft(node.sessionId,(en?'Please correct ':'请纠正子任务「')+node.title+(en?' — ':'」　')+text.trim());close();go(node.sessionId);}
          else void run(task?'supplement':'correct');
        }}>{node.readonly?(en?'Add to parent draft':'添加到上级草稿'):task?.status==='running'?(en?'Queue instructions':'加入队列'):(en?'Send to ':'发给 ')+(agents.find(a=>a.id===recipient)?.name || member)}</CompactButton>
      </>:<>
        {detail.canAdopt && <CompactButton theme="primary" disabled={!canWrite} data-child-adopt="" onClick={()=>setConfirm('adopt')}>{en?'Adopt in parent':'同步到上级并采用'}</CompactButton>}
        {task?.status==='running' && <CompactButton variant="outline" disabled={!canWrite} onClick={()=>void run('pause')}>{en?'Pause':'暂停'}</CompactButton>}
        {task?.status==='paused' && <CompactButton variant="outline" disabled={!canWrite} onClick={()=>void run('resume')}>{en?'Resume':'继续'}</CompactButton>}
        {task && ['running','paused'].includes(task.status) && <CompactButton variant="outline" disabled={!canWrite} onClick={()=>setConfirm('stop')}>{en?'Stop':'停止'}</CompactButton>}
        {task && retryableTask(task) && <CompactButton variant="outline" disabled={!canWrite} onClick={()=>void run('retry')}>{en?'Retry':'重试'}</CompactButton>}
        {canSwitch && detail.canCorrect && agents.length>0 && <EnumSelect size="compact" label={en?'Member':'执行成员'} value={recipient}
          disabled={!canWrite} onChange={setTarget} options={[...(task?[{value:node.agentId,label:member}]:[]),...agents.map(a=>({value:a.id,label:a.name}))]}/>}
        {task && recipient!==task.agentId ? <CompactButton variant="outline" disabled={!canWrite || sending} onClick={()=>void run('reassign')}>{en?'Reassign':'改派并重做'}</CompactButton> :
          (detail.canCorrect || node.readonly) && <CompactButton variant="outline" data-child-correct="" disabled={!canWrite || sending || (node.kind==='group' && !agents.some(a=>a.id===recipient))}
            onClick={()=>{setEditing(true);setHint('');if(!text && node.status==='stale')setText(en?'Redo this task using the revised inputs.':'按最新前置交付重做本项，说明修改之处。');}}>
            {node.readonly?(en?'Ask parent':'请上级纠正'):node.status==='stale'?(en?'Update task':'按新版重做'):en?'Correct task':'补充或纠正'}</CompactButton>}
      </>}
    </div>}
  </FeatureDialog>;
}

