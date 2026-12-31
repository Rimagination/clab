/**
 * 本机 Agent 定义表。
 *
 * 每个 Agent 的静态信息（名称、厂商、能力、调用方式）集中在这里。
 * 新增一个 Agent = 在 AGENT_DEFS 里加一条 + （若需要新适配器）实现一个 adapter。
 */

import { effortValues, nativeEffort } from '../../shared/model-effort.js';
import type { AgentDescriptor, AgentEvent, AgentInstall, SendContext } from './types.js';
import type { VendorComponentId } from './vendorComponents.js';
import { CLAUDE_SDK_INSTALL_HINT, CLAUDE_SDK_PACKAGE } from './claudeSdkLocator.js';
import { CLAUDE_STDIO_APPROVAL_ARGS } from './adapters/claude-control.js';
import { CLAUDE_CREDENTIAL_SETTINGS } from './file-access.js';
import type { ScenarioTool } from '../../shared/scenarios.js';
import { nativeMedia } from '../../shared/media.js';
import { jimengAuto } from '../../shared/jimeng.js';
import type { EventSource } from '../../shared/blocks.js';
import { restrictsDangerousTools } from '../../shared/scenarios.js';
import { mcpArgsFor, skillArgsFor } from '../extensions/distribute.js';
import { kbMcpArgsFor, KB_MCP_ALLOWED_TOOL_IDS } from '../kb/tool.js';
import { clabMcpArgsFor } from '../assistant-control.js';
import { CLAB_MCP_ALLOWED_TOOL_IDS } from '../../shared/assistant-control.js';
import { PROVIDER_CONTACT_DEFS, PROVIDER_CONTACT_HOSTS } from './provider-contacts.js';
import { isOpenCodeFreeModel } from './opencode-free-limit.js';
import { openCodeErrorText } from '../../shared/failed-turn.js';
import { usageValue } from '../../shared/turn-usage.js';
import {
  createStreamTextState,
  mapStreamTextEvent,
  type StreamTextState,
} from './adapters/streamText.js';

/**
 * Claude Code 系（claude / cursor-agent）的 stream-json 行映射。
 *
 * 两者同构，所以只写一份：assistant 行里是 content blocks（text / thinking /
 * tool_use），user 行里是 tool_result。这也是「工具参数与结果成对出现」
 * 能还原成卡片的前提。
 */
export function mapClaudeCodeLine(obj: unknown): AgentEvent | AgentEvent[] | null {
  const o = obj as {
    type?: string;
    is_error?: boolean;
    result?: string;
    total_cost_usd?: number;
    usage?: { input_tokens?: number; output_tokens?: number; inputTokens?: number; outputTokens?: number };
    message?: { content?: Array<Record<string, any>> };
  };
  if (!o || typeof o !== 'object') return null;

  if (o.type === 'user') {
    const content = o.message?.content;
    if (!Array.isArray(content)) return null;
    const results: AgentEvent[] = [];
    for (const b of content) {
      if (b?.type !== 'tool_result') continue;
      results.push({
        type: 'tool_result',
        toolId: String(b.tool_use_id ?? ''),
        content:
          typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''),
        isError: !!b.is_error,
      });
    }
    return results.length ? results : null;
  }

  if (o.type === 'assistant') {
    const content = o.message?.content;
    if (!Array.isArray(content)) return null;
    const events: AgentEvent[] = [];
    for (const b of content) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text) {
        events.push({ type: 'text', content: b.text });
      } else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
        events.push({ type: 'thinking', content: b.thinking });
      } else if (b?.type === 'tool_use') {
        events.push({
          type: 'tool',
          id: String(b.id ?? ''),
          name: String(b.name ?? 'tool'),
          input: b.input,
        });
      }
    }
    return events.length ? events : null;
  }

  if (o.type === 'result') {
    if (o.is_error) return { type: 'error', message: String(o.result ?? '执行失败') };
    const u = o.usage ?? {};
    const tokens =
      Number(u.input_tokens ?? u.inputTokens ?? 0) + Number(u.output_tokens ?? u.outputTokens ?? 0);
    const cost = typeof o.total_cost_usd === 'number' ? o.total_cost_usd : undefined;
    return tokens > 0 || cost != null ? { type: 'usage', tokens: tokens || undefined, cost } : null;
  }

  return null;
}

/** 权限模式 → 各 CLI 的审批参数 */
export type PermissionMode = NonNullable<SendContext['permissionMode']>;

/** codex 的 `-s/--sandbox` 取值（`codex exec --help` 实测） */
export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';

/**
 * 权限模式 → codex 沙箱策略。
 *
 * `default` 返回 null，表示不传 `-s`，交给 codex 自己的默认策略 ——
 * 替用户挑一个他没要求的沙箱级别属于擅自扩大行为，不做。
 */
export function codexSandboxFor(mode: PermissionMode | undefined): CodexSandbox | null {
  switch (mode) {
    case 'plan':
      // 只读：禁止写文件、禁止执行会改磁盘的命令
      return 'read-only';
    case 'acceptEdits':
      return 'workspace-write';
    case 'bypassPermissions':
      return 'danger-full-access';
    default:
      return null;
  }
}

/** CLI 调用规格 */
export interface CliSpec {
  /**
   * PATH 中查找的命令名。传数组表示同一条目有多个可能的命令名，
   * 按顺序找第一个命中的（A105：Trae 国内版装出来是 `trae-cn`，
   * 官方文档写的却是 `traecli` —— 只写一个就会把装好的用户判成未安装）。
   */
  bin: string | string[];
  /**
   * 追加的扩展名（A105：ZCode 桌面版的引擎是 `zcode.cjs`，
   * 没有任何可执行扩展名，不加这一项 PATHEXT 匹配不到它）。
   */
  binExts?: string[];
  /** 构造 argv（不含命令本身与垫片前缀参数） */
  buildArgs(prompt: string, ctx: SendContext): string[];
  /**
   * 该 CLI 有**原生追加**系统提示的参数（如 grok 的 `--rules`）。
   * `buildArgs` 消费 `ctx.systemPrompt`；不是整体覆盖，不抹掉 Agent 自己的提示。
   */
  appendSystemPrompt?: boolean;
  /**
   * stdout 解析方式：
   *   - 'text'        原样当文本（会流式吐出来）
   *   - 'jsonl'       每行一个 JSON（流式事件）
   *   - 'json-object' 整个 stdout 是**一个** JSON 对象，进程结束时整体解析
   *                   （旧版 ZCode `--json` 就是这种：结束时一次性给
   *                   `{sessionId, response, usage}`。逐行解析会把
   *                   漂亮打印的多行 JSON 全当成纯文本显示出来。）
   */
  parse: 'text' | 'jsonl' | 'json-object';
  /** 已探测到旧 CLI 版本时，可选用该版本支持的输出参数和解析方式。 */
  legacyOutput?(version: string): Pick<CliSpec, 'parse' | 'buildArgs'> | undefined;
  /**
   * A206：该 CLI **自己的**日志目录（相对用户主目录可用 `~` 写法）。
   *
   * 只在失败文案里出现：有的 CLI（opencode）把真因写进常驻服务进程的日志，
   * 主进程退出时 stderr 是空的 —— 这时界面至少还能告诉用户去哪儿看。
   * 没有把握就不要填：宁可不给路径，也不能指到一个不存在的位置。
   */
  logDir?: string;
  /**
   * jsonl 模式下把一行 JSON 映射为统一事件；返回 null 表示该行无输出价值。
   *
   * 允许返回数组：有的 CLI 把「工具开始 + 工具结果」塞在同一行里
   * （opencode 的 tool_use 就是如此），一条 JSON 需要拆成两个事件。
   */
  mapLine?(obj: unknown): AgentEvent | AgentEvent[] | null;
  /**
   * 有状态的映射器工厂。
   *
   * 为什么需要：codex 的 `item.updated` 给的是**累积文本**而不是增量，
   * 必须记住每个 item 上次发到第几个字符，才能算出真正的 delta。
   * 把状态放在定义表里的闭包中会在并发会话之间串味，所以每次调用新建一个。
   */
  createMapper?(ctx?: SendContext): (obj: unknown) => AgentEvent | AgentEvent[] | null;
  /** 从一行 JSON 中提取续接上下文的令牌 */
  extractResumeToken?(obj: unknown): string | null;
  /**
   * 忽略这些 stdout 里的非 JSON 行（CLI 自己的启动噪音）。
   * 实测 opencode 启动会往 stdout 打 `bun install` 进度，被 jsonl 的
   * 纯文本兜底当成正文流给用户。
   */
  ignoreLine?(line: string): boolean;
  /**
   * 总墙钟兜底（毫秒，含全部工具步骤）。流式默认 6 小时，单次 JSON 默认 60 分钟。
   *
   * 为什么必须有：这些 CLI 在遇到网络故障时会**无限重连**而不是退出
   * （codex 实测会一直打印 "Reconnecting... waiting for network"）。
   * 没有超时的话，一次对话就能把 HTTP 请求永久挂住。
   *
   * 2026-11-20 重定义：生死判定走 idleTimeoutMs（静默上限）—— 流式协议
   * 下任何输出都重置计时器，长任务（23 步改 5 个文件）不再被「整条指令」
   * 墙钟误杀。本值只是「哪怕一直有输出也最多跑这么久」的失控兜底。
   */
  timeoutMs?: number;
  /**
   * 静默上限（毫秒，流式协议专用）：连续这么久没有任何 stdout/stderr
   * 输出才判死。默认 15 分钟（DEFAULT_IDLE_TIMEOUT_MS）。
   * `json-object` 单次模式（无增量输出）不适用 —— 只受 timeoutMs 约束。
   */
  idleTimeoutMs?: number;
  /**
   * A106：stdio 双向模式（目前只有 claude 的 control 协议）。
   *
   * 开了之后适配器把 stdin 保持打开，按 claude 的 control 协议
   * 逐个应答 `can_use_tool` 权限请求，而不是靠 `--allowedTools`
   * 预授权 —— 后者会让白名单内的工具**绕过权限门禁**直接跑
   * （预授权的工具不触发控制请求，场景白名单和高危判定都没机会生效）。
   * 协议细节见 `adapters/claude-control.ts`。
   */
  bidi?: boolean;
  /**
   * A223：简单 stdin 输入（手动接入的 CLI 用）。
   *
   * 与 `bidi` 的区别：bidi 是「双向控制协议」（写完用户消息还要逐个应答
   * 权限请求），这里只是「prompt 走 stdin」——写完立即 EOF，进程自己走完。
   * 一些 CLI（以 `-` 读标准输入的那类脚本 Agent）不接受 argv 里的 prompt，
   * 只能这样喂。两者互斥：声明了 `bidi` 的条目忽略本字段。
   */
  stdinPrompt?: boolean;
  /**
   * stderr 命中该模式即判定为不可恢复，立即终止并报错。
   * 用于把「会一直重试但永远不会成功」的情况快速失败。
   */
  fatalStderrPattern?: RegExp;
}

/**
 * HTTP 调用规格（kind === 'http' 时必填）。
 *
 * 三种方言覆盖了绝大多数「没 CLI 但有 API」的模型：
 *   - openai     OpenAI Chat Completions 兼容（豆包/火山方舟、DeepSeek、
 *                智谱、Kimi/Moonshot、Ollama、vLLM…… 事实标准）
 *   - anthropic  Anthropic Messages（`/v1/messages`，事件流格式不同）
 *   - gemini     Google generateContent（`streamGenerateContent`）
 *
 * `host` 单独一个字段而不是从 `url` 里解析：probe 的可达性检查要它，
 * 而 url 里带路径，直接拿去连会连错。
 */
export interface HttpSpec {
  /** A contact backed by a model service resolves its key on demand, never through process.env. */
  sharedProviderId?: string;
  authType?: 'api-key' | 'bearer';
  dialect: 'openai' | 'anthropic' | 'gemini';
  /** 完整的请求地址（含路径与查询参数） */
  url: string;
  /**
   * 根地址（不含端点路径）。有它时适配器**每次请求按当前模型重拼 URL**，
   * `url` 退化成「默认模型那一条」的展示/兜底值。
   *
   * 为什么需要：Gemini 的模型名在路径里（`/models/<id>:generateContent`），
   * 用户在模型下拉里换一个模型，就换了一个端点。只存创建时拼好的 `url`
   * 会让 50 个模型全部打到第一个模型上 —— 而且报错是上游「模型不存在」，
   * 从表象看不出是本地拼错了。
   *
   * 内置条目（豆包 / Kimi / Gemini）地址是固定的，不填这个字段，行为不变。
   */
  baseUrl?: string;
  /** 用于可达性探测的主机（可带端口，默认 443） */
  host: string;
  /** 未指定模型时的默认模型 */
  defaultModel?: string;
  /** 采样温度。不传就用服务端默认 */
  temperature?: number;
  /** Anthropic 的 max_tokens（必填项，该方言没有默认值） */
  maxTokens?: number;
  /** 整轮绝对上限，持续输出不会延长。 */
  timeoutMs?: number;
  /** 等待首段输出或后续进度的窗口。 */
  idleTimeoutMs?: number;
}

/**
 * SDK 通道（kind === 'sdk' 时必填）。
 *
 * 为什么需要它：`@tencent-ai/agent-sdk` 的内置 CLI 一套引擎服务着**两个产品**，
 * 两者的差别全在「环境 / 端点 / 配置根」这三项：
 *
 *   - CodeBuddy（国际）：`environment: 'external'`、端点由 CLI 自己选、
 *     配置根默认 `~/.codebuddy`
 *   - WorkBuddy 国内版：`environment: 'internal'`、`endpoint: www.workbuddy.cn`、
 *     配置根 `~/.workbuddy`
 *
 * 早先这三项在适配器里**写死成 external + 默认配置根**，WorkBuddy 因此一直
 * 拿着 CodeBuddy 的登录态与模型清单跑 —— 看着能通，其实接的是另一个产品。
 * 本机实测（2026-10-31）：internal + workbuddy.cn + configDir=~/.workbuddy
 * 能复用桌面端已有登录（同一账号），模型清单 16 条且含 `hy3-x` / `kimi-k3-1`
 * 这些 WorkBuddy 独有项；不带 configDir 时会卡在 initialize 超时。
 */
export interface SdkSpec {
  /**
   * 底层 SDK 厂商。缺省 `tencent`。
   *
   * 为什么 kind 仍然只有一个 `'sdk'`：对上层而言「走官方 SDK」这件事是同一档
   * 可信度（`eventSourceOf` 判 native），差别只在**谁来解析消息**。把
   * kind 拆成 `sdk-claude` / `sdk-codex` 会让所有 `kind === 'sdk'` 的判断
   * 逐处补分支，而这些判断关心的从来不是厂商。适配器工厂按 provider 分派。
   */
  provider?: 'tencent' | 'claude' | 'codex' | 'opencode';
  /** 产品环境。缺省按 external（CLI 的默认值） */
  environment?: 'internal' | 'external';
  /** 显式端点；缺省由 CLI 按 environment 自己选 */
  endpoint?: string;
  /**
   * 配置根（官方客户端的 `dataFolderName`），支持 `~`。
   *
   * ⚠️ 它不只是「日志放哪」：SDK 内置 CLI 的登录态与设置都按这个根隔离。
   * 必须指到与桌面端相同的根（`~/.workbuddy-ai` / `~/.workbuddy`），才能让 CLI
   * 看到同一套产品配置与模型清单；凭据文件则另行隔离（见 sdkRuntime 的 A234）。
   */
  configDir?: string;
  /**
   * A216：官方产品配置快照（`acc-product-config-v3*.json`）的绝对路径。
   *
   * 官方配置自己用 `productConfigPathEnv` 声明了 `ACC_PRODUCT_CONFIG_PATH`，
   * 打包 CLI 的 `resolveAuthoritativeFieldsFromConfigFile()` 会读这个文件里的
   * `endpoint` / `deploymentType` 作为**权威值**覆盖最终配置。以前我们不注入，
   * CLI 只能按 `environment` 去猜 `product.<env>.json`；桌面端声明的是
   * `external`，而打包 CLI 根本没有 `product.external.json`，于是落到
   * 「reuse product.json」并警告 endpoint 可能路由到错误 host（真机 2026-11-13
   * 的 `productName=CodeBuddy, isWorkBuddy=false` 与 endpoint 漂移即由此而来）。
   *
   * 这项**由 A211 运行时发现填充**（`applyWorkbuddyProfile`），定义表里不写死：
   * 官方快照按进程落多份带 PID+UUID 后缀的文件，写死路径必然过期。
   */
  productConfigPath?: string;
  /** 额外注入给 CLI 的环境变量（一般不需要，非必要不写） */
  env?: Record<string, string>;
}

/**
 * 这里曾经有个**Qoder 专用**的 SdkSpec（A76）：让 Qoder 走官方 Agent SDK 通道
 * （`adapters/qoder-sdk.ts`），换来更细的事件粒度（thinking / tool_use / usage）
 * 和 plan 只读档的三层强制。
 *
 * **2026-10-30 移除，原因不是技术。** Qoder 的 Product Service Terms（2026-04-29 版）
 * 通篇没有 "SDK"/"CLI" 字样；4.2 的授权是 `non-transferable, non-sublicensable`，
 * 3.2.12 禁止用其服务或输出去开发功能相似的产品。第三方客户端「集成调用其 SDK」
 * 这一层**没有授权依据**，也不属于开源许可能覆盖的范围。
 *
 * 现在 Qoder 只走 CLI 通道：用户自己装 `qodercli`、自己登录，我们只按子进程调用
 * 本机已安装的可执行文件 —— 不分发其 SDK，也不在进程内加载它。
 * 支持的 CLI 版本通过工具限制实现只读，结构化事件由 createQoderMapper 解析。
 */

/** 一个 Agent 的完整定义 */
export interface AgentDefinition {
  descriptor: AgentDescriptor;
  /** Local transcript format. Unspecified agents inherit structured sessions
   * and archive handoff. Custom registrations never supply filesystem paths. */
  localHistory?: {
    id?: RegExp;
    format?: 'dedicated' | 'json' | 'gemini' | 'copilot' | 'kimi' | 'hermes' | 'cursor' | 'opencode' | 'grok' | 'qwen' | 'muse';
    roots?: string[];
    /** Gateway sends explicitly addressed to a previously listed thread. */
    targeted?: boolean;
    /** Distinguish different user-configured binaries and argument templates. */
    binding?: string;
    /** XDG application directory of an OpenCode-compatible SQLite store. */
    openCodeStore?: string;
  };
  /** kind === 'cli' 时必填 */
  cli?: CliSpec;
  /** kind === 'http' 时必填 */
  http?: HttpSpec;
  /** kind === 'sdk' 时必填（见 SdkSpec 的产品差异说明） */
  sdk?: SdkSpec;
  /** 已知的不可用原因（用于 GUI-only 之类） */
  unsupportedReason?: string;
  /**
   * 探测预算（毫秒）——`--version` 版本探测的超时预算（P5）。
   *
   * 为什么需要：默认 3 秒对「通过 node shim 冷启动的 CLI」太紧——实测
   * `pi --version` 冷启动 2992ms、热态 1974ms，卡在预算边缘，系统忙时
   * 必超时 → 名册误标「存在异常」。给慢冷启动的 Agent 单独放宽，不拖慢
   * 其它 14 家的探测。缺省 = 3000。
   */
  probeBudgetMs?: number;
  /**
   * ACP 通道的额外参数（P4 预备，接入架构收敛方案）。
   *
   * AcpAdapter 拉起 `descriptor.command` 后只传启动垫片的 prefixArgs；
   * 走 ACP 需要的旗标（如 gemini 的 `--acp`）从这里追加。缺省 = 无额外参数
   * （hermes 的 hermes-acp 不需要）。**AcpAdapter 已支持消费本字段**；
   * 切通道本身（kind: 'cli' → 'acp'）另需逐家验证四链路后才落。
   *
   * DSH（DeepSeek Harness）：桌面版 exe 自身当 node 解释器跑 profile 里的
   * ACP 入口，args 里用 `{exeDir}` 占位符引用已解析可执行文件所在目录
   * （安装目录用户自选，写死盘符必漏）。
   */
  acp?: {
    args?: string[];
    managedComponent?: VendorComponentId;
    probeSession?: boolean;
    resumeSessions?: boolean;
    sessionOptions?: {
      model: string;
      reasoning: string;
      defaultReasoning?: string;
      mode: string;
      modes: Partial<Record<PermissionMode, string>>;
    };
    /**
     * 追加环境变量（在 `process.env` 与启动垫片 env 之后合并）。
     * DSH 需要 `ELECTRON_RUN_AS_NODE=1`：让桌面 exe 以 node 模式跑 cli.js，
     * 否则它会拉起 GUI 窗口而不是 stdio JSON-RPC。
     */
    env?: Record<string, string>;
    /**
     * 启动前从继承环境里剔除的变量。DSH 剔除 `NODE_OPTIONS`：
     * 实测继承的 Node 选项会干扰 exe-as-node 启动（探针 2026-11-24）。
     */
    deleteEnv?: string[];
  };
  /**
   * 登录代管（P2，接入架构收敛方案）：该 Agent **已核实**的登录命令。
   *
   * 三条纪律（写死）：
   *   1. **逐家实测溯源**——checkedAt/checkedFrom 必填，没核实的不写字段
   *      （没有按钮好过有假按钮）；
   *   2. 我们**永不解析、永不代存**凭据——只负责把厂商自己的登录命令拉起
   *      在可见终端里，用户自己完成；退出后自动 canary 复检；
   *   3. 命令**不经 shell**（与 cli.ts 同一安全边界），数组逐字传参。
   * SDK 类（workbuddy/claude/codex）已有 A222 显式登录流，不在此表。
   */
  login?: {
    command: string;
    args?: string[];
    /** 通过 ACP 请求厂商在系统浏览器中完成授权。 */
    acpMethodId?: string;
    /** 登录流程必须交互式终端（无 TTY 的管道模式无法显示菜单，不可降级） */
    ptyRequired?: boolean;
    /** 装完/登完之后用户该知道什么（如实一句话） */
    note?: string;
    checkedAt: string;
    checkedFrom: string;
  };
  /**
   * 凭据检查：环境变量名。命中任一即认为已配置。
   * 用于在名册页直接显示「未登录」而不是等第一次调用才报错。
   */
  authEnvs?: string[];
  /** 凭据检查：相对 home 目录的凭据文件路径 */
  authFiles?: string[];
  /** 凭据数据根可被环境变量覆盖（如 MiniMax 的 MINIMAX_DATA_DIR） */
  authFileBaseEnv?: string;
  /** 需要从相对路径中剥掉的数据根前缀（如 `.minimax`） */
  authFileBaseDir?: string;
  /** 凭据文件优先于环境变量判定（如本地 OAuth 登录态优先于 PAT） */
  authFileFirst?: boolean;
  /**
   * 额外搜索目录（支持 `%LOCALAPPDATA%` 这类模板）。
   * 用于装在 PATH 之外的工具，例如 Hermes 的 bin 目录。
   */
  extraPaths?: string[];
  /**
   * 引擎文件的候选路径（A105，支持 `%VAR%` / `~` 模板）。
   *
   * 与 `extraPaths` 的分工：`extraPaths` 是**目录**，靠命令名去匹配；
   * 这里是**文件**的完整路径，用于「知道引擎在哪、但不在 PATH 里」的 Agent
   * （ZCode 桌面版的引擎就是官方设计成不进 PATH 的）。探测时会把每个候选
   * 的所在目录并入搜索路径，再由 `bin` + `binExts` 命中。
   *
   * 路径里的 `{root}` 是占位符，会被 `shortcutNames` 反推出来的安装根替换
   * （安装目录由用户自选，写死任何盘符都会漏）。
   */
  engineCandidates?: string[];
  /**
   * 桌面快捷方式名（A105，Windows）。
   *
   * 安装目录由用户在安装时自选，没有任何环境变量记录它；而开始菜单 / 桌面
   * 的快捷方式一定指向真实路径。探测时解析它反推安装根，再拼上
   * `engineCandidates` 的相对部分 —— 不写死任何盘符。
   */
  shortcutNames?: string[];
  /**
   * 运行时必须能访问到的后端主机（不含协议，可带端口，默认 443）。
   *
   * 判定规则：**全部**主机都不可达时，才把该 Agent 标为 `unreachable`。
   * 之所以取「全不可达」而非「任一不可达」，是为了不产生误报 ——
   * 只要有一条路通，就说明网络层没被整体切断，不该替 Agent 下结论。
   *
   * 探测走的是与 CLI 子进程完全相同的链路（有代理就走代理），
   * 否则会出现「探测说通、真调用不通」的偏差。
   */
  backendHosts?: string[];
  /**
   * 该 Agent 可选的模型列表（CLI 类 Agent 用）。
   *
   * 为什么必须在定义表里显式声明：模型名是**各 Agent 私有的命名空间**。
   * opencode 认 `zai/glm-4.7` 这种 `provider/model` 形式，codex 认 `gpt-5.4`，
   * 而平台的默认模型（如 `claude-sonnet-4`）对它们全都无意义 ——
   * 注入过去只会让调用直接失败。有了这个白名单，后端就能把
   * 「用户选的模型是否属于这个 Agent」判断清楚。
   */
  models?: string[];
  /** 未显式选择模型时使用的模型（通常取 models[0] 中已验证可用的那个） */
  defaultModel?: string;
  /**
   * 模型选择权在谁手上。
   *
   * - `'agent'`（默认）：Agent 自己决定用哪个模型，客户端**不提供**选择器。
   *   这不是偷懒 —— hermes 这类 ACP Agent 虽然会在 `session/new` 里上报
   *   几百个模型，但实测它的 `session/set_model` 对任意 modelId
   *   （包括 `__nonsense_model__`）都返回 ok，既不校验也不生效。
   *   照上报列表做个下拉，就是给用户一个**假控件**：选完毫无变化，
   *   还会把无意义的 model 值写进会话记录，让人误以为切换成功过。
   * - `'client'`：确认过客户端调用 `session/set_model` 真能生效后才设。
   *   在此之前一律保持 `'agent'`。
   */
  modelSelection?: 'client' | 'agent';
  /**
   * 可在**应用内**填写的凭据规格（A30）。
   *
   * 为什么需要它：`authEnvs` 只认**进程环境变量**。打包成 Electron 之后，
   * 用户双击图标启动，进程环境里不会有 ARK_API_KEY / GEMINI_API_KEY ——
   * 于是名册上「豆包 / Gemini 未登录」成了一个用户**无法自己解开**的死结：
   * 界面上没有任何地方能填，只能去改系统环境变量再重启。
   *
   * 这里声明「这个 Agent 用哪个变量名收 Key」，设置页据此渲染输入框，
   * 保存后写进 `data/agent-credentials.json` 并注入 process.env ——
   * 探测与调用读的都是同一处，行为与「用户自己 export 过」完全一致。
   *
   * ⚠️ 只给**真正认这个变量**的 Agent 声明。不认的（如 codex 走 chatgpt
   * 登录态）声明了只会让用户填了个没用的 Key，然后仍显示未登录。
   */
  credential?: {
    /** 变量名候选（按优先级；第一个用于写入） */
    keyEnv: string[];
    /** 模型直连可在请求时读取保存的 Key，避免将其传给其他 Agent 的子进程。 */
    injectEnv?: false;
    /**
     * 可选的接入地址变量（部分 CLI/服务支持自定义网关）。
     * 例如 gemini CLI 读 `GOOGLE_GEMINI_BASE_URL`。
     */
    baseUrlEnv?: string;
    /** 填 Key 的指引（从哪申请） */
    hint?: string;
  };
  /**
   * 后端可达性检查可被某个环境变量覆盖（A30）。
   *
   * 场景：gemini 官方端点在本机被网络层阻断，但用户可以把它指向一个
   * 可达的 Gemini 兼容网关。此时**必须按网关的地址**判可达性，
   * 否则用户填了网关、状态还写着「不可达」，等于白填。
   */
  backendHostOverrideEnv?: string;
}

