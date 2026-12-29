/**
 * ACP「session/new 超时自愈」验证（Hermes gateway 挂死事故的产品级修复）。
 *
 * 要防的回归：
 *   1. session/new / initialize 超时后，挂死进程不被杀、rpc 不重置 ——
 *      旧实现每次重试都复用它再拖满默认超时（现产品默认 90 秒），用户干等一轮超时才得到一句死板报错；
 *   2. 自愈重建后必须真的能建出会话（换新进程要能正常回包）；
 *   3. 重试预算必须锁死在 1：第二次仍超时就收进程 + 报诚实文案，
 *      绝不允许「无限重试把用户拖死」。
 *
 * 手法：内嵌一个假 ACP 服务端（stdio JSON-RPC，行为由 mode.txt 控制：
 * `ok` / `hang-new`（session/new 永不回复，进程保持存活）/ `hang-init`），
 * 每次启动向 launches.jsonl 登记 pid。适配器超时注入成 ~1.5s（真实默认
 * 90 秒由 [D] 组钉住），全程不碰网络、不碰真实 data/。
 *
 * 跑法：
 *   npx tsx scripts/verify-acp-session-timeout.ts
 *
 * 反向探针（每条都要「真变红」才算数；跑完改回 = 正常模式回到全绿）：
 *   npx tsx scripts/verify-acp-session-timeout.ts --probe no-kill
 *     → 删掉「超时后杀进程」（destroyConnection 打成 no-op）→ pid 不退出 / 不重建判红
 *   npx tsx scripts/verify-acp-session-timeout.ts --probe no-retry
 *     → 删掉「重建重试」（预算改 0）→ 不重建、文案不含「已自动重启」判红
 *   npx tsx scripts/verify-acp-session-timeout.ts --probe infinite-budget
 *     → 预算改无限 → send 永不结束、进程越拉越多判红
 *   探针模式退出码：0 = 预期判红坐实；3 = 探针失效（fix 拆了却没变红，闸门白搭）。
 *
 * 判绿口径：退出码 0 + stdout 全文（不解析中间产物）。
 */
import './lib/temp-data-dir.js'; // 必须第一个 import：绝不碰真实 data/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AcpAdapter } from '../server/agents/adapters/acp.js';
import { findDef, type AgentDefinition } from '../server/agents/definitions.js';
import type { AgentEvent, SendContext } from '../server/agents/types.js';
import { classifyFailure, failureAdvice } from '../server/agents/recovery.js';
import { createModelRoute, deleteModelRoute } from '../server/modelRoutes.js';
import { loadAgentProxySettings, saveAgentProxySettings } from '../server/agents/agentNetwork.js';

