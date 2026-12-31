/**
 * Electron 主进程。
 *
 * 架构（对应 PLAN §3.5）：**Express 直接跑在主进程里**，窗口加载
 * `http://127.0.0.1:<port>`，前端与后端之间就是一条普通的 HTTP 通路 ——
 * 和浏览器开发时完全一致。因此：
 *   - 不需要 Node sidecar，也不需要打包 Node 运行时；
 *   - 前端代码里没有一处 `if (isElectron)`；
 *   - 浏览器开发链路（`npm run dev`）依然完整可用。
 *
 * ⚠️ 模块求值顺序是本文件最容易踩的坑：
 *   `server/db.ts` 在**模块顶层**就打开 SQLite 并读取 `CLAB_DATA_DIR`，
 *   而 esbuild 会把 `server/**` 静态打进本文件，导入语句在打包后是
 *   排在本文件代码之前的 `require`。也就是说，等本文件第一行执行时，
 *   数据库**已经打开了**。
 *   所以环境变量必须在 `bootstrap.cjs` 里设好 —— 它是 `require` 本文件的
 *   那一层，天然早于所有模块初始化。
 */

import { app, BrowserWindow, powerSaveBlocker, screen, shell, nativeTheme, ipcMain, dialog, Tray, Menu, nativeImage, Notification, session as electronSession } from 'electron';
import { once } from 'node:events';
import { join, isAbsolute } from 'node:path';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { CHAT_VIDEO_PATH } from '../shared/chat-video.js';
import { CHAT_AUDIO_PATH } from '../shared/chat-media.js';
import { handleChatFile } from './chat-file.js';
import { MAX_PASTED_IMAGE_BYTES } from '../shared/pasted-image.js';
import { randomUUID } from 'node:crypto';
import { easyRag } from './easyrag.js';
import { resolveLocale } from '../shared/interface-language.js';
import { ACCENT_PRESET_DEFAULT, isAccentPreset, type AccentPreset } from '../shared/accent-preset.js';
import { loadPrefs } from '../server/preferences.js';
import { systemLocaleTag } from '../server/system-locale.js';
import type { CloseChoice, ClosePrompt } from '../shared/close-behavior.js';
import { buildClosePrompt } from './close-policy.js';
import { DesktopMonitor } from './desktop-monitor.js';
import { isStartupMode, type MonitorTask } from '../shared/desktop-monitor.js';
import { createLightweightShortcut, LIGHTWEIGHT_SWITCH } from './lightweight-shortcut.js';
import { openComposerDrafts } from './composer-drafts.js';
import { updater } from './updater/index.js';
import { browserPanel, normalizeBrowserUrl, runBrowserSmoke } from './browser-view.js';
import { listAvailableShells, terminal, TerminalSession, type TerminalState } from './terminal.js';
import { listExternalEditors, openInExternalEditor, setCustomExternalEditor, setDefaultExternalEditor } from './external-editor.js';
import { harnessManager } from './harness-manager.js';
import { requestWebsiteQuota } from './workbuddy-quota-client.js';
import { recordStartup, startupErrorFields } from './startup-log.js';
import {
  CLAB_HARNESS_ENV,
  CLAB_TOKEN_HEADER,
  type HarnessUiEvent,
} from '../shared/harness-protocol.js';

// ── M01：进程模型选择（绞杀者第 1 期 / 设计 §10.1 方案 A）──────────────────
//
// 默认走 **harness 子进程**：server 生死独立于主进程，崩了由看门狗重启，
// 窗口只受一次 reload 影响。`CLAB_HARNESS=0` 回到老路：Express 仍内联在
// 主进程里（与改造前逐字节一致），作为回归逃生口。
//
// ⚠️ server 三件套（index / registry / run-hub）必须**动态 import**：
// `server/db.ts` 在模块顶层就开 SQLite，静态 import 会让主进程在 harness
// 模式下也开一个同库连接（两代迁移/调度互相踩）。esbuild 的 CJS 输出把
// `import()` 编成惰性 require —— 只有真正走到这一行才加载执行。
const configuredServer = process.env.CLAB_EXISTING_SERVER_URL;
const existingServer = configuredServer ? new URL(configuredServer) : null;
if (existingServer && (existingServer.protocol !== 'http:' || existingServer.hostname !== '127.0.0.1' ||
  existingServer.username || existingServer.password || existingServer.pathname !== '/' || existingServer.search || existingServer.hash)) {
  throw new Error('CLAB_EXISTING_SERVER_URL must be an HTTP loopback origin');
}
const EXISTING_SERVER_URL = existingServer?.origin;
const USE_HARNESS = !EXISTING_SERVER_URL && process.env[CLAB_HARNESS_ENV] !== '0';

/** 开发态由 Vite 提供前端；打包态为空字符串，走 harness/内联 server 托管的 dist */
const DEV_URL = process.env.CLAB_DEV_SERVER_URL || '';

interface ServerModules {
  startServer: typeof import('../server/index.js').startServer;
}

let server: import('node:http').Server | null = null;
let serverModules: ServerModules | null = null;

/** 老路（CLAB_HARNESS=0）：主进程内联启动。幂等。 */
async function ensureInlineServer(): Promise<ServerModules> {
  if (serverModules) return serverModules;
  const m = await import('../server/index.js');
  serverModules = { startServer: m.startServer };
  server = m.startServer()!;
  return serverModules;
}

import {
  enableCdp,
  initCdpEndpoint,
  refreshCdpDescriptor,
  setCdpAppUrls,
  currentCdpDescriptor,
} from './cdp.js';

/**
 * 软件渲染逃生开关。
 *
 * 部分环境（企业 EDR、应用沙箱）会向进程注入未签名的 hook DLL，导致
 * Chromium 的 GPU 子进程在初始化阶段直接崩掉（实测退出码 `0xC0000005`
 * ACCESS_VIOLATION），表现为**窗口一闪就退**，日志里只有
 * `GPU process isn't usable. Goodbye.`，完全看不出跟注入有关。
 *
 * 用 `CLAB_SAFE_GRAPHICS=1` 切到软件渲染可绕开。
 * 之所以做成开关而**不是默认行为**：关掉 GPU 会明显拖慢滚动与动画，
 * 不该让绝大多数正常环境一起承担这个代价。
 */
if (process.env.CLAB_SAFE_GRAPHICS === '1') {
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-software-rasterizer');
  // 注入的未签名 DLL 会让渲染进程的代码完整性校验主动自杀，一并关掉
  app.commandLine.appendSwitch('disable-features', 'RendererCodeIntegrity');
  console.log('[Main] CLAB_SAFE_GRAPHICS=1 —— 已切换到软件渲染');
}

/**
 * P3：人机同屏 —— 开放远程调试端口，让 Agent 能 `connectOverCDP` 附着到
 * **同一个**预览视图上（见 cdp.ts 的方案说明与代价）。
 *
 * 必须与上面的 GPU 开关一样在模块顶部同步调用：Chromium 初始化之后
 * `appendSwitch` 就不再生效了。端口本身由 Chromium 随机分配（`=0`），
 * 真正的端点在 ready 之后从 `DevToolsActivePort` 读回。
 */
enableCdp();

/**
 * Windows 任务栏图标的分组与通知归属靠 AppUserModelID 识别。
 *
 * 打包态 electron-builder 会按 appId 把它写进 exe，但开发态（npx electron .）
 * 没有这层信息 —— 结果是任务栏上显示 Electron 默认的原子图标，
 * 而且系统通知会归到「Electron」名下而不是本应用。
 * 显式设置一次，两种形态就一致了。appId 必须与 electron-builder.yml 保持一致。
 */
if (process.platform === 'win32') {
  app.setAppUserModelId(app.isPackaged ? 'com.catexlab.clab' : 'com.catexlab.clab.dev');
}

let mainWindow: BrowserWindow | null = null;
const taskTerminals = new Map<string, TerminalSession>();

function closeWorkspaceTerminals() {
  terminal.kill();
  for (const instance of taskTerminals.values()) instance.kill();
  taskTerminals.clear();
}
let startupWindowShown = false;
// A second launch can arrive before the first renderer is ready.
let pendingLaunch: 'main' | 'lightweight' | undefined = process.argv.includes(LIGHTWEIGHT_SWITCH) ? 'lightweight' : undefined;
const conversationWindows = new Set<BrowserWindow>();

/**
 * 主窗口页面的 origin（`createWindow` 解析出真实 URL 后写入）。
 *
 * IPC 只接受这个 origin 发来的消息 —— preload 桥只挂在主窗口上，别的进程
 * （包括 Agent 通过 CDP 连进来的页面）不该能调 `clab:terminal-*` 这类能力。
 */
let appOrigin: string | null = null;
let desktopMonitor: DesktopMonitor | undefined;

/**
 * IPC 来源校验（senderFrame）。
 *
 * `ipcMain` 的 handler 默认对**任何**渲染进程开放；本应用又刻意开着 CDP
 * 调试端口（整个应用、仅回环），所以「能连上端口」不等于「该给这些能力」。
 * 这里同时校验三件事：发送方是本进程的主窗口、是主 frame、且 URL 的 origin
 * 就是窗口加载的那个 origin。任何一条不满足都拒绝。
 *
 * 为什么用 origin 而不是精确 URL：窗口会导航到 `/chat/<id>`、带 `?glass=1`，
 * 路径每轮都变，origin 才是稳定的身份。
 */
function isTrustedIpcSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  return hasTrustedAppFrame(event);
}

function hasTrustedAppFrame(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return false;
  if (!appOrigin) return false;
  try {
    return new URL(frame.url).origin === appOrigin;
  } catch {
    return false;
  }
}

function isConversationWindowSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const window = BrowserWindow.fromWebContents(event.sender);
  return !!window && conversationWindows.has(window) && hasTrustedAppFrame(event);
}

