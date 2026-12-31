import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, FolderOpen, Plus, RefreshCw, Search } from 'lucide-react';
import type { BoardTask, ProjectTaskRun, TaskBoardData } from '../../shared/project-task';
import { mobileTaskLabel } from '../../shared/mobile-review';
import { api } from '../api';
import { hasNativeDialogs, pickDirectory } from '../workspace';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useNewChatAgent } from '../newChatAgent';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';
import { TaskDelivery } from './TaskDelivery';
import './task-board.css';

const base = '/api/task-board';
const filters = { all: '全部', todo: '待办', running: '执行中', review: '待验收', accepted: '完成' };
type Filter = keyof typeof filters;
const stateLabels = { ...mobileTaskLabel, todo: '待办', running: '执行中' };
const stage = (t: BoardTask) => t.state === 'queued' || t.state === 'failed' ? 'todo' : t.state;
const label = (t: BoardTask) => t.hold ? '已暂停' : t.position ? `排队第 ${t.position} 位` : stateLabels[t.state];
const clock = (ms: number) => new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
type Props = {
  initialTask?: string; initialProject?: string;
  agents: { id: string; name: string }[];
  onOpen(project: string, session: string, task: string): void;
  onClose(): void;
  onProjectsChanged(): void;
};

async function request<T>(url: string, body?: object, put = false): Promise<T> {
  const response = body ? await (put ? api.put : api.post)(url, {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) : await api.get(url, { cache: 'no-store' });
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '任务操作失败');
  return data as T;
}

// Keep unsent notes in this window only. A decision on another device must
// never move a reviewer's draft onto a different run.
const noteDrafts = new Map<string, string>();
const noteKey = (task: BoardTask) => JSON.stringify([task.id, task.runId, task.state]);

