/**
 * 全通道首字护栏闸门（SOLUTION-PLAN 1.1c / C3）。
 *
 * 护栏的「不报错的错」：
 *   · 首字前不守 → 用户对着静止气泡无限等（原缺陷）；
 *   · 首字后也守 → 合法的长工具间隔被误杀成「回复到一半断了」（AUDIT 明令禁止）；
 *   · 只在 registry 包了但 turn-runner 不消费 → 等于没做。
 * 用小 timeoutMs 精确钉这三条，并静态断言接线完整。
 *
 * 运行：npx tsx scripts/verify-first-token-guard-stream.ts
 */
import './lib/temp-data-dir.js';
import { firstResponseTimeoutMs } from '../server/agents/adapters/firstTokenGuard.js';
import { AGENT_DEFS, findDef } from '../server/agents/definitions.js';
import { customCliSpecToDefinition } from '../server/agents/customCliAgents.js';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { withFirstTokenGuard, guardTimeoutMessage } from '../server/agents/firstTokenGuardStream.js';
import type { AgentEvent } from '../server/agents/types.js';

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** 造一个「延迟 delayMs 后吐一个 init 事件再结束」的源 */
function delayedSource(delayMs: number, events: AgentEvent[] = [{ type: 'init', sessionId: 's' }]): AsyncIterable<AgentEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      await sleep(delayMs);
      for (const e of events) yield e;
    },
  };
}

async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

