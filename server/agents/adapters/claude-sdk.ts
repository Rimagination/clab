/**
 * Claude Code SDK 适配器（`@anthropic-ai/claude-agent-sdk`）。
 *
 * ## 为什么把它接成 kind='sdk'
 *
 * 之前 Claude 走的是 CLI 适配器的双向 control 协议（`--input-format stream-json`，
 * 见 `adapters/claude-control.ts`）：协议是我们按 CLI 的 schema 反推的，
 * `can_use_tool` 的信封、`toolUseID` 的落点都得自己拼。官方 SDK 直接给了
 * `canUseTool` 回调与结构化 `SDKMessage`，同一件事少一层手搓协议。
 *
 * 权限语义**不降级**：回调接的是两家 SDK 共用的 `sdkApproval`，
 * 场景白名单 / 高危门禁 / 「始终」记忆的顺序与 WorkBuddy 通道完全一致。
 *
 * ## 事件映射为什么复用 `mapClaudeCodeLine`
 *
 * SDK 的 `assistant` / `user` 消息与 CLI 的 stream-json 行是同一份 schema
 * （content blocks + tool_result），复用定义表里的映射器避免维护两份
 * 「块级」解析 —— 尤其是 `redacted_thinking` 与未知块旁路那几条，
 * 各写一份必然有一处忘记。
 *
 * ## 二进制来自哪里
 *
 * SDK 的 npm 包按平台分发（`claude-agent-sdk-win32-x64` 等），里面带完整
 * `claude` 可执行文件。**不要求用户另装 CLI**，与 Tencent SDK 需要本机 CLI
 * 的情况相反。`CLAB_CLAUDE_SDK_BIN` 只用于验收脚本指向桩二进制。
 */

