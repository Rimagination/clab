import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { ArrowLeft, ArrowRight, ChevronDown, CircleArrowUp, PanelLeftClose, PanelLeftOpen, PictureInPicture2 } from 'lucide-react';
import { CloseWindowDialog } from './CloseWindowDialog';
import { ContextMenu } from './ContextMenu';
import { desktopMonitor } from '../monitor/bridge';
import { useUpdateNotice } from '../hooks/useAppUpdate';
import { useTranslation } from '../i18n';
import { APP_CONFIG } from '../config';
import { accentLogoFor, useAccentPreset } from '../accentPreset';

/**
 * 自绘标题栏 —— 窗口最顶上那 40px，**连同三个窗口按钮**。
 *
 * ## 为什么需要它
 *
 * 窗口用的是 `frame: false`（见 electron/main.ts）：系统标题栏整条去掉，
 * 页面从窗口第 0 行开始铺满。代价是「标题栏」这件事没人做了 ——
 * 没有应用标识、没有拖动把手、双击也不能最大化。这条横条把那三件事补回来。
 *
 * 好处是它终于**是应用自己画的了**：字体、字号、色板、高度全部走本项目的
 * 令牌。A94 起它的底色是 `--tc-surface-rail`（与导航条同一档），于是
 * 「标题条 + 导航条」合成一个 L 形的框架块，内容面（列表栏 / 消息区）
 * 嵌在这个 L 里面。原来它走 `--tc-surface-chrome`，和列表栏同色 ——
 * 顶部那 56px 的导航条因此成了贴在标题条上的一块灰条，边界只有色阶、
 * 没有任何线或形状交代它。
 *
 * ## 三个按钮为什么也自己画（A24）
 *
 * A23 之前它们由系统画（`titleBarOverlay`），换来 Win11 贴靠布局等原生行为。
 * 但实测发现**控件区那块底色永远是实色**：系统侧背板 ≈ 240，页面侧 ≈ 226，
 * 同一个 alpha 必然合成出两种颜色，只有 alpha = 1 才同色。也就是说
 * 「标题条必须不透明」，透明度的 0–100 永远拉不到标题条上。
 *
 * 自己画之后，标题条与按钮同属一个 DOM、同一套令牌、同一个 alpha，
 * 整窗（含标题条）才能一起透。丢掉的只有「悬停最大化按钮弹出的贴靠布局
 * 面板」—— 贴靠本身（拖到屏幕边缘、Win+方向键、双击标题栏）仍在，
 * 因为那些走的是 `-webkit-app-region: drag`（HTCAPTION）的系统行为，
 * 不是按钮提供的。
 *
 * ## 最大化状态必须问主进程
 *
 * 用户可能双击标题栏、Win+↑、拖到屏幕顶部来最大化 —— 这些都不经过这里的
 * 按钮。所以状态有两个来源：挂载时 `query()` 拉一次初值（Electron 会记住
 * 上次的窗口状态，首帧就是最大化时事件推送等不到），之后靠 `onStateChange`
 * 推。少了任何一条，字形都会与实际状态分叉。
 *
 * ## 浏览器里也照常渲染
 *
 * 本项目坚持「前端不依赖任何 Electron API」，这里也没有 `if (isElectron)`：
 * 没有 `window.clab` 时三个按钮点下去是空操作，DOM 与打包态**完全一致** ——
 * 打靶脚本（跑在浏览器里）量到的标题栏高度、按钮尺寸、列偏移，
 * 跟用户真正看到的一致。
 */

/** preload 暴露的桥。浏览器开发态是 undefined，所有调用都要可选 */
interface WindowBridge {
  /** 渲染进程平台标识（同步，preload 直接给字符串） */
  platform?: string;
  windowControl?: {
    send(action: 'minimize' | 'maximize' | 'close'): void;
    query(): Promise<{ maximized: boolean }>;
    onStateChange(cb: (state: { maximized: boolean }) => void): () => void;
  };
}

const clab = (window as unknown as { clab?: WindowBridge }).clab;
const bridge = clab?.windowControl;
const isDarwin = clab?.platform === 'darwin';