/**
 * 权限模式 → gemini 的 approval-mode。
 *
 * 四个取值全部来自 `gemini --help`（0.63.0 实测）：
 *   default   = prompt for approval（逐次询问审批）
 *   auto_edit = auto-approve edit tools
 *   yolo      = auto-approve all tools
 *   plan      = read-only mode（只读）
 *
 * ⚠️ 历史 bug：`default` 曾被映射成 `plan`（只读），理由是「-p 非交互模式下
 * 无法应答审批提示」。那是把两件事混为一谈 —— `plan` 在 gemini 里是**只读模式**，
 * 不是「询问失败时的降级」。结果是「工作场景（default）+ gemini」被静默降级成
 * 只读，用户以为让它改文件是产品 bug。现在按 gemini 自己的语义忠实映射：
 * default 就是 default；非交互子进程里询问不了时由 gemini 自己 fail-closed
 * （需要审批的不放行），那是 CLI 的行为，不是我们替它改的语义。
 */
function geminiApproval(mode: PermissionMode | undefined): string {
  switch (mode) {
    case 'acceptEdits':
      return 'auto_edit';
    case 'bypassPermissions':
      return 'yolo';
    case 'plan':
      return 'plan'; // 只读
    case 'default':
    default:
      return 'default'; // gemini 自己的默认：需要审批的工具逐次询问
  }
}

/**
 * 权限模式 → qodercli 的 `--permission-mode`。
 *
 * 五个取值全部来自 `qodercli --help`（1.1.73 实测）：
 *   default / accept_edits / bypass_permissions / dont_ask / auto。
 *
 * dont_ask 仅拒绝需要审批的操作。只读还要在下方限定工具并关闭额外 MCP，
 * 由 nativeRestrictions 按版本启用。两个发行版使用相同的参数规则。
 */
function qoderPermission(mode: PermissionMode | undefined): string {
  switch (mode) {
    case 'acceptEdits':
      return 'accept_edits';
    case 'bypassPermissions':
      return 'bypass_permissions';
    case 'plan':
      return 'dont_ask';
    case 'default':
    default:
      return 'default';
  }
}

/**
 * Qoder CLI 的 argv（国际版与国内版共用一份）。
 *
 * 两个产品系列的 README 逐节同构（各 685 行，2026-10-22 核对），CLI 参数形态
 * 一致 —— 所以只写一份。复制成两份的后果是「哪天修了国际版忘了国内版」，
 * 而那种偏差在 CN 没有账号可测的前提下**永远不会被发现**。
 *
 * 参数形态来自 `qodercli --help`（1.1.73 首测；A163 时升到 1.1.78 复核，
 * 新增的续接 / 输出格式相关开关逐条实测，见函数内注释）：
 *   -p/--print 非交互输出；--permission-mode 四档；-m/--model 当前会话模型；
 *   -r/--resume <id> 续接；--output-format stream-json 结构化输出。
 * 注意 `-p` 是**开关**不是「-p 后跟提示词」，提示词是位置参数
 * （Usage: qodercli [options] [command] [query...]），放最后。
 */
/**
 * qodercli 的参数构造（qoder 与 qoder-cn 共用）。
 *
 * 做成**按 agentId 生成**的工厂而不是单函数：P2 要把 OPC 库里的 MCP 服务
 * 按目标 Agent 分别汇成 `mcp-<agentId>.json`（两者的配置文件、
 * 各自已有的服务名都不一样），硬编码一个 id 会把两个通道搞混。
 */
function makeQoderCliArgs(agentId: 'qoder' | 'qoder-cn') {
  return function qoderCliArgs(prompt: string, ctx: SendContext): string[] {
    // `--output-format stream-json` 不是为了「更好看」，而是**续接的前提**：
    // 纯文本模式拿不到 `session_id`，没有它下一轮就无从 `-r`。
    // `--include-partial-messages`（隐藏参数，1.2.1 实测接受）让 qodercli
    // 先吐 `stream_event` 增量，长任务生成过程中也能持续看到进度；最终
    // `assistant` 整条消息仍会到达，由 createQoderMapper 按流式块去重。
    const args = ['-p', '--output-format', 'stream-json', '--include-partial-messages'];
    /* A163 续接。2026-11-01 本机 qodercli 1.1.78 实测三步：
     *   ① `-p --session-id <uuid> "记住 417"` → 建会话；
     *   ② `-p --session-id <同一个 uuid>` → 直接报
     *      "Session ID ... is already in use."（**不是**续接语义）；
     *   ③ `-p -r <uuid> "那个数字是多少"` → 答 `417`。
     * 所以续接只能用 `-r`，`--session-id` 只在「我们想自己指定首轮 id」时用。
     * 这里用 `-r`，首轮 id 由 qodercli 自己生成、我们从 init 事件里读。
     */
    if (ctx.resumeToken) args.push('-r', ctx.resumeToken);
    else if (ctx.chatKind === 'group' && !ctx.groupMember) args.push('--no-session-persistence');
    args.push('--permission-mode', qoderPermission(ctx.permissionMode));
    if (ctx.model) args.push('-m', ctx.model);
    // 思考强度（A62）：官方 IDE 的模型面板上有「思考强度：低/中/高/最大/超高」，
    // CLI 对应 `--reasoning-effort <level>`。**8 个合法值是从 CLI 的报错原文里
    // 拿到的**，不是猜的：
    //   "Invalid reasoning effort: bogus. Valid values are: auto, none, low,
    //    medium, high, xhigh, max, ultracode."
    if (ctx.reasoningEffort) args.push('--reasoning-effort', ctx.reasoningEffort);
    if (ctx.permissionMode === 'plan') {
      // "dont_ask" alone still allows pre-approved tools. Limit both the
      // built-in toolset and MCP, and terminate the variadic flag explicitly.
      args.push('--strict-mcp-config', '--tools', 'Read', 'Glob', 'Grep', '--', prompt);
      return args;
    }
    if (ctx.mediaAction && agentId === 'qoder') {
      // Keep billable submission tools out of status-only requests.
      const tools = ctx.mediaAction === 'retrieve' ? ['VideoGenRetrieve']
        : ctx.mediaAction === 'video' ? ['VideoGen', 'VideoGenRetrieve'] : ['ImageGen'];
      return [...args, '--strict-mcp-config', '--tools', ...tools, '--', prompt];
    }
    /* P2：把 OPC 库里从**别的** Agent 共享过来的 MCP 服务指给 qoder。
       零写入 —— 文件生成在 `data/extensions/mcp-<agentId>.json`，只经启动参数传入。
       没有可共享的条目时 `mcpArgsFor` 返回空数组，argv 与改动前完全一致。
       不加 `--strict-mcp-config`：那会忽略用户自己配的、还没导入 OPC 的 MCP。 */
    if (!ctx.textOnlyRequest) args.push(...mcpArgsFor(agentId));
    /* A176：知识库 kb.search。与扩展分发同机制（`--mcp-config`），
       但配置文件单独命名，避免两条线程互相覆盖；sessionId 由 CLI 子进程
       继承的环境变量注入，不落盘。 */
    if (ctx.historySearchTool) args.push(...kbMcpArgsFor(agentId));
    /* P5-D：OPC 共享技能。零写入 —— 技能只在共享库保存一份，
       qoder 的 plugin view 用硬链接指向共享库，经 `--plugin-dir` 传入。
       qoder-cli 会自动扫描 plugin 内的 skills/ 子目录。纯净模式不挂载。 */
    if (!ctx.pureMode && !ctx.textOnlyRequest) args.push(...skillArgsFor(agentId));
    args.push(prompt);
    return args;
  };
}

/**
 * 从当前 API 消息已经流式推出、尚未被整条消息认领的块里，取出 `full` 对应的正文。
 *
 * Qoder 会把一个多块 assistant 消息拆成多个「每个只含一个块」的 assistant
 * 事件下发，content 数组下标永远从 0 开始，而 stream_event 的 index 是原始
 * 下标（例如 thinking=0、text=1）。所以不能按 index 对位，按 kind + 正文匹配。
 */
function takeQoderStreamedBlock(
  blocks: StreamTextState['blocks'],
  kind: 'text' | 'thinking',
  full: string
): { emitted: string; matched: boolean } {
  const candidates = [...blocks.entries()]
    .filter(([, block]) => block.kind === kind)
    .sort((a, b) => a[0] - b[0]);
  for (const [index, block] of candidates) {
    if (block.text === full) {
      blocks.delete(index);
      return { emitted: '', matched: true };
    }
  }
  for (const [index, block] of candidates) {
    if (full.startsWith(block.text)) {
      blocks.delete(index);
      return { emitted: full.slice(block.text.length), matched: true };
    }
  }
  for (const [index, block] of candidates) {
    if (block.text.startsWith(full)) {
      blocks.delete(index);
      return { emitted: '', matched: true };
    }
  }
  return { emitted: full, matched: false };
}

/** 去掉已经由 stream_event 增量推过的正文/思考，只留下整条消息里还没显示的部分。 */
function dedupeQoderAssistant(
  o: Record<string, unknown>,
  stream: StreamTextState,
  settled: Set<string>
): { payload: Record<string, unknown>; droppedAny: boolean } {
  const message = o.message;
  if (!message || typeof message !== 'object') return { payload: o, droppedAny: false };
  const msg = message as Record<string, unknown>;
  const content = msg.content;
  if (!Array.isArray(content)) return { payload: o, droppedAny: false };

  let changed = false;
  let droppedAny = false;
  const next: unknown[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') {
      next.push(raw);
      continue;
    }
    const block = raw as Record<string, unknown>;
    const kind = block.type === 'text' ? 'text' : block.type === 'thinking' ? 'thinking' : null;
    if (!kind) {
      next.push(block);
      continue;
    }
    const full = kind === 'text' ? block.text : block.thinking;
    if (typeof full !== 'string' || !full) {
      next.push(block);
      continue;
    }
    const signature = `${kind}:${full}`;
    if (settled.has(signature)) {
      changed = true;
      droppedAny = true;
      continue;
    }
    settled.add(signature);
    const { emitted, matched } = takeQoderStreamedBlock(stream.blocks, kind, full);
    if (matched) changed = true;
    if (!emitted) {
      changed = true;
      droppedAny = true;
      continue;
    }
    if (emitted !== full) {
      changed = true;
      next.push(kind === 'text' ? { ...block, text: emitted } : { ...block, thinking: emitted });
    } else {
      next.push(block);
    }
  }
  if (!changed) return { payload: o, droppedAny: false };
  return { payload: { ...o, message: { ...msg, content: next } }, droppedAny };
}

/**
 * qodercli 的 stream-json 行 → 统一事件。
 *
 * 事件形状与 Claude Code **同构**（实测 1.1.78：`system/init`、
 * `assistant.message.content[]` 带 text/thinking/tool_use、`result`），
 * 正文和工具事件复用 `mapClaudeCodeLine`，Qoder 的 Credits 单独解析。
 * 开启 `--include-partial-messages` 后，正文/思考会先以 `stream_event`
 * 的 text_delta / thinking_delta 到达，后续整条 `assistant` 事件再按块去重，
 * 只补未显示的部分（见 dedupeQoderAssistant）。
 *
 * 为什么必须剥：qoder 每轮开头会吐 3~5 行 `system/hook_*`（SessionStart 的
 * skill 注入，单条 `additionalContext` 就有几 KB）。这些行喂给 Claude 映射器
 * 会返回 null，而 null 在适配器里等于「进 raw 旁路」—— 抽屉被钩子塞满，
 * 真正的错误反而挤不进去。返回**空数组**表示「认识这一行、且它没有可渲染
 * 内容」，比 null 更准确（适配器见到空数组既不产事件也不落 raw）。
 */
function createQoderMapper(ctx?: SendContext) {
  const requests = new Map<string, number | null>();
  const stream = createStreamTextState();
  const settled = new Set<string>();
  let partialStream = false;
  return (obj: unknown): AgentEvent | AgentEvent[] | null => {
    const o = obj as {
      type?: string;
      subtype?: string;
      parent_tool_use_id?: string | null;
      is_error?: boolean;
      total_credits?: number;
      total_cost_usd?: number;
      usage?: { input_tokens?: number; output_tokens?: number; inputTokens?: number; outputTokens?: number };
      event?: { type?: unknown };
      message?: { id?: string; content?: unknown; usage?: { request_id?: string; credits?: number } };
    } | null;
    if (o?.type === 'system' && typeof o.subtype === 'string' && o.subtype.startsWith('hook_')) return [];
    if (o?.type === 'stream_event') {
      if (o.parent_tool_use_id) return [];
      partialStream = true;
      if (o.event?.type === 'message_start') settled.clear();
      return mapStreamTextEvent(obj, stream);
    }
    if (o?.type === 'assistant' && ctx?.resumeToken) {
      const usage = o.message?.usage;
      const id = usage?.request_id || o.message?.id;
      if (id) requests.set(id, usageValue(usage?.credits) ?? requests.get(id) ?? null);
    }
    if (o?.type === 'assistant' && partialStream && !o.parent_tool_use_id) {
      const { payload, droppedAny } = dedupeQoderAssistant(o as Record<string, unknown>, stream, settled);
      const mapped = mapClaudeCodeLine(payload);
      if (mapped) return mapped;
      return droppedAny ? [] : null;
    }
    if (o?.type !== 'result' || o.is_error) return mapClaudeCodeLine(obj);

    // Qoder reports a session-wide total. Keep it separate when the session is resumed.
    const sessionCredits = usageValue(o.total_credits);
    const charges = [...requests.values()];
    let credits = ctx?.resumeToken ? null : sessionCredits;
    if (charges.length > 0 && charges.every(charge => charge !== null)) {
      credits = charges.reduce((sum, charge) => sum + charge, 0);
    }
    const input = usageValue(o.usage?.input_tokens ?? o.usage?.inputTokens);
    const generated = usageValue(o.usage?.output_tokens ?? o.usage?.outputTokens);
    const tokens = (input ?? 0) + (generated ?? 0);
    const cost = usageValue(o.total_cost_usd);
    return {
      type: 'usage', tokens: tokens || undefined, tokensOmitted: tokens === 0, qoderCredits: credits ?? undefined,
      qoderSessionCredits: ctx?.resumeToken ? sessionCredits ?? undefined : undefined,
      cost: cost !== null && cost > 0 ? cost : undefined,
      tokenBreakdown: tokens > 0 ? { input: input ?? undefined, generated: generated ?? undefined } : undefined,
    };
  };
}

/** `session_id` 只在 `system/init` 上出现一次，取它就是续接令牌 */
function qoderResumeToken(obj: unknown): string | null {
  // 先挡非对象：`JSON.parse('null')` 是合法的，一行 `null` 就能让
  // `o.type` 抛 TypeError，整轮 run 直接崩掉（不是「解析失败」而是「进程异常」）。
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as { type?: string; subtype?: string; session_id?: unknown };
  return o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string'
    ? o.session_id
    : null;
}

/**
 * 权限模式 → claude 的 --permission-mode。
 *
 * 六个取值全部来自 `claude --help`（2.1.291 实测）：
 *   acceptEdits / auto / bypassPermissions / manual / dontAsk / plan。
 *
 * `default` 落 `manual`（逐次询问）—— 与 gemini default 同义：
 * 我们的 default 本来就是「需要审批的工具逐次询问」。非交互子进程里
 * 询问不了时表现为 fail-closed，不是静默换成别的行为。
 */
function claudeApproval(mode: PermissionMode | undefined): string {
  switch (mode) {
    case 'plan':
      return 'plan'; // 只读
    case 'acceptEdits':
      return 'acceptEdits';
    case 'bypassPermissions':
      return 'bypassPermissions';
    case 'default':
    default:
      return 'manual';
  }
}

/**
 * 场景类别 → claude 的工具名（喂给 `--allowedTools`）。
 *
 * 工具名逐个在 `claude.exe` 里 grep 到才算数（`grep -a -o '"Read"'` 等），
 * 不是凭印象编的 —— 编一个不存在的名字不会报错，只会让那条规则永远不命中。
 * 分类口径与 `server/agents/toolPolicy.ts` 的 TOOL_CATEGORY 一致
 * （Glob/Grep 归 file：都是本机文件操作）。
 *
 * `tools` 不在表里：它的语义是「不限制」，与 SDK 的 `includes('tools') → 放行`
 * 一致，见 claudeAllowedTools()。
 */
const CLAUDE_TOOL_NAMES: Record<Exclude<ScenarioTool, 'tools' | 'image'>, string[]> = {
  file: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit'],
  shell: ['Bash'],
  search: ['WebSearch', 'WebFetch'],
};

/**
 * 场景白名单 → claude `--allowedTools` 名单；null 表示不限制。
 *
 * 两类边界（写进矩阵 limitation，不隐瞒）：
 *   - `['tools']` → null：语义本就是「全部放行」
 *   - 解析结果为空（`[]` 或仅 `['image']`）→ null：argv 无法表达
 *     「一个工具都不许」，那种场景的保证由 permissionMode=plan（只读）兜底
 */
function claudeAllowedTools(tools: readonly ScenarioTool[] | undefined): string[] | null {
  if (!tools || tools.includes('tools')) return null;
  const names = new Set<string>();
  for (const t of tools) {
    for (const n of CLAUDE_TOOL_NAMES[t as Exclude<ScenarioTool, 'tools' | 'image'>] ?? []) {
      names.add(n);
    }
  }
  return names.size > 0 ? [...names] : null;
}

// ============= A65：pi / Kimi Code CLI 的行映射 =============

/**
 * pi（`@earendil-works/pi-coding-agent`）的 `--mode json` 事件流。
 *
 * 依据：包内官方文档 `docs/json.md`（Event Types / Output Format 逐字给出）
 * + `pi-ai` 的 `AssistantMessageEvent` 类型声明（`thinking_delta` / `text_delta`）。
 * 本机 0.82.1 实跑确认了「首行是 session 头」与「stdin 被 ignore 时才会退出」
 * 这两点（见下面 buildArgs 的注释）。
 *
 * 行形状（真实）：
 *   {"type":"session","version":3,"id":"uuid","timestamp":"...","cwd":"..."}
 *   {"type":"message_update","message":{...},"assistantMessageEvent":{"type":"text_delta","delta":"Hi"}}
 *   {"type":"tool_execution_start","toolCallId":"...","toolName":"bash","args":{...}}
 *   {"type":"tool_execution_end","toolCallId":"...","toolName":"bash","result":{...},"isError":false}
 *   {"type":"message_end","message":{"role":"assistant","usage":{...},"stopReason":"stop"}}
 */
