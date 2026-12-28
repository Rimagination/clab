import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Files, Search, X } from 'lucide-react';
import { splitChatAttachmentPaths } from '../../shared/pasted-image';
import { textOfBlocks } from '../../shared/blocks';
import type { Message } from '../types';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import { ConversationFiles } from './ConversationFiles';
import './conversation-navigator.css';

type Tool = 'chat-files' | 'chat-find';
const request = 'clab:conversation-tool';
export function openConversationTool(sessionId: string, tool: Tool) {
  window.dispatchEvent(new CustomEvent(request, { detail: { sessionId, tool } }));
}

interface Props {
  sessionId: string;
  messages: readonly Message[];
  writable: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  onBeforeJump(): void;
}

// Virtualized history keeps the anchors mounted, but not the rendered Markdown.
// Search only conversational text, never hidden reasoning or command output.
const bodies = new WeakMap<Message, string>();
function bodyOf(message: Message) {
  const cached = bodies.get(message);
  if (cached !== undefined) return cached;
  const text = message.role === 'user'
    ? splitChatAttachmentPaths(message.content)?.text ?? message.content
    : message.blocks?.length ? textOfBlocks(message.blocks) : message.content;
  if (!message.isStreaming) bodies.set(message, text);
  return text;
}

function findMessages(messages: readonly Message[], query: string) {
  const hits: { id: string; before: string; match: string; after: string }[] = [];
  const phrase = query.trim();
  if (!phrase) return hits;
  const pattern = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.note) continue;
    const body = bodyOf(message);
    const hit = pattern.exec(body);
    if (!hit) continue;
    const end = hit.index + hit[0].length;
    hits.push({ id: message.id, before: (hit.index > 32 ? '…' : '') + body.slice(Math.max(0, hit.index - 32), hit.index),
      match: hit[0], after: body.slice(end, end + 72) + (end + 72 < body.length ? '…' : '') });
  }
  return hits;
}