import { nativeEffort } from '../../../shared/model-effort.js';
import { activeRuntime } from '../runtimeFiles.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
// P5 修2：首内容等待说明的看门狗（shared with codex-sdk / workbuddy）
import { armWaitNote } from '../waitNote.js';
import { loadPrefs } from '../../preferences.js';
import type {
  CanUseTool,
  SDKMessage,
  Options as ClaudeOptions,
  WarmQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { kbMcpServerSpec, KB_MCP_SERVER_NAME } from '../../kb/tool.js';
import { clabControlChildEnv, clabStdioMcpEntry } from '../../assistant-control.js';
import { CLAB_MCP_SERVER_NAME } from '../../../shared/assistant-control.js';

/**
 * 惰性动态加载 SDK（2026-11-23 合规改造：用户自装）。
 *
 * `@anthropic-ai/claude-agent-sdk` 本体是专有许可（All rights reserved），
 * 已从安装包排除，由用户自行 `npm i -g` 安装。应用全程不碰副本，只在运行时
 * 用 locateClaudeSdk() 定位用户已装的那一份，按 **file:// 绝对路径** import。
 *
 * 为什么不用裸包名 import：ESM 的 import() 按 node_modules 解析，用户全局装的
 * 包不在 app.asar/node_modules 里，且 ESM 不认 NODE_PATH —— 必须给绝对路径。
 *
 * 这个包的 `exports` 只有 types + default，入口是 `sdk.mjs`（纯 ESM）。
 * 动态 import(fileURL) 在开发态与打包态都稳定（避开 CJS require(esm) 的坑）。
 */
type ClaudeSdkModule = typeof import('@anthropic-ai/claude-agent-sdk');
let sdkPromise: Promise<ClaudeSdkModule> | null = null;
let sdkUrl: string | undefined;

/** SDK 本体未安装时抛这个，供上层转成清晰的中文引导（message 自带安装命令） */
export class ClaudeSdkMissingError extends Error {
  constructor() {
    super(`Claude SDK 本体未安装。请在终端运行：${CLAUDE_SDK_INSTALL_HINT}`);
    this.name = 'ClaudeSdkMissingError';
  }
}

export function loadSdk(): Promise<ClaudeSdkModule> {
  const located = locateClaudeSdk();
  if (!located) return Promise.reject(new ClaudeSdkMissingError());
  if (!sdkPromise || sdkUrl !== located.url) {
    sdkUrl = located.url;
    sdkPromise = import(/* @vite-ignore */ located.url) as Promise<ClaudeSdkModule>;
    // import 失败（装了但版本不兼容）也不缓存，给用户重试机会
    sdkPromise.catch(() => { if (sdkUrl === located.url) sdkPromise = null; });
  }
  return sdkPromise;
}
import { AsyncQueue, PendingReplies, linkAbort } from '../channel.js';
import { toUnpackedPath } from '../sdkRuntime.js';
import { resolveVendorComponentBinary } from '../vendorComponents.js';
import { locateClaudeSdk, refreshClaudeSdkRoot, CLAUDE_SDK_INSTALL_HINT } from '../claudeSdkLocator.js';
import { alternateWindowsProgramDirs, findAgentExecutable, findClaudeDesktop, findExecutable, isIdeLauncher, isUnresolvedShim, resolveAnyLaunchTarget, resolveLaunchTarget, runCapture } from '../probe.js';
import { CliAdapter } from './cli.js';
import { CLAUDE_DEFAULT_MODEL, CLAUDE_STDIO_APPROVAL_ARGS, claudeModels, claudeStdioMode, initializeReply } from './claude-control.js';
import type { ModelOption } from '../modelCatalog.js';
import { claudeProfileEnv, effectiveClaudeCredential } from '../claudeCredentials.js';
import { claudeMessageReceipt } from '../provider-receipt.js';
import { providerForTurn } from '../../shared-providers.js';
import { withMemoryContext } from '../../memory.js';
import { withAnswerLanguage } from '../../answer-language.js';
import { withExtensionsContext } from '../../extensions/inject.js';
import { SDK_PERMISSION_OPTIONS } from '../../../shared/permissions.js';
import { createCanUseToolBridge, SessionApprovals } from './sdkApproval.js';
import {
  createStreamTextState,
  isDuplicateWholeMessage,
  mapStreamTextEvent,
  takeStreamedText,
  takeStreamedThinking,
  takeStreamedTotalText,
  type StreamTextState,
} from './streamText.js';
import { mapClaudeCodeLine } from '../definitions.js';
import { recoveryHintFor } from '../recovery.js';
import type {
  AgentDescriptor,
  AgentEvent,
  AgentProvider,
  AgentStatus,
  PermissionDecision,
  SendContext,
} from '../types.js';
import type { AgentDefinition } from '../definitions.js';

/** 权限请求等待上限，与 WorkBuddy 通道保持同值 */
const PERMISSION_TIMEOUT = 5 * 60 * 1000;

/**
 * 预热（A-性能）：把「进程启动 + initialize 握手 + MCP 注册」提前到用户
 * 打开会话的时刻。
 *
 * ## 为什么值得
 *
 * 本机实测（`claude` 未登录也能走到 initialize 完成）：
 *   冷进程 init 10.2s（首次从磁盘读 ~几百 MB 的 CLI 包）
 *   温进程 init 3.3s
 *   `startup()` 预置一个 spare 只要 1.8~2.1s
 * 而 `query()` 每轮都新起一个进程 —— 也就是说「首条指令」和「每轮答复」
 * 都在为同一件事付钱。预热后 `WarmQuery.query(prompt)` 直接复用那个已
 * 完成握手的进程，首条消息只剩模型推理。
 *
 * ## 边界
 *
 * 1. **一个 spare 只服务一条消息**（SDK 的 `WarmQuery` 是一次性的）。
 *    所以这里只预热「打开会话后的第一条」，后续消息退回普通 `query()`，
 *    与改造前一致 —— 不引入常驻进程池，避免内存与孤儿进程风险。
 * 2. **宿主级选项在预热时就冻结**（cwd / model / resume / 权限档 /
 *    systemPrompt / MCP）。`warmKeyOf` 把这些全部编进键里；任何一项变了
 *    （例如用户改了模型、或记忆文件变了导致提示词指纹变）就丢弃 spare、
 *    走普通路径。**宁可不用，也不让预热把配置带歪。**
 * 3. 预热是纯优化：`startup()` 失败、超时、SDK 版本不认识该 API，
 *    一律静默回落到 `query()`。
 */
const CLAUDE_PREWARM_TIMEOUT = 60 * 1000;
/** spare 闲置多久后回收（用户打开会话却一直不发消息的情况） */
const CLAUDE_PREWARM_IDLE_MS = 5 * 60 * 1000;

interface ClaudeWarmEntry {
  steering: ClaudeSteering;
  key: string;
  /** 预热结果；null = 失败/超时/不支持，调用方直接走普通路径 */
  ready: Promise<WarmQuery | null>;
  /** 预热进程自己的中断器：claim 之后 send 的 abort 要能传到它 */
  controller: AbortController;
  /**
   * 审批桥的占位。预热时进程已经建好并冻结了 canUseTool，而真正的桥
   * （绑定本轮 queue）只能在 send 时才存在 —— 所以用一个可变引用转发，
   * 预热期（还没有 prompt）不会有任何审批请求进来。
   */
  bridge: { current: CanUseTool | null };
  stderrLines: string[];
  /** 闲置回收定时器 */
  idleTimer: ReturnType<typeof setTimeout> | null;
}

// Deliver to the parent query at its next tool result. If it is already
// finishing, the Stop hook lets that same query handle the new instruction.
class ClaudeSteering {
  private pending: string[] = [];
  private channel?: SendContext['steering'];
  bind(channel: SendContext['steering']) {
    this.channel = channel;
    if (channel) channel.submit = async text => { this.pending.push(text); };
  }
  close() {
    if (this.channel) this.channel.submit = undefined;
  }
  private take() {
    return '用户刚刚在本轮补充了要求，请按新要求接着处理，保留已有权限限制。\n' + this.pending.splice(0).join('\n\n');
  }
  readonly hooks: ClaudeOptions['hooks'] = {
    PostToolUse: [{ hooks: [async input => {
      if (input.agent_id || !this.pending.length) return {};
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: this.take() } };
    }] }],
    Stop: [{ hooks: [async input => {
      if (input.agent_id) return {};
      if (this.pending.length) return { decision: 'block', reason: this.take() };
      this.close();
      return {};
    }] }],
  };
}


function findStandaloneClaude(): string | null {
  const managed = activeRuntime('claude');
  if (managed) return managed.binary;
  return findAgentExecutable({}, 'claude');
}

function wantsSuggestions(ctx: SendContext) {
  // A warm query freezes this option before it knows which turn will claim it.
  return !!ctx.promptSuggestion || (!ctx.prompt && loadPrefs().promptSuggestionsEnabled !== false);
}

function withGitBash(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== 'win32' || env.CLAUDE_CODE_GIT_BASH_PATH) return env;
  const git = findExecutable('git.exe') ?? findExecutable('git.exe', [
    ...alternateWindowsProgramDirs().map(root => path.join(root, 'Git/cmd')),
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Programs/Git/cmd')] : []),
  ]);
  if (!git) return env;
  const bash = findExecutable(path.resolve(path.dirname(git), '..', 'bin', 'bash.exe'));
  return bash ? { ...env, CLAUDE_CODE_GIT_BASH_PATH: bash } : env;
}

