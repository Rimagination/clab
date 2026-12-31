/**
 * 渲染进程与主进程之间的**最小** IPC 桥。
 *
 * ## 为什么需要它
 *
 * 应用的深浅色由前端 CSS 变量驱动（`--tc-surface-chrome` 等），但
 * **窗口本身的原生属性不由 CSS 画**：
 *   · 窗口底色（`setBackgroundColor`）与原生滚动条取自 `nativeTheme.themeSource`；
 *   · 最小化 / 最大化 / 关闭是窗口操作，页面没有对应能力。
 *
 * 于是会出现这种割裂：用户在设置里固定「深色」，而 Windows 是浅色
 *   → 原生滚动条、原生对话框、窗口底色仍是浅色，压在一整块深色界面上。
 *
 * ## 为什么是「最小」
 *
 * 本项目刻意保持「前端不依赖任何 Electron API」：`nodeIntegration: false`、
 * `contextIsolation: true`、`sandbox: true`。同一份代码在浏览器开发态和
 * 打包态跑的是同一个渲染进程，一旦这里多暴露一个 API，前端就多一条
 * 「只在 Electron 里才有的代码路径」。
 *
 * 所以这里只暴露几件东西，且前端一律用**可选调用**（`window.clab?.`）——
 * 浏览器开发时 `window.clab` 是 undefined，调用被跳过，行为不变：
 *   · `setTheme`      —— 主题偏好同步给原生层；
 *   · `windowControl` —— 自绘标题条上的三个窗口按钮（见 main.ts 的 A24 说明）；
 *   · `getFilePath`   —— 把 File 还原成磁盘绝对路径（A35 附件按钮，纯函数、
 *                        不经过 IPC，Electron 32 之后 `File.path` 已移除，
 *                        官方替代就是 `webUtils.getPathForFile`）；
 *   · `pickDirectory` / `revealInFolder` —— A63 工作区：选目录对话框与
 *                        「在资源管理器中打开」。这两件**没有 Web 等价物**，
 *                        浏览器开发态下返回 null / 空操作，前端据此走
 *                        手动输入路径的兜底（见 workspace.ts）。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('clab', {
  /**
   * 渲染进程的平台标识（同步、只读、纯字符串，不走 IPC）。
   *
   * 自绘标题栏在 macOS 上要隐藏 Windows 三键、让出红绿灯位置 —— 这是
   * 首帧布局信息，不能等异步 IPC 回来再跳一次版式。浏览器开发态没有
   * 这层桥，前端按非 darwin 渲染，DOM 与现有打靶脚本完全一致。
   */
  platform: process.platform,
  drafts: {
    load: () => ipcRenderer.invoke('clab:drafts-load'),
    write: (key, value) => ipcRenderer.invoke('clab:drafts-write', key, value),
    onChange: listener => ipcRenderer.on('clab:drafts-changed', (_event, key, value) => listener(key, value)),
  },
  readWorkBuddyWebQuota() {
    return ipcRenderer.invoke('clab:workbuddy-web-quota');
  },
  openWorkBuddyWebsite() {
    return ipcRenderer.invoke('clab:open-workbuddy-website');
  },
  parateraQuota(method) {
    return ipcRenderer.invoke('clab:paratera-quota', method);
  },
  openConversationWindow(id, local = false) {
    return ipcRenderer.invoke('clab:open-conversation-window', id, local);
  },
  /**
   * 把 `<input type="file">` / 拖拽拿到的 `File` 还原成磁盘绝对路径（A35）。
   *
   * Electron 32 起 `File.path` 已被移除，官方替代就是 `webUtils.getPathForFile`。
   * 输入框的附件按钮需要这个路径 —— 它不是「上传」，而是把本机文件的位置
   * 交给 Agent 自己去读（这正是本地 Agent 与云端聊天机器人的区别）。
   *
   * 浏览器开发态没有这层桥，前端会退化成只显示文件名（见 ChatInput 的
   * getFilePath 兜底），不影响渲染与交互。
   *
   * @param {File} file
   * @returns {string} 绝对路径；拿不到时返回空串
   */
  getFilePath(file) {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  /**
   * 把主题偏好同步给主进程，让它去调 `nativeTheme.themeSource`
   * 和 `mainWindow.setBackgroundColor()`。
   *
   * @param {'system'|'light'|'dark'} mode
   *   'system' → 交给操作系统决定（`nativeTheme.themeSource = 'system'`）
   */
  setTheme(mode) {
    if (mode !== 'system' && mode !== 'light' && mode !== 'dark') return;
    // fire-and-forget：主题同步失败不该阻塞 UI，也不该弹错误。
    ipcRenderer.send('clab:set-theme', mode);
  },

  /** 把主题色预设同步给主进程，切换任务栏/窗口/Dock 的原生螃蟹图标。 */
  setAccentPreset(preset) {
    if (!['graphite', 'tsinghua', 'wechat', 'claude', 'ocean'].includes(preset)) return;
    ipcRenderer.send('clab:set-accent-preset', preset);
  },

  /**
   * A63：打开系统目录选择对话框，返回用户选中的目录绝对路径。
   *
   * 用户取消时返回 null（不是抛错、不是空串）——「取消」是一次正常的
   * 用户决定，调用方据此保持原值不动。
   *
   * 浏览器开发态没有主进程可问，`window.clab` 整个是 undefined，
   * 这颗函数根本不存在；前端用可选调用并退化成手动输入路径。
   *
   * @returns {Promise<string|null>} 选中的目录；取消 / 失败返回 null
   */
  pickDirectory() {
    return ipcRenderer.invoke('clab:pick-directory');
  },
  easyRag(action) {
    return ipcRenderer.invoke('clab:easy-rag', action);
  },
  knowledgeNotes(action, id) {
    return ipcRenderer.invoke('clab:knowledge-notes', action, id);
  },

  /**
   * A63：在系统资源管理器（macOS Finder / Windows 资源管理器）里露出
   * 指定路径所在的位置并选中它。
   *
   * 路径不存在时 Electron 自己会拒绝（showItemInFolder 返回 false），
   * 这里不额外判存：前一个动作（切换目录）已经校验过，重复 stat 只是多一次
   * 系统调用，而「刚选完的目录瞬间被删」这种竞态不值得为它写分支。
   *
   * @param {string} path 目录或文件的绝对路径
   */
  revealInFolder(path) {
    if (typeof path !== 'string' || !path) return Promise.resolve(false);
    return ipcRenderer.invoke('clab:reveal-in-folder', path);
  },

  /**
   * A93：把剪贴板里的图片落盘，返回绝对路径。
   *
   * 附件链路传的是**路径**（消息正文里拼 `- <绝对路径>`，Agent 直接读文件），
   * 而剪贴板里的图片只有一个 Blob、没有路径 —— 所以先在主进程写成临时文件，
   * 前端拿回路径当普通附件挂上。
   *
   * @param {Uint8Array} bytes 图片字节
   * @param {string} ext 扩展名（png/jpg/gif/webp/bmp），主进程另有白名单
   * @returns {Promise<string|null>} 绝对路径；失败或非桌面端为 null
   */
  savePastedImage(bytes, ext) {
    return ipcRenderer.invoke('clab:save-pasted-image', { bytes, ext });
  },

  /**
   * A86：新建工作区。选一个父目录，在它下面建一个空文件夹并返回路径。
   *
   * 建目录为什么在主进程而不是后端：`server/fs.ts` 是只读的，给它开 mkdir
   * 等于让任意会话能在任意位置造目录。这里父目录必须由用户在原生对话框里选。
   *
   * @returns {Promise<{path?: string, error?: string} | null>} null = 用户取消
   */
  createWorkspace() {
    return ipcRenderer.invoke('clab:create-workspace');
  },

  /**
   * A77：工作区文件面板 —— 用系统默认程序打开一个文件。
   *
   * 与 revealInFolder 的区别：那个是「在资源管理器里露出位置」，
   * 这个是「直接把文件打开」。文件面板点一下要的是后者。
   *
   * @param {string} path 文件绝对路径（由服务端从 session.cwd 算出）
   * @returns {Promise<string>} 空串 = 成功；否则是失败原因，前端显示给人看
   */
  openPath(path) {
    if (typeof path !== 'string' || !path) return Promise.resolve('路径为空');
    return ipcRenderer.invoke('clab:open-path', path);
  },

  listExternalEditors() {
    return ipcRenderer.invoke('clab:external-editors');
  },
  chatFileAction(messageId, source, action, editor, line) {
    // Read activation in the isolated preload, never from a renderer argument.
    return ipcRenderer.invoke('clab:chat-file-action', messageId, source, action, editor, line, navigator.userActivation.isActive);
  },
  openImageTab(bytes, name) {
    return ipcRenderer.invoke('clab:open-image-tab', bytes, name);
  },
  setDefaultExternalEditor(id) {
    return ipcRenderer.invoke('clab:default-external-editor', id);
  },
  chooseCustomExternalEditor() {
    return ipcRenderer.invoke('clab:custom-external-editor');
  },
  openInEditor(path, line, editor) {
    return ipcRenderer.invoke('clab:open-in-editor', path, line, editor);
  },

  /**
   * A174：用系统浏览器打开正文里的外链。
   *
   * 协议白名单在**两端各做一次**：渲染进程挑出 http/https 才发起，主进程
   * 再做一遍 `normalizeBrowserUrl` 收敛 —— 前端可以被绕过（插件、粘贴的
   * HTML），主进程不能。
   *
   * @param {string} url 只接受 http/https
   * @returns {Promise<boolean>} false = 协议不在白名单 / 打开失败
   */
  externalOpen(url) {
    if (typeof url !== 'string') return Promise.resolve(false);
    return ipcRenderer.invoke('clab:open-external', url);
  },
  openCodexThread(id) {
    return ipcRenderer.invoke('clab:open-codex-thread', id);
  },

  /**
   * 关于页：应用版本与构建信息。
   *
   * 版本号来自主进程的 app.getVersion()，读的是**打包后**的 package.json ——
   * 前端不能自己 import package.json，那拿到的是构建时的值。
   *
   * @returns {Promise<{name: string, version: string, electron: string, node: string, chrome: string, platform: string, arch: string}>}
   */
  appInfo() {
    return ipcRenderer.invoke('clab:app-info');
  },

  /**
   * 关于页：打开随安装包分发的完整第三方许可清单（274 个组件的许可 + 版权行）。
   *
   * 主进程负责从 asar 读出内容、落到临时真实文件、交给系统默认程序打开；
   * 前端不需要知道路径，也不参与拼路径。
   *
   * @returns {Promise<string>} 空串 = 成功；否则是失败原因，前端显示给人看
   */
  openLicenseText() {
    return ipcRenderer.invoke('clab:open-license-text');
  },

  /**
   * 应用内检查更新。
   *
   * 状态机与主进程完全一致：idle / checking / latest / available /
   * downloading / ready / error。渲染层只负责把它画出来 —— 版本比较、
   * 验签、哈希、路径校验全在主进程，页面拿不到「跳过校验」的能力。
   *
   * `quitAndInstall` 之后应用会退出并重启，不返回成功之外的 UI 承诺；
   * 若替换失败，主进程在下次启动时以 error 态说明原因。
   */
  update: {
    getState() {
      return ipcRenderer.invoke('clab:update-state');
    },

    check() {
      return ipcRenderer.invoke('clab:update-check');
    },

    download() {
      return ipcRenderer.invoke('clab:update-download');
    },

    quitAndInstall() {
      return ipcRenderer.invoke('clab:update-quit-install');
    },

    /**
     * 忽略上一次交接失败的提示（只对 apply-failed / rollback 生效）。
     * 主进程会同时清掉状态文件与残留；其它错误码这里原样返回 state。
     */
    dismiss() {
      return ipcRenderer.invoke('clab:update-dismiss');
    },

    /**
     * 订阅状态变化，返回取消订阅函数。
     * @param {(state: import('../shared/update.js').UpdateState) => void} cb
     */
    onStateChange(cb) {
      const handler = (_e, state) => {
        try {
          cb(state);
        } catch {
          /* 回调自己炸不该拖垮桥 */
        }
      };
      ipcRenderer.on('clab:update-state', handler);
      return () => ipcRenderer.removeListener('clab:update-state', handler);
    },
  },

  /**
   * P2：浏览器预览视图。
   *
   * 这一组都是「请求」而不是「操作」—— 视图由主进程创建并挂在 contentView 上，
   * 里面跑的是任意远程内容，因此它**没有** preload，也拿不到这里任何函数。
   *
   * `browserRect` 传的是 CSS 像素、相对窗口内容区（getBoundingClientRect 的
   * 坐标系），主进程原样当成 DIP 用 —— 二者在 zoomFactor=1 时一致。
   */
  browserRect(rect) {
    ipcRenderer.send('clab:browser-rect', rect);
  },

  browserVisible(visible) {
    ipcRenderer.send('clab:browser-visible', visible === true);
  },

  /** @returns {Promise<boolean>} false = 协议不在白名单（只放行 http/https） */
  browserWorkspace(sessionId) {
    ipcRenderer.send('clab:browser-workspace', sessionId);
  },

  browserLoad: process.argv.includes('--clab-conversation-window') ? undefined : function (url) {
    if (typeof url !== 'string') return Promise.resolve(false);
    return ipcRenderer.invoke('clab:browser-load', url);
  },
  browserClosePage() {
    ipcRenderer.send('clab:browser-close-page');
  },
  browserTab(action, id, url) {
    return ipcRenderer.invoke('clab:browser-tab', action, id, url);
  },
  browserRecord(id, enabled) {
    return ipcRenderer.invoke('clab:browser-record', id, enabled);
  },
  browserFrame(id) {
    return ipcRenderer.invoke('clab:browser-frame', id);
  },

  browserBack() {
    return ipcRenderer.invoke('clab:browser-back');
  },

  browserForward() {
    return ipcRenderer.invoke('clab:browser-forward');
  },

  browserReload() {
    return ipcRenderer.invoke('clab:browser-reload');
  },

  /** DevTools 开分离窗口：right 模式会和右侧面板抢同一块位置 */
  browserDevtools() {
    return ipcRenderer.invoke('clab:browser-devtools');
  },

  browserState() {
    return ipcRenderer.invoke('clab:browser-state');
  },

  /**
   * 订阅导航状态变化（URL / 标题 / 能否前进后退 / 是否在加载）。
   * 返回取消订阅函数 —— React 的 effect 清理要用它。
   */
  onBrowserState(cb) {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('clab:browser-state', handler);
    return () => ipcRenderer.removeListener('clab:browser-state', handler);
  },

  browserDesignMode(enabled) {
    return ipcRenderer.invoke('clab:browser-design-mode', enabled === true);
  },

  onBrowserDesignPick(cb) {
    const handler = (_e, pick) => cb(pick);
    ipcRenderer.on('clab:browser-design-pick', handler);
    return () => ipcRenderer.removeListener('clab:browser-design-pick', handler);
  },

  /**
   * P3：人机同屏状态（远程调试端口开着没有、预览视图的 target 认出来没有）。
   *
   * 只暴露「开着没有 / 端口 / 认没认出来」，**不给 ws 端点**：端点是要交给
   * Agent 的东西（走 data/cdp.json 与 CLAB_CDP_TARGET 环境变量），页面上显示
   * 一个ws:// 字符串对用户没有任何可操作性，只会诱发「复制了能干什么」的误解。
   */
  cdpInfo() {
    return ipcRenderer.invoke('clab:cdp-info');
  },

  /**
   * P4：终端（PTY 优先，管道版兜底）。
   *
   * `terminalStart` 只接受绝对路径，且由主进程校验目录真的存在 ——
   * 前端传什么就信什么，等于把「能在哪执行命令」交给被约束方。
   */
  terminalShells() {
    return ipcRenderer.invoke('clab:terminal-shells');
  },

  terminalStart(cwd, reuseRunning = false, sessionId, shellId) {
    if (typeof cwd !== 'string') return Promise.resolve({ ok: false, error: 'cwd 参数不合法' });
    return ipcRenderer.invoke('clab:terminal-start', cwd, reuseRunning === true, sessionId, shellId);
  },

  /**
   * 输入。PTY 模式下传**原始键流**（xterm 的 onData 原样转过来，含方向键
   * 转义与 `\r`）；管道版模式下传一整行命令文本。主进程按当前通道分派。
   */
  terminalInput(data, sessionId) {
    if (typeof data !== 'string') return;
    ipcRenderer.send('clab:terminal-input', data, sessionId);
  },

  /** 改尺寸（PTY 重排屏幕用）。返回最新状态，省得渲染进程再查一次。 */
  terminalResize(cols, rows, sessionId) {
    if (typeof cols !== 'number' || typeof rows !== 'number') return Promise.resolve(null);
    return ipcRenderer.invoke('clab:terminal-resize', { cols, rows }, sessionId);
  },

  terminalKill(sessionId, dispose = false) {
    return ipcRenderer.invoke('clab:terminal-kill', sessionId, dispose === true);
  },

  terminalState(sessionId) {
    return ipcRenderer.invoke('clab:terminal-state', sessionId);
  },

  /** 输出历史：先读回这段，再订阅增量（用户可能先敲了命令才切到这个标签） */
  terminalOutput(sessionId) {
    return ipcRenderer.invoke('clab:terminal-output', sessionId);
  },

  /** 订阅输出增量与状态变化，各自返回取消订阅函数 */
  onTerminalData(cb, sessionId) {
    const handler = (_e, chunk, id) => { if (sessionId === id) cb(chunk); };
    ipcRenderer.on('clab:terminal-data', handler);
    return () => ipcRenderer.removeListener('clab:terminal-data', handler);
  },

  onTerminalState(cb, sessionId) {
    const handler = (_e, state, id) => { if (sessionId === id) cb(state); };
    ipcRenderer.on('clab:terminal-state', handler);
    return () => ipcRenderer.removeListener('clab:terminal-state', handler);
  },

  desktopMonitor: process.argv.includes('--clab-conversation-window') ? undefined : {
    assistant: (suggestion, waiting) => ipcRenderer.send('clab:monitor-assistant', suggestion, waiting),
    fold: () => ipcRenderer.send('clab:monitor-fold'),
    get: () => ipcRenderer.invoke('clab:monitor-enabled'),
    set: enabled => ipcRenderer.invoke('clab:monitor-enabled', enabled),
    preferences: patch => ipcRenderer.invoke('clab:monitor-preferences', patch),
    onClosePrompt(listener) {
      const receive = (_event, prompt) => listener(prompt);
      ipcRenderer.on('clab:close-prompt', receive);
      return () => ipcRenderer.removeListener('clab:close-prompt', receive);
    },
    respondToClose: (id, action) => ipcRenderer.send('clab:close-response', id, action),
    startupMode: () => ipcRenderer.invoke('clab:startup-mode'),
    setStartupMode: mode => ipcRenderer.invoke('clab:startup-mode', mode),
    createShortcut: process.platform === 'win32' ? () => ipcRenderer.invoke('clab:lightweight-shortcut') : undefined,
    subscribe(callback) {
      const handler = (_event, enabled) => callback(enabled);
      ipcRenderer.on('clab:monitor-changed', handler);
      return () => ipcRenderer.removeListener('clab:monitor-changed', handler);
    },
  },

  windowControl: process.argv.includes('--clab-conversation-window') ? undefined : {
    /** @param {'minimize'|'maximize'|'close'} action */
    send(action) {
      if (action !== 'minimize' && action !== 'maximize' && action !== 'close') return;
      ipcRenderer.send('clab:window-control', action);
    },

    /**
     * 拉一次当前是否最大化。
     *
     * 事件推送只能覆盖「订阅之后」的变化；窗口若以最大化状态被系统恢复
     * （Electron 自己会记住上次的尺寸与状态），首帧就拉不到了，按钮字形
     * 会停在「最大化」而窗口其实已经最大化。
     *
     * @returns {Promise<{maximized: boolean}>}
     */
    query() {
      return ipcRenderer.invoke('clab:window-state');
    },

    /**
     * 订阅最大化状态变化。返回取消订阅函数 —— React 的 effect 清理要用它，
     * 不摘监听的话每次挂载都会多叠一个回调。
     *
     * @param {(state: {maximized: boolean}) => void} cb
     * @returns {() => void}
     */
    onStateChange(cb) {
      const handler = (_e, state) => cb(state);
      ipcRenderer.on('clab:window-state', handler);
      return () => ipcRenderer.removeListener('clab:window-state', handler);
    },
  },

  /**
   * A132：把「有命令在等授权」告诉主进程。只发不返 ——
   * **批准永远发生在应用里**，桌面壳这条路上不存在任何「一键允许」。
   *
   * @param {{requestId: string, sessionId: string, title?: string, body?: string}} payload
   */
  notifyPermission(payload) {
    try { ipcRenderer.send('clab:permission-notify', payload); } catch { /* 开发态没有这层桥 */ }
  },

  /**
   * 订阅「点通知后请聚焦到这条会话」。返回取消订阅函数。
   *
   * @param {(sessionId: string) => void} cb
   * @returns {() => void}
   */
  onPermissionFocus(cb) {
    const handler = (_e, sessionId) => { try { cb(sessionId); } catch { /* 回调自己炸不该拖垮桥 */ } };
    ipcRenderer.on('clab:permission-focus', handler);
    return () => ipcRenderer.removeListener('clab:permission-focus', handler);
  },

  notifyAttention() {
    ipcRenderer.send('clab:attention-notify');
  },

  onAttentionFocus(callback) {
    const handler = () => callback();
    ipcRenderer.on('clab:attention-focus', handler);
    return () => ipcRenderer.removeListener('clab:attention-focus', handler);
  },

  /**
   * M01：取本机 API token（harness 进程壳的鉴权头）。
   *
   * 调用方拉一次后存内存（api.ts 缓存），每个 /api 请求带 `x-clab-token`。
   * **不落 localStorage**：token 随重启轮换，且持久化明文等于白给。
   * 浏览器开发态 / 老路（CLAB_HARNESS=0）返回 null，前端零行为差异。
   *
   * @returns {Promise<string | null>}
   */
  getApiToken() {
    return ipcRenderer.invoke('clab:api-token').catch(() => null);
  },

  /**
   * M01：订阅 harness 进程壳状态（重启中 / 已恢复 / 重启放弃）。
   * 返回取消订阅函数 —— React 的 effect 清理要用它。
   *
   * @param {(ev: {type: string, port?: number}) => void} cb
   * @returns {() => void}
   */
  onHarnessEvent(cb) {
    const handler = (_e, ev) => { try { cb(ev); } catch { /* 回调自己炸不该拖垮桥 */ } };
    ipcRenderer.on('clab:harness-event', handler);
    return () => ipcRenderer.removeListener('clab:harness-event', handler);
  },
});