let pass = 0;
let fail = 0;
function say(id: string, name: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  ✓ [${id}] ${name}${detail ? `  [${detail}]` : ''}`); }
  else { fail++; console.log(`  ✗ [${id}] ${name}${detail ? `  [${detail}]` : ''}`); }
}

// ============= 假 ACP 服务端 =============
//
// initialize → 回 agentInfo（hang-init 模式下永不回复）；
// session/new → 回 sessionId + models（hang-new 永不回复；dsh-config 回 configOptions）；
// session/prompt → 发一条 text chunk 通知，然后正常回包结束。
// 挂死 = 「永不回复但进程保持存活」，正是实测事故里 gateway 的行为。
// 每次启动登记 pid 到 launches.jsonl，供断言「拉起几个进程 / pid 已退出」。
const FAKE_SERVER = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dir = process.env.FAKE_ACP_DIR || '.';
try {
  fs.appendFileSync(path.join(dir, 'launches.jsonl'), JSON.stringify({ pid: process.pid, t: Date.now() }) + '\\n');
  if (process.env.HTTPS_PROXY === 'http://127.0.0.1:17321' && process.env.NO_PROXY?.includes('.proxy-test.example')) {
    fs.writeFileSync(path.join(dir, 'agy-proxy-applied.txt'), String(process.pid));
  }
} catch {}

let mode = 'ok';
try { mode = fs.readFileSync(path.join(dir, 'mode.txt'), 'utf8').trim(); } catch {}
let sessionSeq = 0;
let permissionSeq = 0;
let currentPrompt;
const promptsWaiting = new Map();

function send(obj) { try { process.stdout.write(JSON.stringify(obj) + '\\n'); } catch {} }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function notify(method, params) { send({ jsonrpc: '2.0', method, params }); }

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  if (promptsWaiting.has(msg.id) && msg.result) {
    const prompt = promptsWaiting.get(msg.id);
    promptsWaiting.delete(msg.id);
    if (mode === 'agy-permission' && prompt.params.prompt[0].text === 'repeat' &&
        msg.result.outcome.optionId === 'once') {
      prompt.params.prompt[0].text = 'second';
      requestCommand(prompt);
      return;
    }
    notify('session/update', {
      sessionId: prompt.params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.result.outcome.optionId } },
    });
    respond(prompt.id, { stopReason: 'end_turn' });
    return;
  }
  function requestCommand(prompt) {
    const id = 'command-' + ++permissionSeq;
    const command = 'node -e "console.log(' + permissionSeq + ')"';
    promptsWaiting.set(id, prompt);
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
      sessionId: prompt.params.sessionId,
      toolCall: { kind: 'execute', title: command, rawInput: { command }, toolCallId: id },
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Deny' },
      ],
    } });
  }
  if (msg.method === 'initialize') {
    if (mode === 'hang-init') return; // 永不回复，进程保持存活
    respond(msg.id, { protocolVersion: 1, agentInfo: { name: 'fake-hermes', version: mode.startsWith('agy-') ? '1.6.4' : '1.0.0-test' },
      ...(mode === 'extension-steer' && { _meta: { steering: { supported: true } } }),
      agentCapabilities: mode === 'resume' ? { sessionCapabilities: { resume: {} } } :
        mode === 'load' ? { loadSession: true } : {} });
    return;
  }
  if (msg.method === 'session/new') {
    if (mode === 'proxy-error') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Proxy connection refused' } });
      return;
    }
    if (mode === 'hang-new') return; // 永不回复，进程保持存活（复现 gateway 挂死）
    if (mode === 'agy-auth') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    sessionSeq += 1;
    if (mode === 'agy-config' || mode === 'agy-permission') {
      respond(msg.id, {
        sessionId: 'agy-new-' + sessionSeq,
        models: { availableModels: [{ modelId: 'gemini-test-high', name: 'Gemini (High)' }] },
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'gemini-test', options: [{ value: 'gemini-test', name: 'Gemini' }] },
          { id: 'thought_level', currentValue: 'medium', options: ['low', 'medium', 'high', 'xhigh'].map(value => ({ value })) },
        ],
      });
      return;
    }
    if (mode === 'dsh-config') {
      // DSH 0.2.2-rc.5 实测：没有 models.availableModels，模型在 configOptions
      // 里按 provider 分两层；reasoning_effort 混在一起，不能被当成模型。
      respond(msg.id, {
        sessionId: 'fake-dsh-' + process.pid + '-' + sessionSeq,
        configOptions: [
          {
            id: 'model', name: 'Model', category: 'model', type: 'select',
            currentValue: '["deepseek-official","deepseek-v4-flash"]',
            options: [
              {
                group: 'deepseek-official', name: 'DeepSeek',
                options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }],
              },
              {
                group: 'sensenova', name: 'sensenova',
                options: [{ value: '["sensenova","sensenova-6.8-flash"]', name: 'sensenova-6.8-flash' }],
              },
            ],
          },
          {
            id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select',
            currentValue: 'high',
            options: [{ value: 'high', name: 'High' }],
          },
        ],
      });
      return;
    }
    respond(msg.id, {
      sessionId: 'fake-session-' + process.pid + '-' + sessionSeq,
      models: { currentModelId: 'fake-model', availableModels: [{ modelId: 'fake-model', name: 'Fake Model' }] },
    });
    return;
  }
  if (mode.endsWith('-steer') && ['session/prompt', '_session/steering'].includes(msg.method)) {
    const {sessionId, prompt, _meta} = msg.params;
    const text = prompt[0].text;
    const update = update => notify('session/update', { sessionId, update });
    const chunk = text => update({ sessionUpdate:'agent_message_chunk', content:{type:'text',text} });
    if (!currentPrompt) {
      currentPrompt = msg;
      update({ sessionUpdate:'tool_call', toolCallId:'job', title:'original', status:'in_progress' });
      return;
    }
    if (sessionId !== currentPrompt.params.sessionId) return;
    if (mode === 'extension-steer') {
      if (msg.method !== '_session/steering' || _meta?.steering?.idleBehavior !== 'promptRequired') return;
      respond(msg.id, { outcome: text === 'busy' ? 'promptRequired' : 'injected' });
      if (text === 'busy') return;
    } else {
      if (text === 'busy') {
        send({jsonrpc:'2.0', id:msg.id, error:{code:-32603, message:'busy'}});
        return;
      }
      respond(currentPrompt.id, {stopReason:'end_turn'});
      currentPrompt = msg;
      chunk('trailing');
    }
    chunk(text);
    if (text === 'second') {
      update({ sessionUpdate:'tool_call_update', toolCallId:'job', status:'completed' });
      respond(currentPrompt.id, {stopReason:'end_turn', usage:{totalTokens:15}});
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    if (mode === 'resume') {
      fs.appendFileSync(path.join(dir, 'config-set.jsonl'), JSON.stringify({ configId: 'prompt', value: msg.params.prompt[0].text }) + '\\n');
    }
    if (mode === 'agy-work') {
      const text = msg.params.prompt[0].text;
      const update = update => notify('session/update', { sessionId: msg.params.sessionId, update });
      if (text === 'warmup') {
        respond(msg.id, { stopReason: 'end_turn' });
        return;
      }
      if (text === 'control') {
        for (const delay of [100, 250, 450, 650]) {
          setTimeout(() => update({ sessionUpdate: 'usage_update', used: 10 }), delay);
        }
        return;
      }
      if (text === 'buffered' || text === 'stuck-after-tool') {
        // DSH 不一定把内部推理逐段传给 ACP，工具前后都有可能经历一段无通知的等待。
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call', toolCallId: 'check', status: 'in_progress' });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'check', status: 'completed' });
          if (text === 'buffered') setTimeout(() => {
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final reply' } });
            respond(msg.id, { stopReason: 'end_turn' });
          }, 1100);
        }, 950);
        return;
      }
      if (text === 'silent-tool') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'background', status: 'in_progress' });
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'background', status: 'completed' });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background complete' } });
          respond(msg.id, { stopReason: 'end_turn' });
        }, 2050);
        return;
      }
      if (text === 'render') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'render', status: 'in_progress' });
        setTimeout(() => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'composing' } }), 700);
        setTimeout(() => update({ sessionUpdate: 'tool_call_update', toolCallId: 'render', status: 'completed' }), 750);
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'render complete' } });
          respond(msg.id, { stopReason: 'end_turn' });
        }, 1550);
        return;
      }
      update({ sessionUpdate: text === 'cancel' ? 'agent_message_chunk' : 'agent_thought_chunk',
        content: { type: 'text', text: 'started' } });
      return;
    }
    if (mode === 'agy-permission') {
      if (msg.params.prompt[0].text === 'repeat') return requestCommand(msg);
      const id = 'tool-approval-' + ++permissionSeq;
      promptsWaiting.set(id, msg);
      send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
        sessionId: msg.params.sessionId,
        toolCall: { kind: msg.params.prompt[0].text === 'edit' ? 'edit' : 'execute', title: 'Fixture command' },
        options: [
          { optionId: 'reject', kind: 'reject_once', name: 'Deny' },
          { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
          ...(msg.params.prompt[0].text === 'ambiguous'
            ? [{ optionId: 'looks-safe', name: 'Allow once' }]
            : [{ optionId: 'once', kind: 'allow_once', name: 'Allow' }]),
        ],
      } });
      return;
    }
    if (mode === 'silent-prompt') {
      // 完全静默：既不发 update 也不回包 —— 必须按注入窗口快速失败
      return;
    }
    if (mode === 'slow-prompt') {
      // 慢但活着：先立刻发第 1 条（建立续期锚点），之后每隔 0.9s 一条
      //（> 注入的 1.5s 窗口），共 3 条后再回包。修复前第 2 条之前就超时；
      // 修复后每条 update 必须续期，撑到回包。
      let i = 0;
      const tick = () => {
        if (i < 3) {
          i += 1;
          notify('session/update', {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk-' + i } },
          });
          if (i < 3) setTimeout(tick, 900);
          else setTimeout(() => respond(msg.id, { stopReason: 'end_turn', usage: { totalTokens: 15 } }), 900);
        }
      };
      tick();
      return;
    }
    notify('session/update', {
      sessionId: msg.params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    });
    respond(msg.id, { stopReason: 'end_turn', usage: { totalTokens: 5 } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    try { fs.appendFileSync(path.join(dir, 'config-set.jsonl'), JSON.stringify(msg.params) + '\\n'); } catch {}
    respond(msg.id, {});
    return;
  }
  if (msg.method === 'session/resume' && msg.params.sessionId === 'missing') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Session not found' } });
    return;
  }
  if (msg.method === 'session/load') {
    notify('session/update', { sessionId: msg.params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old-output' },
    } });
  }
  if (msg.method === 'session/close' || msg.method === 'session/resume' || msg.method === 'session/load') {
    try { fs.appendFileSync(path.join(dir, 'config-set.jsonl'), JSON.stringify({ configId: msg.method, ...msg.params }) + '\\n'); } catch {}
    respond(msg.id, {});
    return;
  }
  if (msg.method === 'session/request_permission') {
    respond(msg.id, { outcome: { outcome: 'cancelled' } });
    return;
  }
  if (msg.method === 'session/cancel' && (mode === 'agy-work' || mode.endsWith('-steer'))) {
    fs.appendFileSync(path.join(dir, 'cancelled.jsonl'), JSON.stringify(msg.params.sessionId) + '\\n');
  }
  // 模拟尚未确认取消的进程，保留旧 prompt 的 RPC ID。
});
`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-acp-timeout-'));
const serverJs = path.join(tmpDir, 'fake-hermes-acp.mjs');
fs.writeFileSync(serverJs, FAKE_SERVER, 'utf8');
process.env.FAKE_ACP_DIR = tmpDir; // 适配器 spawn 时透传 process.env，假服务端靠它找目录

const launchesPath = path.join(tmpDir, 'launches.jsonl');
const modePath = path.join(tmpDir, 'mode.txt');
const configSetPath = path.join(tmpDir, 'config-set.jsonl');

function setMode(mode: 'load' | 'resume' | 'ok' | 'hang-new' | 'hang-init' | 'dsh-config' | 'slow-prompt' | 'silent-prompt' | 'agy-auth' | 'agy-config' | 'agy-permission' | 'agy-work' | 'agy-steer' | 'extension-steer' | 'proxy-error'): void {
  fs.writeFileSync(modePath, mode, 'utf8');
}
function readLaunches(): number[] {
  if (!fs.existsSync(launchesPath)) return [];
  return fs
    .readFileSync(launchesPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      try { return (JSON.parse(line) as { pid: number }).pid; } catch { return -1; }
    })
    .filter(pid => pid > 0);
}
function readConfigSets(): Array<{ configId?: string; value?: unknown; sessionId?: string; mcpServers?: { name: string }[] }> {
  if (!fs.existsSync(configSetPath)) return [];
  return fs.readFileSync(configSetPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try { return [JSON.parse(line) as { configId?: string; value?: unknown; sessionId?: string }]; }
      catch { return []; }
    });
}
function resetLaunches(): void {
  // 链环境下前一段残留的 Fake ACP 子进程可能还没被树杀干净——
  // 若只清文件，旧进程在 reset 之后才写自己的 launches 行，会污染下一段计数
  //（实测 S3 绿但 A7 偶发 +1，独立跑 4 连绿、全链偶发红）。
  // 先确保上一批进程全部退出，再清文件。
  killAllLaunched();
  fs.writeFileSync(launchesPath, '', 'utf8');
  fs.writeFileSync(configSetPath, '', 'utf8');
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function waitPidDead(pid: number, timeoutMs = 8000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!pidAlive(pid)) return true;
    await sleep(150);
  }
  return !pidAlive(pid);
}
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 兜底清理：把 launches.jsonl 里登记过的 pid 全部按树杀掉，不留测试进程 */
function killAllLaunched(): void {
  for (const pid of readLaunches()) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 }); // 沙箱拦 reg/sc 时别让 spawnSync 永久阻塞
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch { /* 已经退了 */ }
  }
}

// .mjs 直接作为 command：resolveLaunchTarget 对 .(c|m)js 会自动用 node 跑，
// 不需要 .cmd 垫片（与 sealed 分支 verify-acp-crash.ts 同一手法）。
function buildDef(): AgentDefinition {
  return {
    descriptor: {
      id: 'fake-hermes',
      name: 'Fake Hermes',
      vendor: 'test',
      kind: 'acp',
      capabilities: ['chat'],
      eventCapabilities: [],
      description: 'test',
      color: '#000',
      command: serverJs,
      installHint: '',
    },
  } as AgentDefinition;
}

