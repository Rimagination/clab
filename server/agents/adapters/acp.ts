/**
 * ACP 适配器：接入实现了 Agent Client Protocol 的 Agent（目前是 Hermes）。
 *
 * ACP 是 stdio 上的换行分隔 JSON-RPC 2.0。实测确认的交互序列：
 *
 *   client → initialize      { protocolVersion, clientCapabilities, clientInfo }
 *   agent  ← { agentCapabilities, agentInfo, authMethods }
 *   client → session/new     { cwd, mcpServers }
 *   agent  ← { sessionId, models: { availableModels } }
 *   client → session/prompt  { sessionId, prompt: [{ type:'text', text }] }
 *   agent  ← session/update × N   （流式：agent_message_chunk / agent_thought_chunk /
 *                                   tool_call / tool_call_update / usage_update）
 *   agent  ← { stopReason, usage }
 *
 * 与 CLI 适配器的根本区别：CLI 是「一问一答起进程」，ACP 是「长驻进程 + 多会话」，
 * 所以这里维护一个常驻子进程和一张 sessionId 映射表。
 */

import { ACTIVE_TURN_HARD_CAP_MS, MODEL_IDLE_TIMEOUT_MS } from '../../../shared/timing.js';
import { activeRuntime } from '../runtimeFiles.js';
import { nativeWindow, type WindowReading } from '../../../shared/chat-meter.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { AsyncQueue, linkAbort } from '../channel.js';
import { loadPrefs } from '../../preferences.js';
import {
  findAgentExecutable,
  resolveAnyLaunchTarget,
  isUnresolvedShim,
  isIdeLauncher,
  killProcessTree,
} from '../probe.js';
import type { AgentDefinition } from '../definitions.js';
import { kbMcpServerSpec, KB_MCP_SERVER_NAME, webReadServerSpec } from '../../kb/tool.js';
import { clabMcpServerSpec } from '../../assistant-control.js';
import { CLAB_MCP_SERVER_NAME, isClabMcpToolTitle } from '../../../shared/assistant-control.js';
import type {
  AgentDescriptor,
  AgentEvent,
  AgentProvider,
  AgentStatus,
  PermissionDecision,
  SendContext,
} from '../types.js';
import { withoutNativeSession } from '../types.js';
import { decideAcpToolAccess, singleUseOption, toolApprovalMode } from '../toolPolicy.js';
import { evaluateToolCall } from '../permission-gate.js';
import { commandOf, type FileAccess } from '../file-access.js';
import { fileApproval, type FileApproval } from '../file-grants.js';
import { currentPermissionRules } from '../../permission-rules.js';
// 「该 Agent 永久」的落库查询（2026-11-12 变体 A）：命中即在弹卡前自动放行
import { hasAgentGrant } from '../../permission-grants.js';
import { appendFailureAdvice, classifyFailure, recoveryHintFor } from '../recovery.js';
import { dataDirPath } from '../../paths.js';
import { resolveVendorComponentBinary } from '../vendorComponents.js';
import { WEB_READ_TOOL } from '../../web-read.js';
import { prepareReadOnly, readOnlyPrompt } from '../antigravity-readonly.js';
import { nativeRestrictions } from '../native-modes.js';
import { checkDesktopWriters, reserveDesktopThread } from '../antigravity-desktop-thread.js';
import { desktopInstallations as findDesktops } from '../desktopInstallations.js';
import { ANTIGRAVITY_GOOGLE_CONNECTION_ERROR, agentNetworkEnv, googleLoginUnreachable, loadAgentProxySettings } from '../agentNetwork.js';
import { supportsAgentProxy, type AgentProxySettings } from '../../../shared/agent-proxy.js';
import { withAnswerLanguage } from '../../answer-language.js';
import type { ScenarioTool } from '../../../shared/scenarios.js';
import {
  normalizePermissionOptions,
  behaviorOfKind,
  type PermissionOption,
} from '../../../shared/permissions.js';
import {
  acpBillingMetadata,
  parseAcpModelConfigOptions,
  parseModelRouteValue,
  routeKey,
  routeLabel,
  routeToValue,
  type AcpConfigOptionLike,
  type ModelRoute,
} from '../../../shared/model-route.js';
import { applyModelRoute, resolveModelRoute } from '../../model-route-resolution.js';
import { modelRoutesForAgent } from '../../modelRoutes.js';
import { createHash } from 'node:crypto';
import { boundProvider, providerForTurn, dshProviderPatch, fallbackProvider, sharedModelOptions, sharedModelValue } from '../../shared-providers.js';
import type { ReasoningConfig } from '../modelCatalog.js';

/**
 * 从 ACP 归一化后的选项里挑一个回给服务端。
 *
 * 为什么单独抽成纯函数：选择规则是这一段里最容易悄悄出错的地方 ——
 * 早先的实现在 allow 时「找不到 allow 就退回第一个选项」，而 ACP 的
 * 选项顺序由服务端决定，第一个很可能是 reject。用户点了允许，工具却被
 * 拒了，日志里看不出来。现在找不到就返回 null，调用方回 cancelled。
 */
export function selectAcpOption(
  options: readonly PermissionOption[],
  decision: { behavior: 'allow' | 'deny'; optionId?: string }
): PermissionOption | null {
  if (decision.optionId) {
    const exact = options.find(o => o.id === decision.optionId);
    if (exact) return exact;
  }
  const want = decision.behavior;
  return options.find(o => behaviorOfKind(o.kind) === want) ?? null;
}

interface AcpModelOption {
  modelId: string;
  name: string;
  providerName?: string;
  description?: string;
  multiplier?: string;
  reasoning?: ReasoningConfig;
}

const THOUGHT_LABELS: Record<string, string> = {
  off: '关闭', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大',
};

/** Only accept discrete controls explicitly advertised by this ACP runtime. */
export function reportedEffort(configs: readonly AcpConfigOptionLike[]) {
  const control = configs.find(option => /^(?:reasoning[-_]?effort|thought[-_]?level|thinking[-_]?level|effort)$/i.test(option?.id ?? ''));
  if (!control?.id || !Array.isArray(control.options)) return;
  const levels = control.options.flatMap(item => typeof item?.value === 'string' && item.value
    ? [{ value: item.value, label: item.name || THOUGHT_LABELS[item.value] || item.value }] : []);
  if (!levels.length || typeof control.currentValue !== 'string' || !levels.some(l => l.value === control.currentValue)) return;
  return { id: control.id, levels, defaultLevel: control.currentValue, applied: control.currentValue };
}

function acpReasoningForModels(
  models: AcpModelOption[],
  available: unknown,
  configs: readonly AcpConfigOptionLike[],
  modelConfigId: string,
  thoughtConfigId: string,
  preferredModel: string | undefined,
  preferredEffort: string | undefined,
): AcpModelOption[] {
  const selectedModel = configs.find(config => config?.id === modelConfigId)?.currentValue;
  const thought = configs.find(config => config?.id === thoughtConfigId);
  const reported = Array.isArray(available) ? available.filter(isAcpModelOption) : [];
  return models.map(model => {
    const values = model.modelId === selectedModel && Array.isArray(thought?.options)
      ? thought.options.map(option => option?.value).filter(value => typeof value === 'string')
      : Object.keys(THOUGHT_LABELS).filter(level =>
        reported.some(option => option.modelId === `${model.modelId}-${level}`));
    if (values.length === 0) return model;
    const levels = [...new Set(values)].map(value => ({ value, label: THOUGHT_LABELS[value] ?? value }));
    const declaredDefault = model.modelId === preferredModel ? preferredEffort : undefined;
    return {
      ...model,
      reasoning: { levels, ...(declaredDefault && values.includes(declaredDefault) ? { defaultLevel: declaredDefault } : {}) },
    };
  });
}

/** ACP 上报的模型条目只认 modelId；name 缺失时退回 id，不凭空编展示名。 */
function isAcpModelOption(value: unknown): value is AcpModelOption {
  return !!value && typeof value === 'object'
    && typeof (value as { modelId?: unknown }).modelId === 'string'
    && !!(value as { modelId: string }).modelId.trim();
}

/** 只传递名称，用于本地图标匹配。原始模型 ID、鉴权和路由不变。 */
function reportedProvider(item: AcpModelOption & { providerId?: unknown; _meta?: unknown }) {
  const meta = item._meta as { providerName?: unknown; providerId?: unknown } | null;
  for (const label of [item.providerName, item.providerId, meta?.providerName, meta?.providerId]) {
    if (typeof label === 'string' && /^[\p{L}\p{N} ._-]{1,64}$/u.test(label) && label.trim()) {
      return { providerName: label.trim() };
    }
  }
  return {};
}

/** 把统一路由转成旧模型清单形状：modelId 用可逆编码，provider 不会在下发时丢。 */
export function acpModelOptionsFromRoutes(routes: readonly ModelRoute[]): AcpModelOption[] {
  return routes.map(route => ({
    modelId: routeToValue(route),
    name: routeLabel(route),
    ...acpBillingMetadata(route),
    ...(route.description ? { description: route.description } : {}),
  }));
}

/**
 * 合并两种发现来源：ACP 的 `models.availableModels`（Hermes 原有路径）优先，
 * DSH 的 `configOptions[model]` 补充在后面。按 modelId 去重，不覆盖前者的名字。
 */
export function mergeAcpModelOptions(
  reported: unknown,
  routes: readonly ModelRoute[]
): AcpModelOption[] {
  const out: AcpModelOption[] = Array.isArray(reported)
    ? reported.filter(isAcpModelOption).map(item => ({
        modelId: item.modelId,
        name: typeof item.name === 'string' && item.name ? item.name : item.modelId,
        ...reportedProvider(item),
        ...acpBillingMetadata(item),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      }))
    : [];
  const seen = new Map(out.map(item => [item.modelId, item]));
  for (const item of acpModelOptionsFromRoutes(routes)) {
    const existing = seen.get(item.modelId);
    if (existing) {
      if (item.multiplier) existing.multiplier ??= item.multiplier;
      continue;
    }
    seen.set(item.modelId, item);
    out.push(item);
  }
  return out;
}

/** ACP 现场发现 + 用户登记可能撞同一条路由；按 provider/model 去重，先发现的优先。 */
export function dedupeModelRoutes(routes: readonly ModelRoute[]): ModelRoute[] {
  const seen = new Set<string>();
  const out: ModelRoute[] = [];
  for (const route of routes) {
    const key = routeKey(route);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(route);
  }
  return out;
}

/** ACP 协议版本，实测 Hermes 接受 1 */
const PROTOCOL_VERSION = 1;
const INIT_TIMEOUT = 60_000;
/**
 * 单个 RPC 请求的默认超时：90 秒（产品默认值）。
 *
 * 为什么要短：实测事故里 hermes-acp 骑在用户常驻 gateway 上，session/new
 * 确定性挂起 —— 更长的默认会让「上百秒级无反馈卡顿」变成干等。90 秒让
 * 挂死变成可感知的快速失败；已有的超时自愈逻辑（杀树重建、重试一次）原样保留。
 *
 * 可用两种方式覆盖（闸门仍通过 options / `CLAB_ACP_REQUEST_TIMEOUT_MS`
 * 注入 ~1.5s 测真超时路径，别让测试真等 90 秒）：
 *   1. 构造参数 `new AcpAdapter(def, { requestTimeoutMs: 1500 })`（优先）；
 *   2. 环境变量 `CLAB_ACP_REQUEST_TIMEOUT_MS`（闸门 / 诊断用，不用改调用方）。
 * 非法值（非数字 / ≤0）一律回落默认 —— 配置错了不能把超时变成「永不超时」。
 */
const DEFAULT_REQUEST_TIMEOUT = 90 * 1000;
const REQUEST_TIMEOUT_ENV = 'CLAB_ACP_REQUEST_TIMEOUT_MS';

/**
 * 超时自愈耗尽后的用户文案。
 *
 * 实测事故（3 次）：hermes-acp 骑在用户常驻的 Hermes gateway 上，gateway 在
 * session.create 路径确定性挂起（永不回复；默认 90 秒后超时）。适配器现在会在第一次超时后
 * 自动杀树重建并重试一次；第二次仍超时才报错 —— 文案必须短、可执行、不甩锅，
 * 并且诚实说明「已经自动重启过」，引导用户做唯一剩下的那步动作。
 */
