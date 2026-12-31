import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject, type WheelEvent as ReactWheelEvent } from 'react';
import { ArrowDown } from 'lucide-react';
import { splitChatAttachmentPaths } from '../../shared/pasted-image';
import { textOfBlocks } from '../../shared/blocks';
import type { Message } from '../types';
import { useTranslation } from '../i18n';
import { turnPreviewText } from '../../shared/conversation-preview';
export { turnPreviewText };
import './turn-navigation.css';

type TurnAnchor = { id: string; question: string; answer: string };
type Preview = { id: string; offset: number; edge?: 'top' | 'bottom' };

// Keep the active tab stop and keyboard focus mounted even if the rail is scrolled
// independently. A pointer with coarse accuracy uses taller buttons (see CSS).
const markerOverscan = 8;

export function JumpToLatest({ onJump, running, disabled }: {
  onJump: () => void; running?: boolean; disabled?: boolean;
}) {
  const { t } = useTranslation();
  const label = running ? t('chat.flow.returnToRun') : t('chat.jumpToLatest');
  return (
    <div className="tc-chat-jump">
      <button type="button" data-jump-latest data-running={running || undefined}
        aria-label={label} title={label} onClick={onJump} disabled={disabled}>
        <ArrowDown size={17} aria-hidden="true" />
        {running && <span aria-hidden="true"><i /><i /><i /></span>}
      </button>
    </div>
  );
}