/**
 * 三个按钮的字形。
 *
 * 用 10×10 的 viewBox + 1px 描边，是为了跟 Windows 自带的控件字形同一个
 * 视觉重量：lucide 的图标是 24 网格、2px 描边，缩到 10px 会糊成一团灰。
 * `shape-rendering: crispEdges` 让 1px 的横竖线落在整像素上，不出现半像素
 * 的灰边 —— 这条横条上只有 1px 的线，糊了非常明显。
 */
function Glyph({ d, rect }: { d?: string; rect?: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      aria-hidden="true"
      style={{ shapeRendering: 'crispEdges', display: 'block' }}
    >
      {rect ? (
        <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" />
      ) : (
        <path d={d} stroke="currentColor" strokeWidth="1" />
      )}
    </svg>
  );
}

function CaptionButton({
  action,
  label,
  danger = false,
  children,
}: {
  action: 'minimize' | 'maximize' | 'close';
  label: string;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      // 无边框窗口里没有系统按钮，这三个就是全部的窗口控制入口
      onClick={() => bridge?.send(action)}
      data-caption-button={action}
      aria-label={label}
      title={label}
      className="tc-caption-btn flex items-center justify-center"
      data-danger={danger ? '1' : undefined}
    >
      {children}
    </button>
  );
}

function ProductMenu() {
  const { t } = useTranslation();
  const [accent] = useAccentPreset();
  const [menu, setMenu] = useState<{ x: number; y: number; anchor: HTMLElement }>();
  const product = <>
    <img src={accentLogoFor(accent)} alt="" width={22} height={22} draggable={false} className="shrink-0" data-brand-logo={accent} />
    <span>{APP_CONFIG.name}</span>
  </>;
  const label = t('settings.monitor');
  return <span data-titlebar-product className="tc-type-item flex h-8 shrink-0 items-center px-1"
    style={{ marginLeft: 'var(--tc-column-gap)' }}>
    {desktopMonitor?.fold ? <button type="button" className="tc-pane-button gap-2 px-2" data-monitor-menu
      aria-label={APP_CONFIG.name + ' ' + label} aria-haspopup="menu" aria-expanded={!!menu} title={label}
      onClick={event => {
        const bounds = event.currentTarget.getBoundingClientRect();
        setMenu(menu ? undefined : { x: bounds.left, y: bounds.bottom + 5, anchor: event.currentTarget });
      }}>
      {product}<ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
    </button> : <span className="flex items-center gap-2 px-2">{product}</span>}
    {menu && <ContextMenu {...menu} label={label} onClose={() => setMenu(undefined)} items={[
      { key: 'fold-auto', label: t('settings.fold.auto'), icon: <PictureInPicture2 size={16}/>, onSelect: () => desktopMonitor?.fold?.() },
    ]} />}
  </span>;
}

function UpdateNotice() {
  const { phase, label, open } = useUpdateNotice();
  return (
    <div role="status" aria-live={phase === 'downloading' ? 'off' : 'polite'} className="flex min-w-0">
      {label && (
        <button type="button" data-update-notice={phase} className="tc-pane-button tc-pane-button--label"
          title={label} aria-label={label} onClick={open}>
          <CircleArrowUp size={14} aria-hidden="true" className="shrink-0 text-[var(--td-brand-color)]" />
          <span className="truncate">{label}</span>
        </button>
      )}
    </div>
  );
}

