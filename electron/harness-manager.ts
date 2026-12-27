/**
 * Harness 子进程管理器（M01 / 绞杀者第 1 期，设计 §10.1 方案 A）。
 *
 * main 进程里唯一持有 harness 子进程的地方：拉起、握手、看门狗重启、
 * 优雅停止、token 生命周期。Electron 主进程只管窗口与更新 —— server
 * 的生死在这里，不在主进程体内。
 *
 * 进程树（目标形状）：
 *   electron(main) ──spawn(ELECTRON_RUN_AS_NODE=1)──▶ harness.cjs
 *        └─ IPC 通道（stdio[3]）── 桌面离开后服务完成在手工作，允许新窗口接管
 *   harness ──HTTP 127.0.0.1:<port> + x-clab-token──▶ 渲染端
 *
 * 看门狗口径（S3 实测结论）：非主动停止的 exit → 退避重启
 * （100/200/300ms，最多 3 次，成功运行 60s 后计数归零）；3 次仍起不来
 * 就报 gave-up 让 main 弹窗，绝不无限重启。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import path from 'node:path';
import {
  HANDSHAKE_PREFIX,
  HANDSHAKE_TIMEOUT_MS,
  CLAB_HARNESS_ENV,
  CLAB_BACKGROUND_ENV,
  CLAB_LOCAL_TOKEN_ENV,
  CLAB_STDIN_PIPE_ENV,
  type HarnessHandshake,
  type HarnessUiEvent,
} from '../shared/harness-protocol.js';
import { generateToken, readTokenFile, removeTokenFile, writeTokenFile } from '../harness/token.js';
import { reconnect } from '../harness/background.js';
import { dataDirPath } from '../server/paths.js';
import { recordStartup, startupErrorFields, type StartupLogFields } from './startup-log.js';

const RESTART_DELAYS_MS = [100, 200, 300];
const STABLE_UPTIME_MS = 60_000;
const GRACEFUL_STOP_MS = 5_000;
/** POSIX 进程组强杀：SIGTERM 后给子进程的收口宽限期，之后 SIGKILL */
const GROUP_KILL_GRACE_MS = 2_000;

export type HarnessState = 'starting' | 'running' | 'restarting' | 'stopped' | 'gave-up';

interface StartOpts {
  /** 首选端口（0 = 系统分配）。重启优先复用上一代端口，origin 不变则窗口免 reload */
  port: number;
  /** 环境变量透传底座（CLAB_DATA_DIR 等已由 bootstrap 设好，这里只需继承） */
  extraEnv?: Record<string, string>;
}

/**
 * 三级解析 harness 入口。
 *
 * ⚠️ 与 kb-mcp 的先例**刻意不同**：harness 必须从 **asar 内**跑，不进
 * asar.unpacked。实测（2026-11-20）：ELECTRON_RUN_AS_NODE 子进程从
 * asar.unpacked/dist-electron/ require 裸依赖（express 等）解析不到 ——
 * 依赖全在 app.asar/node_modules 里，只有从 asar 内启动才沿 asar 解析
 * （main.cjs 同理，它一直就是从 asar 里跑的）。asar.unpacked 里留一份
 * 反而是「能启动、必崩」的陷阱。
 */
function resolveHarnessEntry(): { command: string; args: string[]; env: Record<string, string> } {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const inAsar = resources ? path.join(resources, 'app.asar', 'dist-electron', 'harness.cjs') : null;
  if (inAsar && existsSync(inAsar)) {
    // existsSync 走的是主进程的 asar 补丁 fs —— 打包态能看见 asar 内文件
    return { command: process.execPath, args: [inAsar], env: {} };
  }
  const built = path.join(process.cwd(), 'dist-electron', 'harness.cjs');
  if (existsSync(built)) {
    return { command: process.execPath, args: [built], env: {} };
  }
  // 开发态未构建：源码 + tsx（devDependency，打包态不会走到这里）。
  // 注意 tsx 形态下 IPC disconnect / stdin close 都收不到（tsx 包一层进程），
  // 只用于 electron:dev 的快速起跑 —— build:electron 先行时不会落到这里。
  const source = path.join(process.cwd(), 'harness', 'index.ts');
  return { command: process.execPath, args: ['--import', 'tsx', source], env: {} };
}

