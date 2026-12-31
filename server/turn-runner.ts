/**
 * 「让某个 Agent 就给定 prompt 发言」——抽出来共享的一棒执行器（A41）。
 *
 * ## 为什么抽这一层
 *
 * 这段逻辑原先长在 /api/group-chat 的路由闭包里，踩过的坑都写在注释里：
 * 每一棒要独立 runId（broadcast 时多路并发）、内部阶段静默（route 的
 * `ROUTE: xxx` 不当消息渲染）、先落库再 turn_done（中间窗口会丢气泡）。
 * 抽出来是为了让 **动态工作流**（server/workflow.ts）复用同一套转发/落库/沉淀
 * 管道 —— 否则工作流里的每个 dispatch/broadcast 都要再抄一遍，
 * 抄的这一遍必然和群聊路径行为漂移。
 *
 * ## 与群聊路由的关系
 *
 * 群聊路由现在只负责：参数解析、会话落库、SSE 头、断开宽限。
 * 「这一棒怎么跑」全在这里。两边对同一件事只有一份实现。
 */

import { randomUUID } from 'crypto';
import * as db from './db.js';
import { beginMemberTurn, describeMemberContext, type MemberSnapshot } from './group-member-sessions.js';
import type { SendContext } from './agents/types.js';
import { ActiveWork } from './agents/active-work.js';
import { ACTIVE_TURN_HARD_CAP_MS } from '../shared/timing.js';
import { RunProjector } from './agents/projector.js';
import { finishTurnUsage, startTurnUsage } from './turn-records.js';
import { TeamBudget } from './team-budget.js';
import { teamScheduler } from './team-scheduler.js';
import type { TaskControl } from './group-schedule.js';
import { observeTurnText } from './agents/runTimingMeta.js';
import { FORMULA_REVIEW_PROMPT } from '../shared/formula-review.js';
import { isGroupReviewPhase } from '../shared/orchestration.js';
import { registry } from './agents/registry.js';
import { isJimeng } from '../shared/media.js';
import { assetContext, conversationAssets, requestsAssets } from './jimeng-assets.js';
import { JimengAdapter } from './agents/adapters/jimeng.js';
import { requestsGoodMotion } from './extensions/inject.js';
import { runProfileOf } from './agents/capability.js';
import { resolveStoredModelForAgent } from './model-routing.js';
import type { PermissionMode } from './agents/definitions.js';
import { publishRunEvent, runHub } from './run-hub.js';
import { isInternalPhase, type AgentTurnResult, type TurnPhase } from './orchestrator.js';
import { buildRequestedKnowledgeContext } from './knowledge/request-context.js';
import { assistantClabToolsAvailable } from './assistant/availability.js';
import { CLAB_TOOLS_PROMPT } from './assistant-control.js';
import type { KnowledgeRequest } from './knowledge/request.js';
import { isKbToolEnabled, readOptOutStore } from './kb/optout.js';
import { scheduleContext } from './context-scheduler.js';
import { agentHistoryBudget } from './model-cache.js';
import { SUMMARY_TOKEN_BUDGET } from './history.js';
import { kbToolSupported } from './kb/tool.js';
import { findDef } from './agents/definitions.js';
import { replaceDelivery, type DeliveryContext } from './delivery-context.js';
import { estimateTokens } from './context-tokens.js';
import { getScenario } from '../shared/scenarios.js';
import { errorTextOfBlocks, textOfBlocks, toolCallsOfBlocks, type RunEvent } from '../shared/blocks.js';
// auth 类错误（401/凭据失效）的自动善后：对该 Agent 立刻 re-probe 一次，
// 让名册尽快反映「需要登录」而不是继续挂「在线」。单聊走 /api/chat 的同款调用。
import { followsLiveMode } from './agents/permissions.js';
import { fileAccessFor } from './attachment-access.js';
import { maybeReprobeOnAuthError } from './agents/auth-recovery.js';
import { classifyProviderFailure, mergeProviderReceipt, retainProviderFailure, type TurnProviderReceipt } from '../shared/turn-provider-receipt.js';
import type { TurnUsageReport } from '../shared/turn-usage.js';

function withResearchHistory(phase: TurnPhase, independent = false) {
  return phase === 'research-plan' || phase === 'research-search' || phase === 'research-report' ||
    (phase === 'research-review' && !independent);
}

