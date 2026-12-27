import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Diff, Undo2 } from 'lucide-react';
import type { TurnEditSummary } from '../../shared/turn-review-diff';
import { api } from '../api';
import { useTranslation } from '../i18n';
import './turn-edits.css';

type Edit = TurnEditSummary['files'][number];
const PREVIEW_ROWS = 5;

function Counts({ added, removed }: Pick<Edit, 'added' | 'removed'>) {
  const { t } = useTranslation();
  if (added == null || removed == null) return <span className="tc-edits-note">{t('chat.edits.unknown')}</span>;
  return <span className="tc-edits-counts" dir="ltr"><span>+{added}</span> <span>-{removed}</span></span>;
}

function EditCard({ summary, messageId, onOpen, onUndo, busy, failed }: {
  summary: TurnEditSummary;
  messageId: string;
  onOpen?: (id?: string) => void;
  onUndo?: (ids: string[]) => void;
  busy?: boolean;
  failed?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { files } = summary;
  const pending = files.filter(file => !file.reverted);
  const counted = files.every(file => file.added != null && file.removed != null);
  const visible = expanded || confirm ? files : files.slice(0, PREVIEW_ROWS);
  const title = t(files.length === 1 ? 'chat.edits.single' : 'chat.edits.title', { count: files.length });
  const undo = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (confirm) cancel.current?.focus({ preventScroll: true }); }, [confirm]);
  function dismiss() {
    setConfirm(false);
    requestAnimationFrame(() => undo.current?.focus({ preventScroll: true }));
  }
  return <section className="tc-edits" data-turn-edits={messageId} aria-label={title} aria-busy={busy}
    onKeyDown={event => {
      if (confirm && event.key === 'Escape') { event.stopPropagation(); dismiss(); }
    }}>
    <div className="tc-edits-head">
      <span className="tc-edits-icon" title={summary.partial ? t('chat.edits.partial') : undefined}>
        <Diff size={18} strokeWidth={3} aria-hidden="true" />
        {summary.partial && <span className="sr-only">{t('chat.edits.partial')}</span>}
      </span>
      <div className="tc-edits-heading">
        <strong>{title}</strong>
        {counted && <Counts added={files.reduce((sum, file) => sum + file.added!, 0)}
          removed={files.reduce((sum, file) => sum + file.removed!, 0)} />}
        {!onOpen && <span className="tc-edits-note">{t('chat.edits.reported')}</span>}
      </div>
      {onOpen && <div className="tc-edits-actions">
        {!pending.length ? <span role="status">{t('chat.edits.undone')}</span> :
          <button type="button" ref={undo} data-edit-undo disabled={busy || !onUndo || confirm}
            onClick={() => setConfirm(true)}>{t('chat.edits.undo')} <Undo2 size={14} aria-hidden="true" /></button>}
        <button type="button" className="tc-btn-secondary" data-turn-review={messageId} disabled={busy}
          onClick={() => { setConfirm(false); onOpen(); }}>{t('chat.edits.review')}</button>
      </div>}
    </div>
    {confirm && <div className="tc-edits-confirm" role="group" aria-label={t('chat.edits.confirm')}>
      {summary.partial && <span>{t('chat.edits.partial')}</span>}
      <span>{t('chat.edits.warning', { count: pending.length })}</span>
      <button type="button" className="tc-btn-secondary" ref={cancel} onClick={dismiss}>{t('chat.review.cancelRevert')}</button>
      <button type="button" className="tc-btn-secondary" data-edit-confirm disabled={!onUndo || busy}
        onClick={() => { setConfirm(false); onUndo?.(pending.map(file => file.id)); }}>{t('chat.edits.confirm')}</button>
    </div>}
    {failed && <p className="tc-edits-note" role="alert">{t('chat.edits.failed')}</p>}
    <div className="tc-edits-files">
      {visible.map(file => {
        const path = file.path.replace(/\\/g, '/');
        const cut = path.lastIndexOf('/') + 1;
        const content = <>
          <span className="tc-edits-path" dir="ltr">
            {cut > 0 && <span>{path.slice(0, cut)}</span>}<bdi>{path.slice(cut)}</bdi>
          </span>
          {file.reverted || file.partiallyReverted
            ? <span className="tc-edits-note">{t(file.reverted ? 'chat.edits.undone' : 'chat.edits.partialUndo')}</span>
            : onOpen && <Counts added={file.added} removed={file.removed} />}
        </>;
        return onOpen ? <button type="button" key={file.id} title={file.path} disabled={busy} data-edit-file={file.id}
          onClick={() => { setConfirm(false); onOpen(file.id); }}>{content}</button>
          : <div key={file.id} title={file.path}>{content}</div>;
      })}
      {files.length > PREVIEW_ROWS && !confirm && <button type="button" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? t('chat.edits.showLess')
          : t('chat.edits.showMore', { count: files.length - PREVIEW_ROWS })}</button>}
    </div>
  </section>;
}

export function ReportedTurnEdits({ paths, messageId }: { paths: string[]; messageId: string }) {
  return <EditCard messageId={messageId} summary={{ partial: false, files: paths.map(path =>
    ({ id: path, path, added: null, removed: null, reverted: false, partiallyReverted: false })) }} />;
}

// Only request a summary near the viewport. Full snapshots stay behind the review action.
export function TurnEdits({ url, messageId, pending, revision, fallback, onOpen, onUpdated }: {
  url: string;
  messageId: string;
  pending: boolean;
  revision: number;
  fallback: ReactNode;
  onOpen: (id?: string) => void;
  onUpdated: () => void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [summary, setSummary] = useState<TurnEditSummary>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!anchor.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: '320px' });
    observer.observe(anchor.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void api.get(url, { signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const data = await response.json() as TurnEditSummary;
      if (!controller.signal.aborted && data?.files?.length) setSummary(data);
    }).catch(() => { /* Retain the original review action if the preview is unavailable. */ });
    return () => controller.abort();
  }, [visible, url, revision, reload]);
  async function undo(ids: string[]) {
    if (busy || pending) return;
    setBusy(true);
    setFailed(false);
    try {
      const response = await api.post(url + '/revert', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: ids }),
      });
      if (!response.ok || !(await response.json()).ok) throw new Error('revert');
      setSummary(previous => previous && ({ ...previous, files: previous.files.map(file => ({ ...file, reverted: true })) }));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      setReload(value => value + 1);
      onUpdated();
    }
  }
  return <div ref={anchor} className="min-w-0 w-full">
    {summary ? <EditCard summary={summary} messageId={messageId} onOpen={onOpen}
      busy={busy} failed={failed} onUndo={pending ? undefined : undo} /> : fallback}
  </div>;
}