/** 从已定位的 SDK 查它实际使用的可执行文件，再查 Clab 组件和本机原生 CLI。 */
function bundledBinary(): string | null {
  const override = process.env.CLAB_CLAUDE_SDK_BIN;
  if (override) {
    // 用户给的覆盖路径同样可能是 asar 内的：统一走 toUnpackedPath（见该函数注释）
    const p = toUnpackedPath(override);
    return findExecutable(p) && !resolveLaunchTarget(p).problem ? p : null;
  }

  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const sdk = locateClaudeSdk();
  if (sdk) {
    const sdkDir = path.dirname(sdk.entry);
    const dirs = new Set([sdkDir]);
    try { dirs.add(fs.realpathSync(sdkDir)); } catch { /* The package may have moved during a refresh. */ }
    const platform = `claude-agent-sdk-${process.platform}-${process.arch}`;
    for (const dir of dirs) {
      for (const vendorDir of [path.dirname(dir), path.join(dir, 'node_modules', '@anthropic-ai')]) {
        const candidate = findExecutable(toUnpackedPath(path.join(vendorDir, platform, exe)));
        if (candidate && !resolveLaunchTarget(candidate).problem) return candidate;
      }
    }
  }
  const component = resolveVendorComponentBinary('claude');
  if (component) return component;
  const standalone = findStandaloneClaude();
  if (!standalone) return null;
  const target = resolveAnyLaunchTarget(standalone);
  if (target.problem || target.prefixArgs.length ||
      (process.platform === 'win32' && !/\.exe$/i.test(target.command))) return null;
  return target.command;
}

const CLAUDE_KEY_REQUIRED = `未配置 API 密钥。${recoveryHintFor('claude')}`;

function claudeKeyStatus(): Pick<AgentStatus, 'availability' | 'message' | 'statusSummary' | 'statusDetail'> {
  const configured = claudeProfileEnv(process.env);
  return (configured.ANTHROPIC_API_KEY?.trim() || (configured.ANTHROPIC_BASE_URL && configured.ANTHROPIC_AUTH_TOKEN?.trim()))
    ? { availability: 'ready', message: '已配置 Claude API 密钥（未校验）', statusSummary: '已配置 Claude API 密钥', statusDetail: '未校验' }
    : { availability: 'needs-auth', message: CLAUDE_KEY_REQUIRED };
}

/** 权限模式 → Claude SDK 的 `PermissionMode` */
function claudePermissionMode(ctx: SendContext): {
  permissionMode: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
  allowDangerouslySkipPermissions?: boolean;
} {
  switch (ctx.permissionMode) {
    case 'plan':
      return { permissionMode: 'plan' };
    case 'acceptEdits':
      return { permissionMode: 'acceptEdits' };
    case 'bypassPermissions':
      // SDK 要求 bypass 必须显式确认，否则直接拒绝启动；
      // 这里的「确认」不是绕过门禁：canUseTool 里高危检查仍在 bypass 之前
      return { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true };
    default:
      return { permissionMode: 'default' };
  }
}

export class ClaudeSdkAdapter implements AgentProvider {
  readonly descriptor: AgentDescriptor;
  private readonly localCli: CliAdapter | undefined;
  private localStatus: AgentStatus | null | undefined;
  private localProbe?: Promise<AgentStatus | null>;
  private localIssue?: AgentStatus;
  /** 本机 Claude Code 握手时上报的模型 */
  private models: ModelOption[] = [];
  private status: AgentStatus | null = null;
  private active = new Map<string, { abort: () => void }>();
  private replies = new PendingReplies<PermissionDecision>();
  /**
   * 「本会话始终允许 / 始终拒绝」的记忆。
   * 作用域与 WorkBuddy 通道一致：本会话 + 本次应用运行。
   */
  private approvalMemory = new SessionApprovals();
  /** 当前的预热 spare（只留一个：同时打开多个会话时以最后一次为准） */
  private warm: ClaudeWarmEntry | null = null;

  constructor(def: AgentDefinition) {
    this.descriptor = def.descriptor;
    this.localCli = def.cli?.bidi ? new CliAdapter(def) : undefined;
  }

  /** 网关只认自己的模型名，本机账号的清单对它没有意义，交给用户手动填写。 */
  async listModels(refresh = false): Promise<ModelOption[]> {
    if (claudeProfileEnv(process.env).ANTHROPIC_BASE_URL?.trim()) return [];
    return await this.resolveLocalCli(refresh) ? this.models : [];
  }

  /** 只有读到清单时才有「默认」这一项 */
  get defaultModel(): string | undefined {
    return this.models.some(model => model.modelId === CLAUDE_DEFAULT_MODEL) &&
      !claudeProfileEnv(process.env).ANTHROPIC_BASE_URL?.trim() ? CLAUDE_DEFAULT_MODEL : undefined;
  }

  private resolveLocalCli(refresh = false): Promise<AgentStatus | null> {
    if (this.localProbe) return this.localProbe;
    if (!refresh && this.localStatus !== undefined) return Promise.resolve(this.localStatus);
    this.localProbe = this.probeLocalCli().catch(() => null).then(status => {
      this.localStatus = status;
      return status;
    }).finally(() => { this.localProbe = undefined; });
    return this.localProbe;
  }

