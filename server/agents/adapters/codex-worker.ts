import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentEvent, SendContext } from '../types.js';
import { codexSandboxFor } from '../permissions.js';
import { createCodexLineageMapper } from '../definitions.js';
import { JsonRpcStdio } from './acp.js';
import { codexClient, sampleLoadedCodex } from '../codex-prompt-sample.js';

const IDLE_MS = 120_000;
const CONTINUATION_IDLE_MS = 8 * 60_000;
const MAX_IDLE = 2;
const START_MS = 25_000;
type Emit = (event: AgentEvent) => void;
type Usage = { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
type Start = { thread: { id: string }; approvalPolicy: string; model: string; sandbox: { type: string } };
type Completed = { usage?: Usage; turnId: string };

// Tool profiles need separate processes, but can resume the same group thread.
const textFlags = ['-c', 'mcp_servers={}', '--disable', 'apps', '--disable', 'plugins',
  '--enable', 'omit_skill_descriptions', '-c', 'web_search="disabled"'];

export function codexConfigStamps(cwd: string) {
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  const files = [path.join(home, 'auth.json'), path.join(home, 'config.toml')];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    files.push(path.join(dir, '.codex', 'config.toml'));
    if (path.dirname(dir) === dir) break;
  }
  return files.map(file => {
    const stat = statSync(file, { throwIfNoEntry: false });
    return [file, stat?.mtimeMs, stat?.size];
  });
}

function runtimeKey(binary: string, ctx: SendContext, cwd: string, light: boolean) {
  const stamps = [statSync(binary, { throwIfNoEntry: false })?.mtimeMs, ...codexConfigStamps(cwd)];
  // Never put credentials, environment values or the fingerprint in logs.
  return createHash('sha256').update(JSON.stringify([ctx.sessionId, ctx.chatKind, binary, cwd, light,
    ctx.permissionMode, ctx.reasoningEffort, stamps, process.env])).digest('hex');
}