function makeCtx(sessionId: string, model = 'fake-model'): SendContext {
  return {
    sessionId,
    prompt: 'hi',
    cwd: tmpDir,
    model,
    systemPrompt: '',
    allowedTools: [],
  };
}

const INJECTED_TIMEOUT = 1500;
const WATCHDOG_MS = 20_000;

interface CollectResult {
  events: AgentEvent[];
  /** 看门狗到点还没结束（= send 挂住，自愈预算失控的第一信号） */
  timedOut: boolean;
  elapsedMs: number;
}

async function collect(adapter: AcpAdapter, ctx: SendContext, watchdogMs: number): Promise<CollectResult> {
  const events: AgentEvent[] = [];
  let timedOut = false;
  const t0 = Date.now();
  // 看门狗：到点先 dispose（杀当前进程 → 挂着的请求以「进程退出」落错 →
  // 生成器收尾），保证测试进程自己一定能退出去。
  const watchdog = setTimeout(() => { timedOut = true; adapter.dispose(); }, watchdogMs);
  try {
    for await (const ev of adapter.send(ctx)) events.push(ev);
  } catch (err) {
    events.push({ type: 'error', message: (err as Error).message });
  } finally {
    clearTimeout(watchdog);
  }
  return { events, timedOut, elapsedMs: Date.now() - t0 };
}

function errorMessage(events: AgentEvent[]): string {
  const e = events.find(x => x.type === 'error') as { message?: string } | undefined;
  return e?.message ?? '';
}

// 反向探针用的补丁位：destroyConnection 是「超时后杀进程」的实现点，
// 原型方法在运行期可替换（TS 的 private 只是编译期概念）。
const PROTO = AcpAdapter.prototype as unknown as Record<string, unknown>;
const ORIGINAL_DESTROY = PROTO.destroyConnection as (...args: unknown[]) => void;

// ============= 反向探针 =============
//
// 每条探针把修复的一项关键行为临时「拆掉」，跑同一组 [A] 断言，
// 指定的哨兵断言必须真变红 —— 否则说明闸门根本钉不住这个行为。

interface ProbeResult { checks: Map<string, boolean>; pids: number[]; elapsedMs: number; timedOut: boolean }

async function runScenarioA(mutation: (adapter: AcpAdapter) => void): Promise<ProbeResult> {
  setMode('hang-new');
  resetLaunches();
  const adapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
  mutation(adapter);
  const { events, timedOut, elapsedMs } = await collect(adapter, makeCtx('sess-probe'), WATCHDOG_MS);
  const message = errorMessage(events);
  const pids = readLaunches();
  const checks = new Map<string, boolean>([
    ['A1', !timedOut], // send 在看门狗内结束
    ['A4', message.includes('已自动重启')], // 文案诚实说明做过自愈
    ['A7', pids.length === 2], // 自愈重建恰好发生一次
    ['A9', pids[0] !== undefined && await waitPidDead(pids[0])], // 原连接进程已被杀
  ]);
  adapter.dispose();
  return { checks, pids, elapsedMs, timedOut };
}

async function runProbe(
  name: string,
  mutation: (adapter: AcpAdapter) => void,
  sentinels: string[]
): Promise<boolean> {
  console.log(`  … 反向探针 ${name}：哨兵 ${sentinels.join(' / ')} 预期判红`);
  const result = await runScenarioA(mutation);
  const red = sentinels.filter(s => result.checks.get(s) === false);
  const stillGreen = sentinels.filter(s => result.checks.get(s) !== false);
  for (const s of red) console.log(`    ✓ 探针生效：[${s}] 如预期变红`);
  for (const s of stillGreen) console.log(`    ✗ 探针失效：[${s}] 仍然绿`);
  console.log(`    … 进程拉起 ${result.pids.length} 个，elapsed=${result.elapsedMs}ms, timedOut=${result.timedOut}`);
  return red.length > 0;
}

if (process.argv.includes('--probe')) {
  const probeName = process.argv[process.argv.indexOf('--probe') + 1] ?? '';
  console.log(`[probe] 反向探针模式：${probeName}`);
  let red = false;
  switch (probeName) {
    case 'no-kill':
      // 拆掉「超时后杀进程」：destroyConnection 打成 no-op —— 旧实现的致命行为
      red = await runProbe('no-kill', () => {
        PROTO.destroyConnection = function () { /* 什么都不做：不杀树、不重置 */ };
      }, ['A7', 'A9']);
      break;
    case 'no-retry':
      // 拆掉「重建重试」：预算改成 0 —— 退回「超时即报错、不自动恢复」
      red = await runProbe('no-retry', adapter => {
        (adapter as unknown as { retryBudget: number }).retryBudget = 0;
      }, ['A4', 'A7']);
      break;
    case 'infinite-budget':
      // 预算改成无限 —— 「无限重试把用户拖死」必须被预算锁死
      red = await runProbe('infinite-budget', adapter => {
        (adapter as unknown as { retryBudget: number }).retryBudget = Number.POSITIVE_INFINITY;
      }, ['A1', 'A7']);
      break;
    case 'no-renew': {
      // 拆掉「活动续期」：把 JsonRpcStdio.prototype.noteActivity 打成 no-op，
      // 退回「固定窗口、有产出也误杀」的旧行为 —— [R1]/[R2] 必须真变红。
      setMode('slow-prompt');
      resetLaunches();
      const probeAdapter = new AcpAdapter(buildDef(), {
        requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT, promptHardCapMs: 15_000,
      });
      // 先建连拿到 rpc 实例，从实例原型链取到 JsonRpcStdio.prototype（TS private 只是编译期概念）
      const anyRpc = await (probeAdapter as unknown as { ensureRpc: () => Promise<unknown> }).ensureRpc();
      const rpcProto = Object.getPrototypeOf(anyRpc) as Record<string, unknown>;
      const originalNote = rpcProto.noteActivity as (...args: unknown[]) => number;
      rpcProto.noteActivity = function () { return 0; };
      const { events, timedOut, elapsedMs } = await collect(probeAdapter, makeCtx('sess-probe-norenew'), WATCHDOG_MS);
      rpcProto.noteActivity = originalNote;
      const types = events.map(e => e.type);
      const r1 = !timedOut && !types.includes('error');
      const r2 = types.includes('done') && elapsedMs >= 2500;
      console.log(`    ${r1 ? '✗ 探针失效：[R1] 仍绿' : '✓ 探针生效：[R1] 如预期变红'}（elapsed=${elapsedMs}ms types=${types.join(',')}）`);
      console.log(`    ${r2 ? '✗ 探针失效：[R2] 仍绿' : '✓ 探针生效：[R2] 如预期变红'}`);
      probeAdapter.dispose();
      red = !r1 || !r2;
      break;
    }
    default:
      console.log(`  ✗ 未知探针：${probeName}（可选 no-kill | no-retry | infinite-budget | no-renew）`);
      process.exit(3);
  }
  killAllLaunched();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  if (red) {
    console.log(`\n[probe] ${probeName}: 判红坐实 —— 闸门钉得住该行为。退出码 0。`);
    process.exit(0);
  }
  console.log(`\n[probe] ${probeName}: 探针失效（拆掉修复后哨兵仍绿）—— 闸门是摆设。退出码 3。`);
  process.exit(3);
}