  private async probeLocalCli(): Promise<AgentStatus | null> {
    this.localIssue = undefined;
    const binary = this.localCli && findStandaloneClaude();
    if (!binary || !this.localCli) return null;
    const target = resolveAnyLaunchTarget(binary);
    this.localIssue = {
      installed: true, availability: 'needs-setup', binaryPath: binary, probedAt: new Date().toISOString(),
      message: '找到了 Claude Code，但启动检查未通过。请重新检测或检查本机安装。',
    };
    if (target.problem || isUnresolvedShim(target, binary) || isIdeLauncher(target)) return null;
    const requestId = 'clab-runtime-probe';
    const env = withGitBash(process.env);
    const [status, auth] = await Promise.all([
      this.localCli.probe(),
      runCapture(target, ['auth', 'status', '--json'], { env, timeoutMs: 4_000 }),
    ]);
    const handshake = await runCapture(target, [
      '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', claudeStdioMode(status.version),
      ...CLAUDE_STDIO_APPROVAL_ARGS,
    ], { env, timeoutMs: 6_000, input: JSON.stringify({
        type: 'control_request', request_id: requestId, request: { subtype: 'initialize' },
      }) + '\n' });
    this.localIssue.version = status.version;
    if (/CLAUDE_CODE_GIT_BASH_PATH|requires git[- ]bash/i.test(handshake.stderr)) {
      this.localIssue.message = '已找到 Claude Code。请检查 Git for Windows 中的 Git Bash，完成后重新检测。';
    } else if (handshake.timedOut || status.probeState === 'timeout') {
      this.localIssue.message = '已找到 Claude Code，本次连接检查超时。请稍后重新检测。';
    }
    // A valid protocol reply proves compatibility even on a slow --version probe.
    const reply = initializeReply(handshake.stdout, requestId);
    if (!status.installed || status.availability === 'unsupported' || !reply) return null;
    this.models = claudeModels(reply);
    let loggedIn: boolean | undefined;
    try {
      const result = JSON.parse(auth.stdout);
      if (typeof result.loggedIn === 'boolean') loggedIn = result.loggedIn;
    } catch { /* The CLI will check the account when the user sends a message. */ }
    const configured = claudeProfileEnv(process.env);
    const hasKey = Boolean(configured.ANTHROPIC_API_KEY?.trim());
    const gateway = Boolean(configured.ANTHROPIC_BASE_URL?.trim());
    const gatewayCredential = gateway && Boolean(hasKey || configured.ANTHROPIC_AUTH_TOKEN?.trim());
    return {
      ...status,
      transport: 'cli',
      availability: gateway ? (gatewayCredential ? 'ready' : 'needs-auth') :
        loggedIn || hasKey ? 'ready' : loggedIn === false ? 'needs-auth' : 'unknown',
      statusSummary: `复用本机 Claude Code${status.version ? ' v' + status.version : ''}`,
      message: gateway ? (gatewayCredential ? 'Claude Code CLI 使用已配置的网关，连接时验证' : '未配置 API 密钥，请填写当前网关的密钥') :
        loggedIn ? 'Claude Code CLI 检测到本机登录，发送时验证' : hasKey ? '已配置 Claude API 密钥' :
        loggedIn === false ? 'Claude Code CLI 待登录' : 'Claude Code CLI 的登录状态待确认',
    };
  }

  async probe(): Promise<AgentStatus> {
    const [status, desktop] = await Promise.all([this.probeRuntime(), findClaudeDesktop().catch(() => null)]);
    if (desktop) {
      status.desktopInstallations = [{ name: 'Claude Desktop', path: desktop }];
      if (status.sdkMissing) {
        status.statusSummary = '已找到 Claude Desktop';
        status.message = status.statusDetail = '尚未找到可供 Clab 调用的 Claude Code。可先在桌面版打开 Code，完成初始化后重新检测。';
      }
    }
    return status;
  }

  private async probeRuntime(): Promise<AgentStatus> {
    const now = new Date().toISOString();
    const local = await this.resolveLocalCli(true);
    if (local) return (this.status = local);

    // Keep an existing command's connection failure distinct from missing software.
    if (!process.env.CLAB_CLAUDE_SDK_PATH || !locateClaudeSdk()) await refreshClaudeSdkRoot();
    if (!locateClaudeSdk()) {
      if (this.localIssue) return (this.status = this.localIssue);
      return (this.status = {
        availability: 'not-installed', installed: false, sdkMissing: true,
        message: `未找到可用的 Claude Code 运行组件。备用接入方式：${CLAUDE_SDK_INSTALL_HINT}`,
        probedAt: now,
      });
    }

    const binary = bundledBinary();
    if (!binary) {
      if (this.localIssue) return (this.status = this.localIssue);
      this.status = {
        availability: 'not-installed',
        installed: false,
        sdkBinaryMissing: true,
        message: '已找到 Claude Agent SDK，但缺少可用的 Claude Code 程序。请安装运行组件或补装 SDK 的平台依赖。',
        probedAt: now,
      };
      return this.status;
    }

    this.status = {
      ...claudeKeyStatus(),
      installed: true,
      binaryPath: binary,
      probedAt: now,
    };
    return this.status;
  }

