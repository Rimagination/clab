import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { mobileChangeLabel, mobileTaskLabel, mobileWorkLabel, type MobileInbox, type MobileTask } from '../../shared/mobile-review';
import { api } from '../api';
import { CompactButton } from './CompactButton';
import { FeatureDialog } from './FeatureDialog';

const endpoint = '/api/remote/review';
const card = 'grid min-w-0 gap-2 border-b border-[var(--tc-edge)] py-3 text-body [overflow-wrap:anywhere]';
const note = 'whitespace-pre-wrap text-secondary text-[var(--td-text-color-secondary)]';
async function read<T>(path: string) {
  const response = await api.get(path, { cache: 'no-store' });
  if (!response.ok) throw new Error('原主机暂时无法读取，请刷新后重试。');
  return await response.json() as T;
}

function Reply({ submit, choices, busy, onSend, optional, limit = 1000 }: {
  submit: string; choices?: string[]; busy: boolean; onSend(text: string): void; optional?: boolean; limit?: number;
}) {
  const [text, setText] = useState('');
  return <form className="grid min-w-0 gap-2" onSubmit={e => { e.preventDefault(); onSend(text.trim()); }}>
    {choices?.length ? <div className="flex flex-wrap gap-2">{choices.map((choice, i) =>
      <CompactButton key={i} variant="outline" disabled={busy} onClick={() => setText(choice)}>{choice}</CompactButton>)}</div> : null}
    <textarea rows={2} maxLength={limit} required={!optional} aria-label={limit > 1000 ? '补充要求' : '答复'}
      placeholder={limit > 1000 ? optional ? '补充要求（可选）' : '写下要修改的地方' : '填写答复'}
      className="tc-input min-h-16 w-full px-2 py-1" value={text} onChange={e => setText(e.currentTarget.value)} />
    <CompactButton theme="primary" disabled={busy || !optional && !text.trim()} type="submit">{submit}</CompactButton>
  </form>;
}

