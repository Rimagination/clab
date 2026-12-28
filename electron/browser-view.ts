/**
 * P2：右侧工作区面板的「浏览器」标签 —— 用 `WebContentsView` 承载。
 *
 * ## 为什么是 WebContentsView，不是 BrowserView / webview / iframe
 *
 * - `BrowserView` 自 Electron 30 起**已废弃**，官方让位给 `WebContentsView`。
 * - `<webview>` 与 `<iframe>` 都跑在渲染进程里：iframe 被 X-Frame-Options 挡，
 *   且拿不到 DevTools 与逐事件导航状态；`<webview>` 则要给渲染进程开
 *   `webviewTag`，等于把一整颗浏览器实例的创建权交给页面。
 * - `WebContentsView` 挂在我们自己的 `contentView` 上，生命周期、bounds、
 *   可见性全部由主进程说了算 —— 渲染进程只能「请求」，不能「操作」。
 *
 * ## 三条安全默认值，一条都不能少
 *
 * 1. **独立 session 分区**（`persist:browser`）：cookie / 缓存 / 登录态与应用
 *    主 session 隔离。不隔离的话，用户在这个预览里登录的站点会和应用本身
 *    共享凭据，也会和 Agent 用的后端 session 混在一起。
 * 2. **不给 preload、`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`**：
 *    这个视图里跑的是**任意远程页面**，它拿不到我们那套 IPC 桥。
 * 3. **权限一律拒绝**（摄像头 / 麦克风 / 定位 / 通知 / 剪贴板读），
 *    新窗口一律 deny 并转系统浏览器。预览本地 dev server 不需要这些。
 *
 * ## 定位写死为「本地预览 + 调试」，不做通用浏览器
 *
 * Electron 的 UA 带 `Electron/44`，Google 登录、部分支付、Cloudflare 校验会
 * 直接拒绝。改 UA 冒充 Chrome 属于规避检测，有 ToS 风险且随时失效。
 * 所以这里只放行 http/https，其余协议一律不加载（见 `ALLOWED_PROTOCOLS`）。
 *
 * ## bounds 与可见性为什么必须一起设
 *
 * 原生视图**永远盖在 DOM 之上**。先 `setVisible(true)` 再 `setBounds()` 会闪一帧
 * 「全窗口的网页」，所以顺序固定为：设 bounds → 再显示。同理，切到别的标签
 * 必须 `setVisible(false)`，否则文件树会被它盖住。
 */

import { BrowserWindow, WebContentsView, app, session, shell } from 'electron';
import type { Rectangle } from 'electron';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clampCaptureRect, type DesignElementPick } from '../shared/design-mode.js';
import { LEGACY_PASTED_IMAGE_DIRECTORY } from '../shared/pasted-image.js';
import { refreshCdpDescriptor } from './cdp.js';
import { createChatPreviewSession, samePreview, type ChatPreview } from './chat-file.js';
import { randomUUID } from 'node:crypto';
import { PREVIEW_TAB_LIMIT, type PreviewFrame, type PreviewTab } from '../shared/browser-tabs.js';

/** 预览视图的 session 分区名。改名字等于丢掉用户已存的站点登录态。 */
export const BROWSER_PARTITION = 'persist:browser';

/** 地址栏只接受网页地址。聊天文件单独校验并隔离加载。 */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export interface BrowserNavState {
  workspaceId?: string;
  localFile?: string;
  tabs?: PreviewTab[];
  activeTab?: string;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  designMode: boolean;
}

const EMPTY_STATE: BrowserNavState = {
  url: '',
  title: '',
  canGoBack: false,
  canGoForward: false,
  loading: false,
  designMode: false,
};

/**
 * 注入预览页的元素拾取脚本（纯页面内 DOM 覆层，不接触任何 Node / IPC）。
 * 鼠标移动时高亮目标元素并显示标签与尺寸；点击时移除覆层并等待重绘后返回结构、计算样式与坐标；按 Esc 取消。
 */