  /**
   * 用前检查 Clab 当前的 API Key，不发网络请求。
   * 由注册表在「本会话第一次发消息」时调一次。
   */
  refreshCredential(): AgentStatus | null {
    if (this.localStatus) return null;
    if (!this.status?.installed) return null;
    const now = new Date().toISOString();
    const resolved = claudeKeyStatus();
    const next: AgentStatus = {
      ...this.status,
      availability: resolved.availability,
      message: resolved.message,
      statusSummary: resolved.statusSummary,
      statusDetail: resolved.statusDetail,
      probedAt: now,
    };
    delete next.probeState;
    if (resolved.availability === 'ready') delete next.lastError;
    this.status = next;
    return next;
  }

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    const shared = providerForTurn('claude', ctx.sharedProviderFallbackId, ctx.model);
    const profile = effectiveClaudeCredential(shared);
    if (shared && ctx.promptSuggestion) ctx.promptSuggestion.shared = shared;
    const chosen = ctx.model === CLAUDE_DEFAULT_MODEL ? undefined : ctx.model;
    const model = profile.shared ? profile.model : chosen || profile.model;
    const applyProfile = (env: NodeJS.ProcessEnv) => claudeProfileEnv(env, model, profile);
    const configured = applyProfile(process.env);
    let host: string | undefined;
    try { host = new URL(configured.ANTHROPIC_BASE_URL || '').host; } catch { /* Default Console routing. */ }
    yield { type: 'init', sessionId: ctx.sessionId, receipt: {
      source: profile.shared ? 'shared' : profile.profileName ? 'profile' : 'agent',
      providerName: profile.profileName || 'Claude Code 本机配置', ...(host ? { providerHost: host } : {}),
      ...(model ? { requestedModel: model } : {}),
    } };
    for await (const event of this.sendWithProfile({ ...ctx, model }, configured, applyProfile)) {
      yield event.type === 'error' && host && /\b(?:402|429)\b|insufficient balance/i.test(event.message)
        ? { ...event, message: `${event.message}（服务商 ${host}）` } : event;
    }
  }

  private async *sendWithProfile(ctx: SendContext, configured: NodeJS.ProcessEnv,
    applyProfile: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv): AsyncIterable<AgentEvent> {
    if (configured.ANTHROPIC_BASE_URL && !configured.ANTHROPIC_API_KEY && !configured.ANTHROPIC_AUTH_TOKEN) {
      yield { type: 'error', message: '未配置 API 密钥，请填写当前 Claude Code 网关的密钥。' };
      return;
    }
    if (this.localCli && await this.resolveLocalCli()) {
      if (ctx.signal?.aborted) return;
      const systemPrompt = ctx.pureMode
        ? (ctx.systemPrompt ?? '')
        : withExtensionsContext(withMemoryContext(ctx.systemPrompt ?? '', ctx.memoryCwd), ctx.textOnlyRequest ? null : this.descriptor.id);
      yield* this.localCli.send({ ...ctx, systemPrompt }, env => withGitBash(applyProfile(env)));
      return;
    }
    const apiKey = configured.ANTHROPIC_API_KEY?.trim() ||
      (configured.ANTHROPIC_BASE_URL ? configured.ANTHROPIC_AUTH_TOKEN?.trim() : undefined);
    if (!apiKey) {
      this.closeWarm();
      yield { type: 'error', message: CLAUDE_KEY_REQUIRED };
      return;
    }
    const queue = new AsyncQueue<AgentEvent>();
    const sessionId = ctx.sessionId;
    let aborted = false;
    const controller = new AbortController();
    /** 命中预热时指向 spare 自己的中断器（声明必须在 abort 之前：linkAbort 可能同步触发） */
    let warmController: AbortController | null = null;

    const abort = () => {
      aborted = true;
      this.replies.clear(sessionId);
      controller.abort();
      warmController?.abort();
      queue.close();
    };
    this.active.set(sessionId, { abort });
    const unlinkAbort = linkAbort(ctx.signal, abort);

    const canUseTool = createCanUseToolBridge({
      queue,
      replies: this.replies,
      memory: this.approvalMemory.forTurn(sessionId, ctx.permissionMode),
      ctx,
      sessionId,
      // 持久授权的键之一（2026-11-12）：一个适配器实例只对应一个 Agent
      agentId: this.descriptor.id,
      options: SDK_PERMISSION_OPTIONS,
      expiresInMs: PERMISSION_TIMEOUT,
    }) as unknown as CanUseTool;

    const started = Date.now();
    const binary = bundledBinary();
    const stderrLines: string[] = [];

    // 人设与记忆：用 preset 而不是替换 systemPrompt ——
    // 替换会把 Claude Code 自己的工具使用规范一起抹掉，模型行为会明显退化。
    // A167：技能清单叠在记忆之后（P3，只对 prompt 态 Agent 生效）。
    // A209：回答语言追加在最末；`append` 语义天然不覆盖 preset 自带的工具规范。
    const extraPrompt = ctx.pureMode
      ? ctx.systemPrompt ?? ''
      : withAnswerLanguage(
          withExtensionsContext(
            withMemoryContext(ctx.systemPrompt ?? '', ctx.memoryCwd),
            ctx.textOnlyRequest ? null : this.descriptor.id
          ),
          ctx.answerLanguage
        );
    const warmEntry = this.takeWarm(ctx, binary, extraPrompt, apiKey, configured);

    void (async () => {
      let tokens = 0;
      let cost: number | undefined;
      let claimed: ClaudeWarmEntry | null = null;
      let steering = new ClaudeSteering();
      // P5 修2：看门狗声明在 try 外（finally 也要够得着）
      const waitNote = armWaitNote(
        ev => queue.push(ev),
        `正在等待 ${this.descriptor.name} 首个响应（冷启动中）…`
      );
      try {
        const sdk = await loadSdk();
        let q: AsyncIterable<SDKMessage> | null = null;

        // 预热命中：进程已完成 initialize 与 MCP 握手，claim 后只剩推理。
        if (warmEntry) {
          const spare = await warmEntry.ready;
          if (spare) {
            warmEntry.bridge.current = canUseTool;
            warmController = warmEntry.controller;
            claimed = warmEntry;
            steering = warmEntry.steering;
            steering.bind(ctx.steering);
            q = spare.query(ctx.prompt);
          }
        }

        if (!q) {
          steering.bind(ctx.steering);
          q = sdk.query({
            prompt: ctx.prompt,
            options: this.claudeOptions(ctx, extraPrompt, binary, configured, controller, canUseTool, steering, data => {
              // 只留最后几行：CLI 的诊断经常带整段堆栈，全存会把日志撑爆
              stderrLines.push(data);
              if (stderrLines.length > 30) stderrLines.shift();
            }),
          });
        }

        const streamState = createStreamTextState();
        let doneSent = false;
        let compacted = false;
        let lastInput: number | undefined;
        let lastModel: string | undefined;
        for await (const msg of q) {
          if (msg.type === 'prompt_suggestion') {
            ctx.promptSuggestion?.publish(msg.suggestion);
            if (doneSent) break;
            continue;
          }
          if (doneSent) continue;
          if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
            compacted = true;
            lastInput = undefined;
          }
          if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
            const last = msg.message?.usage;
            lastModel = msg.message?.model;
            lastInput = last && typeof last.input_tokens === 'number'
              ? last.input_tokens + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0) : undefined;
          }
          // P5 修2：首个内容事件到达 → 撤看门狗
          if (msg.type === 'assistant' || msg.type === 'stream_event') waitNote.markContent();
          const mapped = mapClaudeSdkMessage(msg, ctx, queue, streamState);
          if (mapped === 'result') {
            steering.close();
            const r = msg as {
              subtype?: string;
              is_error?: boolean;
              result?: string;
              duration_ms?: number;
              total_cost_usd?: number;
              modelUsage?: Record<string, { contextWindow?: number }>;
              usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null;
                cache_creation_input_tokens?: number | null };
            };
            if (r.subtype !== 'success' || r.is_error) {
              queue.push({
                type: 'error',
                message: String(r.result ?? 'Claude 执行失败'),
              });
            }
            const input = r.usage?.input_tokens;
            const cachedInput = r.usage?.cache_read_input_tokens ?? undefined;
            const cacheCreationInput = r.usage?.cache_creation_input_tokens ?? 0;
            const totalInput = input === undefined ? undefined : input + (cachedInput ?? 0) + cacheCreationInput;
            tokens = (totalInput ?? 0) + (r.usage?.output_tokens ?? 0);
            cost = typeof r.total_cost_usd === 'number' ? r.total_cost_usd : undefined;
            // P5 修1：result = 语义整轮结束（SDK 自己的 duration_ms 更准）——
            // done **在这里推**，不等迭代器排干（与 codex-sdk 同款修正）。
            doneSent = true;
            queue.push({
              type: 'done',
              durationMs:
                typeof r.duration_ms === 'number' ? r.duration_ms : Date.now() - started,
              ...(tokens > 0 ? { tokens } : {}),
              ...(cost != null ? { cost } : {}),
              outputTokens: r.usage?.output_tokens,
              meter: { compacted: compacted || undefined, window: lastInput === undefined ? undefined : {
                kind: 'request', used: lastInput, size: lastModel ? r.modelUsage?.[lastModel]?.contextWindow : undefined,
              } },
              tokenBreakdown: {
                input: totalInput,
                generated: r.usage?.output_tokens,
                cachedInput,
              },
            });
            // Close the user-facing stream now. The SDK sends at most one suggestion AFTER result.
            if (ctx.promptSuggestion && r.subtype === 'success' && !r.is_error) {
              const source = ctx.promptSuggestion;
              source.nativeMode = 'claude';
              queue.close();
              const stop = () => (warmController ?? controller).abort();
              source.signal.addEventListener('abort', stop, { once: true });
              continue;
            }
            break;
          }
        }

        if (!aborted && !doneSent) {
          queue.push({
            type: 'done',
            durationMs: Date.now() - started,
            ...(tokens > 0 ? { tokens } : {}),
            ...(cost != null ? { cost } : {}),
          });
        }
      } catch (err) {
        if (!aborted) {
          const detail = (claimed?.stderrLines ?? stderrLines).join('').trim();
          queue.push({
            type: 'error',
            message: `${(err as Error)?.message || String(err)}${detail ? `（stderr: ${detail.slice(-500)}）` : ''}`,
          });
        }
      } finally {
        steering.close();
        waitNote.dispose();
        ctx.promptSuggestion?.publish(null);
        queue.close();
      }
    })();

    try {
      for await (const ev of queue) yield ev;
    } catch (err) {
      yield { type: 'error', message: (err as Error).message || String(err) };
    } finally {
      unlinkAbort();
      this.replies.clear(sessionId);
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId);
    }
  }

  /**
   * 预热：起一个已完成 initialize/MCP 握手的 spare，供下一条消息 claim。
   *
   * 由注册表在「打开会话 / 新建会话」时调用（见 `registry.prewarm`）。
   * 失败、超时、旧版 SDK 不认 `startup()` 都只是「没有 spare」，
   * 不影响任何一次真实发送。
   */
  prewarm(ctx: SendContext): void {
    if (this.localStatus || (this.localStatus === undefined && this.localCli && findStandaloneClaude())) return;
    try {
      const shared = providerForTurn('claude', ctx.sharedProviderFallbackId, ctx.model);
      if (shared) ctx = { ...ctx, model: shared.model };
      const configured = claudeProfileEnv(process.env, ctx.model, effectiveClaudeCredential(shared));
      const apiKey = configured.ANTHROPIC_API_KEY?.trim();
      if (!apiKey) {
        this.closeWarm();
        return;
      }
      const binary = bundledBinary();
      if (!binary) return;
      const extraPrompt = ctx.pureMode
        ? ctx.systemPrompt ?? ''
        : withAnswerLanguage(
            withExtensionsContext(
              withMemoryContext(ctx.systemPrompt ?? '', ctx.memoryCwd),
              ctx.textOnlyRequest ? null : this.descriptor.id
            ),
            ctx.answerLanguage
          );
      const key = this.warmKeyOf(ctx, binary, extraPrompt, apiKey, configured);
      if (this.warm?.key === key) return;
      this.closeWarm();

      const controller = new AbortController();
      const bridge: { current: CanUseTool | null } = { current: null };
      const stderrLines: string[] = [];
      const entry: ClaudeWarmEntry = {
        steering: new ClaudeSteering(),
        key,
        ready: Promise.resolve(null),
        controller,
        bridge,
        stderrLines,
        idleTimer: null,
      };

      /* canUseTool 在预热时就冻结进进程，但真正的审批桥依赖本轮 queue。
         用一个可变引用转发：预热期不会有任何审批请求（还没有 prompt）；
         claim 后 send 立刻把真正的桥写进来。 */
      const proxy = ((
        toolName: string,
        input: Record<string, unknown>,
        options: unknown
      ) => {
        const fn = bridge.current;
        if (!fn) {
          return Promise.resolve({
            behavior: 'deny' as const,
            message: '预热进程尚未绑定审批通道',
            interrupt: false,
          });
        }
        return (fn as (...a: unknown[]) => Promise<unknown>)(toolName, input, options);
      }) as unknown as CanUseTool;

      entry.ready = loadSdk()
        .then(sdk => {
          if (typeof sdk.startup !== 'function') return null;
          return sdk.startup({
            options: this.claudeOptions(ctx, extraPrompt, binary, configured, controller, proxy, entry.steering, data => {
              stderrLines.push(data);
              if (stderrLines.length > 30) stderrLines.shift();
            }),
            initializeTimeoutMs: CLAUDE_PREWARM_TIMEOUT,
          });
        })
        .then(handle => {
          if (this.warm !== entry || !handle) {
            handle?.close();
            return null;
          }
          entry.idleTimer = setTimeout(() => {
            if (this.warm === entry) this.closeWarm();
          }, CLAUDE_PREWARM_IDLE_MS);
          entry.idleTimer.unref?.();
          return handle;
        })
        .catch(() => null);

      this.warm = entry;
    } catch {
      /* 预热纯优化：任何异常都不该冒到请求层 */
    }
  }

  /** 取走可用的 spare；配置键对不上就丢弃（宁可重起，也不让 spare 带旧配置跑） */
  private takeWarm(
    ctx: SendContext,
    binary: string | null,
    extraPrompt: string,
    apiKey: string,
    configured: NodeJS.ProcessEnv
  ): ClaudeWarmEntry | null {
    const entry = this.warm;
    if (!entry) return null;
    if (!binary || entry.key !== this.warmKeyOf(ctx, binary, extraPrompt, apiKey, configured)) {
      this.closeWarm();
      return null;
    }
    this.warm = null;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    return entry;
  }

  private closeWarm(): void {
    const entry = this.warm;
    this.warm = null;
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    void entry.ready.then(handle => handle?.close()).catch(() => {
      /* 已经死掉的 spare：忽略 */
    });
  }

  /**
   * 预热键。必须覆盖 `claudeOptions` 在预热时就冻结的**所有**宿主级选项：
   * 少一项就可能让 spare 带着旧配置接客（例如换了模型却仍用旧进程）。
   */
  private warmKeyOf(ctx: SendContext, binary: string, extraPrompt: string, apiKey: string, configured: NodeJS.ProcessEnv): string {
    return [
      this.descriptor.id,
      binary,
      ctx.cwd || '',
      ctx.model || '',
      nativeEffort('claude', ctx.reasoningEffort) || '',
      ctx.resumeToken || '',
      ctx.chatKind === 'group' && !ctx.groupMember ? 'temporary' : '',
      ctx.permissionMode || 'default',
      ...(ctx.historySearchTool ? ['history'] : []),
      ...(ctx.clabTools ? ['clab'] : []),
      ...(wantsSuggestions(ctx) ? ['promptSuggestions'] : []),
      ctx.sessionId,
      configured.ANTHROPIC_BASE_URL ?? '',
      configured.ANTHROPIC_API_KEY ? 'api-key' : 'bearer',
      createHash('sha256').update(apiKey).digest('hex'),
      createHash('sha1').update(extraPrompt).digest('hex').slice(0, 16),
    ].join('\u0001');
  }

  /** `query()` 与 `startup()` 共用的选项构造（两处必须完全一致，否则预热白做） */
  private claudeOptions(
    ctx: SendContext,
    extraPrompt: string,
    binary: string | null,
    configured: NodeJS.ProcessEnv,
    abortController: AbortController,
    canUseTool: CanUseTool,
    steering: ClaudeSteering,
    stderr: (data: string) => void
  ): ClaudeOptions {
    // SDK receives the Console key through the child environment, never through argv.
    const env: NodeJS.ProcessEnv = { ...configured };
    for (const name of [
      'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
    ]) delete env[name];
    if (env.ANTHROPIC_API_KEY) delete env.ANTHROPIC_AUTH_TOKEN;
    const clabMcp = ctx.clabTools && !ctx.conversationOnly ? clabStdioMcpEntry(ctx.sessionId) : undefined;
    if (clabMcp) Object.assign(env, clabControlChildEnv(ctx.sessionId));
    return {
      env,
      cwd: ctx.cwd || process.cwd(),
      ...(ctx.model ? { model: ctx.model } : {}),
      effort: nativeEffort('claude', ctx.reasoningEffort),
      ...(ctx.resumeToken ? { resume: ctx.resumeToken } : {}),
      ...(ctx.chatKind === 'group' && !ctx.groupMember && !ctx.resumeToken ? { persistSession: false } : {}),
      ...claudePermissionMode(ctx),
      ...(binary ? { pathToClaudeCodeExecutable: binary } : {}),
      abortController,
      canUseTool,
      hooks: steering.hooks,
      // P1：0.3.316 的 Options 已支持该字段；打开后才会收到 `stream_event`
      // （SDKPartialAssistantMessage），正文才能逐块而不是整条到达。
      includePartialMessages: true,
      ...(wantsSuggestions(ctx) ? { promptSuggestions: true } : {}),
      mcpServers: {
        ...(ctx.historySearchTool ? { [KB_MCP_SERVER_NAME]: kbMcpServerSpec(ctx.sessionId, this.descriptor.id) } : {}),
        ...(clabMcp ? { [CLAB_MCP_SERVER_NAME]: clabMcp } : {}),
      },
      systemPrompt: extraPrompt
        ? { type: 'preset', preset: 'claude_code', append: extraPrompt }
        : { type: 'preset', preset: 'claude_code' },
      stderr,
    };
  }

  abort(sessionId: string): void {
    this.localCli?.abort(sessionId);
    this.active.get(sessionId)?.abort();
    this.active.delete(sessionId);
  }

  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    return this.replies.settle(requestId, decision) || this.localCli?.resolvePermission(requestId, decision) === true;
  }

  dispose(): void {
    this.localCli?.dispose();
    this.closeWarm();
    for (const entry of this.active.values()) entry.abort();
    this.active.clear();
    this.replies.clear();
    this.approvalMemory.clear();
  }

  resetSession(sessionId: string): void {
    this.approvalMemory.delete(sessionId);
  }
}