class Worker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly rpc: JsonRpcStdio;
  readonly ready: Promise<void>;
  timer?: NodeJS.Timeout;
  loaded?: { id: string; model: string; options: string };
  constructor(readonly key: string, binary: string, cwd: string, light: boolean) {
    this.child = spawn(binary, [...(light ? textFlags : []), 'app-server'], { cwd, windowsHide: true });
    this.child.stderr.resume();
    this.rpc = new JsonRpcStdio(this.child);
    this.child.once('error', () => this.close());
    this.rpc.onRequest = msg => this.rpc.respondError(msg.id, -32601, 'Unsupported client request');
    this.ready = this.rpc.request('initialize', codexClient, START_MS)
      .then(() => this.rpc.notify('initialized', {}));
  }
  close = () => {
    clearTimeout(this.timer);
    this.child.stdin.end();
    if (!this.child.killed && this.child.exitCode === null) this.child.kill();
  };

  async prepare(ctx: SendContext, cwd: string) {
    await this.ready;
    const sandbox = codexSandboxFor(ctx.permissionMode);
    let model = ctx.model;
    if (ctx.resumeToken && ctx.groupMember?.restoreDefault && !model) {
      const result = await this.rpc.request('config/read', { cwd, includeLayers: false }, START_MS) as
        { config?: { model?: string } };
      model = result.config?.model;
      if (!model) throw new Error('Codex default model unavailable');
    }
    const params = { cwd, model, approvalPolicy: 'never', sandbox: sandbox ?? undefined,
      ...(ctx.chatKind === 'group' && !ctx.groupMember && !ctx.resumeToken ? { ephemeral: true } : {}),
      config: ctx.reasoningEffort ? { model_reasoning_effort: ctx.reasoningEffort } : undefined };
    const options = JSON.stringify(ctx.groupMember ? { ...params, model: null } : params);
    if (this.loaded && this.loaded.id === ctx.resumeToken && this.loaded.options === options) {
      if (model) this.loaded.model = model;
      return this.loaded;
    }
    if (this.loaded) {
      await this.rpc.request('thread/unsubscribe', { threadId: this.loaded.id }, 5000);
      this.loaded = undefined;
    }
    const result = (ctx.resumeToken
      ? await this.rpc.request('thread/resume', { ...params, threadId: ctx.resumeToken, excludeTurns: true }, START_MS)
      : await this.rpc.request('thread/start', params, START_MS)) as Start;
    const expectedSandbox = sandbox && { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite',
      'danger-full-access': 'dangerFullAccess' }[sandbox];
    if (!result?.thread?.id || (ctx.resumeToken && result.thread.id !== ctx.resumeToken) ||
        result.approvalPolicy !== 'never' || (expectedSandbox && result.sandbox?.type !== expectedSandbox) ||
        (model && result.model !== model)) throw new Error('Codex thread options unavailable');
    const prepared = { id: result.thread.id, model: result.model, options };
    if (ctx.chatKind === 'direct' || ctx.groupMember) this.loaded = prepared;
    return prepared;
  }

  async turn(threadId: string, prompt: string, emit: Emit, model?: string, steering?: SendContext['steering']): Promise<Completed> {
    const rpc = this.rpc;
    const mapper = createCodexLineageMapper('Codex');
    const streamed = new Map<string, number>();
    let usage: Usage | undefined;
    let turnId: string | undefined;
    const bind = (id: string) => {
      if (!id || turnId) return;
      turnId = id;
      if (steering) steering.submit = async text => {
        const receipt = await rpc.request('turn/steer', {
          threadId, expectedTurnId: id, input: [{ type: 'text', text }],
        }, START_MS) as { turnId?: string };
        if (receipt?.turnId !== id) throw Error('Codex 未确认本轮引导');
      };
    };
    let failure: string | undefined;
    return new Promise<Completed>((resolve, reject) => {
      rpc.onClose = () => reject(new Error('Codex 进程在回复完成前退出'));
      rpc.onNotification = ({ method, params }) => {
        const p = params as Record<string, any>;
        if (!p || p.threadId !== threadId) return;
        const id = p.turnId ?? p.turn?.id;
        if (method === 'turn/started') bind(id);
        if (!turnId || (id && id !== turnId)) return;
        if (method === 'turn/completed') {
          if (p.turn.status === 'completed') resolve({ usage, turnId });
          else reject(new Error(p.turn.error?.message || failure || 'Codex 未完成本轮回复'));
        } else if (method === 'error' && !p.willRetry) {
          failure = p.error?.message;
        } else if (method === 'thread/tokenUsage/updated') {
          // A resumed thread's total also includes earlier turns. Native per-turn
          // receipts take precedence, otherwise report the last call only.
          usage = p.tokenUsage?.last;
        } else if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
          if (typeof p.delta !== 'string' || !p.delta) return;
          streamed.set(p.itemId, (streamed.get(p.itemId) ?? 0) + p.delta.length);
          emit(method === 'item/agentMessage/delta' ? { type: 'text', content: p.delta }
            : { type: 'thinking', content: p.delta, format: 'summary' });
        } else if (method === 'item/started' || method === 'item/completed') {
          const item = p.item;
          const done = method === 'item/completed';
          if (!item) return;
          if (item.type === 'agentMessage' || item.type === 'reasoning') {
            if (!done) return;
            if (item.type === 'agentMessage') {
              const rest = item.text?.slice(streamed.get(item.id) ?? 0);
              if (rest) emit({ type: 'text', content: rest });
            } else if (!streamed.has(item.id) && item.summary?.length) {
              emit({ type: 'thinking', content: item.summary.join('\n'), format: 'summary' });
            }
            return;
          }
          const type = ({ commandExecution: 'command_execution', fileChange: 'file_change',
            mcpToolCall: 'mcp_tool_call', webSearch: 'web_search' } as Record<string, string>)[item.type];
          if (!type) return;
          const mapped = mapper({ type: done ? 'item.completed' : 'item.started', item: { ...item, type,
            aggregated_output: item.aggregatedOutput, exit_code: item.exitCode,
            changes: Array.isArray(item.changes) ? item.changes.map((c: { path: string; kind?: { type: string } }) =>
              ({ path: c.path, kind: c.kind?.type })) : undefined } });
          if (Array.isArray(mapped)) mapped.forEach(emit);
          else if (mapped) emit(mapped);
        }
      };
      // Once this request is written we must never fall back and send it again.
      void rpc.request('turn/start', { threadId, model, input: [{ type: 'text', text: prompt }] }, START_MS)
        .then(result => {
          const id = (result as { turn?: { id?: string } })?.turn?.id;
          if (!id || (turnId && turnId !== id)) reject(new Error('Codex 未确认本轮编号'));
          else bind(id);
        }, reject);
    }).finally(() => {
      if (steering) steering.submit = undefined;
      rpc.onNotification = null;
      rpc.onClose = null;
    });
  }
}

// A worker is exclusively leased from prepare through completion. Different
// sessions never share a process. Only checkpointed group turns can retain a thread.
export class CodexWorkerPool {
  private idle = new Map<string, Worker>();
  private active = new Set<Worker>();
  private disposed = false;

