/**
 * SDK 适配器：把 CodeBuddy / WorkBuddy 的 `query()` 包装成统一事件流。
 *
 * 这是唯一「一等公民」的适配器 —— 其他 CLI 都是它的降级替代。
 * 之所以要包装而不是继续内联在 /api/chat 里，是为了让上层（会话、群聊、
 * 任务分派）只面对一种接口，不必区分「这个 Agent 走 SDK 还是走子进程」。
 */

import { nativeEffort } from '../../../shared/model-effort.js';
import { randomUUID } from 'crypto';
import {
  query,
  unstable_v2_authenticate,
  unstable_v2_createSession,
  unstable_v2_resumeSession,
  type CanUseTool,
  type SdkSession,
} from '@tencent-ai/agent-sdk';
import { AsyncQueue, PendingReplies, linkAbort } from '../channel.js';
import { withMemoryContext } from '../../memory.js';
import { withAnswerLanguage } from '../../answer-language.js';
import { withExtensionsContext } from '../../extensions/inject.js';
import { SDK_PERMISSION_OPTIONS } from '../../../shared/permissions.js';
import { makeProvenance, type Provenance } from '../../../shared/provenance.js';
import { ASK_HOST, createCanUseToolBridge, hostApprovedMode, needsHostApproval, SessionApprovals } from './sdkApproval.js';
import { sdkGeneratedMedia, sdkToolResults, unlinkedSdkMedia } from './sdkToolResults.js';
import {
  createStreamTextState,
  isDuplicateWholeMessage,
  mapStreamTextEvent,
  takeStreamedText,
  takeStreamedThinking,
  takeStreamedTotalText,
  type StreamTextState,
} from './streamText.js';
import type {
  AgentDescriptor,
  AgentEvent,
  AgentProvider,
  AgentStatus,
  PermissionDecision,
  SendContext,
} from '../types.js';
import type { AgentDefinition } from '../definitions.js';
import { resolveSdkRuntime, sdkAuthChildFor, type SdkRuntime } from '../sdkRuntime.js';
import { applyWorkbuddyProfile, workbuddyKeyblobDisplay } from '../wbProductProfile.js';
import { kbMcpServerSpec, KB_MCP_SERVER_NAME } from '../../kb/tool.js';
import { clabControlChildEnv, clabStdioMcpEntry } from '../../assistant-control.js';
import { CLAB_MCP_SERVER_NAME } from '../../../shared/assistant-control.js';
import { workbuddyKeyblobInfo, formatLocalMinute } from '../credentialStatus.js';
import { appendFailureAdvice } from '../recovery.js';
import { workBuddyMessageReceipt } from '../provider-receipt.js';
// P5 修2：首内容等待说明的看门狗（与 claude/codex 同一份）
import { armWaitNote } from '../waitNote.js';
// A222：登录流全局单飞。探测必须先让路，且只在流活着时下发它的 URL。
import { activeLoginFlowAuthUrl, isLoginFlowActive } from '../loginFlow.js';
// A214：首字护栏。send() → 首条流事件是 SDK 通道唯一的「无限等」窗口，
// 2026-11-13 真机实锤（详见 firstTokenGuard.ts 顶部复盘）。
import {
  FIRST_TOKEN_TIMEOUT,
  FirstTokenGuard,
  firstResponseTimeoutMs,
  firstTokenTimeoutMessage,
} from './firstTokenGuard.js';
// A217：失败分类 → 安全恢复决策。纯函数层，适配器只负责执行。
import {
  classifySdkFailure,
  isCustomModelId,
  planTurnRecovery,
  resolveFallbackModel,
} from './turnRecovery.js';

/** 权限请求等待上限，与前端提示一致 */
const PERMISSION_TIMEOUT = 5 * 60 * 1000;

/**
 * 登录等待预算。
 *
 * SDK 默认等 300 秒（auth.js `timeout = 300000`）：未登录时会先给 authUrl，
 * 然后一直挂在那里等用户点完。对「探测」来说这是不可接受的 —— 名册会卡 5 分钟。
 * 收到 authUrl 就已经知道「没登录」了，所以这里把等待压到 8 秒：
 * 期间真的完成登录就返回 ready；没完成就按「未登录」返回，并带上登录地址。
 */
export const SDK_LOGIN_WAIT_MS = 8_000;

/** SDK transport 的 initialize 控制请求默认 60s 后抛这个错误（A178 实测） */
export function isInitializeTimeout(message: string): boolean {
  return /Request timeout:\s*initialize|initialize.*timed out|initialize.*超时/i.test(message);
}

/**
 * A178：SDK 探测失败的四态分类。
 *
 * 明确区分「凭据被拒绝」和「探测动作失败」：
 * - 401/403/invalid key/token expired → 凭据无效
 * - initialize / request timeout → 探测超时（不是未登录）
 * - 其它 → 探测失败
 */
export function classifySdkProbeFailure(
  message: string
): 'timeout' | 'credential-invalid' | 'probe-failed' {
  if (isInitializeTimeout(message)) return 'timeout';
  if (
    /401|403|unauthorized|invalid\s*(api\s*)?(key|token)|token\s*(expired|invalid)|凭据(无效|失效)|认证失败/i.test(
      message
    )
  ) {
    return 'credential-invalid';
  }
  if (/timed? out|timeout|超时/i.test(message)) return 'timeout';
  return 'probe-failed';
} 

const DEFAULT_SYSTEM_PROMPT =
  '你是一个专业的 AI 助手，善于帮助用户解决各种问题。请用简洁清晰的方式回答。';

// ============= A107：会话池 =============
//
// 为什么需要它：`query()` 是 one-shot —— 每轮 `send()` 都新建一个 Query，
// 构造即 spawn 24MB 的 CLI 进程，收到第一个 `result` 后 `transport.close()`
// 把进程杀掉（`lib/query.js` createIterator 的 finally）。于是「自我介绍」
// 这种一句话对话，实测也要 13~15s（本机 live：起到 initialize 握手完成
// 14.7s），钱全花在冷启动税上，模型本身反而只要几百毫秒（同机器上
// opencode 免费模型 0.7s 回话，可作对照）。
//
// SDK 同时导出 `unstable_v2_createSession`（SessionImpl，`lib/session.js`）：
// 进程不随 `result` 退出，`send()`/`stream()` 可以一轮轮往下走，还带
// `interrupt()` / `setModel()` / `setPermissionMode()` / `prewarm()`。
// 本池子按「我们的会话 id」缓存会话对象，让第 2 条消息起只付模型推理的钱。
//
// 三条边界（写下来避免以后误判）：
// 1. **同一会话的发送必须串行**。CLI 一个进程同时只跑一个 prompt，且
//    `send()` 里的 `discardPendingMessages()` 会丢弃缓冲消息 —— 并发发两条
//    等于把上一条的回复冲掉。所以每个池条目挂一条 promise 链排队。
// 2. **配置变了分两档处理**。model / permissionMode 是热更新
//    （setModel / setPermissionMode，SDK 未连接时改成 CLI 参数、已连接时发
//    控制请求）；cwd / systemPrompt 变了我们关旧建新，并用旧 CLI session id
//    `resumeSession()` 把上下文接回去 —— 直接丢弃的话用户会觉得「它失忆了」。
// 3. **结构性失败即驱逐**。进程死了 / 会话失效就把条目丢掉，下一条消息
//    自动重建（resumeToken 还在，上下文不丢）。不做轮内重试 —— prompt 可能
//    已经在 CLI 侧执行了一半，重放有双重副作用风险。

/** 池开关：`CLAB_SDK_SESSION_POOL=0` 退回旧的 one-shot 路径（发布回退用） */
const SESSION_POOL_ENABLED = process.env.CLAB_SDK_SESSION_POOL !== '0';

/**
 * 池路径的 per-agent 闸门。
 *
 * 2026-11-26 实测（WorkBuddy）：直连 WorkBuddy 单聊走池正常，但从群聊
 * （turn-runner 路径）进入时池化会话首字永远不返回；同一请求把
 * `CLAB_SDK_SESSION_POOL=0` 切到 one-shot 后立刻成功。根因在 SDK 池化
 * 会话的上下文/预热差异（尚未定位到上游内部），在修好之前对 WorkBuddy
 * 统一走 one-shot：冷启动 ~5s，换来「群聊/单聊都可复现成功」。
 * 其他 SDK Agent（Claude/Codex/OpenCode）不受影响，继续用池。
 */
function poolEnabledFor(agentId: string): boolean {
  // 2026-11-26：模型兜底修复后重新评估——WorkBuddy 已可复用池化会话。
  // one-shot 在「连续多棒」的 supervisor 流程里反复 initialize 会超时，
  // 池化复用同一条 CLI 反而更稳。若再观察到首字挂起，回退点就是这里。
  if (!SESSION_POOL_ENABLED) return false;
  void agentId;
  return true;
}

/**
 * SDK 侧模型兜底（2026-11-26 实测）。
 *
 * WorkBuddy 的 SDK 默认模型名是 `default-model`，但账号目录里没有它 ——
 * 直接发消息会 400 `model [default-model] service info not found`。
 * 模型目录（/api/models）给出的默认是 `hy4flash-free`，这里对齐它：
 * 只在调用方没指定模型时兜底，不覆盖用户选择。
 */
function resolvedSdkModel(agentId: string, requested?: string | null): string | undefined {
  const r = requested?.trim();
  // 注意：model-routing 对腾讯 SDK 在「未选择」时会返回字面量 `default-model`
  //（SDK_DEFAULT_MODEL），它不是账号目录里的真实模型 —— 落在兜底里一并处理。
  const unset = !r || r === 'default-model';
  // hy4flash-free 是免费档，实测排队 >120s；fast-model 同账号可用且 ~5s 返回
  if (agentId === 'workbuddy' && unset) return 'fast-model';
  return r || undefined;
}
/**
 * 验证/CI 注入桩 CLI 的钩子（`CLAB_CODEBUDDY_CLI=<路径>` → SDK 的
 * `pathToCodebuddyCode`）。A107 的验证脚本靠它把 SDK 指向讲真协议的桩
 * 二进制，从而不起真 CLI 也能跑通池逻辑。生产环境永远不该设置它。
 *
 * ⚠️ 必须是**运行时读取**——模块级常量会在 import 时固化，验证脚本
 * 在 import 之后才设 env，模块级常量永远读不到。
 */