/**
 * P5：整轮会话超时且重试耗尽的诚实文案。两处修正：
 *   1. **带阶段**（initialize / session/new / prompt）——用户与支持方分得清
 *      「桥坏了」还是「gateway 忙」；
 *   2. **不写死 Hermes**——适配器是通用的，gemini / opencode 切 ACP 后
 *      同一份文案必须说它们的名字。
 */
function sessionTimeoutExhausted(name: string, method: string): string {
  return (
    `${name} 会话无响应（${method} 阶段超时，其 gateway 可能已挂起）。` +
    `已自动重启连接并重试仍失败——请重启 ${name} 桌面端后重试。`
  );
}

/**
 * P5：session/new 的重试预算（次）。与 initialize 的 retryBudget 分开：
 * gateway 瞬时忙时，第二拍常能过——实测一次「Reconnecting」后恢复的案例，
 * 1 次重试不够，2 次覆盖绝大多数瞬态（最坏等待 = 3 × 90s 请求超时）。
 */
const SESSION_NEW_RETRY_BUDGET = 2;

export interface AcpAdapterOptions {
  /**
   * 单个 RPC 请求的超时毫秒数。缺省读环境变量 `CLAB_ACP_REQUEST_TIMEOUT_MS`，
   * 再缺省 90 秒（产品默认值）。
   */
  requestTimeoutMs?: number;
  /** 单独覆盖等待模型返回进度的时间，不延长连接或创建会话的等待。 */
  promptIdleTimeoutMs?: number;
  /** initialize 握手超时毫秒数。缺省 60s。 */
  initTimeoutMs?: number;
  /**
   * session/prompt 的绝对上限：即使持续收到 session/update 也最多等这么久。
   * 与 RPC 空闲窗口独立。定时任务等调用方仍可通过 signal 提前结束。
   * 防止「活动续期」被一个不停产出却永不结束的轮次变成永不超时。
   */
  promptHardCapMs?: number;
}

/**
 * 一次「有产出但总时长触顶」的 prompt 超时。
 *
 * 与 AcpRequestTimeoutError（= 静默无活动，快速失败）分开：
 * 用户要看的是「这一轮一直在干活，只是太久，请拆任务」，而不是同一句干巴巴的超时。
 */
export class AcpPromptHardCapError extends Error {
  constructor(public readonly minutes: number) {
    super(`ACP 请求超时：session/prompt（已持续产出 ${minutes} 分钟达到单轮上限，请拆分任务）`);
    this.name = 'AcpPromptHardCapError';
  }
}

const ACP_WORK_IDLE_FACTOR = 3;

