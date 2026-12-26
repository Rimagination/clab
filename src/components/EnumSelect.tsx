import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type CSSProperties,
} from 'react';
import { Check, ChevronDown, type LucideIcon } from 'lucide-react';
import '../settings-select.css';

/**
 * 设置页的枚举型自绘下拉。
 *
 * 为什么不用原生 `<select>`：展开后的菜单由操作系统绘制，CSS 完全无法
 * 控制其边框/圆角/阴影 —— 用户反馈「弹层边线太硬」在原生控件下无解。
 * 换成自绘面板后，边线、阴影、圆角才能走既有设计令牌。
 *
 * 代价是键盘与朗读语义要自己补齐，本组件按 WAI-ARIA「select-only combobox」
 * 实现：
 *   · 触发器 role=combobox + aria-expanded / aria-haspopup / aria-controls
 *   · 面板 role=listbox，选项 role=option + aria-selected（禁用项 aria-disabled）
 *   · 打开后焦点进面板，用 aria-activedescendant 指向高亮项
 *   · Enter / Space / 方向键打开，上下移动，Home / End 跳首尾，
 *     Enter / Space 选择，Esc 关闭并回焦触发器，Tab 离开即关闭，
 *     可打印字符做简化 type-ahead
 *   · 点击外部关闭
 *   · 下方空间不足时向上展开（按最近滚动容器的可视区判断，不引入定位库）
 */

export interface EnumSelectOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  Icon?: LucideIcon;
  tone?: 'danger';
  disabled?: boolean;
}

interface EnumSelectProps<T extends string> {
  /** 触发器 id（同时作为面板 id 的前缀） */
  id?: string;
  /** 标题节点 id，用于 aria-labelledby */
  labelledBy?: string;
  label?: string;
  value: T;
  options: readonly EnumSelectOption<T>[];
  onChange: (next: T) => void;
  disabled?: boolean;
  size?: 'default' | 'compact' | 'field';
  align?: 'start' | 'end';
  showHints?: boolean;
  /**
   * 选项节点上的 data 锚点。
   * 闸门（a154 / a174）按这些锚点定位与断言，形态变了锚点必须留着。
   */
  optionAttrs?: (value: T) => Record<string, string>;
  /** 触发器上的 data 锚点 */
  triggerAttrs?: Record<string, string>;
}

const PANEL_MAX = 272;
/**
 * 单个选项的高度，必须与 settings-select.css 里 `.clab-select__option`
 * 的 min-height 一致：这里用来估「面板展开后要多高」，据此决定向上还是
 * 向下、以及钳制最大高度。参考图实测弹层 77px = 4×2 内边距 + 1×2 边框
 * + 2×34，故选项 34。
 */
const OPTION_HEIGHT = 34;
/** 弹层上下内边距 4×2 + 描边 1×2 */
const PANEL_CHROME = 10;