function authenticateChatMediaRequests(): void {
  // Native media elements request byte ranges themselves and cannot set the API header.
  electronSession.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [CHAT_VIDEO_PATH, CHAT_AUDIO_PATH].map(path => `*://*${path}*`) },
    (details, callback) => {
      const headers = details.requestHeaders;
      const contents = details.webContents;
      const win = contents && BrowserWindow.fromWebContents(contents);
      if (details.resourceType === 'media' && appOrigin && win && contents &&
          (win === mainWindow || conversationWindows.has(win)) &&
          details.frame === contents.mainFrame && details.frame.url.startsWith(`${appOrigin}/`)) {
        const target = new URL(details.url);
        if (target.origin === appOrigin && [CHAT_VIDEO_PATH, CHAT_AUDIO_PATH].includes(target.pathname)) {
          const token = harnessManager.getToken();
          if (token) headers[CLAB_TOKEN_HEADER] = token;
        }
      }
      callback({ requestHeaders: headers });
    },
  );
}

/** 不可信来源统一拒绝并留一行日志（静默拒绝会让「面板点了没反应」无法排查）。 */
function rejectUntrustedIpc(
  event: IpcMainEvent | IpcMainInvokeEvent,
  channel: string
): boolean {
  if (isTrustedIpcSender(event)) return false;
  console.warn(
    `[IPC] 拒绝不可信来源: ${channel} 来自 ${event.senderFrame?.url ?? '未知 frame'}`
  );
  return true;
}

/**
 * 是否正在退出。`true` 时 `close` 事件直接放行 —— 这一层是 A154 加拦截后
 * 唯一的「免打扰」出口：托盘菜单「退出」、系统关机、以及我们自己在用户
 * 确认之后发起的关闭，都必须能真的关掉。
 */
let isQuitting = false;
let stopServiceOnQuit = false;

/** 关闭询问未决时不许叠第二个对话框（连按两次关闭 / Alt+F4 连按） */
let closePromptOpen = false;

/**
 * 等 HTTP 服务真正开始监听，再返回窗口该加载的地址。
 *
 * harness 路：等 stdout 握手行（真实端口由系统分配，PORT=0）。
 * 老路：不能直接用 `PORT` 算地址——打包态传的是 `PORT=0`，真实端口只有
 * `listening` 之后才能从 `server.address()` 读到。
 */
async function resolveAppUrl(): Promise<string> {
  if (EXISTING_SERVER_URL) return EXISTING_SERVER_URL;
  if (DEV_URL) return DEV_URL;

  if (USE_HARNESS) {
    const port = await harnessManager.start({ port: 0 });
    return `http://127.0.0.1:${port}`;
  }

  await ensureInlineServer();
  // `listen` 是异步的，但可能在我们挂监听之前就已完成，所以先查状态
  if (server && !server.listening) await once(server, 'listening');

  const addr = server!.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return `http://127.0.0.1:${port}`;
}

/**
 * 加载页面，失败就重试。
 * 开发态 Vite 可能还没起来，直接 loadURL 会停在错误页且不会自动恢复。
 */
async function loadWithRetry(win: BrowserWindow, url: string, attempts = 30) {
  for (let i = 0; i < attempts; i++) {
    try {
      await win.loadURL(url);
      return;
    } catch (err) {
      if (i === attempts - 1) {
        recordStartup('window_load_failed', { attempts, ...startupErrorFields(err) });
        console.error('[Main] 页面加载失败:', (err as Error).message);
        return;
      }
      await new Promise(r => setTimeout(r, 400));
    }
  }
}

/**
 * 主题同步 —— 把**原生 UI**（原生滚动条、原生对话框、窗口底色）的颜色
 * 与前端界面拉到同一档。
 *
 * ## 为什么现在连三个窗口按钮也自己画了（A24）
 *
 * 早先的形态是「自绘标题条 + 把最小化/最大化/关闭交还给系统」
 * （`titleBarStyle: 'hidden'` + `titleBarOverlay`）。理由是系统按钮能白拿
 * Win11 的贴靠布局、高对比度模式和读屏支持。
 *
 * 代价在 A23 才量清楚：**控件区那块底色永远是实色**。屏幕实拍反解出
 * 页面侧背板 ≈ 226、系统侧 ≈ 240，两边基数不同，除 alpha = 1 之外无解
 * （试过 `#AARRGGBB` 被截断成 `#RRGGBB`、`transparent` 回退系统默认色）。
 * 于是「标题条必须不透明」—— 透明度的滑动条拉到 100 也只会停在标题条下面，
 * 用户要的「0 到 100 的真调整」在数学上做不到。
 *
 * 现在改成 `frame: false`：三个按钮由 `TitleBar.tsx` 自己画，标题条与
 * 按钮同属一个 DOM、同一套令牌、同一个 alpha，整窗（含标题条）才可能
 * 一起透。丢掉的只有「悬停最大化按钮弹出的贴靠布局面板」——
 * 贴靠本身（拖到屏幕边缘、Win+方向键、双击标题栏最大化）仍在，因为
 * 那些是 `-webkit-app-region: drag` 走 HTCAPTION 的系统行为，不由按钮提供。
 *
 * ## 标题条尺寸的唯一来源是 CSS
 *
 * 自绘之后，标题条高度（`--tc-titlebar-height`）与按钮宽度
 * （`--tc-caption-width`）只存在于 `src/index.css` —— 主进程不再需要知道
 * 它们（从前 `TITLE_BAR_HEIGHT` 要同时喂给 `titleBarOverlay`，两处不同值
 * 按钮就会压到标题条边缘上）。**不要**再把这两个值加回主进程。
 *
 * ## 与系统跟随的关系
 *
 * 前端默认是「跟随系统」，此时 `preference === 'system'`，这里回设
 * `themeSource = 'system'`，两边天然一致。
 * 只有用户**手动固定**了浅色/深色时才需要干预 —— 那正是割裂出现的场合。
 *
 * 设了 `themeSource` 之后，渲染进程的 `prefers-color-scheme` 会跟着变；
 * 但前端此时读的是自己选的 `preference`，不读系统，所以不会来回抖动。
 */
type ThemeMode = 'system' | 'light' | 'dark';

/** 与 `--tc-surface-content` 保持一致：内容区的底色 */
const SURFACE_CONTENT = { light: '#ffffff', dark: '#121212' } as const;

/**
 * 窗口级玻璃（应用本体透出桌面）。
 *
 * ## 为什么用 acrylic 而不是 `transparent: true`
 *
 * `transparent: true` 只是「让窗口透明」，背后是**未经处理的桌面**：
 * 文字压上去会和桌面图标、壁纸细节打架，Windows 上还会丢掉窗口阴影、
 * 圆角边缘发毛。而且它和 `titleBarOverlay` 一起用时，三个系统按钮的底
 * 会变成一块透明缺口。
 *
 * `backgroundMaterial: 'acrylic'` 是系统**自己**画的一层毛玻璃：
 * 桌面被模糊 + 提亮之后才透上来（正是原话里的「隐约看到桌面」），
 * 窗口阴影、圆角、贴靠、高对比度模式全都保留。
 *
 * 代价是它只在 **Windows 11 22H2（build 22621）及以上**可用。更低版本
 * 直接不开 —— 宁可没有玻璃，也不要一个黑窗或者一扇透明的窗。
 *
 * ## 与渲染进程的约定
 *
 * 开启时在加载地址上带 `?glass=1`，渲染进程据此给 <html> 打
 * `data-clab-glass="1"`，CSS 才把表面色换成半透明。**不通过 preload 传**：
 * 这个标记必须在首帧之前就位，走 IPC 会晚一帧、先闪一下实色界面。
 *
 * `CLAB_GLASS=0` 可强制关闭（排查「窗口发黑」这类问题时先关它）。
 */
function supportsWindowGlass(): boolean {
  if (process.env.CLAB_GLASS === '0') return false;
  if (process.platform !== 'win32') return false;
  // getSystemVersion() 形如 "10.0.26200"：第三个数字是 build
  const build = Number(process.getSystemVersion().split('.')[2] ?? 0);
  return build >= 22621;
}

const WINDOW_GLASS = supportsWindowGlass();
/** 玻璃开启时窗口底色必须是全透明，否则会把系统画的材质整块盖住 */
const TRANSPARENT_BG = '#00000000';

/** 加载地址：玻璃开启时带上标记（见 supportsWindowGlass 的注释） */
function withGlassFlag(url: string): string {
  if (!WINDOW_GLASS) return url;
  return `${url}${url.includes('?') ? '&' : '?'}glass=1`;
}