function mapPiLine(obj: unknown): AgentEvent | AgentEvent[] | null {
  const o = obj as any;
  if (!o || typeof o !== 'object') return null;

  switch (o.type) {
    case 'message_update': {
      const e = o.assistantMessageEvent ?? {};
      if (typeof e.delta !== 'string' || !e.delta) return null;
      if (e.type === 'text_delta') return { type: 'text', content: e.delta };
      if (e.type === 'thinking_delta') return { type: 'thinking', content: e.delta };
      // toolcall_delta 是「参数还在拼」的半截 JSON，渲染出来只会是噪声；
      // 完整的工具调用由 tool_execution_start 给，这里丢掉。
      return null;
    }
    case 'tool_execution_start':
      return {
        type: 'tool',
        id: String(o.toolCallId ?? ''),
        name: String(o.toolName ?? 'tool'),
        input: o.args,
      };
    case 'tool_execution_end':
      return {
        type: 'tool_result',
        toolId: String(o.toolCallId ?? ''),
        content:
          typeof o.result === 'string' ? o.result : JSON.stringify(o.result ?? ''),
        isError: !!o.isError,
      };
    case 'message_end': {
      // 只认 assistant 的用量；user / toolResult 消息没有计费意义
      const m = o.message ?? {};
      if (m.role !== 'assistant') return null;
      // ⚠️ pi 把**请求级失败**塞在 assistant 消息里，而不是 stderr、也不改退出码：
      //    {"role":"assistant","stopReason":"error","errorMessage":"402: ..."}
      //    实测（0.82.1，DeepSeek 余额不足）进程 exit 0、stderr 全空 ——
      //    不认这个字段，用户只会看到「没有产生任何输出」这种无信息量的兜底文案。
      if (m.stopReason === 'error' || m.stopReason === 'aborted') {
        return {
          type: 'error',
          message: String(m.errorMessage ?? 'Pi 本轮以错误状态结束'),
        };
      }
      const u = m.usage ?? {};
      const tokens = Number(u.input ?? 0) + Number(u.output ?? 0);
      const cost = typeof u.cost?.total === 'number' ? u.cost.total : undefined;
      // 全零的用量等于「没有数据」—— 发出去会让气泡上出现 $0 / 0 tokens（假数据）
      if (tokens <= 0 && !(typeof cost === 'number' && cost > 0)) return null;
      return { type: 'usage', tokens: tokens > 0 ? tokens : undefined, cost };
    }
    default:
      // agent_start / turn_start / turn_end / queue_update / compaction_* 等
      // 生命周期事件不产生可渲染内容
      return null;
  }
}

/**
 * Kimi Code CLI（`kimi -p --output-format stream-json`）的行映射。
 *
 * 依据分两半，必须分清（不能把文档当成实测）：
 *   - **实测**：本机 2.3.0 跑 `kimi -p "..." --output-format stream-json`，
 *     首行就是 `{"role":"meta","type":"system.version","version":"2.3.0"}`；
 *     未登录时 stdout 只有这一行、stderr 报
 *     `No model configured. Run \`kimi\` and use /login to sign in`、退出码 1。
 *   - **文档**：官方 reference 只说「普通回复输出 Assistant 消息；调工具时先输出带
 *     `tool_calls` 的 Assistant 消息，再输出对应的 Tool 消息」，**没给字段级 schema**。
 *     社区实录（旧版 kimi-cli）的形状是 OpenAI 风格：
 *     `{"role":"assistant","content":"...","tool_calls":[{"id":"tc_1","function":{"name":"Shell","arguments":"{...}"}}]}`
 *     `{"role":"tool","tool_call_id":"tc_1","content":"..."}`
 *   所以这里按「role 优先、字段多路兜底」写：认不出就返回 null（静默跳过），
 *   绝不把整行当正文喷到气泡里。**拿到一次真实登录后的完整流之后应回来收紧。**
 */
function mapKimiLine(obj: unknown): AgentEvent | AgentEvent[] | null {
  const o = obj as any;
  if (!o || typeof o !== 'object') return null;

  const role = typeof o.role === 'string' ? o.role : typeof o.type === 'string' ? o.type : '';

  // meta：system.version / 会话开始之类，只用于取 session id
  if (role === 'meta' || role === 'system') return null;

  if (role === 'assistant') {
    const events: AgentEvent[] = [];
    if (typeof o.content === 'string' && o.content) {
      events.push({ type: 'text', content: o.content });
    }
    const calls = o.tool_calls ?? o.toolCalls;
    if (Array.isArray(calls)) {
      for (const c of calls) {
        const fn = c?.function ?? {};
        let input: unknown = fn.arguments ?? c?.arguments;
        // arguments 是 JSON 字符串（OpenAI 方言）；解析失败就原样给，便于排查
        if (typeof input === 'string') {
          try {
            input = JSON.parse(input);
          } catch {
            /* 保留字符串 */
          }
        }
        events.push({
          type: 'tool',
          id: String(c?.id ?? ''),
          name: String(fn.name ?? c?.name ?? 'tool'),
          input,
        });
      }
    }
    return events.length ? events : null;
  }

  if (role === 'tool') {
    const content = o.content;
    return {
      type: 'tool_result',
      toolId: String(o.tool_call_id ?? o.toolCallId ?? ''),
      content:
        typeof content === 'string' ? content : JSON.stringify(content ?? ''),
      isError: !!o.is_error || o.status === 'error',
    };
  }

  return null;
}

/** pi 的 `--thinking` 取值（`pi --help` 实测：off,minimal,low,medium,high,xhigh,max） */
const PI_THINKING_LEVELS: readonly string[] = effortValues.pi;

// ============= 定义表 =============

/**
 * Codex 系（`codex exec --json`）的 JSONL 行映射。
 *
 * 抽成独立函数是为了给 Trae 复用（A74）：traecli 的命令面与 codex 同构
 * （exec / --json / --sandbox / --ask-for-approval / -c key=value / resume / apply），
 * 事件结构按同族处理。`errorLabel` 只影响报错文案里的产品名。
 */
export function createCodexLineageMapper(errorLabel: string): (obj: unknown) => AgentEvent | AgentEvent[] | null {
  const textSent = new Map<string, number>();
  const outSent = new Map<string, number>();
  let auto = 0;

  const deltaOf = (sent: Map<string, number>, id: string, full: string): string => {
    const prev = sent.get(id) ?? 0;
    if (full.length <= prev) return '';
    sent.set(id, full.length);
    return full.slice(prev);
  };

  return (obj) => {
    const o = obj as any;
    if (!o || typeof o !== 'object') return null;

    if (o.type === 'error') {
      return { type: 'error', message: String(o.message ?? `${errorLabel} 错误`) };
    }
    if (o.type === 'turn.failed') {
      return { type: 'error', message: String(o.error?.message ?? `${errorLabel} 执行失败`) };
    }
    if (o.type === 'turn.completed') {
      const u = o.usage ?? {};
      const tokens =
        Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0);
      return tokens > 0 ? { type: 'usage', tokens } : null;
    }
    if (
      o.type !== 'item.started' &&
      o.type !== 'item.updated' &&
      o.type !== 'item.completed'
    ) {
      return null;
    }

    const item = o.item ?? {};
    const id = String(item.id ?? `${item.type ?? 'item'}-${auto++}`);
    const done = o.type === 'item.completed';
    const started = o.type === 'item.started';

    switch (item.type) {
      case 'agent_message': {
        const d = deltaOf(textSent, id, String(item.text ?? ''));
        return d ? { type: 'text', content: d } : null;
      }
      case 'reasoning': {
        const d = deltaOf(textSent, id, String(item.text ?? item.summary ?? ''));
        // codex 只给 reasoning summary，从不给原始思维链 —— 描述符里写的就是
        // `thinking_summary`。这里如实标注，UI 才会换文案，而不是把摘要
        // 冒充成「完整推理过程」。
        return d ? { type: 'thinking', content: d, format: 'summary' } : null;
      }
      case 'command_execution': {
        if (started) {
          return {
            type: 'tool',
            id,
            name: 'Bash',
            input: { command: String(item.command ?? '') },
          };
        }
        const out = String(item.aggregated_output ?? '');
        if (!done) {
          const d = deltaOf(outSent, id, out);
          return d ? { type: 'tool_output', toolId: id, content: d } : null;
        }
        return {
          type: 'tool_result',
          toolId: id,
          content: out,
          // A command that failed to launch has no process exit code.
          isError: item.status === 'failed' || Number(item.exit_code ?? 0) !== 0,
        };
      }
      case 'file_change': {
        if (started) {
          return { type: 'tool', id, name: 'Edit', input: { changes: item.changes } };
        }
        if (!done) return null;
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const summary = changes
          .map((c: any) => `${c.kind ?? 'update'} ${c.path ?? ''}`)
          .join('\n');
        const events: AgentEvent[] = [{
          type: 'tool_result',
          toolId: id,
          content: summary || '文件已修改',
          isError: item.status === 'failed',
        }];
        if (item.status !== 'failed') {
          const safeChanges = changes
            .filter((c: any) => c && typeof c.path === 'string')
            .map((c: any) => ({ path: c.path, kind: String(c.kind ?? 'update') }));
          if (safeChanges.length > 0) {
            events.push({
              type: 'artifact',
              id: `codex-changes-${id}`,
              name: `文件变更（${safeChanges.length}）`,
              mediaType: 'application/vnd.clab.file-changes+json',
              data: safeChanges,
              description: 'Agent 原生 file_change 事件中的变更清单',
            });
          }
        }
        return events;
      }
      case 'mcp_tool_call': {
        const name = String(item.tool ?? item.name ?? 'MCP');
        if (started) {
          return { type: 'tool', id, name, input: item.arguments };
        }
        if (!done) return null;
        const content =
          typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? '');
        return {
          type: 'tool_result',
          toolId: id,
          content,
          isError: item.status === 'failed',
        };
      }
      // 部分运行组件会把生图作为原生事件返回。避免把图像正文写入工具日志。
      case 'image_generation':
      case 'image_generation_call': {
        if (started) return { type: 'tool', id, name: 'ImageGeneration', input: {} };
        if (!done) return null;
        const failed = item.status === 'failed' || !!item.error;
        return { type: 'tool_result', toolId: id, isError: failed, content: failed ? '图像生成失败' : '图像生成步骤已结束' };
      }
      case 'web_search': {
        if (started) {
          return {
            type: 'tool',
            id,
            name: 'WebSearch',
            input: { query: String(item.query ?? '') },
          };
        }
        if (!done) return null;
        return {
          type: 'tool_result',
          toolId: id,
          content: String(item.query ?? '搜索完成'),
        };
      }
      default:
        return null;
    }
  };
}

function zcodeArgs(prompt: string, ctx: SendContext, outputArgs: string[]): string[] {
  // CLI 没有 --model；模型选择通过 ZCODE_PERSONAL_PROVIDER_CONFIG_FILE 临时 overlay 传入。
  const args = ['--prompt', prompt, ...outputArgs, '--no-color'];
  if (ctx.cwd) args.push('--cwd', ctx.cwd);
  const mode = ctx.permissionMode;
  const disabled = ctx.allowedTools?.length === 0 ? ['Agent', 'Read', 'Bash', 'Execute', 'WebSearch', 'WebFetch'] : [];
  if (mode === 'plan') disabled.push('ExitPlanMode');
  if (disabled.length) args.push('--disallowed-tools', disabled.join(' '));
  args.push(
    '--mode',
    mode === 'plan' ? 'plan' : mode === 'acceptEdits' ? 'edit' : mode === 'bypassPermissions' ? 'yolo' : 'build'
  );
  if (ctx.resumeToken) args.push('--resume', ctx.resumeToken);
  return args;
}

function zcodeObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function zcodeErrorText(value: unknown): string {
  if (typeof value === 'string') return value;
  const error = zcodeObject(value);
  if (!error) return '';
  for (const key of ['message', 'detail', 'code', 'type'] as const) {
    if (typeof error[key] === 'string' && error[key]) return error[key];
  }
  return JSON.stringify(value);
}

function zcodeToolResult(result: unknown): { content: string; isError: boolean } {
  if (typeof result === 'string') return { content: result, isError: false };
  const obj = zcodeObject(result);
  if (!obj) return { content: result == null ? '' : String(result), isError: false };
  const display = zcodeObject(obj.display);
  const errorText = obj.error != null ? zcodeErrorText(obj.error) : '';
  const content =
    typeof obj.content === 'string' && (obj.content || !errorText)
      ? obj.content
      : errorText ||
        (display?.kind === 'bash_output' && typeof display.output === 'string'
          ? display.output
          : obj.content !== undefined || obj.display !== undefined
            ? JSON.stringify(obj.content ?? obj.display)
            : JSON.stringify(result));
  return { content, isError: obj.success === false || obj.error != null };
}

function createZCodeMapper() {
  let sawTextDelta = false;
  const openedTools = new Set<string>();
  const settledTools = new Set<string>();
  const pendingInputs = new Map<string, { name?: string; input?: Record<string, unknown> }>();
  const liveOutput = new Map<string, string>();

  const openTool = (
    id: string,
    name: unknown,
    input: unknown,
    parentToolId?: unknown
  ): AgentEvent | null => {
    if (!id || openedTools.has(id)) return null;
    openedTools.add(id);
    const cached = pendingInputs.get(id);
    pendingInputs.delete(id);
    const parsedInput = zcodeObject(input) ?? cached?.input;
    return {
      type: 'tool',
      id,
      name: typeof name === 'string' && name ? name : cached?.name || 'unknown',
      ...(parsedInput ? { input: parsedInput } : {}),
      ...(typeof parentToolId === 'string' && parentToolId ? { parentToolId } : {}),
    };
  };

  return (obj: unknown): AgentEvent | AgentEvent[] | null => {
    if (!obj || typeof obj !== 'object') return null;
    const line = obj as {
      type?: string;
      eventId?: string;
      sessionId?: string;
      payload?: {
        kind?: string;
        delta?: string;
        toolCallId?: string;
        toolName?: string;
        parentToolCallId?: string;
        input?: unknown;
        outputPreview?: { text?: unknown; fullText?: unknown };
        stdoutTail?: unknown;
        stderrTail?: unknown;
        result?: unknown;
        error?: unknown;
      };
      response?: string;
      is_error?: boolean;
      error?: string;
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    };

    if (line.type === 'model.streaming') {
      const p = line.payload ?? {};
      if (p.kind === 'reasoning_delta' && typeof p.delta === 'string' && p.delta) {
        return { type: 'thinking', content: p.delta, format: 'raw' };
      }
      if (p.kind === 'text_delta' && typeof p.delta === 'string' && p.delta) {
        sawTextDelta = true;
        return { type: 'text', content: p.delta };
      }
      if (p.kind === 'tool_call' && typeof p.toolCallId === 'string' && p.toolCallId) {
        // 工具参数流式分片不渲染；缓存完整入参，供 scheduled 省略 input 时补齐。
        const input = zcodeObject(p.input);
        pendingInputs.set(p.toolCallId, {
          name: typeof p.toolName === 'string' ? p.toolName : undefined,
          ...(input ? { input } : {}),
        });
      }
      return [];
    }

    if (line.type === 'tool.updated') {
      const p = line.payload ?? {};
      const id = typeof p.toolCallId === 'string' ? p.toolCallId : '';
      if (!id) return [];
      if (p.kind === 'scheduled' || p.kind === 'started') {
        const tool = openTool(id, p.toolName, p.input, p.parentToolCallId);
        return tool ? [tool] : [];
      }
      if (p.kind === 'progress') {
        const previewRecord = zcodeObject(p.outputPreview);
        const preview =
          (typeof previewRecord?.fullText === 'string' && previewRecord.fullText) ||
          (typeof previewRecord?.text === 'string' && previewRecord.text) ||
          (typeof p.stdoutTail === 'string' && p.stdoutTail) ||
          (typeof p.stderrTail === 'string' && p.stderrTail) ||
          '';
        if (!preview) return [];
        const previous = liveOutput.get(id) ?? '';
        // fullText 是累积前缀；尾部窗口回退时不再重复追加，最终 result 会覆盖完整输出。
        if (preview === previous || previous.startsWith(preview)) return [];
        const delta = preview.startsWith(previous) ? preview.slice(previous.length) : preview;
        if (!delta) return [];
        liveOutput.set(id, preview);
        const events: AgentEvent[] = [];
        const tool = openTool(id, p.toolName, undefined, p.parentToolCallId);
        if (tool) events.push(tool);
        events.push({ type: 'tool_output', toolId: id, content: delta });
        return events;
      }
      if (p.kind === 'result' || p.kind === 'error') {
        if (settledTools.has(id)) return [];
        settledTools.add(id);
        liveOutput.delete(id);
        pendingInputs.delete(id);
        const events: AgentEvent[] = [];
        const tool = openTool(id, p.toolName, undefined, p.parentToolCallId);
        if (tool) events.push(tool);
        if (p.kind === 'error') {
          events.push({ type: 'tool_result', toolId: id, content: zcodeErrorText(p.error) || '工具执行失败', isError: true });
        } else {
          const { content, isError } = zcodeToolResult(p.result);
          events.push({ type: 'tool_result', toolId: id, content, isError });
        }
        return events;
      }
      return [];
    }

    if (line.type === 'turn.failed') {
      return { type: 'error', message: zcodeErrorText(line.payload?.error) || 'ZCode 执行失败' };
    }
    // 事件信封还包含回放快照及内部状态。只用正文、思考、工具与最终汇总。
    if (line.eventId) return [];
    if (line.type !== 'result' && typeof line.sessionId !== 'string' && !line.is_error) return null;
    if (line.is_error) {
      return { type: 'error', message: String(line.error ?? line.response ?? 'ZCode 执行失败') };
    }

    const events: AgentEvent[] = [];
    if (!sawTextDelta && typeof line.response === 'string' && line.response) {
      events.push({ type: 'text', content: line.response, fullMessage: true });
    }
    const u = line.usage;
    const tokens = Number(u?.totalTokens ?? 0) || Number(u?.inputTokens ?? 0) + Number(u?.outputTokens ?? 0);
    if (tokens > 0) events.push({ type: 'usage', tokens });
    return events;
  };
}

/**
 * OpenCode 系（opencode / deveco）的 JSONL 行映射。
 *
 * 两家共用同一份 NDJSON 事件结构；deveco 只是模型与账号体系不同。
 */
export function createOpenCodeMapper(): (obj: unknown) => AgentEvent | AgentEvent[] | null {
  return (obj: unknown): AgentEvent | AgentEvent[] | null => {
    const o = obj as any;
    if (!o || typeof o !== 'object') return null;

    switch (o.type) {
      case 'text': {
        const t = o.part?.text;
        return typeof t === 'string' && t ? { type: 'text', content: t } : null;
      }
      case 'reasoning': {
        const t = o.part?.text ?? o.part?.reasoning;
        return typeof t === 'string' && t ? { type: 'thinking', content: t } : null;
      }
      case 'tool_use': {
        const p = o.part ?? {};
        const state = p.state ?? {};
        const id = String(p.id ?? p.callID ?? '');
        const events: AgentEvent[] = [
          {
            type: 'tool',
            id,
            name: String(p.tool ?? 'tool'),
            input: state.input,
          },
        ];
        if (state.status === 'completed' || state.status === 'error') {
          events.push({
            type: 'tool_result',
            toolId: id,
            content: String(state.output ?? ''),
            isError: state.status === 'error',
          });
        }
        return events;
      }
      case 'step_finish': {
        // 每一步都会报一次用量，但整轮没结束 —— 交给 CLI 适配器攒着，
        // 由最终的 done 一并带上（不能在这里发 done，否则一轮会被切成多轮）
        const p = o.part ?? {};
        const tk = p.tokens ?? {};
        const tokens =
          Number(tk.input ?? 0) + Number(tk.output ?? 0) + Number(tk.reasoning ?? 0);
        const cost = typeof p.cost === 'number' ? p.cost : undefined;
        return tokens > 0 || cost != null
          ? { type: 'usage', tokens: tokens || undefined, cost }
          : null;
      }
      case 'error': {
        // v2 emits { type, message, status, response }, v1 { name, data }.
        // Keep the provider's explanation, never its response body or headers.
        const error = o.error;
        const status = error?.status ?? error?.data?.statusCode;
        const code = error?.type ?? error?.name;
        const message = [error?.data?.message, error?.message, o.message, error]
          .find(value => typeof value === 'string' && value.trim());
        return {
          type: 'error',
          message: openCodeErrorText(message ?? '') || 'OpenCode 未提供具体的错误信息。',
          ...(Number.isInteger(status) && status >= 400 && status <= 599 && { httpStatus: status }),
          ...(typeof code === 'string' && /^(?:provider\.[\w-]{1,64}|APIError)$/.test(code) && { providerCode: code }),
        };
      }
      default:
        return null;
    }
  };
}

/**
 * xAI Grok Build `--output-format streaming-json` 的 NDJSON 行映射。
 *
 * 成功流未在本机实测（未登录，只观察到 error 事件），按二进制内示例串实现；
 * 未知行一律忽略。`assistant` 行只取 tool_use（文本已由 text 增量给出，避免重复）；
 * `usage` 行忽略（result 行已带 usage，双计会让费用翻倍）。
 */
export function createGrokMapper(): (obj: unknown) => AgentEvent | AgentEvent[] | null {
  let sawText = false;
  return (obj: unknown): AgentEvent | AgentEvent[] | null => {
    const o = obj as {
      type?: string;
      data?: unknown;
      message?: { content?: Array<Record<string, any>> } | string;
      result?: unknown;
      is_error?: boolean;
      usage?: Record<string, unknown>;
      total_cost_usd?: number;
      toolCallId?: unknown;
      tool_use_id?: unknown;
      title?: unknown;
      toolName?: unknown;
      rawInput?: unknown;
      isError?: unknown;
    };
    if (!o || typeof o !== 'object') return null;
    switch (o.type) {
      case 'error':
        return { type: 'error', message: String(o.message ?? '执行失败') };
      case 'text':
        if (typeof o.data === 'string' && o.data) {
          sawText = true;
          return { type: 'text', content: o.data };
        }
        return null;
      case 'thought':
        return typeof o.data === 'string' && o.data
          ? { type: 'thinking', content: o.data }
          : null;
      case 'tool_call':
        return {
          type: 'tool',
          id: String(o.toolCallId ?? ''),
          name: String(o.title || o.toolName || 'tool'),
          input: o.rawInput,
        };
      case 'tool_result':
        return {
          type: 'tool_result',
          toolId: String(o.toolCallId ?? o.tool_use_id ?? ''),
          content: typeof o.data === 'string' ? o.data : JSON.stringify(o.data ?? ''),
          isError: !!o.isError,
        };
      case 'assistant': {
        const msg = o.message;
        const content = typeof msg === 'object' && msg ? msg.content : undefined;
        if (!Array.isArray(content)) return null;
        const events: AgentEvent[] = [];
        for (const b of content) {
          if (b?.type === 'tool_use') {
            events.push({
              type: 'tool',
              id: String(b.id ?? ''),
              name: String(b.name ?? 'tool'),
              input: b.input,
            });
          }
        }
        return events.length ? events : null;
      }
      case 'result': {
        if (o.is_error) return { type: 'error', message: String(o.result ?? '执行失败') };
        const events: AgentEvent[] = [];
        if (!sawText && typeof o.result === 'string' && o.result) {
          events.push({ type: 'text', content: o.result });
        }
        const u = (o.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
        const tokens = Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0);
        const cost = typeof o.total_cost_usd === 'number' ? o.total_cost_usd : undefined;
        if (tokens > 0 || cost != null) {
          events.push({ type: 'usage', tokens: tokens || undefined, cost });
        }
        return events.length ? events : null;
      }
      default:
        return null;
    }
  };
}

export function validGeminiSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

const localUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function jimengDefinition(id: 'jimeng-canvas' | 'jimeng-drama'): AgentDefinition {
  const canvas = id === 'jimeng-canvas';
  const command = canvas ? 'dreamina-canvas' : 'jimeng-novel';
  const name = canvas ? '即梦画布' : '即梦短剧';
  const checkedAt = '2026-12-30';
  const url = 'https://jimeng.jianying.com/tutorials/' + (canvas ? 'canvas-cli' : 'drama-cli');
  const note = '安装官方工具后，在名片中登录即梦。' + (canvas ? '文字创作需另登录即梦短剧。' : '');
  return {
    descriptor: {
      id, name, command, kind: 'cli', surface: 'cli', vendor: '字节跳动',
      region: 'cn', regionName: '中国站', authScope: id, authScopeName: name + '账号',
      capabilities: ['chat', 'write', 'tools', ...nativeMedia[id]], eventCapabilities: ['tool', 'permission'],
      icon: id, color: canvas ? '#136E80' : '#6044A6',
      description: canvas ? '用即梦画布生成图片、视频、音频和 3D 模型。剧本由即梦短剧创作，需单独登录短剧。'
        : '用即梦原生模型写故事大纲和分集剧本，生成图片、视频和音频。',
      installHint: note, install: { method: 'installer', url, requires: 'none', note, checkedAt, checkedFrom: url },
    },
    modelSelection: 'client', defaultModel: jimengAuto,
    extraPaths: ['~/.local/share/clab-tools/' + id, '~/bin', '~/.local/bin'],
    login: { command, args: canvas ? ['auth', 'login'] : ['login'], note: '在浏览器中授权' + name + '后返回 Clab。',
      checkedAt, checkedFrom: command + (canvas ? ' 1.6.1 auth' : ' 1.0.26') + ' login --help' },
    probeBudgetMs: 12000,
  };
}