const DESIGN_PICKER_SCRIPT = `(() => {
  if (typeof window.__CLAB_DESIGN_CLEANUP__ === 'function') {
    try { window.__CLAB_DESIGN_CLEANUP__(); } catch {}
  }
  return new Promise(resolve => {
    const ROOT_ID = '__clab_design_overlay_root__';
    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.setAttribute('data-clab-design-overlay', '1');
    Object.assign(root.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483647',
      pointerEvents: 'none',
    });

    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      left: '0px',
      top: '0px',
      width: '0px',
      height: '0px',
      border: '2px solid #1f1f1f',
      background: 'rgba(31, 31, 31, 0.12)',
      boxShadow: '0 0 0 1px rgba(255, 255, 255, 0.85)',
      borderRadius: '3px',
      boxSizing: 'border-box',
      display: 'none',
    });

    const tip = document.createElement('div');
    Object.assign(tip.style, {
      position: 'fixed',
      left: '0px',
      top: '0px',
      padding: '2px 7px',
      borderRadius: '4px',
      background: '#1f1f1f',
      color: '#ffffff',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: '11px',
      lineHeight: '16px',
      whiteSpace: 'nowrap',
      maxWidth: '320px',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      boxShadow: '0 2px 8px rgba(0, 0, 0, 0.28)',
      display: 'none',
    });

    root.appendChild(box);
    root.appendChild(tip);
    (document.documentElement || document.body).appendChild(root);

    const prevCursor = document.documentElement ? document.documentElement.style.cursor : '';
    if (document.documentElement) document.documentElement.style.cursor = 'crosshair';

    let current = null;
    let settled = false;

    const cssEscape = value => {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
      return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
    };

    const buildSelector = el => {
      if (!el || el.nodeType !== 1) return '';
      if (el.id) return '#' + cssEscape(el.id);
      const testId = el.getAttribute('data-testid');
      if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';

      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 4) {
        let part = cur.tagName.toLowerCase();
        if (cur.id) {
          parts.unshift('#' + cssEscape(cur.id));
          break;
        }
        const clsList = typeof cur.className === 'string'
          ? cur.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2)
          : [];
        if (clsList.length) {
          part += clsList.map(c => '.' + cssEscape(c)).join('');
        }
        const parent = cur.parentElement;
        if (parent) {
          const sameTag = Array.from(parent.children).filter(child => child.tagName === cur.tagName);
          if (sameTag.length > 1) {
            part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
          }
        }
        parts.unshift(part);
        cur = parent;
        depth += 1;
      }
      return parts.join(' > ');
    };

    const pickStyles = el => {
      const cs = window.getComputedStyle(el);
      const keys = [
        'display', 'position', 'width', 'height',
        'padding', 'margin', 'gap',
        'flex-direction', 'justify-content', 'align-items', 'grid-template-columns',
        'font-family', 'font-size', 'font-weight', 'line-height',
        'color', 'background-color', 'border', 'border-radius', 'box-shadow', 'opacity', 'z-index',
      ];
      const out = {};
      for (const k of keys) {
        const val = cs.getPropertyValue(k).trim();
        if (!val) continue;
        if (
          val === 'none' || val === 'auto' || val === 'normal' ||
          val === 'static' || val === '0px' || val === 'rgba(0, 0, 0, 0)' ||
          val === 'transparent' || (k === 'opacity' && val === '1') ||
          (k === 'border' && /^0px\\b/.test(val))
        ) continue;
        out[k] = val;
      }
      return out;
    };

    const renderHighlight = el => {
      if (!el || el === document.documentElement || el === document.body || root.contains(el)) {
        box.style.display = 'none';
        tip.style.display = 'none';
        current = null;
        return;
      }
      current = el;
      const r = el.getBoundingClientRect();
      box.style.display = 'block';
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = Math.max(0, r.width) + 'px';
      box.style.height = Math.max(0, r.height) + 'px';

      const tag = el.tagName.toLowerCase();
      const idPart = el.id ? '#' + el.id : '';
      const clsPart = typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
        : '';
      tip.textContent = tag + idPart + clsPart + '  ' + Math.round(r.width) + ' × ' + Math.round(r.height);
      tip.style.display = 'block';
      const tipTop = r.top >= 26 ? r.top - 24 : Math.min(window.innerHeight - 24, r.bottom + 4);
      const tipLeft = Math.max(4, Math.min(window.innerWidth - 200, r.left));
      tip.style.top = Math.max(4, tipTop) + 'px';
      tip.style.left = tipLeft + 'px';
    };

    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('mousedown', onBlock, true);
      window.removeEventListener('pointerdown', onBlock, true);
      window.removeEventListener('keydown', onKeyDown, true);
      if (document.documentElement) document.documentElement.style.cursor = prevCursor;
      root.remove();
      delete window.__CLAB_DESIGN_CLEANUP__;
      if (result.cancelled) {
        resolve(result);
        return;
      }
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(result)));
    };

    const onMove = event => {
      const target = document.elementFromPoint(event.clientX, event.clientY);
      renderHighlight(target);
    };

    const onBlock = event => {
      event.preventDefault();
      event.stopPropagation();
    };

    const onClick = event => {
      event.preventDefault();
      event.stopPropagation();
      const el = current || document.elementFromPoint(event.clientX, event.clientY);
      if (!el || el.nodeType !== 1 || root.contains(el)) {
        cleanup({ cancelled: true });
        return;
      }
      const r = el.getBoundingClientRect();
      const rawHtml = (el.outerHTML || '').replace(/\\s+/g, ' ').trim();
      const rawText = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      cleanup({
        cancelled: false,
        element: {
          url: window.location.href,
          title: document.title || '',
          tag: el.tagName.toLowerCase(),
          selector: buildSelector(el),
          text: rawText.slice(0, 300),
          outerHTML: rawHtml.slice(0, 2400),
          rect: { x: r.left, y: r.top, width: r.width, height: r.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          styles: pickStyles(el),
        },
      });
    };

    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cleanup({ cancelled: true });
      }
    };

    window.__CLAB_DESIGN_CLEANUP__ = () => cleanup({ cancelled: true });
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('mousedown', onBlock, true);
    window.addEventListener('pointerdown', onBlock, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
  });
})()`;