export function EnumSelect<T extends string>({
  id: triggerId,
  labelledBy,
  label,
  value,
  options,
  onChange,
  disabled = false,
  size = 'default',
  align = 'end',
  showHints = false,
  optionAttrs,
  triggerAttrs,
}: EnumSelectProps<T>) {
  const generatedId = useId();
  const id = triggerId ?? generatedId;
  const triggerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [placement, setPlacement] = useState<'below' | 'above'>('below');
  const [geometry, setGeometry] = useState<CSSProperties>({});

  const panelId = `${id}-panel`;
  const selectedIndex = options.findIndex(option => option.value === value);
  const current = options[selectedIndex] ?? options[0];

  /** 原生顶层浮层保留组件样式，同时越过弹窗和滚动区的裁切。 */
  const measure = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportMenu = typeof listRef.current?.showPopover === 'function';
    const clipEl = viewportMenu ? null : triggerRef.current?.closest('dialog, .tc-scroll-fade, .clab-feature-body');
    const clip = clipEl?.getBoundingClientRect();
    const bottom = clip ? clip.bottom : window.innerHeight;
    const top = clip ? clip.top : 0;
    const max = showHints ? 368 : PANEL_MAX;
    const desired = Math.min(options.length * (showHints ? 52 : OPTION_HEIGHT) + PANEL_CHROME, max);
    const spaceBelow = bottom - rect.bottom - 12;
    const spaceAbove = rect.top - top - 12;
    const up = spaceBelow < desired && spaceAbove > spaceBelow;
    setPlacement(up ? 'above' : 'below');
    const maxHeight = Math.max(32, Math.min(max, up ? spaceAbove : spaceBelow));
    if (!viewportMenu) {
      setGeometry({ maxHeight });
      return;
    }
    const width = Math.min(Math.max(rect.width, showHints ? 324 : 152), window.innerWidth - 16);
    const left = align === 'start' ? rect.left : rect.right - width;
    setGeometry({
      width, maxHeight,
      left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
      ...(up ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
    });
  }, [align, options.length, showHints]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const openPanel = useCallback(
    (index: number) => {
      measure();
      setActiveIndex(index);
      setOpen(true);
    },
    [measure]
  );

  const choose = useCallback(
    (index: number) => {
      const option = options[index];
      if (!option || option.disabled) return;
      if (option.value !== value) onChange(option.value);
      close(true);
    },
    [close, onChange, options, value]
  );

  const move = useCallback(
    (delta: 1 | -1) => {
      setActiveIndex(prev => {
        const usable = options.map((option, index) => (option.disabled ? -1 : index)).filter(i => i >= 0);
        if (!usable.length) return prev;
        const currentPos = usable.indexOf(prev);
        const nextPos =
          currentPos < 0
            ? 0
            : Math.min(usable.length - 1, Math.max(0, currentPos + delta));
        return usable[nextPos];
      });
    },
    [options]
  );

  // 打开后焦点进面板，并让高亮项滚进可视区
  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (list?.showPopover && !list.matches(':popover-open')) {
      list.setAttribute('popover', 'manual');
      list.showPopover();
    }
    list?.focus({ preventScroll: true });
    return () => { if (list?.hidePopover && list.matches(':popover-open')) list.hidePopover(); };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const active = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    const list = listRef.current;
    if (list && active) {
      const entry = active.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      if (entry.top < bounds.top) list.scrollTop -= bounds.top - entry.top + 4;
      if (entry.bottom > bounds.bottom) list.scrollTop += entry.bottom - bounds.bottom + 4;
    }
  }, [open, activeIndex]);

  // 点击外部关闭；关闭时不抢焦点（用户点的是别处）
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const wrapper = triggerRef.current?.parentElement;
      if (wrapper && event.target instanceof Node && wrapper.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  // 窗口尺寸变化时重新量一次，避免展开后被裁切
  useEffect(() => {
    if (!open) return;
    const reposition = (event: Event) => {
      if (event.target !== listRef.current) measure();
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, measure]);

  useLayoutEffect(() => {
    if (disabled && open) close(false);
  }, [disabled, open, close]);

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (open || disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      openPanel(selectedIndex >= 0 ? selectedIndex : 0);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      openPanel(selectedIndex >= 0 ? selectedIndex : 0);
    }
  };

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        // 阻止冒泡：设置弹窗自己也监听 Esc 关闭，按键不能被它抢走
        event.stopPropagation();
        move(1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        // 阻止冒泡：设置弹窗自己也监听 Esc 关闭，按键不能被它抢走
        event.stopPropagation();
        move(-1);
        return;
      case 'Home':
        event.preventDefault();
        // 阻止冒泡：设置弹窗自己也监听 Esc 关闭，按键不能被它抢走
        event.stopPropagation();
        setActiveIndex(options.findIndex(option => !option.disabled));
        return;
      case 'End': {
        event.preventDefault();
        // 阻止冒泡：设置弹窗自己也监听 Esc 关闭，按键不能被它抢走
        event.stopPropagation();
        for (let i = options.length - 1; i >= 0; i -= 1) {
          if (!options[i].disabled) {
            setActiveIndex(i);
            break;
          }
        }
        return;
      }
      case 'Enter':
      case ' ':
        event.preventDefault();
        // 阻止冒泡：设置弹窗自己也监听 Esc 关闭，按键不能被它抢走
        event.stopPropagation();
        choose(activeIndex);
        return;
      case 'Escape':
        event.preventDefault();
        // 阻止冒泡：设置弹窗自己也监听 Esc 关闭，按键不能被它抢走
        event.stopPropagation();
        close(true);
        return;
      case 'Tab':
        // 焦点按默认顺序离开；只把面板关掉，不拦默认行为
        close(true);
        return;
      default:
        break;
    }
    // 简化 type-ahead：单字符跳到下一个以该字符开头的选项
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const char = event.key.toLowerCase();
      for (let step = 1; step <= options.length; step += 1) {
        const index = (activeIndex + step) % options.length;
        if (!options[index].disabled && options[index].label.toLowerCase().startsWith(char)) {
          event.preventDefault();
          event.stopPropagation();
          setActiveIndex(index);
          return;
        }
      }
    }
  };

  const activeOption = options[activeIndex];
  const CurrentIcon = current?.Icon;

  return (
    <div className="clab-select" data-size={size} data-disabled={disabled || undefined}>
      <div
        ref={triggerRef}
        id={id}
        role="combobox"
        tabIndex={disabled ? -1 : 0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={panelId}
        aria-labelledby={labelledBy}
        aria-label={label}
        aria-disabled={disabled || undefined}
        data-value={value}
        title={current?.label}
        className="clab-select__trigger"
        onClick={() => { if (!disabled) open ? close(true) : openPanel(selectedIndex >= 0 ? selectedIndex : 0); }}
        onKeyDown={onTriggerKeyDown}
        {...triggerAttrs}
      >
        {CurrentIcon && <CurrentIcon className="clab-select__leading" size={15} aria-hidden="true" />}
        <span className="clab-select__value">{current?.label}</span>
        <ChevronDown className="clab-select__chevron" size={15} aria-hidden="true" />
      </div>

      <div
        ref={listRef}
        id={panelId}
        role="listbox"
        tabIndex={-1}
        aria-labelledby={labelledBy}
        aria-label={label}
        aria-activedescendant={
          open && activeOption ? `${panelId}-option-${activeIndex}` : undefined
        }
        className={`clab-select__panel clab-select__panel--${placement}${showHints ? ' clab-select__panel--detailed' : ''}`}
        style={geometry}
        hidden={!open}
        onKeyDown={onListKeyDown}
      >
        {options.map((option, index) => {
          const { value: optionValue, label, hint, Icon } = option;
          const isSelected = optionValue === value;
          return (
            <div
              key={optionValue}
              id={`${panelId}-option-${index}`}
              role="option"
              aria-label={label}
              aria-describedby={showHints && hint ? `${panelId}-hint-${index}` : undefined}
              aria-selected={isSelected}
              aria-disabled={option.disabled || undefined}
              data-value={optionValue}
              data-tone={option.tone}
              data-active={open && index === activeIndex ? 'true' : 'false'}
              className="clab-select__option"
              title={hint ?? label}
              onClick={() => choose(index)}
              onMouseEnter={() => !option.disabled && setActiveIndex(index)}
              {...(optionAttrs ? optionAttrs(optionValue) : {})}
            >
              {Icon && <Icon className="clab-select__option-icon" size={14} aria-hidden="true" />}
              <span className="clab-select__option-copy">
                <span className="clab-select__option-label">{label}</span>
                {showHints && hint && <span id={`${panelId}-hint-${index}`} className="clab-select__option-hint">{hint}</span>}
              </span>
              {isSelected && <Check className="clab-select__option-check" size={14} aria-hidden="true" />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
