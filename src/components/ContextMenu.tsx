import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from '../i18n';

export interface ContextMenuItem {
  key: string;
  label: string;
  icon?: ReactNode;
  /** 危险操作：文字用错误色，与普通项拉开距离 */
  danger?: boolean;
  /**
   * 在这一项**之前**画一条分隔线。
   * 用来把「删除」这类破坏性操作与上面的日常操作分开 —— 靠一条线分段，
   * 而不是靠颜色，让误点率降下来。
   */
  divider?: boolean;
  onSelect?: () => void;
  onOpen?: () => void;
  children?: ContextMenuItem[];
  shortcut?: string;
  disabled?: boolean;
}

interface ContextMenuProps {
  /** 触发点的视口坐标（event.clientX / clientY） */
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
  label?: string;
}

const EDGE_PADDING = 8;

/**
 * 右键上下文菜单。
 *
 * ## 为什么不用 TDesign 的 Dropdown
 *
 * Dropdown 是「挂在触发元素上、由点击打开」的组件，而右键菜单的位置来自
 * 指针坐标、触发元素是列表行本身，两者模型不合 —— 硬套要传一堆
 * `popupProps` 覆盖定位。这个组件只做三件事：定位、关闭、键盘。
 *
 * ## 定位：先渲染再纠正
 *
 * 菜单尺寸取决于内容，打开前算不出来。所以先用触发点坐标渲染（此时可能
 * 溢出视口），`useLayoutEffect` 里量出真实尺寸再翻转 —— 用 layout effect
 * 是为了在浏览器绘制前完成纠正，用户不会看到「先弹到屏幕外再跳回来」。
 *
 * ## 关闭时机
 *
 * 用 `mousedown` 的 **capture** 阶段监听：列表行的点击在冒泡阶段处理，
 * 不拦下来会出现「菜单已关，但顺手把底下的会话也打开了」。
 */
export function ContextMenu({ x, y, items, onClose, label }: ContextMenuProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const [submenuKey, setSubmenuKey] = useState<string>();
  const submenu = items.find(item => item.key === submenuKey);
  const visibleItems = submenu?.children ?? items;
  const trigger = useRef<HTMLElement | null>(null);
  const restoreItem = useRef<string>();

  const goBack = () => {
    restoreItem.current = submenu?.key;
    setSubmenuKey(undefined);
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();

    // 右边放不下就翻到触发点左侧；左边再放不下就贴边
    let left = x;
    if (left + width + EDGE_PADDING > window.innerWidth) {
      left = Math.max(EDGE_PADDING, x - width);
    }
    // 下边同理
    let top = y;
    if (top + height + EDGE_PADDING > window.innerHeight) {
      top = Math.max(EDGE_PADDING, y - height);
    }
    setPos({ left, top });
  }, [x, y, submenuKey, visibleItems.length]);

  useEffect(() => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        trigger.current?.focus({ preventScroll: true });
      }
    };
    const dismissOnScroll = (e: Event) => {
      if (!(e.target instanceof Node && ref.current?.contains(e.target))) onClose();
    };
    // 滚动或改窗口大小后菜单会和「它指向的那一行」错位，直接关掉最干脆
    //
    // A118：用 pointerdown 而不是 mousedown —— 输入框（t-chat-sender 的
    // shadow）会把 mousedown / click 吃掉，用 mousedown 的话「点输入框
    // 关不掉菜单」。pointerdown 能穿出 shadow，且比 mousedown 更早。
    // 用 capture 是因为菜单项自己也可能 stopPropagation。
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', dismissOnScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', dismissOnScroll, true);
    };
  }, [onClose]);

  // 打开即把焦点交给第一项：键盘用户不用先 Tab 进来
  useEffect(() => {
    const entries = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    const restored = entries.find(entry => entry.dataset.menuItem === restoreItem.current);
    (restored ?? entries[submenuKey && entries.length > 1 ? 1 : 0])?.focus({ preventScroll: true });
    restoreItem.current = undefined;
  }, [submenuKey]);

  function handleKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    const entries = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
    const index = entries.findIndex(entry => entry === event.target);
    if (event.key === 'Escape' && submenu) {
      event.stopPropagation();
      goBack();
    } else if (event.key === 'ArrowLeft' && submenu) {
      goBack();
    } else if (event.key === 'ArrowRight' && entries[index]?.getAttribute('aria-haspopup') === 'menu') {
      entries[index].click();
    } else if (event.key === 'Tab') {
      onClose();
      trigger.current?.focus({ preventScroll: true });
      return;
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && entries.length) {
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length;
      entries[next].focus();
    } else {
      return;
    }
    event.preventDefault();
  }

  const buttonClass = 'mx-1 flex w-[calc(100%_-_8px)] items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-body transition-colors hover:bg-[var(--tc-fill-hover)] focus-visible:bg-[var(--tc-fill-hover)] disabled:opacity-40';

  // 挂到 body：菜单是「浮在最上层」的东西，留在列表容器里既受
  // overflow/z-index 影响，也会被祖先的 transform 改变 fixed 的参照系
  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={submenu?.label ?? label ?? t('chat.actions.contextMenu')}
      className="tc-glass fixed z-50 max-h-[calc(100dvh-16px)] min-w-[168px] max-w-[calc(100vw-16px)] overflow-auto rounded-lg py-1"
      style={{
        left: pos.left,
        top: pos.top,
      }}
      onContextMenu={e => e.preventDefault()}
      onKeyDown={handleKey}
    >
      {submenu && (
        <button type="button" role="menuitem" tabIndex={-1} className={buttonClass} onClick={goBack}>
          <ArrowLeft size={14} /> {submenu.label}
        </button>
      )}
      {visibleItems.map(item => (
        <Fragment key={item.key}>
          {item.divider && (
            <div
              className="my-1 h-px"
              style={{ backgroundColor: 'var(--td-component-stroke)' }}
              role="separator"
            />
          )}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            data-menu-item={item.key}
            disabled={item.disabled}
            aria-haspopup={item.children ? 'menu' : undefined}
            aria-keyshortcuts={item.shortcut?.replace('Ctrl', 'Control')}
            onClick={() => {
              if (item.children) {
                setSubmenuKey(item.key);
                item.onOpen?.();
                return;
              }
              onClose();
              item.onSelect?.();
            }}
            className={buttonClass}
            style={{ color: item.danger ? 'var(--td-error-color)' : 'var(--td-text-color-primary)' }}
          >
            {item.icon && <span className="flex shrink-0 items-center">{item.icon}</span>}
            <span className="min-w-0 flex-1 break-words">{item.label}</span>
            {item.shortcut && <span aria-hidden="true" className="shrink-0 text-caption text-[var(--td-text-color-secondary)]">{item.shortcut}</span>}
            {item.children && <ChevronRight size={14} className="shrink-0 text-[var(--td-text-color-secondary)]" />}
          </button>
        </Fragment>
      ))}
    </div>,
    document.body
  );
}