/** 把用户输入 / 后端返回的字符串收敛成一个可加载的 URL。不合法返回 null。 */
export function normalizeBrowserUrl(input: string): string | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;
  // 没写协议的按 https 补：用户在地址栏敲的是 localhost:5173 这种形式
  const withProto = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withProto);
  } catch {
    return null;
  }
  return ALLOWED_PROTOCOLS.has(parsed.protocol) && !parsed.username && !parsed.password ? parsed.toString() : null;
}

type DesktopTab = PreviewTab & { view?: WebContentsView; file?: ChatPreview; ready?: Promise<boolean> };
const blank = (): DesktopTab => ({ id: randomUUID(), title: '', url: '' });

export class BrowserPanel {
  private view: WebContentsView | null = null;
  private win: BrowserWindow | null = null;
  private bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  private visible = false;
  /** 渲染进程可见性意图：视图还没建出来时也要记住，建好那一刻就要对上 */
  private wantVisible = false;
  private covered = false;
  private lastState: BrowserNavState = { ...EMPTY_STATE };
  private workspace?: string;
  private tabs: DesktopTab[] = [blank()];
  private active = this.tabs[0];
  private saved = new Map<string | undefined, { tabs: PreviewTab[]; active: string }>();
  private recording?: { id: string; click?: PreviewFrame['click']; shortcut?: string; capturing?: boolean };
  private designMode = false;
  private designGen = 0;

  switchWorkspace(id?: string): void {
    if (this.workspace === id) return;
    // Keep live documents within one conversation. Suspend other conversations without saving URLs to disk.
    this.saved.delete(this.workspace);
    // File tabs are in-memory snapshots. Never restore them as addresses in a regular web session.
    const tabs = this.snapshot(this.tabs.filter(t => !t.file));
    if (tabs.length) this.saved.set(this.workspace, { tabs, active: this.active.id });
    if (this.saved.size > 65) this.saved.delete(this.saved.keys().next().value);
    const restored = this.saved.get(id);
    this.destroy();
    this.workspace = id;
    this.tabs = restored?.tabs ?? [blank()];
    this.active = this.tabs.find(t => t.id === restored?.active) ?? this.tabs[0];
    if (this.active.url) this.ensureView();
    this.pushState();
    if (this.wantVisible) this.setVisible(true);
  }

