/**
 * 登录代管的进程编排（P2，接入架构收敛方案）。
 *
 * ## 它做什么 / 不做什么
 *
 * 做：把**厂商自己的登录命令**拉起在一个用户可见的会话里（PTY 优先，管道
 * 兜底），输出流给界面；进程退出后**自动跑一次 canary 复检**——绿了名册
 * 自己点亮，失败给出诊断分类。全程不解析、不代存任何凭据。
 *
 * 不做：不碰 `~/.<agent>/`、不替用户点浏览器、不在输出里找「是否成功」
 * （成功与否由 canary 说了算，输出只是给人看的）。
 *
 * ## 两个通道
 *
 * 与工作区终端（electron/terminal.ts）同一套取舍：PTY 优先（交互式菜单、
 * 密码输入需要 TTY），node-pty 加载失败降级管道版（交互式菜单不可用，
 * 界面会如实标注）。在 server 进程里直接 import node-pty——它是 N-API
 * 模块，Node/Electron 双 ABI 可用（terminal.ts 顶部已实测论证）。
 *
 * ## 全局单会话
 *
 * 桌面单用户：同一时刻只跑一个登录会话；再点「打开登录」先杀旧的。
 * 登录进程不绑定窗口生命周期——用户关掉对话框=停止登录（明确动作），
 * 不做「后台继续登录」的隐式行为。
 */

import { activeRuntime, runtimeRoot } from './runtimeFiles.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { createRequire } from 'node:module';
import os from 'node:os';
import { findDef } from './definitions.js';
import { JsonRpcStdio, resolveAcpBin } from './adapters/acp.js';
import { findAgentExecutable, isIdeLauncher, isUnresolvedShim, resolveAnyLaunchTarget } from './probe.js';
import { registry } from './registry.js';
import { antigravityNetworkEnv } from './antigravityNetwork.js';

const OUTPUT_TAIL_BYTES = 64 * 1024;

export interface LoginRunnerState {
  agentId: string | null;
  running: boolean;
  /** true = node-pty（真终端）；false = 管道版（交互菜单不可用，界面如实标注） */
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  rechecking: boolean;
  browserAuthUrl?: string;
  verificationCode?: string;
  connectionVerified?: boolean;
  checkingExisting?: boolean;
  browserFailure?: 'launchFailed' | 'networkFailed' | 'expired';
  /** 输出尾巴（64KB），晚来的订阅者/轮询者读它 */
  output: string;
}

let current: {
  agentId: string;
  kind: 'pty' | 'pipe';
  // pty 进程与管道子进程的并集操作面
  write(data: string): void;
  kill(): void;
} | null = null;

const listeners = new Set<(chunk: string) => void>();
let outputTail = '';
let loginGeneration = 0;
let activeAttemptId: string | undefined;
let state: LoginRunnerState = {
  agentId: null,
  running: false,
  pty: false,
  startedAt: null,
  exitCode: null,
  rechecking: false,
  output: '',
};

function pushOutput(text: string): void {
  outputTail = (outputTail + text).slice(-OUTPUT_TAIL_BYTES);
  state = { ...state, output: outputTail };
  for (const cb of listeners) cb(text);
}

function setState(patch: Partial<LoginRunnerState>): void {
  state = { ...state, ...patch };
}

export function getLoginState(): LoginRunnerState {
  // Qoder 只需要浏览器交互，进程输出包含一次性授权地址。
  return state.agentId === 'qoder' || state.agentId === 'muse-code' ? { ...state, output: '' } : state;
}