async function main() {
  // [1] 措辞中性（推广到所有通道，不写死 SDK / 模型）
  const msg = guardTimeoutMessage(120_000);
  ok(msg.includes('120 秒') && msg.includes('超时') && !/SDK|模型/.test(msg), '超时文案可标为重试且含秒数', msg);

  // [2] 首字前超时 → throw 人话错误
  {
    const guarded = withFirstTokenGuard(() => delayedSource(500), { timeoutMs: 60 });
    let threw: Error | null = null;
    try { await collect(guarded); } catch (e) { threw = e as Error; }
    ok(threw !== null, '首字前超时会抛出');
    ok(!!threw && /仍未收到回复或任务进展/.test(threw.message), '错误说明仍在等待回复或任务进展', threw?.message);
  }

  // The real CLI emits a synthetic init before spawning the process.
  {
    const parent = new AbortController();
    const seen: AgentEvent['type'][] = [];
    let adapterCancelled = false;
    let threw: Error | null = null;
    const guarded = withFirstTokenGuard(async function* (signal) {
      yield { type: 'init', sessionId: 's', source: 'structured_cli' };
      yield { type: 'usage', tokens: 0 };
      yield { type: 'raw', channel: 'cli:startup', payload: {} };
      yield { type: 'text', content: ' \n' };
      try { await delay(500, undefined, { signal }); }
      catch (error) { adapterCancelled = signal.aborted; throw error; }
    }, { signal: parent.signal, timeoutMs: 60 });
    try {
      for await (const event of guarded) seen.push(event.type);
    } catch (error) { threw = error as Error; }
    await sleep(0);
    ok(seen.join(',') === 'init,usage,raw,text', '启动、用量、原始事件和空白文本按原顺序透传', seen.join(','));
    ok(!!threw && /仍未收到回复或任务进展/.test(threw.message), '仅有元数据或空白仍会超时', threw?.message);
    ok(adapterCancelled && !parent.signal.aborted, '超时会通知适配器中止，调用方收到超时错误');
  }

  // [3] 首字及时到达 → 正常透传，不误杀
  {
    const events: AgentEvent[] = [
      { type: 'init', sessionId: 's' },
      { type: 'text', content: 'hi' },
      { type: 'done' },
    ];
    const got = await collect(withFirstTokenGuard(() => delayedSource(10, events), { timeoutMs: 300 }));
    ok(got.length === 3, '首字及时到达：事件全透传', `收到 ${got.length}`);
    ok(got[1]?.type === 'text' && got[2]?.type === 'done', '事件顺序不变');
  }

  // [4] 关键：首字后长间隔（超过 guard 阈值）不被误杀
  {
    const source: AsyncIterable<AgentEvent> = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'init', sessionId: 's' };
        yield { type: 'tool', id: 'long-tool', name: 'Read' };
        await sleep(180); // 远超 60ms 阈值
        yield { type: 'text', content: 'after long tool' } as AgentEvent;
      },
    };
    let threw: Error | null = null;
    let got: AgentEvent[] = [];
    try { got = await collect(withFirstTokenGuard(() => source, { timeoutMs: 60 })); } catch (e) { threw = e as Error; }
    ok(threw === null, '工具启动后可超过首字等待时间', threw?.message ?? 'ok');
    ok(got.length === 3 && got[2]?.type === 'text', '长间隔后正文照常到达', JSON.stringify(got.map(e => e.type)));
  }

  {
    const parent = new AbortController();
    const guarded = withFirstTokenGuard(async function* () {
      yield { type: 'init', sessionId: 's' };
      await sleep(500);
    }, { signal: parent.signal, timeoutMs: 80 });
    const iterator = guarded[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();
    parent.abort();
    const result = await pending;
    ok(result.done === true, '等待首个进展时可以主动暂停');
  }

  // [5] 反向探针：如果不包护栏，慢源不会抛（证明超时断言不是恒真）
  {
    let threw = false;
    try { await collect(delayedSource(500)); } catch { threw = true; }
    ok(!threw, '反向探针：不包护栏时慢源不抛（超时来自护栏）');
  }

  // [6] 静态闸门：registry.stream 真的包了，且有关闭开关
  const src = readFileSync(new URL('../server/agents/registry.ts', import.meta.url), 'utf8');
  const dispatch = src.slice(src.indexOf('stream(id: string'), src.indexOf('private async *observeResponse'));
  ok(dispatch.includes('withFirstTokenGuard(signal => send({ ...request, signal })') &&
    dispatch.includes('this.sendWithFallback(id, provider, input)') &&
    dispatch.includes('if (!ctx.signal?.aborted) yield* provider.send(ctx)'),
  'registry.stream 将超时信号传给候补选择和适配器，取消后不再发送');
  ok(src.includes('CLAB_REGISTRY_FIRST_TOKEN_GUARD'), '有一键关闭开关（可回退）');
  // 反向探针：包装调用出现在 stream 方法体内（不是 import 完没用）
  const streamBlock = src.slice(src.indexOf('stream(id: string'), src.indexOf('private async *observeResponse'));
  ok(streamBlock.includes('withFirstTokenGuard'), '包装在 stream() 方法体内');
  ok(streamBlock.includes('firstResponseTimeoutMs(ctx.sessionId, findDef(id))') &&
    streamBlock.includes('signal: request.signal, timeoutMs'), '首条回复计时采用当前 Agent 的配置');
  const priorTimeout = process.env.CLAB_SDK_FIRST_TOKEN_TIMEOUT_MS;
  try {
    delete process.env.CLAB_SDK_FIRST_TOKEN_TIMEOUT_MS;
    ok(AGENT_DEFS.every(def => firstResponseTimeoutMs('chat', def) >= 900_000),
      '所有内置通道均允许至少 15 分钟静默推理');
    ok(firstResponseTimeoutMs('group', findDef('pi')) === 1_200_000, 'Pi 的首条回复沿用 20 分钟等待窗口');
    ok(firstResponseTimeoutMs('canary:workbuddy:test') === 120_000 &&
      firstResponseTimeoutMs('chat') === 900_000, 'SDK 健康检测保留 120 秒，普通回复可等待 15 分钟');
    for (const protocol of ['text', 'jsonl'] as const) {
      const def = customCliSpecToDefinition({ id: 'test', name: 'test', command: 'example', args: [],
        protocol, stdin: false, capabilities: ['chat'], createdAt: 0 });
      ok(def.cli?.timeoutMs === undefined && firstResponseTimeoutMs('chat', def) === 900_000,
        '自定义 CLI 使用公共空闲窗口和总时限 ' + protocol);
    }
    process.env.CLAB_SDK_FIRST_TOKEN_TIMEOUT_MS = '25000';
    ok(firstResponseTimeoutMs('chat', findDef('pi')) === 25_000, '保留用户指定的首字时限');
  } finally {
    if (priorTimeout === undefined) delete process.env.CLAB_SDK_FIRST_TOKEN_TIMEOUT_MS;
    else process.env.CLAB_SDK_FIRST_TOKEN_TIMEOUT_MS = priorTimeout;
  }

  // [7] 静态闸门：turn-runner 既有 catch/finish 负责 error + run_end（护栏不重复造）
  const runner = readFileSync(new URL('../server/turn-runner.ts', import.meta.url), 'utf8');
  ok(/catch \(err: any\)/.test(runner) && /type: 'error'/.test(runner), 'turn-runner 有异常→error 事件的既有链路');
  ok(/projector\.finish\(status/.test(runner), 'turn-runner 既有 finish 补 run_end');

  if (failures.length) {
    console.error(`[GUARD] ✗ ${failures.length}/${total} 失败`);
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`[GUARD] ✓ ${total}/${total} 全部通过`);
}
main();
