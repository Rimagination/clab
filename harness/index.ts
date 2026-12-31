/**
 * Harness 子进程入口（M01 / 绞杀者第 1 期，设计 §10.1 方案 A）。
 *
 * 职责刻意收窄到「壳」：144 条路由、6 个 SSE 端点、runHub 断线续传全部
 * 原样（startServer() 一行带过来），本文件只补三件跨进程才需要的事：
 *
 *   1. **stdout 握手**：监听成功后打一行 `@@OPC-HARNESS@@ {json}`（真实
 *      端口 + pid）。用前缀而不是裸 JSON，是因为 server 启动横幅与各模块
 *      日志都在往 stdout 打 —— main 只认带前缀的行，其余透传（排障可见）。
 *   2. 桌面模式通过 IPC 启动，断开后保留在手工作，空闲后自动停止。
 *      普通子进程模式继续在父进程断开时立即收口。
 *   3. **退出清理复用**：SIGINT/SIGTERM 已由 server/index.ts 的 import
 *      注册到同一个 `shutdown()`，这里不重复挂。
 *
 * 启动期清算（runs 台账 interrupted sweep）在 `startServer()` 内部完成，
 * 两个进程形态（内联 / 子进程）语义一致。
 *
 * dev / 闸门：`npx tsx harness/index.ts`（ELECTRON_RUN_AS_NODE 不需要）。
 * 打包态：`dist-electron/harness.cjs` 由 main 以
 * `process.execPath + ELECTRON_RUN_AS_NODE=1` 拉起（照 kb-mcp 先例）。
 */

import { once } from 'node:events';
import { startServer, shutdown } from '../server/index.js';
import { CLAB_BACKGROUND_ENV, CLAB_LOCAL_TOKEN_ENV, HANDSHAKE_PREFIX, CLAB_STDIN_PIPE_ENV } from '../shared/harness-protocol.js';
import { dataDirPath } from '../server/paths.js';
import { hasActiveWork } from '../server/run-hub.js';
import { hostBackground } from './background.js';
import { holdBackgroundPower } from './power.js';
import { writeTokenFile, removeTokenFile } from './token.js';
import { recordStartup, startupErrorFields } from '../electron/startup-log.js';

const background = process.env[CLAB_BACKGROUND_ENV] === '1' && !!process.send;
async function main(): Promise<void> {
  const srv = startServer();
  if (!srv) {
    // startServer 理论上不会返回 null（幂等内直接复用）， defensive：真发生
    // 就是模块初始化炸了，早死比装活好 —— main 的握手超时会接住并重启。
    throw new Error('startServer() 返回空 —— 服务端未能启动');
  }
  if (!srv.listening) await once(srv, 'listening');

  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : Number(process.env.PORT) || 3000;
  if (background) {
    const token = process.env[CLAB_LOCAL_TOKEN_ENV];
    if (!token || !process.connected) return shutdown('desktop-missing');
    const host = await hostBackground({ token, pid: process.pid, port, startedAt: new Date().toISOString() },
      hasActiveWork, shutdown, holdBackgroundPower);
    writeTokenFile(dataDirPath, host);
    process.once('exit', () => removeTokenFile(dataDirPath, token));
    if (process.connected) process.send?.({ type: 'ready', port, controlPort: host.controlPort, pid: process.pid });
    return;
  }
  // Foreground-only desktops expose the same already-authenticated loopback
  // API. Do not register a separate service or an unauthenticated dev server.
  const token = process.env[CLAB_LOCAL_TOKEN_ENV];
  if (token && process.connected) {
    try {
      writeTokenFile(dataDirPath, { token, pid: process.pid, port, startedAt: new Date().toISOString() });
      process.once('exit', () => removeTokenFile(dataDirPath, token));
    } catch {
      console.warn('[Harness] 无法登记本机桌面服务，外部调用暂不可用');
    }
  }
  process.stdout.write(
    HANDSHAKE_PREFIX + JSON.stringify({ type: 'ready', port, pid: process.pid }) + '\n'
  );
}

// 父进程死亡 / main 主动断通道 → 收口退出。'disconnect' 只在有 IPC 通道且
// 通道关闭时触发（main 与闸门都以 stdio[3]='ipc' 拉起）。Node 在发事件前已把
// process.connected 置 false，事件本身即「通道已关」的事实。
//
// ⚠️ 实测（2026-11-20）：经 tsx 运行时（`tsx harness/index.ts`）'disconnect'
// 永远不触发 —— tsx CLI 会包一层进程，脚本挂在孙进程上，IPC 通道是 tsx 的
// 不是脚本的，stdin 同理。所以父死亡检测**只在打包产物**（harness.cjs，纯
// Node 形态）上生效；闸门因此用 esbuild 现打产物再测，不经 tsx。开发态
// electron:dev 用 dist-electron/harness.cjs（build:electron 先行），同样成立。
if (!background) process.on('disconnect', () => {
  shutdown('parent-channel-closed');
});

// 兜底（纯 Node 直跑形态）：spawn 方显式声明「stdin 是我握着的管道」
// （CLAB_HARNESS_STDIN_PIPE=1，manager 与闸门都会带）才挂监听 —— 管道关闭
// = 父死了。不猜 fd 类型：stdio 'ignore' 时 stdin 指向 /dev/null，'end'
// 会立刻误触发；终端 TTY 由 SIGINT 兜底。这两类都不带这个 env。
if (process.env[CLAB_STDIN_PIPE_ENV] === '1' && process.stdin) {
  process.stdin.resume();
  const onGone = () => shutdown('parent-stdin-closed');
  process.stdin.once('end', onGone);
  process.stdin.once('close', onGone);
}

void main().catch(err => {
  recordStartup('harness_start_error', { parentPid: process.ppid, ...startupErrorFields(err) });
  console.error('[Harness] 启动失败:', err);
  process.exit(1);
});