export function RemoteInbox({ onOpen }: { onOpen(id: string): void }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<MobileInbox>();
  const [task, setTask] = useState<MobileTask>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const request = useRef(0);
  const reload = useCallback(async () => {
    const version = ++request.current;
    try {
      const result = await read<MobileInbox>(endpoint);
      if (version === request.current) { setData(result); setOffline(false); }
    } catch { if (version === request.current) setOffline(true); }
  }, []);
  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => { if (!document.hidden) void reload(); }, open ? 4000 : 15000);
    return () => { request.current++; window.clearInterval(timer); };
  }, [open, reload]);

  const close = () => { setOpen(false); setTask(undefined); setError(''); };
  const go = (id: string) => { close(); onOpen(id); };
  const act = async (body?: object, taskId?: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (body) {
        const r = await api.post(endpoint, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || '操作未完成，请刷新后重试。');
        if (r.headers.get('content-type')?.includes('text/event-stream')) {
          void r.body?.pipeTo(new WritableStream()).then(reload).catch(() => {});
        }
      }
      setTask(taskId ? await read<MobileTask>(endpoint + '/tasks/' + encodeURIComponent(taskId)) : undefined);
      await reload();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };
  const blocked = busy || offline;
  const run = task?.run;
  return <>
    <CompactButton variant="outline" className="shrink-0" onClick={() => setOpen(true)} data-open-remote-inbox>
      待处理{data?.count ? ' ' + data.count : ''}
    </CompactButton>
    {open && <FeatureDialog title={task ? '项目任务' : '待处理'} subtitle="当前配对的原主机" anchor="data-remote-inbox"
      width={520} height={630} onClose={close} actions={<button className="tc-icon-btn size-8" type="button" aria-label="刷新"
        title="刷新" disabled={busy} onClick={() => void act(undefined, task?.id)}><RefreshCw size={16} /></button>}>
      {(error || offline) && <p role="alert" className="px-4 py-2 text-body text-[var(--td-error-color)]">{error || '待处理事项刷新失败'}</p>}
      <div className="clab-feature-body flex-1">
        {task && run ? <article className={card} key={run.id}>
          <p className={note}>{task.projectName}　{run.agentId}　{mobileTaskLabel[run.status]}</p>
          <h3 className="font-medium">{task.title}</h3>
          {[run.progress, run.error, run.result !== run.error && run.result].map((line, i) =>
            line && <p className="whitespace-pre-wrap" key={i}>{line}</p>)}
          {task.resultTruncated && <p className={note}>其余内容请查看执行会话。</p>}
          {!!run.fileCount && <div>
            <p>{run.fileCount} 个文件有改动</p>
            {task.changes?.map((file, i) => <div className="my-1" key={i}>
              <p className={note}>{file.reverted ? '已撤销' : mobileChangeLabel[file.kind]}　{file.path}</p>
              {file.diff && <details><summary>查看本轮差异</summary><pre className="overflow-x-auto text-secondary">{file.diff}</pre></details>}
            </div>)}
            <p className={note}>仅显示本轮记录的前 40 项，完整差异请在原主机核对。</p>
          </div>}
          {run.sessionId && <CompactButton variant="outline" onClick={() => go(run.sessionId!)}>打开执行会话</CompactButton>}
          {run.status === 'review' && <CompactButton disabled={blocked} theme="primary" onClick={() => void act({
            action: 'project-task-accept', taskId: task.id, runId: run.id,
          }, task.id)}>确认验收</CompactButton>}
          {['review', 'failed'].includes(run.status) && <Reply submit={run.status === 'failed' ? '接着执行' : '交回 Agent 处理'}
            busy={blocked} optional={run.status === 'failed'} limit={6000} onSend={note => void act({
              action: 'project-task-continue', taskId: task.id, runId: run.id, note,
            }, task.id)} />}
          <CompactButton variant="outline" disabled={busy} onClick={() => void act()}>返回待处理</CompactButton>
        </article> : <>
          {!data && !offline && <p className={note}>正在读取原主机…</p>}
          {data?.count === 0 && <p className={note}>没有待处理事项。</p>}
          {data?.permissions.map(p => <article key={p.requestId} className={card}>
            <p className={note}>{p.sessionTitle}</p>
            <h3>{p.agentId} 请求使用 {p.toolName}</h3>
            <p className={note}>{p.inputSummary}</p>
            <div className="flex flex-wrap gap-2">
              {p.options.map(o => <button key={o.id} type="button" className="tc-permission-option"
                disabled={blocked} onClick={() => void act({ action: 'answer-permission', sessionId: p.sessionId, requestId: p.requestId, optionId: o.id })}>
                {o.kind === 'allow_once' ? '仅允许这次' : '拒绝'}</button>)}
              {!p.options.length && <p className={note}>请到原主机处理。</p>}
            </div>
          </article>)}
          {data?.research.map(({ sessionId, sessionTitle, decision }) => <article className={card} key={decision.id}>
            <p className={note}>{sessionTitle}</p><h3>{decision.question}</h3><p className={note}>{decision.reason}</p>
            <Reply submit="答复并继续" choices={decision.options} busy={blocked} onSend={text => void act({
              action: 'answer-attention', sessionId, decisionId: decision.id, text,
            })} />
          </article>)}
          {data?.projectTasks?.map(t => <article key={t.id} className={card}>
            <p className={note}>{t.projectName}　{mobileTaskLabel[t.status]}</p>
            <h3>{t.title}</h3>
            <CompactButton variant="outline" disabled={blocked} onClick={() => void act(undefined, t.id)}>查看原任务</CompactButton>
          </article>)}
          {data?.work?.map(({ title, id, sessionId, detail, kind, retry }) => <article key={id} className={card}>
            <p className={note}>{mobileWorkLabel[kind]}</p><h3>{title}</h3>
            {detail && <p className="whitespace-pre-wrap">{detail}</p>}
            {kind === 'question' && <Reply submit="答复成员" busy={blocked} onSend={text => void act({
              action: 'answer-question', id, sessionId, text,
            })} />}
            <div className="flex flex-wrap gap-2">
              <CompactButton variant="outline" onClick={() => go(sessionId)}>打开会话</CompactButton>
              {retry && <CompactButton variant="outline" disabled={blocked}
                onClick={() => void act({ action: 'retry-failure', sessionId, id })}>重试本轮</CompactButton>}
              {(kind === 'failed' || kind === 'interrupted') && <CompactButton variant="outline" disabled={blocked}
                onClick={() => void act({ action: 'review-failure', sessionId, id })}>标记已处理</CompactButton>}
            </div>
          </article>)}
        </>}
      </div>
    </FeatureDialog>}
  </>;
}

