import { useLayoutEffect, type RefObject } from 'react';

/**
 * 流式跟随的滞回阈值（px）。距底超过 48px 认定「用户主动上滑」，停止跟随；
 * 回到 8px 以内才恢复。两个值必须留出间隔：只用一个阈值时，滚动条在
 * 边界附近抖 1px 就会反复切换跟随状态。
 */
export const SCROLL_UNSTICK_GAP = 48;
export const SCROLL_RESTICK_GAP = 8;

// 消息渲染和输入框增高都能改变滚动范围。只在跟随最新消息时贴底，
// 历史分页、轮次跳转和用户向上翻阅时由调用方控制锚点。
export function useChatBottomPin(scrollContainerRef: RefObject<HTMLDivElement>, stickToBottomRef: RefObject<boolean>) {
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const ro = new ResizeObserver(() => {
      if (stickToBottomRef.current) container.scrollTop = container.scrollHeight;
    });
    ro.observe(container);

    let observedContent: HTMLElement | null = null;
    const attach = () => {
      const content = container.querySelector<HTMLElement>('[data-msg-list]');
      if (content === observedContent) return;
      if (observedContent) ro.unobserve(observedContent);
      observedContent = content;
      if (content) ro.observe(content);
    };

    attach();
    const mo = new MutationObserver(attach);
    mo.observe(container, { childList: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [scrollContainerRef, stickToBottomRef]);
}