  private snapshot(tabs = this.tabs): PreviewTab[] {
    return tabs.map(({ id, url, title }) => ({ id, url, title }));
  }

  private activate(tab: DesktopTab) {
    if (this.active === tab) return;
    this.recording = undefined;
    if (this.designMode) void this.setDesignMode(false);
    this.designGen++;
    this.view?.setVisible(false);
    this.visible = false;
    this.active = tab;
    this.view = tab.view ?? null;
    this.ensureView();
    if (this.wantVisible) this.setVisible(true);
    this.pushState();
    void refreshCdpDescriptor(tab.view?.webContents.getURL() || tab.url);
  }

  get workspaceId() { return this.workspace; }

  async openFile(file: ChatPreview, workspace?: string): Promise<boolean> {
    if (workspace !== this.workspace || !this.win || this.win.isDestroyed()) return false;
    // A second click reuses the tab, unless the agent has rewritten the file.
    const previous = this.tabs.find(t => t.file?.key === file.key);
    if (previous?.file && previous.view && !previous.view.webContents.isDestroyed()
      && samePreview(previous.file, file)) {
      this.activate(previous);
      return previous.ready ?? false;
    }
    const replace = previous ?? (!this.active.file && !this.active.url && !this.view?.webContents.isLoading()
      ? this.active : undefined);
    if (!replace && this.tabs.length >= PREVIEW_TAB_LIMIT) return false;
    const tab: DesktopTab = { ...blank(), title: file.name, file };
    if (replace) this.tabs[this.tabs.indexOf(replace)] = tab;
    else this.tabs.push(tab);
    this.activate(tab);
    this.disposeView(replace?.view);
    const loaded = await tab.ready;
    if (!loaded && this.tabs.includes(tab)) this.tab('close', tab.id);
    return !!loaded;
  }

  tab(action: unknown, id: unknown, input?: unknown): boolean {
    if (action === 'link' && typeof input === 'string') {
      const url = normalizeBrowserUrl(input);
      if (!url) return false;
      const old = this.tabs.find(t => t.url === url);
      if (old) { this.activate(old); return true; }
      if (!this.active.file && !this.active.url && !this.view?.webContents.isLoading()) return this.load(url);
      if (!this.tab('new', this.active.id)) return false;
      return this.load(url);
    }
    const index = this.tabs.findIndex(t => t.id === id);
    if (index < 0) return false;
    if (action === 'new' && this.tabs.length < PREVIEW_TAB_LIMIT) {
      const tab = blank();
      this.tabs.push(tab);
      this.activate(tab);
    } else if (action === 'select') this.activate(this.tabs[index]);
    else if (action === 'close') {
      const [old] = this.tabs.splice(index, 1);
      if (!this.tabs.length) this.tabs.push(blank());
      if (old === this.active) this.activate(this.tabs[Math.min(index, this.tabs.length - 1)]);
      this.disposeView(old.view);
      this.pushState();
    } else return false;
    return true;
  }

  record(id: unknown, enabled: unknown) {
    if (id !== this.active.id || typeof enabled !== 'boolean') return false;
    if (enabled && !this.active.url && !this.active.file) return false;
    this.recording = enabled ? { id: this.active.id } : undefined;
    return true;
  }

  async capture(id: unknown): Promise<PreviewFrame | null> {
    const job = this.recording;
    const wc = this.view?.webContents;
    if (!job || job.id !== id || job.capturing || !wc || wc.isDestroyed() || !this.visible) return null;
    job.capturing = true;
    try {
      const image = await wc.capturePage();
      if (this.recording !== job || this.view?.webContents !== wc || image.isEmpty()) return null;
      const size = image.getSize();
      const scale = Math.min(1, 1600 / size.width, 1000 / size.height);
      const frame = scale < 1 ? image.resize({ width: Math.round(size.width * scale) }) : image;
      const result = { jpeg: frame.toJPEG(80), click: job.click, shortcut: job.shortcut };
      job.click = undefined;
      job.shortcut = undefined;
      return result;
    } finally { job.capturing = false; }
  }