function resolvedMode(mode: ThemeMode): 'light' | 'dark' {
  if (mode !== 'system') return mode;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

/**
 * 把主题应用到原生层：themeSource + 窗口背景色。
 *
 * 三个窗口按钮已经不由系统画了（见上面的 A24 说明），所以这里没有
 * `setTitleBarOverlay` 这一步 —— 按钮的配色是纯 CSS 的事。
 */
function applyNativeTheme(mode: ThemeMode) {
  const resolved = resolvedMode(mode);
  nativeTheme.themeSource = mode;
  const bg = SURFACE_CONTENT[resolved];
  // 窗口还没建时 setBackgroundColor 无从谈起，先把值留着，建窗口时用
  if (mainWindow && !mainWindow.isDestroyed()) {
    // ⚠️ 玻璃开启时必须保持全透明：这行写回实色的话，系统画的 acrylic
    //    会被整块盖住 —— 用户看到的还是不透的窗口，且很难查出是哪一行干的
    mainWindow.setBackgroundColor(WINDOW_GLASS ? TRANSPARENT_BG : bg);
  }
  return bg;
}

/**
 * 系统主题变化时的兜底。
 *
 * 用户选了「跟随系统」时，Windows 一切深浅色，原生标题栏要跟着走。
 * 注意这里**不主动推给前端**：前端自己监听着 `prefers-color-scheme`，
 * 两边都从同一个源头拿值，不会分叉。
 */
function watchSystemTheme() {
  nativeTheme.on('updated', () => {
    const mode: ThemeMode = currentThemeMode;
    if (mode === 'system') applyNativeTheme('system');
  });
}

/** 当前生效的主题模式。初始为 system，等前端首帧 IPC 到达后更新 */
let currentThemeMode: ThemeMode = 'system';

function initialAccentPreset(): AccentPreset {
  try {
    const saved = loadPrefs().accentPreset;
    return isAccentPreset(saved) ? saved : ACCENT_PRESET_DEFAULT;
  } catch {
    return ACCENT_PRESET_DEFAULT;
  }
}

/** 当前生效的主题色预设：建窗口时即作为任务栏/窗口图标，前端首帧与切换时经 IPC 同步 */
let currentAccentPreset: AccentPreset = initialAccentPreset();

function windowIconPath(preset: AccentPreset): string {
  if (process.platform === 'win32') {
    const ico = join(__dirname, `icon-${preset}.ico`);
    if (existsSync(ico)) return ico;
  } else {
    const png = join(__dirname, `icon-${preset}.png`);
    if (existsSync(png)) return png;
  }
  return join(__dirname, 'icon.png');
}

// Windows Explorer 任务栏在窗口 AppUserModelID 命中开始菜单快捷方式（Clab.lnk）时，
// 优先画快捷方式/exe 图标并忽略 setIcon（实测 setIcon、setAppDetails 图标均无效）。
// 给窗口一个独立且不随预设变化的 AppUserModelID：图标完全交给 setIcon，
// 切换预设时任务栏按钮原位更新、不重排；dev 再加后缀避免与已安装版混在同一组。
function applyWindowTaskbarIdentity(win: BrowserWindow): void {
  if (process.platform !== 'win32' || win.isDestroyed()) return;
  win.setAppDetails({ appId: app.isPackaged ? 'com.catexlab.clab.win' : 'com.catexlab.clab.win.dev' });
}

function applyNativeAccentIcon(preset: AccentPreset): boolean {
  currentAccentPreset = preset;
  const image = nativeImage.createFromPath(windowIconPath(preset));
  if (image.isEmpty()) {
    console.warn(`[AccentIcon] 主题色图标缺失或无法解析：preset=${preset}（先跑 node scripts/make-accent-taskbar-icons.mjs）`);
    return false;
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    applyWindowTaskbarIdentity(win);
    win.setIcon(image);
  }
  if (process.platform === 'darwin' && app.dock) app.dock.setIcon(image);
  console.log(`[AccentIcon] 窗口/任务栏图标已切换 preset=${preset}`);
  return true;
}

/**
 * 把「是否最大化」推给渲染进程。
 *
 * 只在窗口真的存在时发；`webContents` 还没加载完时 `send` 不会抛错，
 * 只是丢包 —— 所以渲染进程侧另有一次 `invoke` 拉初始值（见 registerIpc）。
 */
function pushWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('clab:window-state', { maximized: mainWindow.isMaximized() });
}

/**
 * 窗口控制与主题的 IPC。**只在启动时注册一次**。
 *
 * 早先这些 handler 写在 `createWindow()` 里：macOS 上窗口关掉再从 Dock 点开
 * 会重新建窗，于是同一个通道被注册第二遍，一次 IPC 触发两次处理
 * （主题重复设置看不出来，但窗口按钮会「最大化 → 又还原」）。
 */