  // Opening a chat only starts the transport. No thread, tools or model request
  // until the user actually sends a message with its final settings.
  prewarm(binary: string, ctx: SendContext) {
    if (this.disposed) return;
    const cwd = ctx.cwd || process.cwd();
    const key = runtimeKey(binary, ctx, cwd, false);
    const existing = this.idle.get(key);
    if (existing) {
      existing.timer?.refresh();
      this.idle.delete(key);
      this.idle.set(key, existing);
      return;
    }
    if (this.idle.size >= MAX_IDLE || [...this.active].some(w => w.key === key)) return;
    const worker = new Worker(key, binary, cwd, false);
    this.release(worker);
    void worker.ready.catch(() => {
      if (this.idle.get(key) === worker) this.idle.delete(key);
      worker.close();
    });
  }

  private release(worker: Worker) {
    if (this.disposed || worker.rpc.isClosed || worker.child.killed) return worker.close();
    this.idle.get(worker.key)?.close();
    const remove = () => {
      if (this.idle.get(worker.key) === worker) this.idle.delete(worker.key);
      worker.close();
    };
    worker.rpc.onClose = remove;
    worker.timer = setTimeout(remove, worker.loaded ? CONTINUATION_IDLE_MS : IDLE_MS);
    worker.timer.unref();
    this.idle.set(worker.key, worker);
    if (this.idle.size > MAX_IDLE) {
      const first = this.idle.values().next().value!;
      this.idle.delete(first.key);
      first.close();
    }
  }

  async run(binary: string, ctx: SendContext, prompt: string, signal: AbortSignal, emit: Emit) {
    const cwd = ctx.cwd || process.cwd();
    const light = ctx.chatKind === 'group' && !!ctx.textOnlyRequest;
    let worker: Worker | undefined;
    let dispatched = false;
    let reusable = false;
    try {
      signal.throwIfAborted();
      if (this.disposed) throw new Error('Codex adapter disposed');
      const key = runtimeKey(binary, ctx, cwd, light);
      // Changing tool profiles must not leave another live copy of this thread
      // behind. Otherwise switching back can silently lose the intervening turn.
      if (ctx.groupMember && ctx.resumeToken) {
        for (const [otherKey, other] of this.idle) {
          if (otherKey !== key && other.loaded?.id === ctx.resumeToken) {
            this.idle.delete(otherKey);
            other.close();
          }
        }
      }
      worker = this.idle.get(key);
      this.idle.delete(key);
      const reused = !!worker;
      worker ??= new Worker(key, binary, cwd, light);
      clearTimeout(worker.timer);
      worker.rpc.onClose = null;
      this.active.add(worker);
      signal.addEventListener('abort', worker.close, { once: true });
      const start = Date.now();
      const retained = worker.loaded;
      const thread = await worker.prepare(ctx, cwd);
      signal.throwIfAborted();
      console.log('[Codex] runtime=%s setupMs=%d thread=%s', reused ? 'warm' : 'cold', Date.now() - start,
        retained && retained === worker.loaded ? 'loaded' : ctx.resumeToken ? 'resumed' : 'new');
      emit({ type: 'init', sessionId: ctx.sessionId, source: 'native', model: thread.model, resumeToken: thread.id });
      dispatched = true;
      const completed = await worker.turn(thread.id, prompt, emit, ctx.groupMember ? thread.model : undefined, ctx.steering);
      reusable = true;
      const rpc = worker.rpc;
      if (!worker.loaded) {
        // Codex rejects thread/sample on ephemeral threads. Keep them ephemeral.
        void rpc.request('thread/unsubscribe', { threadId: thread.id }, 5000).catch(() => {});
      } else if (ctx.promptSuggestion) {
        ctx.promptSuggestion.sample = (...args) => sampleLoadedCodex(rpc, thread.id, completed.turnId, ...args);
      }
      return completed;
    } catch (err) {
      if (dispatched || signal.aborted || this.disposed) throw err;
      console.warn('[Codex] app-server unavailable before submission, using SDK');
      return undefined;
    } finally {
      if (worker) {
        signal.removeEventListener('abort', worker.close);
        this.active.delete(worker);
        if (reusable) this.release(worker);
        else worker.close();
      }
    }
  }

  dispose() {
    this.disposed = true;
    for (const worker of [...this.idle.values(), ...this.active]) worker.close();
    this.idle.clear();
    this.active.clear();
  }
}
