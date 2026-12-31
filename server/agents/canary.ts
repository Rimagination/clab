/**
 * 真实健康度检测（canary）—— 接入架构收敛方案 P1。
 *
 * ## 它解决什么问题
 *
 * 名册状态过去来自探测启发式（二进制在不在、凭据文件在不在、版本号能不能
 * 打出来），它与「真实可用」是两套真相：A222 的登录态失效、A155 的 initialize
 * 超时、antigravity 的钥匙串——全是「猜错」的实例。canary 把状态的定义改成
 * **最近一次真实最小调用**：发一条 `ping`，等实际正文；失败按
 * 诊断契约（shared/diagnostics）归类。
 *
 * ## 边界（写死）
 *
 * - **消息不落库**：canary 不经过 /api/chat，不写 chat.db。各 CLI 自己的
 *   会话文件由厂商写（每次 canary 会多一个微小会话，TTL 30 分钟限制了量级）；
 * - **工具全拒**：ping 不需要工具，`allowedTools: []` 全部拒绝（SendContext
 *   的排他语义），杜绝「检测时顺手改了用户文件」；
 * - **收到正文并正常完成**：部分回复后又报错不能判为成功；
 * - **frequency**：自动触发每 Agent 每 TTL 至多一次；手动「重新检测」不受限；
 * - **不假装实时**：两次 canary 之间名册显示的是上次结果，UI 会带时间。
 */

import type { Diagnostic, DiagnosticClass } from '../../shared/diagnostics.js';
import { classifyErrorMessage, authDiagnosticFor, isAcpSessionTimeout, isMissingApiKey } from '../../shared/diagnostics.js';
// H-04：SDK 预算与首字护栏对齐（shared/timing.ts 集中登记）
import { SDK_CANARY_TIMEOUT_MS } from '../../shared/timing.js';
import { registry } from './registry.js';
import { loadPrefs } from '../preferences.js';

/** 自动检测的缓存期。TTL 内不重复烧用户的额度 */
export const CANARY_TTL_MS = 30 * 60 * 1000;
/** 自动检测的并发上限（与探测的 2 并发同一纪律，避免冷启动风暴） */
const CONCURRENCY = 2;

/** 各通道的健康检测预算。SDK 冷启动较慢，单独留出 120 秒。 */
function budgetFor(kind: string): number {
  switch (kind) {
    case 'sdk':
      // 独立的检测时限，普通对话等待深度推理时不延长后台检测。
      return SDK_CANARY_TIMEOUT_MS;
    case 'acp':
      return 45_000;
    case 'http':
      return 30_000;
    case 'cli':
    default:
      return 30_000;
  }
}

/** 纯函数：该 Agent 现在是否需要跑自动 canary（闸门直接测） */
export function shouldAutoCanary(
  lastCanaryAt: number | undefined,
  now: number,
  ttlMs: number = CANARY_TTL_MS
): boolean {
  return lastCanaryAt === undefined || now - lastCanaryAt >= ttlMs;
}

/** 正在跑的 canary（agentId → promise）。防同 Agent 重入 */
const inflight = new Map<string, Promise<Diagnostic>>();

const waiting: Array<() => void> = [];
let active = 0;
let refreshTimer: ReturnType<typeof setInterval> | undefined;

async function acquireSlot() {
  if (active < CONCURRENCY) {
    active++;
    return;
  }
  await new Promise<void>(resolve => waiting.push(resolve));
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) next();
  else active--;
}

/**
 * 跑一次真实检测。失败不抛——结论（含失败）就是返回值，调用方只管呈现。
 */