  /** 绑定宿主窗口。窗口重建（macOS Dock 重新打开）时也要重新绑一次。 */
  attach(win: BrowserWindow): void {
    if (this.win === win) return;
    this.detach();
    this.win = win;
    // 窗口关闭时视图必须跟着销毁：它是一个持有登录态与网络能力的活对象，
    // 留着就是「应用关了还在跑」。
    win.on('closed', () => { if (this.win === win) { this.saved.clear(); this.destroy(); } });
  }

  detach(): void {
    if (!this.win) return;
    this.win = null;
    this.destroy();
  }

  private ensureView(): WebContentsView | null {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;
    if (!this.win || this.win.isDestroyed()) return null;

    const tab = this.active;
    const preview = tab.file && createChatPreviewSession(tab.file);
    const view = new WebContentsView({
      webPreferences: {
        // 独立分区：与主 session 的 cookie / 缓存 / 登录态隔离
        session: preview?.isolated ?? session.fromPartition(BROWSER_PARTITION),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        // 不给 preload：这个视图里跑的是任意远程页面
      },
    });

    const wc = view.webContents;
    preview?.attach(wc);
    tab.view = view;
    wc.on('before-mouse-event', (_e, mouse) => {
      if (this.recording?.id !== tab.id || mouse.type !== 'mouseDown') return;
      const { width, height } = view.getBounds();
      if (width && height) this.recording.click = {x:mouse.x/width, y:mouse.y/height};
    });
    wc.on('before-input-event', (event, input) => {
      if (this.active !== tab || input.type !== 'keyDown') return;
      const key = input.key;
      // Never store printable input, clipboard contents or typed characters.
      if (this.recording?.id === tab.id && ['Enter','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(key)) {
        this.recording.shortcut = key;
      }
      if (!(input.control || input.meta) || input.alt || input.isAutoRepeat) return;
      if (key.toLowerCase() === 't' || key.toLowerCase() === 'w') {
        event.preventDefault();
        this.tab(key.toLowerCase() === 't' ? 'new' : 'close',tab.id);
      } else if (key === 'Tab') {
        event.preventDefault();
        const n = this.tabs.length;
        this.activate(this.tabs[(this.tabs.indexOf(tab)+n+(input.shift?-1:1))%n]);
      }
    });

    // 原网站不能创建窗口。仅在当前可见页面接收新标签链接。
    wc.setWindowOpenHandler(({ url, disposition }) => {
      if (!preview && tab === this.active && this.visible && normalizeBrowserUrl(url)) {
        if (disposition === 'foreground-tab' || disposition === 'background-tab') this.tab('link',tab.id,url);
        else if (disposition === 'new-window') void shell.openExternal(url);
      }
      return { action: 'deny' };
    });

    // 权限请求一律拒绝。返回 false = 拒绝且不再询问。
    // 预览本地页面用不到摄像头/定位；真需要时用户可以在系统浏览器里做。
    wc.session.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
    wc.session.setPermissionCheckHandler(() => false);

    // 顶层导航只允许 http/https。站点内的跳转大多会走这里，
    // 放行 file: / javascript: 之类等于给预览视图开一条不该有的路。
    wc.on('will-navigate', (event, url) => {
      if (preview || !normalizeBrowserUrl(url)) event.preventDefault();
    });
    wc.on('will-redirect', (event, url) => {
      if (preview || !normalizeBrowserUrl(url)) event.preventDefault();
    });

    const push = () => {
      if (tab.view !== view || wc.isDestroyed()) return;
      if (!preview) tab.url = normalizeBrowserUrl(wc.getURL()) || tab.url;
      const title = wc.getTitle().slice(0, 200);
      tab.title = tab.file && (tab.file.type.startsWith('image/') || !title || title.startsWith('clab-preview:'))
        ? tab.file.name : title;
      this.pushState();
    };
    wc.on('did-navigate', () => {
      if (this.active !== tab) { push(); return; }
      this.designGen += 1;
      this.designMode = false;
      push();
      // P3：导航换了 target 的 URL，Agent 手里的 ws 端点要跟着更新
      void refreshCdpDescriptor(wc.getURL());
    });
    wc.on('did-navigate-in-page', () => {
      push();
      if (this.active === tab) void refreshCdpDescriptor(wc.getURL());
    });
    wc.on('did-start-loading', push);
    wc.on('did-stop-loading', push);
    wc.on('page-title-updated', push);
    wc.on('render-process-gone', (_e, details) => {
      console.error('[Browser] 渲染进程退出:', details.reason);
      this.pushState();
    });

    this.view = view;
    this.win.contentView.addChildView(view);
    // 新建出来的视图默认是可见的（但 bounds 是 0），必须先藏起来等 bounds
    view.setVisible(false);
    // P3：视图一建出来就把它的 target 解析给 Agent —— 这时还是 about:blank，
    // 靠「排除应用自己的窗口」认；导航之后 did-navigate 会再刷一次。
    void refreshCdpDescriptor(view.webContents.getURL());
    if (preview) tab.ready = wc.loadURL(preview.url).then(() => true, () => false);
    else if (tab.url) void wc.loadURL(tab.url).catch(() => {});
    return view;
  }

  /** 渲染进程报上来的矩形（CSS 像素，相对窗口内容区）。 */
  setBounds(rect: Rectangle): void {
    // 0 宽/高 = 面板当前没渲染（切走了或收起了）。记下来但不应用：
    // 应用一个 0 尺寸的 bounds 会让视图在下一次显示时闪一下。
    const clean: Rectangle = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    };
    const same =
      this.bounds.x === clean.x &&
      this.bounds.y === clean.y &&
      this.bounds.width === clean.width &&
      this.bounds.height === clean.height;
    this.bounds = clean;
    if (same) return;
    // 依据 `wantVisible` 而不是 `visible`：渲染进程可能先报矩形后报可见
    // （React 的两个 effect 顺序 + 异步 IPC），那时视图还没显示过。
    // 只认 visible 的话，这个顺序下视图永远不会被显示出来。
    if (this.view && this.wantVisible && clean.width > 0 && clean.height > 0) {
      this.setVisible(true);
    }
  }