function registerIpc() {
  desktopMonitor = new DesktopMonitor({
    getOrigin: () => appOrigin,
    appearance: () => ({
      dark: resolvedMode(currentThemeMode) === 'dark', accent: currentAccentPreset, english: isEnglishInterface(),
    }),
    async tasks() {
      const origin = USE_HARNESS && !DEV_URL ? harnessManager.getOrigin() : appOrigin;
      if (!origin) throw new Error('Waiting for the local service');
      const token = USE_HARNESS && !DEV_URL ? harnessManager.getToken() : null;
      const response = await fetch(origin + '/api/desktop-monitor', {
        headers: token ? { [CLAB_TOKEN_HEADER]: token } : undefined,
        redirect: 'error', signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) throw new Error('Monitor unavailable');
      const { tasks } = await response.json() as { tasks: MonitorTask[] };
      if (!Array.isArray(tasks)) throw new Error('Invalid monitor response');
      return tasks;
    },
    open(sessionId) {
      showMainWindow();
      if (sessionId) mainWindow?.webContents.send('clab:permission-focus', sessionId);
    },
    changed(value) {
      mainWindow?.webContents.send('clab:monitor-changed', value);
      if (!value && !tray && !isQuitting && mainWindow && !mainWindow.isVisible()) showMainWindow();
    },
  });
  ipcMain.handle('clab:monitor-preferences', (event, patch) => {
    if (rejectUntrustedIpc(event, 'clab:monitor-preferences')) return null;
    return desktopMonitor?.configure(patch) ?? null;
  });
  ipcMain.on('clab:monitor-assistant', (event, suggestion: unknown, waiting: unknown) => {
    if (!isTrustedIpcSender(event) || event.sender !== mainWindow?.webContents) return;
    if (typeof suggestion === 'boolean' && typeof waiting === 'boolean') desktopMonitor?.assistant(suggestion, waiting);
  });
  ipcMain.on('clab:monitor-fold', event => {
    if (isTrustedIpcSender(event) && !closePromptOpen) foldMainWindow();
  });
  ipcMain.handle('clab:monitor-enabled', (event, value?: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:monitor-enabled')) return false;
    return typeof value === 'boolean' ? desktopMonitor?.setEnabled(value) : desktopMonitor?.isEnabled;
  });
  ipcMain.handle('clab:startup-mode', (event, value?: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:startup-mode') || !desktopMonitor) return null;
    if (value !== undefined && (!isStartupMode(value) || !desktopMonitor.setStartupMode(value))) return null;
    return desktopMonitor.startupMode;
  });
  ipcMain.handle('clab:lightweight-shortcut', event => {
    if (rejectUntrustedIpc(event, 'clab:lightweight-shortcut')) return false;
    return createLightweightShortcut();
  });
  // Only Clab's own top-level windows share drafts. Browser tabs and remote
  // clients never have a route to the desktop profile.
  let drafts: ReturnType<typeof openComposerDrafts> | undefined;
  ipcMain.handle('clab:drafts-load', async event => {
    if (!isTrustedIpcSender(event) && !isConversationWindowSender(event)) return null;
    // Both the installed app and `electron .` serve the bundled UI on a
    // changing port. Never share profile drafts with a dev or external server.
    if (!USE_HARNESS || DEV_URL) return null;
    try {
      drafts ??= openComposerDrafts(process.env.CLAB_DATA_DIR!);
      return (await drafts).entries();
    } catch (error) {
      drafts = undefined;
      recordStartup('draft_load_failed', startupErrorFields(error));
      return null;
    }
  });
  ipcMain.handle('clab:drafts-write', async (event, key: unknown, value: unknown) => {
    if (!isTrustedIpcSender(event) && !isConversationWindowSender(event)) return false;
    if (!drafts || !(await drafts).write(key, value)) return false;
    for (const win of [mainWindow, ...conversationWindows]) {
      if (!win || win.isDestroyed() || win.webContents === event.sender) continue;
      if (new URL(win.webContents.getURL() || 'about:blank').origin === appOrigin) {
        win.webContents.send('clab:drafts-changed', key, value);
      }
    }
    return true;
  });
  app.once('will-quit', () => { void drafts?.then(store => store.close()).catch(() => {}); });
  ipcMain.handle('clab:workbuddy-web-quota', event => {
    if (rejectUntrustedIpc(event, 'clab:workbuddy-web-quota')) return null;
    return requestWebsiteQuota('workbuddy', 'read');
  });
  ipcMain.handle('clab:open-workbuddy-website', event => {
    if (rejectUntrustedIpc(event, 'clab:open-workbuddy-website')) return null;
    return requestWebsiteQuota('workbuddy', 'open');
  });
  ipcMain.handle('clab:paratera-quota', (event, method: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:paratera-quota')) return null;
    if (method !== 'open' && method !== 'read' && method !== 'disconnect') return null;
    return requestWebsiteQuota('paratera', method);
  });
  ipcMain.handle('clab:open-conversation-window', async (event, id: unknown, local: unknown) => {
    if (!isTrustedIpcSender(event) && !isConversationWindowSender(event)) return false;
    if (!appOrigin || typeof id !== 'string' || (local === true
      ? !id.trim() || id.length > 600 || /[\x00-\x1f]/.test(id)
      : !/^[\w-]{1,120}$/.test(id))) return false;
    const origin = appOrigin;
    const target = new URL(local === true ? '/' : `/chat/${encodeURIComponent(id)}`, origin);
    if (local === true) target.searchParams.set('conversation', id);
    const win = new BrowserWindow({
      width: 1080, height: 720, minWidth: 720, minHeight: 520, show: false,
      autoHideMenuBar: true, title: 'Clab', icon: windowIconPath(currentAccentPreset),
      ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : {}),
      backgroundColor: SURFACE_CONTENT[resolvedMode(currentThemeMode)],
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true,
        preload: join(__dirname, 'preload.cjs'),
        additionalArguments: ['--clab-conversation-window'],
      },
    });
    applyWindowTaskbarIdentity(win);
    conversationWindows.add(win);
    win.on('closed', () => conversationWindows.delete(win));
    win.once('ready-to-show', () => win.show());
    const restrictNavigation = (event: Electron.Event, url: string) => {
      if (new URL(url).origin !== origin) event.preventDefault();
    };
    win.webContents.on('will-navigate', restrictNavigation);
    win.webContents.on('will-redirect', restrictNavigation);
    win.webContents.setWindowOpenHandler(({ url }) => {
      const external = normalizeBrowserUrl(url);
      if (external) void shell.openExternal(external);
      return { action: 'deny' };
    });
    try {
      await win.loadURL(target.href);
      return true;
    } catch {
      if (!win.isDestroyed()) win.destroy();
      return false;
    }
  });

  // 前端首帧会把主题偏好发过来；此后每次用户在设置里改主题都会再发一次。
  ipcMain.on('clab:set-theme', (_e, mode: ThemeMode) => {
    if (rejectUntrustedIpc(_e, 'clab:set-theme')) return;
    if (mode !== 'system' && mode !== 'light' && mode !== 'dark') return;
    currentThemeMode = mode;
    const bg = applyNativeTheme(mode);
    // 打一行日志：这条链路（前端 → IPC → 原生主题）中间任何一环断了，
    // 界面都照样正常，只有窗口底色与原生滚动条会停在旧值 —— 那些不出现在
    // 任何 page.screenshot 里（一个是窗口背景，一个是系统绘制的控件），
    // 所以让主进程把实际生效的值说出来，打靶脚本才能断言它。
    console.log(
      `[Theme] 原生主题 themeSource=${nativeTheme.themeSource} bg=${WINDOW_GLASS ? TRANSPARENT_BG : bg}` +
        ` caption=self`
    );
  });

  ipcMain.on('clab:set-accent-preset', (event, preset: unknown) => {
    if (!isTrustedIpcSender(event) && !isConversationWindowSender(event)) {
      rejectUntrustedIpc(event, 'clab:set-accent-preset');
      return;
    }
    if (!isAccentPreset(preset)) return;
    applyNativeAccentIcon(preset);
  });

  // 三个窗口按钮（TitleBar.tsx）的动作。无边框窗口里没有系统按钮，
  // 最小化/最大化/关闭必须由页面发指令、主进程执行。
  ipcMain.on('clab:window-control', (_e, action: 'minimize' | 'maximize' | 'close') => {
    if (rejectUntrustedIpc(_e, 'clab:window-control')) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') {
      // 一个通道承担「最大化 / 还原」两件事：按钮只有一个，状态由主进程判定，
      // 免得页面记的 isMaximized 与真实状态分叉。
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'close') mainWindow.close();
  });

  // 初始状态：页面挂载时拉一次。事件推送只能覆盖「之后的」变化，
  // 窗口若以最大化状态恢复（Electron 会记住上次尺寸/状态），首帧就拉不到了。
  ipcMain.handle('clab:window-state', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:window-state')) return null;
    return {
      maximized: !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized(),
    };
  });

  // 关于页：版本与构建信息。版本号必须走 app.getVersion()（读打包后的
  // package.json），不能在前端 import package.json —— 那样打进 bundle 的是
  // 构建时的值，和实际运行的二进制可能不是同一个版本。
  ipcMain.handle('clab:app-info', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:app-info')) return null;
    return {
      name: app.getName(),
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
      platform: process.platform,
      arch: process.arch,
    };
  });

  // 关于页：打开随包分发的第三方许可清单。
  //
  // 为什么不让前端直接 openPath(app.asar/THIRD-PARTY-LICENSES.txt)：
  // asar 是虚拟文件系统，fs 垫片读得到，但 shell.openPath 交给系统后
  // 系统不认识 asar 内的路径 —— 点了没反应。所以先读内容、落到临时目录的
  // 真实文件，再把真实路径交给系统程序打开。
  //
  // 文件名带版本号：不同版本各留一份，避免系统缓存旧内容；临时目录由系统
  // 回收，不写进 dataDir（清单是只读的法律声明，不是用户数据）。
  ipcMain.handle('clab:open-license-text', async (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:open-license-text')) return '来源校验失败';
    const src = join(app.getAppPath(), 'THIRD-PARTY-LICENSES.txt');
    let content: string;
    try {
      content = readFileSync(src, 'utf8');
    } catch (e) {
      return `许可清单读取失败：${e instanceof Error ? e.message : String(e)}`;
    }
    const dest = join(tmpdir(), `Clab-THIRD-PARTY-LICENSES-${app.getVersion()}.txt`);
    try {
      writeFileSync(dest, content, 'utf8');
      return await shell.openPath(dest);
    } catch (e) {
      return e instanceof Error ? e.message : '打开失败';
    }
  });

  /* ── 应用内检查更新 ──────────────────────────────────────────────
   *
   * 主进程是唯一能碰网络与文件系统的一侧。渲染进程只能「请求检查 /
   * 请求下载 / 请求退出安装」，判定与校验全部在这里完成 ——
   * 页面拿不到「跳过验签」「指定替换路径」这类能力。
   */
  ipcMain.handle('clab:update-state', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:update-state')) return null;
    return updater.getState();
  });
  ipcMain.handle('clab:update-check', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:update-check')) return null;
    return updater.check();
  });
  ipcMain.handle('clab:update-download', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:update-download')) return null;
    return updater.download();
  });
  ipcMain.handle('clab:update-quit-install', async (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:update-quit-install')) return null;
    const result = await updater.quitAndInstall(async () => {
      if (!USE_HARNESS || await idleForUpdate()) return;
      return isEnglishInterface() ? 'Wait until background tasks finish before installing the update.'
        : '请等后台任务结束后再安装更新。';
    });
    if (result.ok) stopServiceOnQuit = true;
    return result;
  });
  // 「忽略」只清上一次交接失败的提示与残留；网络/验签/哈希类错误没有这个
  // 入口 —— 它们重试一次就会重新出现，藏起来只会误导用户。
  ipcMain.handle('clab:update-dismiss', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:update-dismiss')) return null;
    return updater.dismissError();
  });

  ipcMain.handle('clab:knowledge-notes', async (event, action: unknown, id: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:knowledge-notes')) return false;
    const notes = await import('../server/knowledge/source-notes.js');
    if (action === 'page' && typeof id === 'string') return notes.openOneNotePage(id);
    if (action === 'profile') return notes.feishuProfile();
    if (action === 'configure') return notes.configureFeishu(id);
    if (action === 'documents') return notes.listFeishuDocuments(id);
    if (action === 'authorize' || action === 'authorizeSearch') {
      return notes.authorizeFeishu(url => shell.openExternal(url), action === 'authorizeSearch');
    }
    return false;
  });
  ipcMain.handle('clab:easy-rag', (event, action: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:easy-rag') || (action !== 'status' && action !== 'open')) {
      return { state: 'unavailable' };
    }
    return easyRag(action, url => shell.openExternal(url));
  });

  // A63：工作区 —— 选目录对话框。
  //
  // `properties: ['openDirectory']` 让对话框只能选文件夹（不能选文件），
  // 这与「工作目录」的语义一致；不传的话用户选到一个 .txt 也能确定，
  // 之后 Agent 在该路径上 spawn 才失败。
  //
  // 用户取消 → filePaths 是空数组 → 返回 null。前端把 null 当「没选」，
  // 保持原值不动 —— 取消是一次正常的用户决定，不该弹任何提示。
  ipcMain.handle('clab:pick-directory', async (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:pick-directory')) return null;
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择工作目录',
      properties: ['openDirectory'],
    });
    return canceled || filePaths.length === 0 ? null : filePaths[0];
  });

  // A63：工作区 —— 在资源管理器里打开。路径不存在时 Electron 返回 false，
  // 这里同样不抛：调用方（前端）紧接着就会看到界面没有反应，
  // 而路径在上一动已经校验过，走到这里基本不可能不存在。
  ipcMain.handle('clab:reveal-in-folder', (_e, p: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:reveal-in-folder')) return false;
    if (typeof p !== 'string' || !p) return false;
    shell.showItemInFolder(p);
    return true;
  });

  /**
   * A93：剪贴板图片落盘，返回绝对路径。
   *
   * ## 为什么必须经过主进程
   *
   * 附件链路传的是**路径**：`ChatInput` 把附件拼成 `- <绝对路径>` 塞进消息正文，
   * Agent 拿到的是可直接读的文件路径。剪贴板里的图片只有一个 Blob，没有路径
   * （Electron 44 起 `File.path` 已移除，`webUtils.getPathForFile` 对剪贴板
   * 生成的 File 也返回空串）。所以只能自己写一份出来。
   *
   * ## 为什么写 temp 而不是 data/
   *
   * `data/` 是用户数据目录（数据库 + 生成图缓存），AGENTS §6 明令禁止清理；
   * 粘贴来的截图是一次性素材，混进去会让「用户数据」和「临时文件」的边界
   * 变模糊，而且没人会去回收它。放系统 temp，由系统自己收。
   *
   * ## 边界
   *
   * · 扩展名走白名单，避免把任意后缀写进临时目录；
   * · 单次 32 MB 上限 —— 剪贴板截图正常在 1~5 MB，超过这个量级多半是
   *   用户误粘了一个巨型文件，静默失败比塞进消息正文更好；
   * · 失败一律返回 null，前端据此给出「粘贴失败」提示，不抛异常。
   */
  ipcMain.handle('clab:save-pasted-image', (_e, payload: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:save-pasted-image')) return null;
    if (!payload || typeof payload !== 'object') return null;
    const { bytes, ext } = payload as { bytes?: unknown; ext?: unknown };
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
    if (bytes.length > 32 * 1024 * 1024) return null;
    const safeExt =
      typeof ext === 'string' && /^(png|jpe?g|gif|webp|bmp)$/i.test(ext) ? ext.toLowerCase() : 'png';
    try {
      const dir = join(app.getPath('temp'), 'clab-paste');
      mkdirSync(dir, { recursive: true });
      const name = `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
      const file = join(dir, name);
      writeFileSync(file, bytes);
      return file;
    } catch {
      return null;
    }
  });

  /**
   * A86：新建工作区。
   *
   * 两步：① 用户在原生对话框里选**父目录**；② 在它下面建一个空文件夹。
   *
   * ## 为什么建目录放在主进程，而不是给后端加 mkdir
   *
   * `server/fs.ts` 的定位是**只读**（见该文件开头的三条边界）。为了一个
   * 「新建工作区」给它开写接口，等于让任何能调 HTTP 的会话在任意位置造目录。
   * 而这里父目录由用户亲手选，写操作的范围被一次显式交互锁死了。
   *
   * ## 名字为什么是自动的
   *
   * 原生目录对话框只负责「选位置」，没有输入框；为一次命名再拉一个自绘弹窗
   * 不划算。默认名 `新工作区`，重名自动加序号（`新工作区-2`…）。用户想改名
   * 就在资源管理器里改 —— 绑定的是路径，改名后重新选一次即可。
   *
   * @returns `{path}` 成功 / `{error}` 失败原因 / `null` 用户取消
   */
  ipcMain.handle('clab:create-workspace', async (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:create-workspace')) return null;
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择新工作文件夹的存放位置',
      buttonLabel: '在这里新建',
      // createDirectory 只在 macOS 生效（给对话框加「新建文件夹」按钮）；
      // Windows 的目录选择框本来就自带「新建文件夹」，不需要它。
      properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || filePaths.length === 0) return null;

    const parent = filePaths[0];
    const base = '新工作区';
    let target = join(parent, base);
    for (let i = 2; existsSync(target) && i <= 99; i++) {
      target = join(parent, `${base}-${i}`);
    }
    if (existsSync(target)) {
      return { error: `「${base}」同名目录太多了，请先整理一下 ${parent}` };
    }
    try {
      mkdirSync(target);
    } catch (e) {
      return { error: e instanceof Error ? e.message : '新建目录失败' };
    }
    return { path: target };
  });

  // A77：工作区文件面板 —— 用系统默认程序打开一个文件。
  //
  // 只接受**绝对路径**：面板里的绝对路径由服务端从 session.cwd 算出来，
  // 前端不参与拼路径。收下相对路径再按进程 cwd 解析，打开的很可能是
  // 应用自己的安装目录里的文件，而用户以为打开了项目里的那个。
  //
  // 返回空串 = 成功，返回字符串 = 失败原因（Electron 的约定）。
  // 前端据此显示一句人话，而不是「点了没反应」。
  ipcMain.handle('clab:open-path', async (_e, p: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:open-path')) return '来源校验失败';
    if (typeof p !== 'string' || !p) return '路径为空';
    if (!isAbsolute(p)) return '只接受绝对路径';
    try {
      return await shell.openPath(p);
    } catch (e) {
      return e instanceof Error ? e.message : '打开失败';
    }
  });

  // Pasted and generated images can have no file reference. Only accept a
  // rendered PNG snapshot, never a URL, renderer-supplied MIME type or path.
  ipcMain.handle('clab:open-image-tab', async (event, bytes: unknown, name: unknown) => {
    if (!isTrustedIpcSender(event) || !(bytes instanceof ArrayBuffer) ||
        bytes.byteLength > MAX_PASTED_IMAGE_BYTES || typeof name !== 'string') return false;
    const data = Buffer.from(bytes);
    if (data.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false;
    return browserPanel.openFile({ key: randomUUID(), type: 'image/png', data,
      name: name.slice(0, 128) || 'image.png' }, browserPanel.workspaceId).catch(() => false);
  });

  ipcMain.handle('clab:chat-file-action', async (event, messageId, source, action, editor, line, activated) => {
    if (!appOrigin || (!isTrustedIpcSender(event) && !isConversationWindowSender(event))) return false;
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || ((action === 'browser' || action === 'image-tab') && owner !== mainWindow)) return false;
    const token = harnessManager.getToken();
    const workspace = browserPanel.workspaceId;
    return handleChatFile(owner, appOrigin, token ? { [CLAB_TOKEN_HEADER]: token } : {},
      messageId, source, action, file => browserPanel.openFile(file, workspace), editor, line, activated === true).catch(() => false);
  });

  ipcMain.handle('clab:external-editors', event => {
    if (!isConversationWindowSender(event) && rejectUntrustedIpc(event, 'clab:external-editors')) return null;
    return listExternalEditors();
  });
  ipcMain.handle('clab:default-external-editor', (event, id: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:default-external-editor') || typeof id !== 'string') return null;
    return setDefaultExternalEditor(id);
  });
  ipcMain.handle('clab:custom-external-editor', async event => {
    if (rejectUntrustedIpc(event, 'clab:custom-external-editor') || !mainWindow) return null;
    const english = isEnglishInterface();
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: english ? 'Choose an editor' : '选择外部编辑器',
      properties: ['openFile'],
      ...(process.platform === 'win32' ? { filters: [{ name: english ? 'Applications' : '应用程序', extensions: ['exe'] }] } : {}),
    });
    return canceled || !filePaths[0] ? null : setCustomExternalEditor(filePaths[0]);
  });
  ipcMain.handle('clab:open-in-editor', async (event, file: unknown, line: unknown, editor: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:open-in-editor') || typeof file !== 'string' || !isAbsolute(file)) return 'failed';
    if (line !== undefined && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1)) return 'failed';
    if (editor !== undefined && typeof editor !== 'string') return 'failed';
    return openInExternalEditor(file, line, editor);
  });

  // Separate from arbitrary links. Only the main Clab window can ask the
  // installed Codex client to open an existing local UUID (never a prompt).
  ipcMain.handle('clab:open-codex-thread', async (event, id: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:open-codex-thread')) return false;
    if (typeof id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) return false;
    try { await shell.openExternal('codex://threads/' + id); return true; }
    catch { return false; }
  });

  // A174：正文外链的「系统浏览器」打开方式。
  //
  // 主进程侧再收敛一次协议：渲染层只挑 http/https，但渲染层可能被绕过
  // （插件注入 / 粘贴内容），而 `shell.openExternal` 对 `file:`、自定义
  // 协议是直接交给系统的 —— 那是任意程序启动面。这里用浏览器面板同款
  // `normalizeBrowserUrl`（只放行 http/https），非法一律 false。
  ipcMain.handle('clab:open-external', async (_e, raw: unknown) => {
    if (!isConversationWindowSender(_e) && rejectUntrustedIpc(_e, 'clab:open-external')) return false;
    if (typeof raw !== 'string') return false;
    const url = normalizeBrowserUrl(raw);
    if (!url) return false;
    try {
      await shell.openExternal(url);
      return true;
    } catch {
      return false;
    }
  });

  /* ── P2：浏览器预览视图 ─────────────────────────────────────────────
   *
   * 渲染进程只能「请求」，不能「操作」：bounds / 可见性 / 导航全部经这里
   * 转交 browserPanel。视图本身由主进程创建并挂在 contentView 上，
   * 页面里跑的是任意远程内容，所以它拿不到我们那套 preload 桥。
   */
  ipcMain.on('clab:browser-rect', (_e, rect: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-rect')) return;
    if (!rect || typeof rect !== 'object') return;
    const r = rect as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    browserPanel.setBounds({
      x: num(r.x),
      y: num(r.y),
      width: num(r.width),
      height: num(r.height),
    });
  });

  ipcMain.on('clab:browser-visible', (_e, visible: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-visible')) return;
    browserPanel.setVisible(visible === true);
  });

  ipcMain.handle('clab:browser-load', (_e, url: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-load')) return false;
    if (typeof url !== 'string') return false;
    // 只放行 http/https：拒绝时返回 false，前端在地址栏上如实提示
    return browserPanel.load(url);
  });

  ipcMain.on('clab:browser-close-page', event => {
    if (rejectUntrustedIpc(event, 'clab:browser-close-page')) return;
    browserPanel.closePage();
  });

  ipcMain.on('clab:browser-workspace', (event, id: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:browser-workspace')) return;
    if (id === undefined || (typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id))) browserPanel.switchWorkspace(id);
  });

  ipcMain.handle('clab:browser-back', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-back')) return null;
    return browserPanel.goBack();
  });
  ipcMain.handle('clab:browser-forward', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-forward')) return null;
    return browserPanel.goForward();
  });
  ipcMain.handle('clab:browser-reload', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-reload')) return null;
    return browserPanel.reload();
  });
  ipcMain.handle('clab:browser-devtools', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-devtools')) return null;
    return browserPanel.openDevTools();
  });
  ipcMain.handle('clab:browser-state', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-state')) return null;
    return browserPanel.getState();
  });
  ipcMain.handle('clab:browser-tab', (event, action: unknown, id: unknown, url: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:browser-tab')) return false;
    return browserPanel.tab(action,id,url);
  });
  ipcMain.handle('clab:browser-record', (event, id: unknown, enabled: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:browser-record')) return false;
    return browserPanel.record(id,enabled);
  });
  ipcMain.handle('clab:browser-frame', (event, id: unknown) => {
    if (rejectUntrustedIpc(event, 'clab:browser-frame')) return null;
    return browserPanel.capture(id);
  });
  ipcMain.handle('clab:browser-design-mode', (_e, enabled: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:browser-design-mode')) return false;
    return browserPanel.setDesignMode(enabled === true);
  });

  // P3：人机同屏状态。给界面底部那一行状态条用 —— 「Agent 能不能连上」
  // 必须让用户看见，而不是一个只在文档里存在的约定。
  ipcMain.handle('clab:cdp-info', (_e) => {
    if (rejectUntrustedIpc(_e, 'clab:cdp-info')) return null;
    const d = currentCdpDescriptor();
    return {
      enabled: d.enabled,
      port: d.port,
      hasTarget: !!d.target,
      targetUrl: d.target?.url ?? '',
    };
  });

  /* ── P4：终端（PTY 优先，管道版兜底） ─────────────────────────────────
   *
   * 与浏览器视图同一套口径：渲染进程只能「请求」，不能「操作」。shell 由
   * 主进程创建，cwd 由主进程校验，生命周期由主进程收尾。
   *
   * 来源校验是这里最要紧的一条：`clab:terminal-*` 拼起来就是一个「任意命令
   * 执行」能力，而本应用开着仅回环的 CDP 调试端口 —— 能连上端口的进程
   * 不该顺带拿到终端。每条入口都先过 senderFrame 校验（见 rejectUntrustedIpc）。
   */
  const pushTerminalData = (chunk: string, sessionId?: string) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('clab:terminal-data', chunk, sessionId);
  };
  const pushTerminalState = (state: TerminalState, sessionId?: string) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('clab:terminal-state', state, sessionId);
  };
  const selectTerminal = (id: unknown, create = false) => {
    if (id === undefined) return terminal;
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id)) return;
    let scoped = taskTerminals.get(id);
    if (!scoped && create) {
      if (taskTerminals.size >= 32) {
        const inactive = [...taskTerminals].find(([, instance]) => !instance.getState().running);
        if (!inactive) return;
        taskTerminals.delete(inactive[0]);
      }
      scoped = new TerminalSession();
      scoped.onData(chunk => pushTerminalData(chunk, id));
      scoped.onState(state => pushTerminalState(state, id));
      taskTerminals.set(id, scoped);
    }
    return scoped;
  };

  ipcMain.handle('clab:terminal-shells', _e => {
    if (rejectUntrustedIpc(_e, 'clab:terminal-shells')) return [];
    return listAvailableShells();
  });

  ipcMain.handle('clab:terminal-start', (_e, cwd: unknown, reuseRunning: unknown, id?: unknown, shellId?: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:terminal-start')) {
      return { ok: false, error: '来源校验失败' };
    }
    if (typeof cwd !== 'string') return { ok: false, error: '工作目录参数不合法' };
    const selectedShell = typeof shellId === 'string' && /^[a-z0-9_-]{1,32}$/i.test(shellId) ? shellId : undefined;
    return selectTerminal(id, true)?.start(cwd, reuseRunning === true, selectedShell) ?? { ok: false, error: '无法打开此任务的终端' };
  });

  /**
   * 输入。PTY 模式下这是**原始键流**（含转义序列与 `\r`），管道版模式下
   * 是一整行命令文本 —— 由 `terminal.write()` 按当前通道分派。
   */
  ipcMain.on('clab:terminal-input', (_e, data: unknown, id?: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:terminal-input')) return;
    if (typeof data !== 'string') return;
    selectTerminal(id)?.write(data);
  });

  /** 改尺寸。PTY 需要它来重排屏幕（vim 的状态栏、top 的表格都靠这个）。 */
  ipcMain.handle('clab:terminal-resize', (_e, size: unknown, id?: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:terminal-resize')) return null;
    const scoped = selectTerminal(id);
    if (!scoped || !size || typeof size !== 'object') return scoped?.getState() ?? null;
    const { cols, rows } = size as { cols?: unknown; rows?: unknown };
    if (typeof cols === 'number' && typeof rows === 'number') {
      scoped.resize(cols, rows);
    }
    return scoped.getState();
  });

  ipcMain.handle('clab:terminal-kill', (_e, id?: unknown, dispose?: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:terminal-kill')) return null;
    const scoped = selectTerminal(id);
    scoped?.kill();
    if (dispose === true && typeof id === 'string') {
      taskTerminals.delete(id);
    }
    return null;
  });

  ipcMain.handle('clab:terminal-state', (_e, id?: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:terminal-state')) return null;
    return selectTerminal(id)?.getState() ?? null;
  });

  // 输出历史：用户先敲几条命令再切到文件标签，回来不该看到一片空白
  ipcMain.handle('clab:terminal-output', (_e, id?: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:terminal-output')) return null;
    return selectTerminal(id)?.getOutput() ?? '';
  });

  terminal.onData(pushTerminalData);
  terminal.onState(pushTerminalState);

  /**
   * A132：权限申请的前台召回 —— **只提醒，不批准**。
   *
   * 通知里刻意不放 `buttons`：脱离应用、没看清完整命令就点「允许」，
   * 等于免密授权。点通知只做一件事：把窗口拉到前台，再让渲染进程定位到
   * 那条会话。授权动作必须在应用内、看着完整命令完成。
   *
   * 节流放在主进程而不是 store：只有这里知道「窗口是不是在前台」，
   * 也只有这里能保证「同一会话的多条请求只响一次」不被两次并发 push 击穿。
   */
  const notified = new Set<string>();
  ipcMain.on('clab:permission-notify', (_e, payload: unknown) => {
    if (rejectUntrustedIpc(_e, 'clab:permission-notify')) return;
    const p = payload as { requestId?: string; sessionId?: string; title?: string; body?: string };
    if (!p?.requestId || !p.sessionId) return;
    if (notified.has(p.sessionId)) return;
    // 在前台就只弹 Dock —— 屏幕上都看见了还弹系统横幅是二次打扰
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return;
    notified.add(p.sessionId);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(true);
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: p.title ?? 'Clab：等待授权', body: p.body ?? '' });
    n.on('click', () => {
      showMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('clab:permission-focus', p.sessionId);
      }
    });
    // 关掉横幅就允许同一会话再提醒一次：用户没点进去，说明还没看到
    n.on('close', () => notified.delete(p.sessionId!));
    n.show();
  });

  ipcMain.on('clab:attention-notify', event => {
    if (rejectUntrustedIpc(event, 'clab:attention-notify') || !mainWindow || mainWindow.isDestroyed() || mainWindow.isFocused()) return;
    mainWindow.flashFrame(true);
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: 'Clab 代办事项',
      body: '有一项长期研究需要你判断。打开 Clab 查看。',
    });
    notification.on('click', () => {
      showMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('clab:attention-focus');
    });
    notification.show();
  });

  // ── M01：本机 token 下发 + harness 状态事件 ──────────────────────────────
  //
  // 渲染端经 preload 的 getApiToken() 拉一次，api.ts 内存缓存、每个 /api
  // 请求带 x-clab-token 头。token 不落任何持久化存储、不进 URL —— 只活在
  // main 内存、harness env 与 0600 文件三处（§7.5 红线：不进日志/argv）。
  ipcMain.handle('clab:api-token', _e => {
    if (!isConversationWindowSender(_e) && rejectUntrustedIpc(_e, 'clab:api-token')) return null;
    return USE_HARNESS ? harnessManager.getToken() : null;
  });

  harnessManager.onUiEvent(ev => {
    const win = mainWindow;
    const alive = win && !win.isDestroyed();
    if (ev.type === 'recovered') {
      const newOrigin = `http://127.0.0.1:${ev.port}`;
      const notify = () => {
        if (alive) win!.webContents.send('clab:harness-event', { type: 'recovered', port: ev.port });
      };
      // 重启复用同端口时 origin 不变，免 reload；变了才整页迁移（旧 origin
      // 的连接已随上一代进程死透，页面刷新是唯一诚实的恢复方式）。
      if (alive && !DEV_URL) {
        let currentOrigin: string | null = null;
        try {
          currentOrigin = new URL(win!.webContents.getURL()).origin;
        } catch {
          currentOrigin = null;
        }
        if (currentOrigin && currentOrigin !== newOrigin) {
          appOrigin = newOrigin;
          desktopMonitor?.start();
          void loadWithRetry(win!, newOrigin)
            .then(notify)
            .catch(err => console.error('[Main] 迁移到新 harness 地址失败:', (err as Error).message));
          return;
        }
      }
      notify();
      return;
    }
    if (alive) win!.webContents.send('clab:harness-event', ev);
    if (ev.type === 'gave-up' && alive) {
      // 看门狗 3 次退避重启都失败：明说，不装无事发生。渲染端还在 ——
      // 窗口不退出，用户可以手动重启应用（会话数据都在磁盘上）。
      void dialog.showMessageBox({
        type: 'error',
        title: 'Clab',
        message: '核心服务多次重启失败',
        detail: '后台服务已尝试自动重启 3 次仍未成功。你的会话数据不受影响；请重启应用，若持续出现请查看日志反馈问题。',
        buttons: ['好'],
        noLink: true,
      });
    }
  });
}