export class HarnessManager {
  private child: ChildProcess | null = null;
  private connection: Awaited<ReturnType<typeof reconnect>> | null = null;
  private state: HarnessState = 'stopped';
  private port: number | null = null;
  /** 上一代就绪端口：重启优先复用（origin 不变则窗口免 reload） */
  private lastPort: number | null = null;
  private token: string | null = null;
  /** 当前 child 是第几次尝试（看门狗计数，稳定运行后归零） */
  private restartAttempt = 0;
  private runningSince = 0;
  /** 当前 child 是否真正就绪过（没就绪就崩 = 启动期故障，计数器照常累加） */
  private wasReady = false;
  private stopping = false;
  private quitRequested = false;
  private uiSink: ((ev: HarnessUiEvent) => void) | null = null;
  /** 等待服务就绪，跨子进程重试共享同一个 Promise。 */
  private startup: { promise: Promise<number>; resolve: (port: number) => void; reject: (err: Error) => void } | null = null;
  private startupError: Error | null = null;

  constructor(
    private readonly resolveEntry = resolveHarnessEntry,
    private readonly handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
    private readonly background = false,
  ) {}

  onUiEvent(sink: ((ev: HarnessUiEvent) => void) | null): void {
    this.uiSink = sink;
  }

  getState(): HarnessState {
    return this.state;
  }

  getOrigin(): string | null {
    return this.port == null ? null : `http://127.0.0.1:${this.port}`;
  }

  getToken(): string | null {
    return this.token;
  }

  /** 拉起（或重启）harness，等握手行拿到真实端口 */
  start(opts: StartOpts): Promise<number> {
    if (process.env[CLAB_HARNESS_ENV] === '0') {
      return Promise.reject(new Error('CLAB_HARNESS=0 —— harness 进程壳已关闭'));
    }
    if (this.quitRequested) return Promise.reject(new Error('Clab 正在退出'));
    if (this.startupError) return Promise.reject(this.startupError);
    if (this.state === 'running' && this.port != null) {
      return Promise.resolve(this.port);
    }
    if (this.startup) return this.startup.promise;
    let resolveReady!: (port: number) => void;
    let rejectReady!: (err: Error) => void;
    const promise = new Promise<number>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    this.startup = { promise, resolve: resolveReady, reject: rejectReady };
    if (this.state === 'stopped') void this.startOrAttach(opts);
    return promise;
  }

