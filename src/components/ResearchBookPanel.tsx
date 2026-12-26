import { Fragment, useEffect, useRef, useState } from 'react';
import { BookOpen, Download } from 'lucide-react';
import { BOOK_STAGES, type BookArtifact, type BookChapter, type BookStage, type ResearchBook } from '../../shared/research-book';
import { conversationAgentLabel } from '../../shared/conversation-agent';
import { api } from '../api';
import { BookChangesPanel } from './BookChangesPanel';

const STATUS = { idle: '待推进', running: '推进中', failed: '可继续', complete: '已完成', decision: '待你决定', stale: '稿件已更新' };
const ARTIFACTS: Record<BookArtifact, string> = {
  before: '原稿', after: '修订稿', figure: '配图 SVG', record: '核查记录', adopted: '采纳稿', 'adopted-figure': '采纳稿配图',
  'image-sources': '图源清单', layout: 'Markdown 排版稿',
};
const muted = 'text-[var(--td-text-color-secondary)]';
const rule = 'border-b border-[var(--tc-edge)]';

async function bookResponse(response: Response): Promise<ResearchBook> {
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '章节操作失败。');
  return data;
}

export function ResearchBookPanel({ sessionId, focusChapter }: { sessionId: string; focusChapter?: string }) {
  const path = `/api/research/${encodeURIComponent(sessionId)}/book`;
  const [book, setBook] = useState<ResearchBook>();
  const [opened, setOpened] = useState(focusChapter ?? '');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [answer, setAnswer] = useState('');
  const revision = useRef(0);
  const form = useRef<HTMLTextAreaElement>(null);
  const running = book?.chapters.some(chapter => chapter.status === 'running') ?? false;
  const selectedDecision = book?.chapters.find(chapter => chapter.id === opened)?.decision?.id;

  useEffect(() => {
    if (focusChapter) setOpened(focusChapter);
  }, [focusChapter]);

  useEffect(() => {
    if (focusChapter === opened && selectedDecision) form.current?.focus();
  }, [focusChapter, opened, selectedDecision]);

  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      const current = revision.current;
      try {
        const data = await bookResponse(await api.get(path, { signal: controller.signal }));
        if (!controller.signal.aborted && current === revision.current) setBook(data);
      } catch (cause) {
        if (!controller.signal.aborted && current === revision.current) setError(String((cause as Error).message));
      }
    }
    void refresh();
    const timer = setInterval(refresh, running ? 1600 : 6000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [path, running]);

  async function submit(chapter: BookChapter, text?: string) {
    if (busy) return;
    setBusy(chapter.id);
    setError('');
    setOpened(chapter.id);
    revision.current++;
    try {
      const decision = text !== undefined && chapter.decision;
      const action = decision ? `decision/${encodeURIComponent(decision.id)}` : 'advance';
      const response = await api.post(`${path}/${chapter.id}/${action}`, decision ? {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      } : undefined);
      const data = await bookResponse(response);
      revision.current++;
      setBook(data);
      if (decision) {
        setAnswer('');
        window.dispatchEvent(new Event('clab:attention-changed'));
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy('');
    }
  }

  async function download(chapter: BookChapter, artifact: BookArtifact) {
    setError('');
    try {
      const response = await api.get(`${path}/${chapter.id}/artifact/${artifact}`);
      if (!response.ok) throw new Error('产物暂不可下载。');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = artifact === 'figure' || artifact === 'adopted-figure' ? `${artifact}.svg` :
        artifact === 'record' ? `${chapter.id}-record.json` : `${chapter.id}-${artifact}.md`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }

  return <section aria-label="章节表" className="grid gap-3">
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <h3 className="flex items-center gap-2 text-title font-semibold"><BookOpen aria-hidden="true" size={17} />章节表</h3>
      {book && book.chapters.length > 0 && <span className={`text-caption ${muted}`}>
        {book.chapters.filter(chapter => chapter.hasDraft).length} / {book.chapters.length} 章已有稿件
      </span>}
    </header>
    {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
    {!book && !error && <p role="status" className={muted}>正在读取章节…</p>}
    {book && book.chapters.length === 0 && <p className={muted}>在课题组项目的 outline.md 中添加章节，在 drafts 中保存对应的 ch01.md 等稿件。</p>}
    {book && book.chapters.length > 0 && <>
      {book.missingMembers.length > 0 && <p className={muted}>请邀请 {book.missingMembers.join('、')} 加入课题组。</p>}
      <table className="w-full table-fixed text-left" aria-label="书稿章节">
        <thead className={`text-caption ${muted}`}><tr className={rule}>
          <th scope="col" className="py-2 font-medium">章节</th>
          <th scope="col" className="w-24 py-2 font-medium sm:w-28">状态</th>
          <th scope="col" className="w-24 py-2 text-right font-medium sm:w-32">操作</th>
        </tr></thead>
        <tbody>
          {book.chapters.map((chapter, index) => {
            const expanded = opened === chapter.id;
            const hasRun = chapter.artifacts.length > 0;
            const canAdvance = chapter.hasDraft && ['idle', 'failed', 'stale'].includes(chapter.status);
            return <Fragment key={chapter.id}>
              <tr className={rule}>
                <th scope="row" className="py-2.5 pr-2 font-medium">
                  <span className={`mr-2 text-caption tabular-nums ${muted}`}>{Number(chapter.id.slice(2)) || index + 1}</span>{chapter.title}
                </th>
                <td className={`py-2.5 text-caption ${chapter.status === 'decision' ? 'font-semibold text-[var(--td-brand-color)]' : muted}`}>
                  {chapter.status === 'failed' ? <button type="button" aria-expanded={expanded} className="underline underline-offset-2"
                    onClick={() => setOpened(expanded ? '' : chapter.id)}>{STATUS.failed}</button> : chapter.hasDraft ? STATUS[chapter.status] : '待写'}
                </td>
                <td className="py-2 text-right">
                  {canAdvance ? <button type="button" className="tc-btn-secondary whitespace-nowrap" aria-label={`推进本章，${chapter.title}`}
                    disabled={!!busy || running || (chapter.missingMembers ?? book.missingMembers).length > 0} onClick={() => void submit(chapter)}>
                    {chapter.status === 'failed' ? '继续推进' : '推进本章'}
                  </button> : hasRun && <button type="button" className="tc-btn-secondary whitespace-nowrap" aria-expanded={expanded}
                    onClick={() => { setOpened(expanded ? '' : chapter.id); setAnswer(''); }}>
                    {expanded ? '收起' : chapter.decision ? '答复' : '查看'}
                  </button>}
                </td>
              </tr>
              {expanded && hasRun && <tr className={rule}><td colSpan={3} className="py-3">
                <div className="grid gap-3 rounded-lg border border-[var(--tc-edge)] px-3 py-3 sm:px-4">
                  {chapter.elapsedMs !== undefined && (
                    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-caption" aria-label="章节运行用量">
                      <div className="flex gap-2"><dt className={muted}>总耗时</dt><dd>{(chapter.elapsedMs / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} 秒</dd></div>
                      <div className="flex gap-2"><dt className={muted}>总 Token</dt><dd>{chapter.totalTokens?.toLocaleString() ?? '未完整上报'}</dd></div>
                    </dl>
                  )}
                  {!!chapter.instructions?.length && <div className="grid gap-1 text-caption">
                    <h4 className="font-medium">群聊编辑要求（稿件 {chapter.sourceVersion?.slice(0, 8)}</h4>
                    <ul className="grid gap-1">
                      {chapter.instructions.map(instruction => <li key={instruction.messageId}
                        className={`whitespace-pre-wrap break-words ${muted}`}>{instruction.text}</li>)}
                    </ul>
                  </div>}
                  <ul aria-label="章节运行步骤" className="grid gap-1 text-caption">
                    {(Object.keys(BOOK_STAGES) as BookStage[]).map(key => {
                      const step = chapter.stages[key];
                      const owner = chapter.owners?.[key];
                      if (!step && !owner && (key === 'layout' || key === 'imageSearch')) return null;
                      const status = step?.status === 'done' ? '完成' : step?.status === 'running' ? '进行中' : step?.error ? '失败' : '待运行';
                      return <li key={key} className="grid gap-1 sm:grid-cols-[11rem_1fr]">
                        <span>{BOOK_STAGES[key]}{owner ? ' ' + conversationAgentLabel(owner) : ''}</span><span className={muted}>{status}
                          {step?.attempts?.some(attempt => attempt.kind === 'short') ? '，已用短请求重试' : ''}
                          {step?.error ? `：${step.error}` : ''}</span>
                      </li>;
                    })}
                  </ul>
                  <div className="flex flex-wrap gap-2">
                    {chapter.artifacts.map(artifact => <button key={artifact} type="button" className="tc-btn-secondary"
                      onClick={() => void download(chapter, artifact)}><Download size={14} aria-hidden="true" />
                      {artifact === 'after' && chapter.status !== 'complete' ? '候选修订稿' : ARTIFACTS[artifact]}</button>)}
                    {canAdvance && <button type="button" className={`inline-flex h-8 items-center text-secondary ${muted}`} onClick={() => setOpened('')}>收起</button>}
                  </div>
                  {chapter.status === 'complete' && <BookChangesPanel path={`${path}/${chapter.id}`} onAdopted={withFigure => {
                    revision.current++;
                    setBook(current => current && { ...current, chapters: current.chapters.map(row =>
                      row.id !== chapter.id ? row : { ...row, artifacts: [
                        ...row.artifacts.filter(artifact => artifact !== 'adopted' && artifact !== 'adopted-figure'),
                        'adopted', ...(withFigure ? ['adopted-figure' as const] : []),
                      ] }) });
                  }} />}
                  {chapter.decision && <form className="grid gap-2 border-t border-[var(--tc-edge)] pt-3" onSubmit={event => {
                    event.preventDefault();
                    if (answer.trim()) void submit(chapter, answer);
                  }}>
                    <p className="font-semibold">{chapter.decision.question}</p>
                    <p className={muted}>{chapter.decision.reason}</p>
                    <div className="flex flex-wrap gap-2">
                      {chapter.decision.options.map(option => <button type="button" key={option}
                        className="tc-btn-secondary whitespace-normal text-left" onClick={() => setAnswer(option)}>{option}</button>)}
                    </div>
                    <textarea ref={form} aria-label="你的答复" className="tc-input resize-y px-3 py-2" rows={2}
                      maxLength={1000} value={answer} onChange={event => setAnswer(event.target.value)} />
                    <button type="submit" className="tc-btn-brand justify-self-end" disabled={!!busy || running || !answer.trim()}>答复并继续</button>
                  </form>}
                </div>
              </td></tr>}
            </Fragment>;
          })}
        </tbody>
      </table>
    </>}
  </section>;
}