async function createWindow() {
  const url = await resolveAppUrl();
  // IPC 来源白名单：窗口加载的 origin。必须在建窗前设好，否则首帧的
  // preload 调用会因为「白名单还没值」被自己的校验拒掉。
  try {
    appOrigin = new URL(url).origin;
  } catch {
    appOrigin = null;
  }

  /**
   * 默认窗口尺寸：按屏幕工作区取比例，再夹到合理区间。
   *
   * 原先写死 1360×900。在 1920×1080 上占 71% 看着还行，但在 1440×900、
   * 1366×768 这类笔记本屏上几乎铺满整个桌面 —— 最大化按钮按下去几乎没变化，
   * 等于失去了意义。
   *
   * 现在按工作区（已扣除任务栏）的 75% 算，再夹到 [960,1280] × [600,820]：
   *   1920×1080 → 1280×820（约 67% × 76%，四周留出明显桌面）
   *   1440×900  → 1080×675
   *   1366×768  → 1024×600（触到下限，但仍不顶屏幕边缘）
   * 用户上一次手动调整的尺寸仍由 Electron 自己记忆，这里只管首次启动。
   */
  const { workAreaSize } = screen.getPrimaryDisplay();
  const width = Math.max(960, Math.min(1280, Math.round(workAreaSize.width * 0.75)));
  const height = Math.max(600, Math.min(820, Math.round(workAreaSize.height * 0.75)));

  console.log(
    `[Main] 窗口 ${width}x${height}（工作区 ${workAreaSize.width}x${workAreaSize.height}，` +
      `占 ${Math.round((width / workAreaSize.width) * 100)}% x ${Math.round((height / workAreaSize.height) * 100)}%）`
  );

  const initialMode = resolvedMode(currentThemeMode);

  mainWindow = new BrowserWindow({
    width,
    height,
    // 最小尺寸给到 720 —— 前端在 900px 以下会切成单栏模式，
    // 导航条 56 + 单栏内容，720 宽仍然够用。
    // 原先 960 是「够放下三栏」的下限，但那把单栏模式也一并挡掉了。
    minWidth: 720,
    minHeight: 520,
    center: true,
    // 窗口左上角与任务栏都用它。图标由 scripts/build-electron.mjs 拷到
    // dist-electron/ —— 不能指向 build/icon.png，那个目录是构建资源、
    // 不进 app.asar，打包态会静默失效。
    // 设计源是 build/logo-source.png（彩色徽章），位图由 scripts/make-icons.mjs
    // 栅格化生成；托盘图标是同源的 tray-icon.ico（见 createTray）。
    icon: windowIconPath(currentAccentPreset),
    show: false, // 等首帧渲染完再显示，避免白屏闪一下
    autoHideMenuBar: true,
    title: 'Clab',
    // 无边框：标题条与三个窗口按钮全部由页面画（见文件头「为什么现在连三个
    // 窗口按钮也自己画了」）。macOS 仍走 hiddenInset —— 红黄绿三灯由系统画、
    // 位置固定在左上，自绘没有收益（也拿不到那套系统行为）。
    //
    // `thickFrame` 保持默认 true：它给的是「可拖边缘缩放 + 窗口阴影 + 动画 +
    // 贴靠」，这些都不依赖系统标题栏。设 false 会一起丢掉，窗口变成一块
    // 没有阴影的硬纸板。
    frame: process.platform === 'darwin',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : {}),
    // 窗口底色跟随主题，而不是写死白色。
    // 写死 #ffffff 的后果：深色主题下首帧渲染前会白闪一下，
    // 拖动/缩放时窗口边缘也会露出白边。
    // 玻璃态下必须是全透明 —— 见 TRANSPARENT_BG 的注释。
    backgroundColor: WINDOW_GLASS ? TRANSPARENT_BG : SURFACE_CONTENT[initialMode],
    // 系统画的毛玻璃底（桌面被模糊后透上来）。Windows 10 / Win11 21H2 不支持，
    // 所以由 supportsWindowGlass() 决定给不给这个字段 —— 传了不支持的平台会抛错。
    ...(WINDOW_GLASS ? { backgroundMaterial: 'acrylic' as const } : {}),
    webPreferences: {
      // 前端不依赖任何 Electron API，所以关掉 Node 集成：
      // 既让渲染进程与浏览器环境保持完全一致（同一套代码、同一套调试），
      // 也收紧了安全面。
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // 主题桥（见 preload.cjs）：前端把主题偏好同步过来，主进程据此调
      // nativeTheme.themeSource + setBackgroundColor。
      // 不配它前端就拿不到这个通道，原生标题栏会永远是系统色，
      // 于是「应用深色 + 标题栏浅色」的割裂修不掉。
      //
      // ⚠️ 在 Electron 44 里 preload 必须写在 webPreferences 内 ——
      // 它已从顶层 BrowserWindowConstructorOptions 移到 WebPreferences，
      // 写在顶层 TS 会报 TS2353（不在已知属性里）。
      preload: join(__dirname, 'preload.cjs'),
    },
  });
  applyWindowTaskbarIdentity(mainWindow);

  // 最大化状态推给渲染进程：按钮的字形要在「最大化」与「还原」之间切换，
  // 而这件事**只有主进程知道** —— 用户也可能通过双击标题栏、Win+↑、
  // 拖到屏幕顶部来最大化，那些路径都不经过页面里的按钮。
  // 漏了这条推送，按钮图标会与实际状态分叉：窗口已经最大化，图标还画着「最大化」。
  mainWindow.on('minimize', () => {
    if (isQuitting || !mainWindow || !desktopMonitor) return;
    const mode = desktopMonitor.minimizeBehavior;
    if (mode === 'auto') desktopMonitor.fold();
    else if (mode === 'tray' && tray) mainWindow.hide();
  });
  mainWindow.on('restore', () => desktopMonitor?.restore());
  mainWindow.on('maximize', pushWindowState);
  mainWindow.on('unmaximize', pushWindowState);
  // 全屏/退出全屏不改变 isMaximized，但布局会变（页面铺满整屏），
  // 一并推一次，按钮不会因此停在错的字形上。
  mainWindow.on('enter-full-screen', pushWindowState);
  mainWindow.on('leave-full-screen', pushWindowState);

  // One decision for the caption button, Alt+F4 and taskbar close.
  mainWindow.on('close', event => {
    if (isQuitting) return;
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    event.preventDefault();
    if (closePromptOpen) return;
    closePromptOpen = true;
    void handleCloseRequest(win)
      .catch(err => console.error('[Main] 关闭确认失败:', (err as Error).message))
      .finally(() => {
        closePromptOpen = false;
      });
  });

  mainWindow.once('ready-to-show', () => {
    const lightweight = pendingLaunch === 'lightweight' ||
      (!startupWindowShown && !pendingLaunch && desktopMonitor?.startupMode === 'lightweight');
    pendingLaunch = undefined;
    startupWindowShown = true;
    if (lightweight) showMonitorOnly();
    else {
      mainWindow?.show();
      desktopMonitor?.start();
    }
    recordStartup('window_shown', { lightweight });
  });
  mainWindow.on('closed', () => {
    // P4：shell 是一个能执行任意命令的活对象，不能比窗口活得久。
    // 与 browserPanel.destroy() 同一个理由，同一处收尾。
    closeWorkspaceTerminals();
    desktopMonitor?.stop();
    mainWindow = null;
  });

  // P2：浏览器预览视图绑定到窗口。窗口关掉时视图随之销毁
  // （browserPanel.attach 里挂了 closed 监听）—— 它是一个持有登录态与
  // 网络能力的活对象，不能比窗口活得久。
  browserPanel.attach(mainWindow);

  // P3：解析出 Chromium 实际选中的调试端口，并把应用自己的窗口 URL 记下来
  // —— 后者只影响**描述符里**交给 Agent 的 target（把主窗口排除）。
  // 调试端口本身仍是整个应用的（含主窗口），仅绑回环，见 cdp.ts「已知代价」。
  // 读不到（CLAB_CDP=0 或文件没生成）也不影响面板：只是 Agent 连不上。
  //
  // 刻意不 await：这一步最坏要重试 5s（DevToolsActivePort 迟迟不出现），
  // 而窗口该立刻显示。让它自己在后台收敛，描述符落地后 Agent 自然能发现。
  setCdpAppUrls([url]);
  void initCdpEndpoint().then(() => refreshCdpDescriptor(''));

  // 外链交给系统浏览器，不在应用内开新窗口
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    const link = normalizeBrowserUrl(target);
    if (link) void shell.openExternal(link).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-redirect', (event, target) => {
    const link = normalizeBrowserUrl(target);
    if (!link || new URL(link).origin !== appOrigin) event.preventDefault();
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    const link = normalizeBrowserUrl(target);
    if (link && new URL(link).origin === appOrigin) return;
    event.preventDefault();
    if (link) void shell.openExternal(link).catch(() => {});
  });

  console.log(
    `[Main] 窗口加载: ${withGlassFlag(url)}（窗口玻璃 ${WINDOW_GLASS ? 'acrylic 开启' : '关闭'}）`
  );
  await loadWithRetry(mainWindow, withGlassFlag(url));
  // 更新替换后的健康信号：只有窗口真的加载成功，才让退出时那个分离进程
  // 确认「新版本起来了」，否则它会自动回滚（见 electron/updater/index.ts）。
  updater.confirmHealthy();
}