export function TaskBoard({ agents, initialTask, initialProject, onOpen, onClose, onProjectsChanged }: Props) {
  const [data, setData] = useState<TaskBoardData>();
  const [project, setProject] = useState(initialProject ?? '');
  const [selected, select] = useState(initialTask);
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [folder, setFolder] = useState('');
  const [draftProject, setDraftProject] = useState('');
  const [revision, bump] = useState(0);
  const compact = useMediaQuery('(max-width: 760px)');
  const generation = useRef(0);
  const disconnected = useRef(false);
  const refresh = useCallback(async () => {
    const id = ++generation.current;
    try {
      const board = await request<TaskBoardData>(base);
      if (id !== generation.current) return;
      if (disconnected.current) bump(n => n + 1);
      disconnected.current = false;
      setOffline(false);
      setData(board);
      setProject(current => board.projects.some(p => p.id === current) ? current : '');
    } catch { if (id === generation.current) { disconnected.current = true; setOffline(true); } }
  }, []);
  useEffect(() => {
    void refresh();
    const poll = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(poll, 3000);
    document.addEventListener('visibilitychange', poll);
    window.addEventListener('online', poll);
    return () => {
      ++generation.current;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
      window.removeEventListener('online', poll);
    };
  }, [refresh]);

  const operate = async (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await work(); }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败，请重试'); }
    finally { await refresh(); bump(n => n + 1); setBusy(false); }
  };
  const projects = (data?.projects ?? []).map(p => ({ value: p.id, label: p.name, hint: p.path }));
  const names = new Map(projects.map(p => [p.value, p.label]));
  const tasks = (data?.tasks ?? []).filter(t => (!project || t.projectId === project) &&
    [t.title, names.get(t.projectId), t.agentId].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const match = (key: Filter) => tasks.filter(t => key === 'all' || stage(t) === key);
  const visible = match(filter);
  const task = visible.find(t => t.id === selected) ?? (compact ? undefined : visible[0]);
  const changeList = () => { select(undefined); setCreating(false); setError(''); };
  const newTask = () => {
    setDraftProject(project || draftProject || task?.projectId || projects[0]?.value || '');
    setCreating(true);
    setError('');
  };
  const create = () => operate(async () => {
    let id = draftProject;
    if (!id) {
      const result = await request<{ project: { id: string } }>('/api/projects', { cwd: folder.trim() });
      id = result.project.id;
      setDraftProject(id);
      onProjectsChanged();
    }
    const result = await request<{ task: { id: string } }>(`/api/projects/${id}/tasks`, { title });
    setTitle('');
    setFolder('');
    setCreating(false);
    select(result.task.id);
    setProject(id);
    setFilter('all');
    setSearch('');
  });
  const inDetail = creating || !!task;
  const running = data?.tasks.filter(t => t.state === 'running').length ?? 0;
  return <FeatureDialog title="任务看板" subtitle="本机项目" anchor="data-task-board" width={990} height={700} onClose={onClose}
    actions={<>
      <button className="tc-icon-btn size-8" aria-label="刷新任务" title="刷新任务" onClick={() => { void refresh(); bump(n => n + 1); }}><RefreshCw size={15} /></button>
      <CompactButton disabled={busy || !data} onClick={newTask}><Plus size={14} />新任务</CompactButton>
    </>}>
    {(error || offline) && <div className="task-board-error" role="alert">{error || '连接已断开，正在重连。已保留当前内容。'}</div>}
    <div className="task-board text-body" data-has-detail={inDetail}>
      <aside>
        <div className="task-board-controls">
          <div className="flex items-center justify-between gap-2">
            <EnumSelect label="筛选项目" size="compact" value={project} showHints
              options={[{ value: '', label: '全部项目' }, ...projects]}
              onChange={id => { changeList(); setProject(id); }} />
            {data && <div className="flex shrink-0 items-center gap-1" title="本机项目任务并发上限，调低不会中断执行中的任务">
              <span className="task-board-muted">并发</span>
              <EnumSelect label="并发上限" size="compact" value={String(data.limit)} align="end" disabled={busy}
                options={[1, 2, 3, 4, 5, 6].map(n => ({ value: String(n), label: String(n) }))}
                onChange={value => void operate(() => request(base + '/limit', { limit: Number(value) }, true))} />
            </div>}
          </div>
          <label className="tc-input flex items-center gap-2 px-2">
            <Search className="shrink-0" size={14} aria-hidden="true" />
            <input type="search" value={search} aria-label="搜索项目任务" placeholder="搜索任务、项目或 Agent" className="min-w-0 flex-1 bg-transparent outline-none"
              onChange={e => { changeList(); setSearch(e.target.value); }} />
          </label>
          <div className="task-board-filters" role="group" aria-label="任务状态">
            {(Object.keys(filters) as Filter[]).map(key => <button key={key} aria-pressed={filter === key}
              onClick={() => { changeList(); setFilter(key); }}>{filters[key]} <span>{match(key).length}</span></button>)}
          </div>
        </div>
        <div className="task-board-list">
          {visible.map(t => <button key={t.id} className="task-board-row" aria-current={task?.id === t.id && !creating} data-task-row={t.id}
            onClick={() => { changeList(); select(t.id); }}>
            <span className="line-clamp-2 font-medium">{t.title}</span>
            <span className="flex items-center justify-between gap-2 task-board-muted">
              <span className="truncate">{names.get(t.projectId)}{t.agentId && ' ' + t.agentId}</span>
              <span data-state={t.state}>{label(t)}</span>
            </span>
          </button>)}
          {!visible.length && <div className="task-board-empty">{data ? tasks.length || search || filter !== 'all' ? '没有符合条件的任务' : '暂无项目任务' : '正在加载任务…'}</div>}
        </div>
        {data && <div className="task-board-footer task-board-muted">本机执行中 {running} 项，排队 {data.tasks.filter(t => t.position).length} 项</div>}
      </aside>
      <main onFocusCapture={() => { if (!creating && task) select(task.id); }}>
        {compact && <CompactButton variant="text" onClick={changeList}><ArrowLeft size={14} />返回列表</CompactButton>}
        {creating ? <div className="grid gap-4">
          <h3>新建项目任务</h3>
          <EnumSelect label="所属项目" value={draftProject} size="field" showHints onChange={setDraftProject}
            options={[...projects, { value: '', label: '添加项目目录' }]} />
          {!draftProject ? <div className="flex items-center gap-2">
            <input aria-label="项目目录" className="tc-input min-w-0 flex-1 px-2" placeholder="输入本机项目目录的绝对路径" value={folder} onChange={e => setFolder(e.target.value)} />
            {hasNativeDialogs() && <CompactButton variant="outline" onClick={async () => { const path = await pickDirectory(); if (path) setFolder(path); }}><FolderOpen size={15} />选择目录</CompactButton>}
          </div> : <p className="task-board-muted">{projects.find(p => p.value === draftProject)?.hint}</p>}
          <textarea className="tc-input w-full p-3" aria-label="任务内容" rows={5} placeholder="写下目标、输入文件和验收要求" value={title} onChange={e => setTitle(e.target.value)} />
          <p className="task-board-muted">保存为待办后可选择 Agent。开始执行时会创建独立工作区，Git 项目从当前提交开始。</p>
          <div className="flex justify-end gap-2">
            <button className="tc-btn-secondary" onClick={() => setCreating(false)}>取消</button>
            <button className="tc-btn-brand" disabled={busy || !title.trim() || (!draftProject && !folder.trim())} onClick={() => void create()}>保存待办</button>
          </div>
        </div> : task ? <TaskDetail key={noteKey(task)} task={task} agents={agents} project={names.get(task.projectId)} onOpen={onOpen}
          revision={revision} busy={busy || offline} operate={operate} onSubmitted={() => { setFilter('all'); select(task.id); }} /> :
          <div className="task-board-empty">{data?.tasks.length ? '选择任务查看执行记录和交付物' : '每项任务在独立工作区执行，结果由你验收。'}
            <CompactButton variant="outline" disabled={!data} onClick={newTask}>新建任务<ChevronRight size={14} /></CompactButton>
          </div>}
      </main>
    </div>
  </FeatureDialog>;
}

