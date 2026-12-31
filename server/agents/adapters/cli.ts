/**
 * CLI 适配器：把任意「命令行 Agent」包装成统一的 AgentEvent 流。
 *
 * 安全要点（这是本适配器最重要的设计约束）：
 *   用户输入（prompt）会原封不动地作为 argv 的一个元素传给子进程，
 *   **绝不经过 shell**。具体做法是先解析 npm 生成的 `.cmd` 垫片、
 *   拿到真实的 JS 入口，然后直接 `node <entry.js> ...args`。
 *   这样既绕开了 Windows 上 cmd.exe 的引号转义地狱，也从根上
 *   消除了命令注入（`; rm -rf` 之类只会被当成普通文本参数）。
 */

import { ACTIVE_TURN_HARD_CAP_MS, MODEL_IDLE_TIMEOUT_MS } from '../../../shared/timing.js';
import { ActiveWork } from '../active-work.js';
import { activeRuntime } from '../runtimeFiles.js';
import { desktopInstallations } from '../desktopInstallations.js';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, type ChildProcess, type ChildProcessByStdio } from 'child_process';
import type { Readable, Writable } from 'stream';
import { randomUUID } from 'crypto';
import { advertisesAutoApproval, isQoderCli, nativeRestrictions, openCodeMode } from '../native-modes.js';
import { isOpenCodeUsage, openCodeUsageStart } from '../../../shared/failed-turn.js';
import { modeUnavailable } from '../permissions.js';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { AsyncQueue, PendingReplies, linkAbort } from '../channel.js';
import { decideToolAccess, isFileEdit, toolApprovalMode } from '../toolPolicy.js';
import { evaluateToolCall } from '../permission-gate.js';
import { commandOf } from '../file-access.js';
import { fileApproval } from '../file-grants.js';
import { currentPermissionRules } from '../../permission-rules.js';
import { hasPiSession } from '../../dangling.js';
import { clabControlChildEnv } from '../../assistant-control.js';
import { isClabMcpTool } from '../../../shared/assistant-control.js';
// 「该 Agent 永久」的落库查询（2026-11-12 变体 A）。CLI 目录只有 allow/deny
// 两档、弹不出范围选择器，但授权检查在公共路径上：有授权就自动放行，无授权照旧问。
import { hasAgentGrant } from '../../permission-grants.js';
import {
  CLI_PERMISSION_OPTIONS,
  buildDenialMessage,
  reasonCodeOfKind,
} from '../../../shared/permissions.js';
import {
  inspectKimiCodeCredentials,
  formatLocalMinute,
  type CredentialVerdict,
} from '../credentialStatus.js';
import { appendFailureAdvice, recoveryHintFor } from '../recovery.js';
import { inspectPiDefaultCredential } from '../piConfig.js';
import { PiRpcTurn } from './pi-rpc.js';
import { samplePi } from '../prompt-sample.js';
import { resolveCliCredentialSources } from '../credentialSources.js';
import { prepareGeminiKeyEnvironment, supportsGeminiAuthOverride } from '../geminiKeyEnvironment.js';
import { claudeProfileEnv } from '../claudeCredentials.js';
import { claudeMessageReceipt, openCodeRouteReceipt, zcodeSelectionReceipt, zcodeTurnReceipt } from '../provider-receipt.js';
import { boundProvider, openCodeProviderModel, piProviderFile, providerForTurn, zcodePersonalProviderFile, zcodeProviderFile } from '../../shared-providers.js';
import { parseZcodeModelId } from '../../../shared/zcode-model.js';
import { withAnswerLanguagePrefix } from '../../answer-language.js';
import type { AgentDefinition, CliSpec } from '../definitions.js';
import {
  findAgentExecutable,
  resolveAnyLaunchTarget,
  isUnresolvedShim,
  isIdeLauncher,
  probeVersion,
  PROBE_VERSION_TIMEOUT_MS,
  runCapture,
  allHostsUnreachable,
  type LaunchTarget,
} from '../probe.js';
import { isQoderDesktopSignedIn } from '../familyHints.js';
import { qoderModelSettings } from '../qoder-models.js';
import { describeOpenCodeFreeLimit, isOpenCodeFreeModel, openCodeFreeLimitReader } from '../opencode-free-limit.js';
import type {
  AgentEvent,
  AgentProvider,
  AgentStatus,
  AgentDescriptor,
  PermissionDecision,
  SendContext,
} from '../types.js';
import { withoutNativeSession } from '../types.js';
import {
  buildStdinUserMessage,
  classifyControlMessage,
  buildControlResponse,
  buildControlError,
  buildInterruptRequest,
  claudeStdioMode,
  type CanUseToolAsk,
  type ControlAsk,
} from './claude-control.js';

/** 去掉终端颜色 / 光标控制序列 */
const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/**
 * 单次 CLI 调用的**总墙钟兜底**（含全部工具步骤）。
 *
 * 2026-11-20 用户实测反馈后重定义：原默认 480 秒是「整条指令」的墙钟超时，
 * 但编码类 Agent（Pi/Codex/Kimi…）一轮跑 23 步改 5 个文件轻松超过 8 分钟，
 * 被这堵墙无差别击杀（「Pi 超过 480 秒仍未完成，已终止」）。Codex/Hermes/
 * ZCode 等的口径都是**每一步/静默**计时，从不按整条指令掐表。
 *
 * 现口径：流式协议（jsonl/text）由 DEFAULT_IDLE_TIMEOUT_MS 判生死 —— 任何
 * stdout/stderr 输出都重置；本值降级为失控兜底（进程哪怕一直吐进度也最多
 * 跑这么久），默认 6 小时。仍可被 spec.timeoutMs / CLAB_CLI_TOTAL_TIMEOUT_MS
 * 覆盖。导出给闸门断言。
 */
export const DEFAULT_TIMEOUT_MS = ACTIVE_TURN_HARD_CAP_MS;
const SINGLE_RESPONSE_TIMEOUT_MS = 60 * 60_000;

/**
 * 静默上限：流式协议下连续这么久没有任何输出（stdout/stderr 都算「活着」）
 * 才判死。默认 15 分钟 —— 2026-11-21 用户拍板再次放宽：无人值守跑长任务
 * 是核心场景，「工具静默几分钟」是合法工作状态（Pi 的 tool_execution_start
 * → end 之间、非流式网关的等待期都可能整段无声），宁可晚判死也不误杀；
 * 真卡死仍有总墙钟兜底 + 可随时手动停止。
 *
 * `json-object`（单次模式，进程结束前没有任何增量输出）不适用静默判定，
 * 只受总墙钟约束。可被 spec.idleTimeoutMs / CLAB_CLI_IDLE_TIMEOUT_MS 覆盖。
 */
export const DEFAULT_IDLE_TIMEOUT_MS = MODEL_IDLE_TIMEOUT_MS;

/** 总墙钟 / 静默上限的环境变量覆盖（>0 才生效；闸门与部署调参用） */
const ENV_TOTAL_TIMEOUT_MS = Number(process.env.CLAB_CLI_TOTAL_TIMEOUT_MS) || 0;
const ENV_IDLE_TIMEOUT_MS = Number(process.env.CLAB_CLI_IDLE_TIMEOUT_MS) || 0;

/**
 * A106：优雅中止的宽限窗（毫秒）。
 * 先 SIGTERM 让 CLI 自己收尾，宽限到头仍不退才 SIGKILL。
 */
const TERM_GRACE_MS = 3000;

/**
 * A205：终止后的有界收尾窗（毫秒）。
 *
 * 为什么必须有它：Windows 上只杀直接子进程时，它拉起的 bash/PowerShell
 * 孙进程会继承 stdout/stderr 句柄。孙进程不死，Node 的 `close` 就永远不触发
 * —— 这一轮会一直挂着不结算，而超时后工具还在后台跑。
 * 终止后最多等这么久，等不到 `close` 就主动断开读端并结算，账必须当场结掉。
 *
 * 注：2026-11-03 的真机取证（qoder-cn）显示，用户看到的「14m5s」是
 * 两个并行工具各自 ~7 分钟、时长求和得到，墙钟其实正好 480 秒；
 * 这一层是防御性兜底，不是那次现象的直接原因。
 */
const KILL_SETTLE_MS = 5000;

/**
 * A106：双向模式下权限请求的等待上限。
 * 与 SdkAdapter 保持同值同语义（超时按拒绝计），前端提示文案也一致。
 */
const PERMISSION_TIMEOUT = 5 * 60 * 1000;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/**
 * A106：优雅终止子进程 —— 先 SIGTERM，宽限到头仍不退再 SIGKILL。
 *
 * 为什么抽成模块级函数：send() 的终止链、generator 的 finally 兜底、
 * abort() 三处都要用。曾经只有 send() 会 kill，abort() 是另一种死法 ——
 * 两份实现必然漂移，所以收成一处。
 *
 * timers 可注入是为了**不起真进程也能测**（见 scripts/verify-a106-*.ts）。
 *
 * ⚠️ Windows 现实（写下来避免以后误判「改了没生效」）：Node 在 Windows 上
 * 把 SIGTERM 也映射到 TerminateProcess，没有真正的优雅窗口 —— 这条只在
 * macOS/Linux 实际生效；Windows 上行为与直接 kill 一致，但升级计时器
 * 保证了不会留下退不掉的进程。
 *
 * A205（Windows）：只杀直接子进程收不干净 —— CLI 拉起的 bash/PowerShell
 * 孙进程会继续跑，并继承 stdout/stderr 句柄（`close` 因此永不触发）。
 * Windows 上改用 `taskkill /pid <pid> /T /F` 杀整棵树；taskkill 本身失败
 * （进程已退、命令缺失、权限不足）再回退到 `child.kill()`。
 * 注意：这是尽力而为 —— taskkill 与 child.kill 都失败时，孙进程仍可能残留。
 *
 * @returns 取消升级的函数（进程自己退了就调它，省一次 SIGKILL）
 */
