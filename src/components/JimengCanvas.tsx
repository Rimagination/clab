import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, PanelsTopLeft, Plus, RefreshCw } from 'lucide-react';
import { jimengWebUrl, type JimengAgent, type JimengProject, type JimengProjects } from '../../shared/jimeng';
import { api } from '../api';
import { openAnswerLink } from '../answer/linkRouter';
import { useTranslation } from '../i18n';

export function JimengCanvasButton({onClick}: {onClick: () => void}) {
  const en = useTranslation().locale === 'en';
  const title = en ? 'Open Jimeng canvas' : '打开即梦画布';
  return <button type="button" className="cm-trigger shrink-0" data-jimeng-canvas aria-label={title} title={title} onClick={onClick}>
    <PanelsTopLeft size={16} aria-hidden="true"/>
    <span className="hidden xl:inline">{en ? 'Canvas' : '画布'}</span>
  </button>;
}

interface Props {
  session: string;
  agents: JimengAgent[];
  resume: boolean;
  readOnly: boolean;
}

export function JimengCanvas({session, agents, resume, readOnly}: Props) {
  const en = useTranslation().locale === 'en';
  const [agent, setAgent] = useState(agents[0]);
  const [page, setPage] = useState<JimengProjects>();
  const [cursor, setCursor] = useState('');
  const [version, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const path = '/api/jimeng/' + agent + '/canvases?' + new URLSearchParams({sessionId:session, cursor});
  const fallback = en ? 'Could not open the canvas. Refresh to try again.' : '无法打开画布，请刷新重试。';

  async function open(project: JimengProject) {
    const url = jimengWebUrl(project.url);
    if (!url || !await openAnswerLink(url, 'in-app')) throw Error(fallback);
  }
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    setPage(undefined);
    setError('');
    void (async () => {
      try {
        const response = await api.get(path, {signal:controller.signal});
        const body = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !Array.isArray(body.items)) throw Error(body.error || fallback);
        const result = body as JimengProjects;
        setPage(result);
        const current = result.items.find(item => item.id === result.current);
        if (resume && !version && !cursor && current?.url) await open(current);
      } catch (err) {
        if (!controller.signal.aborted) setError((err as Error).message || fallback);
      }
    })();
    return () => controller.abort();
  }, [path, version, resume, agents.length, cursor, fallback]);

  async function choose(project?: JimengProject) {
    const signal = active.current?.signal;
    if (busy || signal?.aborted) return;
    setBusy(true);
    setError('');
    try {
      if (project?.id && project.id === page?.current && project.url) return await open(project);
      const res = await api.post(path, {
        headers:{'Content-Type':'application/json'}, signal,
        body:JSON.stringify(project ? {action:'select',projectId:project.id} : {action:'create'}),
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error || fallback);
      if (!signal?.aborted) await open(result);
    } catch (err) {
      if (!signal?.aborted) setError((err as Error).message || fallback);
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }

  const reload = () => { setCursor(''); refresh(n => n+1); };
  const refreshLabel = en ? 'Refresh canvases' : '刷新画布';
  return <div className="mx-auto flex min-h-0 w-full max-w-xl flex-col gap-4 overflow-y-auto p-4 text-secondary" data-jimeng-picker>
    <div className="flex items-center gap-1">
      {agents.length === 1 ? <strong className="font-medium">{agent === 'jimeng-drama' ?
        en ? 'Drama projects' : '短剧项目' : en ? 'My canvases' : '我的画布'}</strong> :
        <div className="cm-mode">{agents.map(id => <button type="button" key={id} className="tc-btn-ghost" aria-pressed={agent === id}
        disabled={busy} onClick={() => {setAgent(id); reload();}}>
        {id === 'jimeng-canvas' ? en ? 'Canvas' : '画布' : en ? 'Drama' : '短剧'}
      </button>)}</div>}
      <button type="button" className="tc-pane-button ml-auto" title={refreshLabel} aria-label={refreshLabel}
        disabled={busy} onClick={reload}><RefreshCw size={15}/></button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!page && !error && <p>{en ? 'Loading canvases…' : '正在读取画布…'}</p>}
    {page && <>
      {!readOnly && <button type="button" className="tc-btn-brand w-fit shrink-0" disabled={busy} data-create-canvas
        onClick={() => void choose()}><Plus size={16}/>{en ? 'New canvas in Jimeng' : '在即梦新建画布'}</button>}
      <div className="flex flex-col gap-1">
        {page.items.map(item => <button type="button" key={item.id} title={item.name} disabled={busy}
          aria-pressed={item.id === page.current} className="tc-list-item flex min-h-10 items-center gap-2 px-2 text-left"
          onClick={() => void choose(item)}>
          <PanelsTopLeft size={16} className="shrink-0"/>
          <span className="flex-1 truncate">{item.name || (en ? 'Untitled' : '未命名画布')}</span>
          {item.id === page.current ? <Check size={16}/> : <ArrowUpRight size={15}/>}
        </button>)}
        {!page.items.length && <p>{en ? 'No canvases in this space.' : '当前空间还没有画布。'}</p>}
      </div>
      {(cursor || page.nextCursor) && <div className="flex gap-2">
        {cursor && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={reload}>{en ? 'First page' : '首页'}</button>}
        {page.nextCursor && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setCursor(page.nextCursor!)}>
          {en ? 'Next page' : '下一页'}</button>}
      </div>}
    </>}
  </div>;
}