export function TurnRail({ turns, activeId, onJump, disabled }: {
  turns: readonly TurnAnchor[];
  activeId?: string;
  onJump: (id: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const rail = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<Preview>();
  const [focused, setFocused] = useState<number>();
  const pendingFocus = useRef<number>();
  const [range, setRange] = useState({ first: 0, last: 40, height: 32 });
  const windowed = turns.length > 80;
  const active = activeId ?? turns[0]?.id;
  const activeIndex = turns.findIndex(turn => turn.id === active);
  const hovered = preview && turns.find(turn => turn.id === preview.id);
  const answer = hovered ? turnPreviewText(hovered.answer.slice(0, 4000), 240) : '';

  const measureTrack = () => {
    const list = track.current;
    const height = list?.querySelector<HTMLButtonElement>('[data-turn-marker]')?.offsetHeight;
    if (!list || !height) return;
    const first = Math.max(0, Math.floor(list.scrollTop / height) - markerOverscan);
    const last = Math.ceil((list.scrollTop + list.clientHeight) / height) + markerOverscan;
    setRange(prev => prev.height === height && prev.first === first && prev.last === last
      ? prev : { first, last, height });
  };
  useLayoutEffect(() => {
    const list = track.current;
    if (!windowed || !list) return;
    measureTrack();
    const observer = new ResizeObserver(measureTrack);
    observer.observe(list);
    const coarse = window.matchMedia('(pointer: coarse)');
    coarse.addEventListener('change', measureTrack);
    return () => { observer.disconnect(); coarse.removeEventListener('change', measureTrack); };
  }, [windowed]);

  useLayoutEffect(() => {
    if (pendingFocus.current === undefined) return;
    const next = pendingFocus.current;
    pendingFocus.current = undefined;
    track.current?.querySelector<HTMLButtonElement>(`[data-turn-index="${next}"]`)?.focus();
  }, [focused]);

  useLayoutEffect(() => {
    const list = track.current;
    const current = list?.querySelector<HTMLButtonElement>('[aria-current]');
    if (!list || !current || list.matches(':hover, :focus-within')) return;
    const top = current.offsetTop;
    const bottom = top + current.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    if (windowed) measureTrack();
  }, [active, turns.length, range.height, windowed]);

  // 刻度滚到头（或本来就不用滚）时，把滚轮交给会话。
  const passWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const { currentTarget: list, deltaY } = event;
    if (event.ctrlKey || !deltaY) return;
    if (deltaY < 0 ? list.scrollTop > 0 : list.scrollTop + list.clientHeight < list.scrollHeight - 1) return;
    let chat: Element | null = null;
    for (let node = list.parentElement; node && !chat; node = node.parentElement) chat = node.querySelector('[data-chat-scroll]');
    if (!chat) return;
    chat.dispatchEvent(new WheelEvent('wheel', { deltaY }));
    chat.scrollBy({ top: deltaY, behavior: 'instant' });
  };

  if (turns.length < 2) return null;
  const openPreview = (id: string, button: HTMLButtonElement) => {
    const bounds = rail.current?.getBoundingClientRect();
    if (!bounds) return;
    const marker = button.getBoundingClientRect();
    const center = marker.top + marker.height / 2 - bounds.top;
    const edge = center < 62 ? 'top' : bounds.height - center < 62 ? 'bottom' : undefined;
    setPreview({ id, offset: Math.min(bounds.height - 6, Math.max(6, center)), edge });
  };
  const moveFocus = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const key = event.key;
    const next = key === 'Home' ? 0 : key === 'End' ? turns.length - 1
      : key === 'ArrowUp' ? Math.max(0, index - 1)
      : key === 'ArrowDown' ? Math.min(turns.length - 1, index + 1) : undefined;
    if (key === 'Escape') {
      setPreview(undefined);
      return;
    }
    if (next === undefined) return;
    event.preventDefault();
    if (next !== index) {
      pendingFocus.current = next;
      setFocused(next);
    }
  };

  const indices = [];
  for (let i = windowed ? range.first : 0; i < (windowed ? Math.min(range.last, turns.length) : turns.length); ++i) {
    indices.push(i);
  }
  if (windowed) {
    for (const index of [activeIndex, focused]) {
      if (index !== undefined && index >= 0 && index < turns.length && !indices.includes(index)) indices.push(index);
    }
    indices.sort((a, b) => a - b);
  }
  return (
    <nav ref={rail} className="tc-turn-rail" data-turn-rail aria-label={t('chat.turnNav.label')}>
      <div ref={track} className="tc-turn-rail-track" onWheel={passWheel} onPointerLeave={() => setPreview(undefined)}
        onScroll={() => { setPreview(undefined); if (windowed) measureTrack(); }}>
        {windowed && <div aria-hidden="true" style={{ height: turns.length * range.height }} />}
        {indices.map(index => {
          const turn = turns[index];
          return (
            <button key={turn.id} type="button" className="tc-turn-marker" data-turn-marker={turn.id}
              data-turn-index={index}
              style={windowed ? { position: 'absolute', top: index * range.height, insetInlineStart: 0 } : undefined}
              aria-label={t('chat.turnNav.jump', { n: index + 1 })}
              aria-current={turn.id === active ? 'location' : undefined}
              tabIndex={turn.id === active ? 0 : -1} disabled={disabled}
              onPointerEnter={event => {
                if (event.pointerType !== 'touch') openPreview(turn.id, event.currentTarget);
              }}
              onFocus={event => { setFocused(index); openPreview(turn.id, event.currentTarget); }}
              onBlur={() => { setFocused(undefined); setPreview(undefined); }}
              onKeyDown={event => moveFocus(event, index)}
              onClick={() => { setPreview(undefined); onJump(turn.id); }}>
              <span aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {hovered && preview && (
        <div data-turn-preview className="tc-turn-preview" data-edge={preview.edge} style={{ top: preview.offset }}
          aria-hidden="true">
          <strong>{turnPreviewText(hovered.question.slice(0, 4000), 180) || t('chat.turnNav.attachment')}</strong>
          {answer && <p>{answer}</p>}
        </div>
      )}
    </nav>
  );
}

/** Resolve live (and locally archived) turns against the same message anchors used by chat links. */
export function ConversationTurnRail({ messages, scrollRef, onBeforeJump }: {
  messages: readonly Message[];
  scrollRef: RefObject<HTMLDivElement | null>;
  onBeforeJump?: () => void;
}) {
  const [activeId, setActiveId] = useState<string>();
  const turns = useMemo(() => {
    const result: TurnAnchor[] = [];
    let current: TurnAnchor | undefined;
    for (const message of messages) {
      if (message.note) continue;
      if (message.role === 'user') {
        const attachment = splitChatAttachmentPaths(message.content);
        current = { id: message.id, question: attachment?.text ?? message.content, answer: '' };
        result.push(current);
      } else if (current && !current.answer) {
        current.answer = message.content.trim() || textOfBlocks(message.blocks ?? []).trim();
      }
    }
    return result;
  }, [messages]);
  const anchors = turns.map(turn => turn.id).join('\n');

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const ids = anchors ? anchors.split('\n') : [];
    if (!scroller || ids.length < 2) return;
    // One traversal instead of one selector walk per turn. Hold the stable slot
    // even while its inner placeholder changes into the actual message.
    const elements = new Map<string, HTMLElement>();
    scroller.querySelectorAll<HTMLElement>('[data-message-id]').forEach(el => {
      elements.set(el.dataset.messageId!, el.closest<HTMLElement>('[data-history-slot]') ?? el);
    });
    const positions = ids.flatMap(id => {
      const element = elements.get(id);
      return element ? [{ id, element }] : [];
    });
    let frame = 0;
    const update = () => {
      frame = 0;
      if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 12) {
        setActiveId(positions.at(-1)?.id);
        return;
      }
      const line = scroller.getBoundingClientRect().top + 40;
      let low = 0;
      let high = positions.length - 1;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (positions[mid].element.getBoundingClientRect().top <= line) low = mid;
        else high = mid - 1;
      }
      setActiveId(positions[low]?.id);
    };
    const queue = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    scroller.addEventListener('scroll', queue, { passive: true });
    const observer = new ResizeObserver(queue);
    observer.observe(scroller);
    const list = scroller.querySelector('[data-msg-list]');
    if (list) observer.observe(list);
    return () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', queue);
      cancelAnimationFrame(frame);
    };
  }, [anchors, scrollRef]);

  function jumpTo(id: string) {
    const scroller = scrollRef.current;
    const target = scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    if (!scroller || !target) return;
    onBeforeJump?.();
    setActiveId(id);
    const top = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
    // A cross-window jump must not animate through every intervening Markdown tree.
    const far = target.closest('[data-history-slot]') && Math.abs(top - scroller.scrollTop) > scroller.clientHeight * 2;
    scroller.scrollTo({ top, behavior: far || window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }

  return <TurnRail turns={turns} activeId={turns.some(turn => turn.id === activeId) ? activeId : undefined} onJump={jumpTo} />;
}