type TerminateTimers = { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
type TerminateDeps = {
  /** 测试注入：默认取 process.platform */
  platform?: NodeJS.Platform;
  /** 测试注入：默认 node:child_process 的 spawn */
  spawnProc?: typeof spawn;
};

export function terminateGracefully(
  child: ChildProcess,
  graceMs: number,
  timers: TerminateTimers = { setTimeout, clearTimeout },
  deps: TerminateDeps = {}
): () => void {
  if (child.killed) return () => {};
  const platform = deps.platform ?? process.platform;
  const spawnProc = deps.spawnProc ?? spawn;
  const fallback = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已经退了，忽略 */
    }
  };

  if (platform === 'win32') {
    const pid = child.pid;
    if (!pid) {
      fallback();
      return () => {};
    }
    let fellBack = false;
    const onFail = () => {
      if (fellBack) return;
      fellBack = true;
      fallback();
    };
    try {
      const tk = spawnProc('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      tk.on('error', onFail);
      tk.on('exit', code => {
        // 128 = 进程已不存在；其它非 0 也说明树没杀干净
        if (code !== 0) onFail();
      });
    } catch {
      onFail();
    }
    // taskkill /F 已是终态，无需再排 SIGKILL 升级
    return () => {};
  }

  const pid = child.pid;
  // POSIX：子进程以 detached 拉起（自成进程组）时先对整组发信号，
  // 组信号失败（ESRCH / 无权限 / 未 detached）回退到只杀直接子进程。
  const signal = (s: NodeJS.Signals) => {
    if (pid) {
      try {
        process.kill(-pid, s);
        return;
      } catch {
        /* 组不存在，走下面的直接子进程 */
      }
    }
    try {
      child.kill(s);
    } catch {
      /* 进程已死，忽略 */
    }
  };
  signal('SIGTERM');
  const t = timers.setTimeout(() => signal('SIGKILL'), graceMs);
  t.unref?.();
  return () => timers.clearTimeout(t);
}

/** 判断输出里是否像「未登录 / 缺密钥」 */
const AUTH_HINT_RE =
  /(not logged in|please log ?in|login required|authentication required|unauthenticated|unauthorized|invalid api key|api key not|missing api key|no api key|401|403|credential)/i;

/**
 * 判断输出里是否像「额度用尽 / 被限流」。
 *
 * 必须和 AUTH_HINT_RE 分开判：两者都表现为 CLI 退出码非 0、stderr 可能为空，
 * 但处置方式完全相反 —— 一个是换个模型/充值后重试，一个是去登录。
 */
const QUOTA_HINT_RE =
  /(429|too many requests|rate.?limit|usage limit|quota|insufficient_quota|free usage limit|额度|限流|余额不足|配额)/i;

/** `~/xxx` 展开成绝对路径（日志目录给用户看，不能带 `~` 让人猜） */
export function expandLogPath(dir: string): string {
  if (dir === '~') return os.homedir();
  if (dir.startsWith('~/') || dir.startsWith('~\\')) return path.join(os.homedir(), dir.slice(2));
  return dir;
}

/** 结构化错误往往是整段 JSON，压成一行并截断，避免把界面撑爆 */
function clipOneLine(value: string, max = 320): string {
  const one = value.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export interface CliFailureInput {
  name: string;
  code: number | null;
  /** stderr 尾部若干行（已 trim、已去 ANSI） */
  stderrTail: string;
  /** 从结构化输出里捕获的最后一条错误（stderr 为空时的唯一线索） */
  lastStructuredError?: string;
  /** 该 CLI 自己的日志目录；没配置就不要假装有 */
  logDirs?: string[];
  /** spawn 阶段就失败（ENOENT 等），此时没有退出码 */
  spawnError?: { message: string; code?: string };
  /** 失败的是哪个 Agent —— 用于把「怎么恢复」贴到文案里 */
  agentId?: string;
}

/**
 * 组装 CLI 失败的最终文案。
 *
 * 三个目标：
 *   ① 额度/限流（429）与「二进制缺失/未安装」在文案上一眼可分；
 *   ② stderr 为空时不能只留「退出码 N」，要么给结构化错误、要么给日志目录，
 *      两者都没有就明说「CLI 未输出原因」，不静默；
 *   ③ 仍然只取 stderr 尾部若干行，不把整段输出倒到界面。
 *
 * 2026-11：末尾统一补「怎么恢复：…」，把 401/403、429、未安装翻译成下一步动作。
 */
export function describeCliFailure(input: CliFailureInput): string {
  const { name, code, stderrTail } = input;
  const logDirs = (input.logDirs ?? []).map(expandLogPath);

  if (input.spawnError) {
    const enoent =
      input.spawnError.code === 'ENOENT' || /ENOENT|not found|找不到指定的文件/i.test(input.spawnError.message);
    const base = enoent
      ? `${name} 未找到可执行文件（可能未安装，或不在 PATH 里）：\n${clipOneLine(input.spawnError.message)}`
      : `${name} 子进程启动失败：\n${clipOneLine(input.spawnError.message)}`;
    return appendFailureAdvice(input.agentId ?? '', base);
  }

  const quota = QUOTA_HINT_RE.test(`${stderrTail}\n${input.lastStructuredError ?? ''}`);
  const head = `${name} 退出码 ${code ?? '未知'}${quota ? '（疑似上游限流/额度用尽，不是本地没装好）' : ''}`;

  if (stderrTail) return appendFailureAdvice(input.agentId ?? '', `${head}：\n${stderrTail}`);

  const parts: string[] = [];
  if (input.lastStructuredError) {
    parts.push(`CLI 未在 stderr 输出原因，最后一次结构化错误：\n${clipOneLine(input.lastStructuredError)}`);
  } else {
    parts.push('CLI 未在 stderr 输出原因。');
  }
  if (logDirs.length) parts.push(`可查看该 CLI 自己的日志：\n${logDirs.join('\n')}`);
  else if (!input.lastStructuredError) {
    parts.push('也没有可用的日志目录。建议在终端里手动运行一次该命令，看它自己打印的报错。');
  }
  return appendFailureAdvice(input.agentId ?? '', `${head}：\n${parts.join('\n')}`);
}

/**
 * 子进程环境。
 * 在宿主环境基础上关掉交互与颜色，避免 CLI 以为自己在 TTY 里等输入。
 *
 * 导出给能力标定（P3）复用：标定也必须用同一套环境起子进程，
 * 否则会出现「标定说 JSON 解析不了、正常对话却好好的」这种口径不一致。
 */
export function childEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CI: '1',
    TERM: 'dumb',
    // 部分 CLI 会因 stdin 非 TTY 而进入交互模式，显式关掉
    NODE_NO_WARNINGS: '1',
  };
}

/**
 * 子进程类型：stdio 固定为 ['ignore', 'pipe', 'pipe']，
 * 所以 stdin 是 null，而 stdout / stderr 一定存在 —— 用这个精确类型，
 * 就不必在每处 `child.stdout` 后面加 `!` 断言。
 */
type CliChild = ChildProcessByStdio<null, Readable, Readable>;

/**
 * A106：双向模式的子进程类型 —— stdin 是管道。
 * 与 CliChild 分开而不是统一成 pipe：一次性模式的 stdin 语义就是
 * 「立刻 EOF」，混在一起会让「该不该写 stdin」要靠运行时猜。
 */
type BidiChild = ChildProcessByStdio<Writable, Readable, Readable>;

// A prompt can already be in argv. Once a process exists, never spawn a second
// one for the same turn, even if it exits before writing anything to stdout.
export async function startCliOnce<T extends ChildProcess>(start: () => T, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const child = start();
      if (child.pid == null) await once(child, 'spawn');
      return child;
    } catch (error) {
      const { code, syscall } = error as NodeJS.ErrnoException;
      if (attempt || !syscall?.startsWith('spawn') || !['EAGAIN', 'EBUSY', 'ETXTBSY'].includes(code ?? '')) throw error;
      await delay(250, undefined, { signal });
    }
  }
}

/**
 * 给一条「映射器不认识的 JSONL 行」起个通道名（A111）。
 *
 * 为什么单独抽成导出函数：这段逻辑埋在 `handleJsonLine` 这个闭包里，
 * 而那个闭包只有在真起子进程、真吐 stdout 时才跑得到 —— 想验证它就得起
 * 一个假 CLI，代价远大于收益。抽成纯函数后，验证脚本能直接喂各种形状的行，
 * 断言「通道名有没有把关键信息带出来」。
 *
 * 取字段的顺序按各 CLI 的实测习惯排：`type` 最常见，`event` 次之
 * （stream_event 这类包了一层），`kind` 兜底。三个都没有就记 `unknown` ——
 * 至少能看出「有这么一条、但它连类型字段都没有」。
 */
export function cliRawChannel(obj: unknown): string {
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    for (const key of ['type', 'event', 'kind'] as const) {
      const v = rec[key];
      if (typeof v === 'string' && v) {
        // subtype 必须带上：`system` 底下有十几种，只报 type 等于没报
        const sub = rec.subtype ?? rec.subType;
        return typeof sub === 'string' && sub ? `${v}/${sub}` : v;
      }
    }
  }
  return Array.isArray(obj) ? 'array' : typeof obj;
}

/**
 * Kimi Code 的凭据检测结论 → checkAuth 结果。
 *
 * 与 Codex / Claude 同一口径：过期但有 refresh_token **不判死**，
 * 只把文案改成「首次使用会尝试刷新」。
 */
export function resolveKimiCodeCredential(verdict: CredentialVerdict): {
  ok: boolean;
  hint: string;
} {
  switch (verdict.state) {
    case 'absent':
      return {
        ok: false,
        hint: `未检测到 Kimi Code 登录凭据（~/.kimi-code/credentials/kimi-code.json）。怎么恢复：${recoveryHintFor('kimicli')}`,
      };
    case 'unreadable':
      return {
        ok: false,
        hint: `Kimi Code 凭据文件无法解析（${verdict.reason}），请重新登录。怎么恢复：${recoveryHintFor('kimicli')}`,
      };
    case 'expired-needs-login':
      return {
        ok: false,
        hint: `Kimi Code 登录态已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}），且没有可用的刷新令牌，需要重新登录。怎么恢复：${recoveryHintFor('kimicli')}`,
      };
    case 'expired-refreshable':
      return {
        ok: true,
        hint: `已检测到 Kimi Code 凭据，但已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}）；首次使用会尝试刷新（未校验）`,
      };
    case 'present':
      return {
        ok: true,
        hint: verdict.expiresAt
          ? `已检测到 Kimi Code 凭据（未校验，有效期至 ${formatLocalMinute(
              new Date(verdict.expiresAt).toISOString()
            )}）`
          : '已检测到 Kimi Code 凭据（未校验）',
      };
  }
}

export class CliAdapter implements AgentProvider {
  readonly descriptor: AgentDescriptor;

  private readonly def: AgentDefinition;
  private readonly spec: CliSpec;
  /** 已解析的启动目标（惰性、带缓存） */
  private target: LaunchTarget | null = null;
  /** 探测结果缓存 */
  private status: AgentStatus | null = null;
  // Qoder 已用 --list-models 验证过凭据，目录预热可复用同一次输出。
  // 保持在适配器内，不放进名册 JSON，也不跨探测复用。
  private probeList?: { at: string; stdout: string };

