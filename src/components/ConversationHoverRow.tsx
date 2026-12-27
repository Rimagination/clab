import { useEffect, useId, useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { FolderClosed, Laptop } from 'lucide-react';
import { CHAT_ATTACHMENT_ONLY_PROMPT } from '../../shared/pasted-image';
import { conversationExcerpt } from '../../shared/conversation-preview';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { hoverCardPosition } from './hoverCardPosition';

interface Preview {
  title: string;
  updated?: Date | string | number | null;
  cwd?: string | null;
  host?: string;
  text?: string;
  url?: string;
  fallback?: string;
}

function relativeTime(date: Date, en: boolean) {
  const minutes = Math.floor((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return en ? 'Just now' : '刚刚';
  const format = new Intl.RelativeTimeFormat(en ? 'en' : 'zh-CN', { numeric: 'auto' });
  if (minutes < 60) return format.format(-minutes, 'minute');
  if (minutes < 1440) return format.format(-Math.floor(minutes / 60), 'hour');
  if (minutes < 10080) return format.format(-Math.floor(minutes / 1440), 'day');
  return date.toLocaleDateString(en ? 'en' : 'zh-CN', { month: 'short', day: 'numeric',
    ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}

function PreviewCard({ anchor, preview }: { anchor: HTMLElement; preview: Preview }) {
  const { locale, t } = useTranslation();
  const en = locale === 'en';
  const id = useId();
  const card = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<{ text: string; at?: string | number }>();
  const { url, title, cwd, host } = preview;
  useEffect(() => {
    if (!url) return;
    const request = new AbortController();
    api.get(url, { signal: request.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!request.signal.aborted) setResult(data);
    }).catch(() => {
      if (!request.signal.aborted) setResult({ text: '' });
    });
    return () => request.abort();
  }, [url]);

  const raw = conversationExcerpt(preview.text || result?.text);
  const text = raw === CHAT_ATTACHMENT_ONLY_PROMPT ? t('chat.turnNav.attachment') : raw;
  const summary = text || preview.fallback || (en ? 'No messages yet' : '暂无消息');
  const project = cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd;
  const date = new Date(result?.at ?? preview.updated ?? NaN);
  const loading = url && !result;
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    const pos = hoverCardPosition(anchor.getBoundingClientRect(), el.getBoundingClientRect());
    el.style.left = pos.left + 'px';
    el.style.top = pos.top + 'px';
  }, [anchor, summary, loading, project, host]);
  useEffect(() => {
    const focused = document.activeElement;
    if (!focused || !anchor.contains(focused)) return;
    const previous = focused.getAttribute('aria-describedby');
    focused.setAttribute('aria-describedby', previous ? previous + ' ' + id : id);
    return () => {
      if (previous) focused.setAttribute('aria-describedby', previous);
      else focused.removeAttribute('aria-describedby');
    };
  }, [anchor, id]);

  return createPortal(
    <div ref={card} id={id} role="tooltip" data-conversation-preview=""
      className="tc-pop-in pointer-events-none fixed z-50 w-[304px] max-w-[calc(100vw-16px)] overflow-hidden rounded-xl bg-[var(--tc-surface-raised)] text-[var(--td-text-color-secondary)]"
      style={{ border: '1px solid var(--tc-edge-strong)', boxShadow: 'var(--shadow-popup)' }}>
      <div className="px-3.5 py-3">
        <div className="flex items-baseline justify-between gap-3">
          <strong className="truncate text-body-lg font-semibold leading-5 text-[var(--td-text-color-primary)]">{title}</strong>
          {Number.isFinite(date.getTime()) && <time dateTime={date.toISOString()}
            className="shrink-0 text-secondary tabular-nums">{relativeTime(date, en)}</time>}
        </div>
        {loading ? <div className="mt-1.5 h-9" aria-busy="true" /> :
          <p className="mt-1.5 line-clamp-2 break-words text-body leading-[18px] [overflow-wrap:anywhere]">{summary}</p>}
      </div>
      <div className="grid gap-2 px-3.5 py-2.5 text-secondary leading-5" style={{ borderTop: '1px solid var(--tc-edge-strong)' }}>
        <div className="flex min-w-0 items-center gap-2"><FolderClosed size={14} className="shrink-0" aria-hidden="true" />
          <span className="truncate">{project || t('chat.filters.unassigned')}</span></div>
        <div className="flex min-w-0 items-center gap-2"><Laptop size={14} className="shrink-0" aria-hidden="true" />
          <span className="truncate">{host || (en ? 'Local' : '本地')}</span></div>
      </div>
    </div>, document.body);
}

// Keep the row itself as the anchor so list sizing and keyboard navigation stay unchanged.
export function ConversationHoverRow({ preview, children, ...props }: HTMLAttributes<HTMLDivElement> & { preview: Preview }) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  function close() {
    setVisible(false);
    setAnchor(null);
  }
  useEffect(() => {
    if (!anchor) return;
    const timer = window.setTimeout(() => setVisible(true), 320);
    const scroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(anchor)) close();
    };
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) close();
    };
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    document.addEventListener('keydown', dismiss);
    document.addEventListener('pointerdown', close, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('pointerdown', close, true);
    };
  }, [anchor]);
  const excluded = (target: EventTarget) => target instanceof Element &&
    target.closest('[data-agent-hover-anchor], .tc-conversation-row-actions, [data-preview-ignore]');
  return <div {...props}
    onPointerOver={event => {
      if (event.pointerType === 'touch' || event.buttons || excluded(event.target)) return close();
      setAnchor(event.currentTarget);
    }}
    onFocus={event => {
      if (event.target.matches(':focus-visible') && !excluded(event.target)) setAnchor(event.currentTarget);
    }}
    onBlur={close} onPointerLeave={close} onClickCapture={close} onContextMenuCapture={close}>
    {children}
    {visible && anchor && <PreviewCard key={preview.url} anchor={anchor} preview={preview} />}
  </div>;
}