// ============= [D] 超时可注入：默认 90 秒 + 两种注入口 =============
console.log('[D] 超时注入面（默认 90 秒 / options / 环境变量）');
{
  const plain = new AcpAdapter(buildDef()) as unknown as { requestTimeoutMs: number; initTimeoutMs: number; promptHardCapMs: number; promptIdleTimeoutMs: number };
  const dsh = findDef('deepseek-harness')!;
  const dshDefaults = new AcpAdapter(dsh) as unknown as typeof plain;
  say('D8', 'DSH 和其他 ACP 的生成等待均为 15 分钟，创建会话和握手保持原时限',
    dshDefaults.promptIdleTimeoutMs === 15 * 60_000 && dshDefaults.requestTimeoutMs === 90_000 &&
    dshDefaults.initTimeoutMs === 60_000 && plain.promptIdleTimeoutMs === 15 * 60_000);
  say('D6', '持续产出的回合可以超过 30 分钟，仍有 6 小时兜底', plain.promptHardCapMs === 6 * 60 * 60_000);
  say('D1', '默认 requestTimeoutMs 是 90 秒（产品默认值）', plain.requestTimeoutMs === 90 * 1000, `got=${plain.requestTimeoutMs}`);
  say('D2', '默认 initTimeoutMs 仍是 60s', plain.initTimeoutMs === 60_000, `got=${plain.initTimeoutMs}`);

  const injected = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT }) as unknown as typeof plain;
  say('D7', '缩短空闲窗口不缩短整轮预算', injected.promptHardCapMs === plain.promptHardCapMs);
  say('D3', '构造 options 可注入短超时', injected.requestTimeoutMs === INJECTED_TIMEOUT && injected.initTimeoutMs === INJECTED_TIMEOUT, `got=${injected.requestTimeoutMs}/${injected.initTimeoutMs}`);

  const prevEnv = process.env.CLAB_ACP_REQUEST_TIMEOUT_MS;
  process.env.CLAB_ACP_REQUEST_TIMEOUT_MS = '2500';
  say('D9', '显式 RPC 时限仍可覆盖 DSH 默认值',
    (new AcpAdapter(dsh) as unknown as typeof plain).promptIdleTimeoutMs === 2500);
  const viaEnv = new AcpAdapter(buildDef()) as unknown as { requestTimeoutMs: number };
  say('D4', '环境变量 CLAB_ACP_REQUEST_TIMEOUT_MS 可注入', viaEnv.requestTimeoutMs === 2500, `got=${viaEnv.requestTimeoutMs}`);

  process.env.CLAB_ACP_REQUEST_TIMEOUT_MS = 'not-a-number';
  const badEnv = new AcpAdapter(buildDef()) as unknown as { requestTimeoutMs: number };
  say('D5', '非法环境变量回落默认（不能变成永不超时）', badEnv.requestTimeoutMs === 90 * 1000, `got=${badEnv.requestTimeoutMs}`);
  if (prevEnv === undefined) delete process.env.CLAB_ACP_REQUEST_TIMEOUT_MS;
  else process.env.CLAB_ACP_REQUEST_TIMEOUT_MS = prevEnv;
}

// ============= [S] 基线：健康 gateway 一切照旧（否定式配肯定式） =============
console.log('[S] 基线：session/new 正常回包时行为不变');
{
  let okAdapter: AcpAdapter | null = null;
  try {
    setMode('ok');
    resetLaunches();
    okAdapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
    const { events, timedOut, elapsedMs } = await collect(okAdapter, makeCtx('sess-ok'), WATCHDOG_MS);
    const types = events.map(e => e.type);
    say('S1', '正常路径收到 init/text/done', types.includes('init') && types.includes('text') && types.includes('done'), `types=${types.join(',')}`);
    say('S2', '正常路径没有 error 事件', !types.includes('error'), errorMessage(events).slice(0, 80));
    say('S3', '只拉起 1 个进程（不多不少）', readLaunches().length === 1, `launches=${readLaunches().length}`);
    say('S4', '正常路径不引入额外等待（< 5s）', !timedOut && elapsedMs < 5000, `elapsed=${elapsedMs}ms`);
    say('S5', 'session/new 的模型清单进入 availableModels', okAdapter.availableModels.length > 0, `models=${okAdapter.availableModels.length}`);
    say('S5', '兼容旧版 ACP 的 currentModelId', okAdapter.defaultModel === 'fake-model');
  } finally {
    okAdapter?.dispose();
  }
}

{
  setMode('resume');
  resetLaunches();
  const adapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
  try {
    const { events } = await collect(adapter, { ...makeCtx('new-process'), resumeToken: 'native-session' }, WATCHDOG_MS);
    say('CAP1', '根据握手能力恢复原会话', readConfigSets().some(p => p.configId === 'session/resume' &&
      p.sessionId === 'native-session') && events.some(e => e.type === 'init' && e.resumeToken === 'native-session') &&
      events.some(e => e.type === 'text'));
    const failed = await collect(adapter, { ...makeCtx('invalid-session'), resumeToken: 'missing' }, WATCHDOG_MS);
    say('CAP2', '原会话不存在时报告失败，不在新会话重放指令', /Session not found/.test(errorMessage(failed.events)) &&
      !failed.events.some(e => e.type === 'init' || e.type === 'text'));
    const prior = readConfigSets().length;
    const recovered = await collect(adapter, { ...makeCtx('member'), chatKind: 'group', resumeToken: 'missing',
      prompt: 'delta-only', groupMember: { fullPrompt: 'bounded-history' } }, WATCHDOG_MS);
    const prompts = readConfigSets().slice(prior).filter(p => p.configId === 'prompt');
    say('CAP3', '群成员的原生编号失效时仅发送一次带完整近期背景的请求',
      prompts.length === 1 && String(prompts[0].value).includes('bounded-history') &&
      recovered.events.some(e => e.type === 'done') && !errorMessage(recovered.events));
    const start = readConfigSets().length;
    const direct = await collect(adapter, { ...makeCtx('direct-missing'), chatKind: 'direct', resumeToken: 'missing',
      prompt: 'delta-only', directSession: { fullPrompt: () => 'full-direct-history' } }, WATCHDOG_MS);
    const submitted = readConfigSets().slice(start).filter(p => p.configId === 'prompt');
    say('CAP6', '单聊失效时只提交一次完整交接，不把增量发给空白会话',
      submitted.length === 1 && String(submitted[0].value).includes('full-direct-history') &&
      !String(submitted[0].value).includes('delta-only') && !errorMessage(direct.events));
  } finally {
    adapter.dispose();
  }
}

{
  setMode('load');
  resetLaunches();
  const adapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
  try {
    const ctx = { ...makeCtx('member'), chatKind: 'group' as const, resumeToken: 'native-loaded',
      prompt: 'delta-only', groupMember: { fullPrompt: 'bounded-history' } };
    const { events } = await collect(adapter, ctx, WATCHDOG_MS);
    say('CAP4', '仅支持 load 的成员按原编号加载，回放历史不混入新回答',
      events.some(e => e.type === 'init' && e.resumeToken === ctx.resumeToken && e.nativeResumeSupported) &&
      events.some(e => e.type === 'text') && !events.some(e => e.type === 'text' && e.content.includes('old-output')));
    await collect(adapter, { ...ctx, groupMember: undefined, resumeToken: null }, WATCHDOG_MS);
    const again = await collect(adapter, ctx, WATCHDOG_MS);
    const operations = readConfigSets().filter(row => row.sessionId === ctx.resumeToken);
    say('CAP5', '临时任务不替换或关闭群成员的原生会话',
      operations.length === 1 && operations[0].configId === 'session/load' &&
      again.events.some(e => e.type === 'init' && e.resumeToken === ctx.resumeToken));
    const direct = await collect(adapter, { ...makeCtx('direct-loaded'), chatKind: 'direct', resumeToken: 'direct-id',
      prompt: 'new-turn', directSession: { fullPrompt: () => 'full-direct-history' } }, WATCHDOG_MS);
    say('CAP7', '单聊按原编号恢复只支持 load 的会话',
      readConfigSets().some(p => p.configId === 'session/load' && p.sessionId === 'direct-id') &&
      direct.events.some(e => e.type === 'init' && e.resumeToken === 'direct-id') && !errorMessage(direct.events));
  } finally {
    adapter.dispose();
  }
}