export function TitleBar({
  compact = false,
  panelControls,
  sidebarCollapsed = false,
  canCollapseSidebar = false,
  onToggleSidebar,
}: {
  compact?: boolean;
  panelControls?: ReactNode;
  /** 二级栏当前是否收起（开关的 aria-expanded 与底片「亮着」状态取它） */
  sidebarCollapsed?: boolean;
  /** 当前页是否允许收起：没有选中项的页面点了也不收起（见 App 的守卫） */
  canCollapseSidebar?: boolean;
  /** 切换左侧列表栏 */
  onToggleSidebar?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { key: locationKey } = useLocation();
  const navigationType = useNavigationType();
  const navigation = (window as Window & { navigation?: { canGoBack: boolean; canGoForward: boolean } }).navigation;
  const index = (window.history.state?.idx as number | undefined) ?? 0;
  // BrowserRouter tracks its own indices. Use them as a fallback outside Chromium.
  const lastIndex = useRef(index);
  const endIndex = navigationType === 'PUSH' ? index : Math.max(lastIndex.current, index);
  useLayoutEffect(() => {
    lastIndex.current = endIndex;
  }, [endIndex, locationKey]);
  const canGoBack = navigation?.canGoBack ?? index > 0;
  const canGoForward = navigation?.canGoForward ?? index < endIndex;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      if (event.key === 'ArrowLeft' && canGoBack) navigate(-1);
      if (event.key === 'ArrowRight' && canGoForward) navigate(1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canGoBack, canGoForward, navigate]);

  const sidebarLabel = t(sidebarCollapsed ? 'nav.expandSidebar' : 'nav.collapseSidebar');
  const SidebarIcon = sidebarCollapsed ? PanelLeftOpen : PanelLeftClose;

  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    // 初值：窗口可能是以最大化状态被恢复的，那时不会再有 maximize 事件
    void bridge
      .query()
      .then(s => {
        if (alive) setMaximized(!!s?.maximized);
      })
      .catch(() => {
        /* 拉不到就按未最大化画，点一次按钮即可自愈 */
      });
    const off = bridge.onStateChange(s => setMaximized(!!s?.maximized));
    return () => {
      alive = false;
      off();
    };
  }, []);

  return (
    <div
      // role=banner：等价于顶层 <header> 的语义，但**不能真用 <header>** ——
      // 各打靶脚本用 `document.querySelectorAll('header')` 的**下标**定位
      // 列表栏 / 主区标题栏，多一个 header 会让那些下标整体错位一格。
      role="banner"
      data-titlebar
      data-platform={clab?.platform}
      data-maximized={maximized ? '1' : undefined}
      aria-label={t('titleBar.label')}
      className="tc-drag flex shrink-0 items-center"
      style={{
        height: 'var(--tc-titlebar-height)',
        backgroundColor: 'var(--tc-titlebar-surface)',
        // 底边线把「应用框架」和「栏目」分开：没有它，左侧导航条 + 列表栏
        // 和这条横条会连成一整片灰，「Clab」就成了悬在「消息」上面的
        // 一行孤零零的字。
        borderBottom: '1px solid var(--tc-divider)',
      }}
    >
      <CloseWindowDialog />
      <ProductMenu />
      <div className="flex shrink-0 items-center" role="group" aria-label={t('titleBar.navigation')}>
        <button type="button" className="tc-pane-button" data-titlebar-history="back"
          disabled={!canGoBack} onClick={() => navigate(-1)}
          aria-label={t('titleBar.back')} title={`${t('titleBar.back')} (Alt+←)`} aria-keyshortcuts="Alt+ArrowLeft">
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button type="button" className="tc-pane-button" data-titlebar-history="forward"
          disabled={!canGoForward} onClick={() => navigate(1)}
          aria-label={t('titleBar.forward')} title={`${t('titleBar.forward')} (Alt+→)`} aria-keyshortcuts="Alt+ArrowRight">
          <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
      {!compact && canCollapseSidebar && (
        <button type="button" className="tc-pane-button" data-sidebar-toggle
          aria-expanded={!sidebarCollapsed} aria-label={sidebarLabel} title={sidebarLabel} onClick={onToggleSidebar}>
          <SidebarIcon size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}

      <div className="flex min-w-0 flex-1 justify-end"><UpdateNotice /></div>
      {panelControls}

      {/* 三个窗口按钮贴右上角，占满标题条高度。

          macOS 不渲染这一组：hiddenInset 下红绿灯由系统画，再画三个
          等于双份窗口控制。浏览器开发态没有 bridge，platform 为 undefined，
          照常渲染 —— DOM 与打靶脚本保持一致。 */}
      {!isDarwin && (
        <div className="flex h-full shrink-0 items-stretch" data-caption-group>
          <CaptionButton action="minimize" label={t('window.minimize')}>
            <Glyph d="M0 5h10" />
          </CaptionButton>
          <CaptionButton action="maximize" label={maximized ? t('window.restore') : t('window.maximize')}>
            {maximized ? (
              // 还原：前面一个实心框 + 后面一个只露左上两笔的框
              <Glyph d="M2.5 2.5H9.5V9.5H2.5V2.5ZM0.5 6.5V0.5H6.5V2.5" />
            ) : (
              <Glyph rect />
            )}
          </CaptionButton>
          <CaptionButton action="close" label={t('window.close')} danger>
            <Glyph d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" />
          </CaptionButton>
        </div>
      )}
    </div>
  );
}
