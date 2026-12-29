import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentEvent, SendContext } from '../types.js';
import { requestWindow, type CallMeter } from '../../../shared/chat-meter.js';
import type { ClabMcpServerSpec } from '../../assistant-control.js';
import { branchBusy, branchDelta, branchNote } from '../codex-branch.js';
import { codexSandboxFor } from '../permissions.js';
import { createCodexLineageMapper } from '../definitions.js';
import { JsonRpcStdio } from './acp.js';
import { CodexImages } from './codex-images.js';
import { codexClient, sampleCodex, sampleLoadedCodex } from '../codex-prompt-sample.js';

const IDLE_MS = 120_000;
// Loaded threads hold Codex's exclusive writer. Keep the short follow-up /
// suggestion window, but don't block another client for minutes while idle.
const CONTINUATION_IDLE_MS = 15_000;
const MAX_IDLE = 2;
const START_MS = 25_000;
type Emit = (event: AgentEvent) => void;
type Usage = { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
type Start = { thread: { id: string; forkedFromId?: string; ephemeral?: boolean }; cwd?: string;
  approvalPolicy: string; model: string; sandbox: { type: string } };
type Completed = { usage?: Usage; turnId: string; meter?: CallMeter };

// Only a refusal to open this exact thread can trigger recovery. Never infer a
// conflict from a timeout, a generic lock error, or model/tool output.
export function codexWriterConflict(error: unknown, id: string, transport: 'rpc' | 'exec') {
  if (!(error instanceof Error) || !/^[\w-]{1,128}$/.test(id)) return false;
  const reason = 'thread ' + id + ' already has an active writer';
  if (transport === 'rpc') return (error as { code?: number }).code === -32600 &&
    error.message.endsWith(': ' + reason);
  return error.message.startsWith('Codex Exec exited with code ') &&
    error.message.includes('failed to initialize thread persistence: thread-store conflict: ' + reason);
}

export const codexBusyNote = '原 Codex 会话正在使用，已在新会话中根据 Clab 聊天记录继续。';

class WriterBusy extends Error {}
class BranchBusy extends Error {}

// Fork only persisted, completed history. Pinning the turn also excludes any
// concurrent input that arrives between listing the turns and opening the fork.
async function forkCompleted(rpc: JsonRpcStdio, threadId: string, params: { cwd: string }) {
  const { data } = await rpc.request('thread/turns/list', { threadId, sortDirection: 'desc', limit: 16 },
    5000) as { data: { id: string; status: string }[] };
  const lastTurnId = data.find(t => t.status === 'completed')?.id;
  if (!lastTurnId) throw new Error('No completed turn to fork');
  const branch = await rpc.request('thread/fork', { ...params, threadId, lastTurnId, excludeTurns: true }, START_MS) as Start;
  if (!branch.thread?.id || branch.thread.id === threadId || branch.thread.forkedFromId !== threadId ||
      branch.thread.ephemeral !== false || !branch.cwd || path.relative(params.cwd, branch.cwd)) {
    throw new Error('Codex fork identity mismatch');
  }
  return { branch, lastTurnId };
}

// Tool profiles need separate processes, but can resume the same group thread.
const textFlags = ['-c', 'mcp_servers={}', '--disable', 'apps', '--disable', 'plugins',
  '--enable', 'omit_skill_descriptions', '-c', 'web_search="disabled"'];

// Only variable names go into the CLI config. The caller token is scoped
// to this session and passed to the one-turn process via its environment.
export function codexMcpConfig(mcp: ClabMcpServerSpec) {
  return [
    'mcp_servers.clab.command=' + JSON.stringify(mcp.command),
    'mcp_servers.clab.args=' + JSON.stringify(mcp.args),
    'mcp_servers.clab.env_vars=' + JSON.stringify(Object.keys(mcp.secretEnv)),
    ...Object.entries(mcp.env).map(([key, value]) => 'mcp_servers.clab.env.' + key + '=' + JSON.stringify(value)),
  ];
}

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
  loaded?: { id: string; model: string; options: string; parent?: string };
  constructor(readonly key: string, binary: string, cwd: string, light: boolean, mcp?: ClabMcpServerSpec) {
    const flags = mcp ? codexMcpConfig(mcp).flatMap(value => ['-c', value]) : light ? textFlags : [];
    this.child = spawn(binary, [...flags, 'app-server'], {
      cwd, windowsHide: true, env: mcp ? { ...process.env, ...mcp.secretEnv } : undefined,
    });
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
    const sandbox = codexSandboxFor(ctx.permissionMode) ?? (ctx.noProviderFallback ? 'read-only' : undefined);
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
    const id = ctx.resumeToken;
    let result: Start;
    let forked: string | undefined;
    try {
      result = (id
        ? await this.rpc.request('thread/resume', { ...params, threadId: id, excludeTurns: true }, START_MS)
        : await this.rpc.request('thread/start', params, START_MS)) as Start;
    } catch (error) {
      if (!id || !codexWriterConflict(error, id, 'rpc') || ctx.requireNativeResume ||
          !(ctx.groupMember || ctx.directSession)) throw error;
      if (ctx.codexSync?.link?.branch === id || ctx.codexSync?.legacyFirst?.()) throw new BranchBusy(branchBusy);
      try {
        const fork = await forkCompleted(this.rpc, id, params);
        result = fork.branch;
        forked = fork.lastTurnId;
      } catch {
        throw new WriterBusy();
      }
    }
    const expectedSandbox = sandbox && { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite',
      'danger-full-access': 'dangerFullAccess' }[sandbox];
    if (!result?.thread?.id || (id && !forked && result.thread.id !== id) ||
        result.approvalPolicy !== 'never' || (expectedSandbox && result.sandbox?.type !== expectedSandbox) ||
        (model && result.model !== model)) {
      if (forked) throw new WriterBusy();
      throw new Error('Codex thread options unavailable');
    }
    if (forked && id && ctx.codexSync) {
      ctx.codexSync.link = { branch: result.thread.id, source: id, inbound: forked };
    }
    const prepared = { id: result.thread.id, model: result.model, options, parent: result.thread.forkedFromId };
    if (ctx.chatKind === 'direct' || ctx.groupMember) this.loaded = prepared;
    return prepared;
  }

  async turn(threadId: string, prompt: string, emit: Emit, model?: string, steering?: SendContext['steering']): Promise<Completed> {
    const rpc = this.rpc;
    const mapper = createCodexLineageMapper('Codex');
    const streamed = new Map<string, number>();
    const images = new CodexImages();
    let usage: Usage | undefined;
    const meter: CallMeter = {};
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
    const completed = await new Promise<Completed>((resolve, reject) => {
      rpc.onClose = () => reject(new Error('Codex 进程在回复完成前退出'));
      rpc.onNotification = ({ method, params }) => {
        const p = params as Record<string, any>;
        if (!p || p.threadId !== threadId) return;
        const id = p.turnId ?? p.turn?.id;
        if (method === 'turn/started') bind(id);
        if (!turnId || (id && id !== turnId)) return;
        if (method === 'turn/completed') {
          if (p.turn.status === 'completed') resolve({ usage, turnId, meter: meter.window || meter.compacted ? meter : undefined });
          else reject(new Error(p.turn.error?.message || failure || 'Codex 未完成本轮回复'));
        } else if (method === 'error' && !p.willRetry) {
          failure = p.error?.message;
        } else if (method === 'thread/tokenUsage/updated') {
          // A resumed thread's total also includes earlier turns. Native per-turn
          // receipts take precedence, otherwise report the last call only.
          usage = p.tokenUsage?.last;
          meter.window = requestWindow(usage?.inputTokens, p.tokenUsage?.modelContextWindow);
        } else if (method === 'thread/compacted' || (method === 'item/completed' && p.item?.type === 'contextCompaction')) {
          meter.compacted = true;
          delete meter.window;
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
          if (done && item.type === 'imageGeneration') images.collect(item);
          const type = ({ commandExecution: 'command_execution', fileChange: 'file_change', imageGeneration: 'image_generation',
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
    await images.deliver(emit);
    return completed;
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
      if (!existing.loaded) existing.timer?.refresh();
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

  async run(binary: string, ctx: SendContext, prompt: string, signal: AbortSignal, emit: Emit, mcp?: ClabMcpServerSpec) {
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
      if ((ctx.groupMember || ctx.directSession) && ctx.resumeToken) {
        for (const [otherKey, other] of this.idle) {
          if ((mcp || otherKey !== key) && other.loaded?.id === ctx.resumeToken) {
            this.idle.delete(otherKey);
            other.close();
          }
        }
      }
      if (!mcp) {
        worker = this.idle.get(key);
        this.idle.delete(key);
      }
      const reused = !!worker;
      worker ??= new Worker(key, binary, cwd, light, mcp);
      clearTimeout(worker.timer);
      worker.rpc.onClose = null;
      this.active.add(worker);
      signal.addEventListener('abort', worker.close, { once: true });
      const start = Date.now();
      const retained = worker.loaded;
      const thread = await worker.prepare(ctx, cwd);
      signal.throwIfAborted();
      const forked = ctx.resumeToken && thread.id !== ctx.resumeToken;
      console.log('[Codex] runtime=%s setupMs=%d thread=%s', reused ? 'warm' : 'cold', Date.now() - start,
        forked ? 'forked' : retained && retained === worker.loaded ? 'loaded' : ctx.resumeToken ? 'resumed' : 'new');
      let delta: Awaited<ReturnType<typeof branchDelta>>;
      let skipped = false;
      const sync = ctx.codexSync;
      if (!forked && sync && ctx.resumeToken === thread.id && (thread.parent || sync.link)) {
        try {
          if (!thread.parent) throw Error('Missing fork parent');
          delta = await branchDelta(worker.rpc, sync, thread.id, thread.parent, cwd);
        } catch { skipped = true; }
        signal.throwIfAborted();
      }
      emit({ type: 'init', sessionId: ctx.sessionId, source: 'native', model: thread.model, resumeToken: thread.id });
      if (forked) emit({ type: 'note', level: 'info', text: branchNote });
      if (skipped) emit({ type: 'note', level: 'warn', text: '未能核对原 Codex 会话的新增记录。本轮继续使用已有分支，保留上次同步位置。' });
      if (delta?.count) {
        prompt = delta.prefix + prompt;
        emit({ type: 'note', level: 'info', text: '已补入原 Codex 会话的 ' + delta.count + ' 轮新问答。' +
          (delta.more ? '其余记录将在后续提问时分批补入。' : '') });
      }
      dispatched = true;
      const completed = await worker.turn(thread.id, prompt, emit, ctx.groupMember ? thread.model : undefined, ctx.steering);
      if (delta && sync?.link) sync.link.inbound = delta.inbound;
      reusable = !mcp;
      const rpc = worker.rpc;
      if (!worker.loaded) {
        // Codex rejects thread/sample on ephemeral threads. Keep them ephemeral.
        void rpc.request('thread/unsubscribe', { threadId: thread.id }, 5000).catch(() => {});
      } else if (ctx.promptSuggestion) {
        ctx.promptSuggestion.sample = mcp
          ? (...args) => sampleCodex(binary, cwd, thread.id, completed.turnId, ...args)
          : (...args) => sampleLoadedCodex(rpc, thread.id, completed.turnId, ...args);
      }
      // Release the native writer before a suggestion or the next turn
      // opens the same thread in another process.
      if (mcp && worker.loaded) {
        await rpc.request('thread/unsubscribe', { threadId: thread.id }, 5000).catch(() => {});
      }
      return completed;
    } catch (err) {
      if (dispatched || signal.aborted || this.disposed || err instanceof BranchBusy) throw err;
      if (err instanceof WriterBusy) return 'writer-busy' as const;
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
