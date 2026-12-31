/**
 * 运行事件中转站（E5）。
 *
 * ## 它解决什么
 *
 * POST /api/chat 的 SSE 是「一条请求一条流」。网络抖一下、切个网络、
 * 或者渲染进程重载，这条流就断了 —— 而 Agent 子进程其实还在跑。
 * 没有中转站的话，用户只能看着半句话永远停在那里。
 *
 * 现在的做法：
 *   1. 每个 run 的事件既写 POST 响应，也进这里的 ring buffer
 *   2. 断线后前端带着 `after=<最后收到的 seq>` 重新 GET
 *   3. 缓冲里还有 → 补发缺的；已经滚出去了 → 先发一条 snapshot（当前全部块）。
 *      快照已经覆盖到最新 seq，缓冲里的事件不再重放（重放会把同一段正文加两遍）。
 *
 * ## 为什么不做完整 event sourcing
 *
 * 对话场景的断线窗口只有几秒到几十秒。把每个 token 事件持久化到 SQLite，
 * 写入量会翻十几倍，收益却只是「几小时后还能精确重放」—— 而那种需求
 * 用落库的 blocks 快照就够了。这里只保留最近 4096 条 / 2 分钟。
 */

import { LiveOutputRate } from '../shared/output-speed.js';
import { isPendingPermission } from './agents/permissionMeta.js';
import type { AgentEvent } from './agents/types.js';
import { applyRunEvent, runActivity } from '../shared/blocks.js';
import type { Block, RunEvent } from '../shared/blocks.js';
import type { PermissionMode, RunPermissionScope } from '../shared/types.js';
import type { Request, RequestHandler, Response } from 'express';

/** 单个 run 保留的最大事件数 */
const MAX_EVENTS = 4096;
/** 结束后的保留时长：够前端重连一次即可 */
const TTL_MS = 2 * 60 * 1000;
/** 只清理长期没有事件的孤立记录，活跃回合仍需支持重连和停止。 */
const MAX_IDLE_MS = 30 * 60 * 1000;

interface RunRecord {
  outputRate: LiveOutputRate;
  assistantMode?: PermissionMode;
  autoDispatches?: Set<string>;
  events: RunEvent[];
  blocks: Block[];
  subscribers: Set<(event: RunEvent) => void>;
  createdAt: number;
  lastEventAt: number;
  lastProgressAt?: number;
  start?: Extract<RunEvent, { type: 'run_start' }>;
  finishedAt: number | null;
  /** 这个 run 属于哪个会话。`run_start` 事件里带，收到时补上 */
  sessionId?: string;
  messageId?: string;
  /** 这一轮是谁在跑（群聊里多棒接力时，同一会话会有多个 run） */
  agentId?: string;
  /**
   * 用户点「停止」时这一 run 该做的事（A122）。
   *
   * 由各路由在创建 run 之后注册：中止本轮的 AbortController + 让适配器杀掉子进程。
   * 断开订阅不影响后台执行，停止必须按本轮编号显式请求。
   */
  onAbort?: () => void;
  onPause?: () => boolean;
}

/** 后台任务快照：只暴露「还在跑」的 run，不带事件与块 */
export interface ActiveRun {
  liveTps?: number;
  runId: string;
  sessionId?: string;
  agentId?: string;
  startedAt: number;
  permissionMode?: PermissionMode;
  permissionScope?: RunPermissionScope;
}

class RunHub {
  private runs = new Map<string, RunRecord>();
  private sweeper: NodeJS.Timeout;

  constructor() {
    // unref：不要因为一个清理定时器把 Node 进程吊住（测试/脚本里尤其明显）
    this.sweeper = setInterval(() => this.sweep(), 60 * 1000);
    this.sweeper.unref?.();
  }

  create(runId: string, assistantMode?: PermissionMode): void {
    const now = Date.now();
    this.runs.set(runId, {
      assistantMode,
      outputRate: new LiveOutputRate(),
      events: [],
      blocks: [],
      subscribers: new Set(),
      createdAt: now,
      lastEventAt: now,
      finishedAt: null,
    });
  }

