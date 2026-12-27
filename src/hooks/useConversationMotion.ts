import { useLayoutEffect, useRef } from 'react';

// Section changes remount rows. Track their identities in the scroll container
// rather than attaching an animation to the lifetime of each React component.
export function useConversationMotion(order: string, view: string, hidden: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef<{ view: string; positions: Map<string, number> }>();
  useLayoutEffect(() => {
    const panel = root.current;
    const before = previous.current;
    if (!panel || hidden || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      previous.current = undefined;
      return;
    }
    const positions = new Map<string, number>();
    const top = panel.scrollTop;
    const bottom = top + panel.clientHeight;
    const moves: Array<{ row: HTMLElement; dy: number; added: boolean }> = [];
    for (const row of panel.querySelectorAll<HTMLElement>('[data-conversation-item]')) {
      const id = row.dataset.conversationItem!;
      const y = row.offsetTop;
      positions.set(id, y);
      if (before?.view !== view || !before.positions.size || y >= bottom || y + row.offsetHeight <= top) continue;
      const from = before.positions.get(id);
      if (from === y) continue;
      const added = from == null || from < top - row.offsetHeight || from >= bottom;
      moves.push({ row, dy: added ? -6 : from - y, added });
    }
    previous.current = { view, positions };
    for (const { row, dy, added } of moves) {
      row.animate([
        { translate: '0 ' + dy + 'px', opacity: added ? 0 : .8 },
        { translate: '0 0', opacity: 1 },
      ], { duration: added ? 185 : 310, easing: 'cubic-bezier(.2,.75,.22,1)' });
    }
  }, [order, view, hidden]);
  return root;
}