// ============= [R] session/prompt 活动续期：有产出不误杀，无产出仍快速失败 =============
//
// 无人值守场景：定时任务预算 30 分钟，但 ACP prompt 旧实现固定 90s 就掐断，
// 中途 session/update 不续期 —— 慢任务（工具调用多）被误杀且无自动重试。
// 修复：收到本会话的 session/update 就把空闲窗口往后推；完全静默仍按窗口快速失败；
// 总时长受硬上限封顶，防止「不停产出却永不结束」变成永不超时。
console.log('[R] prompt 活动续期：有产出不误杀 / 静默仍快速失败 / 硬上限封顶');
{
  // [R1] 慢但活着：3 条 update 每条间隔 2.2s（> 1.5s 窗口），第 4 拍正常回包。
  let slowAdapter: AcpAdapter | null = null;
  try {
    setMode('slow-prompt');
    resetLaunches();
    slowAdapter = new AcpAdapter(buildDef(), {
      requestTimeoutMs: INJECTED_TIMEOUT,
      initTimeoutMs: INJECTED_TIMEOUT,
      promptHardCapMs: 15_000, // 硬上限 15s，够跑完 3×2.2s=6.6s，又能测到封顶
    });
    const { events, timedOut, elapsedMs } = await collect(slowAdapter, makeCtx('sess-slow'), WATCHDOG_MS);
    const types = events.map(e => e.type);
    const texts = events.filter(e => e.type === 'text').map(e => (e as { content?: string }).content ?? '');

    say('R1', '慢任务（每 0.9s 有产出）没有在 1.5s 窗口被误杀',
      !timedOut && !types.includes('error'), `elapsed=${elapsedMs}ms types=${types.join(',')}`);
    say('R2', '跑满 3 条 update 后正常收到 done（不是提前返回）',
      types.includes('done') && elapsedMs >= 2500, `elapsed=${elapsedMs}ms`);
    say('R3', '三条 update 的内容都收到了（续期不吞正文）',
      texts.some(t => t.includes('chunk-1')) && texts.some(t => t.includes('chunk-3')),
      `texts=${JSON.stringify(texts).slice(0, 120)}`);
  } finally {
    slowAdapter?.dispose();
  }

  // [R2] 完全静默：没有任何 update，必须按注入窗口快速失败（不能因为装了续期就永不超时）。
  let silentAdapter: AcpAdapter | null = null;
  try {
    setMode('silent-prompt');
    resetLaunches();
    silentAdapter = new AcpAdapter(buildDef(), {
      requestTimeoutMs: INJECTED_TIMEOUT,
      initTimeoutMs: INJECTED_TIMEOUT,
      promptHardCapMs: 15_000,
    });
    const { events, timedOut, elapsedMs } = await collect(silentAdapter, makeCtx('sess-silent'), WATCHDOG_MS);
    const message = errorMessage(events);

    say('R4', '完全静默仍在 ~1 个注入窗口快速失败（没变成永不超时）',
      !timedOut && events.some(e => e.type === 'error') && elapsedMs < 6000,
      `elapsed=${elapsedMs}ms`);
    say('R5', '静默失败仍是普通超时文案（没被错报成 hard-cap）',
      message.includes('ACP 请求超时') && !message.includes('单轮上限'), message.slice(0, 100));
  } finally {
    silentAdapter?.dispose();
  }

  // [R3] 硬上限：一直有产出但总时长越过硬上限，必须被封顶并给诚实文案。
  let cappedAdapter: AcpAdapter | null = null;
  try {
    setMode('slow-prompt');
    resetLaunches();
    cappedAdapter = new AcpAdapter(buildDef(), {
      requestTimeoutMs: INJECTED_TIMEOUT,
      initTimeoutMs: INJECTED_TIMEOUT,
      promptHardCapMs: 2500, // 2.5s 封顶 < 约 3.6s 的正常耗时
    });
    const { events, timedOut, elapsedMs } = await collect(cappedAdapter, makeCtx('sess-capped'), WATCHDOG_MS);
    const message = errorMessage(events);

    say('R6', '持续产出但越过硬上限仍被掐断（不是无限续期）',
      !timedOut && events.some(e => e.type === 'error'), `elapsed=${elapsedMs}ms`);
    say('R7', '触顶报错是诚实文案「达到单轮上限，请拆分任务」',
      message.includes('单轮上限') && message.includes('拆分任务'), message.slice(0, 120));
    say('R8', '触顶发生在硬上限附近（2.5s 量级，不是 1.5s 就错杀）',
      elapsedMs >= 2200 && elapsedMs < 8000, `elapsed=${elapsedMs}ms`);
  } finally {
    cappedAdapter?.dispose();
  }
}

// ============= [S2] DSH：configOptions 里的嵌套分组也要能发现 =============
console.log('[S2] DSH configOptions 发现模型（Hermes 的 availableModels 路径保持不变）');
{
  let cfgAdapter: AcpAdapter | null = null;
  try {
    setMode('dsh-config');
    resetLaunches();
    cfgAdapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
    const { events, timedOut } = await collect(cfgAdapter,
      makeCtx('sess-dsh-config', '["sensenova","sensenova-6.8-flash"]'), WATCHDOG_MS);
    const types = events.map(e => e.type);
    const ids = cfgAdapter.availableModels.map(m => m.modelId);
    const routes = cfgAdapter.availableRoutes;
    const configSets = readConfigSets();

    say('S6', '正常收发，没有因为多一种模型字段而报错', !timedOut && !types.includes('error'), `types=${types.join(',')}`);
    say('S7', '用户自定义 sensenova 路由进入模型清单',
      ids.includes('["sensenova","sensenova-6.8-flash"]'), `ids=${ids.join(' | ')}`);
    say('S8', '官方路由同时保留（自定义不是替换官方）',
      ids.includes('["deepseek-official","deepseek-v4-flash"]'), `ids=${ids.join(' | ')}`);
    say('S9', 'reasoning_effort 的 high 没有混进模型清单', !ids.includes('high'), `ids=${ids.join(' | ')}`);
    say('S10', '统一路由保留 providerId', routes.some(r =>
      r.providerId === 'sensenova' && r.modelId === 'sensenova-6.8-flash' && r.source === 'session-config'
    ), `routes=${routes.length}`);
    say('S11', '选中的自定义路由经 set_config_option 真正下发',
      configSets.some(item => item.configId === 'model' && item.value === '["sensenova","sensenova-6.8-flash"]'),
      `sets=${JSON.stringify(configSets)}`);
    say('S12', '一条路由只下发一次（不是每块流式都重设）', configSets.length === 1, `sets=${configSets.length}`);
  } finally {
    cfgAdapter?.dispose();
  }
}

// ============= [S3] 归属闸：没发现的路由不许让 ACP 静默用默认 =============
console.log('[S3] 未归属的模型路由必须报错，绝不静默继续');
{
  let rogueAdapter: AcpAdapter | null = null;
  try {
    setMode('dsh-config');
    resetLaunches();
    rogueAdapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
    const { events, timedOut } = await collect(rogueAdapter,
      makeCtx('sess-dsh-rogue', '["rogue-provider","not-in-list"]'), WATCHDOG_MS);
    const types = events.map(e => e.type);

    say('S13', '未归属路由报错且没有正文（不是「换成默认后照样回一句」）',
      !timedOut && types.includes('error') && !types.includes('text'), `types=${types.join(',')}`);
    say('S14', '拒绝原因写清「模型路由未生效」', errorMessage(events).includes('模型路由未生效'), errorMessage(events).slice(0, 100));
    say('S15', '拒绝后不调用 set_config_option', readConfigSets().length === 0, `sets=${readConfigSets().length}`);
  } finally {
    rogueAdapter?.dispose();
  }
}

// ============= [S4] 用户登记的路由也要进入 ACP 菜单与归属集合 =============
console.log('[S4] 自定义路由存储与 ACP 发现层联动');
{
  let storedAdapter: AcpAdapter | null = null;
  const stored = createModelRoute({
    agentId: 'fake-hermes', providerId: 'my-gateway', modelId: 'stored-model',
    displayName: 'Stored Model', deliveryDialect: 'acp-config',
  });
  try {
    setMode('dsh-config');
    resetLaunches();
    storedAdapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
    const { events, timedOut } = await collect(storedAdapter, makeCtx('sess-stored-route'), WATCHDOG_MS);
    const ids = storedAdapter.availableModels.map(m => m.modelId);

    say('S16', '存过的路由出现在 availableModels（不再「存了却选不了」）',
      !timedOut && ids.includes('["my-gateway","stored-model"]'), `ids=${ids.join(' | ')}`);
    say('S17', '存过的路由出现在 availableRoutes 且保留用户来源',
      storedAdapter.availableRoutes.some(r =>
        r.providerId === 'my-gateway' && r.modelId === 'stored-model' && r.origin === 'user'
      ), `routes=${storedAdapter.availableRoutes.length}`);
    say('S18', '没有 error 事件（用户路由不打扰既有 ACP 会话）',
      !events.some(e => e.type === 'error'), `types=${events.map(e => e.type).join(',')}`);
  } finally {
    storedAdapter?.dispose();
    deleteModelRoute(stored.id);
  }
}