export interface TurnRunnerDeps {
  /** An inbound A2A task has no implicit right to the host's startup memories. */
  remoteTask?: boolean;
  memberHistory?: () => MemberSnapshot | undefined;
  promptSuggestions?: import('./prompt-suggestions.js').GroupSuggestions;
  /** 所属会话 */
  session: { id: string; model?: string | null; scenario_id?: string | null; cwd?: string | null; group_memory?: string | null };
  /** 本次请求指定的模型；缺省时逐 Agent 解析 */
  model?: string;
  pinnedModels?: Partial<Record<string, string>>;
  assistant?: { agentId: string; name: string; model?: string; reasoningEffort?: string; sessionId: string };
  researchTrial?: boolean;
  independentResearchReview?: boolean;
  /** Evaluation calls use fresh, tool-free isolated review sessions. */
  isolatedTrial?: boolean;
  allowedTools?: import('./agents/types.js').SendContext['allowedTools'];
  /** 工作目录。缺省退到 process.cwd()，与历史行为一致 */
  cwd?: string;
  roundId?: string;
  promptId?: string;
  /**
   * A225：按成员取工作目录（worktree 隔离用）。
   *
   * 群聊并行时每个成员要各在自己的检出里跑（否则并行改同一个目录必然互踩）。
   * 与 `cwd` 的关系：`cwdFor(agentId)` 命中就用它，否则回落 `cwd`。
   * 单聊不传这个字段，行为不变。
   */
  cwdFor?: (agentId: string) => string | undefined;
  /**
   * A62：思考强度档位。缺省 = 不显式传，用 CLI 自己的默认。
   *
   * 群聊也要接：否则前端在群聊里摆一个档位下拉就是假控件
   * （选了下拉、参数根本没下去）。合法性同样由调用方按档位表约束。
   */
  reasoningEffort?: string;
  memberEfforts?: Readonly<Record<string, string>>;
  /** 权限模式，原样交给适配器 */
  permissionMode?: PermissionMode;
  liveApproval?: SendContext['liveApproval'];
  /** The flow sets the permission of every step. Session changes never apply. */
  fixedPermission?: boolean;
  /** 场景 id：优先级高于会话绑定的 scenario_id */
  scenarioId?: string | null;
  /** 触发这一轮的原始用户输入 —— A39 技能沉淀靠它判断「这是不是一个可复用手法」 */
  triggerPrompt?: string;
  /** Current user explicitly requested an online lookup. */
  lookupOnline?: boolean;
  teamRound?: boolean;
  /** 从当前用户消息解析。脚本和内部编排阶段均不授予知识库权限。 */
  knowledgeRequest?: KnowledgeRequest | null;
  /** 用户停止或所属任务取消。 */
  signal: AbortSignal;
  enforceTeamLimits?: boolean;
  deadline?: number;
  onBudgetNote?: (text: string) => void;
  maxConcurrency?: number;
  /**
   * A244 群聊闸门：单棒空闲超时。一棒超过这么久没有任何事件就中止它。
   * 没有它，一个挂死的成员会让 broadcast 的 Promise.all 永远等不齐，
   * 群互斥锁也一直占着。群聊路由传 shared/timing.ts 的
   * GROUP_TURN_IDLE_TIMEOUT_MS；工作流不传，保持原行为。
   */
  idleTimeoutMs?: number;
  /**
   * A122：中止**整个请求**（群聊/工作流里一次「停止」要停下所有成员）。
   *
   * 与 signal 分开是因为 signal 只读：按 runId 即时中止的钩子必须能真的
   * 按下 controller，光有 signal 只能等调用方自己发现该断了。
   */
  abortTurn?: () => void;
  /** v2 块事件出口（写 SSE）。传 noop 就是纯后台运行 */
  emitBlocks: (events: RunEvent[]) => void;
  /**
   * 群聊层自定义帧出口（turn_done 这一类）。
   *
   * 为什么和 emitBlocks 分开：turn_done 不是 RunEvent，它是群聊协议的帧，
   * 带的是 `duration` 而不是 `durationMs`。混在一个出口里就得让两边都认
   * 两种字段名，那是 A28 曾经踩过的坑（token 数塞进 cost）。
   */
  emitFrame?: (payload: Record<string, unknown>) => void;
}

type Transfer = DeliveryContext & { runId?: string; dispatchId?: string };
export interface TurnRunner {
  readonly budget?: TeamBudget;
  readonly blocked?: string;
  skipAgent(agentId: string, phase: TurnPhase, reason: string): Promise<AgentTurnResult>;
  runAgent(
    agentId: string,
    prompt: string,
    phase: TurnPhase,
    round?: number,
    formatText?: (text: string) => string,
    control?: TaskControl,
    transfer?: Transfer
  ): Promise<AgentTurnResult>;
  /** 正在跑的 runId。调用方（断开宽限逻辑）只读它 */
  readonly activeRuns: ReadonlySet<string>;
}

/**
 * 由场景推导工具白名单。
 *
 * 为什么在**后端**推导：白名单是约束，由被约束方自己声明就等于没有约束。
 * 优先级：sceneId > 会话里绑定的 scenario_id；都没有 → undefined（不限制）。
 */
function allowedToolsFor(scenarioId: string | undefined, sessionScenarioId?: string | null) {
  return getScenario(scenarioId || sessionScenarioId || undefined)?.tools;
}