const RAW_DEFS: AgentDefinition[] = [
  // ---------- 首批就绪 ----------
  {
    localHistory: { format: 'dedicated', id: localUuid },
    descriptor: {
      id: 'workbuddy',
      name: 'WorkBuddy',
      vendor: 'Tencent',
      kind: 'sdk',
      // 下面这三项（environment / endpoint / configDir）**只是内置兜底快照**：
      // 抄自 2026-10 的 `~/.workbuddy/cache/acc-product-config-v3.json`
      //   productName="WorkBuddy" / endpoint=https://www.workbuddy.cn /
      //   networkEnvironment="internal" / dataFolderName=".workbuddy"。
      // A211 起不再当常量用：官方把国内版/国际版安装程序合并后，活跃数据根会
      // 在 `.workbuddy` 与 `.workbuddy-ai` 之间切换，运行时由
      // `wbProductProfile.applyWorkbuddyProfile()` 读官方自己的声明覆盖这三项，
      // 本表退化为「一个客户端都没装」时的兜底 + 漂移告警的对照基准。
      //
      // 为什么**不**拆成 qoder / qoder-cn 那样的两条：两个版本共用同一个 SDK
      // 与同一份 CLI，只是配置根/endpoint 不同；一个子进程同时只能持一份凭据。
      // 拆两条会出现「两个都显示在线、点开一个必然 401」的幽灵条目。
      // 所以是「一个 Agent + 多个运行时 profile」，在设置里固定或一键切换。
      family: 'tencent-workbuddy',
      familyName: 'WorkBuddy',
      surface: 'sdk',
      region: 'cn',
      regionName: '国内版',
      authScope: 'tencent-cloud-cn',
      authScopeName: '腾讯云账号',
      capabilities: ['chat', 'code', 'write', 'tools', 'search', ...nativeMedia.workbuddy],
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost', 'permission'],
      description: '全能型主控 Agent，可读写文件、执行命令、联网检索，适合担任群聊的调度中枢',
      icon: 'workbuddy',
      color: '#0EC8A9',
      installHint: '点「去登录」在应用内完成一次授权（登录态独立保存，不影响桌面端）；也可在下方凭据配置填 CODEBUDDY_API_KEY',
    },
    /**
     * A155：真正接到 WorkBuddy 国内产品上。
     *
     * 三项都来自 `~/.workbuddy/cache/acc-product-config-v3.json`（官方自己写的
     * 规则），不是我们猜的：`networkEnvironment` → environment、`endpoint` →
     * endpoint、`dataFolderName` → 配置根。
     *
     * 少任何一项的后果都在本机实测过：
     *   - 只改 environment/endpoint、不指配置根 → initialize 超时（174s）；
     *   - 不改 environment/endpoint（保持 external）→ 能用，但跑的是 CodeBuddy
     *     国际站，模型清单与 WorkBuddy 桌面端对不上。
     */
    sdk: {
      environment: 'internal',
      endpoint: 'https://www.workbuddy.cn',
      configDir: '~/.workbuddy',
    },
    /**
     * A178：让「获取」区的「可填 API Key」有真实入口。
     *
     * 之前这条没有 `credential`，于是两处文案互相打脸：
     * 获取区说「也支持填 API Key」，详情页的凭据配置却说「该 Agent 不支持」。
     * SDK 探测本身已经认 `CODEBUDDY_API_KEY`（见 sdk.ts 的 envOk），
     * 这里只是把它接到统一的凭据存储与注入链路（data/agent-credentials.json）。
     * 桌面端登录态仍是首选路径，Key 是第二条路。
     */
    credential: {
      keyEnv: ['CODEBUDDY_API_KEY'],
      hint: '应用内登录态独立保存（不与桌面端共用）；也可填腾讯云 API 密钥（写入 CODEBUDDY_API_KEY）',
    },
  },
  {
    localHistory: { format: 'dedicated', id: localUuid },
    descriptor: {
      id: 'codex',
      name: 'Codex',
      vendor: 'OpenAI',
      kind: 'sdk',
      // OpenAI 只有一套全球产品，没有「国内版」；region 记 intl 表示「面向海外市场，
      // 国内网络不可直连」（本机实测后端 chatgpt.com 被代理 502）。
      family: 'openai-codex',
      familyName: 'Codex',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'openai',
      authScopeName: 'OpenAI 账号',
      capabilities: ['chat', 'code', 'tools', ...nativeMedia.codex],
      // codex 的 reasoning 只有摘要，没有原始思维链 —— 必须如实标注，
      // 否则 UI 会把它当「完整思考过程」展示
      eventCapabilities: ['thinking_summary', 'tool', 'tool_output', 'usage'],
      description: 'OpenAI 官方编码 Agent，擅长代码生成、重构与仓库级修改',
      icon: 'codex',
      color: '#1F1F1F',
      command: 'codex',
      // A157：改走 SDK 后 CLI 由平台包自带，全局安装不再是前置条件
      installHint: 'SDK 自带 codex 可执行文件，无需全局安装；运行 codex login 或设置 OPENAI_API_KEY',
    },
    login: {
      command: 'codex', args: ['login'],
      note: '在浏览器中完成 OpenAI 账号授权。',
      checkedAt: '2026-12-27', checkedFrom: 'Codex CLI 0.166.0 login --help',
    },
    /**
     * A156：改走官方 `@openai/codex-sdk`（SDK 自带平台二进制，不依赖 PATH）。
     *
     * CLI 规格保留：`codex debug models` 的模型目录枚举与能力标定仍按 CLI
     * 写，删掉会让模型菜单与 `verify:a127` 一起失去依据。
     */
    sdk: { provider: 'codex' },
    cli: {
      bin: 'codex',
      // 模型清单：`codex debug models`（help 原文 "Render the raw model catalog as JSON"）。
      // 它藏在 debug 子命令下，`codex --help` 里看不到 —— 由
      // `modelCatalog.ts` 的 CATALOG_SOURCES 接进模型菜单（A58）。
      buildArgs: (prompt, ctx) => {
        // --sandbox belongs to exec. Leaving it out on resume can restore the
        // machine's default permissions instead of the current Clab selection.
        const sandbox = codexSandboxFor(ctx.permissionMode);
        // Match the SDK on full-access turns, including a resumed thread.
        const approval = ctx.permissionMode === 'bypassPermissions' && !ctx.conversationOnly
          ? ['-c', 'approval_policy="never"'] : [];
        if (ctx.resumeToken) {
          const resumeArgs = ['exec', ...approval];
          if (sandbox) resumeArgs.push('-s', sandbox);
          resumeArgs.push('resume', '--skip-git-repo-check', '--json');
          if (ctx.model) resumeArgs.push('-m', ctx.model);
          if (ctx.reasoningEffort) {
            resumeArgs.push('-c', `model_reasoning_effort=${ctx.reasoningEffort}`);
          }
          resumeArgs.push(ctx.resumeToken, prompt);
          return resumeArgs;
        }
        // `--json`：输出 JSONL 事件流（thread/turn/item）。不加就退化成纯文本，
        // 工具与思考永远进不了 UI —— 这是 codex 之前「只有一坨文字」的根因。
        const args = ['exec', '--skip-git-repo-check', '--json', ...approval];
        if (ctx.liveWebSearch) args.push('-c', 'web_search="live"');
        if (ctx.model) args.push('-m', ctx.model);
        // P4-5：权限模式必须落到 codex 的沙箱策略上。
        // 之前这里完全忽略 permissionMode —— 于是「问答」场景（plan = 只读）配 codex 时，
        // codex 仍以默认沙箱运行、照样能改文件，「只读」是个空承诺。
        // `-s/--sandbox` 的三个取值由 `codex exec --help` 实测确认。
        if (sandbox) args.push('-s', sandbox);
        // 推理强度：codex 不认 `--reasoning-effort` 这类专用参数，它统一走
        // `-c <key>=<value>` 覆盖 config.toml 的任意键。这个键名来自本机
        // `~/.codex/config.toml` 第 2 行 `model_reasoning_effort = "low"`
        // —— 是用户自己配置里就有的官方字段，不是我们发明的。
        if (ctx.reasoningEffort) {
          args.push('-c', `model_reasoning_effort=${ctx.reasoningEffort}`);
        }
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; thread_id?: unknown };
        return o.type === 'thread.started' && typeof o.thread_id === 'string' ? o.thread_id : null;
      },
      /**
       * 行结构（2026-10-19 本机 `codex exec --json` 实测）：
       *   {"type":"thread.started","thread_id":"..."}
       *   {"type":"turn.started"}
       *   {"type":"item.started|item.updated|item.completed","item":{...}}
       *   {"type":"turn.completed","usage":{...}}
       *   {"type":"error","message":"..."}
       *
       * 注意 item 里的文本是**累积值**而不是增量，所以要用 createMapper
       * 记住每个 item 上次发到第几个字符，否则整段会被重复追加。
       */
      createMapper: () => createCodexLineageMapper('Codex'),
      // 实测：codex 在连不上 chatgpt.com 时会无限重连，必须主动判死
      fatalStderrPattern: /waiting for network/i,
    },
    // 实测：codex 唯一的后端 chatgpt.com 被代理以 502 拒绝（CONNECT tunnel
    // failed），而 0.161.0 又移除了 wire_api="chat"，无法改指向任何
    // OpenAI 兼容端点 —— 于是凭据有效却一次都调不通，必须如实上报。
    backendHosts: ['chatgpt.com', 'api.openai.com'],
    // 本机实测：~/.codex/auth.json 内含 auth_mode / tokens / last_refresh
    authEnvs: ['OPENAI_API_KEY'],
    authFiles: ['.codex/auth.json'],
  },
  {
    localHistory: { format: 'gemini', id: localUuid, roots: ['.gemini/tmp'] },
    descriptor: {
      id: 'gemini',
      name: 'Gemini',
      vendor: 'Google',
      kind: 'cli',
      family: 'google',
      familyName: 'Google',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'google-ai-studio',
      authScopeName: 'Google AI Studio API 密钥',
      apiKeyOnly: true,
      capabilities: ['chat', 'code', 'write', 'search'],
      eventCapabilities: ['tool', 'usage'],
      description: 'Google 官方 CLI Agent，上下文窗口大，适合长文档分析与方案评审',
      icon: 'gemini',
      color: '#3C3489',
      command: 'gemini',
      installHint: 'npm i -g @google/gemini-cli，安装后填写 Google AI Studio API 密钥',
    },
    cli: {
      bin: 'gemini',
      buildArgs: (prompt, ctx) => {
        // `-o stream-json`：JSONL 事件流（init / message / tool_use / tool_result / result）。
        // gemini 的 choices 是 text | json | stream-json，只有最后一个能给出过程事件。
        const args = [
          '-p',
          prompt,
          '--output-format',
          'stream-json',
          '--approval-mode',
          geminiApproval(ctx.permissionMode),
        ];
        // Only an exact session UUID is stable across new chats in this project.
        if (ctx.resumeToken) {
          if (!validGeminiSessionId(ctx.resumeToken)) {
            throw new Error('Gemini 会话编号无效，已停止续接。');
          }
          args.push('--resume', ctx.resumeToken);
        }
        if (ctx.model) args.push('-m', ctx.model);
        return args;
      },
      parse: 'jsonl',
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; session_id?: unknown };
        return o?.type === 'init' && validGeminiSessionId(o.session_id) ? o.session_id : null;
      },
      /**
       * gemini-cli 的 stream-json 行：
       *   {"type":"init","session_id":"...","model":"..."}
       *   {"type":"message","role":"assistant","content":"..."}
       *   {"type":"tool_use","tool_name":"...","tool_id":"...","parameters":{...}}
       *   {"type":"tool_result","tool_id":"...","status":"success","output":"..."}
       *   {"type":"result","status":"success","stats":{...}}
       *
       * 字段名做了多重兜底（content/delta、output/result）：这个格式仍在演进，
       * 少一个兜底就会在某个版本上整段静默 —— 那比报错更难查。
       */
      createMapper: () => (obj) => {
        const o = obj as any;
        if (!o || typeof o !== 'object') return null;

        switch (o.type) {
          case 'message': {
            if (o.role === 'user') return null;
            const text = typeof o.content === 'string' ? o.content : o.delta;
            return typeof text === 'string' && text ? { type: 'text', content: text } : null;
          }
          case 'tool_use':
            return {
              type: 'tool',
              id: String(o.tool_id ?? o.id ?? ''),
              name: String(o.tool_name ?? o.name ?? 'tool'),
              input: o.parameters ?? o.input,
            };
          case 'tool_result':
            return {
              type: 'tool_result',
              toolId: String(o.tool_id ?? o.id ?? ''),
              content:
                typeof o.output === 'string'
                  ? o.output
                  : typeof o.result === 'string'
                    ? o.result
                    : JSON.stringify(o.output ?? o.result ?? ''),
              isError: o.status === 'error' || o.status === 'failed',
            };
          case 'error':
            return { type: 'error', message: String(o.message ?? 'Gemini 错误') };
          case 'result': {
            const s = o.stats ?? {};
            const tokens =
              Number(s.total_tokens ?? 0) ||
              Number(s.input_tokens ?? 0) + Number(s.output_tokens ?? 0);
            return tokens > 0 ? { type: 'usage', tokens } : null;
          }
          default:
            return null;
        }
      },
    },
    // 实测：generativelanguage.googleapis.com 同样被代理 502 拒绝
    backendHosts: ['generativelanguage.googleapis.com'],
    // 若用户填了网关地址，可达性按网关判（否则填了也仍报「不可达」）
    backendHostOverrideEnv: 'GOOGLE_GEMINI_BASE_URL',
    authEnvs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    probeBudgetMs: 10_000,
    // A30：可在设置页填 Key（与 CLI 的 `export GEMINI_API_KEY=...` 等价），
    // 并可填 GOOGLE_GEMINI_BASE_URL 指向可达的 Gemini 兼容网关
    credential: {
      keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      baseUrlEnv: 'GOOGLE_GEMINI_BASE_URL',
      hint: '在 Google AI Studio 创建 API 密钥。使用 Google 个人账号时，请选择 Antigravity。',
    },
  },
  {
    localHistory: { format: 'opencode', openCodeStore: 'opencode', id: /^ses_[a-z0-9]{8,100}$/i },
    descriptor: {
      id: 'opencode',
      name: 'OpenCode',
      vendor: 'SST',
      kind: 'cli',
      // 没有自有账号体系：模型全部来自 `zai/*`、`zhipuai/*` 这类 provider 命名空间，
      // 额度算在各家 provider 头上。所以 region 记 any（跟随 provider），
      // 而不是硬塞一个 cn/intl —— 塞了就是编。
      family: 'opencode',
      familyName: 'OpenCode',
      surface: 'cli',
      region: 'any',
      regionName: '跟随模型 provider',
      authScope: 'none',
      authScopeName: '无自有账号',
      capabilities: ['chat', 'code', 'tools'],
      description: '开源终端编码 Agent，支持多模型provider，适合本地仓库内作业',
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      icon: 'opencode',
      color: '#085041',
      command: 'opencode',
      installHint: 'npm i -g opencode-ai，并配置至少一个 provider 的 API 密钥',
    },
    // A158：**不接** `@opencode-ai/sdk`（1.19.5 与已装 opencode 2.0.25 不兼容：
    // 启动横幅不同导致 createOpencodeServer 永远超时；API 挂在 /api/* 且要
    // Basic Auth；/session/{id}/message 404、prompt 的 body 结构不匹配；
    // provider 清单返回空）。继续走 CLI 通道，直到官方发布与 2.x 匹配的 SDK。
        login: {
      // 2026-11-14 本机实测：`opencode auth login --help`（opencode 1.19.5）
      command: 'opencode',
      args: ['auth', 'login'],
      checkedAt: '2026-11-14',
      checkedFrom: '本机 opencode auth login --help（opencode 1.19.5）',
    },
cli: {
      bin: 'opencode',
      buildArgs: (prompt, ctx) => {
        // `--format json`：NDJSON 事件流（text / reasoning / tool_use / step_finish）。
        // 实测（2026-10-19）：工具事件在**完成时**一次性给出，
        // part.state 里带 input / output / status，所以一行要拆成「工具 + 结果」两个事件。
        //
        // A106：`--session, -s <id>` 续接（`opencode run --help` 实测：
        // "Session ID to continue, or to create if it does not exist"）。
        // extractResumeToken 从任意行取 sessionID，与 --session 同一个 ID
        // 空间（opencode 的 JSON 流每行都带会话的 sessionID）。
        //
        // `--thinking`：**必须显式加**，否则一条 reasoning 事件都不会发。
        // 它是默认关的开关（`opencode run --help`：`--thinking  Show thinking
        // blocks`），没有传的话映射器里那条 `case 'reasoning'` 永远收不到
        // 事件 —— 这正是「descriptor 声明了 eventCapabilities: ['thinking']、
        // 前端却有思考面板」的根因：清单在撒谎。
        // --thinking 仅控制思考内容展示。当前 CLI 在 -m 的 provider/model#variant 中接收推理档位。
        const args = ['run', '--format', 'json', '--thinking'];
        // OpenCode run --auto still honors explicit provider denials.
        if (ctx.permissionMode === 'bypassPermissions' && !ctx.conversationOnly &&
            (!ctx.allowedTools || !restrictsDangerousTools(ctx.allowedTools))) args.push('--auto');
        if (isOpenCodeFreeModel(ctx.model)) args.push('--print-logs', '--log-level', 'ERROR');
        if (ctx.resumeToken) args.push('--session', ctx.resumeToken);
        if (ctx.model) {
          const variant = nativeEffort('opencode', ctx.reasoningEffort);
          args.push('-m', variant ? ctx.model.split('#')[0] + '#' + variant : ctx.model);
        }
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      ignoreLine: (line: string) =>
        /^(bun install|Checked \d+ installs|Resolved,|Installed \d+ package|\[config-context\])/.test(
          line
        ),
      // 真因（429 / quota / 模型不存在）由常驻 serve 进程写在这里，
      // `run` 子进程退出时 stderr 为空（A206 实测）
      logDir: '~/.local/share/opencode/log/',
      extractResumeToken: (obj) => {
        const o = obj as { sessionID?: unknown };
        return typeof o.sessionID === 'string' ? o.sessionID : null;
      },
      createMapper: () => createOpenCodeMapper(),
    },
    // 本机实测：~/.local/share/opencode 下只有 opencode.db，无 auth.json。
    //
    // 但它并不需要 auth.json —— `opencode auth list` 显示它直接从**环境变量**
    // 读取各 provider 的凭据（DeepSeek / GitHub Copilot / Z.AI / Zhipu /
    // SenseNova 均已就绪）。只认 OPENCODE_API_KEY 会造成「明明能用却报未登录」
    // 的假阴性，所以这里列全它实际会消费的变量名。
    authEnvs: [
      'OPENCODE_API_KEY',
      'DEEPSEEK_API_KEY',
      'ZHIPU_API_KEY',
      'GLM_API_KEY',
      'GITHUB_TOKEN',
      'COPILOT_GITHUB_TOKEN',
      'SENSENOVA_API_KEY',
      'OPENROUTER_API_KEY',
      'GROQ_API_KEY',
      'MISTRAL_API_KEY',
      'DASHSCOPE_API_KEY',
      'KIMI_API_KEY',
      'MOONSHOT_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
    ],
    authFiles: ['.local/share/opencode/auth.json'],
    probeBudgetMs: 6_000,
    extraPaths: ['~/.opencode/bin', '~/.local/bin'],
    shortcutNames: ['OpenCode.lnk'],
    engineCandidates: [
      '{root}\\resources\\opencode-cli.exe',
      '%LOCALAPPDATA%\\Programs\\OpenCode\\resources\\opencode-cli.exe',
      '%ProgramFiles%\\OpenCode\\resources\\opencode-cli.exe',
      '%ProgramFiles(x86)%\\OpenCode\\resources\\opencode-cli.exe',
    ],
    // 逐个真实调用验证过能返回文本的模型（`opencode run -m <id>`）。
    // 只列验证过的：列一个跑不通的，等于把失败甩给用户。
    models: [
      // 2026-11-26 本机 opencode 1.2.14 实测：旧白名单（zai/zhipuai/sensenova）
      // 在这版 CLI 里已不存在，直接导致「选什么都被换成 zai/glm-4.7 → Model
      // not found」。这里只留实测能返回文本的条目：
      'minimax-cn-coding-plan/MiniMax-M3.1-Flash',
      'opencode/deepseek-v4.1-flash-free',
    ],
    defaultModel: 'opencode/deepseek-v4.1-flash-free',
  },

  // ---------- 待接入 ----------
  {
    localHistory: { format: 'dedicated', id: localUuid },
    descriptor: {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      kind: 'sdk',
      family: 'anthropic-claude',
      familyName: 'Claude Code',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'anthropic-console',
      authScopeName: 'Claude Console API 密钥',
      apiKeyOnly: true,
      capabilities: ['chat', 'code', 'write', 'tools'],
      description: 'Anthropic 官方编码 Agent，长文本与代码理解见长',
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      icon: 'claude',
      color: '#993C1D',
      command: 'claude',
      // 原生二进制缺失的问题已于 2026-10-17 修复：
      // 在 claude-code 包目录补装 @anthropic-ai/claude-code-win32-x64（2.1.291）
      // 并重跑 install.cjs，bin/claude.exe 从 500 字节桩变成 253MB 真身。
      // 若日后再遇到同样症状（claude --version 报 native binary not installed），
      // 修复命令：在 node_modules/@anthropic-ai/claude-code 下
      // npm i @anthropic-ai/claude-code-win32-x64@<版本> --no-save && node install.cjs
      installHint: '安装 Claude 运行组件并填写 Claude Console API 密钥',
    },
    /**
     * A156：改走官方 `@anthropic-ai/claude-agent-sdk`（自带平台二进制）。
     *
     * CLI 规格同样保留：A106 的双向 control 协议断言与 A127 的能力标定
     * 都直接读 `def.cli`，它是这两条通道的对照基线，不是死代码。
     */
    sdk: { provider: 'claude' },
    login: {
      command: 'claude', args: ['auth', 'login'],
      checkedAt: '2026-11-29', checkedFrom: '本机 Claude Code 2.1.284 的 auth 子命令帮助',
    },
    cli: {
      bin: 'claude',
      buildArgs: (prompt, ctx) => {
        const bidi = ctx.inputFormat === 'stream-json';
        const args = ['-p', ...(bidi ? [] : [prompt]), '--output-format', 'stream-json', '--verbose'];
        if (bidi) {
          // Keep vendor rules and user allowlists from skipping the Clab permission bridge.
          args.push(...CLAUDE_STDIO_APPROVAL_ARGS);
          // Claude reads files inside the workspace without asking. Send credential files to Clab.
          args.push('--settings', JSON.stringify(CLAUDE_CREDENTIAL_SETTINGS));
        }
        args.push('--permission-mode', claudeApproval(bidi && ctx.permissionMode !== 'plan' ? 'default' : ctx.permissionMode));
        if (ctx.systemPrompt) args.push('--append-system-prompt', ctx.systemPrompt);
        if (ctx.model) args.push('--model', ctx.model);
        const effort = nativeEffort('claude', ctx.reasoningEffort);
        if (effort) args.push('--effort', effort);
        // A106：`-r/--resume <session-id>`（claude --help 实测）。
        // 位置有讲究：必须在 --allowedTools **之前** —— 那是 variadic，
        // 会把后面的参数全当成工具名吃掉。
        if (ctx.resumeToken) args.push('--resume', ctx.resumeToken);
        else if (ctx.chatKind === 'group' && !ctx.groupMember) args.push('--no-session-persistence');
        /* A176：知识库 MCP。双向模式下靠 can_use_tool 放行；非双向靠
           --allowedTools，见下面的追加。 */
        if (ctx.historySearchTool) args.push(...kbMcpArgsFor('claude'));
        if (ctx.clabTools && !ctx.conversationOnly) args.push(...clabMcpArgsFor('claude'));
        if (bidi) {
          // 双向模式下**不能再发** --allowedTools：预授权通过的工具不会触发
          // can_use_tool 控制请求，场景白名单与高危门禁就被绕过了
          // （SDK 路径同理，白名单在回调里判，不预授权）。
          return args;
        }
        // 工具白名单落到 --allowedTools（variadic，必须放在最后，
        // 否则会把后面的参数也当成工具名吃掉）。
        const allow = claudeAllowedTools(ctx.allowedTools);
        // 只白名单非空时才追加：null 表示「不限制」，此时再传 --allowedTools
        // 会把范围意外收窄到只剩知识库。
        if (allow) args.push('--allowedTools', ...allow, ...(ctx.historySearchTool ? KB_MCP_ALLOWED_TOOL_IDS : []), ...(ctx.clabTools && !ctx.conversationOnly ? CLAB_MCP_ALLOWED_TOOL_IDS : []));
        return args;
      },
      parse: 'jsonl',
      mapLine: mapClaudeCodeLine,
      // A106：claude 走双向 control 协议（本机 2.1.291）。
      // stdin/stdout 环路已实测跑通（发用户消息 → init/assistant/result
      // 事件正常回收，只卡未登录）；can_use_tool 的应答形状取自本机
      // claude.exe 内的协议 schema。真实登录态下的端到端仍待补
      // （本机无凭据，见 TASKS A106 的「未实测」清单）。
      bidi: true,
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; subtype?: string; session_id?: unknown };
        return o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string'
          ? o.session_id
          : null;
      },
    },
    credential: {
      keyEnv: ['ANTHROPIC_API_KEY'],
      baseUrlEnv: 'ANTHROPIC_BASE_URL',
      injectEnv: false,
      hint: '可填写 Claude Console API 密钥，或填写同一供应商的 API 密钥与 Anthropic 兼容地址。',
    },
  },
  {
    localHistory: { format: 'hermes', roots: ['.hermes/sessions'] },
    descriptor: {
      id: 'hermes',
      name: 'Hermes',
      kind: 'acp',
      // ACP 走 stdio 本地子进程，不联网、也没有厂商账号 —— region 记 any，
      // 不要因为「它在本地」就写 cn，那会让区域角标凭空多一个。
      family: 'hermes',
      familyName: 'Hermes',
      surface: 'acp',
      region: 'any',
      regionName: '本地运行',
      authScope: 'none',
      authScopeName: '无自有账号',
      // 实测：ACP initialize 时注册了 image_gen / web 插件，
      // session/new 返回了 60+ 个可用模型，能力比最初估计的强
      capabilities: ['chat', 'code', 'write', 'tools', 'image', 'search'],
      description: 'Hermes Agent，通过 ACP 协议接入。自带图像生成与联网检索插件，模型选择丰富',
      eventCapabilities: ['thinking', 'tool', 'usage'],
      icon: 'hermes',
      color: '#5F5E5A',
      command: 'hermes-acp',
      installHint: 'Hermes 通过 ACP（stdio JSON-RPC）接入，需 hermes-acp 可执行文件',
    },
    login: {
      command: 'hermes-acp', args: ['--setup'], ptyRequired: true,
      note: '选择模型服务并按提示授权。',
      checkedAt: '2026-12-27', checkedFrom: 'hermes-acp 0.19.0 --help',
    },
    // Hermes 的 bin 目录不在 PATH 中，需要显式加入搜索
    extraPaths: ['%LOCALAPPDATA%\\hermes\\bin', '~/.hermes/bin', '~/.hermes/hermes-agent/venv/bin', '~/.hermes/hermes-agent/venv/Scripts'],
    authFiles: ['AppData/Local/hermes/auth.json', '.hermes/auth.json'],
  },
  {
    // DSH 正式接入（2026-11-24）：原 comingSoon 占位转正。
    // 启动形态（本机实测，探针 .tmp/probe-dsh-acp.mjs）：
    //   `DeepSeek Harness.exe --expose-internals <cli.js> --profile acp`
    //   env 需 ELECTRON_RUN_AS_NODE=1（exe 当 node 用，否则拉起 GUI）、
    //   剔除 NODE_OPTIONS（继承的 Node 选项会干扰 exe-as-node）。
    // cli.js 在 app.asar 内：路径作为**参数**传给 exe（Electron 自己的 fs
    // 垫片读得到），不是从 asar 里 spawn 二进制 —— 不踩 §19 的 ENOENT 坑。
    localHistory: { format: 'dedicated', id: /^(?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i },
    descriptor: {
      id: 'deepseek-harness',
      name: 'DeepSeek Harness',
      vendor: 'DeepSeek',
      kind: 'acp',
      // 官方走 DeepSeek 账号，自定义 provider 时额度算各家 provider；
      // 模型路由是核心用法，region 不硬塞 cn —— 与 opencode 同一纪律。
      family: 'deepseek-harness',
      familyName: 'DeepSeek Harness',
      surface: 'acp',
      region: 'any',
      regionName: '跟随模型 provider',
      authScope: 'deepseek-account',
      authScopeName: 'DeepSeek 官方账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      description: 'DeepSeek 官方编码 Harness，通过 ACP profile 接入，支持自定义 provider 的模型路由',
      eventCapabilities: ['thinking', 'tool', 'usage'],
      icon: 'deepseek-harness',
      color: '#378ADD',
      command: 'DeepSeek Harness.exe',
      installHint: 'DeepSeek Harness 桌面版（官网安装），通过 ACP（stdio JSON-RPC）接入',
    },
    acp: {
      args: [
        '--expose-internals',
        '{exeDir}\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js',
        '--profile',
        'acp',
      ],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      deleteEnv: ['NODE_OPTIONS'],
    },
    // DSH 的模型切换走 session/set_config_option（["provider","model"] 二元组），
    // 与 hermes 的 set_model 不同：实测（verify:acp-session-timeout S11/S12 +
    // 真机 E2E）不认识的组合会明确报错、认识的组合真生效 —— 不是假控件，
    // 符合 'client' 的准入标准。不设这个字段，菜单永远「模型由 Agent 决定」。
    modelSelection: 'client',
    // 安装目录用户自选（如 E:\AI\DeepSeek Harness），不在 PATH ——
    // 与 ZCode 同一策略：桌面快捷方式反推安装根，再按 exe 名命中。
    engineCandidates: [
      '{root}/DeepSeek Harness.exe',
      '%LOCALAPPDATA%/Programs/DeepSeek Harness/DeepSeek Harness.exe',
      '%LOCALAPPDATA%/DeepSeek Harness/DeepSeek Harness.exe',
      '%ProgramFiles%/DeepSeek Harness/DeepSeek Harness.exe',
    ],
    shortcutNames: ['DeepSeek Harness.lnk'],
    // 自定义 provider 的 apiKeyEnv 由用户在 DSH 的 patch/profile 里自己定，
    // 这里只列实测见过的通用名；官方登录凭据在 DSH 自己的 profile 里。
    authEnvs: ['DEEPSEEK_API_KEY', 'SENSENOVA_API_KEY'],
    authFiles: ['.dsh/settings.yaml.imported', '.dsh/profiles/desktop/cordis.yml'],
  },
  {
    localHistory: { format: 'cursor', roots: ['.cursor/chats', '.cursor/projects'] },
    descriptor: {
      id: 'cursor',
      name: 'Cursor',
      vendor: 'Cursor',
      kind: 'cli',
      // 产品本身是 IDE，我们接的是它的 headless CLI 那一面 —— 所以 surface 记 cli，
      // **不是** ide。这条区分正是 surface 与 kind 分开的理由（见 types.ts 注释）。
      family: 'cursor',
      familyName: 'Cursor',
      surface: 'cli',
      region: 'intl',
      regionName: '国际站',
      authScope: 'cursor',
      authScopeName: 'Cursor 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      description: 'Cursor Agent，与 IDE 同模型同工具，支持 plan 只读模式与 worktree 隔离',
      eventCapabilities: ['thinking', 'tool', 'usage'],
      icon: 'cursor',
      color: '#2C2C2A',
      command: 'cursor-agent',
      // 曾经的 unsupportedReason「仅 GUI，无无头调用方式」是**错的**：
      // Cursor 官方提供独立的 cursor-agent CLI（2025-2026），与 IDE 同模型同工具。
      // 本机 2026-10-18 实测确认可用（见下方 cli.buildArgs 的注释）。
      installHint: '安装 Cursor Agent CLI：在 Cursor 官网下载安装器（会落到 %LOCALAPPDATA%\\cursor-agent）',
    },
    login: {
      command: 'cursor-agent', args: ['login'],
      checkedAt: '2026-12-27', checkedFrom: 'Cursor 2026.12.23 login --help',
    },
    cli: {
      // 二进制名不是 `cursor`。`cursor` 是 **IDE 启动器**（--help 全是开窗口 /
      // diff / 加文件夹，没有 agent 模式），真正的 Agent CLI 叫
      // `cursor-agent`（同目录有别名 `agent`），装在 %LOCALAPPDATA%\cursor-agent。
      // PATH 里两者都有，取错就只是个「能打开 IDE 的按钮」。
      //
      // 短别名 agent 只在 Cursor 专属目录中查找，避免启动其他同名程序。
      bin: 'cursor-agent',
      buildArgs: (prompt, ctx) => {
        // 全部开关来自 2026-10-18 本机 `cursor-agent --help` 实测，
        // 并用一次真实调用验证过 stream-json 的行结构（见 mapLine）。
        const args = ['-p', '--output-format', 'stream-json'];
        // --trust：确认「这个工作目录可以读写」。**不是权限放大** ——
        // 实测不加它，CLI 直接拒绝执行并打印 Workspace Trust Required，
        // 连回复都不给。真正的「不询问就跑」是 -f/--yolo（走 bypassPermissions）。
        // 所以在任何模式下都必须有 trust，否则这个 Agent 等于不可用。
        args.push('--trust');
        // --mode 只有 plan / ask 两个取值，没有 default —— 所以只在 plan 时传。
        // ask 是「问答不落盘」，与我们的 acceptEdits 语义不符，故不映射。
        if (ctx.permissionMode === 'plan') args.push('--mode', 'plan');
        if (ctx.permissionMode === 'bypassPermissions') args.push('-f');
        if (ctx.model) args.push('--model', ctx.model);
        // --workspace 显式给出 cwd：不传时它用进程 cwd，而我们 spawn 的 cwd
        // 已经等于 ctx.cwd，这里重复一次是为了让「会话换了工作目录」也能生效。
        if (ctx.cwd) args.push('--workspace', ctx.cwd);
        // 续接令牌 = 它自己的 session_id（init 行里那个 UUID）
        if (ctx.resumeToken) args.push('--resume', ctx.resumeToken);
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      /**
       * 行结构（2026-10-18 实测，逐字抄自真实输出）：
       *   {"type":"system","subtype":"init","apiKeySource":"login","cwd":"...",
       *    "session_id":"8a5090de-...","model":"Auto","permissionMode":"default"}
       *   {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"OK"}]},
       *    "session_id":"..."}
       *   {"type":"result","subtype":"success","is_error":false,"result":"OK",
       *    "session_id":"...","usage":{"inputTokens":20170,"outputTokens":24}}
       *
       * 事件形状与 stream-json 高度同构，所以按同一形状解析。
       */
      // 与 stream-json 同构：assistant 行给 content blocks（text/thinking/tool_use），
      // user 行给 tool_result。之前只映射了 text，于是工具与思考全丢。
      mapLine: mapClaudeCodeLine,
      extractResumeToken: (obj) => {
        const o = obj as { type?: string; subtype?: string; session_id?: unknown };
        if (o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string') {
          return o.session_id;
        }
        return null;
      },
    },
    // cursor-agent 装在 PATH 之外（%LOCALAPPDATA%\cursor-agent），必须显式加搜索路径
    extraPaths: ['%LOCALAPPDATA%\\cursor-agent', '~/.cursor/bin', '~/.local/share/cursor-agent'],
    authEnvs: ['CURSOR_API_KEY'],
    // 登录态在 ~/.cursor 下（实测 apiKeySource="login" 时该目录有这两个文件）
    authFiles: ['.cursor/agent-cli-state.json', '.cursor/cli-config.json'],
  },
  {
    localHistory: { format: 'dedicated', id: localUuid },
    descriptor: {
      id: 'qoder',
      name: 'Qoder',
      vendor: 'Alibaba',
      kind: 'cli',
      // 依据：`~/.qoder/.qoder-app-status.json` → product="qoder"、已登录、头像在 qoder.com。
      // 阿里云官方文章：Qoder 与 **Qoder CN** 是两个产品系列，账号 / Credits / 模型 /
      // 部署全独立、不互通（R1）—— 所以 CN 是下面那条独立条目 `qoder-cn`，
      // 绝不合并在这一条里，也绝不能把本条的 id 改名叫 qoder。
      family: 'qoder',
      familyName: 'Qoder',
      surface: 'cli',
      region: 'intl',
      regionName: '国际版',
      authScope: 'qoder.com',
      authScopeName: 'Qoder 账号',
      capabilities: ['chat', 'code', 'write', 'tools', ...nativeMedia.qoder],
      // A76 之后事件粒度变了：SDK 通道能给出 thinking / tool / usage，
      // 文本通道给不出。这里按**能力上限**标（名册用它判断要不要画折叠条），
      // 实际走 CLI 回退时前端收到的事件自然更少，不会画出空卡片。
      // A163 改 jsonl 之后：`assistant.message.content[]` 里的 thinking /
      // tool_use 与 `result.usage` 都能映射出来了（本机 1.1.78 实测有
      // thinking 与 text 两类块），所以这里从 `[]` 改成实际能给的三类。
      // 仍**不**标 'search'：qoder 的 WebSearch 结果只出现在 tool 事件里，
      // 没有独立的 search 事件。
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description: '通过本机 Qoder CLI 聊天。授权后可由 Clab 后台启动。',
      icon: 'qoder',
      color: '#444441',
      command: 'qodercli',
      installHint: '安装官方 Qoder CLI，然后在 Clab 重新探测并授权。',
    },
    cli: {
      // 二进制名不是 `qoder`。`qoder` 是 **IDE 启动器**（bin\\qoder.cmd →
      // ~/.qoder/entry/qoder.cmd → qoder-dispatcher.ps1，只负责拉起 GUI），
      // 真正的 Agent CLI 是 `qodercli`，装在 %USERPROFILE%\.qoder\bin\qodercli。
      // 2026-10-19 本机实测：`qodercli -p "..."` 直接返回文本，退出码 0。
      //
      // A210 别名决策：2026-11-12 调研说命令名随版本变（国际 `qodercli`→`qoder`，
      // CN `qoderclicn`→`qodercn`），但**这里刻意不把 `qoder` 加进别名数组**。
      // 上面那行本机实测写得很清楚：`qoder` 是 IDE 启动器。findExecutable()
      // 按 PATH 顺序取第一个命中的，加进去就会在「同时装了 IDE 与 CLI」的
      // 机器上命中 IDE，探测看似通过、发消息却只是打开一个窗口 ——
      // 正是 A105/A119 已经付出过代价的那类误判。
      // 解除条件：在**新版 CLI 真机**上确认 `qoder -p` 返回的是 agent 结果
      // 而不是启动 GUI，且 `qoder --help` 里没有 IDE 子命令，再补进数组。
      bin: 'qodercli',
      // 模型清单：`qodercli --list-models`（只列当前账号可路由的）。
      // ⚠️ 自定义模型那行是 `显示名 (provider-id…)`，**括号里那串不是 -m 的取值**：
      //    实测 `-m qoder-custom-efc0bc4d-…` → "Model ... is not available right now;
      //    using \"qfmodel\" instead."（被静默换掉），而 `-m sensenova-6.8-flash-lite`
      //    正常返回。所以 modelCatalog 取的是括号前的名字（A58）。
      buildArgs: makeQoderCliArgs('qoder'),
      /* A163：从 `parse: 'text'` 改成 `'jsonl'`。
       *
       * 起因是用户实测：第一轮让它装 Agent Mail CLI 失败，点「再次尝试」后
       * 它说「这一轮对话里我没有先前尝试的记录」；批准权限时又说「这条消息
       * 之前没有待批准的计划或变更」。**每轮都是全新进程，零上下文。**
       *
       * 根因不是模型记性差：本条目既没有 `extractResumeToken`，`qoderCliArgs`
       * 也从不传续接参数。而 qodercli 1.1.78 的 `--help` 明确有
       * `-c/--continue`、`-r/--resume [id]`、`--session-id`、`--list-sessions`。
       * 不用 `-c`：那是「最近一个会话」，多会话并发时会串到别人的对话上
       * （与 A142 同一类缺陷）。用 `-r <本会话的 id>`，归属明确。
       */
      parse: 'jsonl',
      createMapper: createQoderMapper,
      extractResumeToken: qoderResumeToken,
      // 不设 timeoutMs 覆盖：走通用口径（6 小时总时长兜底 + 15 分钟静默看门狗）。
      // 持续有输出（含 --include-partial-messages 的流式增量）就不会被固定
      // 时长打断；长时间没有任何输出才判卡住。
    },
    // 只走 CLI 通道。曾经这里有 `sdk: { flavor: 'qoder-intl' }`（A76），
    // 2026-10-30 因授权依据不足移除，理由见上面 `SdkSpec` 那段注释。
    // qodercli 装在 PATH 之外，必须显式加搜索目录（目录名与可执行名同名）
    extraPaths: ['%USERPROFILE%\\.qoder\\bin\\qodercli', '%USERPROFILE%\\.qoder\\bin', '~/.qoder-cli/bin'],
    probeBudgetMs: 8_000,
    authEnvs: ['QODER_PERSONAL_ACCESS_TOKEN'],
    login: {
      command: 'qodercli',
      args: ['login'],
      note: '按 Qoder 的提示完成一次 CLI 授权。之后可以直接在 Clab 发消息。',
      checkedAt: '2026-11-28',
      checkedFrom: 'Qoder CLI 1.1.84 login --help 与 Qoder 官方认证文档',
    },
    // 登录文件是线索。文件缺失时由 Qoder CLI 检查自己的授权。
    authFiles: ['.qoder/.auth/user'],
  },
  {
    /**
     * Qoder 国内版（qoder.cn）。
     *
     * ## 为什么它是独立条目
     *
     * 阿里官方口径：Qoder 与 Qoder CN 是**两个产品系列**，账号 / Credits /
     * 模型 / 部署全独立、不互通。本机 `~/.qoder-cn/.qoder-app-status.json`
     * 实测 `product="qodercn"`、未登录。一个子进程只能持一份凭据，合并成一条
     * 就是「切了等于没切」的假控件。
     *
     * qoderclicn 1.2.6 在隔离配置下验证过参数解析，账号、配置和历史独立。
     * https://docs.qoder.cn/cli/cli-reference
     */
    localHistory: { format: 'dedicated', id: localUuid },
    descriptor: {
      id: 'qoder-cn',
      name: 'Qoder CN',
      vendor: 'Alibaba',
      kind: 'cli',
      family: 'qoder',
      familyName: 'Qoder',
      surface: 'cli',
      region: 'cn',
      regionName: '国内版',
      authScope: 'qoder.cn',
      authScopeName: 'Qoder CN 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description:
        '通过本机 Qoder CN CLI 聊天，使用独立的国内账号和积分。',
      // 与国际版同一个品牌，复用同一套 logo 资源（不另画一个不存在的图形）
      icon: 'qoder',
      color: '#444441',
      command: 'qoderclicn',
      installHint: '安装官方 Qoder CN CLI，然后在 Clab 重新探测并使用国内账号授权。',
    },
    login: {
      command: 'qoderclicn', args: ['login'],
      note: '使用 Qoder 国内账号完成授权。',
      checkedAt: '2026-12-27', checkedFrom: 'Qoder CN 1.2.6 login --help',
    },
    cli: {
      // CN 版 CLI 的可执行名是 `qoderclicn`（npm 包 @qodercn-ai/qoderclicn
      // 的 bin 名，2026-10-22 查包元数据确认）。参数形态与国际版同构 ——
      // 所以直接复用同一个 buildArgs，不复制一份会漂的代码。
      // A210：与国际版同理，调研提到的新名 `qodercn` 未加进别名数组 ——
      // 它同样可能是 CN 版 IDE 启动器，未经真机 `-p` 验证不写死。
      bin: 'qoderclicn',
      buildArgs: makeQoderCliArgs('qoder-cn'),
      // 复用流式解析，续接令牌仍属于当前发行版的账号。
      parse: 'jsonl',
      createMapper: createQoderMapper,
      extractResumeToken: qoderResumeToken,
      // 与国际版同口径：走默认 6 小时总墙钟兜底 + 15 分钟静默看门狗。
    },
    // 只走 CLI 通道（理由同国际版，见 `SdkSpec` 那段注释）。
    probeBudgetMs: 8_000,
    // 两个候选目录都搜：`~/.qoder-cn/bin/qoderclicn`（与 `~/.qoder/bin/qodercli`
    // 同构）以及 `~/.qoder-cn/bin`。哪个都不在就是没装，不做更多猜测。
    extraPaths: ['%USERPROFILE%\\.qoder-cn\\bin', '%USERPROFILE%\\.qoder-cn\\bin\\qoderclicn'],
    // 登录态位置按国际版同构推断（未实测）。探测只看「文件在不在」，
    // 猜错的表现是「显示未登录」而不是「假装已登录」—— 方向是安全的。
    authFiles: ['.qoder-cn/.auth/user'],
  },
  {
    descriptor: {
      id: 'doubao',
      name: '豆包',
      vendor: 'ByteDance',
      kind: 'http',
      // 端点是 ark.cn-beijing.volces.com → 火山方舟（Volcengine Ark），
      // 账号是火山引擎账号。familyName 用平台官方名「火山方舟」而不是「豆包」：
      // 豆包是模型品牌，方舟才是我们实际接的那个开放平台。
      family: 'volcengine-ark',
      familyName: '火山方舟',
      surface: 'http',
      region: 'cn',
      regionName: '中国站',
      authScope: 'volcengine',
      authScopeName: '火山引擎账号',
      // ⚠️ 只能标 chat / write。HTTP 路径没有工具调用循环，标了 code / tools
      //    就是谎称能读写文件、能跑命令（详见 adapters/http.ts 的顶部说明）。
      capabilities: ['chat', 'write'],
      // 空数组 ≠ 没写。`undefined` 是「后端没声明，界面按未知处理」，
      // `[]` 是「确实一条过程能力都没有，界面把它们全部标成不支持」。
      // http 类只有一问一答，过程区永远是空的 —— 必须说清是「没有」而不是
      // 「我们没接」，否则用户会一直等一张不会出现的工具卡。
      eventCapabilities: [],
      description: '字节豆包大模型，经火山方舟 API 接入。一问一答，不读写本地文件',
      icon: 'doubao',
      color: '#B0479E',
      command: '火山方舟 API',
      // 模型名这一栏容易踩坑：方舟的「模型」既可以是模型名，也可以是你在
      // 控制台创建的**推理接入点 ID**（ep-xxxx）。用接入点才能带上你自己
      // 调的并发与计费配置，所以优先引导用户填 ep-。
      installHint: '配置火山方舟 API 密钥后刷新模型，选择当前账号的对话模型。',
    },
    http: {
      dialect: 'openai',
      url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
      host: 'ark.cn-beijing.volces.com',
    },
    authEnvs: ['ARK_API_KEY', 'DOUBAO_API_KEY'],
    backendHosts: ['ark.cn-beijing.volces.com'],
    // A30：后端实测可达（无 Key 时 401），所以只要在设置页填上 Key 就能直接用
    credential: {
      keyEnv: ['ARK_API_KEY', 'DOUBAO_API_KEY'],
      // A105：同 Kimi —— 豆包桌面 App 的登录态与方舟 API Key 是两套东西，
      // 用户装了 App、登了号，看到「未登录」只会更困惑。
      hint: '在火山方舟控制台创建 API 密钥，配置后刷新模型。豆包桌面 App 的登录状态不通用。',
    },
  },
  {
    localHistory: { format: 'dedicated', id: /^sess[a-z0-9_-]{8,100}$/i },
    descriptor: {
      id: 'zcode',
      name: 'ZCode',
      vendor: '智谱 (Z.AI)',
      kind: 'cli',
      // 一个条目、两种账号：登录时选 Z.ai（国际，美元计价）或 BigModel（国内，人民币）。
      // 配置里不写明连的是哪个，所以 region 记 any 而不是猜一个；
      // 界面上要如实显示「当前连的是哪个（读得到就读，读不到说读不到）」。
      family: 'zhipu-glm',
      familyName: '智谱 GLM',
      surface: 'cli',
      region: 'any',
      regionName: '登录时选择',
      authScope: 'bigmodel-or-zai',
      authScopeName: 'BigModel 或 Z.ai 账号',
      capabilities: ['chat', 'code', 'tools'],
      description: '智谱 GLM 的官方 CLI，支持流式回复',
      eventCapabilities: ['thinking', 'tool', 'tool_output', 'usage'],
      icon: 'zcode',
      color: '#534AB7',
      command: 'zcode',
      installHint:
        '安装 ZCode 桌面版后可使用它的本机配置，或到 Clab 设置 → API 服务商绑定共享服务。',
    },
    login: {
      command: 'zcode', args: ['login'],
      note: '选择 Z.AI 或 BigModel，再到浏览器授权。',
      checkedAt: '2026-12-27', checkedFrom: 'ZCode 桌面版内置引擎 0.18.4 --help',
    },
    cli: {
      bin: 'zcode',
      // A105：引擎是 `zcode.cjs`（Node 脚本），没有任何可执行扩展名 ——
      // 不加这项，findExecutable 按 PATHEXT 找不到它，装好的桌面版也会
      // 被报成「PATH 中未找到命令 zcode」。
      binExts: ['.cjs'],
      buildArgs: (prompt, ctx) => zcodeArgs(prompt, ctx, ['--output-format', 'stream-json']),
      parse: 'jsonl',
      legacyOutput: version => {
        // 0.17.1 是确认过 stream-json 事件格式的最低版本。
        const match = version.match(/^0\.(\d+)\.(\d+)/);
        if (!match) return;
        const minor = Number(match[1]);
        const patch = Number(match[2]);
        if (minor < 17 || (minor === 17 && patch < 1)) {
          return { parse: 'json-object', buildArgs: (prompt, ctx) => zcodeArgs(prompt, ctx, ['--json']) };
        }
      },
      extractResumeToken: obj => {
        // 每条信封都带 sessionId；首条事件就记下令牌，中途停止或超时后
        // 下一轮仍能用 --resume 接回同一条原生会话。
        const line = obj as { sessionId?: unknown } | null;
        return typeof line?.sessionId === 'string' && line.sessionId ? line.sessionId : null;
      },
      createMapper: createZCodeMapper,
      // stdout 的非 JSON 行是 CLI 诊断，避免混进正文。
      ignoreLine: () => true,
      // 这几个错误重试一万次也不会好，直接fail fast
      fatalStderrPattern: /ZCODE_RUNTIME_MODEL_UNAVAILABLE|Unknown option|Unknown command|MODEL_UNAVAILABLE/i,
    },
    // 凭据不在环境变量里：zcode login（OAuth）或 ~/.zcode/cli/config.json 的
    // provider.options.apiKey。探测阶段只看配置文件在不在。
    authFiles: ['.zcode/v2/credentials.json', '.zcode/cli/config.json'],
    // The bundled JS engine took over four seconds just to return --version on Windows.
    probeBudgetMs: 12_000,
    // A105：ZCode **只通过桌面版分发**，官方设计就是引擎不进 PATH。
    // 安装目录由用户自选（常见装在 `D:\Apps\ZCode`，默认在
    // `%LOCALAPPDATA%\Programs\ZCode`），没有任何环境变量记录它 ——
    // 所以两条路一起走：默认安装位置猜一遍，再从开始菜单 / 桌面的
    // `ZCode.lnk` 反推真实安装根（`{root}` 会被替换成那个根）。
    // 两条都不中才判未安装。
    engineCandidates: [
      '{root}\\resources\\glm\\zcode.cjs',
      '%LOCALAPPDATA%\\Programs\\ZCode\\resources\\glm\\zcode.cjs',
      '%LOCALAPPDATA%\\ZCode\\resources\\glm\\zcode.cjs',
      '%ProgramFiles%\\ZCode\\resources\\glm\\zcode.cjs',
      '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      '~/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    ],
    shortcutNames: ['ZCode.lnk'],
    extraPaths: [],
  },
  {
    descriptor: {
      id: 'kimicode',
      name: 'Kimi',
      vendor: 'Moonshot',
      kind: 'http',
      // 这是**开放平台**（api.moonshot.cn）那条链路，与下面的 kimicli（Kimi Code）
      // **不是重复**：Kimi 官方 FAQ 明确「开放平台 API Key 与 Kimi Code Key 不通用」，
      // 账号体系不同 → 按 R1 必须是两条（一个子进程只能持一份凭据）。
      // region 口径跟官方帮助中心走：中国站 platform.kimi.com / 国际站 platform.kimi.ai。
      family: 'kimi',
      familyName: 'Kimi',
      surface: 'http',
      region: 'cn',
      regionName: '中国站',
      authScope: 'kimi-open-platform',
      authScopeName: 'Kimi 开放平台 API 密钥',
      // 同上：没有工具循环，不标 code / tools。
      capabilities: ['chat', 'write'],
      // 理由同 doubao：`[]` 表示「确实没有过程能力」，不是「没声明」
      eventCapabilities: [],
      description: '月之暗面 Kimi，经 Moonshot API 接入。一问一答，不读写本地文件',
      icon: 'kimicode',
      color: '#26215C',
      command: 'Moonshot API',
      installHint: '配置 Moonshot 开放平台 API 密钥后刷新模型，选择当前账号的对话模型。',
    },
    http: {
      dialect: 'openai',
      url: 'https://api.moonshot.cn/v1/chat/completions',
      host: 'api.moonshot.cn',
    },
    authEnvs: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
    backendHosts: ['api.moonshot.cn'],
    credential: {
      keyEnv: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
      // A105：用户在本机 Kimi 桌面 App / Kimi Code CLI 里登录过，名册这一条
      // 仍显示未登录 —— 官方 FAQ 明确「开放平台 API Key 与 Kimi Code Key 不
      // 通用」，桌面 App 的登录态更不是 Key。不写这一句，用户会反复去登录
      // 一个本来就登录着的 App，然后认定应用坏了。
      hint: 'Moonshot 开放平台申请 API 密钥（账户状态需正常）；注意与 Kimi 桌面 App / Kimi Code CLI 的登录态不通用',
    },
  },

  // ---------- A65：本机已装 / 已能无头调用的三个 CLI ----------
  {
    localHistory: { format: 'dedicated', id: localUuid },
    descriptor: {
      id: 'pi',
      name: 'Pi',
      vendor: 'Earendil Works',
      kind: 'cli',
      // 没有自有账号：`~/.pi/agent/models-store.json` 里只有 deepseek，
      // 额度算在 provider 头上 → region 记 any。
      family: 'pi',
      familyName: 'Pi',
      surface: 'cli',
      region: 'any',
      regionName: '跟随模型 provider',
      authScope: 'none',
      authScopeName: '无自有账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      description:
        '极简终端编码 Agent（pi），自带 read/bash/edit/write 工具与多 provider 路由，输出事件流结构清晰',
      icon: 'pi',
      color: '#3F3F46',
      command: 'pi',
      installHint:
        'npm i -g @earendil-works/pi-coding-agent，然后在交互模式用 /login 或设置 provider 的 API 密钥（如 DEEPSEEK_API_KEY）',
    },
    login: {
      command: 'pi', args: ['--no-session'], ptyRequired: true,
      note: '启动后点「选择服务商」，再选择账号。',
      checkedAt: '2026-12-27', checkedFrom: 'Pi 1.11.0 --help 和交互登录菜单',
    },
    // P5：实测 `pi --version` 冷启动 2992ms（热态 1974ms），默认 3s 预算
    // 卡边缘——放宽到 10s，让这个能用的 Agent 不再被误标「存在异常」。
    // 2026-11-21 实活复测：探测全链 7487ms（.cmd shim → node 冷启动），
    // 开机期十余个 agent 并行探测抢磁盘时 10s 仍会破——放宽到 15s。
    probeBudgetMs: 15000,
    cli: {
      bin: 'pi',
      buildArgs: (prompt, ctx) => {
        // Only RPC keeps stdin open. Both modes use the same tool limits,
        // provider, session and model arguments.
        const rpc = ctx.inputFormat === 'pi-rpc';
        const args = rpc ? ['--mode', 'rpc'] : ['-p', '--mode', 'json'];
        if (ctx.permissionMode === 'plan' || ctx.permissionMode === 'acceptEdits' ||
            ctx.conversationOnly || ctx.allowedTools?.length === 0) {
          // Pi's --tools alone retains MCP servers. Disable discovery and
          // project extensions too. Explicit provider-only extensions still load.
          args.push('--no-mcp', '--no-extensions', '--no-approve');
          if (ctx.conversationOnly || ctx.allowedTools?.length === 0) args.push('--no-tools');
          else args.push('--tools', ctx.permissionMode === 'plan'
            ? 'read,grep,find,ls' : 'read,grep,find,ls,edit,write');
        }
        // 续接：session 头里的 id 就是它自己的项目会话 id，
        // `--session-id` 的语义是「用这个 id，没有就新建」—— 幂等，正好适合我们。
        if (ctx.resumeToken) args.push('--session-id', ctx.resumeToken);
        else if (ctx.chatKind === 'group' && !ctx.groupMember) args.push('--no-session');
        if (ctx.piProviderRuntime && ctx.model) {
          args.push('--extension', ctx.piProviderRuntime.extensionPath, '--provider', ctx.piProviderRuntime.providerId);
        }
        if (ctx.model) args.push('--model', ctx.model);
        // 思考强度：pi 有 7 档（off…max），但只有取值合法时才传 ——
        // 传错值 pi 不报错、直接按默认跑，等于静默失效。
        if (ctx.reasoningEffort && PI_THINKING_LEVELS.includes(ctx.reasoningEffort)) {
          args.push('--thinking', ctx.reasoningEffort);
        }
        // 共享技能库：pi 原生支持 --skill <dir>（可重复，直接指向共享库），
        // 不往用户 ~/.pi 目录复制任何文件。纯净模式不挂载。
        if (!ctx.pureMode && !ctx.textOnlyRequest) args.push(...skillArgsFor('pi'));
        if (!rpc) args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      mapLine: mapPiLine,
      // 2026-11-21：Pi 的三层静默叠加（tool_execution_start→end 之间零输出、
      // 第三方网关可能非流式、请求级失败塞消息体不吐 stderr）——静默单独放宽
      // 到 20 分钟，其余 CLI 仍吃全局 15 分钟默认。
      idleTimeoutMs: 20 * 60 * 1000,
      extractResumeToken: obj => {
        const o = obj as { type?: string; id?: unknown; command?: string; data?: { sessionId?: unknown } };
        if (o.type === 'response' && o.command === 'get_state' && o.id === 'state' &&
            typeof o.data?.sessionId === 'string') return o.data.sessionId;
        return o.type === 'session' && typeof o.id === 'string' ? o.id : null;
      },
    },
    // pi 由 Hermes 自带的 node 前缀安装（%LOCALAPPDATA%\hermes\node），
    // 打包后的应用 PATH 可能拿不到它，显式加一条搜索目录。
    extraPaths: ['%LOCALAPPDATA%\\hermes\\node'],
    // 各家 provider 的 Key（pi 官方 providers 文档逐条列出，不是猜的）
    authEnvs: [
      'DEEPSEEK_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'XAI_API_KEY',
      'OPENROUTER_API_KEY',
      'GROQ_API_KEY',
      'MISTRAL_API_KEY',
      'NVIDIA_API_KEY',
      'AI_GATEWAY_API_KEY',
    ],
    // /login 会把 Key 存进 auth.json。⚠️ 该文件在「从没登录过」时也可能存在
    // （内容为 `{}`）—— 只能判「有没有这个文件」，判不了内容，属已知的弱信号。
    authFiles: ['.pi/agent/auth.json'],
  },
  {
    localHistory: { format: 'dedicated', id: localUuid },
    descriptor: {
      id: 'antigravity',
      name: 'Antigravity CLI',
      vendor: 'Google',
      kind: 'acp',
      family: 'google',
      familyName: 'Google',
      surface: 'acp',
      region: 'intl',
      regionName: '国际站',
      authScope: 'google',
      authScopeName: 'Google 账号',
      capabilities: ['chat', 'code', 'write', 'tools', ...nativeMedia.antigravity],
      eventCapabilities: ['thinking', 'tool', 'tool_output', 'usage', 'permission'],
      description: '通过 Google 官方 ACP 接入 Antigravity。支持流式对话、工具审批和会话续接。',
      icon: 'antigravity',
      color: '#4285F4',
      command: 'agy',
      installHint: '在 Clab 下载 Antigravity 运行组件，或安装支持 ACP 的 Google Antigravity CLI（1.5.0 及以上）。',
    },
    acp: {
      args: ['acp'],
      managedComponent: 'antigravity',
      probeSession: true,
      resumeSessions: true,
      sessionOptions: {
        model: 'model',
        reasoning: 'thought_level',
        defaultReasoning: 'medium',
        mode: 'mode',
        modes: { default: 'default', acceptEdits: 'accept-edits', plan: 'plan' },
      },
    },
    login: {
      command: 'agy',
      args: ['acp', '--login'],
      note: '打开终端中的 Google 登录地址，再把 Google 页面显示的授权码粘贴回来。',
      checkedAt: '2026-11-27',
      checkedFrom: 'Google ACP 文档与 Windows Antigravity CLI 1.5.18 acp --help',
    },
    modelSelection: 'client',
    defaultModel: 'gemini-4-neon',
    extraPaths: ['%LOCALAPPDATA%\\agy\\bin', '~/.local/bin'],
  },
  {
    localHistory: { format: 'kimi', roots: ['.kimi/sessions', '.kimi-code/sessions'] },
    descriptor: {
      id: 'kimicli',
      name: 'Kimi Code CLI',
      vendor: 'Moonshot',
      kind: 'cli',
      // 与 kimicode 同族、**不同账号**：这条走 Kimi Code 账号（`~/.kimi-code/config.toml`），
      // 区域读 `~/.kimi-code/region` = "mainland-cn"（官方 `kimi login --region` 两档：
      // "mainland-cn" 对应 kimi.com、"global" 对应 kimi.ai）。
      // 将来要做国际站那条，用 `KIMI_CODE_HOME` 隔离 + `login --region global`，
      // 而不是给这一条加区域下拉。
      family: 'kimi',
      familyName: 'Kimi',
      surface: 'cli',
      region: 'cn',
      regionName: '中国站',
      authScope: 'kimi-code-cn',
      authScopeName: 'Kimi Code 账号',
      capabilities: ['chat', 'code', 'write', 'tools', 'search'],
      eventCapabilities: ['tool'],
      description:
        '月之暗面官方终端编码 Agent（kimi），可读写文件、执行命令、联网检索；与 HTTP 版 Kimi 是两条独立链路',
      // 复用品牌 logo（与 HTTP 版同一个 Kimi 标记）
      icon: 'kimicode',
      color: '#1783FF',
      command: 'kimi',
      installHint:
        'irm https://code.kimi.com/kimi-code/install.ps1 | iex（落到 %USERPROFILE%\\.kimi-code\\bin），然后 kimi login 完成登录',
    },
    login: {
      command: 'kimi', args: ['login'],
      note: '在 Kimi Code 授权页确认设备码。',
      checkedAt: '2026-12-27', checkedFrom: 'Kimi Code CLI 2.11.0 login --help',
    },
    cli: {
      bin: 'kimi',
      buildArgs: (prompt, ctx) => {
        // 依据：官方 reference（kimi 命令）+ 本机 2.3.0 `kimi --help` 实测。
        const args = ['-p', prompt, '--output-format', 'stream-json'];
        if (ctx.model) args.push('-m', ctx.model);
        // 续接：--session <id>。⚠️ 与 --continue 互斥，别两个都传。
        if (ctx.resumeToken) args.push('--session', ctx.resumeToken);
        // 权限：`-p` **不能**与 --plan / --yolo / --auto 组合（官方 flag 冲突规则），
        // 非交互模式固定按 auto 权限跑。所以这里一个权限参数都不传 ——
        // 传了 CLI 会直接拒绝启动，那是更糟的「假保障」。
        return args;
      },
      parse: 'jsonl',
      mapLine: mapKimiLine,
      extractResumeToken: obj => {
        const o = obj as { session_id?: unknown; sessionId?: unknown; session?: { id?: unknown } };
        const id = o.session_id ?? o.sessionId ?? o.session?.id;
        return typeof id === 'string' ? id : null;
      },
      // 未登录时的真实 stderr（本机实测）：
      //   No model configured. Run `kimi` and use /login to sign in, then retry
      // 重试一万次也不会好，直接 fail fast。
      fatalStderrPattern: /No model configured|use \/login to sign in/i,
    },
    // 装在 PATH 之外（官方安装器落到 ~/.kimi-code/bin），必须显式加搜索目录
    extraPaths: ['%USERPROFILE%\\.kimi-code\\bin'],
    // 登录态：kimi login（device-code）写入 ~/.kimi-code/credentials/kimi-code.json。
    //
    // 2026-11 修正：之前看的是 `config.toml` —— 那是配置，不是凭据。
    // 本机实测：config.toml 在未登录/过期后仍可能存在，而真正的凭据文件
    // 带 `expires_at` 与 `refresh_token`，能直接判断「已过期」。
    authFiles: ['.kimi-code/credentials/kimi-code.json'],
  },
  {
    descriptor: {
      id: 'trae',
      name: 'Trae',
      vendor: 'ByteDance',
      kind: 'cli',
      // Trae 有国内版（trae.com.cn）与国际版（trae.ai），模型池不同。目前能核到的
      // 官方 CLI 文档只有国内站 docs.trae.cn，所以先按 cn 记一条。
      // 若日后确认两版共用同一账号体系，也不要合成一条（一个子进程只能持一份
      // 凭据）—— 与 qoder / kimicode 的处理一致：同族不同账号 = 两条目。
      family: 'trae',
      familyName: 'Trae',
      surface: 'cli',
      region: 'cn',
      regionName: '国内站',
      authScope: 'trae',
      authScopeName: 'Trae 账号',
      capabilities: ['chat', 'code', 'write', 'tools', 'search'],
      eventCapabilities: ['tool', 'usage'],
      description:
        '字节 Trae 的官方终端 Agent（traecli），支持非交互 exec、JSONL 事件流与沙箱权限；与 IDE 共用同一账号',
      // A104：接上官方 logo（src/assets/agent-logos/trae.svg，取自 asvg.app，
      // 与 trae.com.cn 的 favicon 同色 #32F08C）。
      // 原先这里留空走「首字母色块」，注释写的是「没有官方 logo 素材」——
      // 那个理由现在已经不成立，素材已落地，故连同注释一起替换。
      icon: 'trae',
      command: 'traecli',
      installHint:
        'TraeCode CLI（traecli）由 Trae 官方分发，需企业版旗舰套餐；安装方式见 docs.trae.cn，装完运行 traecli login。注意：装了 Trae IDE 不等于装了它 —— IDE 附带的 `trae-cn` 只是 IDE 启动器，不能当 Agent 用',
    },
    cli: {
      /**
       * A119：**只列 `traecli`**，不再列 `trae-cn`。
       *
       * A105 曾经把 `trae-cn` 也列进来，理由是「国内版装出来就叫这个，
       * 只写文档名会把装好的用户判成未安装」。那个判断错了 ——
       * `trae-cn` 是 **Trae IDE 自带的 VS Code 官方垫片**，不是 agent CLI：
       *
       *   C:\Apps\Trae CN\bin\trae-cn.cmd
       *     @echo off
       *     set ELECTRON_RUN_AS_NODE=1
       *     "%~dp0..\Trae CN.exe" "%~dp0..\resources\app\out\cli.js" %*
       *
       * `resources/app/out/cli.js` 就是 VS Code 的 `code` 命令，只认
       * version / status / tunnel / serve-web / install-extension /
       * locate-extension / open-url —— **没有 `exec`**；它的参数语义是
       * 「要打开的路径」（`--help` 第一行就是
       * `Usage: trae-cn.exe [options] [paths...]`）。
       *
       * 于是 `trae-cn exec --json --skip-git-repo-check -C <dir> "hi"`
       * 不报错，而是把 `exec` 当成文件夹路径 **拉起 IDE 窗口**：
       * 子进程变成 GUI，stdout 永不产出，界面一直转圈到 8 分钟超时。
       * 用户看到的现象是「跟 Trae 对话会弹出 Trae 自己的应用」。
       *
       * 顺带纠正 A105 的另一处误判：`trae-cn --version` 返回的 `1.107.1`
       * 是 **Trae CN IDE 的版本**，不是 traecli 的。拿它当「CLI 已装好」
       * 的证据，等于用 IDE 的版本号证明 CLI 存在。
       *
       * 真正的 `traecli` 由 Trae 官方单独分发（企业版旗舰套餐），本机
       * 没有安装（`~/.trae` / `~/.trae-cn` 都是 IDE 配置目录，不含 CLI）。
       * 所以这条现在会如实显示「未安装」并给出安装指引 —— 比假装就绪、
       * 一调用就弹窗好得多。
       *
       * 另加一道保险：probe.ts 的 `isIdeLauncher()` 会在探测阶段拦住
       * 「ELECTRON_RUN_AS_NODE + resources/app/out/cli.js」这种 IDE 启动器
       * 形态，即便日后又有人把某个 IDE 的垫片名写进 bin，也接不进来。
       */
      bin: ['traecli'],
      /**
       * ⚠️ **没有任何一条是实跑验证过的** —— 本机没有 `traecli`，
       * 上面列的事件结构全部来自官方文档，不是实测。
       * （A105 曾写「本机装有 Trae CN、`--version` 返回 1.107.1」，
       *  那个结论在 A119 被推翻：返回版本号的是 IDE，不是 CLI。）
       *
       * 依据：docs.trae.cn/cli_command-line-parameters
       * （2026-10-22 实读），逐条对应：
       *   `traecli exec [选项] [PROMPT]`  非交互运行
       *   `--json`                        事件以 JSONL 流式打到 stdout
       *   `-C/--cd <DIR>`                 工作根目录
       *   `-m/--model <MODEL>`            指定模型
       *   `-s/--sandbox <MODE>`           read-only / workspace-write / danger-full-access
       *   `--permission-mode <MODE>`      default / auto / bypass_permissions
       *   `-y/--yolo`                     跳过全部确认且不沙箱（危险）
       *   `--skip-git-repo-check`         允许在非 git 仓库里跑
       * 装好之后第一件事：跑 `traecli exec --json "say hi"` 看真实事件结构，
       * 再回来核对 createMapper 是否对得上。
       * 别用 `trae-cn` 试 —— 那是 IDE 的垫片，只会弹窗口（见上面的 bin 注释）。
       */
      buildArgs: (prompt, ctx) => {
        const args = ['exec', '--json', '--skip-git-repo-check'];
        if (ctx.cwd) args.push('-C', ctx.cwd);
        if (ctx.model) args.push('-m', ctx.model);
        // 权限模式 → 沙箱 / 审批策略。
        // 「只读」必须真的只读（P4-5 的教训：不落地的权限承诺是假保障），
        // 所以 plan 走 read-only 沙箱，而不是只改一句提示文案。
        if (ctx.permissionMode === 'plan') args.push('-s', 'read-only');
        else if (ctx.permissionMode === 'bypassPermissions') args.push('-y');
        else if (ctx.permissionMode === 'acceptEdits') args.push('--permission-mode', 'auto');
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      // 事件结构按同族（Codex 系）处理，理由见 createCodexLineageMapper 的文件头。
      // 与 codex 的差别：`--resume` 只写在**交互模式**的选项表里，exec 没有续接参数，
      // 所以这里不实现 extractResumeToken —— 多轮上下文由本应用自己带的历史消息负责。
      createMapper: () => createCodexLineageMapper('Trae'),
    },
  },
  // ---------- 2026-12 补齐：对齐 OPC 生态调研中已确证的国产/国际 Agent ----------
  {
    localHistory: { openCodeStore: 'deveco', roots: ['.deveco/sessions', '.deveco/chats', '.local/share/deveco/sessions'] },
    descriptor: {
      id: 'deveco',
      name: 'DevEco Code',
      vendor: 'Huawei',
      kind: 'cli',
      family: 'deveco',
      familyName: 'DevEco Code',
      surface: 'cli',
      region: 'cn',
      regionName: '中国区',
      authScope: 'account',
      authScopeName: '华为账号',
      capabilities: ['chat', 'code', 'tools'],
      description: '华为鸿蒙 AI 编程智能体，基于 OpenCode，内置 GLM/DeepSeek 免费模型',
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      icon: 'deveco',
      color: '#9460FF',
      command: 'deveco',
      installHint: 'npm i -g @deveco/deveco-code，并运行 deveco auth login 登录华为账号',
    },
    probeBudgetMs: 15_000,
    login: {
      command: 'deveco',
      args: ['auth', 'login'],
      checkedAt: '2026-12-13',
      checkedFrom: '本机 deveco auth list 显示 deveco oauth 1 credentials；README 登录段实读',
    },
    cli: {
      bin: 'deveco',
      buildArgs: (prompt, ctx) => {
        // CliAdapter checks the actual binary's run --help before launching.
        const args = ['run', '--format', 'json', '--thinking'];
        if (ctx.permissionMode === 'bypassPermissions' && !ctx.conversationOnly &&
            (!ctx.allowedTools || !restrictsDangerousTools(ctx.allowedTools))) args.push('--auto');
        if (ctx.resumeToken) args.push('--session', ctx.resumeToken);
        if (ctx.model) args.push('-m', ctx.model);
        if (ctx.reasoningEffort) args.push('--variant', ctx.reasoningEffort);
        args.push(prompt);
        return args;
      },
      parse: 'jsonl',
      logDir: '~/.local/share/deveco/log/',
      extractResumeToken: obj => {
        const o = obj as { sessionID?: unknown };
        return typeof o.sessionID === 'string' ? o.sessionID : null;
      },
      createMapper: () => createOpenCodeMapper(),
    },
    authFiles: ['.config/deveco/token.enc', '.local/share/deveco/auth.json'],
    models: ['deveco/GLM-5.3', 'deveco/DeepSeek-V4.1-Flash-1017'],
    defaultModel: 'deveco/GLM-5.3',
  },
  {
    localHistory: { format: 'grok', roots: ['.grok/sessions', '.grok/chats'] },
    descriptor: {
      id: 'grok-build',
      name: 'Grok Build',
      vendor: 'xAI',
      kind: 'cli',
      family: 'grok',
      familyName: 'Grok',
      surface: 'cli',
      region: 'intl',
      regionName: '国际',
      authScope: 'x.ai',
      authScopeName: 'xAI 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
      description: 'xAI Grok Build 终端 Agent，经本机 grok CLI 单轮模式接入',
      icon: 'grok',
      color: '#1A1A1A',
      command: 'grok',
      installHint:
        '官方安装脚本为 Unix 版（curl -fsSL https://x.ai/cli/install.sh | bash）；Windows 官方命令未核实到，装好后运行 grok login',
    },
    login: {
      command: 'grok', args: ['login'],
      checkedAt: '2026-12-27', checkedFrom: 'Grok 1.0.116 login --help',
    },
    cli: {
      bin: 'grok',
      buildArgs: (prompt, ctx) => {
        const args = ['-p', prompt, '--no-auto-update', '--output-format', 'streaming-json'];
        const mode =
          ctx.permissionMode === 'plan'
            ? 'plan'
            : ctx.permissionMode === 'acceptEdits'
              ? 'acceptEdits'
              : ctx.permissionMode === 'bypassPermissions'
                ? 'bypassPermissions'
                : 'default';
        args.push('--permission-mode', mode);
        if (ctx.model) args.push('-m', ctx.model);
        if (ctx.resumeToken) args.push('-r', ctx.resumeToken);
        if (ctx.reasoningEffort) args.push('--reasoning-effort', ctx.reasoningEffort);
        // 必须用 `--rules=<值>` 等号形式：人设以 `---` 开头，空格形式下 clap
        // 会把 `---\n用户信息…` 当成 flag 直接退出（grok 1.0.70 实测）。
        if (ctx.systemPrompt?.trim()) args.push(`--rules=${ctx.systemPrompt.trim()}`);
        return args;
      },
      appendSystemPrompt: true,
      parse: 'jsonl',
      createMapper: () => createGrokMapper(),
      extractResumeToken: obj => {
        const o = obj as { session_id?: unknown; sessionId?: unknown };
        const id = o.session_id ?? o.sessionId;
        return typeof id === 'string' ? id : null;
      },
    },
    authEnvs: ['XAI_API_KEY'],
    extraPaths: ['%USERPROFILE%\\.grok\\bin'],
    authFiles: ['.grok/auth.json'],
  },
  {
    localHistory: { roots: ['.devin/sessions', 'AppData/Roaming/devin/sessions', '.config/devin/sessions'] },
    descriptor: {
      id: 'devin-cli',
      name: 'Devin CLI',
      vendor: 'Cognition',
      kind: 'acp',
      family: 'devin',
      familyName: 'Devin',
      surface: 'acp',
      region: 'intl',
      regionName: '国际站',
      authScope: 'devin',
      authScopeName: 'Devin 账号',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description: 'Cognition 官方编码 Agent，走 devin acp（stdio JSON-RPC）接入；本地 CLI 与 Devin 云共用账号',
      icon: 'devin',
      color: '#3969CA',
      command: 'devin',
      installHint:
        '官方安装器（Windows 在 PowerShell 运行 irm https://static.devin.ai/cli/setup.ps1 | iex），装好后运行 devin auth login 完成登录',
    },
    acp: { args: ['acp', '--process-model', 'in-process'], probeSession: true },
    modelSelection: 'client',
    extraPaths: ['%LOCALAPPDATA%\\devin\\cli\\bin'],
    authFiles: ['AppData/Roaming/devin/credentials.toml'],
    login: {
      command: 'devin',
      args: ['auth', 'login'],
      note: '重新登录覆盖 %APPDATA%\\devin\\credentials.toml；远程会话可加 --force-manual-token-flow 手动粘贴 token',
      checkedAt: '2026-12-25',
      checkedFrom: '本机 devin auth login --help（Log in to Devin；--force-manual-token-flow）',
    },
  },
  {
    localHistory: { roots: ['.codebuddy/projects', '.codebuddy/sessions'] },
    descriptor: {
      id: 'codebuddy-code',
      name: 'CodeBuddy Code',
      vendor: 'Tencent',
      kind: 'acp',
      family: 'codebuddy-code',
      familyName: 'CodeBuddy Code',
      surface: 'acp',
      region: 'cn',
      regionName: '中国站',
      authScope: 'codebuddy-code',
      authScopeName: 'CodeBuddy Code 账号或 CODEBUDDY_API_KEY',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool'],
      description:
        '腾讯 CodeBuddy Code 独立 CLI（~/.codebuddy 配置根），走 codebuddy --acp 接入；与 WorkBuddy 内置 SDK 通道账号与模型清单独立',
      icon: 'codebuddy-code',
      color: '#1D9E75',
      command: 'codebuddy',
      installHint:
        'CodeBuddy 官网 www.codebuddy.cn 或官方仓库 cnb.cool/codebuddy/codebuddy-code 获取 CLI（命令 codebuddy / cbc）',
    },
    login: {
      command: 'codebuddy', ptyRequired: true,
      note: '确认专用空目录后，按提示选择账号。也可在 Clab 填写 API 密钥。',
      checkedAt: '2026-12-27', checkedFrom: 'CodeBuddy Code 2.192.0 首次运行引导',
    },
    acp: { args: ['--acp'], probeSession: true },
    authEnvs: ['CODEBUDDY_API_KEY'],
    credential: {
      keyEnv: ['CODEBUDDY_API_KEY'],
      baseUrlEnv: 'CODEBUDDY_BASE_URL',
      hint: 'BYOK 模型通道会同时写入 models.json 模型清单并注入这两个变量；单独填写 Key 时请一并填 API 地址',
    },
    extraPaths: ['%LOCALAPPDATA%\\codebuddy\\bin', '%LOCALAPPDATA%\\Programs\\codebuddy\\bin', '~/.codebuddy/bin'],
    modelSelection: 'client',
    probeBudgetMs: 45_000,
  },
  {
    localHistory: { targeted: true, id: /^ses_[\w-]{1,128}$/ },
    descriptor: {
      id: 'mimo-desktop',
      name: 'MiMo',
      vendor: '小米',
      kind: 'mcp',
      family: 'xiaomi-mimo',
      familyName: '小米 MiMo',
      surface: 'desktop',
      region: 'cn',
      regionName: '中国站',
      authScope: 'mimo-desktop',
      authScopeName: 'MiMo Desktop 登录账号',
      capabilities: ['chat', 'write'],
      eventCapabilities: [],
      description: '通过 MiMo Desktop 收发单聊和群聊消息。模型和工具权限由桌面会话管理。',
      icon: 'mimo-desktop',
      color: '#151515',
      installHint: '打开并登录 MiMo Desktop，创建专用会话后回到这里选择。',
    },
  },
  {
    localHistory: { openCodeStore: 'mimocode', roots: ['.mimocode/sessions', '.mimo/sessions', '.mimo/projects'] },
    descriptor: {
      id: 'mimo-code',
      name: 'MiMo Code',
      vendor: '小米',
      kind: 'acp',
      family: 'xiaomi-mimo',
      familyName: '小米 MiMo',
      surface: 'acp',
      region: 'cn',
      regionName: '中国站',
      authScope: 'mimo-code',
      authScopeName: 'MiMo Code 登录凭据（~/.local/share/mimocode/auth.json）',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool', 'usage'],
      description: '小米 MiMo 终端编码 Agent，走 mimo acp 接入；支持官方登录与 OpenAI 兼容模型通道写配置',
      icon: 'mimo-code',
      color: '#BA7517',
      command: 'mimo',
      installHint:
        '小米 MiMo 官方安装脚本（mimo.xiaomi.com/mimocode）默认装到 %USERPROFILE%\\.mimocode\\bin，装好后运行 mimo auth login',
    },
    acp: { args: ['acp'], probeSession: true },
    login: {
      command: 'mimo',
      args: ['auth', 'login'],
      ptyRequired: true,
      note: '可选追加服务商地址 url（mimo auth login [url]）；登录态写入 ~/.local/share/mimocode/auth.json',
      checkedAt: '2026-12-23',
      checkedFrom: '本机 mimo auth login --help（0.1.18）：Usage: mimo auth login [url]；mimo auth list 显示凭据路径',
    },
    authFiles: ['.local/share/mimocode/auth.json'],
    extraPaths: ['%USERPROFILE%\\.mimocode\\bin'],
    modelSelection: 'client',
    probeBudgetMs: 45_000,
  },
  {
    localHistory: { roots: ['.minimax/sessions', '.minimax-code/sessions', '.minimax/projects'] },
    descriptor: {
      id: 'minimax-code',
      name: 'MiniMax Code',
      vendor: 'MiniMax',
      kind: 'acp',
      family: 'minimax-code',
      familyName: 'MiniMax Code',
      surface: 'acp',
      region: 'cn',
      regionName: '中国站',
      authScope: 'minimax-code',
      authScopeName: 'MiniMax Code 账号（mcode login，--region cn/global）',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool'],
      description:
        'MiniMax 官方编码 Agent，走 mcode acp 接入；支持 mcode login 订阅登录或 Anthropic 协议模型通道写配置（config.yaml）',
      icon: 'minimax-code',
      color: '#993556',
      command: 'mcode',
      installHint: 'MiniMax Code 官方包 @minimax-ai/code（官网 www.minimaxi.com）；装好后运行 mcode login 完成登录',
    },
    acp: { args: ['acp'], probeSession: true },
    login: {
      command: 'mcode',
      args: ['login'],
      ptyRequired: true,
      note: '可加 --region cn 或 --region global 指定站点，加 --no-browser 走终端授权码',
      checkedAt: '2026-12-23',
      checkedFrom: '本机 mcode login --help（0.8.2）：Usage: mcode login [options] --region <cn|global> --no-browser',
    },
    authFiles: ['.minimax/auth/prod/cn/mcode-public/auth.json'],
    authFileBaseEnv: 'MINIMAX_DATA_DIR',
    authFileBaseDir: '.minimax',
    extraPaths: ['%USERPROFILE%\\.minimax-code'],
    modelSelection: 'client',
    probeBudgetMs: 45_000,
  },
  {
    localHistory: { roots: ['.config/glm-acp-agent/sessions', '.glm/sessions', '.glm/projects'] },
    descriptor: {
      id: 'glm-acp-agent',
      name: 'GLM Agent',
      vendor: '社区项目（Stefan de Vogelaere）',
      kind: 'acp',
      family: 'glm-acp-agent',
      familyName: 'GLM Agent',
      surface: 'acp',
      region: 'any',
      regionName: '跟随 Z.ai 站点',
      authScope: 'z-ai-coding-plan',
      authScopeName: 'Z.ai GLM Coding Plan',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['thinking', 'tool', 'usage'],
      description: '社区开源 ACP Agent（非智谱官方），走 ACP 接入 GLM Coding Plan 模型',
      icon: 'glm-acp-agent',
      color: '#7A5AF8',
      command: 'glm-acp-agent',
      installHint: 'npm i -g glm-acp-agent，并设置 Z_AI_API_KEY 或运行 glm-acp-agent --setup（仅支持 GLM Coding Plan）',
    },
    acp: { args: [], probeSession: true },
    authEnvs: ['Z_AI_API_KEY'],
    credential: {
      keyEnv: ['Z_AI_API_KEY'],
      baseUrlEnv: 'ACP_GLM_BASE_URL',
      hint: '填写 Z.ai GLM Coding Plan 的 API 密钥（写入 Z_AI_API_KEY）；也可在终端运行 glm-acp-agent --setup',
    },
    authFiles: ['.config/glm-acp-agent/credentials.json'],
    extraPaths: ['%APPDATA%\\npm'],
    login: {
      command: 'glm-acp-agent',
      args: ['--setup'],
      ptyRequired: true,
      note: '交互式写入 ~/.config/glm-acp-agent/credentials.json；也可直接在凭据配置里填 Z_AI_API_KEY',
      checkedAt: '2026-12-26',
      checkedFrom: 'npm view glm-acp-agent@1.21.1 readme 与 ACP Registry 条目（社区项目，非智谱官方）',
    },
    modelSelection: 'client',
    probeBudgetMs: 45_000,
  },
  {
    localHistory: { format: 'muse', roots: ['.config/muse/sessions', '.local/share/muse/sessions', '.muse/sessions', '.muse/projects'] },
    descriptor: {
      id: 'muse-code',
      name: 'Muse Code',
      vendor: 'Meta',
      kind: 'acp',
      family: 'muse',
      familyName: 'Muse Code',
      surface: 'acp',
      region: 'intl',
      regionName: '国际站',
      authScope: 'muse',
      authScopeName: 'Meta 账号或 META_API_KEY',
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool'],
      description: 'Meta 官方编程 Agent，走 muse acp（stdio JSON-RPC）接入；支持浏览器登录 Meta 账号或 META_API_KEY',
      icon: 'muse',
      color: '#0866FF',
      command: 'muse',
      installHint:
        '官方安装脚本（Windows PowerShell：irm https://dev.meta.ai/install.ps1 | iex），装好后运行 muse login，在浏览器中授权 Meta 账号',
    },
    // 官方 ACP Registry 启动条目的约定；未实测客户端切换模型，不标 modelSelection: 'client'。
    acp: { args: ['acp'], env: { MUSE_EXPERIMENTAL_ACP: 'on' }, probeSession: true },
    login: {
      command: 'muse',
      args: ['login'],
      note: '在浏览器中登录 Meta 账号并确认授权码。',
      checkedAt: '2026-12-26',
      checkedFrom: '本机 Muse Code 1.5.5 的 muse login --help 和 muse auth set --help',
    },
    authEnvs: ['META_API_KEY'],
    credential: {
      keyEnv: ['META_API_KEY'],
      hint: '可在浏览器授权 Meta 账号，也可填写 META_API_KEY。已配置的密钥优先。',
    },
    authFiles: ['.config/muse/auth.json'],
    authFileBaseEnv: 'XDG_CONFIG_HOME',
    authFileBaseDir: '.config',
    extraPaths: ['%LOCALAPPDATA%\\Programs\\muse'],
    probeBudgetMs: 45_000,
  },
];

/**
 * 安装来源表（A71）。
 *
 * ## 为什么单独一张表，而不是塞进上面 14 个 descriptor
 *
 * 这 14 条 `installHint` 原来是**散文**，把三件不同的事混成一句：安装命令、
 * 登录步骤、环境变量。典型如 codex 的
 * `npm i -g @openai/codex，然后 codex login` —— 界面只能整句显示，
 * 用户不知道哪半截该粘到终端、哪半截是装完之后的事。
 *
 * 拆成结构化字段后，每段只有一个用途：`command` 整行可复制、`note` 是装完之后
 * 的动作、`url` 是核实过的官方页。**只复制不代跑**的理由见 PLAN-AGENT-INSTALL §3。
 *
 * 本表仅用于手动指引。受管安装源见 runtimeFiles 和 vendorComponents，
 * 受管安装不读取或执行这些指引中的命令。
 *
 * ## 核实记录（2026-10-22）
 *
 * `checkedAt` / `checkedFrom` 不是装饰：这些链接会烂，烂了要能被
 * `verify:install-meta` 的时效断言逼着有人去看。核实方式有三种，
 * 写在各条的 `checkedFrom` 里：
 *   - npm registry `GET /<pkg>/latest` 实查版本与 homepage
 *   - 官网页面实读（WebFetch），逐字抄下安装命令
 *   - 安装脚本 URL 直连 200
 *
 * ⚠️ 核实过程中**推翻了我自己方案里的两个判断**（原方案写 installer 4 条、script 2 条）：
 *   - **Cursor**：原以为只有桌面安装器，实际官网给的是 PowerShell 脚本
 *     `irm 'https://cursor.com/install?win32=true' | iex`（cursor.com/cli 实读）。
 *   - **Qoder**：同上，官网给 `irm https://qoder.com/install.ps1 | iex`（qoder.com/cli 实读）。
 *   所以现在是 **script 4 条、installer 只剩 zcode 一条**。这就是"必须实查"的价值 ——
 *   凭印象写会把两条有命令的写成"只能下安装器"，白白让用户多点三次。
 *
 * ## 宁可缺，不许假
 *
 * ZCode 使用官方桌面版，Hermes 的 ACP 组件由 Clab 在专用目录内安装。
 */
const CHECKED = '2026-10-22';

const INSTALL_INFO: Record<string, AgentInstall> = {
  // ── 不需要安装：缺的是登录 / Key ──────────────────────────────
  workbuddy: {
    method: 'key',
    requires: 'none',
    // 2026-10-31：SDK 自带的 CLI 已随安装包分发（asarUnpack，见
    // electron-builder.yml），bootstrap.cjs 会把它注入 CODEBUDDY_CODE_PATH。
    // 所以打包版不再要求用户另装 CLI，缺的只是登录。
    note: '走内置 SDK（CLI 已随应用分发）；点「去登录」在应用内完成一次授权即可（登录态独立保存，桌面端登录不受影响，也不会互相覆盖）；也可在下方「凭据配置」填 CODEBUDDY_API_KEY',
    checkedAt: CHECKED,
    checkedFrom: '官方双版本产品配置（A68 已核：productName / networkEnvironment）',
  },
  doubao: {
    method: 'key',
    requires: 'none',
    note: '不需要安装：只缺 ARK_API_KEY（火山方舟控制台获取）',
    checkedAt: CHECKED,
    checkedFrom: '后端只需 ARK_API_KEY，走 https 直连（A68 端点已核）',
  },
  kimicode: {
    method: 'key',
    requires: 'none',
    note: '不需要安装：只缺 MOONSHOT_API_KEY（platform.moonshot.cn 获取）',
    checkedAt: CHECKED,
    checkedFrom: '后端只需 MOONSHOT_API_KEY，走 https 直连（A68 端点已核）',
  },

  // ── 桌面安装器：CLI 随 IDE 分发 ──────────────────────────────
  trae: {
    method: 'installer',
    url: 'https://www.trae.com.cn/',
    requires: 'none',
    // A119：这条 note 以前写的是「装 Trae IDE 后在 IDE 内安装命令行工具」，
    // 读起来像「装完 IDE 就有 CLI」—— 实际不是：IDE 附带的 `trae-cn` 是
    // VS Code 系 IDE 启动器（参数是「要打开的路径」），`traecli exec` 这种
    // agent 用法它会当成路径去开窗口。真正的 traecli 是另一件独立分发物。
    note: 'Trae IDE 本身不含 agent CLI：需另装 traecli（企业版旗舰套餐），装完运行 traecli login',
    checkedAt: CHECKED,
    checkedFrom:
      'trae.com.cn 官网实读（2026-10-22，标题 TRAE｜你的 AI 开发工程师）；CLI 参数与套餐限制见 docs.trae.cn/cli_command-line-parameters；A119 本机实读 bin/trae-cn.cmd 与 resources/app/out/cli.js 确认其为 IDE 启动器',
  },

  // ── npm 全局包：要求本机有 Node ──────────────────────────────
  'qoder-cn': {
    method: 'npm',
    pkg: '@qodercn-ai/qoderclicn',
    command: 'npm i -g @qodercn-ai/qoderclicn',
    url: 'https://docs.qoder.cn/cli/installation',
    requires: 'node',
    note: '安装后运行 qoderclicn login 登录国内账号。',
    checkedAt: '2026-12-27',
    checkedFrom: 'Qoder CN 安装与升级文档及 @qodercn-ai/qoderclicn 1.2.6 的命令入口',
  },
  codex: {
    method: 'npm',
    pkg: '@openai/codex',
    command: 'npm i -g @openai/codex',
    url: 'https://github.com/openai/codex',
    requires: 'node',
    note: '装完运行 codex login 登录',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 @openai/codex@0.163.0，homepage 指向该仓库',
  },
  gemini: {
    method: 'npm',
    pkg: '@google/gemini-cli',
    command: 'npm i -g @google/gemini-cli',
    url: 'https://github.com/google-gemini/gemini-cli',
    requires: 'node',
    note: '装完后填写 Google AI Studio API 密钥。使用 Google 个人账号时，请选择 Antigravity。',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 @google/gemini-cli@0.65.0，homepage 指向该仓库',
  },
  opencode: {
    method: 'npm',
    pkg: 'opencode-ai',
    command: 'npm i -g opencode-ai',
    url: 'https://opencode.ai',
    requires: 'node',
    note: '装完至少配置一个 provider 的 API 密钥',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 opencode-ai@1.19.3（无 homepage 字段，站点另测 200）',
  },
  pi: {
    method: 'npm',
    pkg: '@earendil-works/pi-coding-agent',
    command: 'npm i -g @earendil-works/pi-coding-agent',
    url: 'https://github.com/earendil-works/pi',
    requires: 'node',
    note: '装完在交互模式用 /login，或设置 provider 的 API 密钥',
    checkedAt: CHECKED,
    checkedFrom: 'npm registry 实查 @earendil-works/pi-coding-agent@1.4.0',
  },
  claude: {
    method: 'npm',
    pkg: CLAUDE_SDK_PACKAGE,
    command: CLAUDE_SDK_INSTALL_HINT,
    requires: 'node',
    note: '安装 Clab 接入使用的 Claude Agent SDK，再重新探测。',
    checkedAt: CHECKED,
    checkedFrom: 'Clab 实际加载的 SDK 包与入口',
  },

  // ── 厂商 PowerShell 脚本：只在终端里由用户自己跑 ──────────────
  antigravity: {
    method: 'script',
    command: 'irm https://antigravity.google/cli/install.ps1 | iex',
    url: 'https://antigravity.google/docs/getting-started?tab=cli',
    requires: 'powershell',
    note: '安装 1.5.0 或更高版本，再从 Clab 打开 Google 登录',
    checkedAt: CHECKED,
    checkedFrom: '官方文档 Get Started 页实读，命令逐字抄录；脚本 URL 与定义里的一致',
  },
  kimicli: {
    method: 'script',
    command: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex',
    url: 'https://code.kimi.com/kimi-code',
    requires: 'powershell',
    note: '装完运行 kimi login（device-code 登录）',
    checkedAt: CHECKED,
    checkedFrom: '安装脚本 URL 直连 200；页面本身对爬虫返 403，未逐字比对命令',
  },
  cursor: {
    method: 'script',
    command: "irm 'https://cursor.com/install?win32=true' | iex",
    url: 'https://cursor.com/cli',
    requires: 'powershell',
    note: '装完运行 cursor-agent login；会落到 %LOCALAPPDATA%\\cursor-agent',
    checkedAt: CHECKED,
    checkedFrom: 'cursor.com/cli 实读，页面 PowerShell 区块逐字给出该命令（含单引号）',
  },
  qoder: {
    method: 'script',
    command: 'irm https://qoder.com/install.ps1 | iex',
    url: 'https://qoder.com/cli',
    requires: 'powershell',
    note: '安装后回到 Clab 重新探测，再点「授权 CLI」。',
    checkedAt: CHECKED,
    checkedFrom: 'qoder.com/cli 实读，页面 Windows PowerShell 区块逐字给出该命令',
  },

  // ── 没有命令行安装方式 ────────────────────────────────────
  zcode: {
    method: 'installer',
    requires: 'none',
    url: process.platform === 'win32' && process.arch === 'x64'
      ? 'https://cdn-zcode.z.ai/zcode/electron/releases/4.2.1/windows-x64/ZCode-4.2.1-win-x64.exe'
      : 'https://zcode.z.ai/cn/docs/install',
    note: '从官网安装 ZCode 桌面版，回到 Clab 即可检测内置引擎并登录。也可以在 Clab 绑定共享模型。',
    checkedAt: '2026-12-27',
    checkedFrom: 'ZCode 官方安装页及 4.2.1 Windows x64 安装包，实测 SHA-512 匹配且 Windows 签名有效',
  },
  'deepseek-harness': {
    method: 'installer',
    requires: 'none',
    note: '可复用 DeepSeek Harness 桌面版，或在 Clab 安装独立组件并绑定共享模型。',
    checkedAt: '2026-12-27',
    checkedFrom: '桌面版内置入口及 @deepseek-ai/dsh 0.3.0-rc.5 均实测通过 ACP 握手',
  },
  hermes: {
    method: 'unknown',
    requires: 'none',
    note: 'Clab 可安装 Hermes 的 ACP 组件，并在应用内连接模型服务。',
    checkedAt: '2026-12-27',
    checkedFrom: 'PyPI hermes-agent[acp] 0.19.0 实装和 ACP 握手',
  },

  // ── 2026-12 补齐：对齐 OPC 生态调研 / ACP Registry ─────────────
  deveco: {
    method: 'npm',
    pkg: '@deveco/deveco-code',
    command: 'npm i -g @deveco/deveco-code',
    url: 'https://gitcode.com/openharmony-sig/deveco-code',
    requires: 'node',
    note: '装完运行 deveco auth login 登录华为账号；鸿蒙编译/真机调试另需 DevEco Studio 与 DEVECO_HOME（本期不接）',
    checkedAt: '2026-12-13',
    checkedFrom: '本机 deveco --help / npm ls -g 实测 0.3.1-stable；仓库树与 README 实读',
  },
  'grok-build': {
    method: 'unknown',
    requires: 'none',
    note: '官方安装脚本仅核实到 Unix 版（curl -fsSL https://x.ai/cli/install.sh | bash）；Windows 官方入口未核实，装好后运行 grok login 或设 XAI_API_KEY',
    checkedAt: '2026-12-01',
    checkedFrom: '~/.grok/README.md 的 Install 段实读（只有 curl/bash 一种）；Windows 命令未找到',
  },
  'devin-cli': {
    method: 'script',
    command: 'irm https://static.devin.ai/cli/setup.ps1 | iex',
    url: 'https://static.devin.ai/cli/setup.ps1',
    requires: 'powershell',
    note: '装完运行 devin auth login 完成登录（凭据落在 %APPDATA%\\devin\\credentials.toml）；macOS/Linux 用 curl -fsSL https://cli.devin.ai/install.sh | bash',
    checkedAt: '2026-12-21',
    checkedFrom:
      '官方文档安装段 + 本机 PowerShell 实跑（devin 3000.17.27 已装且 devin auth status = Logged in）；脚本 URL 直连核实',
  },
  'codebuddy-code': {
    method: 'installer',
    url: 'https://www.codebuddy.cn/',
    requires: 'none',
    note: '官方 npm 包 @tencent-ai/codebuddy-code（提供 codebuddy / cbc / codebuddy-code 多个 bin），官网亦提供安装器。本机 ~/.codebuddy 配置根独立；登录可用应用内 Key 配置（CODEBUDDY_API_KEY + CODEBUDDY_BASE_URL）或模型通道 BYOK（自动写 models.json 并注入环境变量）。',
    checkedAt: '2026-12-23',
    checkedFrom:
      'npm view @tencent-ai/codebuddy-code（2.191.6，homepage cnb.cool/codebuddy/codebuddy-code）；官网 https://www.codebuddy.cn/ 与仓库页直连 200；本机 codebuddy.exe 2.191.1 实测 --acp 跑通 BYOK',
  },
  'mimo-desktop': {
    method: 'installer',
    url: 'https://mimo.xiaomimimo.com/desktop/',
    requires: 'none',
    note: '打开并登录 MiMo Desktop，创建专用会话，然后回到 MiMo 名片选择单聊和群聊对应的会话。',
    checkedAt: '2026-12-27',
    checkedFrom: 'https://mimo.mi.com/docs/zh-CN/integration/mimo-desktop',
  },
  'mimo-code': {
    method: 'installer',
    url: 'https://mimo.xiaomi.com/mimocode',
    requires: 'none',
    note: '小米官方安装脚本默认把 mimo.exe 装到 %USERPROFILE%\\.mimocode\\bin 并加入 PATH（可用 MIMOCODE_INSTALL_DIR 改目录）。装完运行 mimo auth login 完成登录；也可在模型通道写 BYOK（~/.config/mimocode/mimocode.jsonc，走环境变量引用密钥）。',
    checkedAt: '2026-12-23',
    checkedFrom:
      '官网 https://mimo.xiaomi.com/mimocode 直连 200（页面含官方安装说明与 mimo.ico）；本机按官方脚本实装 0.1.18 并跑通 ACP BYOK',
  },
  'minimax-code': {
    method: 'installer',
    url: 'https://www.minimaxi.com/',
    requires: 'none',
    note: '官方 npm 包 @minimax-ai/code（bin 名 mcode；本机官方安装器落在 ~/.minimax-code 并自带 mcode.cmd）。装完运行 mcode login（可加 --region cn|global）登录；BYOK 用 Anthropic 协议模型通道写 ~/.minimax/config.yaml（apiKey 为其 CLI 要求的明文特例）。',
    checkedAt: '2026-12-23',
    checkedFrom:
      'npm view @minimax-ai/code（bin mcode=cli.js，MIT）；官网 https://www.minimaxi.com/ 直连 200；本机 ~/.minimax-code 0.8.2 实测 mcode login --help 与 mcode acp BYOK 全链路',
  },
  'glm-acp-agent': {
    method: 'npm',
    pkg: 'glm-acp-agent',
    command: 'npm i -g glm-acp-agent',
    url: 'https://github.com/natchster/glm-acp-agent',
    requires: 'node',
    note: '社区项目（作者 Stefan de Vogelaere，非智谱官方）；仅支持 Z.ai GLM Coding Plan。装完在 Clab 凭据配置填 Z_AI_API_KEY，或在终端运行 glm-acp-agent --setup（凭据写入 ~/.config/glm-acp-agent/credentials.json）。',
    checkedAt: '2026-12-26',
    checkedFrom:
      'npm view glm-acp-agent@1.21.1（Apache-2.0，bin glm-acp-agent，repository natchster/glm-acp-agent）与 ACP Registry 条目（作者 Stefan de Vogelaere，registry 仓库链接指向 stefandevo/glm-acp-agent）；npm readme 实读',
  },
  'muse-code': {
    method: 'script',
    command: 'irm https://dev.meta.ai/install.ps1 | iex',
    url: 'https://dev.meta.ai/docs/muse-code',
    requires: 'powershell',
    note: '装好后在名片中登录 Meta 账号，或在 Clab 凭据配置中填写 META_API_KEY。',
    checkedAt: '2026-12-26',
    checkedFrom:
      '官方 Muse Code 文档安装/认证段实读，https://dev.meta.ai/install.ps1 与 https://api.meta.ai/muse-launcher.ps1 直连 200；ACP Registry muse-code 条目（Meta，binary 发行，args acp，MUSE_EXPERIMENTAL_ACP=on）',
  },
};

/**
 * 对外导出的定义表 = 原始定义 + 安装来源。
 *
 * 合并发生在模块加载时，而不是让每个消费方自己去查 `INSTALL_INFO` ——
 * 否则 registry / HTTP 层 / 验收脚本各查一次，迟早有一处忘掉。
 */
const NATIVE_CONTACT_DEFS: AgentDefinition[] = [
  {
    localHistory: { format: 'copilot', roots: ['.copilot/session-state'] },
    descriptor: {
      id: 'github-copilot', name: 'GitHub Copilot CLI', vendor: 'GitHub', kind: 'acp',
      family: 'github-copilot', familyName: 'GitHub Copilot', surface: 'acp',
      region: 'any', regionName: '按账号', authScope: 'github-copilot', authScopeName: 'GitHub Copilot 账号',
      capabilities: ['chat', 'code', 'write', 'tools'], eventCapabilities: ['tool', 'permission'],
      description: '通过 GitHub Copilot CLI 的 ACP 接口对话和协作。',
      command: 'copilot', installHint: '安装 GitHub Copilot CLI 后运行 copilot login。',
      install: {
        method: 'npm', pkg: '@github/copilot', command: 'npm install -g @github/copilot', requires: 'node',
        url: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
        note: '需要 Node.js 22 或以上。Windows 也支持 WinGet。安装后运行 copilot login。',
        checkedAt: '2026-11-29', checkedFrom: 'GitHub Docs 安装说明与 ACP stdio 文档',
      },
    },
    acp: { args: ['--acp', '--stdio'], probeSession: true },
    login: {
      command: 'copilot', args: ['login'], note: '按终端中的提示授权 GitHub Copilot。',
      checkedAt: '2026-11-29', checkedFrom: 'GitHub Docs Copilot CLI 登录说明',
    },
  },
  {
    localHistory: { format: 'qwen', roots: ['.qwen/projects'] },
    descriptor: {
      id: 'qwen-code', name: 'Qwen Code', vendor: 'Alibaba', kind: 'acp',
      family: 'qwen', familyName: '通义千问', surface: 'acp',
      region: 'any', regionName: '跟随模型平台', authScope: 'qwen-code', authScopeName: 'Qwen Code 登录或模型平台凭据',
      capabilities: ['chat', 'code', 'write', 'tools'], eventCapabilities: ['tool', 'permission'],
      description: '通过通义千问 Qwen Code CLI 的 ACP 接口对话和协作。',
      command: 'qwen', installHint: '安装 Qwen Code 后运行 qwen，按提示连接模型平台。',
      install: {
        method: 'npm', pkg: '@qwen-code/qwen-code', command: 'npm install -g @qwen-code/qwen-code', requires: 'node',
        url: 'https://github.com/QwenLM/qwen-code',
        note: '安装后运行 qwen，按提示登录或配置模型平台。',
        checkedAt: '2026-11-29', checkedFrom: 'Qwen Code 官方安装及 --acp 文档',
      },
    },
    acp: { args: ['--acp'], probeSession: true },
    login: {
      command: 'qwen', note: '在 Qwen Code 中选择账号或模型平台。',
      checkedAt: '2026-11-29', checkedFrom: 'Qwen Code 官方快速入门',
    },
  },
];

export const AGENT_DEFS: AgentDefinition[] = [...RAW_DEFS, jimengDefinition('jimeng-canvas'), jimengDefinition('jimeng-drama'),
  ...NATIVE_CONTACT_DEFS, ...PROVIDER_CONTACT_DEFS].map(def => {
  const install = INSTALL_INFO[def.descriptor.id];
  if (!install) return def;
  if (process.platform !== 'darwin' || install.requires !== 'powershell') {
    return { ...def, descriptor: { ...def.descriptor, install } };
  }
  const note = '按官方页面的 macOS 步骤安装并登录，再回到 Clab 重新探测。';
  const nativeInstall: AgentInstall = {
    method: 'installer',
    url: install.url,
    requires: 'none',
    note,
    checkedAt: install.checkedAt,
    checkedFrom: install.checkedFrom,
  };
  return { ...def, descriptor: { ...def.descriptor, install: nativeInstall, installHint: note } };
});

/**
 * A150：**暂时下架**的 Agent（用户 2026-10-29 决定）。
 *
 * 为什么是「下架」而不是「删定义」：Trae 的事件映射、argv 构造、安装说明全部
 * 按官方文档写，本机**从未实跑过一次** —— 真正的 `traecli` 要企业版旗舰套餐，
 * 本机只有 Trae IDE（它附带的 `trae-cn` 是 VS Code 垫片，见 `cli.bin` 的注释）。
 * 删定义等于把「等有人装了再回来核对」的依据一起扔掉。
 *
 * 生效方式：注册表构造时跳过这些 id ⇒ 不进名册、不参与 `probeAll`、
 * `GET /api/agents/:id` 直接 404。定义本身仍在 `AGENT_DEFS` 里，
 * 所以 `findDef('trae')` 照样能解析出名字（历史数据不会退化成裸 id）。
 *
 * **恢复方式：把 id 从这个数组里删掉，别处一行都不用改。**
 * 恢复后第一件事是跑 `traecli exec --json "say hi"` 核对真实事件结构 ——
 * 现有映射一条都没被实测过。
 */
export const RETIRED_AGENT_IDS: readonly string[] = ['trae'];

/** 安装链接允许出现的主机白名单（`verify:install-meta` 断言用） */
export const INSTALL_HOSTS = [
  'jimeng.jianying.com',
  'github.com',
  'opencode.ai',
  'antigravity.google',
  'code.kimi.com',
  'cursor.com',
  'zcode.z.ai',
  'cdn-zcode.z.ai',
  'qoder.com',
  'docs.qoder.cn',
  'www.trae.com.cn',
  'docs.github.com',
  'gitcode.com',
  'static.devin.ai',
  'www.codebuddy.cn',
  'mimo.xiaomi.com',
  'mimo.xiaomimimo.com',
  'www.minimaxi.com',
  'dev.meta.ai',
  ...PROVIDER_CONTACT_HOSTS,
] as const;

/** 按 id 快速查找 */
/**
 * 用户自建 Agent 的定义表（A114）。
 *
 * 启动时由 `server/index.ts` 调 `registerCustomDefs()` 灌入。之所以不并进
 * `AGENT_DEFS`：那份是**编译期常量**，而自建 Agent 是运行时从
 * `data/custom-agents.json` 读出来的 —— 用户可以随时增删，改完还要能热生效
 * （不必重启应用）。合成一份新数组等于每次增删都重新分配，而注册表那边
 * 也要跟着重建 Provider，反而不如显式注册。
 */
let customDefs: AgentDefinition[] = [];

/** 灌入自建 Agent 定义。重复调用以最后一次为准（设置页增删后重新灌） */
export function registerCustomDefs(defs: AgentDefinition[]): void {
  customDefs = defs;
}

/** 内置 + 自建。需要「全部 Agent」的地方用它，不要直接遍历 AGENT_DEFS */
export function allAgentDefs(): AgentDefinition[] {
  return [...AGENT_DEFS, ...customDefs];
}

export function findDef(id: string): AgentDefinition | undefined {
  // 自建在前：它的 id 带 `custom-` 前缀，不可能与内置条目撞名
  return customDefs.find(d => d.descriptor.id === id) ?? AGENT_DEFS.find(d => d.descriptor.id === id);
}

/**
 * 这个 Agent 到底认不认「模型」这个参数（A151 / P3）。
 *
 * ## 为什么不查一张手写的表
 *
 * 因为手写的表一定会和代码分叉 —— 本轮 cursor 的漏接就是这么发生的：
 * `CATALOG_SOURCES` 是人维护的，`definitions.ts` 里的 `buildArgs` 也是，
 * 两边没有任何自动校验，于是「CLI 有枚举命令」和「我们接了」长期不是一回事。
 *
 * 这里改成**直接问代码本身**：拿两个不同的模型名各构造一次 argv，
 * 变了就是认、没变就是不认。判据来自真正要执行的那条路径，
 * 不是另一份描述。
 *
 * 实测（2026-10-30）：
 *   认 —— codex / gemini / opencode / claude / cursor / qoder / qoder-cn /
 *         pi / kimicli
 *   不认 —— zcode（argv 里根本没有 model 位；它只读自己的配置）
 *   没有 cli 通道 —— workbuddy（SDK）/ antigravity（ACP）/ hermes / doubao / kimicode
 */
export function agentAcceptsModel(id: string): boolean {
  const def = findDef(id);
  const cli = def?.cli;
  if (!cli) return false;
  const base = {
    sessionId: 'probe',
    prompt: 'probe',
    cwd: process.cwd(),
    permissionMode: 'bypassPermissions' as const,
  };
  try {
    const a = JSON.stringify(cli.buildArgs('probe', { ...base, model: '__clab_probe_a__' }));
    const b = JSON.stringify(cli.buildArgs('probe', { ...base, model: '__clab_probe_b__' }));
    return a !== b;
  } catch {
    // 构造不出 argv 就是「不确定」—— 不确定时不许给手动输入框，
    // 否则用户填了名字却传不下去，又是一个假控件。
    return false;
  }
}

/**
 * 由 Agent 定义推导它的工具事件来源（A100）。**纯函数**，可单测。
 *
 * ## 为什么需要这个函数
 *
 * 13 个 CLI 里 9 个吐 jsonl、1 个吐 json-object、3 个只有纯文本。前两类
 * 的事件是 CLI 自己声明的结构化输出；纯文本那 3 个是适配器按模式**解析**出来
 * 的。两者在界面上长得一模一样，但可信度差一个量级 —— 不区分，就等于把
 * 「我猜的」和「它说的」画成同一个样子。
 *
 * ## 判定顺序（从最可信往下）
 *
 * 1. `kind === 'sdk'` / `acp` / `http` 都是官方接口：SDK 走的是厂商 SDK，
 *    ACP 是正式协议，HTTP 是结构化接口 —— 都算 native。
 * 2. `cli` 看 `parse`：`jsonl` / `json-object` 是 CLI 自己吐的结构化输出；
 *    `text` 是适配器解析出来的，低一档。
 * 3. 其余（mock 等）返回 undefined —— **不猜**。UI 对 undefined 不标注。
 */
export function eventSourceOf(def: AgentDefinition | undefined): EventSource | undefined {
  if (!def) return undefined;
  if (
    def.descriptor.kind === 'sdk' ||
    def.descriptor.kind === 'acp' ||
    def.descriptor.kind === 'mcp' ||
    def.descriptor.kind === 'http'
  ) {
    return 'native';
  }
  if (def.cli) return def.cli.parse === 'text' ? 'parsed_text' : 'structured_cli';
  return undefined;
}
