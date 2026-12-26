import { useCallback, useEffect, useRef, useState } from 'react';
import { CornerDownRight, ListTree, RotateCw } from 'lucide-react';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { retryableTask, type AssistantTask, type AssistantTaskAction, type AssistantTaskSnapshot } from '../../shared/assistant-tasks';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';

const endpoint = '/api/assistant/tasks';
type Editor = { action: 'supplement' | 'reassign'; task: AssistantTask; value: string };
const time = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};

export function AssistantTaskTree({ onOpenSession, onRefresh, openRequest }: {
  onOpenSession: (id: string) => void;
  onRefresh: () => Promise<unknown>;
  openRequest?: number;
}) {
  const en = useTranslation().locale === 'en';
  const [snapshot, setSnapshot] = useState<AssistantTaskSnapshot>({ tasks: [], agents: [] });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [stopTargets, setStopTargets] = useState<AssistantTask[]>();
  const reading = useRef<AbortController>();
  const sending = useRef(false);
  useEffect(() => {
    if (openRequest) setOpen(true);
  }, [openRequest]);
  const refresh = useCallback(async () => {
    reading.current?.abort();
    const request = new AbortController();
    reading.current = request;
    try {
      const res = await api.get(endpoint, { signal: request.signal, cache: 'no-store' });
      if (!res.ok) throw new Error();
      const value: AssistantTaskSnapshot = await res.json();
      if (!request.signal.aborted) { setSnapshot(value); setOffline(false); }
    } catch { if (!request.signal.aborted) setOffline(true); }
  }, []);
  const { tasks, agents } = snapshot;
  const active = tasks.filter(item => item.status === 'running');
  const paused = tasks.filter(item => item.status === 'paused');
  const stoppable = [...active, ...paused];
  const waiting = tasks.filter(item => item.waiting);
  const frequent = open || tasks.some(item => item.status === 'running' || item.status === 'starting');
  useEffect(() => {
    const reload = () => { if (!document.hidden) void refresh(); };
    reload();
    const timer = window.setInterval(reload, frequent ? 1500 : 4500);
    document.addEventListener('visibilitychange', reload);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', reload);
      reading.current?.abort();
    };
  }, [frequent, refresh]);

  const status = (task: AssistantTask) => {
    const key = task.waiting || (task.status === 'running' && task.activity && task.activity !== 'idle' ? task.activity : task.status);
    return (en ? {
      idle: 'Not started', starting: 'Starting', running: 'Working', paused: 'Paused', stopped: 'Stopped',
      failed: 'Failed', interrupted: 'Interrupted', finished: 'Completed', unanswered: 'No reply',
      approval: 'Awaiting approval', question: 'Waiting for an answer', thinking: 'Thinking', tool: 'Using a tool', writing: 'Writing',
    } : {
      idle: '未开始', starting: '正在启动', running: '执行中', paused: '已暂停', stopped: '已停止',
      failed: '失败', interrupted: '已中断', finished: '已完成', unanswered: '暂无回复',
      approval: '等待审批', question: '等待答复', thinking: '思考中', tool: '使用工具', writing: '正在回复',
    })[key];
  };
  const close = () => { setOpen(false); setEditor(undefined); setStopTargets(undefined); setError(''); };
  const go = (task: AssistantTask) => { close(); onOpenSession(task.id); };
  const send = async (action: AssistantTaskAction, items: AssistantTask[], value?: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    setStopTargets(undefined);
    try {
      const res = await api.post(endpoint, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action, targets: items.map(({ id, version }) => ({ id, version })),
          message: action === 'supplement' ? value : undefined, agentId: action === 'reassign' ? value : undefined,
        }),
      });
      if (!res.ok) {
        const problem = await res.json().catch(() => null);
        throw new Error(problem?.error || (en ? 'Refresh tasks and try again.' : '请刷新任务后重试'));
      }
      setEditor(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      sending.current = false;
      setBusy(false);
      await refresh();
      void onRefresh().catch(() => {});
    }
  };
  if (!tasks.length && !open && !offline) return null;
  const heading = en ? 'Delegated tasks' : '委派任务';
  const numbers = en ? `${active.length} running, ${waiting.length} waiting, ${tasks.length} total`
    : `${active.length} 项执行中，${waiting.length} 项等待处理，共 ${tasks.length} 项`;
  const cancel = en ? 'Cancel' : '取消';
  const seeAll = en ? 'View all' : '查看全部';
  const stop = en ? 'Stop' : '停止';
  const supplement = en ? 'Add instructions' : '补充要求';
  const reassign = en ? 'Reassign' : '改派';
  const children = new Map<string, AssistantTask[]>();
  for (const task of tasks) {
    const siblings = children.get(task.parentId) ?? [];
    siblings.push(task);
    children.set(task.parentId, siblings);
  }
  function branch(parent: string, depth: number) {
    const entries = children.get(parent);
    if (!entries) return null;
    return <ul className={depth && depth <= 4 ? 'ml-2 border-l border-[var(--tc-edge)] pl-2' : ''}>
      {[...entries].reverse().map(task => {
        const running = task.status === 'running';
        const frozen = task.status === 'paused';
        const candidates = agents.filter(a => a.id !== task.agentId).map(a => ({ label: a.name, value: a.id }));
        const current = editor?.task.id === task.id ? editor : undefined;
        const disabled = busy || offline || !!stopTargets || task.status === 'starting';
        return <li key={task.id} data-assistant-task={task.id} data-state={task.status}>
          <div className="flex flex-wrap items-center gap-2 border-b border-[var(--tc-divider)] py-2">
            <button type="button" className="flex min-w-0 max-w-full flex-[1_1_220px] items-center gap-2 rounded text-left"
              title={task.prompt || task.title} onClick={() => go(task)}>
              {depth > 0 && <CornerDownRight size={14} aria-hidden="true" className="shrink-0 text-[var(--td-text-color-secondary)]" />}
              <AgentAvatar id={task.agentId} name={task.agentName} tileSize={20} />
              <span className="min-w-0">
                <span className="block truncate text-body font-medium">{task.title}</span>
                <span className="flex flex-wrap items-center gap-x-2 text-secondary text-[var(--td-text-color-secondary)]">
                  <span>{task.agentName}</span>
                  <span className={task.status === 'failed' ? 'text-[var(--td-error-color)]' : undefined}>{status(task)}</span>
                  {task.elapsedMs !== undefined && <span className="tabular-nums">{time(task.elapsedMs)}</span>}
                </span>
              </span>
            </button>
            <div className="flex flex-wrap gap-1">
              <CompactButton variant="outline" disabled={disabled} onClick={() => setEditor({ task, action: 'supplement', value: '' })}>{supplement}</CompactButton>
              {running && <CompactButton variant="outline" disabled={disabled} onClick={() => void send('pause', [task])}>{en ? 'Pause' : '暂停'}</CompactButton>}
              {frozen && <CompactButton theme="primary" disabled={disabled} onClick={() => void send('resume', [task])}>{en ? 'Resume' : '继续'}</CompactButton>}
              {(running || frozen) && <CompactButton variant="outline" disabled={disabled} onClick={() => setStopTargets([task])}>{stop}</CompactButton>}
              {retryableTask(task) && <CompactButton variant="outline" disabled={disabled} onClick={() => void send('retry', [task])}>{en ? 'Retry' : '重试'}</CompactButton>}
              {!running && task.prompt && <CompactButton variant="outline" disabled={disabled || !candidates.length}
                onClick={() => setEditor({ task, action: 'reassign', value: candidates[0].value })}>{reassign}</CompactButton>}
            </div>
            {current && <form className="flex w-full flex-wrap items-center gap-2" onSubmit={event => {
              event.preventDefault();
              void send(current.action, [current.action === 'supplement' ? task : current.task], current.value);
            }}>
              {current.action === 'supplement'
                ? <textarea className="tc-input min-h-16 w-full resize-y px-2 py-1" maxLength={12000} aria-label={supplement} autoFocus
                    value={current.value} onChange={e => setEditor({ ...current, value: e.currentTarget.value })} />
                : <>
                  <p className="w-full break-words text-caption text-[var(--td-text-color-secondary)]">
                    {en ? 'Continue in this session with the selected agent' : '将原任务交给所选成员，在当前会话继续执行'}<br />{task.prompt}
                  </p>
                  <EnumSelect label={reassign} size="compact" value={current.value} options={candidates}
                    onChange={value => setEditor({ ...current, value })} />
                </>}
              <CompactButton variant="outline" disabled={busy} onClick={() => setEditor(undefined)}>{cancel}</CompactButton>
              <CompactButton type="submit" theme="primary" disabled={disabled || !current.value.trim() || (current.action === 'reassign' && current.task.version !== task.version)}>
                {current.action === 'reassign' ? reassign : running ? (en ? 'Queue' : '加入队列') : (en ? 'Send' : '发送')}
              </CompactButton>
            </form>}
          </div>
          {branch(task.id, depth + 1)}
        </li>;
      })}
    </ul>;
  }

  return <section className="shrink-0 border-b border-[var(--tc-divider)] px-4 py-1.5" data-assistant-tree aria-label={heading}>
    <div className="tc-chat-column flex min-w-0 items-center gap-2">
      <ListTree size={16} aria-hidden="true" className="shrink-0" />
      <button type="button" className="min-w-0 flex-1 truncate text-left text-secondary" onClick={() => setOpen(true)}>
        {offline ? (en ? 'Could not refresh tasks' : '任务刷新失败') : heading + '  ' + numbers}
      </button>
      <CompactButton variant="outline" onClick={() => setOpen(true)}>{seeAll}</CompactButton>
    </div>
    {open && <FeatureDialog title={heading} subtitle={numbers} width={740} height={550} anchor="data-assistant-tree-dialog"
      onClose={close} actions={<button type="button" className="tc-icon-btn size-8" onClick={() => void refresh()}
        aria-label={en ? 'Refresh' : '刷新'} title={en ? 'Refresh' : '刷新'}><RotateCw size={16} /></button>}>
      <div className="clab-feature-body flex-1">
        {branch(ASSISTANT_SESSION_ID, 0)}
        {!tasks.length && <p className="tc-hint">{en ? 'No delegated tasks' : '还没有委派任务'}</p>}
      </div>
      {(error || offline) && <p role="alert" className="max-h-20 overflow-y-auto break-words px-5 py-2 text-caption text-[var(--td-error-color)]">
        {error || (en ? 'Could not refresh tasks' : '任务刷新失败')}
      </p>}
      {!!(stopTargets || stoppable.length) && <div className="clab-feature-footer flex-wrap">
        {stopTargets ? <>
          <span className="mr-auto text-caption">{en ? 'Stop selected tasks and their delegated work?' : '停止所选任务及其派发的下级任务？'}</span>
          <CompactButton variant="outline" onClick={() => setStopTargets(undefined)}>{cancel}</CompactButton>
          <CompactButton theme="danger" disabled={busy || offline} onClick={() => void send('stop', stopTargets)}>{en ? 'Confirm stop' : '确认停止'}</CompactButton>
        </> : <>
          {!!active.length && <CompactButton variant="outline" disabled={busy || offline} onClick={() => void send('pause', active)}>{en ? 'Pause all' : '暂停全部'}</CompactButton>}
          {!!paused.length && <CompactButton variant="outline" disabled={busy || offline} onClick={() => void send('resume', paused)}>{en ? 'Resume all' : '继续全部'}</CompactButton>}
          <CompactButton variant="outline" disabled={busy || offline} onClick={() => setStopTargets(stoppable)}>{en ? 'Stop all' : '停止全部'}</CompactButton>
        </>}
      </div>}
    </FeatureDialog>}
  </section>;
}