function resolveTimeoutMs(optionValue: number | undefined, fallback: number): number {
  if (typeof optionValue === 'number' && Number.isFinite(optionValue) && optionValue > 0) {
    return optionValue;
  }
  const raw = process.env[REQUEST_TIMEOUT_ENV];
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

/**
 * 请求超时专用错误。自愈逻辑靠 `instanceof` 区分「超时」（可自愈）与
 * 「进程退出 / 协议错误」（走各自的既有路径），不能靠解析错误字符串。
 */
class AcpRpcError extends Error {
  constructor(readonly code: number | undefined, message: string) {
    super(`ACP 错误 ${code ?? ''}: ${message}`);
  }
}

export class AcpRequestTimeoutError extends Error {
  constructor(method: string, message = `ACP 请求超时：${method}`) {
    super(message);
    this.name = 'AcpRequestTimeoutError';
  }
}

class AcpPromptCancelledError extends Error {}

type Json = Record<string, unknown>;

class AgentProxyPendingError extends Error {}

type PromptActivity =
  | { type: 'thinking' | 'reply' | 'progress' }
  | { type: 'tool'; id: string; running: boolean };

/** 极简 JSON-RPC 2.0 stdio 客户端（换行分隔，非 LSP 的 Content-Length 分帧） */
interface PendingRequest {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
  sessionId?: string;
  /** 活动续期：有产出就把窗口往后推，但总时长受 hardDeadline 限制 */
  renew?: {
    windowMs: number;
    workWindowMs?: number;
    hardDeadline: number;
    startedAt: number;
    activityCount: number;
    thinking?: boolean;
    runningTools?: Set<string>;
    waitingForPermission?: boolean;
  };
}

export class JsonRpcStdio {
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buf = '';
  private closed = false;

  /** 服务端主动发来的请求（需要回包，如 session/request_permission） */
  onRequest: ((msg: Json) => void) | null = null;
  /** 服务端主动发来的通知（如 session/update） */
  onNotification: ((msg: Json) => void) | null = null;
  onClose: ((code: number | null) => void) | null = null;
  /**
   * 进程 stderr 的尾部读取器（由适配器注入）。
   *
   * 为什么必须挂在请求层：进程死亡时，正在飞的请求是被**这里**拒绝的，
   * 而调用方拿到的那条 message 会一路显示给用户。不带上 stderr，用户就只
   * 看到「ACP 进程已退出（code=1）」——真因（如 Hermes 的 install state
   * 不可写、Python traceback）全被吞掉，支持方无从判断。
   */
  stderrTail: (() => string) | null = null;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    // 取消请求可能正好撞上子进程退出；连接的 close 回调负责结束在飞请求。
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: string) => this.feed(chunk));
    child.on('close', code => {
      this.closed = true;
      const tail = this.stderrTail?.().trim() ?? '';
      const err = new Error(
        `ACP 进程已退出（code=${code}）${tail ? `：${tail.slice(-800)}` : ''}`
      );
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      this.onClose?.(code);
    });
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: Json;
      try {
        msg = JSON.parse(line) as Json;
      } catch {
        continue; // 非 JSON 行（个别库会把日志混进 stdout）
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Json): void {
    // 响应包
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const e = msg.error as { message?: string; code?: number };
        p.reject(new AcpRpcError(e.code, e.message ?? '未知'));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    // 服务端 → 客户端的请求（有 id，需要回包）
    if (msg.method && msg.id !== undefined) {
      this.onRequest?.(msg);
      return;
    }
    // 通知（无 id）
    if (msg.method) this.onNotification?.(msg);
  }

  private expire(id: number, hitHardDeadline = false, work?: 'thinking' | 'tool'): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (hitHardDeadline && p.renew) {
      p.reject(new AcpPromptHardCapError(Math.max(1, Math.round((Date.now() - p.renew.startedAt) / 60_000))));
      return;
    }
    const detail = work === 'thinking' ? '模型推理' : work === 'tool' ? '工具执行' : undefined;
    p.reject(new AcpRequestTimeoutError(p.method, detail
      ? `${detail}长时间未回传进度，已超时停止。继续时可复用已保存的工具结果和文件（session/prompt）。`
      : undefined));
  }

  /**
   * @param renew 活动续期配置。仅 session/prompt 传——它要等整轮跑完，
   *   中途的 session/update 证明 agent 还活着，不能按「静默挂死」掐断。
   *   其余 RPC（initialize / session/new / set_config_option）保持一次性窗口。
   */
  request(
    method: string,
    params: Json,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT,
    renew?: { windowMs: number; hardCapMs: number; workWindowMs?: number; previous?: PendingRequest['renew'] }
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('ACP 进程未运行'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setTimeout(() => this.expire(id, !!renew && renew.hardCapMs <= timeoutMs),
        renew ? Math.min(timeoutMs, renew.hardCapMs) : timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve, reject, timer, method,
        sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
        ...(renew ? {
          renew: {
            windowMs: renew.windowMs,
            workWindowMs: renew.workWindowMs,
            hardDeadline: startedAt + renew.hardCapMs,
            startedAt,
            activityCount: 0,
            ...renew.previous,
          },
        } : {}),
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  /**
   * 记录一条「这一轮还活着」的活动，重置所有可续期请求的空闲窗口。
   *
   * 按会话续期。等待用户审批时沿用单轮硬上限，收到答复后恢复空闲计时。
   *
   * @returns 实际被续期的请求数（0 = 没有可续期的在飞请求）
   */
  noteActivity(method: string, sessionId: string, waitingForPermission?: boolean, activity?: PromptActivity): number {
    let touched = 0;
    const now = Date.now();
    for (const [id, p] of this.pending) {
      const renew = p.renew;
      if (!renew || p.method !== method || p.sessionId !== sessionId || now >= renew.hardDeadline) continue;
      if (waitingForPermission !== undefined) renew.waitingForPermission = waitingForPermission;
      if (activity?.type === 'thinking' || activity?.type === 'reply') {
        renew.thinking = activity.type === 'thinking';
      } else if (activity?.type === 'tool') {
        if (activity.running) {
          const tools = (renew.runningTools ??= new Set());
          if (!tools.has(activity.id)) renew.thinking = false;
          tools.add(activity.id);
        } else {
          renew.runningTools?.delete(activity.id);
        }
      }
      clearTimeout(p.timer);
      renew.activityCount++;
      const phase = renew.thinking ? 'thinking' : renew.runningTools?.size ? 'tool' : undefined;
      const work = renew.workWindowMs ? phase : undefined;
      const remaining = renew.hardDeadline - now;
      const idleWindow = work ? renew.workWindowMs ?? renew.windowMs : renew.windowMs;
      // Long-running tools (including delegated agents) need no stdout heartbeat.
      // The last tool_result starts a fresh model window; the hard deadline never moves.
      const window = renew.waitingForPermission || renew.runningTools?.size ? remaining : idleWindow;
      p.timer = setTimeout(() => this.expire(id, remaining <= window, work), Math.min(remaining, window));
      p.timer.unref?.();
      touched++;
    }
    return touched;
  }

  /** Cancel a single numbered request without interrupting other work on the transport. */
  async requestCancellable(method: string, params: Json, timeoutMs: number, signal: AbortSignal, cancelMethod: string) {
    signal.throwIfAborted();
    const requestId = this.nextId;
    const result = this.request(method, params, timeoutMs);
    const cancel = () => {
      const request = this.pending.get(requestId);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(requestId);
      void this.request(cancelMethod, { requestId }, 5000).catch(() => {});
      request.reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try { return await result; }
    finally { signal.removeEventListener('abort', cancel); }
  }

  cancelPrompt(sessionId: string, timedOut = false): void {
    let cancelled = timedOut;
    for (const [id, p] of this.pending) {
      if (p.method !== 'session/prompt' || p.sessionId !== sessionId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      cancelled = true;
      p.reject(new AcpPromptCancelledError());
    }
    if (cancelled) this.notify('session/cancel', { sessionId });
  }

  activePrompt(sessionId: string) {
    for (const p of this.pending.values()) {
      if (p.method === 'session/prompt' && p.sessionId === sessionId) return p.renew;
    }
  }

  /** 供闸门读取：当前在飞 prompt 被续期的次数（0 = 从未活动续期）。 */
  activityCount(method: string): number {
    for (const p of this.pending.values()) {
      if (p.renew && p.method === method) return p.renew.activityCount;
    }
    return 0;
  }

  notify(method: string, params: Json): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: unknown, result: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: unknown, code: number, message: string): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(obj: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
      /* 进程已死，忽略 */
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get hasPendingRequests(): boolean {
    return this.pending.size > 0;
  }
}

// agy acknowledges a steer by completing the previous RPC. Output, tools,
// permissions and the deadline still belong to the same logical turn.
async function runAgyPrompt(first: Promise<unknown>, send: (text: string) => Promise<unknown> | undefined,
  steering: NonNullable<SendContext['steering']>, ackMs: number) {
  type Handoff = { prompt: Promise<unknown>; accept(result?: 'unavailable'): void; reject(error: unknown): void };
  let pending: Handoff | undefined;
  let current = first;
  steering.submit = text => new Promise<void | 'unavailable'>((resolve, reject) => {
    if (pending) return resolve('unavailable');
    const prompt = send(text);
    if (!prompt) return resolve('unavailable');
    // An uncertain receipt must not cancel tools or resend the message.
    const timer = setTimeout(() => reject(Error('等待引导回执超时')), ackMs);
    timer.unref?.();
    pending = {
      prompt,
      accept(result) { clearTimeout(timer); resolve(result); },
      reject(error) { clearTimeout(timer); reject(error); },
    };
    void prompt.catch(error => {
      if (pending?.prompt !== prompt) return;
      // Busy / refused before the handoff: keep listening to the original RPC.
      if (error instanceof AcpRpcError) {
        pending.accept('unavailable');
        pending = undefined;
      } else pending.reject(error);
    });
  });
  try {
    for (;;) {
      const result = await current;
      if (!pending) return result;
      current = pending.prompt;
      pending.accept();
      pending = undefined;
    }
  } catch (error) {
    pending?.reject(error);
    throw error;
  } finally {
    steering.submit = undefined;
  }
}

export function resolveAcpBin(def: AgentDefinition): string | null {
  const installed = activeRuntime(def.descriptor.id);
  if (installed) return installed.binary;
  const component = def.acp?.managedComponent;
  const managed = component && resolveVendorComponentBinary(component);
  if (managed) return managed;
  return findAgentExecutable(def, def.descriptor.command || 'hermes-acp');
}

export class AcpAdapter implements AgentProvider {
  readonly descriptor: AgentDescriptor;

  private readonly def: AgentDefinition;
  private status: AgentStatus | null = null;

  /** 常驻 ACP 进程 */
  private child: ChildProcessWithoutNullStreams | null = null;
  private rpc: JsonRpcStdio | null = null;
  private starting: Promise<JsonRpcStdio> | null = null;
  private readonly antigravityEnvs = new WeakMap<JsonRpcStdio, NodeJS.ProcessEnv>();
  private readonly antigravityNetworkChecks = new WeakMap<JsonRpcStdio, Promise<boolean>>();
  private proxySignature?: string;
  private sendsInProgress = 0;
  private desktopTurn?: { sessionId: string; adapter: AcpAdapter };
  private desktopLease?: Awaited<ReturnType<typeof reserveDesktopThread>>;
  /** Antigravity 的只读轮次用单独的进程，配置不同，不能与普通轮次共用 */
  private readOnlyAdapter?: AcpAdapter;
  private readOnly = false;
  /** 名称带随机段，用户自己的同名 MCP 不会被当成 Clab 的网页工具放行。 */
  private readonly webServer = `clab-web-${randomUUID().slice(0, 8)}`;

  /** 本应用的会话 ID → ACP 的 sessionId */
  private acpSessions = new Map<string, { id: string; historySearchTool: boolean; clabTools: boolean; defaultModel?: string; effort?: ReturnType<typeof reportedEffort> }>();
  /** ACP sessionId → 当前正在消费的事件队列 */
  private streams = new Map<string, AsyncQueue<AgentEvent>>();
  private readonly windows = new WeakMap<AsyncQueue<AgentEvent>, WindowReading>();
  private suggestionSources = new Map<string, NonNullable<SendContext['promptSuggestion']>>();
  /**
   * ACP sessionId → 该轮对话的工具权限。
   *
   * 权限请求是**服务端主动发来**的（`session/request_permission`），
   * 那时手里只有 acpSessionId，拿不到当初的 SendContext，
   * 所以必须在这里按会话存一份，否则白名单在 ACP 上无从判断。
   */
  private turnPermissions = new Map<string, Pick<SendContext, 'sessionId' | 'permissionMode' | 'liveApproval' | 'fileAccess'> & {
    allowedTools?: ScenarioTool[]; cwd?: string; clabTools: boolean;
  }>();
  /** 待答复的权限请求：requestId → { rpcId, acpSessionId, options } */
  private pendingPerms = new Map<
    string,
    { rpcId: unknown; sessionId: string; options: PermissionOption[];
      /** 文件范围审批：展示的是 Clab 的选项，回给客户端的只能是它的单次选项 */
      file?: FileApproval; once?: { allow: PermissionOption; reject?: PermissionOption } }
  >();
  private agentInfo: { name?: string; version?: string } | null = null;
  private readonly resumable = new WeakSet<JsonRpcStdio>();
  private readonly loadable = new WeakSet<JsonRpcStdio>();
  private readonly listable = new WeakSet<JsonRpcStdio>();
  private readonly closeable = new WeakSet<JsonRpcStdio>();
  private readonly replaying = new Map<string, (update: Json) => void>();
  private readonly steerable = new WeakSet<JsonRpcStdio>();
  /** session/new 返回的模型清单，供前端选择（Hermes availableModels + DSH configOptions） */
  private models: AcpModelOption[] = [];
  /** 从 ACP configOptions 发现的统一路由，供后续 set_config_option / 路由校验使用 */
  private modelRoutes: ModelRoute[] = [];
  private currentModel?: string;
  private discovery?: Promise<void>;
  private discoveredAt = 0;
  private dshProvider = undefined as ReturnType<typeof providerForTurn>;
  private dshConfiguration?: string;

  /** 单个 RPC 请求的超时（可注入；默认 90 秒 = 产品默认值） */
  private readonly requestTimeoutMs: number;
  private readonly promptIdleTimeoutMs: number;
  /** initialize 握手超时（可注入；默认 60s） */
  private readonly initTimeoutMs: number;
  /** session/prompt 的绝对上限（活动续期也越不过这道墙） */
  private readonly promptHardCapMs: number;
  /**
   * 超时自愈的重试预算：硬编码 1 —— 第一次超时杀树重建再试一次，
   * 第二次仍超时就把诚实文案交给用户。
   *
   * 为什么不做成配置项：这个数字一旦可调，「无限重试把用户拖死」就会
   * 回来（旧实现没有自愈，挂死进程让每次重试都拖满一个默认超时窗口，
   * 现产品默认 90 秒）。预算锁死在适配器内部，闸门反向探针会临时改它
   * 来验证预算行为。
   */
  private retryBudget = 1;

  constructor(def: AgentDefinition, private readonly options: AcpAdapterOptions = {}) {
    this.def = def;
    this.descriptor = def.descriptor;
    this.requestTimeoutMs = resolveTimeoutMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT);
    this.promptIdleTimeoutMs = resolveTimeoutMs(
      options.promptIdleTimeoutMs ?? options.requestTimeoutMs,
      MODEL_IDLE_TIMEOUT_MS,
    );
    this.initTimeoutMs = resolveTimeoutMs(options.initTimeoutMs, INIT_TIMEOUT);
    this.promptHardCapMs =
      typeof options.promptHardCapMs === 'number' &&
      Number.isFinite(options.promptHardCapMs) &&
      options.promptHardCapMs > 0
        ? options.promptHardCapMs
        : ACTIVE_TURN_HARD_CAP_MS;
  }

  get availableModels() {
    return this.models;
  }

  get defaultModel() { return this.currentModel; }

  /** 外部改了配置时，仅回收空闲的探测进程。已打开的原生会话继续留在原进程。 */
  prepareExternalDiscovery(): boolean {
    if (this.sendsInProgress || this.desktopTurn || this.discovery || this.streams.size ||
        this.pendingPerms.size || this.rpc?.hasPendingRequests || (this.starting && !this.rpc)) return false;
    if (!this.acpSessions.size && this.rpc) this.destroyConnection();
    this.readOnlyAdapter?.prepareExternalDiscovery();
    this.discoveredAt = 0;
    this.models = [];
    this.modelRoutes = [];
    this.currentModel = undefined;
    return true;
  }

  private idleTimer?: ReturnType<typeof setTimeout>;

  // A roster scan or an opened chat must not keep every installed CLI alive.
  // Never discard a thread, a pending permission, or an RPC used by another turn.
  private releaseUnusedLater(rpc: JsonRpcStdio): void {
    if (rpc !== this.rpc) return;
    clearTimeout(this.idleTimer);
    if (this.acpSessions.size) return;
    this.idleTimer = setTimeout(() => {
      if (rpc !== this.rpc || this.acpSessions.size) return;
      if (this.sendsInProgress || this.desktopTurn || this.discovery || this.streams.size ||
          this.pendingPerms.size || rpc.hasPendingRequests) return this.releaseUnusedLater(rpc);
      this.destroyConnection();
    }, 120_000);
    this.idleTimer.unref?.();
  }

  prewarm(ctx: SendContext): void {
    // Share initialize with the first send. Never create, load or prompt a thread here.
    if (this.sendsInProgress || this.desktopTurn || ctx.signal?.aborted) return;
    void this.ensureRpc().then(rpc => this.releaseUnusedLater(rpc)).catch(() => {});
  }

  async discoverModels(force = false): Promise<void> {
    if (!resolveAcpBin(this.def)) return;
    const rpc = await this.ensureRpc();
    this.releaseUnusedLater(rpc);
    if (!force && Date.now() - this.discoveredAt < (this.models.length ? 300_000 : 15_000)) return;
    this.discovery ??= this.checkSession(rpc).finally(() => {
      this.discoveredAt = Date.now();
      this.discovery = undefined;
    });
    await this.discovery;
  }

  /** 原始路由（含 providerId / 凭据引用），比 availableModels 的字符串更能表达来源 */
  get availableRoutes() {
    return this.modelRoutes;
  }

  // ============= 进程管理 =============

  /** 启动 ACP 进程并完成 initialize（幂等；initialize 超时自愈：杀树重建后重试一次） */
  private ensureRpc(sending = false): Promise<JsonRpcStdio> {
    if (this.descriptor.id === 'deepseek-harness') {
      const provider = boundProvider(this.descriptor.id) ?? fallbackProvider(this.descriptor.id);
      const signature = provider && createHash('sha256').update(JSON.stringify(provider)).digest('hex');
      if (signature !== this.dshConfiguration) {
        if ((this.starting && !this.rpc) || this.rpc?.hasPendingRequests || this.streams.size || this.discovery) {
          return Promise.reject(new Error('DeepSeek Harness 正在执行任务，结束后即可使用更新的模型配置。'));
        }
        this.destroyConnection();
        this.dshConfiguration = signature;
        this.dshProvider = provider;
        this.models = [];
        this.modelRoutes = [];
        this.currentModel = undefined;
        this.discoveredAt = 0;
      }
    }
    let proxy: AgentProxySettings | undefined;
    if (supportsAgentProxy(this.descriptor.id)) {
      proxy = loadAgentProxySettings(this.descriptor.id);
      const signature = JSON.stringify(proxy.mode === 'custom' ? proxy : proxy.mode);
      if (signature !== this.proxySignature) {
        if ((this.starting && !this.rpc) || (this.rpc &&
          (this.sendsInProgress > Number(sending) || this.rpc.hasPendingRequests || this.streams.size || this.discovery))) {
          return Promise.reject(new AgentProxyPendingError(`${this.descriptor.name} 正在处理请求，结束后即可使用新的网络代理。`));
        }
        this.destroyConnection();
        this.proxySignature = signature;
      }
    }
    if (this.rpc && !this.rpc.isClosed) return Promise.resolve(this.rpc);
    if (this.starting) return this.starting;

    this.starting = this.startRpcWithRetry(proxy);

    // 失败后允许重试
    this.starting.catch(() => {
      this.starting = null;
      this.rpc = null;
    });

    return this.starting;
  }

  /**
   * 带自愈预算的启动：initialize 超时 → 杀树重建再试一次（预算 1）。
   *
   * 实测事故里 gateway 挂起同样会卡死 initialize（hermes-acp 起来后
   * 第一句握手就骑在 gateway 上），所以自愈必须覆盖这里，而不只是
   * session/new。第二次仍超时，报 SESSION_TIMEOUT_EXHAUSTED_MESSAGE。
   * 预算耗尽时的非超时错误（如进程秒退）原样上抛，走「进程退出」文案。
   */
  private async startRpcWithRetry(proxy?: AgentProxySettings): Promise<JsonRpcStdio> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.startRpcOnce(proxy);
      } catch (err) {
        if (!(err instanceof AcpRequestTimeoutError)) throw err;
        if (attempt >= this.retryBudget) {
          throw attempt > 0
            ? new AcpRequestTimeoutError('initialize', sessionTimeoutExhausted(this.descriptor.name, 'initialize'))
            : err; // 预算为 0：没重建过，诚实报原始超时，不谎称「已重启」
        }
        console.error('[ACP] initialize 超时，自动重启连接并重试一次');
      }
    }
  }

  /** 单次「spawn + initialize」。失败时回收这次拉起的进程（超时挂死进程不回收 = 每次重试都再拖满超时）。 */
  private async startRpcOnce(proxy?: AgentProxySettings): Promise<JsonRpcStdio> {
    const binPath = resolveAcpBin(this.def);
    if (!binPath) throw new Error(`未找到 ${this.def.descriptor.command}`);

    const target = resolveAnyLaunchTarget(binPath);
    if (target.problem) throw new Error(target.problem);
    if (isUnresolvedShim(target, binPath)) {
      throw new Error('无法解析 ACP 启动垫片（不退回 shell 执行）');
    }
    // A119：IDE 启动器守卫。ACP 是长连接，接错目标不会「报错」而是
    // 拉起一个 IDE 窗口然后 stdin 永远等不到 initialize 应答 ——
    // 表现成握手超时，比 CLI 那边更难定位。见 isIdeLauncher()。
    if (isIdeLauncher(target)) {
      throw new Error(
        `${binPath} 是 IDE 的命令行入口，不是 ACP agent（它会拉起 IDE 窗口而不是走 stdio 协议）`
      );
    }

    // P4 预备：ACP 旗标（如 gemini 的 --acp）从定义表追加在启动垫片之后。
    // DSH：args 里可用 `{exeDir}` 引用已解析可执行文件所在目录 —— cli.js
    // 藏在 app.asar 内，路径随安装目录变，静态写死必漏。
    const exeDir = path.dirname(binPath);
    const standaloneDsh = this.descriptor.id === 'deepseek-harness' && path.parse(binPath).name.toLowerCase() === 'dsh';
    const acpArgs = standaloneDsh ? ['--profile', 'acp'] :
      (this.def.acp?.args ?? []).map(a => a.replace('{exeDir}', exeDir));
    if (this.desktopLease) acpArgs.push('--app-data-dir', 'antigravity');
    if (this.readOnly) acpArgs.push(...prepareReadOnly());
    // env 叠加次序：process.env → 启动垫片 env → 定义表 acp.env；
    // deleteEnv 最后剔除（DSH：NODE_OPTIONS 会干扰 exe-as-node 启动）。
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(target.env ?? {}),
      ...(standaloneDsh ? {} : this.def.acp?.env ?? {}),
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    };
    for (const key of this.def.acp?.deleteEnv ?? []) delete spawnEnv[key];
    const env = supportsAgentProxy(this.descriptor.id) ? await agentNetworkEnv(this.descriptor.id, spawnEnv, proxy) : spawnEnv;
    const overlay = this.dshProvider && dshProviderPatch(this.dshProvider);
    let child;
    try {
      child = spawn(target.command, [...target.prefixArgs, ...acpArgs, ...(overlay ? ['--patch', overlay.filename] : [])], {
        cwd: process.cwd(),
        // POSIX：detached 自成进程组，收口时组信号能连孙进程一起结束。
        detached: process.platform !== 'win32',
        env: overlay ? { ...env, ...overlay.env } : env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      overlay?.cleanup();
      throw error;
    }
    if (overlay) child.once('close', overlay.cleanup);
    this.child = child;

    // stderr 是 Hermes 的日志通道，仅保留尾部用于报错。
    // 必须挂在 onClose 之前声明：onClose 的报错文案要引用它。
    let errTail = '';
    child.stderr?.on('data', (d: string) => {
      errTail += d;
      if (errTail.length > 4000) errTail = errTail.slice(-4000);
    });
    child.on('error', () => { /* 由 onClose 统一处理 */ });

    const rpc = new JsonRpcStdio(child);
    if (this.descriptor.id === 'antigravity') this.antigravityEnvs.set(rpc, env);
    // 进程死亡时，在飞请求（initialize / session/new / prompt）的报错要带 stderr 尾部
    rpc.stderrTail = () => errTail;
    rpc.onNotification = msg => this.handleNotification(msg);
    rpc.onRequest = msg => this.handleServerRequest(msg);
    rpc.onClose = code => {
      // 只清理「还是当前连接」的进程：超时自愈会杀旧起新，旧进程的
      // close 事件迟到时绝不能把新连接打掉（否则重建被自己拆掉）。
      if (this.rpc !== rpc) return;
      this.rpc = null;
      this.child = null;
      this.starting = null;
      const tail = errTail.trim();
      // 进程死亡是异常结束，必须 fail 而不是 close：close 会把正在等的
      // 那轮当成「正常结束的空回复」（channel.ts 的 A108 注释）。
      // 退出码 + stderr 尾部一起给到，用户看到的不是静默空结束。
      const err = new Error(
        `ACP 进程已退出（code=${code}）${tail ? `：${tail.slice(-800)}` : ''}`
      );
      for (const [, q] of this.streams) q.fail(err);
      this.streams.clear();
      this.suggestionSources.clear();
      // 进程没了，会话映射与待答复的权限请求全部作废。
      // 留着它们，下次 send 会拿死 sessionId 去 prompt。
      this.acpSessions.clear();
      this.turnPermissions.clear();
      this.pendingPerms.clear();
    };

    try {
      const result = (await rpc.request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            ...(loadPrefs().promptSuggestionsEnabled !== false && { promptSuggestions: {} }),
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'clab', version: '0.1.0' },
        },
        this.initTimeoutMs
      )) as Json;

      this.agentInfo = (result.agentInfo as { name?: string; version?: string }) ?? null;
      // A resume capability does not imply support for Clab's stdio MCP mounts.
      const capabilities = result.agentCapabilities as { sessionCapabilities?: { resume?: unknown; list?: unknown; close?: unknown }; loadSession?: boolean } | undefined;
      if (this.def.acp?.resumeSessions || capabilities?.sessionCapabilities?.resume) this.resumable.add(rpc);
      if (capabilities?.loadSession === true) this.loadable.add(rpc);
      if (capabilities?.sessionCapabilities?.list) this.listable.add(rpc);
      if (capabilities?.sessionCapabilities?.close) this.closeable.add(rpc);
      const meta = result._meta as { steering?: { supported?: boolean } } | undefined;
      if (meta?.steering?.supported === true) this.steerable.add(rpc);
      this.rpc = rpc;
      return rpc;
    } catch (err) {
      // 握手失败：这次拉起的进程必须回收。旧实现只在 onClose 里清理，
      // 而「活着但挂死」的进程永远不会触发 onClose —— 于是它一直占着
      // this.child，下一次重试复用它，再拖满一个完整超时。
      this.rpc = null;
      this.child = null;
      killProcessTree(child.pid);
      throw err;
    }
  }

  /**
   * 超时自愈：杀整棵进程树 → 清空内部映射 → 重建连接。
   *
   * 「杀整棵树」用 taskkill /T（probe.ts 的 killProcessTree）：本机
   * hermes-acp 是 .EXE，它会再拉起 python 子进程 —— 只杀直接子进程会留
   * 下一棵挂死的进程树，继续占着 gateway 连接。
   *
   * 清空映射的口径与 dispose/onClose 一致：进程没了，acpSessions 里的
   * sessionId、正在消费的 streams、场景工具 allowlists、待答复的权限
   * 请求全部作废。留着它们，重建后 send 会拿死 sessionId 去 prompt。
   */
  private destroyConnection(): void {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.rpc = null;
    this.child = null;
    this.starting = null;
    killProcessTree(child?.pid);
    // 其他会话还在这个进程上的在飞轮次：立刻告诉它们连接没了，
    // 而不是让它们各自等到自己的超时。
    for (const [, q] of this.streams) {
      q.fail(new Error('ACP 连接已重置（请求超时后自动重启进程），请重试'));
    }
    this.streams.clear();
    this.acpSessions.clear();
    this.turnPermissions.clear();
    this.pendingPerms.clear();
  }

  /** 超时后的自动重建：旧连接作废 + 全新进程 + 重新 initialize。 */
  private async recoverRpc(): Promise<JsonRpcStdio> {
    this.destroyConnection();
    return await this.ensureRpc(true);
  }

  // ============= 服务端消息处理 =============

  private handleNotification(msg: Json): void {
    if (msg.method !== 'session/update') return;
    const params = msg.params as { sessionId?: string; update?: Json } | undefined;
    const sessionId = params?.sessionId;
    const update = params?.update;
    if (!sessionId || !update) return;
    const replay = this.replaying.get(sessionId);
    if (replay) return replay(update);

    if (update.sessionUpdate === 'prompt_suggestions_update') {
      const list = Array.isArray(update.suggestions) ? update.suggestions : [];
      // Only an entire plain-text prompt can be offered in this composer.
      const choice = list.find(item => Array.isArray(item?.prompt) && item.prompt.length === 1 &&
        item.prompt[0]?.type === 'text' && typeof item.prompt[0].text === 'string');
      this.suggestionSources.get(sessionId)?.publish(choice?.prompt[0].text ?? null);
      return;
    }
    const queue = this.streams.get(sessionId);
    if (!queue) return;

    // 只给当前会话的任务进度续期，额度、配置等通知不足以证明任务还在执行。
    if (update.sessionUpdate === 'usage_update') {
      const reading = nativeWindow(update.used, update.size);
      if (reading) this.windows.set(queue, reading);
      else this.windows.delete(queue);
    }
    const activity = promptActivity(update);
    if (activity) this.rpc?.noteActivity('session/prompt', sessionId, undefined, activity);

    const ev = mapUpdate(update);
    if (Array.isArray(ev)) ev.forEach(item => queue.push(item));
    else if (ev) queue.push(ev);
  }

  private handleServerRequest(msg: Json): void {
    const params = (msg.params ?? {}) as Json;

    if (msg.method === 'session/request_permission') {
      const acpSessionId = params.sessionId as string | undefined;
      const queue = acpSessionId ? this.streams.get(acpSessionId) : undefined;
      if (!queue || !acpSessionId) {
        this.rpc?.respond(msg.id, { outcome: { outcome: 'cancelled' } });
        return;
      }
      const permissions = this.turnPermissions.get(acpSessionId);
      this.rpc?.noteActivity('session/prompt', acpSessionId);
      const toolCall = (params.toolCall ?? {}) as Json;
      // P4：选项先归一化再使用。认不出的 kind 直接丢，不按 allow/deny 猜；
      // 归一化结果既用于回包选择，也原样发给前端渲染。
      const options = normalizePermissionOptions(params.options);

      // ---- P4-5 工具白名单：不满足就直接回 reject，不再打扰用户 ----
      //
      // 用 toolCall.kind（协议语义枚举）而不是 title（人话标题）来分类，
      // 见 toolPolicy.ts 的 ACP_KIND_CATEGORY。
      const title = String(toolCall.title ?? toolCall.kind ?? 'tool');
      // Names are for display only. Auto-replies must use an unambiguous,
      // protocol-declared single-use option, including for denials.
      const rawOptions = Array.isArray(params.options) ? params.options : [];
      const once = (kind: 'allow_once' | 'reject_once') => {
        const option = singleUseOption(options, kind);
        if (!option) return;
        const matching = rawOptions.filter(raw => (raw?.optionId ?? raw?.id) === option.id);
        if (matching.length === 1 && matching[0].kind === kind) return option;
      };
      const reply = (option?: PermissionOption) => this.rpc?.respond(msg.id, {
        outcome: option ? { outcome: 'selected', optionId: option.id } : { outcome: 'cancelled' },
      });
      const control = isClabMcpToolTitle(title);
      const raw = toolCall.rawInput as Json | undefined;
      const webRead = this.readOnly && raw?.ServerName === this.webServer && raw?.ToolName === WEB_READ_TOOL;
      const allowed = control ? permissions?.clabTools : decideAcpToolAccess(
        permissions?.allowedTools, webRead ? 'fetch' : toolCall.kind as string | undefined, title
      ).allowed;
      if (!allowed) {
        console.log(`[ACP] 工具被场景白名单拦截: ${title} (kind=${String(toolCall.kind ?? '未提供')})`);
        reply(once('reject_once'));
        return;
      }

      // ACP titles are free-form. Only apply an allow rule to a typed operation
      // with structured arguments. A matching denial always takes precedence.
      const input = (toolCall.rawInput ?? {}) as Record<string, unknown>;
      // 只读轮次不交给用户或已有授权放行。MCP 工具无法判断会不会写入，只留 Clab 自己的。
      // A third-party MCP request can also report kind 'read'. Only native
      // operations and the two read-only Clab servers belong in this process.
      const nativeRead = !input.ServerName && !input.ToolName && ['read', 'search', 'fetch'].includes(String(toolCall.kind));
      if (this.readOnly && !webRead && input.ServerName !== KB_MCP_SERVER_NAME && !nativeRead) {
        queue.push({ type: 'note', level: 'warn', text: `只读模式已拦截「${title}」。` });
        reply(once('reject_once'));
        return;
      }
      const file = typeof input.file_path === 'string' || typeof input.path === 'string';
      const canonical = webRead ? 'WebFetch' : toolCall.kind === 'execute' && typeof input.command === 'string' ? 'Bash'
        : file && toolCall.kind === 'edit' ? 'Edit'
        : file && toolCall.kind === 'read' ? 'Read' : undefined;
      const mode = permissions ? toolApprovalMode(permissions) : 'default';
      const locations = (Array.isArray(toolCall.locations) ? toolCall.locations : [])
        .map(location => (location as Json | null)?.path).filter((path): path is string => typeof path === 'string');
      const check = (toolName: string) => evaluateToolCall({
        toolName, input: webRead ? (input.Arguments ?? {}) as Record<string, unknown> : input, cwd: permissions?.cwd, rules: currentPermissionRules(),
        mode: control ? 'bypassPermissions' : mode, access: webRead ? undefined : ACP_FILE_ACCESS[String(toolCall.kind)], locations,
        attachments: permissions?.fileAccess?.attachments,
      });
      const verdict = check(canonical ?? title);
      const denied = verdict.decision === 'deny' || (canonical && canonical !== title && check(title).decision === 'deny');
      if (denied) {
        queue.push({ type: 'note', level: 'warn', text: `Clab 权限规则已拦截「${title}」。` });
        reply(once('reject_once'));
        return;
      }
      const allow = once('allow_once');
      // 文件范围要用户单独表态，针对整个工具的放行都不能代答。「本会话允许」由
      // Clab 记住，绝不替用户选客户端自己的长期授权。
      if (permissions && verdict.decision === 'ask' && verdict.files) {
        const file = fileApproval(permissions, this.descriptor.id, mode,
          { toolName: canonical ?? title, command: commandOf(input), cwd: permissions.cwd }, verdict.files);
        if (!allow) {
          queue.push({ type: 'note', level: 'warn',
            text: `${this.descriptor.name} 未提供明确的单次授权选项，已跳过「${title}」。${verdict.reason ?? ''}` });
          reply(once('reject_once'));
          return;
        }
        if (file.granted) {
          reply(allow);
          return;
        }
        const requestId = randomUUID();
        this.pendingPerms.set(requestId, { rpcId: msg.id, sessionId: acpSessionId, options: [...file.options], file,
          once: { allow, reject: once('reject_once') } });
        this.rpc?.noteActivity('session/prompt', acpSessionId, true);
        queue.push({
          type: 'permission_request',
          requestId,
          permissionMode: mode,
          toolUseId: toolCall.toolCallId as string | undefined,
          toolName: title,
          input: Object.keys(input).length || !locations.length ? input : { path: locations[0] },
          risk: verdict.risk,
          rule: verdict.rule,
          gate: verdict.files.kind,
          options: [...file.options],
        });
        return;
      }
      if (mode === 'bypassPermissions' || (mode === 'acceptEdits' && toolCall.kind === 'edit') || control ||
          (canonical && verdict.auto) || verdict.attachment || (webRead && verdict.decision === 'allow')) {
        if (allow) {
          reply(allow);
          return;
        }
        if (mode === 'bypassPermissions') {
          queue.push({ type: 'note', level: 'warn',
            text: `${this.descriptor.name} 未提供明确的单次授权选项，已跳过「${title}」。完全访问不会自动授予永久权限。` });
          reply(once('reject_once'));
          return;
        }
      }

      // Clab stores persistent grants itself. Never also change the client's policy.
      if (allow && hasAgentGrant(this.descriptor.id, title)) {
        queue.push({ type: 'note', level: 'info',
          text: `权限：已授权范围自动放行（${this.descriptor.id}：${title}）` });
        reply(allow);
        return;
      }

      const requestId = randomUUID();
      this.pendingPerms.set(requestId, { rpcId: msg.id, sessionId: acpSessionId, options });
      this.rpc?.noteActivity('session/prompt', acpSessionId, true);
      queue.push({
        type: 'permission_request',
        requestId,
        permissionMode: mode,
        toolUseId: toolCall.toolCallId as string | undefined,
        toolName: title,
        input,
        ...(options.length ? { options } : {}),
      });
      return;
    }

    // 我们声明了 fs / terminal 能力为 false，理论上不该收到这些请求；
    // 收到就明确回错，而不是静默挂起。
    if (msg.method === 'fs/read_text_file' || msg.method === 'fs/write_text_file') {
      this.rpc?.respondError(msg.id, -32601, '本客户端未启用文件系统能力');
      return;
    }
    if (msg.method === 'terminal/create' || String(msg.method).startsWith('terminal/')) {
      this.rpc?.respondError(msg.id, -32601, '本客户端未启用终端能力');
      return;
    }

    this.rpc?.respondError(msg.id, -32601, `未实现的方法：${msg.method}`);
  }

  private rememberModels(res: Json): void {
    const legacyModels = res.models as { availableModels?: unknown; currentModelId?: unknown } | undefined;
    const available = legacyModels?.availableModels;
    const config = res.configOptions ?? res.configurationOptions;
    const configs: readonly AcpConfigOptionLike[] = Array.isArray(config) ? config : [];
    const discovered = parseAcpModelConfigOptions(configs);
    const modelConfig = configs.find(option => option?.id === 'model' || option?.category === 'model');
    const selected = parseModelRouteValue(modelConfig?.currentValue);
    // Legacy ACP IDs are opaque, including slashes. Only configOptions use encoded routes.
    const currentId = typeof legacyModels?.currentModelId === 'string' ? legacyModels.currentModelId.trim() : '';
    // session/resume 可以只回会话 ID，不能清掉之前明确上报的模型。
    if (modelConfig || legacyModels) this.currentModel = selected ? routeToValue(selected) : currentId || undefined;
    const routes = dedupeModelRoutes([...discovered, ...modelRoutesForAgent(this.descriptor.id)]);
    if (routes.length > 0 || modelConfig) this.modelRoutes = routes;
    // Antigravity exposes the model and thought level separately in configOptions.
    // Its legacy availableModels lists combinations of the same two values.
    const sessionOptions = this.def.acp?.sessionOptions;
    const legacy = sessionOptions && discovered.length ? undefined : available;
    const merged = mergeAcpModelOptions(legacy, routes);
    const shared = this.dshProvider;
    const sharedIds = shared && new Set(sharedModelOptions(this.descriptor.id, shared).map(m => m.modelId));
    if (merged.length > 0 || modelConfig || Array.isArray(available)) this.models = sessionOptions
      ? acpReasoningForModels(merged, available, configs, sessionOptions.model, sessionOptions.reasoning,
          this.def.defaultModel, sessionOptions.defaultReasoning)
      : shared ? merged.map(model => sharedIds?.has(model.modelId)
          ? { ...model, providerName: shared.name } : model) : merged;
    const effort = !sessionOptions && reportedEffort(configs);
    if (effort) {
      const { levels, defaultLevel } = effort;
      this.models = this.models.map(model => ({ ...model, reasoning: { levels, defaultLevel } }));
    }
  }

  private async checkSession(rpc: JsonRpcStdio): Promise<void> {
    const cwd = path.join(dataDirPath, 'acp-probe', this.descriptor.id);
    fs.mkdirSync(cwd, { recursive: true });
    const timeout = Math.min(30_000, this.requestTimeoutMs);
    const result = await rpc.request('session/new', { cwd, mcpServers: [] }, timeout) as Json;
    if (typeof result?.sessionId !== 'string' || !result.sessionId) {
      throw new Error('ACP 未返回有效会话 ID');
    }
    try {
      this.rememberModels(result);
    } finally {
      await rpc.request('session/close', { sessionId: result.sessionId }, Math.min(5_000, timeout)).catch(() => undefined);
    }
  }

  private async explainSessionFailure(err: unknown, rpc?: JsonRpcStdio): Promise<string> {
    const message = (err as Error).message;
    const env = rpc && this.antigravityEnvs.get(rpc);
    // agy conflates silent login network failures with an absent login.
    if (!rpc || !env || !(err instanceof AcpRpcError) || err.code !== -32000 ||
      !/Authentication required/i.test(message)) return message;
    let check = this.antigravityNetworkChecks.get(rpc);
    if (!check) {
      check = googleLoginUnreachable(env).finally(() => this.antigravityNetworkChecks.delete(rpc));
      this.antigravityNetworkChecks.set(rpc, check);
    }
    return (await check) ? ANTIGRAVITY_GOOGLE_CONNECTION_ERROR : message;
  }

  private async setSessionOptions(rpc: JsonRpcStdio, sessionId: string, ctx: SendContext): Promise<string | undefined> {
    const options = this.def.acp?.sessionOptions;
    if (!options) return;
    const set = (configId: string, value: string) =>
      rpc.request('session/set_config_option', { sessionId, configId, value }, this.requestTimeoutMs);
    // The native plan mode asks for a plan file instead of an answer. The deny rules already keep it read-only.
    const mode = this.readOnly ? options.modes.default : options.modes[ctx.permissionMode ?? 'default'] ?? options.modes.default;
    if (mode) await set(options.mode, mode);

    const preferred = this.models.find(model => model.modelId === this.def.defaultModel)?.modelId;
    const requested = parseModelRouteValue(ctx.model)?.modelId ?? preferred;
    // 旧 CLI 会话可能保存了模型和推理档位组合后的名称。
    const legacy = requested?.match(/^(.*)-(low|medium|high|xhigh|max)$/);
    const legacyModel = legacy && this.models.some(model => model.modelId === legacy[1]) ? legacy : null;
    let configs: AcpConfigOptionLike[] | undefined;
    let model: string | undefined;
    if (requested) {
      const requestedModel = legacyModel?.[1] ?? requested;
      const response = await set(options.model, requestedModel) as Json;
      const returned = response.configOptions ?? response.configurationOptions;
      configs = Array.isArray(returned) && returned.length ? returned : undefined;
      const activeModel = configs?.find(config => config.id === options.model)?.currentValue;
      if (ctx.conversationOnly) {
        if (activeModel !== requestedModel) throw new Error(`Antigravity 未确认模型 ${requestedModel}`);
      }
      model = parseModelRouteValue(activeModel)?.modelId ?? requestedModel;
    }
    const reasoning = ctx.reasoningEffort || legacyModel?.[2] || (requested && requested === preferred ? options.defaultReasoning : undefined);
    if (reasoning && (!configs || configs.find(config => config.id === options.reasoning)?.options?.some(option => option.value === reasoning))) {
      await set(options.reasoning, reasoning);
    }
    return model;
  }

  private async openSession(rpc: JsonRpcStdio, params: Json, resumeToken?: string | null, load = false): Promise<Json> {
    if (this.desktopLease) {
      if (!resumeToken || !this.resumable.has(rpc) || !this.child?.pid) throw new Error('当前运行组件无法恢复桌面会话。');
      await this.desktopLease.beforeResume(this.child.pid);
    }
    if (resumeToken && (this.resumable.has(rpc) || load)) {
      // session/load replays prior updates. Register the live stream only after it completes.
      const method = this.resumable.has(rpc) ? 'session/resume' : 'session/load';
      const open = (name: string) => rpc.request(name, { ...params, sessionId: resumeToken }, this.requestTimeoutMs) as Promise<Json>;
      let resumed: Json;
      try { resumed = await open(method); }
      catch (err) {
        // Only an explicit "method not found" is safe to negotiate down.
        // Neither call submits a prompt. A timeout or a missing thread is final.
        if (method !== 'session/resume' || this.desktopLease || !(err instanceof AcpRpcError) || err.code !== -32601) throw err;
        this.resumable.delete(rpc);
        if (!load) throw err;
        resumed = await open('session/load');
      }
      if ((this.desktopLease || resumed?.sessionId) && resumed?.sessionId !== resumeToken) throw new Error('ACP 返回了不同的会话编号，已停止续接。');
      return { ...resumed, sessionId: resumeToken };
    }
    return await rpc.request('session/new', params, this.requestTimeoutMs) as Json;
  }

  // ============= 探测 =============

  async probe(): Promise<AgentStatus> {
    const probedAt = new Date().toISOString();
    const binPath = resolveAcpBin(this.def);
    const desktopInstallations = !binPath || this.descriptor.id === 'antigravity' ? findDesktops(this.descriptor.id) : [];
    const evidence = desktopInstallations.length ? { probedAt, desktopInstallations } : { probedAt };

    if (!binPath) {
      this.status = {
        ...evidence,
        availability: 'not-installed',
        installed: false,
        ...(desktopInstallations.length ? {
          message: '已检测到桌面应用，未找到 Clab 所需的 ' + this.descriptor.command + '。',
          statusSummary: '已检测到桌面应用',
          statusDetail: this.descriptor.installHint ?? recoveryHintFor(this.descriptor.id),
        } : {
          message: `未找到 \`${this.def.descriptor.command}\`。怎么恢复：${
            this.def.descriptor.installHint ?? recoveryHintFor(this.descriptor.id)
          }`,
        }),
      };
      return this.status;
    }

    // initialize 检查协议。声明 probeSession 的 Agent 还会创建并关闭一个临时会话，
    // 用于读取会话配置和区分运行时可达、缺少凭据这两种状态。
    let rpc: JsonRpcStdio | undefined;
    try {
      rpc = await this.ensureRpc();
      this.releaseUnusedLater(rpc);
      const checkedSession = Boolean(this.def.acp?.probeSession);
      if (checkedSession) await this.checkSession(rpc);
      this.status = {
        ...evidence,
        availability: 'ready',
        installed: true,
        binaryPath: binPath,
        version: this.agentInfo?.version,
        message: checkedSession ? 'ACP 连接及会话创建成功' : this.agentInfo?.version
          ? `ACP 握手成功（凭据未校验；会话创建未验证）：${this.agentInfo.name ?? 'agent'} v${this.agentInfo.version}`
          : 'ACP 握手成功（凭据未校验；会话创建未验证）',
        statusSummary: this.agentInfo?.version
          ? `ACP 握手成功：${this.agentInfo.name ?? 'agent'} v${this.agentInfo.version}`
          : 'ACP 握手成功',
        statusDetail: checkedSession ? '已通过 ACP 创建测试会话' : '凭据未校验；会话创建未验证',
      };
    } catch (err) {
      if (err instanceof AgentProxyPendingError && this.status) return this.status;
      const message = await this.explainSessionFailure(err, rpc);
      const failure = classifyFailure(message);
      const needsAuth = this.def.acp?.probeSession && failure === 'auth';
      const network = supportsAgentProxy(this.descriptor.id) && failure === 'network';
      const timedOut = err instanceof AcpRequestTimeoutError;
      if ((needsAuth || network) && this.rpc === rpc && !this.streams.size && !this.sendsInProgress &&
          !this.acpSessions.size && !this.pendingPerms.size) this.destroyConnection();
      this.status = {
        ...evidence,
        availability: needsAuth ? 'needs-auth' : network ? 'unreachable' : timedOut ? 'unknown' : 'needs-setup',
        installed: true,
        ...(timedOut ? { probeState: 'timeout' } : {}),
        binaryPath: binPath,
        version: this.agentInfo?.version,
        ...(network ? { statusSummary: '网络不通', statusDetail: message } : {}),
        ...(needsAuth && this.descriptor.id === 'muse-code' ? {
          statusSummary: '未登录', statusDetail: recoveryHintFor(this.descriptor.id),
        } : {}),
        message: network ? message : appendFailureAdvice(
          this.descriptor.id,
          `ACP 检查失败：${message}`
        ),
      };
    }
    return this.status;
  }

  // ============= 调用 =============

  canResumeLocal() {
    if (!this.rpc) return this.def.acp?.resumeSessions || undefined;
    return this.resumable.has(this.rpc) || this.loadable.has(this.rpc);
  }

  // Explicit send may negotiate with the selected host. No session/new or prompt.
  async checkLocalResume() {
    if (this.def.acp?.resumeSessions) return true;
    const rpc = await this.ensureRpc();
    this.releaseUnusedLater(rpc);
    return this.resumable.has(rpc) || this.loadable.has(rpc);
  }

  async *historyIndex(projects: readonly string[] = []) {
    // An unscoped list may mean "only the server's current directory".
    // Cursors belong to a single query. Never reuse them across workspaces.
    if (this.sendsInProgress || this.desktopTurn || !this.rpc && this.status?.availability !== 'ready') return;
    const rpc = await this.ensureRpc();
    this.releaseUnusedLater(rpc);
    if (!this.listable.has(rpc) || !this.canResumeLocal() || this.sendsInProgress) return;
    const emitted = new Set<string>();
    const deadline = Date.now() + 15000;
    let errors = 0;
    for (const cwd of [undefined, ...projects]) {
      const cursors = new Set<string>();
      let cursor: string | undefined;
      try {
        do {
          if (this.rpc !== rpc || this.sendsInProgress || this.desktopTurn) return;
          const remaining = deadline - Date.now();
          if (remaining < 100) throw new Error('历史列表读取超时');
          const args = { ...(cwd && {cwd}), ...(cursor && {cursor}) };
          const result = await rpc.request('session/list', args, Math.min(5000, remaining)) as Json;
          if (this.rpc !== rpc || !Array.isArray(result?.sessions)) return;
          for (const s of result.sessions) {
            if (typeof s?.sessionId !== 'string' || typeof s.cwd !== 'string' ||
                s.parentSessionId || s.archived || s.status === 'running' || emitted.has(s.sessionId)) continue;
            emitted.add(s.sessionId);
            const title = typeof s.title === 'string' && s.title.trim() || this.descriptor.name + ' · ' + s.sessionId.slice(-8);
            yield { id: s.sessionId, cwd: s.cwd, title, updated: Date.parse(s.updatedAt) || 0, replay: this.loadable.has(rpc) };
          }
          if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor)) break;
          cursor = result.nextCursor;
          cursors.add(cursor);
        } while (cursors.size < 100);
      } catch (err) {
        if (err instanceof AcpRpcError && err.code === -32601) {
          this.listable.delete(rpc);
          return;
        }
        // A failed workspace must not discard earlier pages or hide other projects.
        if (err instanceof AcpRequestTimeoutError || Date.now() + 100 >= deadline) throw err;
        if (cwd && err instanceof AcpRpcError && err.code === -32602) break;
        errors++;
      }
    }
    if (errors) throw new Error('部分项目的会话列表暂时无法读取');
  }

  async historyReplay(id: string, cwd: string) {
    const rpc = await this.ensureRpc();
    this.releaseUnusedLater(rpc);
    if (!this.loadable.has(rpc) && this.resumable.has(rpc)) return [];
    if (!this.loadable.has(rpc) || this.replaying.has(id) ||
        this.streams.has(id) || [...this.acpSessions.values()].some(s => s.id === id)) {
      throw new Error('请连接原助手，或等待原会话空闲后再读取。');
    }
    const rows: Array<{ role: 'user' | 'assistant'; text: string }> = [];
    let size = 0;
    this.replaying.set(id, update => {
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user'
        : update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : undefined;
      const part = update.content as Json | undefined;
      if (!role || part?.type !== 'text' || typeof part.text !== 'string') return;
      size += part.text.length;
      if (size > 16_000_000) return;
      const last = rows.at(-1);
      if (last?.role === role) last.text += part.text;
      else rows.push({ role, text: part.text });
    });
    try {
      // No session/prompt, live approval queue, tools or Clab MCP mounts.
      const result = await rpc.request('session/load', { sessionId: id, cwd, mcpServers: [] }, 15000) as Json;
      if (this.rpc !== rpc || (result?.sessionId && result.sessionId !== id) || size > 16_000_000) {
        throw new Error('无法完整核对这条原生会话。');
      }
      if (this.closeable.has(rpc)) {
        await rpc.request('session/close', {sessionId: id}, 5000).catch(() => undefined);
      }
      return rows;
    } finally {
      this.replaying.delete(id);
    }
  }

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    this.sendsInProgress++;
    try {
      if (this.descriptor.id === 'antigravity' && !this.readOnly && ctx.permissionMode === 'plan' &&
          !ctx.conversationOnly && !ctx.isolatedReview) yield* this.sendReadOnly(ctx);
      else if (ctx.antigravityDesktop) yield* this.sendDesktop(ctx);
      else yield* this.sendTurn(ctx);
    } finally {
      this.sendsInProgress--;
    }
  }

  private async *sendReadOnly(ctx: SendContext): AsyncIterable<AgentEvent> {
    if (ctx.antigravityDesktop) {
      yield { type: 'error', message: 'Antigravity 桌面会话不支持只读，本轮未调用。请切换权限或新建会话。' };
      return;
    }
    const adapter = this.readOnlyAdapter ??= new AcpAdapter(this.def, this.options);
    adapter.readOnly = true;
    try {
      // The roster can be stale. Trust only the version of the process that will run.
      await adapter.ensureRpc();
      if (!nativeRestrictions(this.descriptor.id, adapter.agentInfo?.version)) {
        adapter.dispose();
        yield { type: 'error', message: '只读需要 Antigravity CLI 1.6.6 或更高兼容版本，本轮未调用。' };
        return;
      }
    } catch (err) {
      yield { type: 'error', message: `无法以只读方式启动 Antigravity：${(err as Error).message}` };
      return;
    }
    yield* adapter.send({ ...ctx, prompt: `${await readOnlyPrompt(ctx.cwd, adapter.webServer)}\n\n${ctx.prompt}` });
  }

  // A desktop connection owns the shared desktop index for this turn only.
  // Never reuse the CLI process, its session cache or its MCP permissions.
  private async *sendDesktop(ctx: SendContext): AsyncIterable<AgentEvent> {
    if (!ctx.resumeToken || !this.def.acp || this.descriptor.id !== 'antigravity') {
      yield { type: 'error', message: '无法确认桌面会话编号，已停止续接。' };
      return;
    }
    const adapter = new AcpAdapter(this.def);
    let lease: Awaited<ReturnType<typeof reserveDesktopThread>> | undefined;
    let monitor: ReturnType<typeof setInterval> | undefined;
    let interrupted: Error | undefined;
    let done: AgentEvent | undefined;
    try {
      lease = await reserveDesktopThread(ctx.resumeToken, ctx.cwd || '');
      if (ctx.signal?.aborted) return;
      this.desktopTurn = { sessionId: ctx.sessionId, adapter };
      adapter.desktopLease = lease;
      adapter.retryBudget = 0;
      let checking = false;
      monitor = setInterval(async () => {
        const pid = adapter.child?.pid;
        if (!pid || checking || interrupted) return;
        checking = true;
        try { await checkDesktopWriters(pid); }
        catch (err) {
          if (this.desktopTurn?.adapter !== adapter) return;
          interrupted = err as Error;
          adapter.abort(ctx.sessionId);
          adapter.child?.stdin.end();
        } finally { checking = false; }
      }, 3000);
      for await (const event of adapter.sendTurn({ ...ctx, cwd: lease.workspace })) {
        if (interrupted) break;
        if (event.type === 'done') done = event;
        else yield event;
      }
    } catch (err) {
      interrupted ??= err as Error;
    } finally {
      clearInterval(monitor);
      try { await adapter.finishDesktopTurn(); }
      finally {
        if (this.desktopTurn?.adapter === adapter) this.desktopTurn = undefined;
        lease?.release();
      }
    }
    if (interrupted) yield { type: 'error', message: interrupted.message };
    else if (done) yield done;
  }

  private async finishDesktopTurn() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    // EOF lets agy flush the transcript and finish its SQLite transactions.
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => killProcessTree(child.pid), 5000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }

  private async *sendTurn(ctx: SendContext): AsyncIterable<AgentEvent> {
    const started = Date.now();
    const turnProvider = this.descriptor.id === 'deepseek-harness'
      ? providerForTurn(this.descriptor.id, ctx.sharedProviderFallbackId, ctx.model) : undefined;
    if (turnProvider) ctx = { ...ctx, model: sharedModelValue(this.descriptor.id, turnProvider) };

    let rpc: JsonRpcStdio;
    try {
      rpc = await this.ensureRpc(true);
    } catch (err) {
      yield { type: 'error', message: `无法连接 ACP Agent：${(err as Error).message}` };
      return;
    }
    if (turnProvider && this.dshProvider?.id !== turnProvider.id) {
      yield { type: 'error', message: '模型配置已变更，请重新选择模型后再试。' };
      return;
    }

    // 取得（或新建）ACP 会话
    const temporary = ctx.conversationOnly || (ctx.chatKind === 'group' && !ctx.groupMember);
    const cached = temporary ? undefined : this.acpSessions.get(ctx.sessionId);
    const managed = !!(ctx.groupMember || ctx.directSession);
    const canLoad = () => managed && this.loadable.has(rpc);
    const historySearchTool = !!(ctx.historySearchTool && !ctx.conversationOnly && this.def.acp?.resumeSessions);
    const clabSpec = !this.readOnly && ctx.clabTools && !ctx.conversationOnly && this.def.acp?.resumeSessions
      ? clabMcpServerSpec(ctx.sessionId)
      : undefined;
    const clabTools = Boolean(clabSpec);
    let acpSessionId = cached?.id;
    let effort = cached?.effort;
    let selectedModel: string | undefined;
    let resumeToken = ctx.resumeToken === undefined ? acpSessionId : ctx.resumeToken;
    const cwd = ctx.cwd || process.cwd();
    if (acpSessionId && (managed || ctx.chatKind === 'group' || this.resumable.has(rpc)) &&
        (resumeToken !== acpSessionId || historySearchTool !== cached?.historySearchTool || clabTools !== cached?.clabTools)) {
      this.acpSessions.delete(ctx.sessionId);
      await rpc.request('session/close', { sessionId: acpSessionId }, 5_000).catch(() => undefined);
      acpSessionId = undefined;
    }

    if (!acpSessionId) {
      // A176：ACP 的 stdio MCP 配置（env 必须是 [{name,value}] 数组）。
      // 会话 id 随进程环境注入，工具侧不接受调用方传 sessionId。
      // Clab MCP 令牌经 ACP JSON-RPC 的 env 数组只传给 MCP 子进程，不进 argv 也不写文件。
      const kbSpec = historySearchTool ? kbMcpServerSpec(ctx.sessionId, this.descriptor.id) : undefined;
      const webSpec = this.readOnly ? webReadServerSpec(this.antigravityEnvs.get(rpc)) : undefined;
      const mcpServers = [
        ...(webSpec ? [{
          name: this.webServer,
          command: webSpec.command,
          args: webSpec.args,
          env: Object.entries(webSpec.env).map(([name, value]) => ({ name, value })),
        }] : []),
        ...(kbSpec ? [{
          name: KB_MCP_SERVER_NAME,
          command: kbSpec.command,
          args: kbSpec.args,
          env: Object.entries(kbSpec.env).map(([name, value]) => ({ name, value })),
        }] : []),
        ...(clabSpec ? [{
          name: CLAB_MCP_SERVER_NAME,
          command: clabSpec.command,
          args: clabSpec.args,
          env: Object.entries({ ...clabSpec.env, ...clabSpec.secretEnv }).map(([name, value]) => ({ name, value })),
        }] : []),
      ];

      // 超时自愈循环：第一次超时 → 杀整棵进程树 + 清映射 + 重建连接，再试一次
      //（预算 retryBudget=1，防死循环）。第二次仍超时才把诚实文案交给用户，
      // 并把这次重建出来、确认挂死的进程也收掉 —— 不留挂死进程给下次重试复用。
      // 旧实现超时只是 reject：挂死进程原样留着，下一次重试复用它再拖满
      // 一个默认超时窗口（现产品默认 90 秒）—— 用户干等一轮超时才得到
      // 一句死板报错，而且越试越糟。
      for (let attempt = 0; ; attempt++) {
        try {
          // Some ACP hosts only support a live session. Once the connection
          // goes away, a new session must get the complete bounded transcript.
          if (managed && !this.desktopLease && !ctx.requireNativeResume && !ctx.localThread && resumeToken && !this.resumable.has(rpc) && !canLoad()) {
            ctx = withoutNativeSession(ctx);
            resumeToken = null;
          }
          if ((ctx.requireNativeResume || ctx.localThread) && (!resumeToken || (!this.resumable.has(rpc) && !canLoad()))) {
            throw new Error('当前助手无法续接原会话，已停止发送。');
          }
          const res = await this.openSession(rpc, { cwd, mcpServers }, resumeToken, canLoad());
          if (typeof res?.sessionId !== 'string' || !res.sessionId) throw new Error('ACP 未返回有效会话 ID');
          acpSessionId = res.sessionId;
          const options = res.configOptions ?? res.configurationOptions;
          // A successful resume can acknowledge the ID without re-sending the
          // model catalog. Keep the model/effort mappings from the handshake.
          if (!resumeToken || res.models || Array.isArray(options)) this.rememberModels(res);
          const reported = Array.isArray(options) && !this.def.acp?.sessionOptions ? reportedEffort(options) : undefined;
          effort = reported || (resumeToken ? cached?.effort : undefined);
          if (!temporary) this.acpSessions.set(ctx.sessionId, {
            effort,
            id: acpSessionId, historySearchTool, clabTools,
            defaultModel: resumeToken ? cached?.defaultModel : this.currentModel,
          });
          if (Array.isArray(options) && this.def.acp?.sessionOptions) {
            selectedModel = parseModelRouteValue(options.find(option => option?.id === this.def.acp?.sessionOptions?.model)?.currentValue)?.modelId;
          }
          break;
        } catch (err) {
          const timeout = err instanceof AcpRequestTimeoutError;
          if (managed && !ctx.requireNativeResume && !ctx.localThread && resumeToken && !timeout && !ctx.signal?.aborted && !this.desktopLease &&
              /unknown session|no such session|session.*(not found|expired|missing|does not exist)/i.test((err as Error).message)) {
            ctx = withoutNativeSession(ctx);
            resumeToken = null;
            continue;
          }
          if (this.desktopLease) {
            yield { type: 'error', message: '无法恢复 Antigravity 桌面会话，已保留原编号。' + (err as Error).message };
            return;
          }
          if (ctx.signal?.aborted) return;
          const shared = this.sendsInProgress > 1 || this.streams.size || this.discovery ||
            this.pendingPerms.size || rpc.hasPendingRequests || this.rpc !== rpc;
          if ((ctx.conversationOnly || shared) && timeout) {
            yield { type: 'error', message: `创建 ACP 会话失败：${(err as Error).message}` };
            return;
          }
          if (timeout && attempt < SESSION_NEW_RETRY_BUDGET) {
            console.error('[ACP] session/new 超时，自动重启连接（杀进程树）并重试');
            try {
              rpc = await this.recoverRpc();
            } catch (recoverErr) {
              yield {
                type: 'error',
                message: `无法连接 ACP Agent：${(recoverErr as Error).message}`,
              };
              return;
            }
            continue;
          }
          if (timeout && attempt > 0) {
            // 重试过的那次进程同样挂死：它上面不可能有别的会话（重建时
            // 映射已清空），收掉它，别把挂死状态留给下一次 send。
            this.destroyConnection();
            yield {
              type: 'error',
              message: sessionTimeoutExhausted(this.descriptor.name, 'session/new'),
            };
            return;
          }
          const message = await this.explainSessionFailure(err, rpc);
          if (message === ANTIGRAVITY_GOOGLE_CONNECTION_ERROR && this.rpc === rpc && this.streams.size === 0 && this.sendsInProgress === 1 && !this.pendingPerms.size && !rpc.hasPendingRequests) {
            this.destroyConnection();
          }
          yield {
            type: 'error',
            message: resumeToken && (this.resumable.has(rpc) || canLoad()) ? `续接 ACP 会话失败：${message}` : `创建 ACP 会话失败：${message}`,
          };
          return;
        }
      }
    }

    // 模型路由：只有带 provider 的路由才需要显式下发。老会话里的裸模型名
    // 继续交给 ACP Agent 自己决定（Hermes 的既有行为不变）。
    // 归属闸在这里是硬要求：没在本次 session/new 里发现的路由宁可报错，
    // 也不能让 ACP 悄悄用默认模型回一句「成功」。
    const closeConversation = () => {
      if (temporary) void rpc.request('session/close', { sessionId: acpSessionId }, 5_000).catch(() => undefined);
    };
    // A failed option change or cancellation must not orphan a newly created chat.
    if (ctx.groupMember && !resumeToken) {
      yield { type: 'init', sessionId: ctx.sessionId, resumeToken: acpSessionId, source: 'native',
        nativeResumeSupported: this.resumable.has(rpc) || canLoad() };
    }
    const restoreModel = ctx.groupMember?.restoreDefault && acpSessionId === cached?.id ? cached.defaultModel : undefined;
    const requestedRoute = parseModelRouteValue(ctx.model || restoreModel);
    if (this.def.acp?.sessionOptions) {
      try {
        selectedModel = await this.setSessionOptions(rpc, acpSessionId, ctx) ?? selectedModel;
      } catch (err) {
        closeConversation();
        yield { type: 'error', message: `配置 ACP 会话失败：${(err as Error).message}` };
        return;
      }
    } else if (requestedRoute?.providerId) {
      const resolved = resolveModelRoute(requestedRoute, {
        agentId: this.descriptor.id,
        availableRoutes: this.modelRoutes,
        supportedDialects: ['acp-config'],
      });
      if (!resolved.ok) {
        closeConversation();
        yield { type: 'error', message: `模型路由未生效：${resolved.message}` };
        return;
      }
      const application = applyModelRoute(resolved.route, 'acp-config');
      // 编译期收窄：applyModelRoute 对 acp-config 只会返回第一种形状。
      // 真出现别的方言就是接线接错了，宁可报错也不把未知参数发给 ACP。
      if (application.dialect !== 'acp-config') {
        closeConversation();
        yield { type: 'error', message: `模型路由方言错误：${application.dialect}` };
        return;
      }
      try {
        await rpc.request(
          application.method,
          { sessionId: acpSessionId, ...application.params },
          this.requestTimeoutMs
        );
      } catch (err) {
        closeConversation();
        yield { type: 'error', message: `切换模型失败：${(err as Error).message}` };
        return;
      }
    }

    if (!ctx.signal?.aborted && effort) {
      const value = ctx.reasoningEffort || effort.defaultLevel;
      if (value !== effort.applied && effort.levels.some(level => level.value === value)) {
        try {
          await rpc.request('session/set_config_option', { sessionId: acpSessionId, configId: effort.id, value }, this.requestTimeoutMs);
          effort.applied = value;
        } catch (err) {
          closeConversation();
          yield { type: 'error', message: `设置推理强度失败：${(err as Error).message}` };
          return;
        }
      }
    }

    if (ctx.signal?.aborted) {
      closeConversation();
      return;
    }
    const shared = turnProvider;
    const receipt = shared
      ? { source: 'shared' as const, providerName: shared.name, providerHost: new URL(shared.baseUrl).host, requestedModel: shared.model }
      : selectedModel ? { source: 'agent' as const, requestedModel: selectedModel } : undefined;
    yield {
      type: 'init',
      sessionId: ctx.sessionId,
      model: ctx.model,
      resumeToken: acpSessionId,
      nativeResumeSupported: this.resumable.has(rpc) || canLoad(),
      source: 'native',
      receipt,
    };

    if (ctx.signal?.aborted) {
      closeConversation();
      return;
    }
    const queue = new AsyncQueue<AgentEvent>();
    this.streams.set(acpSessionId, queue);
    this.turnPermissions.set(acpSessionId, {
      sessionId: ctx.sessionId,
      fileAccess: ctx.fileAccess,
      cwd: ctx.cwd,
      allowedTools: ctx.conversationOnly ? [] : ctx.allowedTools,
      permissionMode: ctx.conversationOnly ? 'default' : ctx.permissionMode,
      liveApproval: ctx.conversationOnly ? undefined : ctx.liveApproval,
      clabTools,
    });

    const acpSession = acpSessionId;
    this.suggestionSources.delete(acpSession);
    const source = ctx.promptSuggestion;
    if (source) {
      source.nativeMode = 'acp';
      if (shared) source.shared = shared;
      this.suggestionSources.set(acpSession, source);
      source.signal.addEventListener('abort', () => {
        if (this.suggestionSources.get(acpSession) === source) this.suggestionSources.delete(acpSession);
      }, { once: true });
    }
    const sendPrompt = (text: string, previous?: PendingRequest['renew']) => rpc.request(
      'session/prompt',
      {
        sessionId: acpSession,
        prompt: [{ type: 'text', text }],
      },
      this.promptIdleTimeoutMs,
      {
        windowMs: this.promptIdleTimeoutMs,
        hardCapMs: previous ? Math.max(1, previous.hardDeadline - Date.now()) : this.promptHardCapMs,
        workWindowMs: Math.max(this.promptIdleTimeoutMs, this.requestTimeoutMs * ACP_WORK_IDLE_FACTOR),
        previous,
      }
    );
    const first = sendPrompt(buildPrompt(ctx));
    let prompt = first;
    const steering = ctx.steering;
    if (steering) {
      const active = () => {
        const state = rpc.activePrompt(acpSession);
        if (!state || ctx.signal?.aborted || state.waitingForPermission || Date.now() >= state.hardDeadline) return;
        return state;
      };
      const [major, minor, patch] = (this.agentInfo?.version ?? '').split('.').map(Number);
      if (this.steerable.has(rpc)) {
        steering.submit = async text => {
          if (!active()) return 'unavailable';
          try {
            const receipt = await rpc.request('_session/steering', {
              sessionId: acpSession, prompt: [{ type: 'text', text }],
              _meta: { steering: { idleBehavior: 'promptRequired' } },
            }, this.requestTimeoutMs) as Json;
            if (receipt?.outcome === 'promptRequired') return 'unavailable';
            if (receipt?.outcome !== 'injected') throw Error('当前任务未确认引导');
          } catch (error) {
            if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602))
              return 'unavailable';
            throw error;
          }
        };
      } else if (this.descriptor.id === 'antigravity' &&
        (major > 1 || major === 1 && (minor > 5 || minor === 5 && patch >= 13))) {
        // Overlapping prompts are specific to agy, not an ACP v1 guarantee.
        prompt = runAgyPrompt(first, text => {
          const previous = active();
          if (!previous) return;
          const next = sendPrompt(text, previous);
          rpc.noteActivity('session/prompt', acpSession);
          return next;
        }, steering, this.requestTimeoutMs);
      }
    }
    const detachSteering = () => { if (steering?.submit) steering.submit = undefined; };
    // ACP 的中止方式是发 session/cancel 通知（linkAbort 会处理「信号已中止」）
    const unlinkAbort = linkAbort(ctx.signal, () => {
      detachSteering();
      rpc.cancelPrompt(acpSession);
      queue.close();
    });

    // prompt 的返回是「整轮结束」，流式内容走 session/update 通知
    void prompt
      .then(res => {
        detachSteering();
        const usage = (res as Json)?.usage as Json | undefined;
        queue.push({
          type: 'done',
          durationMs: Date.now() - started,
          meter: this.windows.has(queue) ? { window: this.windows.get(queue) } : undefined,
          // ACP 只给 token 数，不给钱 —— 放进 tokens，别塞进 cost
          tokens: typeof usage?.totalTokens === 'number' ? (usage.totalTokens as number) : undefined,
          outputTokens: typeof usage?.outputTokens === 'number' ? usage.outputTokens : undefined,
          tokenBreakdown: {
            input: typeof usage?.inputTokens === 'number' ? usage.inputTokens : undefined,
            generated: typeof usage?.outputTokens === 'number' ? usage.outputTokens : undefined,
            cachedInput: typeof usage?.cachedReadTokens === 'number' ? usage.cachedReadTokens : undefined,
          },
        });
        queue.close();
      })
      .catch(err => {
        detachSteering();
        if (err instanceof AcpPromptCancelledError) return;
        if (err instanceof AcpRequestTimeoutError || err instanceof AcpPromptHardCapError) {
          rpc.cancelPrompt(acpSession, true);
        } else if (rpc.activePrompt(acpSession)) {
          rpc.cancelPrompt(acpSession);
        }
        queue.push({ type: 'error', message: (err as Error).message });
        queue.push({ type: 'done', durationMs: Date.now() - started });
        queue.close();
      });

    try {
      for await (const ev of queue) yield ev;
    } finally {
      detachSteering();
      unlinkAbort();
      this.streams.delete(acpSessionId);
      this.turnPermissions.delete(acpSessionId);
      for (const [id, pending] of this.pendingPerms) {
        if (pending.sessionId !== acpSessionId) continue;
        this.pendingPerms.delete(id);
        rpc.respond(pending.rpcId, { outcome: { outcome: 'cancelled' } });
      }
      closeConversation();
    }
  }

  abort(sessionId: string): void {
    if (this.desktopTurn?.sessionId === sessionId) this.desktopTurn.adapter.abort(sessionId);
    this.readOnlyAdapter?.abort(sessionId);
    const acpSessionId = this.acpSessions.get(sessionId)?.id;
    if (acpSessionId && this.rpc) {
      this.rpc.cancelPrompt(acpSessionId);
      this.streams.get(acpSessionId)?.close();
    }
  }

  async resetSession(sessionId: string): Promise<void> {
    if (this.desktopTurn?.sessionId === sessionId) return this.desktopTurn.adapter.resetSession(sessionId);
    await this.readOnlyAdapter?.resetSession(sessionId);
    const acpSessionId = this.acpSessions.get(sessionId)?.id;
    if (!acpSessionId) return;
    this.acpSessions.delete(sessionId);
    await this.rpc?.request('session/close', { sessionId: acpSessionId }, 5_000).catch(() => undefined);
  }

  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    if (this.desktopTurn?.adapter.resolvePermission(requestId, decision)) return true;
    if (this.readOnlyAdapter?.resolvePermission(requestId, decision)) return true;
    const pending = this.pendingPerms.get(requestId);
    if (!pending || !this.rpc) return false;
    this.pendingPerms.delete(requestId);
    const stillWaiting = Array.from(this.pendingPerms.values()).some(item => item.sessionId === pending.sessionId);
    this.rpc.noteActivity('session/prompt', pending.sessionId, stillWaiting);

    // 按 id 精确回选；没带 id 就按行为找第一档；找不到一律 cancelled。
    // 绝不能「退回第一个选项」—— 服务端给的顺序里第一个可能是 reject。
    // A policy rejection with no unique single-use choice must never select reject_always.
    const cancel = decision.behavior === 'deny' && !decision.optionId &&
      (decision.reasonCode === 'rule_blocked' || decision.reasonCode === 'timeout');
    let picked = cancel ? null : selectAcpOption(pending.options, decision);
    if (pending.once) {
      if (picked?.kind === 'allow_always') pending.file?.remember();
      picked = picked?.kind.startsWith('allow') ? pending.once.allow : pending.once.reject ?? null;
    }
    this.rpc.respond(
      pending.rpcId,
      picked
        ? { outcome: { outcome: 'selected', optionId: picked.id } }
        : { outcome: { outcome: 'cancelled' } }
    );
    return true;
  }

  /** 进程退出时清理，供 registry 在服务关闭时调用 */
  dispose(): void {
    this.desktopTurn?.adapter.dispose();
    this.readOnlyAdapter?.dispose();
    const rpc = this.rpc;
    if (rpc && !rpc.isClosed) {
      for (const sessionId of this.streams.keys()) rpc.cancelPrompt(sessionId);
    }
    // 复用自愈的清理口：taskkill /T 杀整棵树（hermes-acp 的 python 子进程
    // 一并回收，不留残留），映射清空口径与自愈 / onClose 一致。
    this.destroyConnection();
  }
}

