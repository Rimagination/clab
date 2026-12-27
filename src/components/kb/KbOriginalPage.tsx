import { useEffect, useRef, useState } from 'react';
import { FileSearch, Minus, Plus, X } from 'lucide-react';
import type { PDFDocumentLoadingTask } from 'unpdf/pdfjs';
import type { KbCitationRef } from '../../../shared/blocks';
import { citationPageLabel } from '../../../shared/kb-location';
import { noteDestination } from '../../../shared/knowledge-notes';
import { notesBridge } from '../../workspace';
import { api } from '../../api';
import { useTranslation } from '../../i18n';
import './kb-original-page.css';

interface Props {
  citation: Pick<KbCitationRef, 'locator' | 'sessionTitle' | 'sourceLabel' | 'snippet'>;
  target: { sessionId: string; messageId: string; citationId: string };
}

function OriginalDialog({ citation, target, onClose }: Props & { onClose: () => void }) {
  const { t, locale } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pageNumber, setPageNumber] = useState<number>();
  const [text, setText] = useState<{ kind: 'html' | 'indexed'; text: string }>();
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(100);
  const [attempt, setAttempt] = useState(0);
  const { sessionId, messageId, citationId } = target;
  const location = citationPageLabel({ ...citation, sourceType: 'native' }, locale);

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let task: PDFDocumentLoadingTask | undefined;
    setError('');
    setPageNumber(undefined);
    setText(undefined);
    async function load() {
      const response = await api.get(`/api/knowledge/citations/${[sessionId, messageId, citationId].map(encodeURIComponent).join('/')}/original`, { signal });
      if (!response.ok) {
        const reason = await response.json().catch(() => null);
        throw new Error(reason?.error || t('chat.kb.original.loadFailed'));
      }
      if (response.headers.get('content-type')?.includes('application/json')) {
        const original = await response.json();
        if ((original?.kind !== 'html' && original?.kind !== 'indexed') || typeof original.text !== 'string') {
          throw new Error(t('chat.kb.original.invalid'));
        }
        if (!signal.aborted) setText(original);
        return;
      }
      const number = Number(response.headers.get('x-clab-pdf-page'));
      if (!Number.isSafeInteger(number) || number < 1) throw new Error(t('chat.kb.original.noPage'));
      const [bytes, pdfjs] = await Promise.all([
        response.arrayBuffer(), import('unpdf/pdfjs'),
        import('unpdf').then(({ registerImageDecoders }) => registerImageDecoders()),
      ]);
      if (signal.aborted || !canvas.current) return;
      task = pdfjs.getDocument({data:new Uint8Array(bytes), useWorkerFetch:false, useWasm:false, enableXfa:false});
      const doc = await task.promise;
      if (signal.aborted) return;
      if (number > doc.numPages) throw new Error(t('chat.kb.original.pageMissing'));
      const page = await doc.getPage(number);
      if (signal.aborted || !canvas.current) return;
      const size = page.getViewport({ scale:1 });
      const scale = Math.min(1800 / size.width, 2550 / size.height);
      const viewport = page.getViewport({ scale });
      const el = canvas.current;
      el.width = Math.ceil(viewport.width);
      el.height = Math.ceil(viewport.height);
      await page.render({canvas:el, viewport}).promise;
      if (!signal.aborted) setPageNumber(number);
    }
    void load().catch((err:unknown) => {
      if (!signal.aborted) setError(err instanceof Error ? err.message : t('chat.kb.original.renderFailed'));
    }).finally(() => {
      if (task && !task.destroyed) void task.destroy().catch(() => {});
    });
    return () => { controller.abort(); if (task && !task.destroyed) void task.destroy().catch(() => {}); };
  }, [sessionId, messageId, citationId, attempt, t]);
  return <dialog ref={dialog} className="kb-original-dialog" aria-label={t('chat.kb.original.view')} data-text-preview={text ? '' : undefined}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="kb-original-head">
      <div><strong>{citation.sessionTitle || t('chat.kb.original.title')}</strong>
        <small>{[citation.sourceLabel, pageNumber ? t('chat.kb.original.currentPage', { n: pageNumber }) : location].filter(Boolean).join('，')}</small>
      </div>
      {pageNumber && <div className="kb-original-zoom">
        <button type="button" aria-label={t('chat.kb.original.zoomOut')} onClick={() => setZoom(n => n - 25)} disabled={zoom <= 75}><Minus size={15}/></button>
        <span>{zoom}%</span>
        <button type="button" aria-label={t('chat.kb.original.zoomIn')} onClick={() => setZoom(n => n + 25)} disabled={zoom >= 250}><Plus size={15}/></button>
      </div>}
      <button type="button" className="kb-original-close" aria-label={t('chat.kb.original.close')} onClick={onClose}><X size={17}/></button>
    </div>
    <div className="kb-original-body">
      {error ? <div className="kb-original-status" role="alert"><p>{error}</p><button type="button" className="kb-link" onClick={() => setAttempt(n => n + 1)}>{t('chat.kb.original.retry')}</button></div>
        : !pageNumber && !text && <div className="kb-original-status" role="status">{t('chat.kb.original.loading')}</div>}
      {text && <blockquote className="kb-original-excerpt">
        <b>{text.kind === 'html' ? t('chat.kb.original.located') : t('chat.kb.original.indexed')}</b>{text.text}
      </blockquote>}
      <canvas ref={canvas} role="img" aria-label={pageNumber ? t('chat.kb.original.pdfAlt', { n: pageNumber }) : t('chat.kb.original.pdf')} hidden={!pageNumber}
        style={{ width:zoom+'%' }}/>
    </div>
    {citation.snippet && (!text || text.text !== citation.snippet) && <blockquote className="kb-original-snapshot">
      <b>{t('chat.kb.original.citationSnippet')}</b>{citation.snippet}
    </blockquote>}
  </dialog>;
}

export function KbOriginalPage({ visible = true, ...props }: Props & { visible?: boolean }) {
  const { t } = useTranslation();
  const { citation } = props;
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!visible) setOpen(false); }, [visible]);
  if (!citation.locator) return null;
  const { url, pageId } = noteDestination(citation.locator);
  const notion = /^https:\/\/www\.notion\.so\/[a-f\d]{32}(?:#[a-f\d]{32})?(?=$| · )/i.exec(citation.locator);
  if (notion) return <a className="kb-link" href={notion[0]} target="_blank" rel="noopener noreferrer">{t('chat.kb.original.openNotion')}</a>;
  return <>
    {url && <a className="kb-link" href={url} target="_blank" rel="noopener noreferrer">{t('settings.kb.feishu.open')}</a>}
    {pageId && notesBridge() && <button className="kb-link" type="button"
      onClick={async () => { if (!(await notesBridge()?.('page', pageId))) setOpen(true); }}>{t('settings.kb.onenote.open')}</button>}
    <button type="button" className="kb-link kb-original-trigger" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <FileSearch size={14} aria-hidden="true"/>{t('chat.kb.original.view')}
    </button>
    {visible && open && <OriginalDialog {...props} onClose={() => setOpen(false)}/>}
  </>;
}