/**
 * Claude SDK 消息 → 统一事件。
 *
 * 返回 `'result'` 表示这轮结束（用量由调用方统一收尾，避免 done 发两次）。
 * `system/init` 之外的 system 子类型（status / compact_boundary / …）走
 * raw 旁路，与 WorkBuddy 通道的「不静默丢弃」保持一致。
 */
/**
 * 整条 assistant 消息到达时，把「增量已经推出去的部分」剪掉再交给块级映射。
 * 不剪的话，同一段正文会先按 delta 推一遍、再按整条消息推一遍，直接翻倍。
 * 空块直接丢弃，避免产生空 text/thinking 节点。
 */
function dedupeAssistant(message: Record<string, unknown>, stream: StreamTextState): Record<string, unknown> {
  const payload = message.message;
  if (!payload || typeof payload !== 'object') return message;
  const content = (payload as { content?: unknown }).content;
  if (typeof content === 'string') {
    return { ...message, message: { ...payload, content: takeStreamedTotalText(stream, content) } };
  }
  if (!Array.isArray(content)) return message;
  const next = content
    .map((block, index) => {
      if (!block || typeof block !== 'object') return block;
      const item = block as Record<string, unknown>;
      if (item.type === 'text') {
        const text = takeStreamedText(stream, index, String(item.text ?? ''));
        return text ? { ...item, text } : null;
      }
      if (item.type === 'thinking') {
        const thinking = takeStreamedThinking(stream, index, String(item.thinking ?? ''));
        return thinking ? { ...item, thinking } : null;
      }
      return item;
    })
    .filter((block) => block !== null);
  return { ...message, message: { ...payload, content: next } };
}

