import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { Message } from '../types';

// Only heights survive unmount. A discarded session's messages (and their measurements)
// stay eligible for GC. Changing widths simply re-measures rows as they enter view.
const heights = new WeakMap<Message, number>();
const eager = 12;

export function historyHeight(message: Message) {
  const lines = Math.ceil(message.content.length / 68);
  return heights.get(message) ?? (message.role === 'user' ? 76 : 100) + Math.min(40, lines) * 22;
}

export type HistoryListeners = Map<string, (visible: boolean) => void>;

/** Keep anchors for the turn rail and deep links, without mounting the entire Markdown tree. */
export function useMessageWindow(root: RefObject<HTMLDivElement>, messages: Message[], origin?: 'latest' | 'start', chunked = false) {
  const enabled = origin && messages.length > 72;
  const listeners = useRef<HistoryListeners>(new Map()).current;
  const anchor = useRef<{ element: HTMLElement; top: number; scrollTop: number }>();
  const visibleRef = useRef(new Set<string>());
  const latest = useRef(messages);
  latest.current = messages;

  useLayoutEffect(() => {
    const list = root.current;
    const viewport = list?.parentElement;
    if (!enabled || !list || !viewport) {
      visibleRef.current = new Set();
      return;
    }
    const slots = list.querySelectorAll<HTMLElement>('[data-history-slot]');
    // Changing the row layout (for example after the first model switch) replaces
    // the slots even if the message ids stay the same. Track the mounted nodes.
    visibleRef.current = new Set(Array.from(slots)
      .filter(slot => slot.childElementCount && visibleRef.current.has(slot.dataset.historySlot!))
      .map(slot => slot.dataset.historySlot!));
    let disposed = false;
    const observer = new IntersectionObserver(entries => {
      if (disposed || !viewport.isConnected) return;
      const next = visibleRef.current;
      let changed = false;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const id = el.dataset.historySlot!;
        if (entry.isIntersecting === next.has(id)) continue;
        if (entry.isIntersecting) next.add(id);
        else {
          // An open control or selection must not disappear while scrolling.
          if (el.matches(':focus-within') || el.querySelector('details[open], [aria-expanded="true"]') ||
              window.getSelection()?.containsNode(el, true)) continue;
          const message = latest.current[Number(el.dataset.historyIndex)];
          if (message?.id === id && entry.boundingClientRect.height) heights.set(message, entry.boundingClientRect.height);
          next.delete(id);
        }
        listeners.get(id)?.(entry.isIntersecting);
        changed = true;
      }
      if (!changed) return;
      // The live scroller owns sticky-bottom behavior and has overflow-anchor:none.
      // Keep the first visible message fixed when mounting estimates above it.
      const top = viewport.getBoundingClientRect().top;
      let low = 0;
      let high = slots.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (slots[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
        else high = mid;
      }
      const element = slots[low];
      anchor.current = element && viewport.scrollTop > 0 ? {
        element, top: element.getBoundingClientRect().top + viewport.scrollTop, scrollTop: viewport.scrollTop,
      } : undefined;
    }, { root: viewport, rootMargin: '1100px 0px' });
    slots.forEach(slot => observer.observe(slot));
    return () => { disposed = true; observer.disconnect(); anchor.current = undefined; };
  }, [enabled, root, listeners, chunked, messages.length, messages[0]?.id, messages.at(-1)?.id]);

  useLayoutEffect(() => {
    const list = root.current;
    const viewport = list?.parentElement;
    if (!enabled || !list || !viewport) return;
    // Cherry and media can resolve their final height after the React commit.
    // Anchor only within the current viewport. A deliberate large jump starts over.
    const preserve = () => {
      const saved = anchor.current;
      if (!saved || !viewport.contains(saved.element) || viewport.scrollTop <= 0 ||
          Math.abs(saved.scrollTop - viewport.scrollTop) >= viewport.clientHeight) return;
      const top = saved.element.getBoundingClientRect().top + viewport.scrollTop;
      const change = top - saved.top;
      if (Math.abs(change) < 1) return;
      saved.top = top;
      viewport.scrollTop += change;
      saved.scrollTop = viewport.scrollTop;
    };
    const sizes = new ResizeObserver(preserve);
    sizes.observe(list);
    return () => sizes.disconnect();
  }, [enabled, root]);

  return {
    enabled,
    firstPinned: Math.max(0, messages.length - eager),
    listeners,
    pinned: (index: number) => origin === 'latest' ? index >= messages.length - eager : index < eager,
  };
}