export function cliOverride(): string | undefined {
  return process.env.CLAB_CODEBUDDY_CLI || undefined;
}
/** 空闲多久后回收 CLI 进程（每个 ≈24MB 内存 + 一个 node 进程） */
const SESSION_IDLE_MS = 10 * 60 * 1000;
/** 池上限：同时活着的 CLI 进程数（LRU 淘汰） */
const SESSION_POOL_MAX = 3;
/** 空闲清扫间隔 */
const SESSION_SWEEP_MS = 60 * 1000;
/**
 * 预热超时。
 *
 * 预热是「提前 spawn 进程」，正常情况下十几秒内完事（本机实测冷启动
 * 14.7s，代理拖慢时会到 30s+）。但如果 CLI 卡在启动阶段（等鉴权、等网络），
 * 这个 Promise 会一直悬着 —— 而首条消息的 `transport()` 正好会 await 它，
 * 于是「预热」反而把第一条消息拖死。所以超时就丢弃条目（连带杀掉进程），
 * 让首条消息回到「自己起进程」的老路：慢，但一定能出结果。
 */
const PREWARM_TIMEOUT = 60 * 1000;

interface PoolEntry {
  session: SdkSession;
  /** 当前这一轮的上下文。钩子随会话创建，权限与附件要按轮读取 */
  turn: { current?: SendContext };
  /** 建池时的配置键（cwd/model/permissionMode/systemPrompt 指纹） */
  configKey: string;
  /** CLI 侧 session id（init 消息带回），跨重启 resume 与保上下文都用它 */
  cliSessionId: string | null;
  /**
   * CLI 侧是否存在可续接的原生会话：由 resume 创建，或本轮拿到了 result。
   * 新建/预热时 SDK 生成的是一个还没有 transcript 的占位 id，不能拿去 resume。
   */
  hasNativeSession: boolean;
  /** 正在跑的那一轮的身份牌与中断器；没在跑就是 null */
  inflightToken: object | null;
  inflightInterrupt: (() => void) | null;
}

/**
 * 一个会话的槽位。
 *
 * 为什么「串行链」挂在槽位上而不是条目上（A109）：配置变化需要重建进程时，
 * 重建必须发生在**上一轮跑完之后**。A107 把链挂在条目上，于是新消息一到就
 * 在 `acquireEntry` 里当场关掉旧会话 —— 如果那时正好有一轮在跑，那一轮会被
 * 当成「CLI 进程提前结束」报错，用户看到的是「回答到一半突然断了」。
 * 把链提到会话层，重建就自然落在链里，串行与重建都不再和「正在跑」抢。
 */
interface SessionSlot {
  /** 当前池条目；被驱逐/重建期间为 null */
  entry: PoolEntry | null;
  /** 本会话的发送链：上一轮没跑完，后一轮在这条链上排队 */
  chain: Promise<void>;
  /** 排队中 + 正在跑的轮次数。>0 时这个槽位不能被清扫/LRU 回收 */
  busy: number;
  /** 最后一次有动作的时间（建条目 / 开轮 / 收轮） */
  lastUsedAt: number;
}

// WorkBuddy 0.3.304 reuses the wrapper's approval ID for the inner media tool.
// Expose the real tool at startup for these requests. It still goes through canUseTool.
export function directWorkbuddyMedia(ctx: SendContext, agentId?: string): boolean {
  if (agentId !== 'workbuddy' || ctx.conversationOnly || ctx.allowedTools?.length === 0 ||
      process.env.CODEBUDDY_DEFER_TOOL_LOADING !== undefined) return false;
  return /生图|出图|[文图]生视频|画一?[张幅只个]|(?:生成|绘制|制作|做|创建|渲染).{0,24}(?:图|视频|短片|海报|插画|封面)/.test(ctx.prompt)
    || /\b(?:ImageGen|VideoGen|text-to-video|image-to-video)\b/i.test(ctx.prompt)
    || /\b(?:generate|draw|create|make|render)\b.{0,48}\b(?:images?|videos?|pictures?|illustrations?|posters?)\b/i.test(ctx.prompt);
}

/** 配置键：哪一项变了决定「热更新」还是「重建」，所以必须能按项拆。
 *  导出供验证脚本做纯函数层断言（L1）。
 *
 *  `agentId` 可选（A167）：传了就把技能清单也算进签名 —— 用户在「扩展」里
 *  改了技能之后，长驻会话必须重建才吃到新清单，否则要等下次重启。
 *  **不传则完全不碰扩展层**，保持 `verify-a107` 那条纯函数断言（不读库、不碰 fs）
 *  仍然成立。 */
export function configKeyOf(ctx: SendContext, agentId?: string): string {
  const base = ctx.pureMode
    ? (ctx.systemPrompt || DEFAULT_SYSTEM_PROMPT)
    : withMemoryContext(ctx.systemPrompt || DEFAULT_SYSTEM_PROMPT, ctx.memoryCwd);
  // A209：回答语言也进指纹 —— 用户改了档位之后，长驻会话必须重建才能吃到新指令，
  // 否则要等下一个结构变更（表现是「改了设置，旧会话还按老语言答」）。
  const sys = ctx.pureMode
    ? base
    : withAnswerLanguage(agentId && !ctx.textOnlyRequest ? withExtensionsContext(base, agentId) : base, ctx.answerLanguage);
  return [
    ctx.cwd || process.cwd(),
    ctx.model ?? '',
    ctx.permissionMode || 'default',
    // systemPrompt 动辄几百字节，哈希成短指纹；djb2 足够（仅用于判等）
    String(sys.length) + ':' + Array.from(sys).reduce((h, c) => ((h << 5) - h + c.codePointAt(0)!) | 0, 5381).toString(36),
    // 放在固定下标 4：configDiff 比较 a[4]，history / clab 任一开关变化都要判为 structural
    ctx.clabTools ? (ctx.historySearchTool ? 'history+clab' : 'clab') : ctx.historySearchTool ? 'history' : '',
    nativeEffort('workbuddy', ctx.reasoningEffort) ?? '',
    directWorkbuddyMedia(ctx, agentId) ? 'direct-media' : '',
  ].join('\n');
}

/** SDK 会自行放行读取类工具。需要裁决的调用先由钩子转成询问，再走 canUseTool。 */
function fileHooks(turn: () => SendContext | undefined) {
  return { PreToolUse: [{ hooks: [async (input: { tool_name?: string; tool_input?: unknown }) => {
    const ctx = turn();
    return ctx && input.tool_name && needsHostApproval(ctx, input.tool_name, input.tool_input) ? ASK_HOST : {};
  }] }] };
}

/** 两个配置键的差异档位。导出供验证脚本做纯函数层断言（L1）。 */
export function configDiff(oldKey: string, newKey: string): 'same' | 'mode-only' | 'structural' {
  if (oldKey === newKey) return 'same';
  const a = oldKey.split('\n');
  const b = newKey.split('\n');
  // 只有 model / permissionMode 变 → 热更新；cwd / systemPrompt 变 → 重建
  return a[0] === b[0] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5] && a[6] === b[6] ? 'mode-only' : 'structural';
}

/**
 * A222 / C：把「本地有登录态但被拒」与「从没登录过」分开。
 *
 * 2026-11-13 真机：用户桌面端明明登录着，名册却写「未登录」，于是他反复去
 * 登录一个本来就在的账号。真相是 `~/.workbuddy-ai/keyblob` 存在（11-09 后没再
 * 刷新），但 CLI 的 `AuthRefresh` 连续 401 / `account list is empty` —— 这是
 * **会话令牌失效或被另一个账号顶掉**，不是「从未登录」。两者恢复动作不同：
 * 前者要在桌面端重新登录并避免再点旧链接，后者才是首次登录。
 *
 * 判据只用两个可观测信号，不去猜 CLI 内部实现：
 *   - 本地登录态文件存在 ⇒ 一定不是「从没登录过」；
 *   - 没有文件但错误明确是 401 / refresh 失败 / 并发登出 ⇒ 同样按失效处理。
 */
export type WorkbuddyLoginState = 'never-logged-in' | 'session-invalid';

export function classifyWorkbuddyLoginState(input: {
  keyblobExists: boolean;
  message?: string;
}): WorkbuddyLoginState {
  if (input.keyblobExists) return 'session-invalid';
  if (
    /401|403|unauthorized|account list is empty|concurrent logout|superseded|refresh.*fail|token.*(expired|invalid)/i.test(
      input.message ?? ''
    )
  ) {
    return 'session-invalid';
  }
  return 'never-logged-in';
}

/**
 * 旧导出保留兼容，但**不再返回探测遗留的一次性 URL**。
 * A222 起唯一可下发的登录地址来自还活着的 `loginFlow`。
 * （`claude-sdk.ts` 的注释把它当探测辅助，语义现在由 loginFlow 承担。）
 */
export function getLastAuthUrl(): string | null {
  return activeLoginFlowAuthUrl();
}

export class SdkAdapter implements AgentProvider {
  readonly descriptor: AgentDescriptor;
  /**
   * A155：产品运行参数（environment / endpoint / env）。
   *
   * 一个适配器实例只对应一个 Agent，所以在这里展开一次就够。展开交给
   * `resolveSdkRuntime`（与 `server/index.ts` 的模型/登录检查共用同一份逻辑），
   * 避免「适配器一套、HTTP 路由又一套」——那种分叉最后一定只修好一处。
   */
  private readonly runtime: SdkRuntime;

