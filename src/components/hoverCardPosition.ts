/** Both sidebar cards live in a portal outside the scrolling list. */
export function hoverCardPosition(anchor: DOMRect, card: DOMRect, gap = 8) {
  const edge = 8;
  const maxLeft = window.innerWidth - card.width - edge;
  const maxTop = window.innerHeight - card.height - edge;
  let left = anchor.right + gap;
  let top = anchor.top - edge;
  if (left > maxLeft) {
    left = anchor.left - card.width - gap;
    if (left < edge) {
      left = anchor.left;
      top = anchor.bottom + gap <= maxTop ? anchor.bottom + gap : anchor.top - card.height - gap;
    }
  }
  return {
    left: Math.max(edge, Math.min(left, maxLeft)),
    top: Math.max(edge, Math.min(top, maxTop)),
  };
}
