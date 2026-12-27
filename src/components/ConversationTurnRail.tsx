import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { ArrowDown } from 'lucide-react';
import { splitChatAttachments } from '../../shared/pasted-image';
import { textOfBlocks } from '../../shared/blocks';
import type { Message } from '../types';
import { useTranslation } from '../i18n';
import { turnPreviewText } from '../../shared/conversation-preview';
export { turnPreviewText };
import './turn-navigation.css';

type TurnAnchor = { id: string; question: string; answer: string };
type Preview = { id: string; offset: number; edge?: 'top' | 'bottom' };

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
  const active = activeId ?? turns[0]?.id;
  const hovered = preview && turns.find(turn => turn.id === preview.id);
  const answer = hovered ? turnPreviewText(hovered.answer.slice(0, 4000), 240) : '';

  useLayoutEffect(() => {
    const list = track.current;
    const current = list?.querySelector<HTMLButtonElement>('[aria-current]');
    if (!list || !current || list.matches(':hover, :focus-within')) return;
    const top = current.offsetTop;
    const bottom = top + current.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [active, turns.length]);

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
    (track.current?.children[next] as HTMLButtonElement | undefined)?.focus();
  };

  return (
    <nav ref={rail} className="tc-turn-rail" data-turn-rail aria-label={t('chat.turnNav.label')}>
      <div ref={track} className="tc-turn-rail-track" onPointerLeave={() => setPreview(undefined)}
        onScroll={() => setPreview(undefined)}>
        {turns.map((turn, index) => (
          <button key={turn.id} type="button" className="tc-turn-marker" data-turn-marker={turn.id}
            aria-label={t('chat.turnNav.jump', { n: index + 1 })}
            aria-current={turn.id === active ? 'location' : undefined}
            tabIndex={turn.id === active ? 0 : -1} disabled={disabled}
            onPointerEnter={event => {
              if (event.pointerType !== 'touch') openPreview(turn.id, event.currentTarget);
            }}
            onFocus={event => openPreview(turn.id, event.currentTarget)}
            onBlur={() => setPreview(undefined)}
            onKeyDown={event => moveFocus(event, index)}
            onClick={() => { setPreview(undefined); onJump(turn.id); }}>
            <span aria-hidden="true" />
          </button>
        ))}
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
        const attachment = splitChatAttachments(message.content);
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
