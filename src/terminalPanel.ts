/**
 * P4：终端的前端共享件。
 *
 * 与 `browserPanel.ts` / `workspace.ts` 同一个理由：这颗桥会被多个组件用，
 * 各写一份 `window.clab?.terminalStart(...)` 就会出现多份签名，改一次 preload
 * 要同步改多处，漏一处就是「打包态点了没反应」—— 而那在浏览器开发态看不出来。
 *
 * ## 两个通道
 *
 * `state.pty` 为 true 时是 PTY 通道：输入走 `sendKeys()`（**原始键流**，
 * xterm 的 onData 原样转过来），输出是 ANSI 转义流，要交给 xterm.js 渲染。
 * 为 false 时是管道版兜底：输入走 `sendLine()`（一整行命令），输出是纯文本，
 * 用 `<pre>` 显示。**界面按这个字段说话**，不靠「我记得这版有没有 PTY」。
 *
 * ## 浏览器开发态
 *
 * `window.clab` 整个是 undefined，于是 `hasTerminal()` 为 false，界面显示
 * 「只在桌面端可用」。**不摆一个输了命令没反应的输入框**。
 */

export interface TerminalShellOption {
  id: string;
  label: string;
  command: string;
  args: string[];
}

export interface TerminalState {
  running: boolean;
  cwd: string | null;
  shell: string;
  shellId?: string;
  exitCode: number | null;
  /** 当前是不是 PTY 通道。true → 交互式程序（vim/top/REPL）可用 */
  pty: boolean;
  /** 当前列数（PTY 才有意义） */
  cols: number;
  /** 当前行数 */
  rows: number;
}

export function terminalTypography(host: HTMLElement) {
  const style = getComputedStyle(host);
  return {
    fontSize: Number.parseFloat(style.getPropertyValue('--text-body')) || 13,
    fontFamily: style.getPropertyValue('--font-mono').trim() || 'monospace',
  };
}

export interface TerminalStartResult {
  ok: boolean;
  reused?: true;
  error?: string;
}

interface ClabBridge {
  terminalShells?(): Promise<TerminalShellOption[]>;
  terminalStart?(cwd: string, reuseRunning?: boolean, sessionId?: string, shellId?: string): Promise<TerminalStartResult>;
  terminalInput?(data: string, sessionId?: string): void;
  terminalResize?(cols: number, rows: number, sessionId?: string): Promise<TerminalState | null>;
  terminalKill?(sessionId?: string, dispose?: boolean): Promise<void>;
  terminalState?(sessionId?: string): Promise<TerminalState | null>;
  terminalOutput?(sessionId?: string): Promise<string>;
  onTerminalData?(cb: (chunk: string) => void, sessionId?: string): () => void;
  onTerminalState?(cb: (state: TerminalState) => void, sessionId?: string): () => void;
}

function bridge(): ClabBridge | undefined {
  return (window as unknown as { clab?: ClabBridge }).clab;
}

/** 当前环境有没有终端能力（即是否跑在 Electron 里）。 */
export function hasTerminal(): boolean {
  return typeof bridge()?.terminalStart === 'function';
}

/** 探测本机可用 shell 选项（仅桌面端可用）。 */
export async function listTerminalShells(): Promise<TerminalShellOption[]> {
  const fn = bridge()?.terminalShells;
  if (!fn) return [];
  try {
    const list = await fn();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** 启动 shell。失败时返回人话，界面直接显示，不让用户猜。 */
export async function startTerminal(
  cwd: string,
  reuseRunning = false,
  sessionId?: string,
  shellId?: string
): Promise<TerminalStartResult> {
  const fn = bridge()?.terminalStart;
  if (!fn) return { ok: false, error: '当前环境不支持终端' };
  try {
    return (await fn(cwd, reuseRunning, sessionId, shellId)) ?? { ok: false, error: '启动失败' };
  } catch {
    return { ok: false, error: '启动失败' };
  }
}

/** PTY 通道：送原始键流（含转义序列与 `\r`）。 */
export function sendKeys(data: string, sessionId?: string): void {
  try {
    bridge()?.terminalInput?.(data, sessionId);
  } catch {
    /* shell 刚退出：主进程自己会判，这里不重复报错 */
  }
}

/** 管道版通道：送一整行命令（主进程补 `\r\n`）。 */
export function sendLine(line: string, sessionId?: string): void {
  try {
    bridge()?.terminalInput?.(line, sessionId);
  } catch {
    /* shell 刚退出：主进程自己会判，这里不重复报错 */
  }
}

/** 上报终端尺寸（PTY 重排屏幕用）。 */
export async function resizeTerminal(cols: number, rows: number, sessionId?: string): Promise<void> {
  try {
    await bridge()?.terminalResize?.(cols, rows, sessionId);
  } catch {
    /* shell 退了就白 resize 一次，无所谓 */
  }
}

export async function killTerminal(sessionId?: string, dispose = false): Promise<void> {
  try {
    await bridge()?.terminalKill?.(sessionId, dispose);
  } catch {
    /* 已经没了 */
  }
}

export async function getTerminalState(sessionId?: string): Promise<TerminalState | null> {
  const fn = bridge()?.terminalState;
  if (!fn) return null;
  try {
    return (await fn(sessionId)) ?? null;
  } catch {
    return null;
  }
}

/** 输出历史（晚来的订阅者先把这段读回去，再收增量）。 */
export async function getTerminalOutput(sessionId?: string): Promise<string> {
  const fn = bridge()?.terminalOutput;
  if (!fn) return '';
  try {
    return (await fn(sessionId)) ?? '';
  } catch {
    return '';
  }
}

/** 订阅输出增量。返回取消订阅函数（React effect 清理用）。 */
export function subscribeTerminalData(cb: (chunk: string) => void, sessionId?: string): () => void {
  const fn = bridge()?.onTerminalData;
  if (!fn) return () => {};
  try {
    return fn(cb, sessionId) ?? (() => {});
  } catch {
    return () => {};
  }
}

/** 订阅状态变化（跑着没有 / 退出码 / 是不是 PTY）。 */
export function subscribeTerminalState(cb: (state: TerminalState) => void, sessionId?: string): () => void {
  const fn = bridge()?.onTerminalState;
  if (!fn) return () => {};
  try {
    return fn(cb, sessionId) ?? (() => {});
  } catch {
    return () => {};
  }
}
