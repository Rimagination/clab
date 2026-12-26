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
import { RunProjector } from './agents/projector.js';
import { finishTurnUsage, startTurnUsage } from './turn-records.js';
import { TeamBudget } from './team-budget.js';
import { teamScheduler } from './team-scheduler.js';
import { observeTurnText } from './agents/runTimingMeta.js';
import { FORMULA_REVIEW_PROMPT } from '../shared/formula-review.js';
import { isGroupReviewPhase } from '../shared/orchestration.js';
import { registry } from './agents/registry.js';
import { canEnforce } from './agents/permissions.js';
import { requestsGoodMotion } from './extensions/inject.js';
import { runProfileOf } from './agents/capability.js';
import { resolveStoredModelForAgent } from './model-routing.js';
import type { PermissionMode } from './agents/definitions.js';
import { publishRunEvent, runHub } from './run-hub.js';
import { isInternalPhase, type AgentTurnResult, type TurnPhase } from './orchestrator.js';
import { distillSkill } from './skill-distill.js';
import { buildRequestedKnowledgeContext } from './knowledge/request-context.js';
import { assistantClabToolsAvailable } from './assistant/availability.js';
import { CLAB_TOOLS_PROMPT } from './assistant-control.js';
import type { KnowledgeRequest } from './knowledge/request.js';
import { isKbToolEnabled } from './kb/optout.js';
import { buildMemoryInjection, type MemoryInjection } from './memstore/injector.js';
import { getScenario } from '../shared/scenarios.js';
import { errorTextOfBlocks, textOfBlocks, toolCallsOfBlocks, type RunEvent } from '../shared/blocks.js';
// auth 类错误（401/凭据失效）的自动善后：对该 Agent 立刻 re-probe 一次，
// 让名册尽快反映「需要登录」而不是继续挂「在线」。单聊走 /api/chat 的同款调用。
import { maybeReprobeOnAuthError } from './agents/auth-recovery.js';
import { classifyProviderFailure, mergeProviderReceipt, retainProviderFailure, type TurnProviderReceipt } from '../shared/turn-provider-receipt.js';
import type { TurnUsageReport } from '../shared/turn-usage.js';