export function ConversationNavigator({ sessionId, messages, scrollRef, onBeforeJump, writable }: Props) {
  const { locale } = useTranslation();
  const en = locale === 'en';
  const [tool, setTool] = useState<Tool>();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState('');
  const [focus, refocus] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const highlight = useRef<HTMLElement>();
  const pendingJump = useRef<MutationObserver>();
  const clear = useCallback(() => {
    pendingJump.current?.disconnect();
    pendingJump.current = undefined;
    highlight.current?.removeAttribute('data-chat-located');
    highlight.current = undefined;
  }, []);
  const open = useCallback((next: Tool) => {
    setTool(next);
    refocus(i => i + 1);
  }, []);
  const close = useCallback(() => {
    clear();
    setTool(undefined);
  }, [clear]);
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.sessionId === sessionId) open(detail.tool);
    };
    const search = (event: KeyboardEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 'f' || event.altKey || event.shiftKey ||
          event.isComposing || event.defaultPrevented || !scrollRef.current?.getClientRects().length ||
          event.composedPath().some(node => node instanceof Element && node.matches(
            '.xterm, [data-terminal-host], .tc-term-search, [data-workspace-mode], .monaco-editor, .cm-editor, [role="dialog"]')) ||
          [...document.querySelectorAll('dialog[open],[aria-modal="true"]')].some(el => el.getClientRects().length)) return;
      event.preventDefault();
      open('chat-find');
    };
    window.addEventListener(request, show);
    // The chat sender's shadow root stops keydown bubbling from the textarea.
    window.addEventListener('keydown', search, true);
    return () => { clear(); window.removeEventListener(request, show); window.removeEventListener('keydown', search, true); };
  }, [sessionId, scrollRef, open, clear]);
  useEffect(() => {
    if (tool !== 'chat-find') return;
    const frame = requestAnimationFrame(() => input.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [tool, focus]);

  const locate = useCallback((id: string) => {
    const scroller = scrollRef.current;
    const row = scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    clear();
    if (!row || !scroller) return;
    const anchor = row.closest<HTMLElement>('[data-history-slot]') ?? row;
    onBeforeJump();
    highlight.current = anchor;
    anchor.setAttribute('data-chat-located', '');
    const align = () => {
      const offset = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const margin = Math.min(96, scroller.clientHeight / 5);
      scroller.scrollTo({ top: scroller.scrollTop + offset - margin, behavior: 'instant' });
    };
    // The first jump lands on a placeholder. Correct once when React mounts
    // the real row and its neighbours, unless the reader has scrolled away.
    if (anchor.hasAttribute('data-history-slot') && !anchor.firstElementChild) {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        const distance = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        if (Math.abs(distance) < scroller.clientHeight && highlight.current === anchor) align();
      });
      observer.observe(anchor, { childList: true });
      pendingJump.current = observer;
    }
    align();
  }, [clear, scrollRef, onBeforeJump]);

  const hits = useMemo(() => tool === 'chat-find' ? findMessages(messages, query) : [], [messages, query, tool]);
  const index = Math.max(0, hits.findIndex(hit => hit.id === selected));
  const hit = hits[index];
  const step = (delta: number) => {
    if (hits.length) setSelected(hits[(index + delta + hits.length) % hits.length].id);
  };
  useLayoutEffect(() => {
    if (tool !== 'chat-find') return;
    if (hit) {
      if (selected !== hit.id) setSelected(hit.id);
      locate(hit.id);
    } else clear();
  }, [hit?.id, query, tool, focus, locate, clear]);
  useEffect(() => {
    if (tool) return;
    const timeout = window.setTimeout(clear, 2200);
    return () => window.clearTimeout(timeout);
  }, [tool, clear]);
  if (tool === 'chat-files') return <ConversationFiles sessionId={sessionId} messages={messages} writable={writable}
    onClose={close} onLocate={id => { setTool(undefined); locate(id); }} />;
  if (!tool) return null;
  const title = en ? 'Find in chat' : '在会话中查找';
  const previous = en ? 'Previous message' : '上一条匹配消息';
  const next = en ? 'Next message' : '下一条匹配消息';
  const dismiss = en ? 'Close search' : '关闭查找';
  return <div className="tc-chat-find" data-chat-find role="search" aria-label={title}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); }
      if (e.key === 'Enter' && e.target === input.current) { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    }}>
    <div className="tc-chat-column">
      <div className="flex items-center gap-1">
        <label className="tc-input flex h-8 min-w-0 flex-1 items-center gap-2 px-2">
          <Search size={14} className="shrink-0" aria-hidden="true" />
          <input ref={input} value={query} type="text" maxLength={256} aria-label={title} placeholder={title}
            className="min-w-0 flex-1 bg-transparent outline-none"
            onChange={e => { setSelected(''); setQuery(e.target.value); }} />
          <span role="status" className="shrink-0 text-caption tabular-nums text-secondary">{query.trim() && (hit ? `${index + 1} / ${hits.length}` : '0')}</span>
        </label>
        <button className="tc-icon-btn" disabled={hits.length < 2} aria-label={previous} title={previous} onClick={() => step(-1)}><ChevronUp size={16} /></button>
        <button className="tc-icon-btn" disabled={hits.length < 2} aria-label={next} title={next} onClick={() => step(1)}><ChevronDown size={16} /></button>
        <CompactButton variant="text" onClick={() => { clear(); open('chat-files'); }}><Files size={14} />{en ? 'Files' : '文件'}</CompactButton>
        <button className="tc-icon-btn" aria-label={dismiss} title={dismiss} onClick={close}><X size={16} /></button>
      </div>
      {query.trim() && <div className="truncate pt-1 text-caption text-secondary" data-chat-find-preview>
        {hit ? <>{hit.before}<mark>{hit.match}</mark>{hit.after}</> : en ? 'No matching messages' : '没有匹配的消息'}
      </div>}
    </div>
  </div>;
}