export function subscribeLoginOutput(cb: (chunk: string) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function writeLogin(data: string, agentId: string, attemptId: string, key?: string): boolean {
  if (!current || !state.running || !attemptId || attemptId !== activeAttemptId || agentId !== current.agentId) return false;
  const keys = new Map([['up', '\x1b[A'], ['down', '\x1b[B'], ['enter', '\r'], ['back', '\x1b']]);
  if (agentId === 'pi' || agentId === 'codebuddy-code') keys.set('provider', '/login\r');
  if (key) {
    const action = keys.get(key);
    if (!action || current.kind !== 'pty') return false;
    current.write(action);
  } else {
    if (!data || data.length > 8192 || /[\x00-\x1f\x7f]/.test(data)) return false;
    current.write(data + (current.kind === 'pty' ? '\r' : '\n'));
  }
  return true;
}

export function stopLogin(agentId?: string, attemptId?: string): void {
  if (attemptId && attemptId !== activeAttemptId) return;
  if (current && (!agentId || current.agentId === agentId)) {
    setState({ running: false, browserAuthUrl: undefined, verificationCode: undefined });
    current.kill();
  }
}

/**
 * 拉起某 Agent 的登录命令。def.login 不存在 = 没有已核实的命令，拒绝。
 * 返回 false = 已有会话在跑且就是同一个 Agent（幂等）。
 */
export function startLogin(agentId: string, attemptId?: string): { started: boolean; pty: boolean } | { error: string } {
  const def = findDef(agentId);
  if (!def?.login) {
    return { error: '该 Agent 没有已核实的登录命令（login 表未收录）' };
  }
  const command = def.acp?.managedComponent ? resolveAcpBin(def) : def.login.command;
  if (!command) return { error: '请先下载或安装 Agent 运行组件' };
  if (current && state.agentId === agentId && state.running) {
    activeAttemptId = attemptId;
    return { started: false, pty: state.pty };
  }
  const acpMethodId = def.login.acpMethodId;
  const qoderCli = agentId === 'qoder';
  const museCli = agentId === 'muse-code';
  const probedPath = command === def.descriptor.command || acpMethodId ? registry.get(agentId)?.status.binaryPath : undefined;
  const binPath = activeRuntime(agentId)?.binary ?? probedPath ?? findAgentExecutable(def, command, def.cli?.binExts);
  const target = binPath ? resolveAnyLaunchTarget(binPath) : null;
  if (acpMethodId && (!target || !binPath || target.problem || isUnresolvedShim(target, binPath))) {
    return { error: '请先安装或更新 Gemini CLI，再尝试登录' };
  }
  if (qoderCli && (!target || !binPath || target.problem || isUnresolvedShim(target, binPath) || isIdeLauncher(target))) {
    return { error: '未找到可运行的 Qoder CLI，请检查安装后再试。' };
  }
  if (!target || !binPath || target.problem || isUnresolvedShim(target, binPath) || isIdeLauncher(target)) {
    return { error: '未找到可用于登录的运行组件，请在 Clab 重新检测或安装。' };
  }
  const loginDir = path.join(runtimeRoot, 'login', agentId);
  fs.mkdirSync(loginDir, { recursive: true, mode: 0o700 });
  const generation = ++loginGeneration;
  if (current) stopLogin();
  activeAttemptId = attemptId;

  const { args = [] } = def.login;
  outputTail = '';
  setState({
    agentId,
    running: true,
    rechecking: false,
    startedAt: new Date().toISOString(),
    exitCode: null,
    pty: false,
    browserAuthUrl: undefined,
    verificationCode: undefined,
    browserFailure: undefined,
    connectionVerified: undefined,
    checkingExisting: qoderCli,
    output: '',
  });

  const isCurrent = () => generation === loginGeneration;
  const append = (text: string) => {
    if (!isCurrent()) return;
    pushOutput(text);
    if (museCli && state.running && !state.browserAuthUrl) {
      // The CLI emits an OSC terminal title and may split the prompt across chunks.
      // Only acknowledge the browser-launch prompt, never the approval itself.
      const plain = stripVTControlCharacters(outputTail.replace(/\x1b\]0;[^\x07]*\x07/g, ''));
      const url = plain.match(/https:\/\/auth\.meta\.com\/oauth\/device\/\?code=([A-Za-z0-9-]{6,16})(?=\s)/);
      const code = plain.match(/confirm this code matches:\s*([A-Z0-9]{4}-[A-Z0-9]{4})(?=\s|Press Enter)/i)?.[1];
      if (url && code && url[1].replaceAll('-', '') === code.replaceAll('-', '') &&
          plain.includes('Press Enter to open it in your browser')) {
        setState({ browserAuthUrl: url[0], verificationCode: code });
        current?.write(current.kind === 'pty' ? '\r' : '\n');
      }
    }
    if (qoderCli && state.running && !state.browserAuthUrl) {
      // 等完整一行，避免 stdout 分块时打开缺了一段参数的授权地址。
      const match = outputTail.match(/^[ \t]*(https:\/\/qoder\.com\/device\/selectAccounts\?[^\s<>"']+)[ \t]*\r?\n/m);
      if (match) setState({ browserAuthUrl: match[1] });
    }
  };
  let finished = false;
  const onExit = (code: number | null) => {
    if (!isCurrent() || finished) return;
    finished = true;
    const recheck = code === 0 || (!qoderCli && !acpMethodId && !def.acp?.probeSession);
    if ((qoderCli || museCli) && code !== 0 && !state.browserFailure) {
      if (/\b(expired|timed out)\b/i.test(outputTail)) setState({ browserFailure: 'expired' });
      else if (/\b(ENOTFOUND|ECONNREFUSED|ECONNRESET|network error|failed to fetch|certificate)\b/i.test(outputTail)) {
        setState({ browserFailure: 'networkFailed' });
      }
    }
    setState({ running: false, exitCode: code, rechecking: recheck, checkingExisting: false, browserAuthUrl: undefined, verificationCode: undefined });
    current = null;
    if (!acpMethodId) {
      append(`\r\n[进程已退出（退出码 ${code ?? '未知'}）${recheck ? '，正在自动复检…' : ''}]\r\n`);
    }
    if (!recheck) return;
    void registry.probeOne(agentId, true)
      .then(info => {
        if (!isCurrent()) return;
        const status = info?.status.availability;
        if (qoderCli || museCli || acpMethodId) setState({ connectionVerified: status === 'ready' });
        if (status === 'ready') {
          if (!acpMethodId) append('[可以回到 Clab 发消息]\r\n');
        } else if (status === 'needs-auth') {
          append('此 CLI 仍要求登录，请完成上面的登录步骤。\r\n');
        } else {
          append('暂未确认连接，可以回到 Clab 发消息重试。\r\n');
        }
      })
      .catch(() => append('暂未确认连接，可以回到 Clab 发消息重试。\r\n'))
      .finally(() => {
        if (isCurrent()) setState({ rechecking: false });
      });
  };

  if (acpMethodId && target) {
    const env: NodeJS.ProcessEnv = { ...process.env, ...target.env };
    // 登录由 CLI 打开浏览器，并将 OAuth 回调限制在本机。
    delete env.NO_BROWSER;
    env.OAUTH_CALLBACK_HOST = '127.0.0.1';
    env.GEMINI_CLI_NO_RELAUNCH = '1'; // 让取消登录只终止本次实际处理授权的进程
    const child = spawn(target.command, [...target.prefixArgs, ...args], {
      cwd: os.tmpdir(),
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc = new JsonRpcStdio(child);
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('error', () => {
      append('无法启动 Gemini CLI，请检查安装后重试。');
      onExit(-1);
    });
    current = { agentId, kind: 'pipe', write: () => undefined, kill: () => child.kill() };
    setState({ pty: false });

    void (async () => {
      try {
        const info = await rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'clab', title: 'Clab', version: '1.0.0' },
        }, 30_000) as { authMethods?: Array<{ id?: string }> } | null;
        if (!info?.authMethods?.some(method => method.id === acpMethodId)) {
          throw new Error('此版本的 Gemini CLI 不支持浏览器授权，请更新 Gemini CLI。');
        }
        await rpc.request('authenticate', { methodId: acpMethodId }, 330_000);
        onExit(0);
      } catch (err) {
        if (!finished) {
          // 协议报错可能带有登录地址，界面不记录 OAuth URL。
          append(String((err as Error).message).replace(/https?:\/\/\S+/g, '').slice(0, 240));
          onExit(-1);
        }
      } finally {
        child.kill();
      }
    })();
    return { started: true, pty: false };
  }

  const launchCommand = target.command;
  const launchArgs = [...target.prefixArgs, ...args];
  const launchEnv = { ...process.env, ...target.env };
  // Interactive setup may prompt for trust. Never run it in a project or the shared temp directory.
  if (qoderCli) {
    // 让 Qoder 输出官方授权地址，由 Clab 打开浏览器。
    launchEnv.BROWSER = 'www-browser';
    launchEnv.FORCE_COLOR = '0';
  }

  const startInteractive = (env: NodeJS.ProcessEnv): { started: boolean; pty: boolean } | { error: string } => {
    let ptyFailure = '';
    try {
      // 动态 require：node-pty 是原生模块，加载失败走管道兜底（terminal.ts 同款取舍）。
      // 用 createRequire 而不是静态 import：node-pty 无 ESM 入口；它是 N-API 模块，
      // Node/Electron 双 ABI 可用（terminal.ts 顶部已实测论证）。
      const require2 = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
      const pty = require2('node-pty') as {
        spawn(file: string, args: string[], opts: Record<string, unknown>): {
          onData(cb: (chunk: string) => void): void;
          onExit(cb: (e: { exitCode: number }) => void): void;
          write(data: string): void;
          kill(): void;
        };
      };
      const proc = pty.spawn(launchCommand, launchArgs, {
        name: 'xterm',
        cols: 100,
        rows: 30,
        cwd: loginDir,
        env: env as Record<string, string>,
      });
      proc.onData(chunk => append(typeof chunk === 'string' ? chunk : String(chunk)));
      proc.onExit(e => onExit(e.exitCode));
      current = {
        agentId,
        kind: 'pty',
        write: d => proc.write(d),
        kill: () => proc.kill(),
      };
      setState({ pty: true });
      return { started: true, pty: true };
    } catch (err) {
      ptyFailure = ((err as Error)?.message || String(err)).slice(0, 300);
      console.warn('[LoginRunner] PTY 不可用:', ptyFailure);
    }
    // 静默降级会表现成「点了登录，弹窗一片空白」——失败原因必须进输出。
    if (ptyFailure) pushOutput(`\r\n[交互终端不可用：${ptyFailure}]\r\n`);
    if (def.login?.ptyRequired) {
      pushOutput('\r\n[交互登录暂不可用，请重新打开 Clab 后重试。]\r\n');
      setState({ running: false, exitCode: -1, pty: false });
      current = null;
      return {
        error: '无法启动交互登录，请重新打开 Clab 后重试。',
      };
    }
    if (ptyFailure) pushOutput('\r\n[已降级为管道版；交互菜单不可用。]\r\n');
    return { started: startPipe(env), pty: false };
  };

  // Qoder 只通过浏览器交互。其他 Agent 的管道模式保留输入输出。
  const onLaunchError = (err: Error) => {
    if (!isCurrent() || finished) return;
    if (qoderCli) setState({ browserFailure: 'launchFailed' });
    append(`\r\n[拉起失败：${err.message}]\r\n`);
    onExit(-1);
  };
  const startPipe = (env: NodeJS.ProcessEnv = launchEnv): boolean => {
    try {
      const child: ChildProcess = spawn(launchCommand, launchArgs, {
        cwd: loginDir,
        env,
        shell: false,
        windowsHide: qoderCli,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', (d: Buffer) => append(d.toString('utf8')));
      child.stderr?.on('data', (d: Buffer) => append(d.toString('utf8')));
      child.stdin?.on('error', () => undefined);
      child.on('error', onLaunchError);
      child.on('close', code => onExit(code ?? -1));
      current = {
        agentId,
        kind: 'pipe',
        write: d => child.stdin?.write(d),
        kill: () => child.kill(),
      };
      return true;
    } catch (err) {
      onLaunchError(err as Error);
      return false;
    }
  };

  if (qoderCli) {
    current = { agentId, kind: 'pipe', write: () => undefined, kill: () => onExit(-1) };
    void (async () => {
      const info = await registry.probeOne(agentId, true).catch(() => undefined);
      if (!isCurrent() || finished) return;
      if (info?.status.availability === 'ready') {
        finished = true;
        current = null;
        setState({ running: false, checkingExisting: false, exitCode: 0, connectionVerified: true });
        return;
      }
      setState({ checkingExisting: false });
      startPipe();
    })();
    return { started: true, pty: false };
  }
  if (agentId === 'antigravity') {
    current = { agentId, kind: 'pipe', write: () => undefined, kill: () => onExit(-1) };
    void antigravityNetworkEnv(launchEnv).then(env => {
      if (isCurrent() && !finished) startInteractive(env);
    }).catch(onLaunchError);
    return { started: true, pty: false };
  }
  return startInteractive(launchEnv);
}