/** Look only at a standalone instruction in the current request, never quoted history. */
export function explicitlyTextOnly(text: string): boolean {
  const request = text.trim().replace(/^(?:@\S+\s+)+/u, '');
  if (/[\r\n\x60]/u.test(request)) return false;
  return request.split(/[，。；！,;.!]/u).some(part =>
    /^(?:请?(?:不要|无需|禁止|不用|不必|不)(?:调用|使用)(?:任何|外部|任何外部)?工具|(?:please )?(?:no tools|(?:do not|don't) (?:use|call) (?:any )?tools))$/iu.test(part.trim()));
}

export function createTurnRunner(deps: TurnRunnerDeps): TurnRunner {
  const activeRuns = new Set<string>();
  const { session } = deps;

  let refused: string | undefined;
  const notify = (text: string) => {
    deps.onBudgetNote?.(text);
    deps.emitFrame?.({ type: 'group_note', text });
  };
  const budget = deps.enforceTeamLimits && deps.roundId ? new TeamBudget(session.id, deps.roundId, notify) : undefined;
  const maxConcurrent = budget?.limits.concurrency ?? (deps.maxConcurrency || 3);
  // 同一条用户请求的多个群成员共享一次检索，包括并发执行的成员。
  let requestedContext: ReturnType<typeof buildRequestedKnowledgeContext> | undefined;

  const runAgentImpl = async (
    agentId: string,
    prompt: string,
    phase: TurnPhase,
    round?: number,
    formatText?: (text: string) => string,
    skipReason?: string,
    signal = deps.signal,
    steering?: TaskControl['steering'],
    transfer?: Transfer
  ): Promise<AgentTurnResult> => {
    const messageId = randomUUID();
    // 内部阶段（如 dispatch 的 route）只服务于编排决策：不建气泡、不落库。
    // 用户的可见叙述走 group_note，见 orchestrator.ts 的 INTERNAL_PHASES 注释。
    const internal = isInternalPhase(phase);
    const peer = phase === 'team-review' || phase === 'team-consult';
    const coordination = peer || (deps.teamRound && ['route', 'debate', 'converge', 'summary'].includes(phase));
    const isolatedReview = !!deps.isolatedTrial || isGroupReviewPhase(phase) || !!(coordination && registry.supportsIsolatedReview(agentId));
    const crossReadOnly = phase === 'cross-plan' || phase === 'cross-review' ||
      !!(coordination && (isolatedReview || registry.canEnforce(agentId, 'plan')));
    const assistant = deps.assistant?.agentId === agentId ? deps.assistant : undefined;
    const clabTools = Boolean(assistant && !isolatedReview && !coordination && !phase.startsWith('research-') && assistantClabToolsAvailable(agentId));
    // 旧会话可能存着已下线的模型名（如 `claude-sonnet-4`）。Tencent SDK 的
    // 失效名在这里回退 `undefined`，不传 `--model`，交给 SDK 自己的默认。
    const pinnedModel = assistant?.model ?? deps.pinnedModels?.[agentId];
    const resolvedModel = resolveStoredModelForAgent(agentId, pinnedModel || deps.model || session.model || undefined);
    const pinnedProblem = pinnedModel && resolvedModel !== pinnedModel ? `指定模型 ${pinnedModel} 当前不可用` : undefined;
    const visible = !internal && !deps.researchTrial;
    let blockedReason = skipReason || pinnedProblem || (peer && !crossReadOnly ? '成员无法保证只读协作' : undefined);

    /**
     * 每一棒一个独立的 run（E1）。
     *
     * 同一时刻可能有多路事件在跑（broadcast、以及 A41 工作流里的 waitAll），
     * 所以块序列必须按 run 隔离。`messageId` 就是气泡 id：前端靠 run_start
     * 把它和 runId 绑定，后续所有 block_* 事件只带 runId。
     */
    const runId = transfer?.runId ?? randomUUID();
    const promptSuggestion = visible ? deps.promptSuggestions?.start(runId, messageId, agentId, phase, resolvedModel) : undefined;
    const independentResearch = phase === 'research-independent';
    const agentSessionId = isolatedReview || peer || independentResearch ? runId : assistant?.sessionId ?? session.id;
    const memberPermission = isolatedReview || crossReadOnly ? 'plan' as const : deps.permissionMode || 'default';
    const projector = new RunProjector({
      runId,
      sessionId: session.id,
      messageId,
      agentId,
      model: resolvedModel,
      // A100：事件来源（纯文本解析 vs 结构化输出 vs 原生协议）。
      // 群聊里每一棒可能换人，所以每个棒单独取一次，不能在外层取一遍。
      source: registry.eventSourceOf(agentId),
      // P2：能力档按 (引擎 · 模型 · 网关) 记，每一棒单独算 —— 群聊成员
      // 用的是同一个网关但不同模型，折叠成一个档就分不清是谁的问题。
      capabilities: runProfileOf(agentId, resolvedModel),
      permissionMode: memberPermission,
      permissionScope: deps.fixedPermission || isolatedReview || crossReadOnly || deps.researchTrial ? 'fixed'
        : followsLiveMode(agentId, { permissionMode: memberPermission, liveApproval: deps.liveApproval }) ? 'live' : 'turn',
    });
    if (visible) {
      runHub.create(runId);
      activeRuns.add(runId);
      // M01：run 台账落行（内部阶段不算回合，不记 —— 与 runHub.create 同口径）。
      try {
        db.markRunStarted(runId, session.id, agentId);
      } catch {
        // 台账失败不影响群聊主链路（单聊路径同款处理）
      }
      // A122：这一棒的即时中止入口（界面点「停止」）。群聊一次可能有几路
      // 同时在跑，所以每路单独注册：停一路只杀那一路的子进程，
      // abortTurn 负责让编排引擎别再往下派发。
      runHub.setAbortHandler(runId, () => {
        deps.abortTurn?.();
        registry.abort(agentId, agentSessionId);
      });
    }

    let errorMsg: string | undefined;
    let reportedModel: string | undefined;
    let providerReceipt: TurnProviderReceipt = {};
    // 研究阶段先聚合协议正文。工具与进度照常推流，最后用同一份 Markdown 推流和落库。
    let rawText = '';
    let toolActivity = false;
    let lastFullText = '';
    // 这一棒的耗时/费用/token。曾经这里把 done 事件整个忽略，
    // 于是群聊回复永远没有成本数据 —— 同样的模型消耗，进了群聊就「免费」了。
    let turnDone: TurnUsageReport | null = null;

    /** 下发一条 v2 事件（内部阶段静默：既不推流也不进重连缓冲） */
    const emit = (events: RunEvent[]) => {
      if (!visible) return;
      for (const e of events) {
        // 客户端已断开也要继续跑完并落库：事件仍在 runHub 里等重连
        try {
          deps.emitBlocks([e]);
        } catch {
          // 写 SSE 失败不该中断这一棒
        }
        publishRunEvent(e);
      }
    };

    const knowledgeRequest = visible && !isolatedReview && !blockedReason ? deps.knowledgeRequest : null;
    const snapshot = deps.memberHistory?.();
    const worktree = deps.cwdFor?.(agentId);
    // Formatting a public research response as evidence does not make it an isolated trial.
    // Keep internal checks, explicitly independent reviews and separate worktrees fresh.
    const researchMember = withResearchHistory(phase, deps.independentResearchReview) &&
      snapshot && prompt.includes(snapshot.full);
    const ordinary = snapshot && !blockedReason && !assistant && !worktree && visible && !isolatedReview &&
      !crossReadOnly && (!formatText || researchMember) && !peer;
    const memberProvider = ordinary || transfer || snapshot ? registry.getProvider(agentId) : undefined;
    const requested = knowledgeRequest
      ? await (requestedContext ??= buildRequestedKnowledgeContext(session.id, knowledgeRequest))
      : null;
    const pinned = knowledgeRequest?.selected ? requested : null;
    const allowBackground = !isolatedReview && !peer && !independentResearch && !blockedReason;
    const required = allowBackground ? [
      assistant && `你是本群的 Clab 私人助理，显示名为 ${JSON.stringify(assistant.name)}。用户问你是谁时，用这个名字自我介绍。按本轮分工要求处理请求，保留群聊的权限与工作目录。`,
      clabTools && CLAB_TOOLS_PROMPT,
      session.group_memory && `【本群记忆】\n${session.group_memory}\n【本群记忆结束】\n按当前任务要求使用上述背景与约定。`,
      visible && !formatText && deps.cwd && FORMULA_REVIEW_PROMPT,
    ].filter(Boolean).join('\n\n') : '';
    const withHistory = snapshot && !peer && !independentResearch && !blockedReason && prompt.includes(snapshot.full);
    const historySearchTool = knowledgeRequest?.sources.includes('history') === true && isKbToolEnabled(agentId);
    const definition = historySearchTool && findDef(agentId);
    let lookup = false;
    if (definition && transfer?.dispatchId && transfer.ids.length && agentSessionId === session.id && allowBackground &&
        visible && !crossReadOnly && kbToolSupported(definition) && !explicitlyTextOnly(deps.triggerPrompt ?? '') &&
        !readOptOutStore().sessions.includes(session.id)) {
      // Only this live run may resolve its own upstream message references.
      try {
        lookup = !!db.default.prepare(`UPDATE agent_messages SET payload=json_set(payload,'$.lookup',1)
          WHERE id=? AND session_id=? AND json_extract(payload,'$.runId')=?`)
          .run(transfer.dispatchId, session.id, runId).changes;
      } catch { /* No ledger, no live retrieval. Still provide the excerpts. */ }
    }
    const capacity = (fixed: string) => agentHistoryBudget(agentId, resolvedModel, SUMMARY_TOKEN_BUDGET,
      [fixed, required, pinned?.promptPrefix].filter(Boolean).join('\n\n'), undefined, undefined, memberProvider);
    const withoutHistory = (text: string) => withHistory ? text.replace(snapshot.full, () => snapshot.request) : text;
    // Shrink only the typed delivery block. Never parse user-supplied markup
    // or shorten the new request, approval rules, or selected material.
    let incoming;
    if (transfer?.block && prompt.includes(transfer.block)) {
      const base = withoutHistory(replaceDelivery(prompt, transfer.block, ''));
      const budget = Math.floor(capacity(base) * (withHistory && snapshot.full !== snapshot.request ? .58 : .82));
      const packed = transfer.pack(budget, undefined, lookup);
      if (!packed.available) blockedReason ??= '模型可用上下文不足以接收前序交付，请缩短任务或更换模型。';
      prompt = replaceDelivery(prompt, transfer.block, packed.block);
      incoming = { ...packed, budget, lookup, pack: transfer.pack };
    }
    const fixed = withoutHistory(prompt);
    const allowance = incoming ? Math.max(0, Math.min(capacity(fixed),
      capacity(replaceDelivery(fixed, incoming.block, '')) - estimateTokens(incoming.block))) : capacity(fixed);
    const scheduled = scheduleContext({
      sessionId: session.id, cwd: deps.cwd ?? session.cwd, query: deps.triggerPrompt || fixed,
      budget: allowance, fixed: [session.group_memory, incoming?.block].filter(Boolean).join('\n'), knowledge: pinned ? null : requested,
      memory: allowBackground && visible && !deps.remoteTask && !deps.researchTrial && !crossReadOnly ? 'startup' : undefined,
      history: !!withHistory,
    });
    const kbInjection = pinned ?? scheduled.knowledge;
    const injectedPrefix = allowBackground ? [required, scheduled.memory?.promptPrefix, kbInjection?.promptPrefix]
      .filter(Boolean).join('\n\n') : '';
    if (withHistory && !ordinary) prompt = prompt.replace(snapshot.full, () => snapshot.bounded(scheduled.historyBudget));
    const promptForAgent = injectedPrefix ? `${injectedPrefix}\n\n${prompt}` : prompt;

    // ── A244 闸门②：单棒空闲超时 ────────────────────────────────────
    // 一棒超过 idleTimeoutMs 没有任何事件（首字、正文、工具都算事件）就中止它。
    // 只杀这一棒（registry.abort 按 agentId+session 定位），不牵连同轮其他成员。
    const idleMs = deps.idleTimeoutMs ?? 0;
    const work = new ActiveWork();
    const startedAt = Date.now();
    let lastEventAt = startedAt;
    let idleTimer: ReturnType<typeof setInterval> | null = null;
    const armIdleWatch = () => {
      if (!idleMs || idleTimer) return;
      idleTimer = setInterval(() => {
        const now = Date.now();
        if (work.pending && now - startedAt < ACTIVE_TURN_HARD_CAP_MS) {
          lastEventAt = now;
          return;
        }
        if (now - lastEventAt <= idleMs) return;
        if (!errorMsg) errorMsg = `空闲超时：${Math.round(idleMs / 60000)} 分钟内没有任何事件，已中止这一棒`;
        console.error(`[Turn] ${agentId} ${errorMsg}`);
        registry.abort(agentId, agentSessionId);
      }, 10_000);
      idleTimer.unref?.();
    };
    const disarmIdleWatch = () => {
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
    };

    startTurnUsage({
      id: runId, sessionId: session.id, roundId: deps.roundId ?? runId, promptId: deps.promptId,
      messageId: visible ? messageId : undefined, agentId, model: resolvedModel, phase: deps.isolatedTrial ? 'benchmark' : phase,
    });
    const performance = observeTurnText();
    const allowedTools = deps.allowedTools ?? allowedToolsFor(deps.scenarioId || undefined, session.scenario_id);
    let mediaContext='';
    const ask=deps.triggerPrompt??'';
    const members=visible && allowBackground && !isJimeng(agentId) && requestsAssets(ask)
      ? db.getSession(session.id)?.agent_ids : null;
    if(visible && allowBackground && !crossReadOnly && !assistant && !deps.remoteTask && !deps.researchTrial &&
        members?.includes('"jimeng-') &&
        !explicitlyTextOnly(ask) && (!allowedTools || allowedTools.includes('tools')) &&
        registry.getProvider(agentId)?.descriptor.kind!=='http'){
      try {
        const request=ask.replace(/@(?:即梦画布|jimeng-canvas)/gi,'');
        if(/画布/.test(request) && members.includes('"jimeng-canvas"')){
          const canvas=registry.getProvider('jimeng-canvas');
          const source=canvas instanceof JimengAdapter && await canvas.nativeAsset(session.id,request,signal);
          mediaContext=source ? await assetContext([source],request,signal) : '当前即梦画布没有找到指定的素材，请勿凭空描述画面。';
        } else {
          mediaContext=await assetContext(conversationAssets(session.id),request,signal);
        }
      } catch { mediaContext='未能读取本群即梦素材。请说明无法查看，不要猜测画面。'; }
    }
    const context: SendContext = {
      sessionId: agentSessionId,
      chatKind: 'group',
      jimengInput: isJimeng(agentId) && visible && !peer && !isolatedReview ? deps.triggerPrompt : undefined,
      jimengTranscript: isJimeng(agentId) && visible && !peer && !isolatedReview
        ? snapshot?.bounded(1800).split('【本次请求】')[0] : undefined,
      noProviderFallback: isJimeng(agentId),
      steering,
      promptSuggestion,
      resumeToken: null,
      textOnlyRequest: (phase === 'mention' || (ordinary && snapshot.full === prompt)) && !knowledgeRequest && !clabTools &&
        explicitlyTextOnly(deps.triggerPrompt ?? ''),
      prompt: mediaContext ? mediaContext+'\n\n'+promptForAgent : promptForAgent,
      historySearchTool,
      clabTools,
      goodMotion: visible && !isolatedReview && requestsGoodMotion(deps.triggerPrompt ?? prompt),
      isolatedReview,
      // 逐个成员解析模型：每个 Agent 的模型命名空间都不同，
      // 统一塞一个全局值必然把其中一部分成员直接打挂
      model: resolvedModel,
      // A225：群聊隔离时每个成员各用各的检出；未命中回落共享目录
      cwd: worktree || deps.cwd || process.cwd(),
      memoryCwd: deps.remoteTask || peer || independentResearch || phase === 'cross-review' ? false : undefined,
      reasoningEffort: assistant ? assistant.reasoningEffort : (deps.memberEfforts?.[agentId] ?? deps.reasoningEffort) || undefined,
      permissionMode: memberPermission,
      fileAccess: fileAccessFor(session.id),
      liveApproval: isolatedReview || crossReadOnly || deps.researchTrial ? undefined : deps.liveApproval,
      liveWebSearch: phase === 'research-search' || phase === 'research-independent' || phase === 'research-source-refresh' ||
        ((phase === 'research-plan' || phase === 'research-review') && !deps.researchTrial &&
          !deps.independentResearchReview && (!allowedTools || allowedTools.includes('tools') || allowedTools.includes('search'))) ||
        (phase === 'work' && !!deps.lookupOnline && (!allowedTools || allowedTools.includes('tools') || allowedTools.includes('search'))),
      // 群聊/工作流同样受场景白名单约束：进了群不等于放开
      allowedTools,
      /**
       * A209：群聊与工作流走的是另一条组装路径（这里），但**同样经过注册表**，
       * 所以不传也会拿到用户选的回答语言（`undefined` = 由注册表读偏好）。
       * 唯一的例外是内部阶段 `route`：它产出的是 `ROUTE: <id>` 机器令牌，
       * 掺进一句「始终用中文回答」只会干扰解析，显式钉成 `auto`。
       */
      answerLanguage: internal ? 'auto' : undefined,
      signal,
    };
    const saveMember = !blockedReason && ordinary && beginMemberTurn(snapshot, agentId,
      memberProvider?.descriptor.kind, context, injectedPrefix, memberProvider, scheduled.historyBudget, incoming);
    let memberToken: string | undefined;
    const stream = !blockedReason && registry.stream(agentId, context);

    // The cross-review itself stays private. Only announce who took over.
    if (stream && phase === 'cross-review' && !deps.researchTrial) {
      deps.emitFrame?.({ type: 'group_review', agentId });
    }
    const bubbleOpenedAt = new Date().toISOString();
    emit(projector.push({ type: 'init', sessionId: session.id, model: resolvedModel })
      .map(e => e.type === 'run_start' ? { ...e, phase, round, assistantName: assistant?.name } : e));
    if (!stream) {
      providerReceipt.notCalled = true;
      errorMsg = blockedReason || `Agent ${agentId} 不可用`;
      emit(projector.push({ type: 'error', message: errorMsg }));
    } else {
      armIdleWatch();
      if (kbInjection) emit([projector.kbRefs(kbInjection.citations)]);

      const streamStart = Date.now();
      let firstProgress = false;
      const interrupt = () => registry.abort(agentId,agentSessionId);
      if (signal !== deps.signal) signal.addEventListener('abort',interrupt,{once:true});
      try {
        if (signal.aborted) throw new Error('已停止此项');
        for await (const ev of stream) {
          if (signal.aborted) break;
          if (!firstProgress && (ev.type === 'tool' || ev.type === 'permission_request' ||
              ((ev.type === 'text' || ev.type === 'thinking') && ev.content.trim()))) {
            firstProgress = true;
            console.log('[Turn] %s firstProgressMs=%d kind=%s', agentId, Date.now() - streamStart, ev.type);
          }
          if (ev.type === 'init') {
            if (ev.invalidateResumeToken || (ev.resumeToken && ev.resumeToken !== memberToken)) {
              memberToken = ev.invalidateResumeToken ? undefined : ev.resumeToken ?? undefined;
              if (saveMember) {
                try { saveMember(null, memberToken ?? null); }
                catch { console.warn('[GroupChat] 无法记录成员原生会话'); }
              }
            }
          }
          performance.accept(ev);
          runHub.observeOutput(runId, ev);
          if (ev.type === 'init' && ev.receipt) providerReceipt = mergeProviderReceipt(providerReceipt, ev.receipt);
          if (ev.type === 'init' && ev.model) reportedModel = ev.model;
          work.accept(ev);
          if (ev.type !== 'usage' && ev.type !== 'init' && ev.type !== 'raw') lastEventAt = Date.now();
          if (ev.type === 'done') {
            turnDone = ev;
          }
          if (ev.type === 'error') {
            errorMsg = ev.message;
            providerReceipt.failure = retainProviderFailure(providerReceipt.failure,
              classifyProviderFailure(ev.message, ev.httpStatus, ev.providerCode));
            console.error(`[Turn] ${agentId} 报错: ${ev.message}`);
            registry.recordError(agentId, ev.message);
            // 401/凭据失效 → 名册不该继续挂「在线」：立刻对该成员 force re-probe
            maybeReprobeOnAuthError(agentId, ev.message);
          }
          if (ev.type === 'tool' || ev.type === 'tool_result' || ev.type === 'permission_request') toolActivity = true;
          if (formatText && ev.type === 'text') {
            if (ev.fullMessage && ev.content === lastFullText) continue;
            if (ev.fullMessage) lastFullText = ev.content;
            rawText += ev.content.slice(0, 64_000 - rawText.length);
            // Only buffer a potential control line. Ordinary work keeps streaming.
            if (phase === 'work' && !'CLAB_TEAM '.startsWith(rawText.trimStart()) && !rawText.trimStart().startsWith('CLAB_TEAM ')) {
              formatText = undefined;
              emit(projector.push({ ...ev, content: rawText }));
            }
            continue;
          }
          emit(projector.push(agentSessionId !== session.id && ev.type === 'init' ? { ...ev, sessionId: session.id } : ev));
        }
      } catch (err: any) {
        if (!signal.aborted) {
          errorMsg = err?.message || String(err);
          providerReceipt.failure = retainProviderFailure(providerReceipt.failure,
            classifyProviderFailure(errorMsg ?? '', err?.status ?? err?.statusCode,
              typeof err?.code === 'string' ? err.code : undefined));
          console.error(`[Turn] ${agentId} 异常:`, errorMsg);
          registry.recordError(agentId, errorMsg ?? '未知错误');
          maybeReprobeOnAuthError(agentId, errorMsg ?? '');
          emit(projector.push({ type: 'error', message: errorMsg ?? '未知错误' }));
        }
      } finally {
        signal.removeEventListener('abort',interrupt);
        disarmIdleWatch();
      }
    }

    const status = signal.aborted ? 'aborted' : errorMsg ? 'error' : 'ok';
    if (status === 'error' && !providerReceipt.failure && !providerReceipt.notCalled) providerReceipt.failure = classifyProviderFailure(errorMsg ?? '');
    if (ordinary && !providerReceipt.notCalled) providerReceipt.groupContext = describeMemberContext(context, memberToken);
    const tokensPerSecond = finishTurnUsage(runId, providerReceipt.notCalled ? 'skipped' : status, turnDone ?? undefined, providerReceipt, performance.result());
    if (status === 'ok' && formatText) {
      emit(projector.push({ type: 'text', content: formatText(rawText) }));
    }
    const { closes, end } = projector.finish(status, turnDone ?? undefined);
    // closes 和 end 必须一起发：只发 closes 会让这个成员 run 永远停在活跃清单里，
    // 重连流也等不到 run_end；后续对旧 runId 的 stop 还可能误伤同一请求里的其他成员。
    emit([...closes, end.type === 'run_end' ? { ...end, providerReceipt, tokensPerSecond } : end]);
    // M01：run 台账收行（与落行同口径：内部阶段不记）。
    // status 映射：ok→finished / error→failed / aborted→stopped。
    if (visible) {
      try {
        db.markRunFinished(
          runId,
          status === 'ok' ? 'finished' : status === 'error' ? 'failed' : 'stopped'
        );
      } catch {
        // 台账失败不影响群聊主链路
      }
    }
    // P2：内部阶段的"能力"不是用户看到的这一轮，不记；
    // 其余每一棒都记 —— 群聊里谁给得出思考，正是这里最想知道的事。
    if (visible && !providerReceipt.notCalled && end.type === 'run_end' && end.capabilities) {
      try {
        db.saveCapabilityProfile(end.capabilities);
      } catch (e: any) {
        console.error('[Capability] 保存观测结果失败:', e?.message ?? e);
      }
    }

    const blocks = projector.blockList;
    // A206：失败回合只有 error 块、没有正文时，用错误文案兜底 content，
    // 否则群聊历史里这一棒会显示成一条空白消息。
    const text = textOfBlocks(blocks) || errorTextOfBlocks(blocks);
    let savedMessageId: string | undefined;

    // 先落库、再通报 turn_done：客户端一收到 turn_done 就可能去刷新会话，
    // 顺序反了会在那一瞬丢掉这一棒（探针实测踩过这个窗口）。
    // 内部阶段的原文不落库：刷新后用户不该看到一句没头没尾的 `ROUTE: xxx`
    if (deps.researchTrial) {
      return { text: formatText ? rawText : text, error: errorMsg, status, tokens: turnDone?.tokens,
        costUSD: turnDone?.cost, model: reportedModel, skipped: !!providerReceipt.notCalled };
    }
    if (internal) {
      console.log(`[Turn] ${agentId} 内部阶段 ${phase} 输出 ${text.length} 字（未落库、未推送）`);
    } else if (signal.aborted && blocks.length === 0) {
      // 客户端断开导致这一棒一个字都没产出：不落库，否则是个空气泡
      console.log(`[Turn] ${agentId} 被中止且无产出，跳过落库`);
    } else try {
      const tools = toolCallsOfBlocks(blocks);
      db.createMessage({
        id: messageId,
        session_id: session.id,
        role: 'assistant',
        content: text,
        model: (isolatedReview ? reportedModel ?? resolvedModel : resolvedModel) || null,
        author_agent_id: agentId,
        assistant_name: assistant?.name,
        // A user may have steered while this bubble was streaming.
        created_at: bubbleOpenedAt,
        tool_calls: tools.length > 0 ? JSON.stringify(tools) : null,
        blocks: blocks.length > 0 ? JSON.stringify(blocks) : null,
        kb_refs: kbInjection ? JSON.stringify(kbInjection.citations) : null,
        duration_ms: turnDone?.durationMs ?? null,
        cost: turnDone?.cost ?? null,
        tokens: turnDone?.tokens ?? null,
      }, { unread: status === 'ok' && !signal.aborted && !errorMsg });
      savedMessageId = messageId;
      if (saveMember && status === 'ok' && turnDone && memberToken && text.trim()) {
        try { saveMember(messageId, memberToken); }
        catch { console.warn('[GroupChat] 成员续接未保存，下轮使用近期群聊背景'); }
      }

      // Group and delegated runs are shared work, not personal training examples.
    } catch (dbError: any) {
      console.error(`[Turn] 保存 ${agentId} 的消息失败:`, dbError);
    }

    if (!savedMessageId) promptSuggestion?.controller.abort();
    else promptSuggestion?.observe(agentId, status, blocks, providerReceipt);
    if (!internal) {
      activeRuns.delete(runId);
      deps.emitFrame?.({
        type: 'turn_done',
        providerReceipt,
        agentId,
        messageId,
        runId,
        duration: turnDone?.durationMs,
        cost: turnDone?.cost,
        tokens: turnDone?.tokens,
      });
    }

    return { text: formatText ? rawText : text, error: errorMsg, status, messageId: savedMessageId, toolActivity,
      tokens: turnDone?.tokens, costUSD: turnDone?.cost, skipped: !!providerReceipt.notCalled,
      model: reportedModel ?? (isolatedReview ? undefined : resolvedModel) };
  };

  // 对外暴露的 runAgent：过并发信号量（A244 闸门①）。排队中的棒不计入
  // activeRuns——它还没开始跑，断线宽限与「停止」都不需要看见它。
  const runAgent: TurnRunner['runAgent'] = async (agentId, prompt, phase, round, formatText, control, transfer) => {
    const signal = control ? AbortSignal.any([deps.signal,control.signal]) : deps.signal;
    const slot = await teamScheduler.acquire({ session: session.id, agent: agentId, signal,
      maxConcurrent, reduceConcurrency: budget && (() => budget.pressure), deadline: deps.deadline });
    if ('error' in slot) {
      if (control?.signal.aborted) return {text:'',status:'aborted',error:'已停止此项'};
      refused = slot.error;
      if (!deps.signal.aborted) notify(slot.error);
      return { text: '', status: 'aborted', error: slot.error, skipped: true };
    }
    try {
      if (signal.aborted) return { text: '', status: 'aborted' };
      if (control?.superseded()) return { text: '', status:'aborted', superseded:true };
      if (control) prompt = control.prompt(prompt);
      const admission = budget?.reserve(agentId, phase, prompt);
      if (admission && 'error' in admission) return { text: '', status: 'aborted', error: admission.error, skipped: true };
      let result: AgentTurnResult | undefined;
      try {
        result = await runAgentImpl(agentId, prompt, phase, round, formatText, undefined, signal, control?.steering, transfer);
        return result;
      } finally {
        admission?.settle(result ?? {});
      }
    } finally {
      slot.release();
    }
  };

  return { runAgent, activeRuns, budget, get blocked() { return refused ?? budget?.blocked; },
    skipAgent: (id, phase, reason) => runAgentImpl(id, '', phase, undefined, undefined, reason) };
}