  private async startOrAttach(opts: StartOpts) {
    // Never start a second scheduler or sweep live runs if an existing service
    // is temporarily unavailable. A stale PID is not authority to kill it.
    const saved = this.background ? readTokenFile(dataDirPath) : null;
    if (saved && Number.isInteger(saved.pid) && saved.pid > 0 && saved.controlPort && saved.port) {
      const host = { ...saved, port: saved.port, controlPort: saved.controlPort };
      for (const delay of [0, 120, 400, 1000, 1500]) {
        if (delay) await wait(delay);
        if (this.quitRequested) return;
        if (readTokenFile(dataDirPath)?.token !== host.token) break;
        try { process.kill(host.pid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') break; }
        try {
          const connection = await reconnect(host);
          if (this.quitRequested) { connection.socket.destroy(); return; }
          this.connection = connection;
          this.token = host.token;
          connection.socket.once('close', () => {
            this.connection = null;
            this.onChildExit('后台服务连接断开', opts, { childPid: host.pid, reason: 'link_closed' });
          });
          recordStartup('harness_attached', { childPid: host.pid, port: host.port });
          this.onChildLine(HANDSHAKE_PREFIX + JSON.stringify({ type: 'ready', pid: host.pid, port: host.port }));
          return;
        } catch {
          if (delay < 1500) continue;
          this.state = 'gave-up';
          this.startupError = new Error('已有后台服务未能核验，为保护正在运行的任务，请稍后重新打开 Clab。');
          this.startup?.reject(this.startupError);
          this.startup = null;
          this.uiSink?.({ type: 'gave-up' });
          return;
        }
      }
    }
    if (!this.quitRequested) this.spawnChild(opts);
  }

  private spawnChild(opts: StartOpts): void {
    this.wasReady = false;
    this.state = this.restartAttempt > 0 ? 'restarting' : 'starting';
    const attempt = this.restartAttempt + 1;
    recordStartup('harness_attempt', { attempt, timeoutMs: this.handshakeTimeoutMs });

    // 每次拉起都换新 token：旧一代进程即使残留也拿不到新流量。
    // token 经 env 传给 harness；0600 文件是审计镜像（谁、何时、哪个 pid）。
    this.token = generateToken();

    let child: ChildProcess;
    try {
      const launch = this.resolveEntry();
      child = spawn(launch.command, launch.args, {
        detached: this.background || process.platform !== 'win32',
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          [CLAB_LOCAL_TOKEN_ENV]: this.token,
          // stdin 和 IPC 都能通知子进程在父进程退出时清理资源。
          [CLAB_STDIN_PIPE_ENV]: this.background ? '0' : '1',
          [CLAB_BACKGROUND_ENV]: this.background ? '1' : '0',
          PORT: String(opts.port),
          ...launch.env,
          ...opts.extraEnv,
        },
        // An orphaned stdout pipe can block a long run or throw EPIPE.
        stdio: this.background ? ['ignore', 'ignore', 'ignore', 'ipc'] : ['pipe', 'pipe', 'pipe', 'ipc'],
      });
    } catch (err) {
      this.onChildExit(`无法启动后台服务：${(err as Error).message}`, opts, {
        attempt, reason: 'spawn_failed', ...startupErrorFields(err),
      });
      return;
    }
    this.child = child;
    try {
      writeTokenFile(dataDirPath, {
        token: this.token,
        pid: child.pid ?? 0,
        startedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.warn('[Harness] 写入本机令牌记录失败:', (err as Error).message);
    }

    let timedOut = false;
    const timeout = setTimeout(() => {
      if (this.child !== child || this.wasReady) return;
      timedOut = true;
      recordStartup('harness_timeout', { attempt, childPid: child.pid, timeoutMs: this.handshakeTimeoutMs });
      this.forceKill(child);
    }, this.handshakeTimeoutMs);
    timeout.unref?.();

    const finish = (reason: string, fields: StartupLogFields) => {
      if (this.child !== child) return;
      clearTimeout(timeout);
      this.onChildExit(reason, opts, { attempt, childPid: child.pid, ...fields });
    };
    child.once('exit', (code, signal) => {
      const reason = timedOut ? 'handshake_timeout' : 'process_exit';
      finish(timedOut
        ? `后台服务握手超时（${this.handshakeTimeoutMs}ms）`
        : `后台服务进程退出（code=${code} signal=${signal ?? '-'}）`, { reason, exitCode: code, signal });
    });
    child.on('error', err => {
      if (!child.pid) {
        finish(`无法启动后台服务：${err.message}`, { reason: 'spawn_failed', ...startupErrorFields(err) });
      } else {
        recordStartup('harness_process_error', { attempt, childPid: child.pid, ...startupErrorFields(err) });
        console.error('[Harness] 进程错误:', err.message);
      }
    });

    if (this.background) child.once('message', (message: HarnessHandshake) => {
      if (this.child !== child || timedOut || message?.type !== 'ready' || message.pid !== child.pid ||
          !message.controlPort || !message.port || this.quitRequested) return;
      clearTimeout(timeout);
      this.onChildLine(HANDSHAKE_PREFIX + JSON.stringify(message));
    });
    let stdoutBuf = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child !== child || timedOut) return;
      stdoutBuf += chunk.toString('utf8');
      let idx: number;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        this.onChildLine(line);
      }
      if (this.wasReady) clearTimeout(timeout);
    });
    // stderr 只透传，不参与协议
    child.stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(`[Harness] ${chunk}`);
    });
  }

  private onChildLine(line: string): void {
    if (!line.startsWith(HANDSHAKE_PREFIX)) {
      // 非握手行透传到主进程日志：harness 里 server 的横幅与日志保持可见
      console.log(`[Harness] ${line}`);
      return;
    }
    try {
      const payload = JSON.parse(line.slice(HANDSHAKE_PREFIX.length)) as HarnessHandshake;
      if (payload.type === 'ready') {
        const resumed = this.state === 'restarting';
        this.port = payload.port;
        this.lastPort = payload.port;
        this.state = 'running';
        this.wasReady = true;
        this.runningSince = Date.now();
        recordStartup('harness_ready', { retries: this.restartAttempt, childPid: payload.pid, port: payload.port });
        this.restartAttempt = 0;
        // 原始握手行要透传到 main 的 stdout：打包闸门（verify-package）等
        // 外部工具靠它识别「server 真实端口」，吞掉就只剩 CDP 口可抢。
        console.log(`[Harness] ${HANDSHAKE_PREFIX}${JSON.stringify(payload)}`);
        console.log(`[Harness] 就绪：127.0.0.1:${payload.port}（pid ${payload.pid}）`);
        this.startup?.resolve(payload.port);
        this.startup = null;
        if (resumed) this.uiSink?.({ type: 'recovered', port: payload.port });
      }
    } catch (err) {
      console.error('[Harness] 握手行解析失败:', (err as Error).message);
    }
  }

  private onChildExit(reason: string, opts: StartOpts, fields: StartupLogFields): void {
    this.child = null;
    recordStartup('harness_exit', { ...fields, expected: this.quitRequested });
    if (this.quitRequested || this.stopping) {
      this.state = 'stopped';
      return;
    }
    console.error(`[Harness] ${reason}`);
    this.port = null;

    // 稳定跑了一段时间后的退出算新一轮故障，从头计数；
    // 没就绪过就崩的启动期故障不算「稳定」——计数器照常累加直到 gave-up
    if (this.wasReady && Date.now() - this.runningSince > STABLE_UPTIME_MS) {
      this.restartAttempt = 0;
    }
    if (this.restartAttempt >= RESTART_DELAYS_MS.length) {
      this.state = 'gave-up';
      recordStartup('harness_retries_exhausted', { ...fields, retries: this.restartAttempt });
      this.startupError = new Error(`后台服务重试 ${RESTART_DELAYS_MS.length} 次后仍未启动。${reason}`);
      this.startup?.reject(this.startupError);
      this.startup = null;
      this.uiSink?.({ type: 'gave-up' });
      return;
    }
    const delay = RESTART_DELAYS_MS[this.restartAttempt];
    this.restartAttempt += 1;
    this.state = 'restarting';
    recordStartup('harness_retry', { retry: this.restartAttempt, delayMs: delay, reason: fields.reason });
    this.uiSink?.({ type: 'restarting' });

    setTimeout(() => {
      if (this.quitRequested || this.stopping) return;
      // 重启优先复用上一代端口：origin 不变，窗口不用 reload
      void this.startOrAttach({ ...opts, port: opts.port || this.lastPort || 0 });
    }, delay).unref?.();
  }

  /**
   * 强制结束整棵进程树。
   *
   * Windows 走 taskkill /PID <pid> /T /F（S3 实测专线）。POSIX 上 harness
   * 以 detached 拉起（自成进程组），先对整组 SIGTERM，宽限 GROUP_KILL_GRACE_MS
   * 后升级 SIGKILL；组信号失败（进程已不在 / 无权限）回退到只杀直接子进程。
   */
  private forceKill(child: ChildProcess): void {
    const pid = child.pid;
    if (!pid) return;
    if (process.platform === 'win32') {
      try {
        const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        tk.on('error', () => child.kill());
      } catch {
        try {
          child.kill();
        } catch {
          /* 已经死了就算了 */
        }
      }
      return;
    }

    const killGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* 已经死了就算了 */
        }
      }
    };
    killGroup('SIGTERM');
    const escalate = setTimeout(() => killGroup('SIGKILL'), GROUP_KILL_GRACE_MS);
    escalate.unref?.();
    // 提前退出就别再补刀：pid 可能已被系统复用
    child.once('exit', () => clearTimeout(escalate));
  }

  /**
   * 优雅停止：先断 IPC 通道（harness 收到 disconnect → shutdown → 自行
   * 清理 agent 子进程），有界等待后升级 `taskkill /T /F`（S3 实测的
   * Windows 专线）。只承诺尽力而为 —— main 退出不等它，进程生命周期
   * 由 harness 自己收口。
   */
  detach(): void {
    if (!this.background || !this.wasReady) return this.stop();
    this.quitRequested = true;
    this.connection?.socket.end();
    this.connection?.socket.unref();
    if (this.child?.connected) this.child.disconnect();
    this.child?.unref();
  }

  stop(): void {
    if (this.quitRequested) return;
    this.quitRequested = true;
    this.stopping = true;
    this.startup?.reject(new Error('Clab 正在退出'));
    this.startup = null;
    const child = this.child;
    this.connection?.stop();
    if (!this.background && this.token) removeTokenFile(dataDirPath, this.token);
    if (!child) return;

    try {
      if (child.connected) {
        if (this.background) child.send('stop');
        child.disconnect();
      }
    } catch {
      // 通道可能已经断了
    }
    const deadline = Date.now() + GRACEFUL_STOP_MS;
    const poll = setInterval(() => {
      if (!this.child || this.child !== child) {
        clearInterval(poll);
        return;
      }
      if (Date.now() > deadline) {
        clearInterval(poll);
        console.warn('[Harness] 优雅停止超时，升级进程组强杀');
        this.forceKill(child);
      }
    }, 250);
    poll.unref?.();
  }
}

export const harnessManager = new HarnessManager(undefined, undefined, true);