/** ACP 的操作类型 → 文件操作。其余类型按参数推断。 */
const ACP_FILE_ACCESS: Record<string, FileAccess | undefined> = {
  read: 'read', search: 'read', edit: 'write', delete: 'write', move: 'write', execute: 'run',
};

// ============= 协议 → 统一事件 映射 =============

function promptActivity(update: Json): PromptActivity | undefined {
  switch (update.sessionUpdate) {
    case 'agent_thought_chunk':
    case 'agent_message_chunk':
      if (extractText(update.content)?.trim()) {
        return { type: update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'reply' };
      }
      return;
    case 'plan':
      return Array.isArray(update.entries) && update.entries.length ? { type: 'progress' } : undefined;
    case 'tool_call':
    case 'tool_call_update': {
      const { status, toolCallId } = update;
      if (typeof toolCallId === 'string' && ['completed', 'failed', 'cancelled', 'canceled'].includes(String(status))) {
        return { type: 'tool', id: toolCallId, running: false };
      }
      // 部分实现只在首次 tool_call 提供状态，之后分段回传输出。
      if (update.sessionUpdate === 'tool_call' || status === 'in_progress' ||
          update.rawOutput != null || (Array.isArray(update.content) && update.content.length)) {
        return typeof toolCallId === 'string' ? { type: 'tool', id: toolCallId, running: true } : { type: 'progress' };
      }
      return;
    }
  }
}