  takeModelList(status: AgentStatus): string | undefined {
    if (this.probeList?.at !== status.probedAt) return;
    const { stdout } = this.probeList;
    this.probeList = undefined;
    return stdout;
  }
  /** 正在运行的子进程：sessionId → child */
  private running = new Map<string, CliChild | BidiChild>();
  /**
   * A205：终止后的有界收尾钩子：sessionId → 挂计时器的函数。
   * send() 之外调用 abort() 时也要能挂上，否则残留管道照样把会话挂住。
   */
  private armSettlers = new Map<string, () => void>();
  /**
   * A106：双向模式下待答复的权限请求（requestId → 决定）。
   * 一次性模式不产生 permission_request 事件，这张表始终是空的。
   */
  private replies = new PendingReplies<PermissionDecision>();

  constructor(def: AgentDefinition) {
    if (!def.cli) throw new Error(`CliAdapter 需要 cli 规格: ${def.descriptor.id}`);
    this.def = def;
    this.descriptor = def.descriptor;
    this.spec = def.cli;
  }

  // ============= 可执行文件定位 =============

  private async checkAutoApproval(target: LaunchTarget) {
    const result = await runCapture(target,['run','--help'],{timeoutMs:6000}).catch(()=>null);
    return result?.code === 0 && advertisesAutoApproval(result.stdout + '\n' + result.stderr);
  }

  private findBin(): string | null {
    return activeRuntime(this.descriptor.id)?.binary ??
      findAgentExecutable(this.def, this.spec.bin, this.spec.binExts);
  }

  // ============= 探测 =============

  /**
   * 探测的同步前半段：定位可执行文件 + 形态守卫，**不 spawn 任何进程**。
   *
   * 单独拆出来，是因为发消息路径不能再等一次版本探测：冷启动时先定位、
   * 先放行，版本/凭据/网络在后台回填（见 send）。
   */
  private probeTarget(now: string): { binPath?: string; blocked?: AgentStatus } {
    if (this.def.unsupportedReason) {
      this.status = {
        availability: 'unsupported',
        installed: false,
        message: this.def.unsupportedReason,
        probedAt: now,
      };
      return { blocked: this.status };
    }

    const binPath = this.findBin();
    if (!binPath) {
      const label = Array.isArray(this.spec.bin) ? this.spec.bin.join('` / `') : this.spec.bin;
      this.status = {
        availability: 'not-installed',
        installed: false,
        message: `PATH 中未找到命令 \`${label}\`。怎么恢复：${
          this.def.descriptor.installHint ?? recoveryHintFor(this.descriptor.id)
        }`,
        probedAt: now,
      };
      return { blocked: this.status };
    }

    this.target = resolveAnyLaunchTarget(binPath);

    // 垫片解析失败：宁可标记不可用，也不退回 shell（会引入注入风险）
    if (isUnresolvedShim(this.target, binPath)) {
      this.status = {
        availability: 'unsupported',
        installed: true,
        binaryPath: binPath,
        message: '无法解析该命令的启动垫片，已跳过（不退回 shell 执行以保证安全）',
        probedAt: now,
      };
      return { blocked: this.status };
    }

    // 目标文件存在但根本不是可执行程序（npm 占位脚本的典型症状）
    if (this.target.problem) {
      this.status = {
        availability: 'needs-setup',
        installed: true,
        binaryPath: binPath,
        message: `${this.target.problem}。${this.def.descriptor.installHint ?? ''}`.trim(),
        probedAt: now,
      };
      return { blocked: this.status };
    }

    /**
     * A119：把 IDE 启动器当 agent CLI 的守卫 —— 判据与理由见 isIdeLauncher()。
     *
     * 必须在 `probeVersion` **之前**拦：这类目标能起来、也能正常吐出 IDE 的
     * 版本号，跑完版本探测只会得到「就绪」这个错误结论。等真发消息时才发现，
     * 代价是用户看着界面转圈 8 分钟、桌面上凭空多出一个 IDE 窗口。
     *
     * 状态给 `unsupported`（语义就是「本机形态无法无头调用」），而不是
     * not-installed —— 文件确实在，只是它不是我们要的东西；把它报成
     * 「未安装」会让用户去重装一个已经装好的程序。
     */
    if (isIdeLauncher(this.target)) {
      this.status = {
        availability: 'unsupported',
        installed: true,
        binaryPath: binPath,
        message:
          `找到的是 ${this.def.descriptor.name} 的 IDE 命令行入口（${this.target.displayPath}），` +
          `不是 agent CLI：它把参数当成「要打开的路径」，调用时会直接拉起 IDE 窗口。` +
          `${this.def.descriptor.installHint ?? ''}`.trim(),
        probedAt: now,
      };
      return { blocked: this.status };
    }

    return { binPath };
  }

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();
    const { id } = this.descriptor;
    const isQoder = isQoderCli(id);
    const desktop = isQoder && isQoderDesktopSignedIn(os.homedir(), id)
      ? { desktopSignedIn: true }
      : {};
    const { binPath, blocked } = this.probeTarget(now);
    if (!binPath) {
      this.status = { ...(blocked ?? (this.status as AgentStatus)), ...desktop };
      if (this.status.availability === 'not-installed') {
        const installations = desktopInstallations(id);
        if (installations.length) {
          this.status.desktopInstallations = installations;
          this.status.statusSummary = '已检测到' + installations.map(i => i.name).join('、');
          this.status.statusDetail = '当前安装中未找到可供 Clab 调用的 ' + this.descriptor.command + '。';
          this.status.message = this.status.statusDetail;
        }
      }
      return this.status;
    }

    // P5：探测预算支持 per-agent 覆盖（shim 冷启动慢的 CLI，如 pi 实测 2992ms
    // 卡在默认 3s 边缘）。缺省仍是全局 3s。
    const probeBudget = this.def.probeBudgetMs ?? PROBE_VERSION_TIMEOUT_MS;
    let auth = this.checkAuth();
    // Qoder 国际版的模型列表能确认账号状态，也能识别已经失效的本地凭据。
    // 国内版保留此前的缺失文件检查，等待真机验证。
    const qoderAuth = isQoder && (id === 'qoder' || auth.unconfirmedFile) && this.target
      ? runCapture(this.target, ['--list-models'], { timeoutMs: id === 'qoder' ? 10_500 : 9_000 })
      : undefined;
    let credentialVerified: true | undefined;
    const { version, raw, timedOut } = await probeVersion(binPath, probeBudget);

    if (qoderAuth && (!timedOut || id === 'qoder')) {
      const result = await qoderAuth;
      const signInRequired = result.code !== null && result.code !== 0 && !result.timedOut &&
        /\bnot logged in\b|\blogin required\b|\bauthentication required\b|未登录|请先登录/i.test(
          `${result.stdout}\n${result.stderr}`
        );
      if (signInRequired) {
        auth = { ok: false, declared: true, hint: 'Qoder CLI 需要登录授权。' };
      } else if (result.code === 0 && result.stdout.trim()) {
        credentialVerified = true;
        this.probeList = { at: now, stdout: result.stdout };
        auth = { ok: true, declared: true, hint: 'Qoder CLI 已通过模型列表检查' };
      }
    }

    // 版本号超时不应盖过 Qoder CLI 的登录结论或已保存的本机凭据。
    const hasQoderAuthEvidence = id === 'qoder' && auth.declared && !auth.unconfirmedFile;
    if (timedOut && !hasQoderAuthEvidence) {
      this.status = {
        ...desktop,
        availability: 'unknown',
        installed: true,
        binaryPath: binPath,
        message:
          `命令版本探测超过 ${Math.round(probeBudget / 1000)} 秒未返回，状态未知。` +
          '这不影响发送消息；首条消息可能需要等进程冷启动。',
        probedAt: now,
      };
      return this.status;
    }

    // 后端可达性检查：放在凭据判定**之前**给出结论。
    //
    // 网络不通是比「没登录」更前置的阻塞 —— 一个凭据齐全、版本正常的
    // Agent 也可能一次都调不通（codex 就是活例：auth.json 有效、
    // 版本 0.161.0 探测通过，但唯一后端 chatgpt.com 被代理 502 拒绝）。
    // 先判网络，用户才不会拿着「未登录」的提示去反复登录一个永远连不上的服务。
    if (this.def.backendHosts?.length) {
      const blocked = await allHostsUnreachable(this.effectiveBackendHosts());
      if (blocked) {
        // 缺凭据时把两件事一起说清：这个 Agent 现在有**两道**门要过。
        const authPart = auth.ok ? '' : ` 另外：${auth.hint}`;
        this.status = {
          ...desktop,
          availability: 'unreachable',
          installed: true,
          binaryPath: binPath,
          version,
          message: `后端网络不可达：${blocked.join('、')}（本机与代理均连不上）。该 Agent 无法发起调用，请检查网络或代理设置。${authPart}`,
          probedAt: now,
        };
        return this.status;
      }
    }

    let availability: AgentStatus['availability'] = 'ready';
    let message: string | undefined;

    if (!auth.ok) {
      availability = 'needs-auth';
      message = auth.hint;
    } else if (id === 'qoder' && auth.unconfirmedFile) {
      availability = 'unknown';
      message = '暂未确认 Qoder CLI 的登录状态，可以点击连接检查。';
    } else if (!credentialVerified && !version && raw) {
      // 能起来但输出里没有可识别的版本 —— 多半是原生二进制缺失
      // （Claude Code 的典型症状），或者是首次运行需要初始化
      availability = 'needs-setup';
      message = `命令存在但无法正常获取版本：${raw.slice(0, 160)}。怎么恢复：${
        this.def.descriptor.installHint ?? recoveryHintFor(this.descriptor.id)
      }`;
    } else {
      // 有版本，或者命令静默退出（部分 CLI 不支持 --version）。
      // 2026-11：不再说「就绪」。这里**没有发真实请求**，能证明的只是
      // 「命令在、凭据文件/环境变量在」，所以统一口径为「已检测到凭据（未校验）」。
      const versionText = version ? `；版本 v${version}` : '（该命令不支持版本探测）';
      message = auth.declared
        ? `${auth.hint}${versionText}`
        : `命令可用，但该 Agent 未声明可检测的凭据入口（登录态未校验）${versionText}`;
    }