  /** A later change in the composer must not grant an active turn more access. */
  activeAssistantMode(sessionId: string): PermissionMode | undefined {
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId && run.finishedAt === null && run.assistantMode) return run.assistantMode;
    }
  }

  /** Claim before creating a child so simultaneous tool calls cannot launch the same task twice. */
  claimAutoDispatch(runId: string, key: string) {
    const run = this.runs.get(runId);
    if (!run || run.finishedAt !== null) return 'finished';
    const tasks = run.autoDispatches ??= new Set<string>();
    if (tasks.has(key)) return 'duplicate';
    tasks.add(key);
  }

  observeOutput(runId: string, event: AgentEvent, now = Date.now()) {
    const meter = this.runs.get(runId)?.outputRate;
    if (!meter) return;
    if (event.type === 'text' && !event.fullMessage) meter.append(event.content, now);
    else if (event.type === 'thinking' || event.type === 'tool' || event.type === 'text') meter.reset();
  }

  publish(event: RunEvent): void {
    const run = this.runs.get(event.runId);
    if (!run) return;

    run.lastEventAt = Date.now();
    run.events.push(event);
    if (run.events.length > MAX_EVENTS) {
      run.events.splice(0, run.events.length - MAX_EVENTS);
    }
    const changed = applyRunEvent(run.blocks, event);
    // Transport heartbeats, raw protocol traffic and usage do not prove work.
    if (changed && (
      (event.type === 'block_open' && !['raw', 'note', 'error'].includes(event.block.type)) ||
      (event.type === 'block_delta' && event.delta.length > 0) ||
      (event.type === 'block_patch' && ('status' in event.patch || 'output' in event.patch))
    )) run.lastProgressAt = run.lastEventAt;

    if (event.type === 'run_start') {
      run.start = event;
      run.sessionId = event.sessionId;
      run.messageId = event.messageId;
      run.agentId = event.agentId;
    }
    if (event.type === 'run_end') {
      run.finishedAt = run.lastEventAt;
      run.autoDispatches = undefined;
      // 收尾之后已经没有可中止的东西；留着会把路由闭包（res / session / ac）
      // 一直吊到 sweep 才回收
      run.onAbort = undefined;
      run.onPause = undefined;
    }

    for (const fn of run.subscribers) {
      try {
        fn(event);
      } catch (err) {
        // 单个订阅者写失败（客户端已断开）不能影响其他订阅者
        console.warn('[RunHub] 订阅者回调失败:', (err as Error)?.message);
      }
    }
  }

  /**
   * 补发 `after` 之后的事件。
   *
   * 返回 null 表示这个 run 已经不存在（过期或服务重启）—— 调用方应回 404，
   * 前端退回「重新拉一次会话」而不是假装重连成功。
   */
  replay(runId: string, after: number): RunEvent[] | null {
    const run = this.runs.get(runId);
    if (!run) return null;

    const oldest = run.events[0]?.seq ?? 1;
    const out: RunEvent[] = [];

    // 请求的断点已经滚出缓冲：只给全量快照。
    // 快照里的 blocks 已经应用了缓冲中的全部事件，快照 seq 取最新一条；
    // 再回放缓冲会把已经算进快照的正文重复加一遍（实测 5000 字变 9096 字）。
    // 之后的实时增量由 subscribe() 继续推，seq 都大于快照 seq。
    if (after < oldest - 1) {
      const snapshotSeq = run.events[run.events.length - 1]?.seq ?? after;
      // A newly attached view needs the original message id even when the
      // start frame has rolled out. Never append orphan deltas to a blank view.
      if (!after && run.start) out.push(run.start);
      const last = run.events.at(-1);
      const ended = last?.type === 'run_end';
      out.push({
        seq: ended ? snapshotSeq - 1 : snapshotSeq,
        runId,
        type: 'snapshot',
        blocks: run.blocks.map(b => ({ ...b })),
      });
      if (ended) out.push(last);
      return out;
    }

    for (const ev of run.events) {
      if (ev.seq <= after) continue;
      if (ev.type === 'permission_request' &&
          (run.finishedAt !== null || !isPendingPermission(ev.requestId, runId))) continue;
      out.push(ev);
    }
    return out;
  }

  subscribe(runId: string, fn: (event: RunEvent) => void): (() => void) | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    run.subscribers.add(fn);
    return () => run.subscribers.delete(fn);
  }

  isFinished(runId: string): boolean {
    return this.runs.get(runId)?.finishedAt != null;
  }

  activity(runId: string) {
    return runActivity(this.runs.get(runId)?.blocks ?? []);
  }

  /** Safe for the sidebar poll. Keep tool inputs and output in the original stream. */
  progress(runId: string) {
    const run = this.runs.get(runId);
    if (!run) return;
    let completed = 0, pending = 0, failed = 0;
    for (const block of run.blocks) {
      if (block.type !== 'tool') continue;
      if (block.status === 'completed') completed++;
      else if (block.status === 'running' || block.status === 'pending') pending++;
      else if (block.status === 'failed') failed++;
    }
    return { lastProgressAt: run.lastProgressAt, completed, pending, failed, messageId: run.messageId };
  }

  sessionOf(runId: string) {
    return this.runs.get(runId)?.sessionId;
  }

  /** A running reply has no database row yet. Never use the replay buffer after run_end. */
  activeReply(messageId: string) {
    for (const run of this.runs.values()) {
      if (run.messageId !== messageId || run.finishedAt !== null || !run.sessionId || !run.agentId) continue;
      return { sessionId: run.sessionId, agentId: run.agentId,
        blocks: run.blocks.filter(block => block.type === 'text') };
    }
  }

  /** 注册（或替换）这一 run 的中止动作。run 已不存在就不注册，交给调用方的 404 兜底 */
  setAbortHandler(runId: string, fn: () => void, pause?: () => boolean): void {
    const run = this.runs.get(runId);
    if (run) {
      run.onAbort = fn;
      run.onPause = pause;
    }
  }

  /**
   * 即时中止一个 run（A122：界面上的「停止」）。
   *
   * 只做「执行已注册的中止动作」，不把自己标成 finished —— 收尾（闭合块、
   * 落库、发 run_end）是各路由的活。在这里抢先 finished 会让这一轮的答案
   * 停在半截却不落库，重连端点也会立刻 404，比不停更糟。
   *
   * 返回 false = 没有这个 run、已经结束、或没注册中止动作，没什么可停。
   */
  stop(runId: string, pause = false): boolean {
    const run = this.runs.get(runId);
    if (!run || run.finishedAt != null || !run.onAbort) return false;
    try {
      if (pause) return run.onPause?.() ?? false;
      run.onAbort();
    } catch (err) {
      console.warn(`[RunHub] 中止 ${runId} 失败:`, (err as Error)?.message);
      return false;
    }
    return true;
  }

  /** 当前有几个重连上来的订阅者（用于判断「客户端真的走了」还是「正在重连」） */
  subscriberCount(runId: string): number {
    return this.runs.get(runId)?.subscribers.size ?? 0;
  }

  /**
   * 还在跑的 run（A36 的「后台任务」数据源）。
   *
   * 语义就是「用户已经离开那个会话，但 Agent 还在干活」。这不是新造的概念：
   * 子进程本来就不跟着前端页面走，切会话 / 重载渲染进程都不会杀掉它 ——
   * 只是在此之前，界面上没有任何地方告诉用户「别的会话还在跑」。
   *
   * 排除 `sessionId` 是给调用方用的：当前会话正在跑的那一轮不是「后台任务」，
   * 用户眼前就看着它。
   */
  activeRuns(): ActiveRun[] {
    const out: ActiveRun[] = [];
    for (const [runId, run] of this.runs) {
      if (run.finishedAt != null) continue;
      out.push({
        runId,
        sessionId: run.sessionId,
        agentId: run.agentId,
        startedAt: run.createdAt,
        permissionMode: run.start?.permissionMode,
        permissionScope: run.start?.permissionScope,
        liveTps: run.outputRate.read(Date.now()),
      });
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  forgetFinishedSession(sessionId: string): void {
    for (const [id, run] of this.runs) {
      if (run.sessionId === sessionId && run.finishedAt != null) this.runs.delete(id);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, run] of this.runs) {
      const expired = run.finishedAt
        ? now - run.finishedAt > TTL_MS
        : !run.onAbort && now - run.lastEventAt > MAX_IDLE_MS;
      if (expired) this.runs.delete(id);
    }
  }
}