export function mapClaudeSdkMessage(
  msg: SDKMessage,
  ctx: SendContext,
  queue: AsyncQueue<AgentEvent>,
  stream: StreamTextState
): 'continue' | 'result' {
  const receipt = claudeMessageReceipt(msg);
  if (receipt) queue.push({ type: 'init', sessionId: ctx.sessionId, receipt });
  const m = msg as unknown as {
    type?: string;
    subtype?: string;
    session_id?: string;
    model?: string;
    message?: unknown;
    event?: unknown;
    /** 子 Agent 的流带这个字段；它的增量不能和主回答共用一份去重缓存 */
    parent_tool_use_id?: string | null;
  };

  if (m.type === 'system' && m.subtype === 'init') {
    if (m.parent_tool_use_id) return 'continue';
    queue.push({
      type: 'init',
      sessionId: ctx.sessionId,
      model: m.model ?? ctx.model,
      resumeToken: m.session_id ?? null,
      source: 'native',
    });
    return 'continue';
  }

  if (m.type === 'result') return 'result';

  // P1：`includePartialMessages` 打开后，正文先以流事件到达。
  // 能识别的直接下发；不能识别的继续落到 raw 旁路。
  if (m.type === 'stream_event') {
    // 子 Agent（Task 工具）的流事件也带 type='stream_event'，但和主回答是
    // 两段独立正文。混进同一份缓存会让 message_start 清掉主回答的进度，
    // 整条消息随后又被重发一遍 —— 正是要防的翻倍。子流不取增量：
    // 它随后的整条 assistant 消息按原样下发（与打开 includePartialMessages 前一致）。
    if (m.parent_tool_use_id) return 'continue';
    const events = mapStreamTextEvent(m, stream);
    if (events) {
      for (const ev of events) queue.push(ev);
      return 'continue';
    }
  }

  if (m.type === 'assistant' || m.type === 'user') {
    // 与 WorkBuddy 同一套整条签名去重：跨字符串/数组形状与 block index 变化。
    if (m.type === 'assistant' && !m.parent_tool_use_id) {
      const content = (m.message as { content?: unknown } | undefined)?.content;
      if (isDuplicateWholeMessage(stream, content)) return 'continue';
    }
    const payload = m.type === 'assistant' && !m.parent_tool_use_id ? dedupeAssistant(m, stream) : m;
    const events = mapClaudeCodeLine(payload);
    if (Array.isArray(events)) {
      for (const ev of events) {
        // 子 Agent / 子任务（2026-11-22）：SDK 消息带 parent_tool_use_id 时，
        // 本消息里的 tool_use 都属于那个父 Task 工具。事件后处理补上
        // parentToolId，投影器落块，前端据此归到子代理分组。
        // 其他适配器不产这个字段，前端对缺省值平铺（老数据同款）。
        queue.push(
          ev.type === 'tool' && m.parent_tool_use_id
            ? { ...ev, parentToolId: m.parent_tool_use_id }
            : ev.type === 'text' && m.type === 'assistant' && !m.parent_tool_use_id
              ? { ...ev, fullMessage: true }
              : ev
        );
      }
    } else if (events) {
      queue.push(
        events.type === 'text' && m.type === 'assistant' && !m.parent_tool_use_id
          ? { ...events, fullMessage: true }
          : events
      );
    }
    return 'continue';
  }

  // 未映射的原生消息原样旁路（SDKMessage 有四十多种，逐个手写只会漏）
  queue.push({
    type: 'raw',
    channel: `sdk:${String(m.type ?? 'unknown')}${m.subtype ? `/${String(m.subtype)}` : ''}`,
    payload: msg,
  });
  return 'continue';
}

// 供验收脚本复用探测逻辑（与 sdk.ts 的 getLastAuthUrl 同属探测辅助）
export { bundledBinary };
