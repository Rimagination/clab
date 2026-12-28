import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentLoadingTask } from 'unpdf/pdfjs';
import type { ProjectTaskRun, TaskSource, TaskToolRecord } from '../../shared/project-task';
import { mobileChangeLabel, type DeliveryChange, type DeliveryFile } from '../../shared/mobile-review';
import { deliveryPreviewBytes, deliveryPreviewUrl } from '../../shared/delivery-preview';
import { api } from '../api';
import { CompactButton } from './CompactButton';

type Detail = {
  result?: string; tools: TaskToolRecord[]; sources: TaskSource[];
  delivery?: { changes: DeliveryChange[]; previousRunId?: string; total: number };
};

function PdfPage({ bytes, name }: { bytes: Uint8Array; name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [number, setNumber] = useState(1);
  const [pages, setPages] = useState(0);
  const [error, setError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let task: PDFDocumentLoadingTask | undefined;
    const render = async () => {
      const [pdf] = await Promise.all([import('unpdf/pdfjs'), import('unpdf').then(m => m.registerImageDecoders())]);
      if (cancelled) return;
      task = pdf.getDocument({ data: bytes.slice(), useWorkerFetch: false, useWasm: false, enableXfa: false });
      const document = await task.promise;
      const page = await document.getPage(number);
      if (cancelled || !canvas.current) return;
      const size = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(1600 / size.width, 2200 / size.height) });
      canvas.current.width = Math.ceil(viewport.width);
      canvas.current.height = Math.ceil(viewport.height);
      await page.render({ canvas: canvas.current, viewport }).promise;
      if (!cancelled) setPages(document.numPages);
    };
    void render().catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; void task?.destroy().catch(() => {}); };
  }, [bytes, number]);
  if (error) return <p role="alert">无法显示 PDF，请到原工作区核对。</p>;
  return <div>
    <div className="flex items-center justify-between gap-2">
      <CompactButton variant="text" disabled={number === 1} onClick={() => setNumber(n => n - 1)}>上一页</CompactButton>
      {pages ? `${number} / ${pages}` : '正在读取…'}
      <CompactButton variant="text" disabled={number >= pages} onClick={() => setNumber(n => n + 1)}>下一页</CompactButton>
    </div>
    <canvas className="w-full" ref={canvas} aria-label={name} hidden={!pages} />
  </div>;
}

function FilePreview({ change, path }: { change: DeliveryChange; path: string }) {
  const [preview, setPreview] = useState('');
  const [pdf, setPdf] = useState<Uint8Array>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!change.fileId) return;
    const controller = new AbortController();
    let url = '';
    void api.get(path + '/files/' + encodeURIComponent(change.fileId), { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const file = await response.json() as DeliveryFile;
      if (!controller.signal.aborted) {
        if (change.mime === 'application/pdf') return setPdf(deliveryPreviewBytes(change, file));
        url = deliveryPreviewUrl(change, file);
        setPreview(url);
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [change.fileId, path]);
  return <div className="grid min-w-0 gap-2">
    {change.reverted && <p>此变更已撤销</p>}
    {change.fileId && (pdf ? <PdfPage name={change.path} bytes={pdf} /> : preview
      ? <img className="max-h-96 max-w-full" src={preview} alt={change.path} />
      : <p>{failed ? '无法读取文件快照' : '正在读取快照…'}</p>)}
    {change.preview && <pre>{change.preview}</pre>}
    {change.diff && <details open={!change.preview}><summary>查看差异</summary>
      <pre>{change.diff.split('\n').map((line, i) => <span key={i} data-diff={line[0]}>{line}{'\n'}</span>)}</pre>
    </details>}
    {change.limited && <p className="task-board-muted">快照或差异未完整保留，请到原工作区核对。</p>}
  </div>;
}

const status: Record<string, string> = {
  failed: '失败', completed: '已完成', cancelled: '已取消', interrupted: '已中断', running: '执行中', pending: '待执行',
};

export function TaskDelivery({ taskId, run, runs, onVersion, revision }: {
  taskId: string; run: ProjectTaskRun; runs: ProjectTaskRun[]; onVersion(id: string): void; revision: number;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState(false);
  const [file, setFile] = useState<string>();
  const [source, setSource] = useState('');
  const path = `/api/task-board/${taskId}/versions/${run.id}`;
  useEffect(() => {
    const controller = new AbortController();
    void api.get(path, { signal: controller.signal }).then(async r => {
      if (!r.ok) throw new Error();
      const data: Detail = await r.json();
      if (!controller.signal.aborted) { setDetail(data); setError(false); }
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [path, revision]);
  const delivery = detail?.delivery;
  const previous = runs.findIndex(r => r.id === delivery?.previousRunId);
  const result = detail?.result || run.result;
  const selected = delivery?.changes.find(c => c.path === file) ?? delivery?.changes[0];
  const reference = detail?.sources.find(s => s.citation === source);
  return <section className="task-board-delivery grid min-w-0 gap-3">
    {error && <p role="alert">无法读取本轮快照，请刷新重试。</p>}
    {result && <div className="grid min-w-0 gap-2">
      <strong>执行答复</strong>
      <p className="select-text whitespace-pre-wrap">{result.split(/(\[来源[：:][^\]\r\n]+\])/gu).map((part, i) =>
        detail?.sources.some(s => s.citation === part) ? <button key={i} className="task-board-link" onClick={() => setSource(part)}>{part}</button> : part)}</p>
      {!!detail?.sources.length && <div className="task-board-note">
        <strong>原始材料 · 本轮执行前</strong>
        <div className="flex flex-wrap gap-x-2">{detail.sources.map(s => <button key={s.citation} className="task-board-link" onClick={() => setSource(s.citation)}>{s.citation}</button>)}</div>
        {reference && <><span>{reference.citation}</span><pre>{reference.excerpt ?? '未匹配到允许留存的原文，请到原工作区核实。'}</pre></>}
      </div>}
    </div>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>本轮交付物{delivery ? ` · ${delivery.total}` : ''}</strong>
      {previous >= 0 && <CompactButton variant="text" onClick={() => onVersion(runs[previous].id)}>查看第 {runs.length - previous} 轮原件</CompactButton>}
    </div>
    {delivery && selected ? <>
      <div className="task-board-files">
        {delivery.changes.map(change => <button key={change.path} aria-pressed={selected.path === change.path}
          onClick={() => setFile(change.path)}>{mobileChangeLabel[change.kind]} · {change.path}</button>)}
      </div>
      {delivery.total > delivery.changes.length && <p className="task-board-muted">仅展示前 {delivery.changes.length} 项，可打开原会话核查其余文件。</p>}
      <FilePreview key={selected.path} change={selected} path={path} />
    </> : <p className="task-board-muted">{!detail ? '正在读取…' : delivery ? '本轮未记录文件变更' : '本轮没有可用的文件快照'}</p>}
    <strong>工具执行记录</strong>
    {detail && (!detail.tools.length ? <span className="task-board-muted">未记录工具调用，需人工核验上述答复。</span> :
      <div className="grid min-w-0 gap-1">{detail.tools.map((tool, i) => <details key={i}>
        <summary>{tool.name} · {status[tool.status] ?? tool.status} {tool.source === 'native' || tool.source === 'structured_cli' ? '' : '（来源待核实）'}</summary>
        {tool.command && <pre>{tool.command}</pre>}
        <pre>{tool.output || '无输出记录'}</pre>
      </details>)}<p className="task-board-muted">最近 60 条调用，每条显示末尾 1800 字。完整记录请打开原会话。</p></div>)}
  </section>;
}