  /** 正在运行的调用：sessionId → 中止控制 */
  private active = new Map<string, { abort: () => void }>();
  /** 待答复的权限请求 */
  private replies = new PendingReplies<PermissionDecision>();
  /**
   * 「本会话始终允许 / 始终拒绝」的记忆（P4）。
   *
   * SDK 没有持久化审批决定的 API，只能由适配器自己记住工具名。
   * 作用域是「本会话 + 本次应用运行」—— 界面上每个始终选项的 note 都写了
   * 这条边界，不能让它悄悄跨会话或跨重启生效。
   *
   * 记忆不能跳过门禁：`rm -rf /` 这类高危检查在白名单与记忆**之前**，
   * 所以「始终允许」也不可能放行危险操作。
   */
  private approvalMemory = new SessionApprovals();
  /** 探测缓存（避免每次刷新名册都跑一次鉴权） */
  private status: AgentStatus | null = null;
  /**
   * A222：**本次**探测收到的登录地址，探测开头必清空。
   *
   * 原来是模块级 `let lastAuthUrl`，被所有适配器实例共享、且只在成功分支清空：
   * 于是 21:44 那次 8 秒探测生成的 `state=063e4899…` 到 22:02 还挂在名册上，
   * 而生成它的 CLI（pid 20232）早已退出 —— 用户点的是一个永远收不到回调的
   * 死链接。改成实例字段 + 每轮清空后，「失败分支复用旧 URL」这条路径消失。
   */
  private probeAuthUrl: string | null = null;
  /** A107/A109：长驻会话池：我们的会话 id → 槽位（条目 + 串行链） */
  private slots = new Map<string, SessionSlot>();
  /** 空闲清扫定时器（整个适配器一个就够） */
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(def: AgentDefinition) {
    this.descriptor = def.descriptor;
    this.runtime = resolveSdkRuntime(applyWorkbuddyProfile(def.sdk, def.descriptor.id));
  }

  // ============= 探测 =============

  /**
   * P0：SDK 探测结论的溯源。
   *
   * 用户报的现象是「一直显示同一个账号，而且是过时的凭据或登录态」。
   * 根因是 `unstable_v2_authenticate` 只读 CLI 本地缓存的 account，
   * 不发任何业务请求 —— 桌面端天天活跃，keyblob 却可能几个月没刷新。
   * 所以这里 `verified` 恒为 false，并把「这次探测是什么时候发生的」显式
   * 带出去；界面上「探测于 N 天前 · 未校验」才是这句状态说明的可信范围。
   */
  private authProvenance(nowIso: string, envOk: boolean): Provenance {
    const at = Date.parse(nowIso);
    return makeProvenance(
      envOk
        ? '进程环境变量 CODEBUDDY_API_KEY / CODEBUDDY_AUTH_TOKEN'
        // A211：登录态文件名必须跟着生效的产品版本走。写死 ~/.workbuddy 会让
        // 用户切到国际版后仍去翻一份几个月没更新的旧 keyblob（401 的根因之一）。
        : `WorkBuddy SDK unstable_v2_authenticate（CLI 本地缓存）+ ${workbuddyKeyblobDisplay()}`,
      {
        probedAt: Number.isFinite(at) ? at : Date.now(),
        verified: false,
        note: '只读本地登录态缓存，未发起业务请求校验；账号是否有效以服务方为准',
      }
    );
  }

  /** A222/C：本次「需要登录」是从没登录过，还是本地会话失效 */
  private loginStateOf(message?: string): WorkbuddyLoginState {
    if (this.descriptor.id !== 'workbuddy') return 'never-logged-in';
    return classifyWorkbuddyLoginState({
      keyblobExists: Boolean(workbuddyKeyblobInfo().exists),
      message,
    });
  }

  /** 统一构造 needs-auth：状态词、文案、URL 三处同源，避免各分支各自漂移 */
  private needsAuthStatus(
    now: string,
    message: string,
    extra: Partial<AgentStatus> = {}
  ): AgentStatus {
    const sessionInvalid = this.loginStateOf(message) === 'session-invalid';
    return {
      availability: 'needs-auth',
      installed: true,
      message: sessionInvalid
        ? '本地登录态已失效（令牌过期或账号被顶替）：点「去登录」重新授权，再点「重新检测」'
        : message,
      ...(this.probeAuthUrl ? { authUrl: this.probeAuthUrl } : {}),
      ...(sessionInvalid ? { probeState: 'session-invalid' as const } : {}),
      probedAt: now,
      ...extra,
    };
  }

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();

    // A222：上一轮探测拿到的一次性登录地址一律作废。它原来存在模块级全局里，
    // 21:44 生成的 state 到 22:02 还挂在「去登录」按钮上（CLI 早已退出）。
    this.probeAuthUrl = null;

    // A222：全局单飞。有登录流在跑就**绝不再起第二个 CLI** —— 它们共用
    // ~/.workbuddy-ai 一份会话文件，真机上 10+ 个 state 互相顶掉登录成功。
    // 这里把活着的流的 URL 直接挂到状态上，按钮因此永远指向能收回调的地址。
    if (isLoginFlowActive()) {
      const live = activeLoginFlowAuthUrl();
      const state = this.loginStateOf();
      const envOk = Boolean(
        process.env.CODEBUDDY_API_KEY || process.env.CODEBUDDY_AUTH_TOKEN
      );
      this.status = {
        availability: 'needs-auth',
        installed: true,
        message: state === 'session-invalid'
          ? '本地登录态已失效，正在等待浏览器完成登录…'
          : '正在等待浏览器完成登录…',
        ...(live ? { authUrl: live } : {}),
        ...(state === 'session-invalid' ? { probeState: 'session-invalid' as const } : {}),
        probedAt: now,
        provenance: this.authProvenance(now, envOk),
      };
      return this.status;
    }

    // 2026-10-30：内置 CLI 已从安装包排除，需本机自行安装。
    // bootstrap.cjs 会探测并注入 CODEBUDDY_CODE_PATH；没注入就是没找到。
    const hasCli = Boolean(
      process.env.CODEBUDDY_CODE_PATH || process.env.CLAB_CODEBUDDY_CLI
    );

    // 环境变量配置的凭据最优先，无需网络往返
    const envOk = Boolean(
      process.env.CODEBUDDY_API_KEY || process.env.CODEBUDDY_AUTH_TOKEN
    );

    let needsLogin = false;
    /** 本次探测里是否真的收到过 authUrl —— 用它区分「没登录」和「initialize 超时」 */
    let authUrlSeen = false;

    const authenticateOnce = async () => {
      needsLogin = false;
      authUrlSeen = false;
      // A155：以前这里写死 `environment: 'external'`，所以 WorkBuddy 查的是
      // CodeBuddy 国际站的登录态 —— 用户明明登录了 WorkBuddy，名册却显示未登录。
      // `this.runtime` 带着 internal / workbuddy.cn / ~/.workbuddy 三项。
      // A231：authenticate 不透传 settingSources，子进程拿 SDK 默认 none
      // 会「看不见登录态」—— 必须再套 sdkAuthChildFor 的 shim（见 sdkRuntime.ts）。
      return unstable_v2_authenticate({
        ...this.runtime,
        ...sdkAuthChildFor(this.runtime),
        // A178：把 SDK 默认的 300 秒登录等待压到 8 秒（见 SDK_LOGIN_WAIT_MS）
        timeout: SDK_LOGIN_WAIT_MS,
        onAuthUrl: async (authState: { authUrl?: string }) => {
          needsLogin = true;
          authUrlSeen = true;
          if (authState?.authUrl) this.probeAuthUrl = authState.authUrl;
        },
      });
    };

    try {
      let result: Awaited<ReturnType<typeof authenticateOnce>>;
      try {
        result = await authenticateOnce();
      } catch (err) {
        const firstMessage = (err as Error)?.message || String(err);
        /**
         * A178 实测结论：WorkBuddy SDK 的 initialize 走
         * `sendControlRequest`，默认 60000ms 后抛 `Request timeout: initialize`。
         * 本机冷启动第一次必现（实测 60001ms），紧接着重试一次只需约 31s
         * 并成功返回已登录用户（示例邮箱 dev@example.com）。
         *
         * 因此这里对「initialize 超时」自动再试一次：不把一次冷启动的
         * 偶发失败直接判成「未登录」，否则用户会去重登一个本来就好的账号。
         * 只对 initialize 超时重试，避免网络坏掉时形成 2×60s 的死等。
         */
        if (!isInitializeTimeout(firstMessage) || !hasCli) throw err;
        console.warn('[SDK] initialize 超时，自动重试一次（A178 冷启动补偿）');
        try {
          result = await authenticateOnce();
        } catch (retryErr) {
          throw Object.assign(retryErr as Error, { __probeRetried: true, __firstMessage: firstMessage });
        }
      }

      const userinfo = (result as { userinfo?: { userName?: string } } | undefined)?.userinfo;

      if (needsLogin) {
        // 结构化地址由 needsAuthStatus 统一挂（本轮的，不是上轮的）
        this.status = this.needsAuthStatus(now, '未登录，请先完成登录');
      } else {
        this.probeAuthUrl = null;
        // 2026-11：不再说「已登录」。SDK 的 authenticate 只返回 CLI 本地缓存的
        // account，不发业务请求；而 WorkBuddy 的 keyblob 可能早已停止刷新
        // （实测停在 2026-09-24，桌面端却每天活跃）。所以把「本地登录态」
        // 与「keyblob 最后更新时间」一起给出，让用户自己判断是否可信。
        const kb =
          this.descriptor.id === 'workbuddy' ? workbuddyKeyblobInfo() : null;
        const kbNote = kb
          ? `keyblob 文件时间 ${kb.exists ? formatLocalMinute(kb.mtime) : '未找到'}（仅供参考）`
          : '';
        const summary = envOk
          ? '已通过环境变量配置凭据'
          : userinfo?.userName
            ? `检测到本地登录态：${userinfo.userName}`
            : '检测到本地登录态';
        const detail = ['未校验', kbNote].filter(Boolean).join('；');
        this.status = {
          availability: 'ready',
          installed: true,
          message: `${summary}（${detail}）`,
          statusSummary: summary,
          statusDetail: detail,
          probedAt: now,
        };
      }
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      const retried = Boolean((err as { __probeRetried?: boolean }).__probeRetried);

      // CLI 缺失是独立状态，比「鉴权失败」更前置：用户需要先装 CLI 才能谈登录。
      const cliMissing =
        !hasCli &&
        (message.includes('CodeBuddy CLI not found') ||
          message.includes('CLI not found'));
      if (cliMissing) {
        this.status = {
          availability: 'not-installed',
          installed: false,
          message:
            '未检测到 SDK 内置 CLI。请安装 CodeBuddy CLI 并确保 codebuddy 在 PATH 中，' +
            '或设置环境变量 CODEBUDDY_CODE_PATH 指向可执行文件。',
          probedAt: now,
        };
        return this.status;
      }

      if (envOk) {
        this.status = {
          availability: 'ready',
          installed: true,
          message: '已通过环境变量配置凭据（未校验）',
          probedAt: now,
        };
      } else {
        // A178：状态词必须能区分「没登录 / 凭据无效 / 超时 / 探测失败」。
        // SDK 的 initialize 超时属于**探测动作失败**，不是「未登录」：
        // 实测账号已经登录，只是冷启动没在 SDK 自己的 60 秒内完成。
        //
        // 反过来，只要本次探测真的收到了 authUrl，就说明 CLI 明确地说
        // 「需要登录」；哪怕之后因为 8 秒登录等待超时而抛出
        // `Authentication timed out`，也应归到「未登录」而不是「探测超时」。
        const probeState = classifySdkProbeFailure(message);
        if (authUrlSeen) {
          this.status = this.needsAuthStatus(
            now,
            '未登录，请先在 WorkBuddy 桌面客户端登录（或点「去登录」完成授权）'
          );
        } else if (probeState === 'timeout') {
          this.status = {
            availability: 'unknown',
            installed: true,
            message: retried
              ? `探测超时：SDK 冷启动 initialize 连续两次未在 60 秒内返回（已自动重试）。请稍后点「重新探测」`
              : `探测超时：SDK 冷启动 initialize 未在 60 秒内返回。请稍后点「重新探测」`,
            probeState: 'timeout',
            probedAt: now,
          };
        } else if (probeState === 'credential-invalid') {
          this.status = {
            availability: 'needs-auth',
            installed: true,
            message: appendFailureAdvice(
              this.descriptor.id,
              `凭据无效：${message}`
            ),
            probeState: 'credential-invalid',
            ...(this.probeAuthUrl ? { authUrl: this.probeAuthUrl } : {}),
            probedAt: now,
          };
        } else {
          // A222：旧实现在这里把**上一次**探测的 authUrl 翻出来继续下发，
          // 于是「探测失败」也会挂一个早已失效的登录按钮。本轮没收到
          // authUrl 就老实报探测失败，不给假入口。
          this.status = {
            availability: 'needs-auth',
            installed: true,
            message: appendFailureAdvice(this.descriptor.id, `探测失败：${message}`),
            probeState: 'probe-failed',
            probedAt: now,
          };
        }
      }
    }