export const runHub = new RunHub();
const newSession = Symbol('new-session');
const requestsBySession = new Map<string | symbol, number>();

export function hasActiveWork(): boolean {
  return requestsBySession.size > 0 || runHub.activeRuns().length > 0;
}

export function isSessionWorkActive(sessionId: string, ignoreCurrentRequest = false): boolean {
  return (requestsBySession.get(sessionId) ?? 0) > (ignoreCurrentRequest ? 1 : 0)
    || runHub.activeRuns().some(run => run.sessionId === sessionId);
}

// Track the request even before its first Agent run is registered (for example during group probing).
export function withSessionWork(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return async (req, res, next) => {
    // A first request may still be creating its session when the desktop exits.
    const id = typeof req.body?.sessionId === 'string' && req.body.sessionId ? req.body.sessionId : newSession;
    requestsBySession.set(id, (requestsBySession.get(id) ?? 0) + 1);
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    } finally {
      const remaining = (requestsBySession.get(id) ?? 1) - 1;
      if (remaining > 0) requestsBySession.set(id, remaining);
      else requestsBySession.delete(id);
    }
  };
}

/** 写事件时的快捷入口（index.ts 里每写一条 SSE 就调一次） */
export function publishRunEvent(event: RunEvent): void {
  runHub.publish(event);
}