// ============= [A] session/new 挂死 → 自愈 → 重试仍挂死 → 诚实文案 + 树被杀 + 预算=1 =============
console.log('[A] session/new 超时：杀树重建重试一次，第二次仍超时才报错');
let aPids: number[] = [];
{
  let aAdapter: AcpAdapter | null = null;
  try {
    setMode('hang-new');
    resetLaunches();
    aAdapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });

    const { events, timedOut, elapsedMs } = await collect(aAdapter, makeCtx('sess-hang'), WATCHDOG_MS);
    const message = errorMessage(events);
    const types = events.map(e => e.type);
    aPids = readLaunches();

    say('A1', 'send 在看门狗内结束（没有挂死测试进程）', !timedOut, `elapsed=${elapsedMs}ms`);
    say('A2', '注入生效：全程两个超时窗口（~3s 量级），不是秒拒也不是产品默认 90 秒',
      elapsedMs >= 2 * INJECTED_TIMEOUT && elapsedMs < 15_000, `elapsed=${elapsedMs}ms`);
    say('A3', '收到 error 事件（且没有 init —— 会话没建出来）', types.includes('error') && !types.includes('init'), `types=${types.join(',')}`);
    say('A4', '文案含「已自动重启」（诚实说明做过自愈）', message.includes('已自动重启'), message.slice(0, 90));
    /* 改尺子（2026-11-17）：e1f6f3a 两处有意变更后本段一直失真（整链此前从未
       跑到本段才暴露）——① 文案模板改为插 agent 名（`请重启 ${name} 桌面端`，
       夹具名是 Fake Hermes）；② SESSION_NEW_RETRY_BUDGET 1→2（瞬态第二次重试
       能过），持久超时时共拉起 3 个进程。 */
    say('A5', '文案含「重启 Fake Hermes 桌面端」（唯一剩下的动作，可执行，带 agent 名）', message.includes('重启 Fake Hermes 桌面端'), message.slice(0, 90));
    say('A6', '文案不再是旧的一句死板「创建 ACP 会话失败」', !message.includes('创建 ACP 会话失败'), message.slice(0, 90));
    say('A7', '自愈重建共两次（SESSION_NEW_RETRY_BUDGET=2，拉起 3 个进程）', aPids.length === 3, `launches=${aPids.length}`);
    // 反向断言：预算耗尽后必须安静 —— 第四个进程绝不允许被拉起来
    await sleep(2500);
    say('A8', '报错后不再自动重建（2.5s 后仍是 3 个进程 = 预算 2）', readLaunches().length === 3, `launches=${readLaunches().length}`);
    const dead1 = aPids[0] !== undefined && await waitPidDead(aPids[0]);
    const dead2 = aPids[1] !== undefined && await waitPidDead(aPids[1]);
    const dead3 = aPids[2] !== undefined && await waitPidDead(aPids[2]);
    say('A9', '第一个进程（原连接）整棵树已被杀', dead1, `pid=${aPids[0] ?? 'N/A'} alive=${aPids[0] !== undefined ? pidAlive(aPids[0]) : 'N/A'}`);
    say('A10', '第二、三个进程（重建的连接）也已被杀，不留挂死进程', dead2 && dead3, `pid=${aPids[1] ?? 'N/A'}/${aPids[2] ?? 'N/A'}`);
  } finally {
    // 补丁位还原（正常模式没有补丁，这里保证探针后跑也干净）
    PROTO.destroyConnection = ORIGINAL_DESTROY;
    aAdapter?.dispose();
  }
}

// ============= [B] 同一适配器自愈后：下一次 send 用全新进程建会话成功 =============
console.log('[B] 自愈后同一适配器换全新进程正常工作');
{
  let bAdapter: AcpAdapter | null = null;
  try {
    setMode('ok');
    bAdapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
    const { events, timedOut } = await collect(bAdapter, makeCtx('sess-ok2'), WATCHDOG_MS);
    const types = events.map(e => e.type);
    const pids = readLaunches();
    const text = events.find(e => e.type === 'text') as { content?: string } | undefined;

    say('B1', '收到 init/text/done（全新进程能正常建会话并回包）', types.includes('init') && types.includes('text') && types.includes('done'), `types=${types.join(',')}`);
    say('B2', '没有 error 事件', !types.includes('error'), errorMessage(events).slice(0, 80));
    say('B3', '拉起的是全新进程（pid 与 [A] 的三个都不同）',
      pids.length === 4 && pids[3] !== aPids[0] && pids[3] !== aPids[1] && pids[3] !== aPids[2], `pids=${pids.join(',')}`);
    say('B4', '文本内容来自新进程（hello）', text?.content === 'hello', `text=${String(text?.content)}`);
    const mapped = events.find(event => event.type === 'init')?.resumeToken ?? '';
    say('B5', '会话映射指向新进程的 sessionId（内嵌新 pid）',
      mapped.includes(String(pids[3] ?? '')), `mapped=${mapped}`);
  } finally {
    bAdapter?.dispose();
  }
}