    /* 统一补溯源。`not-installed`（连 CLI 都没有）与 `timeout`（这次根本没
       观测到任何账号信息）不是在陈述登录态，不挂这一行，免得名册里每个
       Agent 都多一句与它无关的话。cliMissing 那条提前 return，也走不到这里。 */
    if (
      this.status &&
      this.status.availability !== 'not-installed' &&
      this.status.probeState !== 'timeout'
    ) {
      this.status = { ...this.status, provenance: this.authProvenance(now, envOk) };
    }
    return this.status;
  }

  // ============= 调用 =============

  private configuredReceipt(model?: string) {
    let providerHost: string | undefined;
    if (this.runtime.endpoint && !isCustomModelId(model)) {
      try { providerHost = new URL(this.runtime.endpoint).host; } catch { /* No recorded endpoint. */ }
    }
    return { source: 'agent' as const, providerHost, requestedModel: model };
  }

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    const queue = new AsyncQueue<AgentEvent>();
    const sessionId = ctx.sessionId;
    let aborted = false;

    // 这一轮的身份牌：abort 时用来确认「正在跑的是不是我这轮」。
    // 必须声明在 abort 闭包**之前** —— linkAbort 遇到「信号已中止」会
    // 同步立刻调 handler，闭包后声明会踩 TDZ。
    const turnToken = {};

    const abort = () => {
      aborted = true;
      // 只清本会话的待答复项。这张表是**整个适配器共享**的，早先无条件
      // clear() 会把别的会话正在等的权限弹窗一起清掉 —— 而清掉之后那个
      // Promise 永远不兑现（见 PendingReplies.clear 的注释），那一轮就静默挂死。
      this.replies.clear(sessionId);
      // A107：中断 CLI 侧正在跑的这一轮（interrupt 控制请求）。
      // 进程不杀 —— 留给下一条消息复用，这才是池子的意义。
      // 身份牌比对不能省：同一会话的轮次是排队跑的，abort 这一轮时
      // 正在跑着的可能是**另一条** send() 的轮次，不能抢别人的中断。
      const entry = this.slots.get(sessionId)?.entry;
      if (entry && entry.inflightToken === turnToken && entry.inflightInterrupt) {
        const interrupt = entry.inflightInterrupt;
        entry.inflightInterrupt = null;
        entry.inflightToken = null;
        interrupt();
      }
      queue.close();
    };
    this.active.set(sessionId, { abort });
    const unlinkAbort = linkAbort(ctx.signal, abort);

    // ---- 权限桥接：SDK 回调 → 事件流 → 前端答复 ----
    // 四道闸门（白名单 / 门禁 / bypass / 始终记忆）收敛在 sdkApproval，
    // Claude 适配器走同一份实现 —— 两家 SDK 各写一套必然有一处被改漏。
    const canUseTool: CanUseTool = createCanUseToolBridge({
      queue,
      replies: this.replies,
      memory: this.approvalMemory.forTurn(sessionId, ctx.permissionMode),
      ctx,
      sessionId,
      // 持久授权的键之一（2026-11-12）：一个适配器实例只对应一个 Agent
      agentId: this.descriptor.id,
      options: SDK_PERMISSION_OPTIONS,
      expiresInMs: PERMISSION_TIMEOUT,
    }) as CanUseTool;

    const started = Date.now();

    // ---- A107：池路径（默认）或 one-shot 回退 ----
    // 两条路共用一套消息映射（mapSdkMessage），差别只在「进程复用与否」。
    // 注意：轮次挂在槽位的 promise 链上排队，但**不能** await 它再抽队列 ——
    // 队列必须与轮次并发抽干，否则 SSE 要等整轮结束才吐字，流式就白做了。
    if (!(ctx.chatKind === 'group' && !ctx.groupMember) &&
        poolEnabledFor(this.descriptor.id) && typeof unstable_v2_createSession === 'function') {
      const slot = this.slotFor(sessionId);
      // 排队这一刻就算「在用」：清扫与 LRU 都不许在这期间把条目关掉，
      // 否则排队中的轮次醒来会撞上一个已关闭的会话（A109）
      slot.busy += 1;
      slot.lastUsedAt = Date.now();
      const turn = slot.chain.then(() =>
        this.runPooledTurn(slot, ctx, queue, canUseTool, turnToken, () => aborted, started)
      );
      // 链子只承载「排队与跑完」，错误在轮次内部已经转成 error 事件，
      // 这里再 catch 一次只是为了不让链条带 rejected 状态往下传
      slot.chain = turn
        .catch(() => {})
        .finally(() => {
          slot.busy = Math.max(0, slot.busy - 1);
          slot.lastUsedAt = Date.now();
          this.releaseIfIdle(sessionId, slot);
        });
    } else {
      void this.runOneShotTurn(ctx, queue, canUseTool, () => aborted, started);
    }

    try {
      for await (const ev of queue) yield ev;
    } catch (err) {
      yield { type: 'error', message: (err as Error).message || String(err) };
    } finally {
      unlinkAbort();
      this.replies.clear(sessionId);
      // 身份比对：同一会话的第二条消息可能在第一条还没结束时就已经
      // 覆盖了 active 里的中止器。无条件 delete 会把**新那一条**的中止入口
      // 抹掉，用户点停止就毫无反应（群聊/连发时很容易踩到）。
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId);
    }
  }

  abort(sessionId: string): void {
    this.active.get(sessionId)?.abort();
    this.active.delete(sessionId);
  }

  resetSession(sessionId: string): void {
    this.closeEntry(sessionId);
    this.slots.delete(sessionId);
    this.approvalMemory.delete(sessionId);
  }

  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    return this.replies.settle(requestId, decision);
  }

  /**
   * 进程退出时回收常驻 CLI 进程。
   *
   * 为什么必须有：A107 把「每条消息一个短命进程」换成了「每会话一个常驻
   * 进程」，退出应用时如果没人关，那些进程就会挂在后台（每个 ≈24MB + 一个
   * node），Windows 上父进程退出不会连带杀子进程。以前没有这个问题，是因为
   * one-shot 的进程在 result 后就被 SDK 自己关掉了。
   */
  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const key of [...this.slots.keys()]) this.closeEntry(key);
    this.slots.clear();
    this.replies.clear();
    this.approvalMemory.clear();
  }

  // ============= A107/A109：池路径 =============

  /**
   * 预热：把 CLI 进程提前 spawn 起来，让**首条消息**不必再付冷启动税。
   *
   * 为什么值得单独做：A107 的池子只省「第 2 条起」，第一条仍要 14.7s
   * （spawn + V8 编译 24MB + 进程启动）。用户抱怨的「响应慢」恰恰集中在
   * 「打开会话问第一句」。预热把这段与「用户打字」重叠起来。
   *
   * 三条边界：
   * 1. **只 spawn，不做 initialize**（SDK 的 `prewarm()` 就是这个语义）——
   *    握手留给首条消息，因为握手要带 hasPrompt 之类的本轮参数。
   * 2. **有轮次在跑/排队就完全不碰**：条目归轮次管，插一脚只会制造竞态。
   * 3. **失败即静默丢弃**：没装 CLI / 未登录 / 网络不通都不该冒泡到请求层；
   *    超时也丢弃（见 PREWARM_TIMEOUT 的注释）。
   */
  prewarm(ctx: SendContext): void {
    if (!poolEnabledFor(this.descriptor.id) || typeof unstable_v2_createSession !== 'function') return;
    const slot = this.slotFor(ctx.sessionId);
    // 有轮次在跑/排队，或者这个会话已经有热进程：都不该动。
    //
    // 尤其「已有条目」这一条：预热的配置是从会话行拼出来的，未必与真正
    // 跑过的那一轮完全一致（比如 systemPrompt 由请求体带、会话里存的是
    // 另一份）。一旦按预热的配置去 diff，就可能把热进程判成「结构性不符」
    // 而重建 —— 每次打开会话白起一个 24MB 进程，纯浪费。
    if (slot.busy > 0 || slot.entry) return;

    const entry = this.createEntry(slot, ctx, ctx.resumeToken ?? null);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // 超时：进程可能卡在启动/鉴权上，留着只会把首条消息一起拖死
      this.dropEntry(slot, entry);
    }, PREWARM_TIMEOUT);
    timer.unref?.();

    void entry.session
      .prewarm()
      .then(() => {
        settled = true;
        clearTimeout(timer);
        slot.lastUsedAt = Date.now();
      })
      .catch(() => {
        settled = true;
        clearTimeout(timer);
        // 预热失败不是错误：下一条消息会自己起进程（只是慢一点）
        this.dropEntry(slot, entry);
      });
  }

  /** 取（或建）会话槽位。同步、不碰 IO。 */
  private slotFor(sessionId: string): SessionSlot {
    let slot = this.slots.get(sessionId);
    if (!slot) {
      slot = { entry: null, chain: Promise.resolve(), busy: 0, lastUsedAt: Date.now() };
      this.slots.set(sessionId, slot);
      this.ensureSweep();
    }
    return slot;
  }

  /**
   * 取（或建）这个会话的池条目。**只在轮次链里调用** —— 所以此刻本会话
   * 没有别的轮次在跑，重建（关旧开新）是安全的。
   *
   * SessionImpl 构造不连网，真正的进程 spawn 推迟到第一次 send()/stream()。
   */
  private ensureEntry(slot: SessionSlot, ctx: SendContext): PoolEntry {
    const cfg = configKeyOf(ctx, this.descriptor.id);
    const existing = slot.entry;

    if (existing) {
      if ((ctx.chatKind === 'group' || (ctx.directSession && existing.hasNativeSession)) &&
          (!ctx.resumeToken || ctx.resumeToken !== existing.cliSessionId)) {
        this.dropEntry(slot, existing);
        return this.createEntry(slot, ctx, ctx.resumeToken ?? null);
      }
      const diff = configDiff(existing.configKey, cfg);
      if (diff === 'same') return existing;
      if (diff === 'mode-only') {
        // model / permissionMode 变了：热更新，不重启进程。
        // 具体动作放在轮次里做 —— setModel / setPermissionMode 是异步的，
        // 已连接的会话还要等 CLI 回控制响应。
        existing.configKey = cfg;
        return existing;
      }
      // cwd / systemPrompt 变了：只能重建，但用旧 CLI session id 把上下文
      // 接回去 —— 直接丢弃的话，用户看到的会是「它突然失忆了」。
      // 只有真的存在过转录（resume 成功或拿到过 result）才续接；预热/新建的
      // 占位 id 尚未在 CLI 落盘，拿去 resume 会报 No conversation found。
      const resumeFrom = existing.hasNativeSession && existing.cliSessionId
        ? existing.cliSessionId
        : (ctx.resumeToken ?? null);
      this.dropEntry(slot, existing);
      return this.createEntry(slot, ctx, resumeFrom);
    }

    // 池里没有：进程重启后的第一条消息带 resumeToken，用它恢复上下文
    return this.createEntry(slot, ctx, ctx.resumeToken ?? null);
  }

  private turnEnv(ctx: SendContext, clabMcp: boolean) {
    return {
      ...this.runtime.env,
      ...(clabMcp ? clabControlChildEnv(ctx.sessionId) : {}),
      ...(directWorkbuddyMedia(ctx, this.descriptor.id) ? { CODEBUDDY_DEFER_TOOL_LOADING: 'false' } : {}),
    };
  }

  private createEntry(slot: SessionSlot, ctx: SendContext, resumeFrom: string | null): PoolEntry {
    // A217：自定义模型在 SDK 层也挂一个内置兜底（--fallback-model）。
    // 只对 custom* 挂：内置模型再挂一个相近兜底没有意义，还会给桩 CLI 多塞
    // 一个它不认识的参数。resolveFallbackModel 保证 fallback !== model，
    // 否则 SDK 的 process-transport.js 会直接抛错。
    const fallback = isCustomModelId(ctx.model) ? resolveFallbackModel(ctx.model) : undefined;
    const clabMcp = ctx.clabTools && !ctx.conversationOnly ? clabStdioMcpEntry(ctx.sessionId) : undefined;
    const turn: PoolEntry['turn'] = {};
    const options = {
      hooks: fileHooks(() => turn.current),
      // A155：产品三要素（environment / endpoint / env）必须跟着会话走。
      // 少这三项的后果不是报错，而是**连到另一个产品**上继续跑。
      ...this.runtime,
      env: this.turnEnv(ctx, !!clabMcp),
      cwd: ctx.cwd || process.cwd(),
      model: resolvedSdkModel(this.descriptor.id, ctx.model),
      effort: nativeEffort('workbuddy', ctx.reasoningEffort),
      ...(fallback ? { fallbackModel: fallback } : {}),
      maxTurns: clabMcp ? 20 : 10,
      // P1：正文/思考要逐块到达，不能等整条 assistant 消息。
      includePartialMessages: true,
      // A38/A98：提示词装配与 one-shot 路径完全一致（记忆层在这里注入）
      // A209：回答语言追加在最末，用户人设与项目记忆保持在前
      systemPrompt: ctx.pureMode
        ? ctx.systemPrompt || DEFAULT_SYSTEM_PROMPT
        : withAnswerLanguage(
            withExtensionsContext(
              withMemoryContext(ctx.systemPrompt || DEFAULT_SYSTEM_PROMPT, ctx.memoryCwd),
              ctx.textOnlyRequest ? null : this.descriptor.id
            ),
            ctx.answerLanguage
          ),
      permissionMode: hostApprovedMode(ctx.permissionMode),
      mcpServers: {
        ...(ctx.historySearchTool ? { [KB_MCP_SERVER_NAME]: kbMcpServerSpec(ctx.sessionId, this.descriptor.id) } : {}),
        ...(clabMcp ? { [CLAB_MCP_SERVER_NAME]: clabMcp } : {}),
      },
      // 占位 handler：每一轮 send 前都会 setCanUseTool 覆盖掉它。
      // fail-closed —— 万一哪轮忘了覆盖，也不至于放行未知工具。
      canUseTool: (async () => ({
        behavior: 'deny',
        message: '权限处理器未就绪',
      })) as CanUseTool,
      ...(cliOverride() ? { pathToCodebuddyCode: cliOverride() } : {}),
    };
    let session: SdkSession;
    let resumeRequested = Boolean(resumeFrom);
    try {
      session = resumeFrom
        ? unstable_v2_resumeSession(resumeFrom, options)
        : unstable_v2_createSession(options);
    } catch (err) {
      // A group continuation contains only the delta. Do not send it into a
      // fresh, empty conversation if constructing the resume client failed.
      if ((ctx.groupMember || ctx.directSession) && resumeFrom) throw err;
      // resume 构造失败（构造阶段不连网，正常不该抛；防的是 SDK 升级
      // 改了签名）。退回全新会话 —— 丢上下文也比不可用强。
      resumeRequested = false;
      session = unstable_v2_createSession(options);
    }
    const entry: PoolEntry = {
      session,
      configKey: configKeyOf(ctx, this.descriptor.id),
      // SessionImpl 把这个 id 通过 --session-id 递给 CLI，CLI 采纳它；
      // 但新建/预热得到的仍是尚未落盘的占位 id，不能直接当 resume 令牌：
      // hasNativeSession 要等 resume 创建或本轮拿到 result 后才为真（见 ensureEntry）。
      cliSessionId: session.sessionId,
      turn,
      hasNativeSession: resumeRequested,
      inflightToken: null,
      inflightInterrupt: null,
    };
    slot.entry = entry;
    slot.lastUsedAt = Date.now();
    this.ensureSweep();
    this.enforceCap();
    return entry;
  }

  /**
   * A217/#10：护栏超时后的完整回收。
   *
   * 直接 `close/drop`（连同尽力归还 generator），不先调 `session.interrupt()`：
   * SDK 的 `interrupt()` 在 `await this.transport()` 之后才 `sendControlRequest`，
   * 不重新检查 closed，而 transport `close()` 把 `process` 置空后 `start()` 没有
   * closed 闸门，会在下一微任务把刚杀掉的会话重新 spawn 成一个无主孤儿进程。
   * `close()` 自己会触发 `messageStream.done()` 并关闭 stdout，挂起的
   * `messageIterator.next()` 同样会终了。
   */
  private terminateStalledEntry(
    slot: SessionSlot,
    entry: PoolEntry,
    iterator?: AsyncIterator<unknown>
  ): void {
    if (iterator && typeof iterator.return === 'function') {
      void Promise.resolve(iterator.return()).catch(() => {});
    }
    this.dropEntry(slot, entry);
  }

  /**
   * A217：零产出窗口的统一「恢复或如实报错」。
   *
   * 返回 true = 已经发起过一次重试，调用方**必须直接 return**：队列由内层
   * 轮次收口，外层再 push error / close 会把一次对话劈成两条。
   *
   * 三条边界（都来自 turnRecovery.ts 的纯函数判据，不在这里另写一套）：
   * 1. 已经产出过内容 ⇒ 永不重试（防重放双重副作用）；
   * 2. 已经恢复过一次 ⇒ 不再重试（防死循环）；
   * 3. 降级必须发 note 如实告知，不许静默换模型。
   */
  private async recoverOrReport(
    queue: AsyncQueue<AgentEvent>,
    message: string,
    input: {
      firstTokenSeen: boolean;
      attempt: number;
      model?: string;
      guardSeconds: number;
      sessionId: string;
      /** 本轮是否已经 push 过带 resumeToken 的 init（one-shot 路径没有） */
      wroteResumeToken: boolean;
    },
    retry: (model: string | undefined) => Promise<void>
  ): Promise<boolean> {
    const category = classifySdkFailure(message);
    // 「能走到 initialize 超时 / 首字护栏超时」本身就是 CLI 已经 spawn 并且
    // 进了握手的证据 —— 没 CLI 时 SDK 会立刻 ENOENT（归为 'other'，本来也不会
    // 恢复）。所以这两类不必再依赖 CODEBUDDY_CODE_PATH 这个只在 Electron
    // 打包态注入的变量：dev / 单测下 SDK 用的是自带 cli/dist，环境变量为空。
    const hasCli =
      category === 'initialize-timeout' || category === 'first-token-timeout'
        ? true
        : Boolean(process.env.CODEBUDDY_CODE_PATH || process.env.CLAB_CODEBUDDY_CLI);
    const plan = planTurnRecovery({
      category,
      firstTokenSeen: input.firstTokenSeen,
      attempt: input.attempt,
      hasCli,
      model: input.model,
      fallbackModel: resolveFallbackModel(input.model),
      guardSeconds: input.guardSeconds,
    });

    // A217/#10：本轮一个流事件都没到，却已经把 cliSessionId 写进了会话表。
    // 不清掉，下一条消息会拿这个空转录的令牌去 resume，稳定报
    // "No conversation found with session ID"。服务端只在「本轮确实写过令牌」
    // 时才清，避免误删上一轮留下的有效上下文。
    if (!input.firstTokenSeen && input.wroteResumeToken) {
      queue.push({
        type: 'init',
        sessionId: input.sessionId,
        invalidateResumeToken: true,
      });
    }

    if (plan.action === 'report') {
      // 首字护栏的报错文案本身写了「可直接重发」，再补一条同义 note 只会让
      // 消息流多一块灰色胶囊；其余类别（认证 / 额度 / 网络…）的建议才补。
      if (plan.advice && category !== 'first-token-timeout' && category !== 'cancelled') {
        queue.push({ type: 'note', text: plan.advice, level: 'info' });
      }
      console.warn(`[SDK] A217 不自动恢复（${category}）：${plan.reason}`);
      return false;
    }

    if (plan.notice) queue.push({ type: 'note', text: plan.notice, level: 'warn' });
    console.warn(`[SDK] A217 自动恢复一次：${plan.action} — ${plan.reason}`);
    await retry(plan.model);
    return true;
  }

  /**
   * 跑一轮（池路径）。queue 由调用方 drain，这里只负责生产与收尾。
   *
   * 条目在**链里**才取（`ensureEntry`）：这样「配置变了要重建」不会撞上
   * 上一轮还在跑的情况 —— 轮到这一轮时上一轮必然已经收尾。
   *
   * `attempt` 是 A217 的恢复计数：0 = 用户发的那一轮，1 = 自动恢复的那一轮。
   * 只有 0 才可能进入恢复窗口，绝不会滚到 2。
   */
  private async runPooledTurn(
    slot: SessionSlot,
    ctx: SendContext,
    queue: AsyncQueue<AgentEvent>,
    canUseTool: CanUseTool,
    token: object,
    shouldAbort: () => boolean,
    started: number,
    attempt = 0
  ): Promise<void> {
    // 排队期间被中止：这一轮直接作废，不发给 CLI
    if (shouldAbort()) {
      queue.close();
      return;
    }
    let entry: PoolEntry | null = null;
    // A217：唯一的安全重试窗口判据。只要用户已经看见一个字/一张工具卡，
    // 就一律不再重发 —— 声明在 try 外，catch 分支也读得到。
    let firstTokenSeen = false;
    /** 恢复时用新模型重建 CLI；ctx.resumeToken 仍是这一轮之前的旧令牌。 */
    const retryWith = async (model: string | undefined): Promise<void> => {
      await this.runPooledTurn(
        slot,
        { ...ctx, model },
        queue,
        canUseTool,
        token,
        shouldAbort,
        started,
        attempt + 1
      );
    };
    const recoveryInput = (guardSeconds: number) => ({
      firstTokenSeen,
      attempt,
      model: ctx.model,
      guardSeconds,
      sessionId: ctx.sessionId,
      // A failed connection cannot invalidate a previously confirmed group ID.
      wroteResumeToken: !(ctx.groupMember && ctx.resumeToken),
    });
    try {
      entry = this.ensureEntry(slot, ctx);
      entry.inflightToken = token;
      entry.inflightInterrupt = () => {
        void entry!.session.interrupt().catch(() => {});
      };
      // 每轮换上当轮的权限 handler（白名单/门禁/弹窗判定都绑在 ctx 上）
      entry.session.setCanUseTool(canUseTool);
      entry.turn.current = ctx;

      // model / permissionMode 热更新。配置键只在 mode-only 时被改写，
      // 所以这里对比的是「CLI 当前状态」与「这一轮要求的状态」。
      // 注意：热更新的模型同样要过 resolvedSdkModel —— 直接用 ctx.model
      // 会把「未选择」的字面量 default-model 塞回 CLI，覆盖创建时的兜底模型。
      const effectiveModel = resolvedSdkModel(this.descriptor.id, ctx.model);
      if (effectiveModel && entry.session.getModel?.() !== effectiveModel) {
        await entry.session.setModel(effectiveModel);
      }
      const wantMode = hostApprovedMode(ctx.permissionMode);
      if (entry.session.getPermissionMode?.() !== wantMode) {
        await entry.session.setPermissionMode(wantMode);
      }

      queue.push({
        type: 'init',
        sessionId: ctx.sessionId,
        model: ctx.model,
        receipt: this.configuredReceipt(effectiveModel ?? entry.session.getModel?.()),
        // 见 createEntry：令牌不等 CLI 的 init 消息，直接上报
        resumeToken: entry.cliSessionId,
        source: 'native',
      });

      // ---- A214 首字护栏（池路径）----
      // 守「send() → 首条流事件」两个等待点；首字之后不守（工具调用的合法
      // 长间隔，见 firstTokenGuard.ts 顶注）。超时动作：驱逐 + 如实报错。
      const guard = new FirstTokenGuard(firstResponseTimeoutMs(ctx.sessionId));
      const sendStage = await Promise.race([
        entry.session.send(ctx.prompt).then(() => null),
        guard.timeout,
      ]);
      if (sendStage === FIRST_TOKEN_TIMEOUT) {
        // send() 本身挂死：不等一个永远不会 resolve 的 promise，完整回收收口
        this.terminateStalledEntry(slot, entry);
        const message = firstTokenTimeoutMessage(guard.ms);
        // A217：零产出窗口内可安全恢复一次（initialize 超时同模型重建 /
        // 自定义模型换内置兜底重建）。恢复由内层轮次接管 queue，这里直接 return。
        if (
          await this.recoverOrReport(
            queue,
            message,
            recoveryInput(Math.round(guard.ms / 1000)),
            retryWith
          )
        ) return;
        queue.push({ type: 'error', message });
        queue.close();
        return;
      }

      const st: TurnState = { currentToolId: null, openTools: [], started };
      // 本轮是怎么收尾的：'result' 正常结束 / 'error' CLI 报了错 / null 还没
      // 收尾。null 且不是被 abort 打断 = CLI 进程提前结束（崩溃/被杀），
      // 必须当失败处理并驱逐，否则下一条消息会复用死进程而静默无响应。
      let finished: 'result' | 'error' | null = null;
      const iterator = (entry.session.stream() as AsyncIterable<unknown>)[
        Symbol.asyncIterator
      ]();
      let step = await Promise.race([iterator.next(), guard.timeout]);
      if (step === FIRST_TOKEN_TIMEOUT) {
        // 今晚实锤的形态：send 已回但模型侧一个事件都不来。同上收口。
        this.terminateStalledEntry(slot, entry, iterator);
        const message = firstTokenTimeoutMessage(guard.ms);
        if (
          await this.recoverOrReport(
            queue,
            message,
            recoveryInput(Math.round(guard.ms / 1000)),
            retryWith
          )
        ) return;
        queue.push({ type: 'error', message });
        queue.close();
        return;
      }
      // 首字已到：撤护栏。A217：从这一刻起重放就有双重副作用风险，永不重试。
      guard.disarm();
      firstTokenSeen = true;
      while (!step.done) {
        if (shouldAbort()) break;
        const m = step.value as Record<string, unknown>;
        // CLI 回报的 session id 若与 SDK 侧不一致，以 CLI 为准
        if (m.type === 'system' && m.subtype === 'init' && !m.parent_tool_use_id && typeof m.session_id === 'string') {
          if (ctx.resumeToken && m.session_id !== ctx.resumeToken) {
            queue.push({ type: 'error', message: '助手返回了不同的会话编号，已停止续接。请先在原客户端核对本轮状态。' });
            finished = 'error';
            break;
          }
          entry.cliSessionId = m.session_id;
        }
        const outcome = mapSdkMessage(m, ctx, queue, st);
        if (outcome === 'result') { finished = 'result'; break; }
        if (outcome === 'error') { finished = 'error'; break; }
        step = await iterator.next();
      }
      if (finished === 'error') {
        // error 事件已在 mapSdkMessage 推给前端；进程可能已不可用，驱逐避免
        // 复用死进程（真实 CLI 报 EADDRINUSE 这类致命错时复用会再次吊死）。
        // 不再 queue.fail()——否则前端会收到两条 error（mapSdkMessage 已推过）。
        this.dropEntry(slot, entry);
        queue.close();
        return;
      }
      if (finished === 'result') {
        entry.hasNativeSession = true;
        queue.close();
        return;
      }
      // 既没 result 也没 error，且不是被 abort 打断：CLI 进程八成已经崩了或
      // 被杀（stdout 直接关闭）。不报出来就会像以前一样「发了消息没响应」。
      if (!shouldAbort()) {
        this.dropEntry(slot, entry);
        // 这里 push 一条 error 事件再 close，而不是 queue.fail()：
        // A107 当时是因为 fail() 会把错误吞掉才绕开的（close() 用 {done:true}
        // 唤醒挂起的消费者，failure 没人读）。A108 已把 fail() 修成「直接
        // reject 给挂起者」，两条路都能送到；仍然选 push+close，是因为这条
        // 错误的措辞要由我们自己定，且不想让它经过 send() 的 catch 再包一层。
        queue.push({ type: 'error', message: 'CLI 进程提前结束，本轮未返回结果' });
        queue.close();
        return;
      }
      // 被 abort：queue 已由 abort() 关闭，这里什么都不用做
    } catch (err) {
      // 结构性失败（进程死了 / 会话失效 / 控制请求超时）：驱逐 + 报错。
      // A217 之前一律不重试；现在只在「一个流事件都没到」且是 initialize
      // 冷启动超时时重建一次。已经产出过内容的轮次仍然绝不重放 ——
      // prompt 可能已在 CLI 侧执行了一半，重放有双重副作用风险。
      // 不在 close 前发 interrupt：异步 interrupt 会在 close 之后落到已清空的
      // transport 上，触发 start() 把进程重新拉起来（孤儿进程）。
      this.dropEntry(slot, entry ?? undefined);
      const message = err instanceof Error ? err.message : String(err);
      if (
        await this.recoverOrReport(
          queue,
          message,
          recoveryInput(0),
          retryWith
        )
      ) return;
      queue.fail(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (entry && entry.inflightToken === token) {
        entry.inflightToken = null;
        entry.inflightInterrupt = null;
      }
      slot.lastUsedAt = Date.now();
    }
  }

  /**
   * one-shot 回退路径（`CLAB_SDK_SESSION_POOL=0` 或 SDK 没有会话 API 时）。
   * 就是 A107 之前的逻辑：每条消息新建 Query，进程用完即弃。
   */
  private async runOneShotTurn(
    ctx: SendContext,
    queue: AsyncQueue<AgentEvent>,
    canUseTool: CanUseTool,
    shouldAbort: () => boolean,
    started: number,
    attempt = 0
  ): Promise<void> {
    let firstTokenSeen = false;
    const retryWith = async (model: string | undefined): Promise<void> => {
      await this.runOneShotTurn(
        { ...ctx, model }, queue, canUseTool, shouldAbort, started, attempt + 1
      );
    };
    // one-shot 的 init 不带 resumeToken，服务端不会写会话令牌 ⇒ 无令牌可作废。
    const recoveryInput = (guardSeconds: number) => ({
      firstTokenSeen,
      attempt,
      model: ctx.model,
      guardSeconds,
      sessionId: ctx.sessionId,
      wroteResumeToken: false,
    });
    try {
      const fallback = isCustomModelId(ctx.model) ? resolveFallbackModel(ctx.model) : undefined;
      const clabMcp = ctx.clabTools && !ctx.conversationOnly ? clabStdioMcpEntry(ctx.sessionId) : undefined;
      const stream = query({
        prompt: ctx.prompt,
        options: {
          // A155：回退路径同样要带产品三要素，否则关掉会话池
          // （CLAB_SDK_SESSION_POOL=0）就立刻退回「接到另一个产品」。
          ...this.runtime,
          env: this.turnEnv(ctx, !!clabMcp),
          cwd: ctx.cwd || process.cwd(),
          model: resolvedSdkModel(this.descriptor.id, ctx.model),
          effort: nativeEffort('workbuddy', ctx.reasoningEffort),
          ...(fallback ? { fallbackModel: fallback } : {}),
          maxTurns: clabMcp ? 20 : 10,
          includePartialMessages: true,
          systemPrompt: ctx.pureMode
            ? ctx.systemPrompt || DEFAULT_SYSTEM_PROMPT
            : withAnswerLanguage(
                withExtensionsContext(
                  withMemoryContext(ctx.systemPrompt || DEFAULT_SYSTEM_PROMPT, ctx.memoryCwd),
                  ctx.textOnlyRequest ? null : this.descriptor.id
                ),
                ctx.answerLanguage
              ),
          permissionMode: hostApprovedMode(ctx.permissionMode),
          hooks: fileHooks(() => ctx),
          canUseTool,
          // A176：one-shot 回退路径与池路径保持同一套工具面
          mcpServers: {
            ...(ctx.historySearchTool ? { [KB_MCP_SERVER_NAME]: kbMcpServerSpec(ctx.sessionId, this.descriptor.id) } : {}),
            ...(clabMcp ? { [CLAB_MCP_SERVER_NAME]: clabMcp } : {}),
          },
          ...(cliOverride() ? { pathToCodebuddyCode: cliOverride() } : {}),
          ...(ctx.resumeToken ? { resume: ctx.resumeToken } : {}),
          ...(ctx.chatKind === 'group' && !ctx.groupMember && !ctx.resumeToken ? { persistSession: false } : {}),
        },
      });

      queue.push({ type: 'init', sessionId: ctx.sessionId, model: ctx.model, source: 'native',
        receipt: this.configuredReceipt(resolvedSdkModel(this.descriptor.id, ctx.model)) });

      // ---- A214 首字护栏（one-shot 路径）----
      // query() 起进程后到首条事件之间与池路径同源，是这条回退路上唯一的
      // 「无限等」窗口。超时动作：尽力关掉 generator（SDK 的清理逻辑会带走
      // 进程；若它也卡住就交给应用退出兜底）+ 如实报错。
      const guard = new FirstTokenGuard(firstResponseTimeoutMs(ctx.sessionId));
      const iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      let step = await Promise.race([iterator.next(), guard.timeout]);
      if (step === FIRST_TOKEN_TIMEOUT) {
        const gen = iterator as AsyncGenerator<unknown>;
        void gen.return?.(undefined).catch(() => {});
        const message = firstTokenTimeoutMessage(guard.ms);
        if (
          await this.recoverOrReport(
            queue,
            message,
            recoveryInput(Math.round(guard.ms / 1000)),
            retryWith
          )
        ) return;
        queue.push({ type: 'error', message });
        queue.close();
        return;
      }
      guard.disarm();
      firstTokenSeen = true;

      const st: TurnState = { currentToolId: null, openTools: [], started };
      let failed: Error | null = null;
      let sawResult = false;
      while (!step.done) {
        if (shouldAbort()) break;
        const outcome = mapSdkMessage(step.value as Record<string, unknown>, ctx, queue, st);
        if (outcome === 'result') { sawResult = true; break; }
        if (outcome === 'error') {
          // 错误事件 mapSdkMessage 已经推给前端了，这里只记一下别再 fail 一遍，
          // 否则消费者会收到两条 error（一条事件 + 一条异常）
          failed = new Error(String((step.value as { error?: unknown }).error ?? 'CLI 返回错误'));
          break;
        }
        step = await iterator.next();
      }
      if (failed) {
        queue.close();
        return;
      }
      // 回退路径同样要有崩溃检测：流没给出 result 就结束、又不是被 abort，
      // 等于 CLI 提前死了。以前这里直接 close()，前端看到的是「正常结束」，
      // 和 A107 治的「发了消息没响应」是同一个病。
      if (!sawResult && !shouldAbort()) {
        queue.push({ type: 'error', message: 'CLI 进程提前结束，本轮未返回结果' });
      }
      queue.close();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (await this.recoverOrReport(queue, message, recoveryInput(0), retryWith)) return;
      queue.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * 关掉并移出这个槽位的条目。
   *
   * `expect` 用于身份比对：调用方手里那个条目可能已经被重建替换掉了，
   * 此时不能顺手把新的那个关掉（那会让紧随其后的轮次撞上死进程）。
   */
  private dropEntry(slot: SessionSlot, expect?: PoolEntry): void {
    const entry = slot.entry;
    if (!entry) return;
    if (expect && entry !== expect) return;
    slot.entry = null;
    try {
      entry.session.close();
    } catch {
      /* 进程已经死了，忽略 */
    }
  }

  /** 关掉某个会话的条目（按 sessionId，供 dispose / 清扫使用） */
  private closeEntry(sessionId: string): void {
    const slot = this.slots.get(sessionId);
    if (!slot) return;
    this.dropEntry(slot);
  }

  /** 没有任何在途轮次、也没有条目了 → 连槽位一起摘掉，别让 Map 长草 */
  private releaseIfIdle(sessionId: string, slot: SessionSlot): void {
    if (slot.busy > 0 || slot.entry) return;
    if (this.slots.get(sessionId) === slot) this.slots.delete(sessionId);
  }

  /** 启动空闲清扫（整个适配器一个定时器够用） */
  private ensureSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, slot] of [...this.slots]) {
        // 有轮次在跑或排队就不扫：排队中的轮次也会刷新时间戳，但这里
        // 不靠时间戳兜底 —— busy 才是「真的在用」的判据（A109）
        if (slot.busy > 0) continue;
        if (now - slot.lastUsedAt > SESSION_IDLE_MS) {
          this.dropEntry(slot);
          this.slots.delete(key);
        }
      }
      if (this.slots.size === 0 && this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    }, SESSION_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  /** LRU 上限：超了就先关最久没用的（有轮次在跑的跳过） */
  private enforceCap(): void {
    const liveCount = () => {
      let n = 0;
      for (const slot of this.slots.values()) if (slot.entry) n++;
      return n;
    };
    while (liveCount() > SESSION_POOL_MAX) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [key, slot] of this.slots) {
        if (!slot.entry || slot.busy > 0) continue;
        if (slot.lastUsedAt < oldestAt) {
          oldestAt = slot.lastUsedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) return; // 全在跑，超就超吧
      const slot = this.slots.get(oldestKey)!;
      this.dropEntry(slot);
      this.slots.delete(oldestKey);
    }
  }
}