  // A native view sits above even a modal <dialog>. Keep the latest requested
  // visibility while the main window is asking for a decision.
  setCovered(covered: boolean): void {
    this.covered = covered;
    if (this.wantVisible) this.setVisible(true);
  }

  setVisible(next: boolean): void {
    this.wantVisible = next;
    if (!next || this.covered) {
      if (this.view) this.view.setVisible(false);
      this.visible = false;
      return;
    }
    const view = this.ensureView();
    if (!view) return;
    // 顺序很重要：先 bounds 再显示，否则会闪一帧全窗口网页
    if (this.bounds.width > 0 && this.bounds.height > 0) {
      view.setBounds(this.bounds);
      view.setVisible(true);
      // A minimized tab may have stopped submitting frames while hidden.
      if (!this.visible && this.active.file) view.webContents.invalidate();
      this.visible = true;
    }
  }

  isVisible(): boolean {
    return this.visible;
  }

  /** 加载一个 URL。返回 false = 输入不合法（协议不在白名单）。 */
  load(input: string): boolean {
    const url = normalizeBrowserUrl(input);
    if (!url) return false;
    if (this.active.file) return this.tab('link', this.active.id, url);
    const view = this.ensureView();
    if (!view) return false;
    this.active.url = url;
    void view.webContents.loadURL(url).catch(() => {});
    return true;
  }

  goBack(): void {
    if (this.view?.webContents.navigationHistory.canGoBack()) {
      this.view.webContents.navigationHistory.goBack();
    }
  }

  goForward(): void {
    if (this.view?.webContents.navigationHistory.canGoForward()) {
      this.view.webContents.navigationHistory.goForward();
    }
  }

  reload(): void {
    this.view?.webContents.reload();
  }

  closePage(): void {
    this.wantVisible = false;
    this.tab('close', this.active.id);
    void refreshCdpDescriptor(this.active.url);
  }