// Only the desktop owner holds a system sleep inhibitor. Never hold the display on.
function monitorTaskPower() {
  let blocker: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const release = () => {
    if (blocker !== undefined) powerSaveBlocker.stop(blocker);
    blocker = undefined;
  };
  const check = async () => {
    const busy = await runningTaskCount(true);
    if (closed) return;
    if (busy) blocker ??= powerSaveBlocker.start('prevent-app-suspension');
    else release();
    timer = setTimeout(check, 5000);
    timer.unref();
  };
  app.once('before-quit', () => { closed = true; clearTimeout(timer); release(); });
  void check();
}

/** 还在跑的 Agent 任务数。读不到（异常/重启窗口期）就当 0，不因统计失败而挡住关闭。 */
async function idleForUpdate(): Promise<boolean> {
  const token = harnessManager.getToken();
  const origin = harnessManager.getOrigin();
  if (!token || !origin) return false;
  try {
    const res = await fetch(origin + '/api/runs/active?power=1', {
      headers: { [CLAB_TOKEN_HEADER]: token }, redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    return res.ok && (await res.json() as { busy?: boolean }).busy === false;
  } catch { return false; }
}
async function runningTaskCount(powerOnly = false): Promise<number> {
  // This window has no ownership of the existing server or its runs.
  if (EXISTING_SERVER_URL) return 0;
  try {
    if (USE_HARNESS) {
      const origin = harnessManager.getOrigin();
      if (!origin) return 0;
      const token = harnessManager.getToken();
      const res = await fetch(`${origin}/api/runs/active${powerOnly ? "?power=1" : ""}`, {
        headers: token ? { [CLAB_TOKEN_HEADER]: token } : undefined,
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return 0;
      const body = (await res.json()) as { runs?: unknown[]; awake?: boolean };
      if (powerOnly) return body.awake ? 1 : 0;
      return Array.isArray(body.runs) ? body.runs.length : 0;
    }
    const { runHub, hasActiveWork } = await import('../server/run-hub.js');
    if (powerOnly) return loadPrefs().keepAwakeWhileWorking !== false && hasActiveWork() ? 1 : 0;
    return runHub.activeRuns().length;
  } catch {
    return 0;
  }
}

// Reserve the native prompt for windows that cannot present Clab's dialog.
function askWindow(win: BrowserWindow, prompt: ClosePrompt): Promise<CloseChoice | undefined> {
  const wc = win.webContents;
  if (!win.isVisible() || win.isMinimized() || wc.isLoadingMainFrame() || wc.isCrashed()) return Promise.resolve(undefined);
  browserPanel.setCovered(true);
  return new Promise<CloseChoice | undefined>(resolve => {
    if (win.isFocused()) wc.focus();
    let shown = false;
    const timeout = setTimeout(() => finish(undefined), 1500);
    const cancel = () => finish('cancel');
    const stalled = () => finish(undefined);
    function finish(choice: CloseChoice | undefined) {
      clearTimeout(timeout);
      ipcMain.removeListener('clab:close-response', receive);
      wc.removeListener('did-start-loading', cancel);
      wc.removeListener('render-process-gone', stalled);
      win.removeListener('unresponsive', stalled);
      win.removeListener('closed', cancel);
      if (!wc.isDestroyed()) wc.send('clab:close-prompt', null);
      resolve(choice);
    }
    function receive(event: IpcMainEvent, id: unknown, action: unknown) {
      if (!isTrustedIpcSender(event) || event.sender !== wc || id !== prompt.id) return;
      if (action === 'shown') { shown = true; clearTimeout(timeout); return; }
      const selected = prompt.choices.find(choice => choice.action === action);
      if (shown && selected) finish(selected.action);
    }
    ipcMain.on('clab:close-response', receive);
    wc.once('did-start-loading', cancel);
    wc.once('render-process-gone', stalled);
    win.once('unresponsive', stalled);
    win.once('closed', cancel);
    wc.send('clab:close-prompt', prompt);
  }).finally(() => browserPanel.setCovered(false));
}

async function handleCloseRequest(win: BrowserWindow) {
  const running = await runningTaskCount();
  if (win.isDestroyed() || isQuitting) return;
  const prompt = buildClosePrompt(randomUUID(), {
    english: isEnglishInterface(), running, detached: USE_HARNESS || !!EXISTING_SERVER_URL,
    tray: !!tray && !tray.isDestroyed(), monitor: !!desktopMonitor && !!appOrigin,
  });
  let action = await askWindow(win, prompt);
  if (win.isDestroyed() || isQuitting) return;
  if (!action) {
    const cancelId = prompt.choices.findIndex(item => item.action === 'cancel');
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', title: 'Clab', message: prompt.title,
      detail: [prompt.detail, ...prompt.choices.filter(item => item.hint).map(item => item.label + ' · ' + item.hint)].join('\n'),
      buttons: prompt.choices.map(item => item.label), defaultId: cancelId, cancelId, noLink: true,
    });
    action = prompt.choices[response]?.action;
  }
  if (win.isDestroyed() || isQuitting) return;
  if (action === 'float') foldMainWindow();
  else if (action === 'tray' && tray && !tray.isDestroyed()) {
    desktopMonitor?.toTray();
    win.hide();
  } else if (action === 'quit') app.quit();
}

function isEnglishInterface() {
  return resolveLocale(loadPrefs().interfaceLanguage, systemLocaleTag() || app.getLocale()) === 'en';
}

/**
 * 系统托盘（系统提示栏）里的应用图标。
 *
 * 单击恢复窗口，右键可切换桌面悬浮窗。
 *
 * 图标用 .ico 而不是 .png：Windows 托盘按 DPI 取 16/20/24/32 四档，
 * ico 是多尺寸容器，系统自己挑最接近的那枚；塞单张 png 会被系统强行
 * 缩放，16px 下同人卦六爻糊成一条灰带。生成管线见 scripts/make-icons.mjs。
 *
 * 与窗口图标、任务栏图标是**同一枚设计**（build/tray-icon.ico 与
 * build/icon.ico 同源）—— 托盘是应用在系统层的第二张脸，不另起一套。
 */
let tray: Tray | null = null;

function foldMainWindow() {
  if (!desktopMonitor || !mainWindow || mainWindow.isDestroyed()) return;
  if (desktopMonitor.fold()) mainWindow.hide();
}

function showMonitorOnly() {
  if (!desktopMonitor || !mainWindow || mainWindow.isDestroyed()) return;
  desktopMonitor.setEnabled(true);
  mainWindow.hide();
}

function showMainWindow() {
  if (!startupWindowShown) {
    pendingLaunch = 'main';
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    void createWindow();
    return;
  }
  desktopMonitor?.restore();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  // macOS 用模板 PNG（黑色 + alpha，系统按菜单栏明暗自动着色）；
  // Windows 维持 ico 多尺寸容器。
  const iconPath = process.platform === 'darwin'
    ? join(__dirname, 'tray-iconTemplate.png')
    : join(__dirname, 'tray-icon.ico');
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) {
    // 图标缺失不该让应用起不来：托盘是附加件。开发态忘了跑 make-icons
    // 时给出明确指引，而不是静默少一个图标。
    console.warn(`[Main] 托盘图标缺失或无法解析：${iconPath}（跑 node scripts/make-icons.mjs 生成）`);
    return;
  }
  if (process.platform === 'darwin') image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip('Clab');
  console.log(`[Main] 托盘图标已创建：${iconPath}`);
  tray.on('click', showMainWindow);
  tray.on('right-click', () => {
    const english = isEnglishInterface();
    tray?.popUpContextMenu(Menu.buildFromTemplate([
      { label: english ? 'Show main window' : '显示主窗口', click: showMainWindow },
      { label: english ? 'Switch to floating monitor' : '切换到悬浮窗', click: foldMainWindow },
      { type: 'separator' },
      { label: english ? 'Desktop monitor' : '桌面悬浮窗', type: 'checkbox',
        checked: desktopMonitor?.isEnabled, click: item => desktopMonitor?.setEnabled(item.checked) },
      { type: 'separator' },
      { label: english ? 'Quit' : '退出', click: () => app.quit() },
      ...(USE_HARNESS ? [{
        label: english ? 'Stop tasks and quit' : '停止任务并退出',
        click: async () => {
          if (!(await idleForUpdate())) {
            const { response } = await dialog.showMessageBox({
              type: 'warning',
              message: english ? 'Stop all running tasks and quit Clab?' : '停止所有运行中的任务并退出 Clab？',
              detail: english ? 'Unfinished work may be lost.' : '未完成的内容可能丢失。',
              buttons: english ? ['Stop tasks and quit', 'Cancel'] : ['停止任务并退出', '取消'],
              defaultId: 1, cancelId: 1, noLink: true,
            });
            if (response !== 0) return;
          }
          stopServiceOnQuit = true;
          app.quit();
        },
      }] : []),
    ]));
  });
}

// 单实例：第二次启动时聚焦已有窗口，而不是再开一个抢同一个数据目录
const ownsInstance = app.requestSingleInstanceLock();
let quitReason = ownsInstance ? 'normal' : 'existing_instance';
app.on('quit', (_event, exitCode) => {
  recordStartup('app_quit', { reason: quitReason, exitCode, windowShown: startupWindowShown });
});
app.on('child-process-gone', (_event, details) => {
  if (!startupWindowShown) {
    recordStartup('startup_child_gone', { type: details.type, reason: details.reason, exitCode: details.exitCode });
  }
});
app.on('render-process-gone', (_event, contents, details) => {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === contents) {
    recordStartup('main_renderer_gone', { reason: details.reason, exitCode: details.exitCode });
  }
});
recordStartup('app_instance', { owner: ownsInstance, backend: EXISTING_SERVER_URL ? 'existing' : USE_HARNESS ? 'harness' : 'inline' });
if (!ownsInstance) {
  app.quit();
} else {
  // 只有持有单实例锁的进程能启动后台，避免重复打开时争用数据库和令牌。
  if (EXISTING_SERVER_URL) {
    console.log(`[Main] 使用现有 Clab 服务：${EXISTING_SERVER_URL}`);
  } else if (USE_HARNESS) {
    void harnessManager.start({ port: DEV_URL ? 3000 : 0 })
      .catch(err => console.error('[Harness] 启动失败:', (err as Error).message));
  } else {
    void ensureInlineServer().catch(err => console.error('[Main] 内联 server 启动失败:', err));
  }

  app.on('second-instance', (_event, argv) => {
    if (!argv.includes(LIGHTWEIGHT_SWITCH)) return showMainWindow();
    if (!startupWindowShown) pendingLaunch = 'lightweight';
    else showMonitorOnly();
  });

  app.whenReady().then(async () => {
    recordStartup('app_ready');
    if (!EXISTING_SERVER_URL && !process.env.CLAB_SMOKE) monitorTaskPower();
    // 冒烟钩子：P2 的浏览器视图跑在 Electron 里，普通 Chrome（verify:render
    // 用的那个）根本没有 window.clab，所以给它一条独立的最小实例路径。
    // 必须走完整 bootstrap（环境变量与 userData 重定向都靠它），
    // 因此钩子放在这里，而不是另起一个入口文件。
    if (process.env.CLAB_SMOKE === 'browser') {
      await runBrowserSmoke(join(process.cwd(), '.tmp', 'browser-smoke.json'));
      return;
    }
    registerIpc();
    watchSystemTheme();
    if (USE_HARNESS) authenticateChatMediaRequests();
    await createWindow();
    // 更新检查放在窗口之后：5s 延迟 + 每 6h 一次，绝不阻塞首屏
    updater.start();
    // 窗口起来之后再挂托盘：托盘图标从 dist-electron/ 读，与窗口图标同源
    createTray();
  }).catch(async err => {
    if (isQuitting) return;
    quitReason = 'startup_failed';
    recordStartup('app_start_failed', { harnessState: USE_HARNESS ? harnessManager.getState() : undefined, ...startupErrorFields(err) });
    console.error('[Main] 启动失败:', err);
    await dialog.showMessageBox({
      type: 'error',
      title: 'Clab',
      message: 'Clab 无法启动',
      detail: err instanceof Error ? err.message : String(err),
      buttons: ['退出'],
      noLink: true,
    });
    app.quit();
  });

  app.on('activate', () => {
    // macOS Dock 点击：已有窗口时恢复/聚焦（可能只是被 hide 了），
    // 全关掉时重建 —— 与托盘菜单的 showMainWindow 走同一条路。
    if (startupWindowShown) showMainWindow();
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    if (quitReason === 'normal' && !startupWindowShown) quitReason = 'window_closed_before_ready';
    app.quit();
  }
});