export async function runCanary(
  agentId: string,
  opts?: { budgetMs?: number; afterCurrent?: boolean }
): Promise<Diagnostic> {
  const existing = inflight.get(agentId);
  if (existing) {
    if (!opts?.afterCurrent) return existing;
    await existing.catch(() => {});
    return runCanary(agentId, { budgetMs: opts.budgetMs });
  }

  const job = acquireSlot().then(async (): Promise<Diagnostic> => {
    const info = registry.hasProbedResult(agentId) ? registry.get(agentId) : await registry.probeOne(agentId);
    if (!info) return failure('unknown', 'Agent 不存在');

    // 未安装 / 形态不支持：跑不了真实调用，结论直接沿用探测侧
    // （这两类没有「真实调用」可言，硬跑只会得到 spawn ENOENT 的噪音）
    if (info.status.availability === 'not-installed') {
      return { class: 'not_installed', at: new Date().toISOString(), source: 'canary', detail: '未安装，无法真实检测' };
    }
    if (info.status.availability === 'unsupported') {
      return { class: 'binary_broken', at: new Date().toISOString(), source: 'canary', detail: '本机形态无法无头调用' };
    }

    if (registry.isSending(agentId)) return failure('unknown', '助手正在执行任务，请稍后测试。');
    const kind = info.kind;
    const wasReady = info.status.availability === 'ready' || info.diagnostic?.class === 'auth_expired';
    registry.recordCanary(agentId, { state: 'checking', at: new Date().toISOString() });

    const sessionId = `canary:${agentId}:${Date.now()}`;
    const ac = new AbortController();
    // 预算可注入（闸门用短预算测超时路径，不真等 30s）
    const budget = opts?.budgetMs ?? budgetFor(kind);
    const timer = setTimeout(() => ac.abort(), budget);
    timer.unref?.();

    try {
      const stream = registry.stream(agentId, {
        sessionId,
        prompt: 'Reply with only the word PONG.',
        permissionMode: 'plan',
        pureMode: true,
        conversationOnly: true,
        // ping 不需要任何工具：[] = 全部拒绝（SendContext 的排他语义）
        allowedTools: [],
        answerLanguage: 'auto',
        signal: ac.signal,
      });
      if (!stream) {
        return finish(agentId, failure('binary_broken', '通道不可用（provider 未注册或已下架）'));
      }
      let answered = false;
      for await (const ev of stream) {
        if (ev.type === 'error') {
          const cls = classifyErrorMessage(ev.message);
          const final = cls === 'auth_expired' ? authDiagnosticFor(wasReady, ev.message) : cls;
          // ACP 的会话创建超时：握手已通过，只是对方 gateway 不回包 ——
          // 记「部分受限」而不是「存在异常」，否则用户会被引去重装/重登。
          const diagClass = isAcpSessionTimeout(ev.message) ? 'degraded' : final;
          return finish(agentId, failure(diagClass, ev.message));
        }
        // 握手、思考和工具事件可能在模型拒绝请求之前到达。
        if (ev.type === 'text' && ev.content.trim()) answered = true;
        if (ev.type === 'done' && answered && !ac.signal.aborted) {
          return finish(agentId, { class: 'ok', at: new Date().toISOString(), source: 'canary' });
        }
        // init / usage / raw 等继续等
      }
      // 流正常结束却没有任何内容事件：零产出（A217 的形态）——诚实记 unknown
      return finish(agentId, failure('unknown', `检测超时或零产出（预算 ${Math.round(budget / 1000)}s）`));
    } catch (err) {
      const message = (err as Error)?.message || '检测异常';
      const cls = classifyErrorMessage(message);
      return finish(agentId, failure(cls === 'auth_expired' ? authDiagnosticFor(wasReady, message) : cls, message));
    } finally {
      clearTimeout(timer);
      // 无论结论如何都要收尸：abort 该 canary 会话的子进程/连接
      try {
        registry.abort(agentId, sessionId);
      } catch {
        /* 已退出 */
      }
    }
  });

  inflight.set(agentId, job);
  try {
    return await job;
  } finally {
    inflight.delete(agentId);
    releaseSlot();
  }

  function failure(cls: DiagnosticClass, detail: string): Diagnostic {
    return { class: cls, at: new Date().toISOString(), source: 'canary', detail: detail.slice(0, 300) };
  }
  /** 结论落名册（checking 由入口先写）。落完返回 diagnostic 供调用方用 */
  function finish(agentId: string, diagnostic: Diagnostic): Diagnostic {
    registry.recordCanary(agentId, {
      state: diagnostic.class === 'ok' ? 'ok' : 'failed',
      at: diagnostic.at,
      ...(diagnostic.class === 'ok' ? {} : { diagnostic }),
    });
    return diagnostic;
  }
}

/**
 * 自动触发一批 canary（打开名册 / 登录完成后调用）。
 *
 * 规则：仅在显式启用 prefs.canaryEnabled 时运行 → 每 Agent TTL 内不重复 →
 * 同 Agent 在跑不重复 → 未安装/不支持的跳过（没有可检测的真实调用）。
 * fire-and-forget：调用方（GET /api/agents）不等它，前端靠既有轮询收回结果。
 */
export function scheduleAutoCanaries(agentIds: string[]): void {
  const prefs = loadPrefs();
  if (prefs.onDemandAgents || prefs.canaryEnabled !== true) return;
  const now = Date.now();
  const runnable = agentIds.filter(id => {
    // MiMo 的真实调用会写入用户可见的桌面会话。
    if (id === 'mimo-desktop') return false;
    if (inflight.has(id)) return false;
    const info = registry.get(id);
    if (!info) return false;
    // 从未探测过的不自动 canary（2026-11-16 seg39 归因）：名册冷启动时探测
    // 队列本身就带着 PATH 扫描 + 进程风暴，canary 的真实 ping 再叠一层——
    // 还会顺带在 CLI send 路径里同步重扫一遍 PATH。探测结果回来后
    // （probedAt Map 写入），下一轮名册轮询自然会触发 canary。
    if (!registry.hasProbedResult(id)) return false;
    if (info.status.availability === 'not-installed' || info.status.availability === 'unsupported') {
      return false;
    }
    if (info.diagnostic?.source === 'probe' && isMissingApiKey(info.diagnostic.detail ?? '')) return false;
    if (info.diagnostic?.source === 'runtime' && info.diagnostic.class === 'ok' &&
      !shouldAutoCanary(parseAt(info.diagnostic.at), now)) return false;
    return shouldAutoCanary(parseAt(info.status.lastCanary?.at), now);
  });
  for (const id of runnable) void runCanary(id);
}

export function recheckUpdatedCredentials(agentId: string): void {
  if (loadPrefs().canaryEnabled === true) {
    void runCanary(agentId, { afterCurrent: true });
  }
}

export function startAgentHealthChecks(): void {
  if (refreshTimer) return;
  const refresh = () => {
    void registry.probeAll()
      .then(agents => {
        if (refreshTimer) scheduleAutoCanaries(agents.map(agent => agent.id));
      })
      .catch(err => console.error('[Registry] 后台探测失败:', (err as Error).message));
  };
  refreshTimer = setInterval(refresh, CANARY_TTL_MS).unref();
  refresh();
}

export function stopAgentHealthChecks(): void {
  clearInterval(refreshTimer);
  refreshTimer = undefined;
}

function parseAt(iso?: string): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
}

/** 仅供验证脚本复位频控状态 */
export function resetCanaryForTest(): void {
  inflight.clear();
}