  /** DevTools 用分离窗口：right 模式会和右侧面板抢同一块位置。 */
  openDevTools(): void {
    this.view?.webContents.openDevTools({ mode: 'detach' });
  }

  /**
   * Design Mode 元素拾取开关。
   * 仅作用于已加载 http/https 页面的预览视图，通过 executeJavaScript 注入纯 DOM 覆层，
   * 不修改 webPreferences，也不向远程页面暴露任何 Node / IPC 能力。
   */
  async setDesignMode(enabled: boolean): Promise<boolean> {
    const wc = this.view && !this.view.webContents.isDestroyed() ? this.view.webContents : null;
    if (!enabled) {
      this.designGen += 1;
      this.designMode = false;
      if (wc) {
        void wc.executeJavaScript('window.__CLAB_DESIGN_CLEANUP__?.()', true).catch(() => {});
      }
      this.pushState();
      return false;
    }

    if (!wc || !normalizeBrowserUrl(wc.getURL())) {
      this.designMode = false;
      this.pushState();
      return false;
    }

    const gen = ++this.designGen;
    this.designMode = true;
    this.pushState();

    void wc
      .executeJavaScript(DESIGN_PICKER_SCRIPT, true)
      .then(async (result: unknown) => {
        if (gen !== this.designGen) return;
        this.designMode = false;
        this.pushState();

        if (!result || typeof result !== 'object') return;
        const payload = result as { cancelled?: boolean; element?: DesignElementPick };
        if (payload.cancelled || !payload.element) return;
        if (!this.view || this.view.webContents !== wc || wc.isDestroyed()) return;

        const pick: DesignElementPick = { ...payload.element };
        const captureRect = clampCaptureRect(pick.rect, pick.viewport);
        if (captureRect) {
          try {
            const image = await wc.capturePage(captureRect);
            const png = image.toPNG();
            if (png.length > 0) {
              const dir = path.join(tmpdir(), LEGACY_PASTED_IMAGE_DIRECTORY);
              mkdirSync(dir, { recursive: true });
              const fileName = `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
              const filePath = path.join(dir, fileName);
              writeFileSync(filePath, png);
              pick.screenshotPath = filePath;
              pick.screenshotDataUrl = `data:image/png;base64,${png.toString('base64')}`;
              pick.screenshotSize = png.length;
            }
          } catch {
            /* 截图失败时保留 DOM 与样式信息，不阻断拾取结果 */
          }
        }

        if (gen !== this.designGen) return;
        if (this.win && !this.win.isDestroyed()) {
          this.win.webContents.send('clab:browser-design-pick', pick);
        }
      })
      .catch(() => {
        if (gen !== this.designGen) return;
        this.designMode = false;
        this.pushState();
      });

    return true;
  }

  getState(): BrowserNavState {
    const tabs = { tabs:this.snapshot(), activeTab:this.active.id, workspaceId:this.workspace };
    if (!this.view || this.view.webContents.isDestroyed()) return { ...EMPTY_STATE, ...tabs };
    const wc = this.view.webContents;
    const next: BrowserNavState = {
      ...tabs,
      localFile: this.active.file?.name,
      url: this.active.file ? '' : wc.getURL(),
      title: this.active.file ? this.active.title : wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading(),
      designMode: this.designMode,
    };
    this.lastState = next;
    return next;
  }

  private pushState(): void {
    const state = this.getState();
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send('clab:browser-state', state);
  }

  /** 彻底销毁：从窗口摘下 + 关掉 webContents。 */
  destroy(): void {
    this.recording = undefined;
    this.designGen += 1;
    this.designMode = false;
    for (const tab of this.tabs) this.disposeView(tab.view);
    this.tabs = [blank()];
    this.active = this.tabs[0];
    this.view = null;
    this.visible = false;
  }

  private disposeView(view?: WebContentsView): void {
    if (!view || view.webContents.isDestroyed()) return;
    try {
      if (this.win && !this.win.isDestroyed()) {
        this.win.contentView.removeChildView(view);
      }
    } catch {
      /* 窗口已经没了：摘下会抛，那时视图也跟着没了，不用管 */
    }
    try {
      view.webContents.close();
    } catch {
      /* 已经关闭 */
    }
  }
}

export const browserPanel = new BrowserPanel();

/* ── 冒烟探针 ───────────────────────────────────────────────────────────
 *
 * `verify:render` 跑在普通 Chrome 里，`window.clab` 整个不存在 —— 也就是说
 * **P2 的浏览器视图没法用那套 harness 验证**。这里给验证脚本一条真的路：
 * 起一个只创建浏览器视图的最小 Electron 实例，加载一个本地 http 页面，
 * 再把「视图到底渲染出来了没有、session 分对没有、页面里有没有 Node」读回来。
 *
 * 用本地 http 而不是 `data:` URL：`load()` 只放行 http/https，冒烟必须走
 * 和用户完全相同的代码路径，否则测的是一个特例。
 */

/** 探针页：一个可被 executeJavaScript 读出来的、唯一的背景色。 */
const PROBE_HTML = `<!doctype html><meta charset="utf-8">
<body style="margin:0;background:#0F6E56;color:#fff;font:13px sans-serif">
<div id="probe">clab-browser-probe</div>
<script>window.__PROBE__ = document.getElementById('probe').textContent;</script>
</body>`;

/** 读回视图的真实状态。仅供验证脚本调用，正常路径不用它。 */
async function smokeProbe(panel: BrowserPanel): Promise<Record<string, unknown> | null> {
  const view = (panel as unknown as { view: WebContentsView | null }).view;
  if (!view || view.webContents.isDestroyed()) return null;
  const wc = view.webContents;
  const background = (await wc.executeJavaScript(
    "getComputedStyle(document.body).backgroundColor"
  )) as string;
  const probeText = (await wc.executeJavaScript('window.__PROBE__')) as string;
  return {
    url: wc.getURL(),
    background,
    probeText,
    // 页面里不该有 Node：这是「不给 preload + sandbox」的直接证据
    nodeInPage: (await wc.executeJavaScript('typeof require')) as string,
    requireInPage: (await wc.executeJavaScript('typeof process')) as string,
    partitionOk: wc.session === session.fromPartition(BROWSER_PARTITION),
  };
}

export async function runBrowserSmoke(outPath: string): Promise<void> {
  const report: Record<string, unknown> = { ok: false };
  let win: BrowserWindow | null = null;
  let server: ReturnType<typeof createServer> | null = null;

  try {
    // 本地 http 服务：探针页与真实预览走同一条加载路径
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PROBE_HTML);
    });
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    // 不预加载 about:blank：本机实测那一步会 ERR_FAILED(-2)（原因未查明，
    // 但与预览视图无关），而视图本来就会自己建 webContents，不需要宿主窗口
    // 先有内容。真正要验的是「视图能不能渲染」，所以直接建视图、加载探针页。
    win = new BrowserWindow({ width: 960, height: 640, show: true });

    const panel = new BrowserPanel();
    panel.attach(win);
    // 与正常路径同一顺序：先 bounds 再显示
    panel.setBounds({ x: 320, y: 80, width: 520, height: 420 });
    panel.setVisible(true);

    const accepted = panel.load(`http://127.0.0.1:${port}/`);
    report.urlAccepted = accepted;
    report.visible = panel.isVisible();

    // 等 did-stop-loading：给足冷启动时间，不用固定 sleep 猜
    await new Promise<void>(resolve => {
      const done = () => resolve();
      const timer = setTimeout(done, 8000);
      panel['view']?.webContents.once('did-stop-loading', () => {
        clearTimeout(timer);
        done();
      });
    });

    const probe = await smokeProbe(panel);
    report.probe = probe;
    report.ok =
      accepted === true &&
      probe?.probeText === 'clab-browser-probe' &&
      probe?.background === 'rgb(15, 110, 86)' &&
      probe?.nodeInPage === 'undefined' &&
      probe?.partitionOk === true;
  } catch (e) {
    report.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
  } finally {
    try {
      server?.close();
    } catch {
      /* 已关 */
    }
    try {
      win?.destroy();
    } catch {
      /* 已关 */
    }
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    app.quit();
  }
}