// 退出前回收 ACP 等长驻子进程（ACP 类 agent 是常驻的 Python 进程，
// 不主动杀会变成孤儿进程留在系统里）
app.on('before-quit', () => {
  if (!ownsInstance) return;
  // A154：真正的退出从这里开始（托盘菜单「退出」、系统关机、Cmd+Q）。
  // 置位后 `close` 拦截全部放行 —— 否则「退出」会被自己的确认框挡住，
  // 系统关机时更会变成关不掉的拒绝关机。
  isQuitting = true;
  desktopMonitor?.stop();
  updater.dispose();
  if (USE_HARNESS) {
    if (stopServiceOnQuit) harnessManager.stop();
    else harnessManager.detach();
  } else if (!EXISTING_SERVER_URL) {
    // 老路：server 与 main 同进程，agent 子进程仍归主进程回收。
    // 动态 import：harness 模式下绝不加载 server 模块（避免主进程重开 SQLite）。
    void import('../server/agents/registry.js')
      .then(m => {
        try {
          m.registry.disposeAll();
        } catch (err) {
          console.error('[Main] 清理子进程失败:', (err as Error).message);
        }
      })
      .catch(err => console.error('[Main] 清理子进程失败:', (err as Error).message));
  }
  // P4：同理，终端里的 shell 也不能变成孤儿进程。用户可能正跑着
  // `npm run build`，直接走人会留下一个占着目录的 cmd.exe。
  try {
    closeWorkspaceTerminals();
  } catch (err) {
    console.error('[Main] 清理终端失败:', (err as Error).message);
  }
});