/** 一轮对话的映射状态（工具开闭跟踪） */
export interface TurnState {
  currentToolId: string | null;
  openTools: string[];
  started: number;
  /** P1：`includePartialMessages` 的增量缓存；缺省时按无增量处理 */
  stream?: StreamTextState;
  textEntries?: Map<string, { streamed: string; snapshot?: string }>;
  answer?: string;
  generatedMedia?: Map<string, ReturnType<typeof sdkGeneratedMedia>[number]>;
}

function sdkTextEntryId(message: Record<string, unknown>): string | undefined {
  const meta = message._meta as Record<string, unknown> | undefined;
  const entryId = meta?.['codebuddy.ai/messageId'];
  return typeof entryId === 'string' && entryId ? entryId : undefined;
}

/**
 * 把一条 SDK 消息映射成统一事件。池路径与 one-shot 路径共用 ——
 * 两条路的差别只该是「进程复用与否」，不该是「事件长什么样」。
 *
 * 导出是为了能直接断言「未知消息不会消失」（scripts/verify-a111）。
 * 这条链路的失败模式是静默的，只能靠直接喂消息来验。
 *
 * @returns 'continue' 还有下文；'result' 本轮结束；'error' CLI 报了错
 */
export function mapSdkMessage(
  m: Record<string, unknown>,
  ctx: SendContext,
  queue: AsyncQueue<AgentEvent>,
  st: TurnState
): 'continue' | 'result' | 'error' {
  const receipt = workBuddyMessageReceipt(m);
  if (receipt) queue.push({ type: 'init', sessionId: ctx.sessionId, receipt });
  const stream = (st.stream ??= createStreamTextState());
  // 子 Agent 的流与主回答是两段独立正文，不能共用一份去重缓存（同 claude-sdk）
  const isSubAgent = m.parent_tool_use_id != null && m.parent_tool_use_id !== '';
  const entryId = !isSubAgent ? sdkTextEntryId(m) : undefined;
  const entries = entryId ? (st.textEntries ??= new Map()) : undefined;
  const entry = entryId && entries?.get(entryId) || undefined;
  const sendText = (content: string) => {
    if (!content) return;
    st.answer = (st.answer ?? '') + content;
    queue.push({ type: 'text', content });
  };

  // P1：`includePartialMessages` 打开后，正文会先以 content_block_delta 到达。
  // 认识的事件在这里直接变成 text/thinking；不认识的仍落到函数末尾的 raw 旁路。
  if (m.type === 'stream_event') {
    if (isSubAgent) return 'continue';
    const events = mapStreamTextEvent(m, stream);
    if (events) {
      for (const event of events) {
        if (event.type !== 'text') {
          queue.push(event);
          continue;
        }
        if (!entryId) {
          sendText(event.content);
          continue;
        }
        const textEntry = entry ?? { streamed: '' };
        const offset = textEntry.streamed.length;
        textEntry.streamed += event.content;
        entries?.set(entryId, textEntry);
        const alreadyShown = textEntry.snapshot?.slice(offset, offset + event.content.length) ?? '';
        sendText(event.content.startsWith(alreadyShown) ? event.content.slice(alreadyShown.length) : event.content);
      }
      return 'continue';
    }
  }

  if (m.type === 'system' && m.subtype === 'init') {
    if (isSubAgent) return 'continue';
    queue.push({
      type: 'init',
      sessionId: ctx.sessionId,
      model: ctx.model,
      resumeToken: (m.session_id as string) ?? null,
      source: 'native',
    });
    return 'continue';
  }

  if (m.type === 'assistant') {
    const content = (m.message as { content?: unknown })?.content;
    // 整条消息签名去重：WorkBuddy 会把同一条消息按「字符串→数组」或换一个
    // block index 再下发一次，旧按 index / 按形状的去重都挡不住，整段翻倍。
    // 子 Agent 是另一段正文，不共用这一轮的签名缓存。
    const duplicate = !entryId && !isSubAgent && isDuplicateWholeMessage(stream, content);
    // WorkBuddy streams reasoning and text using generation-wide indices, then sends
    // each saved entry as its own assistant message with indices starting at zero.
    const textBlocks = Array.isArray(content) ? content.filter(block => block?.type === 'text') : [];
    let textToSkip = 0;
    if (entryId) {
      const full = typeof content === 'string' ? content : textBlocks.map(block => String(block.text ?? '')).join('');
      if (full) {
        const shown = entry?.snapshot ?? entry?.streamed ?? '';
        if (full.startsWith(shown) || shown.startsWith(full)) textToSkip = shown.length;
        entries?.set(entryId, { streamed: entry?.streamed ?? '', snapshot: shown.startsWith(full) ? shown : full });
      }
    }
    if (typeof content === 'string') {
      if (!duplicate) sendText(entryId ? content.slice(textToSkip)
        : isSubAgent ? content : takeStreamedTotalText(stream, content));
    } else if (Array.isArray(content)) {
      const streamedText = !entryId && !isSubAgent && textBlocks.length === 1 ? stream.totalText : '';
      for (let index = 0; index < content.length; index += 1) {
        const block = content[index] as Record<string, unknown>;
        if (block.type === 'text') {
          if (duplicate) continue;
          const full = String(block.text ?? '');
          if (entryId) {
            sendText(full.slice(textToSkip));
            textToSkip = Math.max(0, textToSkip - full.length);
          } else if (streamedText && full.startsWith(streamedText)) {
            sendText(full.slice(streamedText.length));
          } else {
            sendText(isSubAgent ? full : takeStreamedText(stream, index, full));
          }
        } else if (block.type === 'thinking') {
          // A111：思考块以前在这里被**静默丢弃** —— 这个循环只认 text / image /
          // tool_use，`{type:'thinking', thinking:'…'}` 落不到任何分支，然后就没了。
          // 而 workbuddy 的 eventCapabilities 里明明写着 `thinking`：清单在撒谎。
          //
          // 这正是「多报 = 伪造」那类缺陷 —— 声明了能力、界面照着声明去画折叠条，
          // 可适配器一次都没往那儿送过东西。修法是让适配器兑现清单，而不是
          // 把清单改小：能力本来就有，是我们没接。
          const fullThink = String(block.thinking ?? '');
          const think = isSubAgent ? fullThink : takeStreamedThinking(stream, index, fullThink);
          if (think) queue.push({ type: 'thinking', content: think });
        } else if (block.type === 'redacted_thinking') {
          // 厂商把这段思考加密了：正文拿不到，但「确实想过一段」是事实。
          // 以前它掉进下面的 raw 旁路，界面上只剩一条看不懂的原生事件；
          // 现在落成一个「已隐去」的思考块 —— 不伪造内容，也不假装没发生。
          queue.push({ type: 'thinking', content: '', redacted: true });
        } else if (block.type === 'image' && typeof block.source === 'object' && block.source !== null) {
          const source = block.source as Record<string, unknown>;
          const mediaType = typeof source.media_type === 'string' ? source.media_type : 'image/png';
          const data = typeof source.data === 'string' ? source.data : undefined;
          const url = typeof source.url === 'string' ? source.url : undefined;
          if (data || url) {
            queue.push({
              type: 'artifact',
              id: `sdk-image-${randomUUID()}`,
              name: '图像产物',
              mediaType,
              ...(url ? { uri: url } : {}),
              ...(data ? { data: { encoding: 'base64', content: data } } : {}),
              description: '由 Agent SDK 原生消息块返回的图像',
            });
          }
        } else if (block.type === 'tool_use') {
          st.currentToolId = (block.id as string) || randomUUID();
          st.openTools.push(st.currentToolId);
          queue.push({
            type: 'tool',
            id: st.currentToolId,
            name: String(block.name ?? 'unknown'),
            input: block.input ?? {},
          });
        } else {
          // A111：**内容块级**的旁路。
          //
          // 消息级兜底（本函数末尾那段）管的是「整条消息不认识」，管不到
          // 「消息认识、但里面某个块不认识」——`assistant` 是认识的，所以
          // 一个 `server_tool_use` / 未来新增的块类型会安静地消失在 885 行
          // 这个循环里，连消息级兜底都摸不到它。
          //
          // channel 用 `sdk:block:<type>`：与消息级的 `sdk:<type>` 分开，
          // 排障时一眼能看出「是块没映射」还是「整条消息没映射」。
          queue.push({
            type: 'raw',
            channel: `sdk:block:${String(block.type ?? 'unknown')}`,
            payload: block,
          });
        }
      }
    }
    return 'continue';
  }

  const toolResults = sdkToolResults(m);
  if (toolResults.length) {
    for (const result of toolResults) {
      const toolId = typeof result.tool_use_id === 'string' && result.tool_use_id || st.currentToolId;
      if (!toolId) continue;
      const raw = result.content;
      queue.push({ type: 'tool_result', toolId, content: typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''),
        isError: Boolean(result.is_error) });
      const i = st.openTools.indexOf(toolId);
      if (i >= 0) st.openTools.splice(i, 1);
      if (st.currentToolId === toolId) st.currentToolId = st.openTools.at(-1) ?? null;
      for (const media of sdkGeneratedMedia(result, toolId)) {
        (st.generatedMedia ??= new Map()).set(media.id, media);
      }
    }
    return 'continue';
  }

  if (m.type === 'result') {
    // 收尾：把还没拿到结果的工具标记完成，避免前端一直转圈
    for (const toolId of st.openTools) {
      queue.push({ type: 'tool_result', toolId, content: '已完成' });
    }
    st.openTools.length = 0;
    if (st.generatedMedia) {
      for (const media of unlinkedSdkMedia(st.generatedMedia.values(), st.answer ?? '')) queue.push(media);
    }
    queue.push({
      type: 'done',
      durationMs: typeof m.duration === 'number' ? m.duration : Date.now() - st.started,
      cost: typeof m.cost === 'number' ? m.cost : undefined,
    });
    return 'result';
  }

  // A107：CLI 的 error 消息以前会穿透所有分支、什么都不推，然后流继续
  // 死等到进程自然死亡 —— 用户侧看到的就是「发了消息没响应」。
  // （实测：本机 CLI 报 EADDRINUSE 时，query() 流空转 300s 直到超时）
  if (m.type === 'error') {
    queue.push({
      type: 'error',
      message: String(m.error ?? m.message ?? 'CLI 返回错误'),
    });
    return 'error';
  }

  // A111：走到这里说明上面**没有一个分支认识它**。
  //
  // 以前这是一句裸的 `return 'continue'` —— 消息就此蒸发，界面上看不出任何异常。
  // 新版 CLI 加了 `stream_event`、`compact_boundary`、`rate_limit` 这类消息时，
  // 我们只能从「它怎么没反应」里猜。现在原样送进 raw 旁路：投影器收进一个
  // RawBlock，UI 折叠展示，既不干扰正文，也永不静默丢弃。
  //
  // channel 用 `sdk:<type>[/<subtype>]` 而不是只写 type：`system` 底下有十几个
  // subtype（status / compact_boundary / …），只报 type 等于没报。
  queue.push({
    type: 'raw',
    channel: `sdk:${String(m.type ?? 'unknown')}${m.subtype ? `/${String(m.subtype)}` : ''}`,
    payload: m,
  });
  return 'continue';
}