/**
 * 把 ACP 的 session/update 映射成统一事件；返回 null 表示无需呈现
 *（空 chunk 这类「确实没内容」的情况，与「不认识」是两件事）。
 *
 * 导出是为了能直接断言「未知 update 走 raw 而不是被丢掉」（scripts/verify-a111）。
 */
export function mapUpdate(update: Json): AgentEvent | AgentEvent[] | null {
  const kind = update.sessionUpdate as string | undefined;

  switch (kind) {
    case 'agent_message_chunk': {
      const text = extractText(update.content);
      return text ? { type: 'text', content: text } : null;
    }
    case 'agent_thought_chunk': {
      const text = extractText(update.content);
      return text ? { type: 'thinking', content: text } : null;
    }
    case 'tool_call': {
      return {
        type: 'tool',
        id: String(update.toolCallId ?? randomUUID()),
        name: String(update.title ?? update.kind ?? 'tool'),
        input: (update.rawInput ?? {}) as Record<string, unknown>,
      };
    }
    case 'tool_call_update': {
      const status = String(update.status ?? '');
      const toolId = String(update.toolCallId ?? '');
      if (!['completed', 'failed', 'cancelled', 'canceled'].includes(status)) {
        // ACP replaces the displayed tool content. Status-only events and
        // identical snapshots must not renew the visible progress clock.
        const text = typeof update.rawOutput === 'string' ? update.rawOutput : extractText(update.content);
        if (!toolId || !text.trim()) return null;
        return { type: 'tool_output', toolId, content: text.length > 4000 ? '…' + text.slice(-4000) : text, snapshot: true };
      }
      const events: AgentEvent[] = [{
        type: 'tool_result',
        toolId,
        keepOutput: update.rawOutput == null && (!update.content || (Array.isArray(update.content) && !update.content.length)),
        content: stringifyToolOutput(update),
        isError: status !== 'completed',
      }];
      if (status === 'completed' && Array.isArray(update.content)) {
        for (const [index, item] of update.content.entries()) {
          if (!item || typeof item !== 'object') continue;
          const content = item as Json;
          if (content.type === 'resource_link' && typeof content.uri === 'string') {
            events.push({
              type: 'artifact',
              id: `acp-resource-${String(update.toolCallId ?? 'tool')}-${index}`,
              name: String(content.name ?? `资源 ${index + 1}`),
              mediaType: String(content.mimeType ?? 'application/octet-stream'),
              uri: content.uri,
              ...(typeof content.description === 'string' ? { description: content.description } : {}),
            });
          }
          if (content.type === 'image' && typeof content.data === 'string') {
            const mimeType = typeof content.mimeType === 'string' ? content.mimeType : 'image/png';
            events.push({
              type: 'artifact',
              id: `acp-image-${String(update.toolCallId ?? 'tool')}-${index}`,
              name: `图像产物 ${index + 1}`,
              mediaType: mimeType,
              data: { encoding: 'base64', content: content.data },
              description: '由 ACP 工具结果返回的图像数据',
            });
          }
        }
      }
      return events;
    }
    // A111：这里以前是 `return null`，注释写着「usage_update / availableCommands /
    // plan / current_mode_update 等暂不呈现」—— 「暂不呈现」在实现上就是**丢掉**，
    // 而丢掉的恰恰是 ACP 的原生能力：
    //   plan                → agent 自己的任务清单
    //   availableCommands   → 斜杠命令表
    //   current_mode_update → 权限模式变化
    //   usage_update        → 上下文用量
    // 现在全部走 raw 旁路，UI 折叠展示，一条都不丢。
    //
    // 为什么**不**顺手把 usage_update 映射成 `usage`：ACP 报的是「上下文占用」，
    // 本项目的 `usage.tokens` 语义是「本轮消耗」，两者混在一起会让成本统计变成
    // 假数据 —— types.ts 里记过同一个坑（ACP 曾把 token 数塞进 cost，于是
    // 12000 个 token 显示成 $12000）。语义没对齐就不硬映射，先原样留着。
    default:
      return {
        type: 'raw',
        channel: `acp:${kind || 'unknown'}`,
        payload: update,
      };
  }
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(c => extractText(c))
      .filter(Boolean)
      .join('');
  }
  if (content && typeof content === 'object') {
    const c = content as Json;
    if (c.type === 'content') return extractText(c.content);
    if (c.type === 'text' && typeof c.text === 'string') return c.text;
    if (c.type === 'resource_link') return `[${c.name ?? c.uri ?? 'link'}]`;
  }
  return '';
}

function stringifyToolOutput(update: Json): string {
  const out = update.rawOutput ?? update.content;
  if (out === undefined || out === null) return '已完成';
  if (typeof out === 'string') return out;
  const text = extractText(out);
  return text || JSON.stringify(out).slice(0, 4000);
}

/** ACP 没有独立的 system prompt 概念，需要时并入用户消息 */
function buildPrompt(ctx: SendContext): string {
  // A209：ACP 同样没有系统提示参数，回答语言并入「提示段」末尾；
  // 自动档下 withAnswerLanguage 原样返回 ctx.systemPrompt（含 undefined）。
  const system = withAnswerLanguage(ctx.systemPrompt, ctx.answerLanguage);
  return system
    ? `${system}\n\n${ctx.prompt}`
    : ctx.prompt;
}
