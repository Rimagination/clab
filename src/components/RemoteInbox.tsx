import { EnumSelect } from './EnumSelect';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { mobileChangeLabel, mobileTaskLabel, mobileWorkLabel, type MobileInbox, type MobileTask } from '../../shared/mobile-review';
import type { DeliveryChange, DeliveryFile } from '../../shared/mobile-review';
import { deliveryPreviewUrl } from '../../shared/delivery-preview';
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

function DeliveryPreview({ task, file }: { task: MobileTask; file: DeliveryChange }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const active = useRef(0);
  useEffect(() => () => { ++active.current; if (url) URL.revokeObjectURL(url); }, [url]);
  const pdf = file.mime === 'application/pdf';
  const load = async () => {
    const version = ++active.current;
    setLoading(true);
    setError('');
    try {
      const path = [task.id, 'runs', task.run.id, 'files', file.fileId!].map(encodeURIComponent).join('/');
      const data = await read<DeliveryFile>(endpoint + '/tasks/' + path);
      if (version === active.current) setUrl(deliveryPreviewUrl(file, data));
    } catch { if (version === active.current) setError('预览失败，请核对原主机和授权。'); }
    finally { if (version === active.current) setLoading(false); }
  };
  return <div className="grid min-w-0 gap-1">
    {url && (pdf
      ? <a className="flex min-h-11 items-center underline" target="_blank" rel="noopener noreferrer" href={url}>打开此版本 PDF</a>
      : <img className="max-w-full" src={url} alt={file.path} onError={() => setError('此图片无法显示。')} />)}
    {error && <p role="alert" className={note}>{error}</p>}
    <CompactButton variant="outline" disabled={loading} onClick={() => url ? setUrl('') : void load()}>
      {loading ? '正在读取…' : url ? '收起预览' : pdf ? '读取 PDF' : '预览图片'}
    </CompactButton>
  </div>;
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
  const [reports, setReports] = useState<MobileInbox['projectTasks']>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const request = useRef(0);
  const detailRequest = useRef(0);
  const reload = useCallback(async () => {
    const version = ++request.current;
    try {
      const result = await read<MobileInbox>(endpoint);
      if (version === request.current) { setData(result); setOffline(false); }
    } catch { if (version === request.current) setOffline(true); }
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer: number;
    const visible = async () => {
      window.clearTimeout(timer);
      if (document.hidden || stopped || busy) return;
      await reload();
      if (!stopped && !document.hidden) timer = window.setTimeout(visible, open ? 1200 : 15000);
    };
    void visible();
    document.addEventListener('visibilitychange', visible);
    return () => {
      stopped = true;
      request.current++;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [open, busy, reload]);

  const close = () => {
    ++detailRequest.current;
    setOpen(false); setTask(undefined); setReports(undefined); setError('');
  };
  const go = (id: string) => { close(); onOpen(id); };
  const showReports = async () => {
    if (busy) return;
    const version = ++detailRequest.current;
    setBusy(true);
    setError('');
    try {
      const list = await read<{ items: MobileInbox['projectTasks'] }>(endpoint + '/reports');
      if (version === detailRequest.current) { setTask(undefined); setReports(list.items ?? []); }
    } catch (err) { if (version === detailRequest.current) setError((err as Error).message); }
    finally { setBusy(false); }
  };
  const act = async (body?: object, taskId?: string, runId?: string) => {
    if (busy) return;
    const version = ++detailRequest.current;
    setBusy(true);
    setError('');
    try {
      if (body) {
        const r = await api.post(endpoint, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) {
          throw new Error((await r.json().catch(() => null))?.error || '操作未完成，请刷新后重试。');
        }
        if (r.headers.get('content-type')?.includes('text/event-stream')) {
          void r.body?.pipeTo(new WritableStream()).then(reload).catch(() => {});
        }
      }
      const query = runId ? '?runId=' + encodeURIComponent(runId) : '';
      const next = taskId ? await read<MobileTask>(endpoint + '/tasks/' + encodeURIComponent(taskId) + query) : undefined;
      if (version === detailRequest.current) setTask(next);
    } catch (err) { if (version === detailRequest.current) setError((err as Error).message); }
    finally { setBusy(false); }
  };
  const blocked = busy || offline;
  const run = task?.run;
  const historical = !!task?.versions?.length && task.versions[0].id !== run?.id;
  return <>
    <CompactButton variant="outline" className="shrink-0" onClick={() => setOpen(true)} data-open-remote-inbox>
      待处理{data?.count ? ' ' + data.count : ''}
    </CompactButton>
    {open && <FeatureDialog title={task ? '项目任务' : reports ? '报告与交付物' : '待处理'} subtitle="当前配对的原主机" anchor="data-remote-inbox"
      width={520} height={630} onClose={close} actions={<button className="tc-icon-btn size-8" type="button" aria-label="刷新"
        title="刷新" disabled={busy} onClick={() => reports && !task ? void showReports() : void act(undefined, task?.id)}><RefreshCw size={16} /></button>}>
      {(error || offline) && <p role="alert" className="px-4 py-2 text-body text-[var(--td-error-color)]">{error || '待处理事项刷新失败'}</p>}
      <div className="clab-feature-body flex-1">
        {task && run ? <article className={card} key={run.id}>
          <p className={note}>{task.projectName}　{run.agentId}　{mobileTaskLabel[run.status]}</p>
          <h3 className="font-medium">{task.title}</h3>
          {!!task.versions?.length && <EnumSelect size="field" label="交付版本" showHints
            disabled={blocked} value={run.id} onChange={id => void act(undefined, task.id, id)}
            options={task.versions.map((v, i) => ({
              value: v.id, label: '第 ' + v.number + ' 版（' + (i ? '历史记录' : '最新') + '）',
              hint: new Date(v.startedAt).toLocaleString(),
            }))} />}
          {task.note && <p className={note}>本轮要求　{task.note}</p>}
          {[run.progress, run.error, run.result !== run.error && run.result].map((line, i) =>
            line && <p className="whitespace-pre-wrap" key={i}>{line}</p>)}
          {task.resultTruncated && <p className={note}>其余内容请查看执行会话。</p>}
          {!!run.fileCount && <div>
            <p>{run.fileCount} 个文件有改动</p>
            {task.changes?.map((file, i) => <div className="my-1" key={i}>
              <p className={note}>{file.reverted ? '已撤销' : mobileChangeLabel[file.kind]}　{file.path}</p>
              {file.preview && <details><summary>预览文本</summary><pre className={note}>{file.preview}</pre></details>}
              {file.fileId && <DeliveryPreview key={file.fileId} file={file} task={task} />}
              {file.diff && <details><summary>{task.previousRunId ? '与上一版比较' : '查看本轮差异'}</summary><pre className={note}>{file.diff}</pre></details>}
              {file.limited && <p className={note}>预览不完整，请在原主机核对。</p>}
            </div>)}
            {run.fileCount > (task.changes?.length ?? 0) && <p className={note}>仅显示部分改动，请在原主机核对完整记录。</p>}
          </div>}
          {run.sessionId && <CompactButton variant="outline" onClick={() => go(run.sessionId!)}>打开执行会话</CompactButton>}
          {!historical && run.status === 'review' && <CompactButton disabled={blocked} theme="primary" onClick={() => void act({
            action: 'project-task-accept', taskId: task.id, runId: run.id,
          }, task.id)}>确认验收</CompactButton>}
          {!historical && ['review', 'failed'].includes(run.status) && <Reply submit={run.status === 'failed' ? '接着执行' : '交回 Agent 处理'}
            busy={blocked} optional={run.status === 'failed'} limit={6000} onSend={note => void act({
              action: 'project-task-continue', taskId: task.id, runId: run.id, note,
            }, task.id)} />}
          <CompactButton variant="outline" disabled={busy} onClick={() => reports ? void showReports() : void act()}>
            {reports ? '返回报告与交付物' : '返回待处理'}
          </CompactButton>
        </article> : reports ? <>
          <CompactButton variant="outline" disabled={busy} onClick={() => setReports(undefined)}>返回待处理</CompactButton>
          {!reports.length && <p className={note}>暂无项目报告。</p>}
          {reports.map(t => <article key={t.id} className={card}>
            <p className={note}>{t.projectName}　{mobileTaskLabel[t.status]}</p>
            <h3>{t.title}</h3>
            <CompactButton variant="outline" disabled={blocked} onClick={() => void act(undefined, t.id)}>查看报告</CompactButton>
          </article>)}
        </> : <>
          <CompactButton variant="outline" disabled={blocked} onClick={() => void showReports()}>报告与交付物</CompactButton>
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