// ============= [C] initialize 挂死 → 同样自愈（覆盖握手路径） =============
console.log('[C] initialize 超时：同样杀树重建重试一次');
{
  let cAdapter: AcpAdapter | null = null;
  try {
    setMode('hang-init');
    resetLaunches();
    cAdapter = new AcpAdapter(buildDef(), { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
    const { events, timedOut, elapsedMs } = await collect(cAdapter, makeCtx('sess-init-hang'), WATCHDOG_MS);
    const message = errorMessage(events);
    const pids = readLaunches();

    say('C1', 'send 在看门狗内结束', !timedOut, `elapsed=${elapsedMs}ms`);
    say('C2', '收到 error 事件', events.some(e => e.type === 'error'), `events=${events.map(e => e.type).join(',')}`);
    say('C3', '文案含「已自动重启」（initialize 也走了自愈）', message.includes('已自动重启'), message.slice(0, 90));
    say('C4', '自愈重建恰好发生一次（拉起 2 个进程）', pids.length === 2, `launches=${pids.length}`);
    const dead1 = pids[0] !== undefined && await waitPidDead(pids[0]);
    const dead2 = pids[1] !== undefined && await waitPidDead(pids[1]);
    say('C5', '两个进程都已被杀', dead1 && dead2, `pids=${pids.join(',')}`);

    const status = await cAdapter.probe();
    say('C6', '握手重试超时后仍识别 CLI 已安装且连接待确认',
      status.installed && status.availability === 'unknown' && status.probeState === 'timeout');
  } finally {
    cAdapter?.dispose();
  }
}

console.log('[Antigravity] 探测登录、原生参数和 ACP 会话续接');
{
  const def: AgentDefinition = {
    ...buildDef(),
    defaultModel: 'gemini-test',
    acp: {
      probeSession: true,
      resumeSessions: true,
      sessionOptions: {
        model: 'model', reasoning: 'thought_level', defaultReasoning: 'medium', mode: 'mode',
        modes: { default: 'default', plan: 'plan', acceptEdits: 'accept-edits' },
      },
    },
  };
  resetLaunches();
  const adapter = new AcpAdapter(def, { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
  try {
    setMode('agy-auth');
    const loggedOut = await adapter.probe();
    say('AG1', '握手成功但创建会话需要鉴权时显示待登录', loggedOut.availability === 'needs-auth');

    setMode('agy-config');
    const loggedIn = await adapter.probe();
    say('AG2', '登录后重新握手并关闭临时探测会话', loggedIn.availability === 'ready' && readConfigSets().some(p => p.configId === 'session/close'));
    say('AG3', '模型菜单采用 ACP 的独立模型项', adapter.availableModels.map(m => m.modelId).join() === 'gemini-test');
    say('AG3b', '模型菜单展示 ACP 上报的思考档位',
      adapter.availableModels[0]?.reasoning?.levels.map(level => level.value).join() === 'low,medium,high,xhigh');
    const { events } = await collect(adapter, {
      ...makeCtx('clab-agy-chat', 'gemini-test-high'), permissionMode: 'plan', resumeToken: 'agy-persisted-session',
    }, WATCHDOG_MS);
    const params = readConfigSets().filter(p => p.sessionId === 'agy-persisted-session');
    say('AG4', '通过 ACP 恢复持久会话', params[0]?.configId === 'session/resume' && events.some(e => e.type === 'text'));
    const sameSession = { ...makeCtx('clab-agy-chat', 'gemini-test-high'), resumeToken: 'agy-persisted-session' };
    await collect(adapter, { ...sameSession, historySearchTool: true }, WATCHDOG_MS);
    await collect(adapter, sameSession, WATCHDOG_MS);
    const kbMounts = readConfigSets().filter(row => row.configId === 'session/resume' && row.sessionId === sameSession.resumeToken);
    say('AG4b', '同一会话仅在获准的回合挂载知识库工具', JSON.stringify(kbMounts.map(row =>
      row.mcpServers?.map(server => server.name))) === JSON.stringify([[], ['kb'], []]));
    say('AG5', '计划档和旧模型组合按独立 ACP 配置下发',
      [['mode', 'plan'], ['model', 'gemini-test'], ['thought_level', 'high']].every(([id, value]) => params.some(p => p.configId === id && p.value === value)));
    const defaultTurn = await collect(adapter, { ...makeCtx('clab-agy-default'), model: undefined }, WATCHDOG_MS);
    const defaultParams = readConfigSets().filter(p => p.sessionId?.startsWith('agy-new-'));
    say('AG6', '未指定模型或推理档时下发 Antigravity 默认配置', defaultTurn.events.some(e => e.type === 'text') &&
      [['model', 'gemini-test'], ['thought_level', 'medium']].every(([id, value]) => defaultParams.some(p => p.configId === id && p.value === value)));
    await collect(adapter, { ...makeCtx('clab-agy-extra', 'gemini-test'), reasoningEffort: 'xhigh' }, WATCHDOG_MS);
    say('AG6b', '显式设置超高思考档时下发 xhigh',
      readConfigSets().some(p => p.configId === 'thought_level' && p.value === 'xhigh'));
  } finally {
    adapter.dispose();
  }
}

for (const mode of ['agy-steer', 'extension-steer'] as const) {
  setMode(mode);
  resetLaunches();
  const def = buildDef();
  if (mode === 'agy-steer') def.descriptor.id = 'antigravity';
  const adapter = new AcpAdapter(def, { requestTimeoutMs: INJECTED_TIMEOUT, promptHardCapMs: 5000 });
  const steering: NonNullable<SendContext['steering']> = {};
  const events: AgentEvent[] = [];
  const cancels = path.join(tmpDir, 'cancelled.jsonl');
  fs.writeFileSync(cancels, '');
  try {
    for await (const event of adapter.send({ ...makeCtx(mode), steering })) {
      events.push(event);
      if (event.type === 'tool') {
        say('AS1', mode + ' 未接收的引导可继续排队，原工具继续', await steering.submit?.('busy') === 'unavailable');
        await steering.submit?.('first');
      }
      if (event.type === 'text' && event.content === 'first') await steering.submit?.('second');
    }
    const text = events.map(e => e.type === 'text' ? e.content : '').join('');
    say('AS2', mode + ' 连续两次引导，保留迟到的正文和工具结果，仅最后一次回包结束本轮',
      text === (mode === 'agy-steer' ? 'trailingfirsttrailingsecond' : 'firstsecond') &&
      events.filter(e => e.type === 'tool_result').length === 1 &&
      events.filter(e => e.type === 'done').length === 1 && events.some(e => e.type === 'done' && e.tokens === 15) &&
      !events.some(e => e.type === 'error') && !steering.submit &&
      !fs.readFileSync(cancels, 'utf8') && readLaunches().length === 1, JSON.stringify(events));
  } finally {
    adapter.dispose();
  }
}

console.log('[DeepSeek Harness] 单次放行、拒绝和切换权限');
{
  setMode('agy-permission');
  resetLaunches();
  const def = buildDef();
  const dsh = findDef('deepseek-harness')!;
  const adapter = new AcpAdapter({
    ...def, descriptor: { ...def.descriptor, id: dsh.descriptor.id },
  }, { requestTimeoutMs: INJECTED_TIMEOUT, promptHardCapMs: 5000 });
  try {
    const ctx: SendContext = {
      ...makeCtx('dsh-permission'), permissionMode: 'bypassPermissions', allowedTools: undefined,
    };
    const open = await collect(adapter, ctx, WATCHDOG_MS);
    say('DP1', '全放行只选本次允许，不写入永久授权',
      open.events.some(e => e.type === 'text' && e.content === 'once') &&
      !open.events.some(e => e.type === 'permission_request' || e.type === 'error'));
    const denied = await collect(adapter, { ...ctx, allowedTools: [] }, WATCHDOG_MS);
    say('DP2', '全放行不越过场景禁用工具限制',
      denied.events.some(e => e.type === 'text' && e.content === 'reject'));
    const manual: AgentEvent[] = [];
    for await (const event of adapter.send({ ...ctx, permissionMode: 'default' })) {
      manual.push(event);
      if (event.type === 'permission_request') adapter.resolvePermission(event.requestId, { behavior: 'deny' });
    }
    say('DP3', '同一会话切回默认模式后重新请求确认',
      manual.some(e => e.type === 'permission_request') &&
      manual.some(e => e.type === 'text' && e.content === 'reject'));
  } finally {
    adapter.dispose();
  }
}

console.log('[通用 ACP] 全放行、场景工具限制及手动授权等待');
{
  setMode('agy-permission');
  resetLaunches();
  const def = buildDef();
  def.descriptor.id = 'antigravity';
  const adapter = new AcpAdapter(def, {
    requestTimeoutMs: INJECTED_TIMEOUT,
    initTimeoutMs: INJECTED_TIMEOUT,
  });
  try {
    const open = await collect(adapter, {
      ...makeCtx('agy-full'), allowedTools: ['shell'], permissionMode: 'bypassPermissions',
    }, WATCHDOG_MS);
    say('AP1', '当前轮全放行返回一次性允许，且不发授权卡',
      open.events.some(e => e.type === 'text' && e.content === 'once') &&
      !open.events.some(e => e.type === 'permission_request' || e.type === 'error'));
    const repeat = await collect(adapter, {
      ...makeCtx('agy-full'), prompt: 'repeat', allowedTools: ['shell'], permissionMode: 'bypassPermissions',
    }, WATCHDOG_MS);
    say('AP9', 'Antigravity 续聊时连续两条命令分别允许一次，不弹出 Allow / Deny',
      repeat.events.some(e => e.type === 'text' && e.content === 'once') &&
      !repeat.events.some(e => e.type === 'permission_request' || e.type === 'error'));
    const ambiguous: AgentEvent[] = [];
    for await (const event of adapter.send({
      ...makeCtx('agy-ambiguous'), prompt: 'ambiguous', allowedTools: ['shell'], permissionMode: 'bypassPermissions',
    })) {
      ambiguous.push(event);
      if (event.type === 'permission_request') adapter.resolvePermission(event.requestId, { behavior: 'deny' });
    }
    say('AP6', '完全访问遇到永久授权或模糊选项时拒绝并说明原因，不弹审批卡',
      !ambiguous.some(e => e.type === 'permission_request') &&
      ambiguous.some(e => e.type === 'note' && e.level === 'warn' && e.text.includes('单次授权')) &&
      ambiguous.some(e => e.type === 'text' && e.content === 'reject'));
    const edits = await collect(adapter, {
      ...makeCtx('agy-edit'), prompt: 'edit', allowedTools: ['file'], permissionMode: 'acceptEdits',
    }, WATCHDOG_MS);
    say('AP7', '自动编辑只批准本次文件编辑', edits.events.some(e => e.type === 'text' && e.content === 'once') &&
      !edits.events.some(e => e.type === 'permission_request' || e.type === 'error'));
    const commands: AgentEvent[] = [];
    for await (const event of adapter.send({
      ...makeCtx('agy-command'), allowedTools: ['shell'], permissionMode: 'acceptEdits',
    })) {
      commands.push(event);
      if (event.type === 'permission_request') adapter.resolvePermission(event.requestId, { behavior: 'deny' });
    }
    say('AP8', '自动编辑仍询问命令权限', commands.some(e => e.type === 'permission_request') &&
      commands.some(e => e.type === 'text' && e.content === 'reject'));
    const restricted = await collect(adapter, {
      ...makeCtx('agy-restricted'), permissionMode: 'bypassPermissions',
    }, WATCHDOG_MS);
    say('AP2', '全放行仍受场景工具白名单限制',
      restricted.events.some(e => e.type === 'text' && e.content === 'reject'));
    const conversation = await collect(adapter, {
      ...makeCtx('conversation-only'), permissionMode: 'bypassPermissions', conversationOnly: true,
    }, WATCHDOG_MS);
    say('AP5', '仅对话请求不会因全放行而使用工具',
      !conversation.events.some(e => e.type === 'text' && e.content === 'once') &&
      conversation.events.some(e => e.type === 'text' && e.content === 'reject'));
    const manual: AgentEvent[] = [];
    for await (const event of adapter.send({
      ...makeCtx('agy-manual'), allowedTools: ['shell'], permissionMode: 'default',
    })) {
      manual.push(event);
      if (event.type === 'permission_request') {
        await sleep(INJECTED_TIMEOUT + 200);
        say('AP3', '超过空闲窗口后仍能答复手动授权',
          adapter.resolvePermission(event.requestId, { behavior: 'allow', optionId: 'once' }));
      }
    }
    say('AP4', '人工允许后工具继续执行并正常结束',
      manual.some(e => e.type === 'text' && e.content === 'once') && !manual.some(e => e.type === 'error'));
  } finally {
    adapter.dispose();
  }
}

console.log('[Antigravity] 登录服务器不可达与本机登录态区分');
{
  const def = buildDef();
  const adapter = new AcpAdapter({
    ...def,
    descriptor: { ...def.descriptor, id: 'antigravity' },
    acp: { probeSession: true, env: {
      HTTPS_PROXY: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1',
      NO_PROXY: '', no_proxy: '',
    } },
  }, { requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT });
  try {
    setMode('agy-auth');
    const status = await adapter.probe();
    say('AG7', 'Google 登录服务连不上时显示网络不通',
      status.availability === 'unreachable' && status.installed && !!status.statusDetail?.includes('Google'));
    const { events } = await collect(adapter, makeCtx('agy-offline'), WATCHDOG_MS);
    const error = errorMessage(events);
    say('AG8', '发送路径同样归类为网络问题，恢复提示只指向网络或代理',
      classifyFailure(error) === 'network' && !/重新登录|acp --login/.test(failureAdvice('antigravity', error) ?? ''));
    setMode('agy-config');
    say('AG9', '网络恢复后可以用原登录建立会话', (await adapter.probe()).availability === 'ready');
  } finally {
    adapter.dispose();
  }
}

{
  const def = buildDef();
  const muse = new AcpAdapter({ ...def, descriptor: { ...def.descriptor, id: 'muse-code' }, acp: { probeSession: true } });
  try {
    setMode('proxy-error');
    const offline = await muse.probe();
    say('MUN1', 'Muse 代理错误提示检查 Meta 连通性', offline.availability === 'unreachable' &&
      !!failureAdvice('muse-code', offline.message)?.includes('Meta'));
    setMode('agy-auth');
    say('MUN2', 'Muse 缺少凭据时仍显示未登录', (await muse.probe()).availability === 'needs-auth');
  } finally {
    muse.dispose();
  }
}

for (const id of ['antigravity', 'muse-code'] as const) {
  console.log(`[${id}] 运行中保存代理和空闲后重连`);
  const prefix = id === 'antigravity' ? 'AGP' : 'MUP';
  const previous = loadAgentProxySettings(id);
  const def = buildDef();
  const adapter = new AcpAdapter({ ...def, descriptor: { ...def.descriptor, id } }, {
    requestTimeoutMs: INJECTED_TIMEOUT, initTimeoutMs: INJECTED_TIMEOUT,
  });
  const marker = path.join(tmpDir, 'agy-proxy-applied.txt');
  resetLaunches();
  setMode('agy-permission');
  saveAgentProxySettings(id, { mode: 'direct', address: '', bypass: '' });
  try {
    const events: AgentEvent[] = [];
    const steering: NonNullable<SendContext['steering']> = {};
    for await (const event of adapter.send({ ...makeCtx('agy-old-proxy'), steering, allowedTools: ['shell'], permissionMode: 'default' })) {
      events.push(event);
      if (event.type !== 'permission_request') continue;
      // 仅 Antigravity 支持运行中追加提示。
      if (id === 'antigravity') {
        say('AGP0', '审批未决时保留排队，不发送重叠请求', await steering.submit?.('hold') === 'unavailable');
      }
      saveAgentProxySettings(id, { mode: 'custom', address: 'http://127.0.0.1:17321', bypass: '.proxy-test.example' });
      const waiting = await collect(adapter, makeCtx('agy-proxy-pending'), WATCHDOG_MS);
      say(`${prefix}1`, '已有请求继续，新请求等待代理切换', /新的网络代理/.test(errorMessage(waiting.events)) && readLaunches().length === 1);
      adapter.resolvePermission(event.requestId, { behavior: 'allow', optionId: 'once' });
    }
    say(`${prefix}2`, '保存代理不会中断当前请求', events.some(event => event.type === 'text' && event.content === 'once') &&
      events.some(event => event.type === 'done') && !events.some(event => event.type === 'error'));
    setMode('ok');
    const next = await collect(adapter, makeCtx('agy-new-proxy'), WATCHDOG_MS);
    say(`${prefix}3`, '空闲后重启 ACP，子进程收到用户的代理和直连例外',
      next.events.some(event => event.type === 'done') && readLaunches().length === 2 &&
      fs.existsSync(marker) && Number(fs.readFileSync(marker, 'utf8')) === readLaunches().at(-1));
  } finally {
    adapter.dispose();
    saveAgentProxySettings(id, previous);
  }
}

console.log('[ACP] 工具结束后的推理缓冲');
for (const agentId of ['deepseek-harness', 'fake-hermes']) {
  console.log('  ' + agentId);
  setMode('agy-work');
  resetLaunches();
  const def = buildDef();
  const adapter = new AcpAdapter({ ...def, descriptor: { ...def.descriptor, id: agentId } }, {
    requestTimeoutMs: 250, initTimeoutMs: INJECTED_TIMEOUT, promptIdleTimeoutMs: 1600, promptHardCapMs: 5000,
  });
  try {
    const base = makeCtx(agentId + '-hidden-progress');
    const slow = await collect(adapter, { ...base, prompt: 'buffered' }, WATCHDOG_MS);
    say('DB1', '工具前后两段无 ACP 增量，仍收到最终正文，工具只执行一次',
      slow.events.some(e => e.type === 'text' && e.content === 'final reply') &&
      slow.events.filter(e => e.type === 'tool_result').length === 1 &&
      !slow.events.some(e => e.type === 'error'));
    const stuck = await collect(adapter, { ...base, prompt: 'stuck-after-tool' }, WATCHDOG_MS);
    say('DB2', '工具结束后真正静默仍超时，不自动重放任务',
      errorMessage(stuck.events).includes('ACP 请求超时') && stuck.elapsedMs >= 2400 && stuck.elapsedMs < 4500 &&
      stuck.events.filter(e => e.type === 'tool_result').length === 1);
  } finally {
    adapter.dispose();
  }
}

console.log('[ACP] 模型推理、工具执行和静默恢复');
for (const agentId of ['antigravity', 'fake-hermes']) {
  console.log('  ' + agentId);
  setMode('agy-work');
  resetLaunches();
  const def = buildDef();
  const adapter = new AcpAdapter({ ...def, descriptor: { ...def.descriptor, id: agentId } }, {
    requestTimeoutMs: 500, initTimeoutMs: INJECTED_TIMEOUT, promptHardCapMs: 3500,
  });
  const base = makeCtx(agentId + '-work');
  const cancels = path.join(tmpDir, 'cancelled.jsonl');
  fs.writeFileSync(cancels, '', 'utf8');
  try {
    await collect(adapter, { ...base, prompt: 'warmup' }, WATCHDOG_MS);
    const control = await collect(adapter, { ...base, prompt: 'control' }, WATCHDOG_MS);
    say('AW1', '额度和会话元数据持续回传时，仍及时结束零进展请求',
      errorMessage(control.events).includes('ACP 请求超时') && control.elapsedMs < 900, `elapsed=${control.elapsedMs}ms`);
    const stalled = await collect(adapter, { ...base, prompt: 'stall' }, WATCHDOG_MS);
    say('AW2', '已开始但卡住的推理明确指明阶段，并保留继续入口所需的会话',
      errorMessage(stalled.events).includes('推理长时间未回传进度') && stalled.elapsedMs >= 1300);
    const abort = new AbortController();
    const silent = await collect(adapter, { ...base, prompt: 'silent-tool' }, WATCHDOG_MS);
    say('AW4', '工具执行超过原静默上限仍等待工具完成', silent.elapsedMs >= 2000 &&
      silent.events.some(event => event.type === 'text' && event.content === 'background complete') &&
      !silent.events.some(event => event.type === 'error'));
    const resuming = makeCtx(agentId + '-resume');
    let native: string | undefined;
    for await (const event of adapter.send({ ...resuming, prompt: 'cancel', signal: abort.signal })) {
      if (event.type === 'init') native = event.resumeToken ?? undefined;
      if (event.type === 'text') abort.abort();
    }
    const resumed = await collect(adapter, { ...resuming, prompt: 'render' }, WATCHDOG_MS);
    const cancelCount = fs.readFileSync(cancels, 'utf8').trim().split('\n').filter(line => JSON.parse(line) === native).length;
    say('AW3', '旧轮取消只通知一次，旧计时器不会中止同一原生会话的续跑',
      cancelCount === 1 && resumed.events.some(event => event.type === 'done') &&
      resumed.events.some(event => event.type === 'text' && event.content === 'render complete') &&
      !resumed.events.some(event => event.type === 'error'), `cancelCount=${cancelCount}, elapsed=${resumed.elapsedMs}ms`);
  } finally {
    adapter.dispose();
  }
}

// ============= 汇总 =============
killAllLaunched();
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟，忽略 */ }

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