function TaskDetail({ task, project, busy, agents, revision, onOpen, operate, onSubmitted }: Pick<Props, 'agents' | 'onOpen'> & {
  task: BoardTask; project?: string; busy: boolean; revision: number;
  operate(work: () => Promise<unknown>): Promise<void>; onSubmitted(): void;
}) {
  const [runs, setRuns] = useState<ProjectTaskRun[]>([]);
  const [version, setVersion] = useState('');
  const [failed, setFailed] = useState(false);
  const [agent, setAgent] = useState('');
  const draftKey = noteKey(task);
  const [note, setNote] = useState(() => noteDrafts.get(draftKey) ?? '');
  const editNote = (text: string) => {
    setNote(text);
    noteDrafts.delete(draftKey);
    if (text) noteDrafts.set(draftKey, text);
    if (noteDrafts.size > 24) noteDrafts.delete(noteDrafts.keys().next().value!);
  };
  const [branches, setBranches] = useState<string[]>([]);
  const [branch, setBranch] = useState('');
  const controls = useRef<HTMLDivElement>(null);
  const { id, state, runId } = task;
  const path = `/api/tasks/${id}`;
  const action = `${path}/runs/${runId}`;
  const preferred = useNewChatAgent();
  const chosen = agents.find(a => a.id === (agent || task.agentId)) ?? agents.find(a => a.id === preferred) ?? agents[0];
  const current = runs[0]?.id === runId && runs[0].status === state ? runs[0] : undefined;
  const shown = runs.find(r => r.id === version) ?? current;
  const latest = shown === current;
  const maySubmit = state === 'todo' || state === 'failed' || state === 'review';
  useEffect(() => {
    let ignore = false;
    if (!runId) { setRuns([]); setFailed(false); return; }
    request<{ runs: ProjectTaskRun[] }>(`${base}/${id}`).then(data => {
      if (!ignore) { setRuns(data.runs); setFailed(false); }
    }).catch(() => { if (!ignore) setFailed(true); });
    return () => { ignore = true; };
  }, [id, runId, state, task.progress, revision]);
  useEffect(() => {
    if (runId) return;
    let ignore = false;
    request<{ branches: string[] }>(`/api/projects/${task.projectId}/task-branches`)
      .then(data => { if (!ignore) setBranches(data.branches); }).catch(() => {});
    return () => { ignore = true; };
  }, [runId, task.projectId]);
  const submit = (url: string, body: object = {}) => void operate(async () => {
    await request(url, body);
    setVersion('');
    if (noteDrafts.get(draftKey) === note) noteDrafts.delete(draftKey);
    setNote('');
    setAgent('');
    onSubmitted();
  });
  const queue = (action: string) => submit(`${base}/${id}/queue/${runId}`, { action });
  return <div className="grid min-w-0 gap-4">
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-1 task-board-muted">
        <span>{project} <span data-state={state}>{label(task)}</span></span>
        {current?.sessionId && <CompactButton variant="text" onClick={() => onOpen(task.projectId, current.sessionId!, id)}>
          打开原会话<ChevronRight size={14} /></CompactButton>}
      </div>
      <h3>{task.title}</h3>
      {task.progress && <p aria-live="polite">{task.progress}</p>}
      {task.hold && <p>{task.hold}</p>}
      {failed && <p role="alert">执行记录读取失败，请刷新重试。</p>}
    </div>
    {current && <div className="flex flex-wrap items-center justify-between gap-2">
      <EnumSelect label="执行版本" value={shown!.id} size="compact" options={runs.map((r, i) => ({
        value: r.id, label: `第 ${runs.length - i} 轮 ${stateLabels[r.status]} ${clock(r.startedAt)}`,
      }))} onChange={setVersion} />
      {!latest && <CompactButton variant="text" onClick={() => setVersion('')}>回到最新一轮</CompactButton>}
      {latest && state === 'review' && <CompactButton variant="outline" onClick={() =>
        controls.current?.scrollIntoView({ block: 'nearest' })}>验收或退回</CompactButton>}
      {latest && state === 'running' && <CompactButton theme="danger" variant="outline" disabled={busy} onClick={() => submit(action + '/stop')}>停止执行</CompactButton>}
      {latest && state === 'queued' && <div className="flex gap-2">
        <CompactButton variant="outline" disabled={busy} onClick={() => queue(task.hold ? 'resume' : 'pause')}>{task.hold ? '继续排队' : '暂停排队'}</CompactButton>
        <CompactButton variant="text" disabled={busy} onClick={() => queue('cancel')}>取消排队</CompactButton>
      </div>}
    </div>}
    {shown && current && <div className="grid min-w-0 gap-2">
      <p className="task-board-muted">{shown.agentId}{shown.completedAt && ` ${clock(shown.completedAt)} 结束`}
        {shown.workspace && <span className="block truncate select-text" title={shown.workspace}>{shown.workspace}</span>}</p>
      {shown.note && <div className="task-board-note"><strong>本轮要求</strong><p>{shown.note}</p></div>}
      {shown.error && <p className="task-board-error">{shown.error}</p>}
    </div>}
    {shown && current && shown.status !== 'queued' && shown.status !== 'running' &&
      <TaskDelivery key={shown.id} taskId={id} run={shown} runs={runs} onVersion={setVersion} revision={revision} />}
    {latest && maySubmit && (!runId || !!current) && <div className="task-board-actions" ref={controls}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{state === 'review' ? '请核对结果后验收' : state === 'failed' ? '继续原任务' : '安排执行'}</strong>
        {!!chosen && <EnumSelect label="执行 Agent" value={chosen.id} size="compact" align="end"
          options={agents.map(a => ({ value: a.id, label: a.name }))} onChange={setAgent} />}
      </div>
      {!chosen && <p className="task-board-muted">暂无可执行的 Agent，请先在设置中配置。</p>}
      {!runId && !!branches.length && <EnumSelect label="基准分支" value={branch} size="compact"
        options={[{ value: '', label: '当前提交' }, ...branches.map(b => ({ value: b, label: b.slice(11) }))]} onChange={setBranch} />}
      {state === 'todo' && <p className="task-board-muted">使用独立工作区。Git 项目不包含未提交的改动。</p>}
      <textarea className="tc-input w-full p-2" rows={2} maxLength={8000} aria-label={state === 'review' ? '修改意见' : '补充要求'}
        placeholder={state === 'review' ? '退回时请填写修改意见，原任务会保留这一轮结果' : state === 'failed' && current?.note ? '留空沿用本轮要求' : '补充要求（选填）'}
        value={note} readOnly={busy} onChange={e => editNote(e.target.value)} />
      <div className="flex flex-wrap justify-end gap-2">
        <button className={state === 'review' ? 'tc-btn-secondary' : 'tc-btn-brand'}
          disabled={busy || !chosen || (state === 'review' && !note.trim())}
          onClick={() => submit(path + '/run', { expectedRunId: runId, expectedStatus: state, agentId: chosen.id, note,
            ...(!runId && branch ? { baseRef: branch } : {}) })}>
          {state === 'review' ? '退回修改' : state === 'failed' ? '重试' : '开始执行'}
        </button>
        {state === 'review' && <button className="tc-btn-brand" disabled={busy || !!note.trim()} onClick={() => submit(action + '/accept')}>确认验收</button>}
      </div>
    </div>}
  </div>;
}