    const nativeAutoApproval = (id === 'deveco' || (id === 'opencode' && !nativeRestrictions(id, version))) && this.target
      ? await this.checkAutoApproval(this.target) : undefined;
    this.status = {
      ...desktop,
      ...(nativeAutoApproval !== undefined ? { nativeAutoApproval } : {}),
      availability,
      installed: true,
      binaryPath: binPath,
      version,
      message,
      credentialVerified,
      probedAt: now,
    };
    return this.status;
  }

  /**
   * 用前校验：只重读凭据文件（Kimi Code），不重新起进程、不发请求。
   * 其它 CLI 的探测成本高（要起子进程拿版本），这里返回 null 表示「无需/无法
   * 在发消息前做廉价校验」，由注册表跳过。
   */
  refreshCredential(): AgentStatus | null {
    if (this.def.descriptor.id !== 'kimicli' || !this.status?.installed) return null;
    const now = new Date().toISOString();
    const resolved = resolveKimiCodeCredential(inspectKimiCodeCredentials());
    const versionText = this.status.version ? `；版本 v${this.status.version}` : '';
    const next: AgentStatus = {
      ...this.status,
      availability: resolved.ok ? 'ready' : 'needs-auth',
      message: `${resolved.hint}${versionText}`,
      probedAt: now,
    };
    if (resolved.ok) {
      delete next.probeState;
      delete next.lastError;
    } else {
      next.probeState = 'credential-invalid';
    }
    this.status = next;
    return next;
  }

  /**
   * 低成本凭据检查：看环境变量或常见凭据文件是否存在。
   *
   * 返回的 `declared` 表示这个 Agent 有没有「可检测的凭据入口」。
   * 没有声明入口的 Agent（系统钥匙串登录等）仍然按可用处理 —— 但不假装
   * 「已登录」，文案会明确写「登录态未校验」，并由 recoveryHintFor 给出恢复路径。
   */
  private checkAuth(): { ok: boolean; hint: string; declared: boolean; unconfirmedFile?: boolean } {
    const d = this.def;
    const shared = boundProvider(d.descriptor.id);
    if (shared) return { ok: true, declared: true, hint: `已绑定共享配置「${shared.name}」（未校验）` };

    // Pi 的凭据由它自己的默认 provider 决定（auth.json → models.json → 环境变量）。
    // 只看通用 authEnvs 会把无关的 OPENAI_API_KEY 当成「凭据已配置」，而
    // settings.json 里真正默认的 provider 可能反而没有可用 Key。
    if (d.descriptor.id === 'pi') {
      const pi = inspectPiDefaultCredential();
      if (pi.configured) {
        const label = pi.model ? `Pi 默认模型 ${pi.model} 已配置凭据` : 'Pi 已配置默认模型凭据';
        return { ok: true, declared: true, hint: `${label}（未校验）` };
      }
      if (pi.provider) {
        return {
          ok: false,
          declared: true,
          hint: `Pi 默认模型 ${pi.model ?? pi.provider} 缺少可用凭据（已检查 auth.json、models.json 与相关环境变量）。怎么恢复：${recoveryHintFor('pi')}`,
        };
      }
    }

    if (d.authEnvs?.length) {
      const hit = d.authEnvs.find(name => {
        const v = process.env[name];
        return typeof v === 'string' && v.trim().length > 0;
      });
      if (hit) {
        return { ok: true, declared: true, hint: `已通过环境变量 ${hit} 配置凭据（未校验）` };
      }
    }

    // Kimi Code：凭据是 credentials/kimi-code.json，不是 config.toml。
    // 它带 expires_at / refresh_token，所以能预知过期；有刷新令牌不判死。
    if (d.descriptor.id === 'kimicli') {
      const resolved = resolveKimiCodeCredential(inspectKimiCodeCredentials());
      return { declared: true, ...resolved };
    }

    if (d.authFiles?.length) {
      const qoderConfigDir = d.descriptor.id === 'qoder' ? process.env.QODER_CONFIG_DIR?.trim() : undefined;
      const home = os.homedir();
      let files: string[];
      if (qoderConfigDir) {
        files = [path.join(qoderConfigDir, '.auth', 'user')];
      } else {
        const { sources } = resolveCliCredentialSources(
          {
            authFiles: d.authFiles,
            authFileBaseEnv: d.authFileBaseEnv,
            authFileBaseDir: d.authFileBaseDir,
          },
          { env: process.env, home }
        );
        files = sources.flatMap(s => (s.kind === 'file' ? [s.absPath] : []));
      }
      const hit = files.some(file => {
        try {
          return fs.statSync(file).isFile();
        } catch {
          return false;
        }
      });
      if (hit) {
        return { ok: true, declared: true, hint: '已检测到本机登录凭据（未校验）' };
      }

      // 候选文件缺失只说明这一种存储方式未命中。实际连接由厂商客户端验证。
      return {
        ok: true,
        declared: true,
        unconfirmedFile: true,
        hint: '暂未确认本机登录态，连接时由 Agent 验证',
      };
    }

    // 只声明了环境变量（没有凭据文件）：环境变量也没命中就是确定的未登录。
    if (d.authEnvs?.length) {
      return {
        ok: false,
        declared: true,
        hint: `${d.descriptor.apiKeyOnly ? '未配置 API 密钥' : '未检测到登录凭据'}（已检查环境变量 ${d.authEnvs.join(
          '、'
        )}）。怎么恢复：${recoveryHintFor(d.descriptor.id)}`,
      };
    }

    // 没配任何可检测的凭据：不判失败（有些 CLI 用系统钥匙串，磁盘上确实没有），
    // 但把「怎么恢复」挂上去，运行失败时用户能直接执行。
    //
    // A30：声明了 `credential` 的 Agent 直接把「去哪儿填」写进提示 ——
    // 之前这里只重复 installHint（「设置 GEMINI_API_KEY」），而打包版用户
    // 根本没有「设置环境变量」这个动作可用，等于告诉他一条走不通的路。
    const hint = d.credential
      ? `未配置凭据：请在「设置 → Agent 账号」填入 ${d.credential.keyEnv.join(
          ' 或 '
        )}（也支持环境变量）。怎么恢复：${recoveryHintFor(d.descriptor.id)}`
      : `${d.descriptor.installHint || '未检测到登录凭据，首次调用可能需要先登录'}。怎么恢复：${recoveryHintFor(
          d.descriptor.id
        )}`;

    return {
      ok: !d.authEnvs?.length && !d.authFiles?.length,
      hint,
      declared: false,
    };
  }

  /**
   * 实际用于可达性检查的后端主机。
   *
   * 声明了 `backendHostOverrideEnv` 且该变量有值时，按**它**判可达性：
   * 那是用户自己指定的接入地址（例如 Gemini 兼容网关）。官方端点被网络层
   * 阻断，并不代表用户配的这条链路也不通 —— 拿官方主机去判，会让「填了网关
   * 却仍显示不可达」成为必然。
   */
  private effectiveBackendHosts(): string[] {
    const shared = boundProvider(this.descriptor.id);
    if (shared) {
      const url = new URL(shared.baseUrl);
      return url.hostname.includes(':') ? [] : [url.host + (!url.port && url.protocol === 'http:' ? ':80' : '')];
    }
    const envName = this.def.backendHostOverrideEnv;
    const raw = envName ? (process.env[envName] ?? '').trim() : '';
    if (raw) {
      try {
        const host = new URL(raw).host;
        if (host) return [host];
      } catch {
        // 非法 URL：退回官方主机（宁可判不通，也不因为一个坏地址而报「就绪」）
      }
    }
    return this.def.backendHosts ?? [];
  }

  // ============= 调用 =============

  async *send(ctx: SendContext, applyEnvironment?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv): AsyncIterable<AgentEvent> {
    if (this.descriptor.id === 'qoder') {
      const model = ctx.model || 'Auto';
      if (!qoderModelSettings(model).enabled) {
        yield { type: 'error', message: `Qoder 的 ${model} 已关闭。请在模型菜单中选择已开启的模型。` };
        return;
      }
      ctx = { ...ctx, model };
    }
    /**
     * 冷启动优化：不要再把首字等在一次进程探测上。
     *
     * 定位（findBin / 垫片解析）是纯同步的，先做掉；版本/凭据/网络探测
     * 放到后台回填。探测结果可用于选取已知旧版 CLI 的兼容输出，不阻塞
     * 这一轮能不能发 —— 唯一例外是连可执行文件都定位不到，那就按原
     * 路径快速失败（这条路径不 spawn 任何东西）。
     */
    if (!this.status) {
      if (!this.target) this.probeTarget(new Date().toISOString());
      if (this.target) {
        void this.probe().catch(() => {
          /* 后台探测失败不影响本轮；状态会停在未知 */
        });
      } else {
        await this.probe();
      }
    }

    if (!this.target) {
      yield {
        type: 'error',
        message:
          this.status?.message ||
          `Agent ${this.descriptor.id} 当前不可用（${this.status?.availability ?? 'unknown'}）`,
      };
      return;
    }

    const started = Date.now();
    // A106：双向模式（spec.bidi）—— 把 stdin 打开并让 buildArgs 切到
    // `--input-format stream-json`。flag 位置只有 buildArgs 知道
    // （与 variadic 的 --allowedTools 有冲突），适配器只做「要不要双向」的决定。
    const bidi = this.spec.bidi === true;
    const replyScope = bidi ? randomUUID() : '';
    // A223：简单 stdin 输入。与 bidi 共用「stdin 是管道」的进程形态，
    // 但语义不同：写完 prompt 立即 EOF，没有后续控制协议。
    const stdinPrompt = !bidi && this.spec.stdinPrompt === true;
    /**
     * A209：多数 CLI **不读 `systemPrompt`** —— 各家 CLI 没有统一的系统提示参数，
     * `CLI_PERMISSION_OPTIONS` 与 `buildArgs` 也只认自己的 flag；少数有原生追加参数
     * 的 CLI（claude 的 `--append-system-prompt`、grok 的 `--rules`）直接消费
     * `ctx.systemPrompt`。其余的回答语言并进本轮用户消息（一行指令 + 空行 + 原文）。
     *
     * 「自动」档下 `withAnswerLanguagePrefix()` **原样返回 ctx.prompt**，
     * 不多一个字节 —— 这是本项设置「零副作用」的定义方式。
     */
    if (this.descriptor.id === 'pi' && (ctx.groupMember || ctx.directSession) && ctx.resumeToken &&
        !hasPiSession(ctx.resumeToken, ctx.cwd || process.cwd())) {
      if (ctx.requireNativeResume || ctx.localThread) {
        yield { type: 'error', message: 'Pi 原会话不存在，请检查工作目录或原记录。' };
        return;
      }
      ctx = withoutNativeSession(ctx);
    }
    const promptForCli = withAnswerLanguagePrefix(ctx.prompt, ctx.answerLanguage);
    const shared = applyEnvironment ? undefined : providerForTurn(this.descriptor.id, ctx.sharedProviderFallbackId, ctx.model);
    if (ctx.promptSuggestion && shared) ctx.promptSuggestion.shared = shared;
    if (shared) ctx = { ...ctx, model: shared.model };
    const zcodeModel = this.descriptor.id === 'zcode' && !shared ? parseZcodeModelId(ctx.model) : null;
    if (this.descriptor.id === 'zcode') {
      yield { type: 'init', sessionId: ctx.sessionId, receipt: shared
        ? { source: 'shared', providerName: shared.name, providerHost: new URL(shared.baseUrl).host, requestedModel: shared.model }
        : { source: 'agent', providerName: 'ZCode 本机配置' } };
    }
    let version = this.status?.version;
    const agentId=this.descriptor.id;
    if (!version && (agentId === 'opencode' && this.spec.bin === 'opencode' || agentId === 'pi' && ctx.steering ||
        (isQoderCli(agentId) || agentId === 'pi' || agentId === 'zcode') && ['plan','acceptEdits'].includes(ctx.permissionMode || ''))) {
      const binary = this.status?.binaryPath ?? this.findBin();
      if (binary) version = (await probeVersion(binary, this.def.probeBudgetMs)).version;
    }
    // Only opt into a flag known to be present on the standalone CLI.
    const [major, minor, patch] = (version ?? '').split('.').map(Number);
    // Use the verified RPC lifecycle (steer receipt + agent_settled) only
    // for interactive turns. Keep older Pi and internal calls in print mode.
    const piRpc = agentId === 'pi' && !!ctx.steering && (major > 1 || major === 1 && minor >= 11);
    const needsStdin = bidi || stdinPrompt || piRpc;
    const nativeAutoApproval = (agentId === 'deveco' || (agentId === 'opencode' && !nativeRestrictions(agentId, version))) &&
      ctx.permissionMode === 'bypassPermissions' && !ctx.conversationOnly && !ctx.isolatedReview
      ? this.status?.nativeAutoApproval ?? await this.checkAutoApproval(this.target) : undefined;
    const unavailable=modeUnavailable(this.descriptor,ctx,version,nativeAutoApproval);
    if (unavailable) {
      yield {type:'error', message:unavailable};
      return;
    }
    const suggestions = this.descriptor.id === 'claude' && bidi &&
      (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 284)))) ? ctx.promptSuggestion : undefined;
    if (suggestions) suggestions.nativeMode = 'claude';
    if (this.descriptor.id === 'zcode' && (shared || zcodeModel)) {
      const binary = this.status?.binaryPath ?? this.findBin();
      if (!version && binary) version = (await probeVersion(binary, this.def.probeBudgetMs)).version;
      if (!version || !/^\d+\.\d+\.\d+/.test(version) || this.spec.legacyOutput?.(version)) {
        yield {
          type: 'error',
          message: shared
            ? '共享配置需要 ZCode 0.17.1 或更高版本，请检查本机引擎版本。'
            : '切换 ZCode 模型需要 ZCode 0.17.1 或更高版本，请检查本机引擎版本。',
        };
        return;
      }
    }
    const output = (version && this.spec.legacyOutput?.(version)) || this.spec;

    // A100：把自己的输出方式告诉下游。纯文本解析出来的工具事件与结构化
    // 输出在界面上长得一样，但可信度差一档 —— 不标就等于把两者画成同一个样子。
    yield {
      type: 'init',
      sessionId: ctx.sessionId,
      model: ctx.model,
      receipt: shared && (agentId === 'opencode' || agentId === 'pi')
        ? { source: 'shared', providerName: shared.name, providerHost: new URL(shared.baseUrl).host, requestedModel: shared.model }
        : agentId === 'opencode' ? openCodeRouteReceipt(ctx.model) : undefined,
      source: output.parse === 'text' ? 'parsed_text' : 'structured_cli',
    };

    const queue = new AsyncQueue<AgentEvent>();
    const target = this.target;

    let child: CliChild | BidiChild;
    let cleanupProvider: (() => void) | undefined;
    try {
      const cwd = ctx.cwd || process.cwd();
      let env: NodeJS.ProcessEnv = {
        ...childEnv(),
        ...(ctx.historySearchTool ? { CLAB_KB_SESSION_ID: ctx.sessionId } : {}),
        ...(target.env ?? {}),
      };
      if (this.descriptor.id === 'claude') {
        env = applyEnvironment ? applyEnvironment(env) : claudeProfileEnv(env, ctx.model, shared
          ? { key: shared.key, baseUrl: shared.baseUrl, model: shared.model, authType: shared.authType === 'bearer' ? 'bearer' : undefined }
          : undefined);
      }
      if (this.descriptor.id === 'zcode') {
        delete env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE;
        if (shared) {
          const native = zcodeProviderFile(shared);
          env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = native.filename;
          cleanupProvider = native.cleanup;
        } else if (zcodeModel) {
          const native = zcodePersonalProviderFile(zcodeModel.providerId, zcodeModel.modelId);
          if (native) {
            env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = native.filename;
            cleanupProvider = native.cleanup;
          }
        }
      }
      if (this.descriptor.id === 'pi' && shared) {
        const native = piProviderFile(shared);
        env = { ...env, ...native.env };
        cleanupProvider = native.cleanup;
        ctx = { ...ctx, piProviderRuntime: { providerId: native.providerId, extensionPath: native.filename } };
      }
      if (agentId === 'opencode' && shared) {
        if (!(major >= 2)) throw new Error('共享模型需要 OpenCode 2.x 或更新版本，请更新组件或使用原有登录。');
        ctx = { ...ctx, model: openCodeProviderModel(env, shared) };
      }
      const args = output.buildArgs(
        promptForCli,
        bidi ? { ...ctx, inputFormat: 'stream-json' } : piRpc ? { ...ctx, inputFormat: 'pi-rpc' } : ctx
      );
      if (this.descriptor.id === 'claude' && bidi) {
        const mode = args.indexOf('--permission-mode');
        if (mode >= 0 && args[mode + 1] === 'manual') args[mode + 1] = claudeStdioMode(version);
      }
      if (this.descriptor.id === 'opencode' && args[0] === 'run' && major >= 2) {
        // v2 validates lowercase log levels and otherwise connects to an existing
        // service, whose database and environment may differ from this invocation.
        const level = args.indexOf('--log-level');
        if (level >= 0 && args[level + 1] === 'ERROR') args[level + 1] = 'error';
        args.splice(1, 0, '--standalone');
        if (nativeRestrictions('opencode', version)) openCodeMode(env, args, ctx.permissionMode);
      }
      if (suggestions) args.push('--prompt-suggestions');
      if (this.descriptor.id === 'gemini') {
        if (ctx.permissionMode === 'plan' && /[\\/]\.zcode[\\/]agents[\\/]gemini-cli[\\/]/i.test(target.displayPath)) {
          const help = await runCapture(target, ['--help'], { timeoutMs: 8000, signal: ctx.signal });
          if (help.code !== 0 || !/--approval-mode\b[^\n]*(?:\n\s+[^\n-]*)?\bplan\b/i.test(help.stdout)) {
            throw new Error('无法确认此 Gemini CLI 支持只读模式。请更新 Gemini CLI 后重试。');
          }
        }
        const auth = prepareGeminiKeyEnvironment(env, cwd);
        if (auth.needsAuthOverride) {
          const binPath = this.status?.binaryPath ?? this.findBin();
          const detectedVersion = version ?? (binPath ? (await probeVersion(binPath, this.def.probeBudgetMs)).version : undefined);
          if (!supportsGeminiAuthOverride(detectedVersion)) {
            throw new Error('Gemini CLI 保存了旧认证方式。请更新到 0.65.0 或更高版本，或在 Gemini CLI 中改用 API Key。');
          }
        }
        env = auth.env;
      }
      if (ctx.clabTools && !ctx.conversationOnly) Object.assign(env, clabControlChildEnv(ctx.sessionId));
      // 类型说明：三元表达式把 stdio 的字面量类型 widen 成了 string[]，
      // spawn 的返回值随之退化成 ChildProcess。两条分支的实际形状分别就是
      // CliChild / BidiChild，这里按事实收窄，别让后面每个调用点都写 `as`。
      child = await startCliOnce(() => spawn(target.command, [...target.prefixArgs, ...args], {
        cwd,
        // POSIX：detached 让 CLI 自成进程组，terminateGracefully 的组信号
        // 才能结束整棵树（CLI 常再拉起自己的子进程）。
        detached: process.platform !== 'win32',
        // target.env 是启动目标的一部分（如 Trae 的 ELECTRON_RUN_AS_NODE=1），
        // 必须垫在子进程环境之上 —— 少了它 Electron 会以 GUI 模式启动，
        // 挂一个看不见的窗口，stdout 永远不出东西。
        // A176：会话 id 由宿主注入，MCP 配置里不写死；kb.search 只信任这个环境变量。
        env,
        shell: false,           // ★ 关键：不经过 shell
        windowsHide: true,
        // A106：stdin 需要写 prompt（bidi / stdinPrompt）时走管道；
        // 一次性模式仍是 'ignore' —— 部分 CLI 见 stdin 是 TTY 会进交互模式。
        stdio: needsStdin ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      }) as CliChild | BidiChild, ctx.signal);
      if (cleanupProvider) {
        child.once('close', cleanupProvider);
        child.once('error', cleanupProvider);
      }
    } catch (err) {
      cleanupProvider?.();
      if (ctx.signal?.aborted) return;
      const failure = err as NodeJS.ErrnoException;
      yield { type: 'error', message: describeCliFailure({
        name: this.descriptor.name, code: null, stderrTail: '',
        spawnError: { message: failure.message, code: failure.code },
      }) };
      return;
    }

    this.running.set(ctx.sessionId, child);

    // A106：stdin 收尾。关掉 = 告诉 CLI「没有更多输入了」，
    // 它自己走完退出路径（比信号干净，有机会把会话状态写盘）。
    // 关不上也有超时与 SIGTERM→SIGKILL 终止链兜底。
    const endStdin = () => {
      if (!needsStdin) return;
      const stdin = (child as BidiChild).stdin;
      if (!stdin || stdin.destroyed) return;
      try {
        stdin.end();
      } catch {
        /* 已经断了，忽略 */
      }
    };

    const piTurn = piRpc && ctx.steering ? new PiRpcTurn((child as BidiChild).stdin, ctx.steering, endStdin) : undefined;
    if (needsStdin) {
      // stdin 的 EPIPE 是**异步**事件（进程死了之后一次迟到的 write 才会触发），
      // try/catch 拦不住。不挂监听的话它会以 unhandled 'error' 把整个服务端
      // 炸掉（A106 实测踩到：abort 之后补写 interrupt，桩进程已退）。
      (child as BidiChild).stdin.on('error', () => {
        /* 对端没了，忽略 —— 终止链会收尸 */
      });
      try {
        if (piTurn) {
          piTurn.start(promptForCli);
        } else if (bidi) {
          (child as BidiChild).stdin.write(buildStdinUserMessage(promptForCli) + '\n');
        } else {
          // A223：简单 stdin——写完立即 EOF（stdinPrompt 模式下 buildArgs
          // 不会带 prompt，这里就是它唯一的入口）
          (child as BidiChild).stdin.write(promptForCli + '\n');
          endStdin();
        }
      } catch (err) {
        yield { type: 'error', message: `写入 stdin 失败：${(err as Error).message}` };
        return;
      }
    }

    // ---- 超时与快速失败 ----
    // CLI 在遇到网络故障时会无限重连而不是退出，没有这两道闸门，
    // 一次对话就能把 HTTP 请求永久挂住（codex 实测如此）。
    let killed: 'abort' | 'timeout' | 'fatal' | null = null;
    let fatalDetail = '';
    let freeLimitDetail: string | undefined;
    const freeLimitReader = this.descriptor.id === 'opencode' && isOpenCodeFreeModel(ctx.model)
      ? openCodeFreeLimitReader(ctx.model) : undefined;
    /** A106：取消 SIGKILL 升级的函数；进程退出时调用 */
    let cancelKill: (() => void) | null = null;
    /** A205：本次 send() 是否已经结算；`close` 与有界兜底只允许结算一次 */
    let settled = false;
    // Claude Code keeps its stream-json input pipe open during tool calls.
    // Feed another user frame through that same process, never its interrupt channel.
    if (bidi && this.descriptor.id === 'claude' && ctx.steering) {
      ctx.steering.submit = text => new Promise<void | 'unavailable'>((resolve, reject) => {
        const input = (child as BidiChild).stdin;
        if (settled || child.killed || !input.writable || ctx.signal?.aborted) return resolve('unavailable');
        input.write(buildStdinUserMessage(text) + '\n', error => error ? reject(error) : resolve());
      });
    }
    /** A205：终止后的有界收尾计时器 */
    let settleTimer: NodeJS.Timeout | null = null;

    /** A205：挂上「终止后最多等 KILL_SETTLE_MS」的兜底；已结算则不挂 */
    const armSettleTimer = () => {
      if (settled) return;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => settle(null, true), KILL_SETTLE_MS);
      settleTimer.unref?.();
    };

    const releaseRun = () => {
      if (this.running.get(ctx.sessionId) === child) this.running.delete(ctx.sessionId);
      if (this.armSettlers.get(ctx.sessionId) === armSettleTimer) this.armSettlers.delete(ctx.sessionId);
    };

    // 静默判定只对流式协议（jsonl/text）生效：json-object 单次模式在进程
    // 结束前没有任何增量输出，静默判定必然误杀，只受总墙钟约束。
    const streaming = output.parse !== 'json-object';
    const timeoutMs = this.spec.timeoutMs ?? (ENV_TOTAL_TIMEOUT_MS ||
      (streaming ? DEFAULT_TIMEOUT_MS : SINGLE_RESPONSE_TIMEOUT_MS));
    const idleMs = streaming
      ? this.spec.idleTimeoutMs ?? (ENV_IDLE_TIMEOUT_MS || DEFAULT_IDLE_TIMEOUT_MS)
      : 0;
    /** 最后一次收到子进程任何输出（stdout/stderr 都算活着）的时刻 */
    const work = new ActiveWork();
    let lastOutputAt = Date.now();
    const noteOutput = () => {
      lastOutputAt = Date.now();
      armIdleCheck();
    };
    /** 'idle' = 静默判死；'total' = 总墙钟兜底。两种死法文案要分开说 */
    let timeoutKind: 'idle' | 'total' | null = null;

    const timer = setTimeout(() => {
      timeoutKind = 'total';
      stopAll('timeout');
    }, timeoutMs);
    timer.unref?.();

    /**
     * 静默看门狗（2026-11-20）：在 lastOutputAt + idleMs 的到期点挂一次性
     * 检查，新输出到来就重挂到新到期点。不用 setInterval 轮询 —— 到期时间
     * 精确（闸门用秒级 idleMs 实测不抖），也没有固定节拍的空转。
     */
    let idleTimer: NodeJS.Timeout | null = null;
    const armIdleCheck = () => {
      if (!idleMs || killed) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => {
          if (work.pending) {
            noteOutput();
          } else if (Date.now() - lastOutputAt >= idleMs) {
            timeoutKind = 'idle';
            stopAll('timeout');
          } else {
            armIdleCheck();
          }
        },
        Math.max(lastOutputAt + idleMs - Date.now(), 250)
      );
      idleTimer.unref?.();
    };
    armIdleCheck();

    /**
     * 终止子进程。
     * 注意：这里**不**关闭队列 —— 交给 settle() 统一收尾，
     * 否则「超时/致命错误」的原因就来不及写进事件流了（push 到已关闭队列会被丢弃）。
     *
     * A106：终止走 terminateGracefully（先 SIGTERM，宽限后 SIGKILL）。
     * 宽限期内 stdout 照常解析（队列没关），已产出的增量不会丢。
     *
     * A205：终止后挂有界收尾 —— 孙进程若还攥着 stdout/stderr 句柄，
     * `close` 可能永远不来；到点就断开读端并结算，不能把这一轮无限挂住。
     */
    const stopAll = (reason: NonNullable<typeof killed>, detail = '') => {
      // 先到先得：超时之后 stderr 又命中判死模式时，原因保持第一次的那个
      if (killed) return;
      killed = reason;
      piTurn?.close();
      fatalDetail = detail;
      clearTimeout(timer);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      cancelKill?.();
      cancelKill = null;
      if (!child.killed) cancelKill = terminateGracefully(child, TERM_GRACE_MS);
      armSettleTimer();
    };

    // 中止信号 → 杀子进程（linkAbort 会处理「信号已中止」的情况）
    const unlinkAbort = linkAbort(ctx.signal, () => {
      // A106：双向模式先按 control 协议礼貌中断（CLI 有机会停在这一轮，
      // 不留下半截工具调用），再走 SIGTERM→SIGKILL 终止链兜底。
      // 两者不冲突：interrupt 是「这轮别跑了」，SIGTERM 是「进程退不退」。
      if (bidi) {
        try {
          (child as BidiChild).stdin.write(buildInterruptRequest() + '\n');
        } catch {
          /* 进程已死，忽略 */
        }
      }
      stopAll('abort');
    });

    let stderrBuf = '';
    let zcodeSession: string | undefined;
    let memberSession: string | undefined;
    let lineBuf = '';
    /** 'json-object' 模式的 stdout 累积区（进程结束时整体解析） */
    let jsonBuf = '';
    let sawText = false;
    // Some OpenCode versions print run --help to stdout on a flag error,
    // even in JSON mode. Never stream the usage page as an assistant reply.
    let usagePage = '';
    let receivedFrame = false;
    /** 是否已经由行映射给出过 error 事件（避免再补一条「没有任何输出」的废话） */
    let sawError = false;
    /** 为没有独立终局事件的 CLI 保留最后一条结构化错误。 */
    let lastStructuredError = '';
    /** 适配器是否已自行给出 done（带用量）；给了就不再由 close 兜底重复发 */
    let sawDone = false;
    let readingSuggestion = false;
    /** 中途上报的用量（每步一次的那种），收尾时并进 done */
    let lastUsage: Omit<Extract<AgentEvent, { type: 'usage' }>, 'type'> = {};

    // 有状态的映射器（每个会话一份，避免并发串味）；没有就用无状态的 mapLine
    const mapLine = this.spec.createMapper?.(ctx) ?? this.spec.mapLine;

    // ---- A106：双向模式的 control 协议处理 ----

    /**
     * 判定并应答一次 can_use_tool。
     *
     * 判定顺序与 SdkAdapter.canUseTool **逐条一致**（顺序即安全）：
     *   ① 场景白名单（排他语义，最先判 —— bypass 只是「不弹窗」，
     *      不是「白名单作废」；反过来的话「问答」场景配全放行就等于没限制）
     *   ② 权限门禁（规则匹配 + Bash 分类器，deny 任何模式都拦；
     *      工作目录外与凭据文件在完全访问以外的模式下要问用户）
     *   ③ bypassPermissions 直接放行（用户已经表态）
     *   ④ 用户规则明示允许（auto）
     *   ⑤ 其余 → 弹给用户，超时按拒绝计
     */
    const decideAndRespond = async (ask: CanUseToolAsk): Promise<void> => {
      const toolUseEcho = ask.toolUseId ? { toolUseID: ask.toolUseId } : {};
      const respond = (payload: Record<string, unknown>) => {
        try {
          (child as BidiChild).stdin.write(
            buildControlResponse(ask.requestId, { ...payload, ...toolUseEcho }) + '\n'
          );
        } catch {
          /* 进程已死，忽略 —— CLI 不在了，回复没有接收方 */
        }
      };

      if (isClabMcpTool(ask.toolName)) {
        respond(
          ctx.clabTools && !ctx.conversationOnly
            ? { behavior: 'allow', updatedInput: ask.input }
            : { behavior: 'deny', message: '本轮未接入 Clab 受控工具。' }
        );
        return;
      }

      const gate = decideToolAccess(ctx.allowedTools, ask.toolName);
      if (!gate.allowed) {
        console.log(
          `[CLI:bidi] 工具被场景白名单拦截: ${ask.toolName} (category=${gate.category ?? 'unlisted'})`
        );
        respond({
          behavior: 'deny',
          message: buildDenialMessage('rule_blocked', gate.reason ?? '场景未授权该工具'),
        });
        return;
      }

      const mode = toolApprovalMode(ctx);
      const verdict = evaluateToolCall({
        toolName: ask.toolName,
        input: ask.input,
        cwd: ctx.cwd,
        rules: currentPermissionRules(),
        mode,
        attachments: ctx.fileAccess?.attachments,
      });
      if (verdict.decision === 'deny') {
        console.log(`[CLI:bidi] 门禁拦截 ${ask.toolName}: ${verdict.rule} — ${verdict.reason ?? ''}`);
        respond({
          behavior: 'deny',
          message: buildDenialMessage('rule_blocked', verdict.reason ?? verdict.rule),
        });
        return;
      }

      const file = verdict.decision === 'ask' && verdict.files
        ? fileApproval(ctx, this.descriptor.id, mode,
          { toolName: ask.toolName, command: commandOf(ask.input), cwd: ctx.cwd }, verdict.files)
        : undefined;
      if (mode === 'bypassPermissions' || file?.granted || (!file && (verdict.auto ||
          (mode === 'acceptEdits' && isFileEdit(ask.toolName))))) {
        respond({ behavior: 'allow', updatedInput: ask.input });
        return;
      }

      // ---- 2026-11-12 持久授权（「该 Agent 永久」）----
      // 与 SDK 桥接同序：白名单 / 门禁 / bypass / auto 之后才查表 —— 授权
      // 只省「问用户」，门禁的高危拦截在它前面原样生效。命中即按协议的
      // allow 应答回给 CLI，不发 permission_request；轨迹留一条叙述可审计。
      // 注意：CLI 的选项目录只有 allow/deny，弹不出范围选择器，所以这里
      // 正常情况下不会有新授权产生 —— 检查放在公共路径上，是为了历史
      // 授权（或未来其它入口写入的授权）在同一把尺子下生效。
      if (!file && hasAgentGrant(this.descriptor.id, ask.toolName)) {
        console.log(`[CLI:bidi] 持久授权命中，自动放行: ${this.descriptor.id} · ${ask.toolName}`);
        queue.push({
          type: 'note',
          text: `权限：已授权范围自动放行（${this.descriptor.id}：${ask.toolName}）`,
          level: 'info',
        });
        respond({ behavior: 'allow', updatedInput: ask.input });
        return;
      }

      // 双向协议只有 allow / deny 两种答复，工具级审批只摆这两档。
      // 文件范围的「本会话允许」由 Clab 自己记，仍按单次 allow 回给 CLI。
      const choices = file?.options ?? CLI_PERMISSION_OPTIONS;
      const requestId = randomUUID();
      queue.push({
        type: 'permission_request',
        requestId,
        permissionMode: mode,
        toolUseId: ask.toolUseId,
        toolName: ask.toolName,
        input: ask.input,
        // 弹窗上要显示「为什么问这一句」，否则用户只看到一堵墙
        risk: verdict.risk,
        rule: verdict.rule,
        gate: verdict.files?.kind,
        // A132：把服务端的兜底时刻如实带下去，前端才能画倒计时而不是自己猜。
        // 三家都有 PERMISSION_TIMEOUT；ACP 没有，所以 acp.ts 不带这个字段。
        expiresAt: Date.now() + PERMISSION_TIMEOUT,
        options: [...choices],
      });

      // 挂起，直到前端 POST /api/permission-response（或超时按拒绝）
      const decision = await this.replies.register(
        requestId,
        () => ({ behavior: 'deny', reasonCode: 'timeout' }),
        PERMISSION_TIMEOUT,
        replyScope,
        () => ({ behavior: 'deny', reasonCode: 'cancelled' })
      );
      const chosen = decision.optionId ? choices.find(o => o.id === decision.optionId) : undefined;
      if (decision.behavior === 'allow') {
        if (chosen?.kind === 'allow_always') file?.remember();
        respond({ behavior: 'allow', updatedInput: ask.input });
      } else {
        const code =
          (chosen && reasonCodeOfKind(chosen.kind)) || decision.reasonCode || 'user_rejected';
        respond({
          behavior: 'deny',
          message: buildDenialMessage(code, decision.message || ask.toolName),
        });
      }
    };

    const handleControlAsk = (ask: ControlAsk): void => {
      const write = (line: string) => {
        try {
          (child as BidiChild).stdin.write(line + '\n');
        } catch {
          /* 进程已死，忽略 */
        }
      };
      if (ask.kind === 'can_use_tool') {
        void decideAndRespond(ask).catch(err => {
          // 判定本身抛错（不该发生）也必须应答 —— 否则 CLI 挂到 8 分钟超时
          write(buildControlError(ask.requestId, `权限判定失败：${(err as Error).message}`));
        });
        return;
      }
      if (ask.kind === 'interrupt') {
        // 本端没发起过中断；空载荷即「已受理」
        write(buildControlResponse(ask.requestId, {}));
        return;
      }
      // 认识但没实现：明确回错，不装聋
      write(buildControlError(ask.requestId, `未实现的控制请求：${ask.subtype}`));
    };

    // ---- 输出解析 ----

    const handleText = (chunk: string) => {
      // A205：用户已经中止，迟到的输出不再投影（否则中止后还可能弹权限请求）
      if (killed === 'abort') return;
      const clean = stripAnsi(chunk);
      if (!clean) return;
      sawText = true;
      queue.push({ type: 'text', content: clean });
    };

    const handleJsonLine = (line: string) => {
      // A205：同上 —— 已中止就不再解析迟到的事件
      if (killed === 'abort') return;
      const trimmed = (shared ? line.replaceAll(shared.key, '[redacted]') : line).trim();
      if (!trimmed) return;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        // 不是 JSON：先看是不是该 CLI 的启动噪音（opencode 会往 stdout 打
        // `bun install` 进度），是噪音就丢；其余仍按纯文本处理。
        if (this.spec.ignoreLine?.(trimmed)) return;
        if (agentId === 'opencode' && !receivedFrame && !sawText &&
            (usagePage || openCodeUsageStart(stripAnsi(trimmed)))) {
          if (usagePage.length < 16000) usagePage += stripAnsi(trimmed).slice(0, 16000 - usagePage.length) + '\n';
          return;
        }
        handleText(trimmed + '\n');
        return;
      }
      receivedFrame = true;
      if (usagePage) {
        if (!isOpenCodeUsage(usagePage)) handleText(usagePage);
        usagePage = '';
      }
      const frame = obj as { type?: string; suggestion?: unknown; is_error?: boolean } | null;
      if (frame?.type === 'prompt_suggestion') {
        suggestions?.publish(frame.suggestion);
        return;
      }
      if (readingSuggestion) return;
      // A single stdout chunk can contain both an init and an approval
      // request. Stop synchronously, before the next line reaches the CLI.
      const token = this.spec.extractResumeToken?.(obj);
      const childFrame = obj as { parent_tool_use_id?: unknown; parentSessionId?: unknown } | null;
      if (token && (!(ctx.groupMember || ctx.directSession) ||
          (!memberSession && !childFrame?.parent_tool_use_id && !childFrame?.parentSessionId))) {
        if (ctx.resumeToken && token !== ctx.resumeToken) {
          queue.push({ type: 'error', message: '助手返回了不同的会话编号，已停止续接。请先在原客户端核对本轮状态。' });
          stopAll('abort');
          return;
        }
        memberSession = token;
        queue.push({ type: 'init', sessionId: ctx.sessionId, resumeToken: token,
          source: output.parse === 'text' ? 'parsed_text' : 'structured_cli' });
      }
      const piError = piTurn?.receive(obj);
      if (piError) {
        sawError = true;
        lastStructuredError = piError;
        queue.push({ type: 'error', message: piError });
        return;
      }
      if (this.descriptor.id === 'pi' && !shared && ctx.promptSuggestion && frame?.type === 'message_end') {
        const { role, provider, model } = (obj as { message?: Record<string, unknown> }).message ?? {};
        if (role === 'assistant' && typeof provider === 'string' && typeof model === 'string' &&
            /^[\w.-]+$/.test(provider) && /^[\w][\w./:+-]*$/.test(model)) {
          ctx.promptSuggestion.sample = (signal, user, answer, discussion) =>
            samplePi(target, provider, model, signal, user, answer, discussion);
        }
      }
      // A106：双向模式下控制消息优先分流。它不是普通事件 —— 喂给 mapLine
      // 只会被当成无价值行丢掉，而那个请求就永远挂着（等它的是 8 分钟超时）。
      if (this.descriptor.id === 'zcode') {
        const nativeId = (obj as { sessionId?: unknown } | null)?.sessionId;
        if (typeof nativeId === 'string') zcodeSession = nativeId;
        const receipt = zcodeSelectionReceipt(obj, shared?.id);
        if (receipt) queue.push({ type: 'init', sessionId: ctx.sessionId, receipt });
      }
      if (['claude', 'qoder', 'qoder-cn'].includes(this.descriptor.id)) {
        const receipt = claudeMessageReceipt(obj);
        if (receipt) queue.push({
          type: 'init', sessionId: ctx.sessionId,
          receipt: this.descriptor.id !== 'claude' && receipt.reportedModel === 'auto' ? { requestedModel: 'auto' } : receipt,
        });
      }
      if (bidi) {
        const ask = classifyControlMessage(obj);
        if (ask) {
          if (ask.kind === 'can_use_tool' && ctx.localThread && !memberSession) {
            queue.push({ type: 'error', message: '尚未核实原会话编号，已停止本轮工具审批。' });
            stopAll('abort');
            return;
          }
          handleControlAsk(ask);
          return;
        }
        // result 行 = 整轮结束：关 stdin 让 CLI 自己退。
        // 不关的话它会等下一个用户消息直到我们的超时点火。
        if ((obj as { type?: unknown }).type === 'result') {
          if (ctx.steering) ctx.steering.submit = undefined;
          endStdin();
        }
      }
      // Session metadata, provider configuration and RPC acknowledgements
      // are control frames, not raw conversation output.
      if (piTurn && (frame?.type === 'response' || frame?.type === 'extension_ui_request')) return;
      const mapped = mapLine?.(obj);
      if (suggestions && frame?.type === 'result' && !frame.is_error && sawText && !sawError && !settled) {
        if (mapped && !Array.isArray(mapped) && mapped.type === 'usage') {
          lastUsage.tokens = mapped.tokens;
          lastUsage.cost = mapped.cost;
        }
        readingSuggestion = true;
        sawDone = true;
        queue.push({ type: 'done', durationMs: Date.now() - started, ...lastUsage });
        queue.close();
        suggestions.signal.addEventListener('abort', () => { if (!settled) stopAll('abort'); }, { once: true });
        return;
      }
      if (!mapped) {
        // A111：**CLI 层的旁路**。
        //
        // 原来这里是一句 `return` —— 这一行的内容就此消失。而这一层恰恰是
        // 12 个 Agent 里 12 个都走的路（sdk / acp 各只有一个），所以「不认识
        // 就丢掉」在这里的杀伤面最大：CLI 一升级，新增的行类型静默蒸发，
        // 界面上只表现为「它好像少做了什么」，没有任何报错。
        //
        // 代价是会有噪音：有些映射器是**故意**返回 null 的（比如流式增量之后
        // 又来的整段兜底，接了就会重复）。这些行现在也会进旁路。接受这个代价，
        // 因为投影器把整个 run 的 raw 聚成**一块**、最多留 20 条、其余只计数，
        // 且 UI 默认折叠 —— 噪音被关在抽屉里，而丢失是找不回来的。
        queue.push({
          type: 'raw',
          channel: `cli:${cliRawChannel(obj)}`,
          payload: obj,
        });
        return;
      }
      // 一行可能拆成多个事件（如「工具开始 + 工具结果」）
      for (const ev of Array.isArray(mapped) ? mapped : [mapped]) {
        if (ev.type === 'usage') {
          // 用量不是可渲染事件：攒起来，收尾时并进 done
          if (typeof ev.cost === 'number') lastUsage.cost = ev.cost;
          if (typeof ev.tokens === 'number') lastUsage.tokens = ev.tokens;
          if (ev.tokenBreakdown) lastUsage.tokenBreakdown = ev.tokenBreakdown;
          if (ev.qoderCredits !== undefined) lastUsage.qoderCredits = ev.qoderCredits;
          if (ev.qoderSessionCredits !== undefined) lastUsage.qoderSessionCredits = ev.qoderSessionCredits;
          if (ev.tokensOmitted !== undefined) lastUsage.tokensOmitted = ev.tokensOmitted;
          continue;
        }
        if (ev.type === 'text') sawText = true;
        if (ev.type === 'error') {
          sawError = true;
          lastStructuredError = ev.message;
        }
        if (ev.type === 'done') sawDone = true;
        work.accept(ev);
        queue.push(ev);
      }
    };

    // setEncoding 使用 StringDecoder，能正确处理被切断的多字节 UTF-8
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      // M01-adjacent：任何输出都证明进程活着 —— 重置静默看门狗。
      // 哪怕是 ANSI 噪音 / 空行也算：这里判的是「进程活性」不是「事件密度」。
      noteOutput();
      if (output.parse === 'jsonl') {
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';   // 最后一段可能是半行，留着
        for (const line of lines) handleJsonLine(line);
      } else if (output.parse === 'json-object') {
        // 只累积不解析：整体是不是合法 JSON 要等进程结束才知道
        // （半截 JSON 逐行 parse 必然失败，然后按纯文本显示出来 —— 那就全毁了）
        jsonBuf += stripAnsi(chunk);
      } else {
        handleText(chunk);
      }
    });

    child.stderr.on('data', (chunk: string) => {
      noteOutput(); // stderr 同样算「活着」（重连提示、进度条都走这里）
      if (freeLimitReader) {
        // OpenCode's verbose diagnostics can contain entire prompts and request bodies.
        const limit = freeLimitReader(stripAnsi(chunk));
        if (!killed && limit) {
          freeLimitDetail = describeOpenCodeFreeLimit(limit);
          stopAll('fatal');
        }
        return;
      }
      stderrBuf += stripAnsi(chunk);
      if (shared) stderrBuf = stderrBuf.replaceAll(shared.key, '[redacted]');
      // 保留尾部，避免无限增长
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);

      // 命中「不可恢复」模式就立刻判死，不必等到超时
      const fatal = this.spec.fatalStderrPattern;
      if (fatal && !killed && fatal.test(stderrBuf)) {
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-3).join('\n');
        stopAll('fatal', tail);
      }
    });

    child.on('error', (err: Error) => {
      // spawn 失败（ENOENT 等）没有退出码，文案必须和「跑起来但退出非 0」区分：
      // 这一类基本就是没装 / 不在 PATH，别让用户去猜额度或登录（A206）。
      queue.fail(
        new Error(
          describeCliFailure({
            name: this.descriptor.name,
            code: null,
            stderrTail: '',
            spawnError: { message: err.message, code: (err as NodeJS.ErrnoException).code },
            agentId: this.descriptor.id,
          })
        )
      );
    });

    /**
     * A205：结算本次 send()。
     *
     * 两条路都会进来：子进程真的 `close` 了，或「终止后 KILL_SETTLE_MS 内
     * `close` 没来」（孙进程攥着 stdout/stderr 句柄）。幂等 —— 只结算一次，
     * `done` / `error` 绝不重复。
     *
     * forced 时主动 destroy 读端：账已经记了，不再等残留管道施舍 `close`。
     */
    const settle = (code: number | null, forced = false): void => {
      if (settled) return;
      settled = true;
      piTurn?.close();
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      unlinkAbort();
      clearTimeout(timer);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      // A106：进程已经退了，SIGKILL 升级没必要再执行
      cancelKill?.();
      cancelKill = null;
      releaseRun();

      if (forced) {
        try {
          child.stdout.destroy();
        } catch {
          /* 已关闭，忽略 */
        }
        try {
          child.stderr.destroy();
        } catch {
          /* 已关闭，忽略 */
        }
      }

      // 冲刷 jsonl 残留
      if (output.parse === 'jsonl' && lineBuf.trim()) handleJsonLine(lineBuf);
      if (usagePage && !isOpenCodeUsage(usagePage)) handleText(usagePage);
      // json-object：把整个累积区当一个 JSON 走同一条管线（续接令牌 / 映射 / 用量）
      if (output.parse === 'json-object' && jsonBuf.trim()) handleJsonLine(jsonBuf);
      suggestions?.publish(null);
      if (zcodeSession) {
        const receipt = zcodeTurnReceipt(zcodeSession, started, shared?.id);
        if (receipt) queue.push({ type: 'init', sessionId: ctx.sessionId, receipt });
      }

      const elapsed = Date.now() - started;

      // ---- 被我们主动终止的三种情况，原因必须如实写进事件流 ----
      if (killed === 'abort') {
        // 客户端已经走了，没人听；直接收尾即可
        queue.close();
        return;
      }
      if (killed === 'timeout') {
        // 两种死法分开说：静默 = 「没动静了，可能卡住」；总墙钟 = 「一直在
        // 干但超过失控兜底」。用户据此能判断该重试还是该去查 Agent 本身。
        queue.push({
          type: 'error',
          message:
            timeoutKind === 'idle'
              ? `${this.descriptor.name} 已静默超过 ${Math.round(idleMs / 1000)} 秒无任何输出，可能卡住，已终止。`
              : `${this.descriptor.name} 全程超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成（含工具步骤），已终止。`,
        });
        queue.push({ type: 'done', durationMs: elapsed });
        queue.close();
        return;
      }
      // OpenCode emits its terminal error before exiting with 1. The projector
      // keeps only the last error, so an exit summary would erase that message.
      const nativeError = agentId === 'opencode' && sawError;
      if (shared && !nativeError && (killed === 'fatal' || code !== 0)) {
        const diagnostic = stderrBuf + '\n' + lastStructuredError;
        const status = /(?:status(?:Code)?\s*[:=]\s*|HTTP\s+)(401|402|403|429)\b/i.exec(diagnostic)?.[1];
        if (status || /provider authentication failed/i.test(diagnostic)) {
          const advice = status === '402' ? '请检查套餐余额。' : status === '429' ? '请检查限流或共享额度。' : '请检查密钥和该模型的调用权限。';
          queue.push({ type: 'error', message: `共享配置「${shared.name}」调用 ${shared.model} 失败（${new URL(shared.baseUrl).host}${status ? '，HTTP ' + status : ''}）。${advice}` });
          if (!sawDone) queue.push({ type: 'done', durationMs: elapsed });
          queue.close();
          return;
        }
      }
      if (killed === 'fatal') {
        // 同样的判死路径有两种原因，文案不能混：
        //   - 登录态缺失（agy 未登录时会打印授权 URL 然后干等 60 秒）
        //   - 真正的不可恢复错误（kimi 的 No model configured、codex 的重连）
        const isAuth = AUTH_HINT_RE.test(stderrBuf);
        const base = isAuth
          ? `需要先登录 ${this.descriptor.name}：\n${fatalDetail || '未提供详细信息'}`
          : `${this.descriptor.name} 遇到不可恢复的错误，已终止：\n${fatalDetail || '未提供详细信息'}`;
        queue.push({
          type: 'error',
          message: freeLimitDetail ?? appendFailureAdvice(this.descriptor.id, base),
        });
        queue.push({ type: 'done', durationMs: elapsed });
        queue.close();
        return;
      }

      if (usagePage && isOpenCodeUsage(usagePage) && !sawError && !sawText) {
        const detail = stderrBuf.trim().split(/\r?\n/).slice(-6).join('\n');
        queue.push({ type: 'error', message: [
          'OpenCode 返回了命令帮助，未收到模型回复。', detail, usagePage.trim(),
        ].filter(Boolean).join('\n') });
      } else if (code !== 0 && !nativeError) {
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-6).join('\n');
        const isAuth = AUTH_HINT_RE.test(stderrBuf);
        const message = isAuth
          ? appendFailureAdvice(
              this.descriptor.id,
              `需要先登录 ${this.descriptor.name}：${tail || lastStructuredError || '未提供详细信息'}`
            )
          : describeCliFailure({
              name: this.descriptor.name,
              code,
              stderrTail: tail,
              lastStructuredError: lastStructuredError || undefined,
              logDirs: this.spec.logDir ? [this.spec.logDir] : [],
              agentId: this.descriptor.id,
            });
        queue.push({ type: 'error', message });
      } else if (!sawText && !sawError) {
        // 一个字都没输出 —— 明确告诉用户，而不是静默成功。
        // stderr 里往往有真正的原因（网络失败、需要初始化等），一并带出来。
        // ⚠️ 已经给过 error 的不要再来一条：pi 的请求级失败就是这样，
        //    真实原因在 JSON 流里，再补一句「没有任何输出」只会把真因盖住。
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-6).join('\n');
        queue.push({
          type: 'error',
          message: tail
            ? `${this.descriptor.name} 没有产生任何输出，stderr：\n${tail}`
            : `${this.descriptor.name} 没有产生任何输出（退出码 0）。可能需要在终端先完成一次初始化或登录。`,
        });
      }

      // 适配器自己发过 done（带 token 用量）就不再补：重复的 done 会让
      // 投影器收到两次终局，用量也可能被后一个空载荷覆盖掉
      if (!sawDone) {
        queue.push({ type: 'done', durationMs: elapsed, ...lastUsage });
      }
      queue.close();
    };

    // A205：abort() 在 send() 之外被调用时也要能挂上同一道有界收尾
    this.armSettlers.set(ctx.sessionId, armSettleTimer);

    child.on('close', (code: number | null) => settle(code));


    try {
      for await (const ev of queue) yield ev;
    } finally {
      if (bidi && ctx.steering) ctx.steering.submit = undefined;
      piTurn?.close();
      unlinkAbort();
      if (!settled && !readingSuggestion) stopAll('abort');
      releaseRun();
      if (bidi) this.replies.clear(replyScope);
    }
  }

  abort(sessionId: string): void {
    const child = this.running.get(sessionId);
    if (child && !child.killed) {
      // A106：与 send() 内同一条终止链（先 SIGTERM 再 SIGKILL）——
      // 不各写一份，两份必然漂移。
      terminateGracefully(child, TERM_GRACE_MS);
      // A205：挂上有界收尾，避免孙进程攥着管道导致 send() 永不结束
      this.armSettlers.get(sessionId)?.();
      this.running.delete(sessionId);
    }
  }

  /**
   * A106：双向模式的权限答复入口（与 SdkAdapter 同形状）。
   * 一次性模式永远返回 false —— 它们不产生 permission_request 事件。
   */
  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    return this.replies.settle(requestId, decision);
  }

  dispose(): void {
    for (const sessionId of this.running.keys()) this.abort(sessionId);
    this.replies.clear();
  }
}