export interface TurnRunnerDeps {
  /** 所属会话 */
  session: { id: string; model?: string | null; scenario_id?: string | null; cwd?: string | null; group_memory?: string | null };
  /** 本次请求指定的模型；缺省时逐 Agent 解析 */
  model?: string;
  pinnedModels?: Partial<Record<string, string>>;
  assistant?: { agentId: string; name: string; model?: string; sessionId: string };
  researchTrial?: boolean;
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
  /** 权限模式，原样交给适配器 */
  permissionMode?: PermissionMode;
  /** 场景 id：优先级高于会话绑定的 scenario_id */
  scenarioId?: string | null;
  /** 触发这一轮的原始用户输入 —— A39 技能沉淀靠它判断「这是不是一个可复用手法」 */
  triggerPrompt?: string;
  teamRound?: boolean;
  /** 从当前用户消息解析。脚本和内部编排阶段均不授予知识库权限。 */
  knowledgeRequest?: KnowledgeRequest | null;
  /** 中止信号：客户端断开时由调用方 abort */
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

export interface TurnRunner {
  readonly budget?: TeamBudget;
  readonly blocked?: string;
  skipAgent(agentId: string, phase: TurnPhase, reason: string): Promise<AgentTurnResult>;
  runAgent(
    agentId: string,
    prompt: string,
    phase: TurnPhase,
    round?: number,
    formatText?: (text: string) => string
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

  /** v1 Memory Store：已治理记忆（同步、本地库、首轮一次）。 */
  let storeMemo: MemoryInjection | null | undefined;
  const storeFor = (query: string): MemoryInjection | null => {
    if (storeMemo === undefined) {
      storeMemo = buildMemoryInjection({
        cwd: deps.cwd ?? session.cwd ?? null,
        intent: 'startup',
        query,
        sessionId: session.id,
      });
    }
    return storeMemo;
  };

  const runAgentImpl = async (
    agentId: string,
    prompt: string,
    phase: TurnPhase,
    round?: number,
    formatText?: (text: string) => string,
    skipReason?: string
  ): Promise<AgentTurnResult> => {
    const messageId = randomUUID();
    // 内部阶段（如 dispatch 的 route）只服务于编排决策：不建气泡、不落库。
    // 用户的可见叙述走 group_note，见 orchestrator.ts 的 INTERNAL_PHASES 注释。
    const internal = isInternalPhase(phase);
    const peer = phase === 'team-review' || phase === 'team-consult';
    const coordination = peer || (deps.teamRound && ['route', 'debate', 'converge', 'summary'].includes(phase));
    const isolatedReview = !!deps.isolatedTrial || isGroupReviewPhase(phase) || !!(coordination && registry.supportsIsolatedReview(agentId));
    const crossReadOnly = phase === 'cross-plan' || phase === 'cross-review' ||
      !!(coordination && (isolatedReview || canEnforce(agentId, 'plan')));
    const assistant = deps.assistant?.agentId === agentId ? deps.assistant : undefined;
    const clabTools = Boolean(assistant && !isolatedReview && !coordination && assistantClabToolsAvailable(agentId));
    // 旧会话可能存着已下线的模型名（如 `claude-sonnet-4`）。Tencent SDK 的
    // 失效名在这里回退 `undefined`，不传 `--model`，交给 SDK 自己的默认。
    const pinnedModel = assistant?.model ?? deps.pinnedModels?.[agentId];
    const resolvedModel = resolveStoredModelForAgent(agentId, pinnedModel || deps.model || session.model || undefined);
    const pinnedProblem = pinnedModel && resolvedModel !== pinnedModel ? `指定模型 ${pinnedModel} 当前不可用` : undefined;
    const visible = !internal && !deps.researchTrial;
    const blockedReason = skipReason || pinnedProblem || (peer && !crossReadOnly ? '成员无法保证只读协作' : undefined);

    /**
     * 每一棒一个独立的 run（E1）。
     *
     * 同一时刻可能有多路事件在跑（broadcast、以及 A41 工作流里的 waitAll），
     * 所以块序列必须按 run 隔离。`messageId` 就是气泡 id：前端靠 run_start
     * 把它和 runId 绑定，后续所有 block_* 事件只带 runId。
     */
    const runId = randomUUID();
    const agentSessionId = isolatedReview || peer ? runId : assistant?.sessionId ?? session.id;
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
    const kbInjection = knowledgeRequest
      ? await (requestedContext ??= buildRequestedKnowledgeContext(session.id, knowledgeRequest))
      : null;
    const injectedPrefix = isolatedReview || peer || blockedReason ? '' : [
      assistant && `你是本群的 Clab 私人助理，显示名为 ${JSON.stringify(assistant.name)}。用户问你是谁时，用这个名字自我介绍。按本轮分工要求处理请求，保留群聊的权限与工作目录。`,
      clabTools && CLAB_TOOLS_PROMPT,
      session.group_memory && `【本群记忆】\n${session.group_memory}\n【本群记忆结束】\n按当前任务要求使用上述背景与约定。`,
      !deps.researchTrial && !crossReadOnly && storeFor(deps.triggerPrompt || prompt)?.promptPrefix,
      kbInjection?.promptPrefix,
      visible && !formatText && deps.cwd && FORMULA_REVIEW_PROMPT,
    ]
      .filter(Boolean)
      .join('\n\n');
    const promptForAgent = injectedPrefix ? `${injectedPrefix}\n\n${prompt}` : prompt;

    // ── A244 闸门②：单棒空闲超时 ────────────────────────────────────
    // 一棒超过 idleTimeoutMs 没有任何事件（首字、正文、工具都算事件）就中止它。
    // 只杀这一棒（registry.abort 按 agentId+session 定位），不牵连同轮其他成员。
    const idleMs = deps.idleTimeoutMs ?? 0;
    let lastEventAt = Date.now();
    let idleTimer: ReturnType<typeof setInterval> | null = null;
    const armIdleWatch = () => {
      if (!idleMs || idleTimer) return;
      idleTimer = setInterval(() => {
        if (Date.now() - lastEventAt <= idleMs) return;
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
    const stream = !blockedReason && registry.stream(agentId, {
      sessionId: agentSessionId,
      prompt: promptForAgent,
      historySearchTool: knowledgeRequest?.sources.includes('history') === true && isKbToolEnabled(agentId),
      clabTools,
      goodMotion: visible && !isolatedReview && requestsGoodMotion(deps.triggerPrompt ?? prompt),
      isolatedReview,
      // 逐个成员解析模型：每个 Agent 的模型命名空间都不同，
      // 统一塞一个全局值必然把其中一部分成员直接打挂
      model: resolvedModel,
      // A225：群聊隔离时每个成员各用各的检出；未命中回落共享目录
      cwd: deps.cwdFor?.(agentId) || deps.cwd || process.cwd(),
      reasoningEffort: deps.reasoningEffort,
      permissionMode: crossReadOnly ? 'plan' : deps.permissionMode || 'default',
      liveWebSearch: phase === 'research-search' || phase === 'research-source-refresh',
      // 群聊/工作流同样受场景白名单约束：进了群不等于放开
      allowedTools: deps.allowedTools ?? allowedToolsFor(deps.scenarioId || undefined, session.scenario_id),
      /**
       * A209：群聊与工作流走的是另一条组装路径（这里），但**同样经过注册表**，
       * 所以不传也会拿到用户选的回答语言（`undefined` = 由注册表读偏好）。
       * 唯一的例外是内部阶段 `route`：它产出的是 `ROUTE: <id>` 机器令牌，
       * 掺进一句「始终用中文回答」只会干扰解析，显式钉成 `auto`。
       */
      answerLanguage: internal ? 'auto' : undefined,
      signal: deps.signal,
    });

    emit(projector.push({ type: 'init', sessionId: session.id, model: resolvedModel })
      .map(e => e.type === 'run_start' ? { ...e, phase, round, assistantName: assistant?.name } : e));
    if (!stream) {
      providerReceipt.notCalled = true;
      errorMsg = blockedReason || `Agent ${agentId} 不可用`;
      emit(projector.push({ type: 'error', message: errorMsg }));
    } else {
      armIdleWatch();
      if (kbInjection) emit([projector.kbRefs(kbInjection.citations)]);

      try {
        for await (const ev of stream) {
          // A217：零产出恢复的控制事件。群聊/工作流这条路径本来就不落
          // sdk_session_id（没有半空令牌要清），也不该把它交给投影器。
          if (ev.type === 'init' && ev.invalidateResumeToken) continue;
          performance.accept(ev);
          if (ev.type === 'init' && ev.receipt) providerReceipt = mergeProviderReceipt(providerReceipt, ev.receipt);
          if (ev.type === 'init' && ev.model) reportedModel = ev.model;
          lastEventAt = Date.now();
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
        errorMsg = err?.message || String(err);
        providerReceipt.failure = retainProviderFailure(providerReceipt.failure,
          classifyProviderFailure(errorMsg ?? '', err?.status ?? err?.statusCode,
            typeof err?.code === 'string' ? err.code : undefined));
        console.error(`[Turn] ${agentId} 异常:`, errorMsg);
        // 抛出型失败同样可能是鉴权错误（SDK 在握手期直接 throw 401），
        // 善后逻辑与事件型错误保持同一路径
        registry.recordError(agentId, errorMsg ?? '未知错误');
        maybeReprobeOnAuthError(agentId, errorMsg ?? '');
        emit(projector.push({ type: 'error', message: errorMsg ?? '未知错误' }));
      } finally {
        disarmIdleWatch();
      }
    }

    const status = deps.signal.aborted ? 'aborted' : errorMsg ? 'error' : 'ok';
    if (status === 'error' && !providerReceipt.failure && !providerReceipt.notCalled) providerReceipt.failure = classifyProviderFailure(errorMsg ?? '');
    finishTurnUsage(runId, providerReceipt.notCalled ? 'skipped' : status, turnDone ?? undefined, providerReceipt, performance.result());
    if (status === 'ok' && formatText) {
      emit(projector.push({ type: 'text', content: formatText(rawText) }));
    }
    const { closes, end } = projector.finish(status, turnDone ?? undefined);
    // closes 和 end 必须一起发：只发 closes 会让这个成员 run 永远停在活跃清单里，
    // 重连流也等不到 run_end；后续对旧 runId 的 stop 还可能误伤同一请求里的其他成员。
    emit([...closes, end.type === 'run_end' ? { ...end, providerReceipt } : end]);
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
    } else if (deps.signal.aborted && blocks.length === 0) {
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
        created_at: new Date().toISOString(),
        tool_calls: tools.length > 0 ? JSON.stringify(tools) : null,
        blocks: blocks.length > 0 ? JSON.stringify(blocks) : null,
        kb_refs: kbInjection ? JSON.stringify(kbInjection.citations) : null,
        duration_ms: turnDone?.durationMs ?? null,
        cost: turnDone?.cost ?? null,
        tokens: turnDone?.tokens ?? null,
      });
      savedMessageId = messageId;

      // A39：沉淀技能。内部阶段（ROUTE / 评审）不沉淀 ——
      // 那是编排器的中间话术，学它等于学一套黑话。
      if (!isolatedReview) {
        try {
          const r = distillSkill({
            prompt: deps.triggerPrompt ?? '',
            blocks,
            durationMs: turnDone?.durationMs ?? null,
            agentId,
            aborted: deps.signal.aborted,
            hadError: !!errorMsg,
          });
          if (r.status === 'created') console.log(`[Skill] 沉淀新技能：${r.name}`);
          else if (r.status === 'reused') console.log(`[Skill] 命中已有技能：${r.name}（第 ${r.uses} 次）`);
        } catch (e: any) {
          console.error('[Skill] 沉淀失败（不影响发言）:', e?.message ?? e);
        }
      }
    } catch (dbError: any) {
      console.error(`[Turn] 保存 ${agentId} 的消息失败:`, dbError);
    }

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
  const runAgent: TurnRunner['runAgent'] = async (agentId, prompt, phase, round, formatText) => {
    const slot = await teamScheduler.acquire({ session: session.id, agent: agentId, signal: deps.signal,
      maxConcurrent, reduceConcurrency: budget && (() => budget.pressure), deadline: deps.deadline });
    if ('error' in slot) {
      refused = slot.error;
      if (!deps.signal.aborted) notify(slot.error);
      return { text: '', status: 'aborted', error: slot.error, skipped: true };
    }
    try {
      if (deps.signal.aborted) return { text: '', status: 'aborted' };
      const admission = budget?.reserve(agentId, phase, prompt);
      if (admission && 'error' in admission) return { text: '', status: 'aborted', error: admission.error, skipped: true };
      let result: AgentTurnResult | undefined;
      try {
        result = await runAgentImpl(agentId, prompt, phase, round, formatText);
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
