// 浏览器会把滚轮手势锁在内层滚动区。到达边界后仅转交纵向滚动，
// scrollHeight 和 clientHeight 各自取整，底部可能相差一个像素。
export function forwardBoundaryWheel(
  event: WheelEvent, inner: HTMLElement, body: HTMLElement | null, onScrollUp?: () => void,
) {
  const { deltaMode, deltaY } = event;
  if (!body || !event.cancelable || event.defaultPrevented || event.ctrlKey || event.shiftKey ||
      !deltaY || Math.abs(event.deltaX) > Math.abs(deltaY)) return;
  if (deltaY < 0 ? inner.scrollTop > 0 : inner.scrollTop + inner.clientHeight < inner.scrollHeight - 1) return;
  const unit = deltaMode === WheelEvent.DOM_DELTA_PAGE ? body.clientHeight
    : deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
  event.preventDefault();
  if (deltaY < 0 && body.scrollTop > 0) onScrollUp?.();
  body.scrollBy({ top: deltaY * unit, behavior: 'instant' });
}
