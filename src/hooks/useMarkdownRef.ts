import { createRef, useLayoutEffect, useMemo } from 'react';
import type { ChatMarkdownContent } from '@tdesign/web-components-chat/chat-message';

type MarkdownHost = HTMLElement & Pick<InstanceType<typeof ChatMarkdownContent>, 'md'>;

/** TDesign 卸载宿主时没有停止 Cherry 预览器的图片轮询，定时器会保留整棵影子树。 */
export function useMarkdownRef(key?: string) {
  const ref = useMemo(() => createRef<MarkdownHost>(), [key]);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    // React 严格模式和 Suspense 也会清理布局效果。等本次提交结束再确认节点已移除。
    return () => queueMicrotask(() => {
      if (host.isConnected || !host.md) return;
      host.md.previewer?.destroy();
      host.md.destroy();
      host.md = null;
    });
  }, [ref]);
  return ref;
}
