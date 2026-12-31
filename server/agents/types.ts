/**
 * Agent Provider 适配层的统一类型定义。
 *
 * 设计要点：不把任何一个 Agent 硬编码进业务逻辑。所有 Agent（无论走
 * CodeBuddy SDK、CLI 子进程还是 ACP 协议）都实现同一个 AgentProvider 接口，
 * 并把各自的输出归一化成同一套 AgentEvent 事件流。
 *
 * AgentEvent 刻意与模板原有的 SSE 契约（init / text / tool / tool_result /
 * done / error）保持一致，因此前端 src/hooks/useChat.ts 的流式渲染逻辑
 * 无需改动即可驱动所有 Agent。
 */

// ============= 事件协议 =============

import type { RiskLevel } from './permission-gate.js';
import type { EventSource } from '../../shared/blocks.js';
import type { EventCapability, CapabilityProfile } from '../../shared/capabilities.js';
import type { PermissionDecision, PermissionGate, PermissionOption } from '../../shared/permissions.js';
import type { Provenance } from '../../shared/provenance.js';
import type { TurnProviderReceipt } from '../../shared/turn-provider-receipt.js';
import type { TurnUsageReport } from '../../shared/turn-usage.js';

/** 统一事件流。与模板 SSE 契约一一对应。 */
export type AgentEvent =
  | {
      type: 'init';
      sessionId: string;
      receipt?: Partial<TurnProviderReceipt>;
      model?: string;
      resumeToken?: string | null;
      nativeResumeSupported?: boolean;
      /**
       * 这条 run 实际走的通道（A100）。
       *
       * 为什么必须在**运行时**带、不能只靠静态推导：qoder 系列是
       * 「SDK 优先、握手失败回退 CLI」的两条通道，而回退后的 CLI 是
       * `parse: 'text'` —— 纯文本解析。静态推导只能给出「优先走 SDK」
       * 这个乐观答案，一旦回退，标签就成了一句假话。
       *
       * 适配器在自己 emit init 时最清楚走了哪条，所以由它自己说。
       * 缺省 = 适配器没报，投影器退回静态值，UI 不额外标注。
       */
      source?: EventSource;
      /**
       * A217：控制事件 —— 本轮「零产出」失败时作废本轮刚写下的续接令牌。
       *
       * 为什么复用 init 而不是新增事件型：它属于会话状态而不是可渲染内容，
       * 和 `resumeToken` 是一对反向操作；投影器的 init 分支在 run 已开始后
       * 本来就返回空数组，天然不会在界面上多出一块。
       *
       * 服务端只在「本轮确实写过新令牌」时才清（见 /api/chat），否则会误删
       * 上一轮留下的有效上下文。
       */
      invalidateResumeToken?: boolean;
    }
  | {
      type: 'text';
      content: string;
      /**
       * 这条正文来自「整条 assistant 消息」，不是流式增量。
       * 投影器据此做最后一道兜底：同一 run 内整条重发的同文块直接忽略。
       * 增量块 / 逐块解析的 CLI 不带这个标记，行为与历史一致。
       */
      fullMessage?: boolean;
    }
  /**
   * 思考过程（Hermes ACP 的 agent_thought_chunk）。与正文分开，前端折叠展示。
   *
   * `format` 与 `redacted` 必须由**适配器**在事件上声明，不能由投影器猜：
   *   · codex 只给 reasoning summary；把它硬标成原文，用户会以为看到了完整推理链
   *   · Anthropic 的 `redacted_thinking` 正文是密的，只剩「确实想过」这个事实
   * 这两个信息只有产出事件的那一层知道，投影器只负责原样落到块上。
   * 缺省 = 适配器没声明，按原文处理（历史行为不变）。
   */
  | {
      type: 'thinking';
      content: string;
      format?: 'raw' | 'summary';
      /** 内容被厂商隐去；此时 `content` 通常为空，但块仍必须存在 */
      redacted?: boolean;
    }
  | {
      type: 'tool';
      id: string;
      name: string;
      input?: unknown;
      /**
       * 子 Agent / 子任务（2026-11-22）：Claude SDK 的 `parent_tool_use_id`。
       * 它所属的 Task 工具块（toolId）的**容器** —— 前端据此把子步骤归到
       * 子代理分组下。向后兼容：老事件不带，投影器落 `undefined`，前端平铺。
       * 其他 Agent 没有统一子代理信号，不发这个字段。
       */
      parentToolId?: string;
    }
  /**
   * 工具执行过程中的增量输出（E5）。
   *
   * 有它才能做「bash 命令逐行滚」「长输出边跑边看」。没有的适配器不发，
   * 前端只在收到时把内容追加到工具卡的 tail 区，不做任何假设。
   */
  | { type: 'tool_output'; toolId: string; content: string; snapshot?: boolean }
  | { type: 'tool_result'; toolId: string; content: string; isError?: boolean; keepOutput?: boolean }
  /** 任务产物元数据；文件内容由 uri 提供，避免把大文件塞进事件流。 */
  | {
      type: 'artifact';
      id: string;
      name: string;
      mediaType: string;
      uri?: string;
      data?: unknown;
      description?: string;
    }
  /**
   * 用量上报（不产生块）。
   *
   * 单独一个事件而不是塞进 done：有的 CLI 每完成一步就报一次用量
   * （opencode 的 step_finish、gemini 的 result），但整轮并没有结束。
   * 适配器把最新一次报给 CLI 适配器，最终 done 时一并带上。
   */
  | ({ type: 'usage' } & TurnUsageReport)
  /**
   * 一轮结束。三个usage字段语义不同，**不要互相冒充**：
   *   - `durationMs`：耗时（毫秒），适配器自己量的 wall-clock
   *   - `cost`：费用（美元）。只有 SDK 适配器真的拿到了平台账单价才会填
   *   - `tokens`：token 数。ACP 的 `usage.totalTokens` 走这个字段
   *
   * 曾经 ACP 把 token 数塞进 `cost`，于是「成本统计」把 12000 个 token
   * 显示成 $12000。同类字段必须各就各位，否则统计功能本身就是假数据。
   */
  | ({ type: 'done' } & TurnUsageReport)
  | { type: 'error'; message: string; httpStatus?: number; providerCode?: string }
  /**
   * 原生事件旁路（A111）。
   *
   * 为什么必须有它：归一化是个**有损函数**——适配器把原生消息映射成上面那十几种
   * 事件，映射不到的就只能丢掉。以前 SDK 适配器的 `mapSdkMessage` 末尾是一句
   * 裸的 `return 'continue'`，任何不认识的 CLI 消息到那儿就人间蒸发：界面上看
   * 不出异常，用户只知道「它好像少做了什么」。
   *
   * 这条旁路把「映射不到」变成「原样留着」：适配器不认识的消息必须从这里出去，
   * 投影器会把它收进一个 RawBlock，UI 折叠展示。原生能力因此不会因为「我们还没
   * 适配」而消失——这正是「不折损」的兜底。
   *
   * 注意体积：payload 是原生消息原文，可能很大。截断与条数上限在投影器里做，
   * 适配器只管如实上报。
   */
  | {
      type: 'raw';
      /** 通道标识，用于 UI 分类与排障。约定 `协议:原生类型`，如 `sdk:stream_event` */
      channel: string;
      /** 原生事件原文 */
      payload: unknown;
    }
  /**
   * 工具授权请求。
   *
   * 这是唯一一个「需要反向输入」的事件：适配器 yield 出它之后会挂起，
   * 直到前端调用 POST /api/permission-response 触发 resolvePermission()。
   * 不支持的适配器（CLI 类）永不产生该事件。
   */
  | {
      type: 'permission_request';
      requestId: string;
      /** Approval mode when the request was issued. A later change does not answer it. */
      permissionMode?: PermissionMode;
      toolUseId?: string;
      toolName: string;
      input: Record<string, unknown>;
      /** A40 门禁给出的风险分级。缺失时前端按「未知」处理，不猜 */
      risk?: RiskLevel;
      /** 命中的规则原文 / 分类器说明，供审批弹窗解释「凭什么卡你」 */
      rule?: string;
      /** 因文件范围而问：只针对这个目录或这次操作，不能换成永久授权 */
      gate?: PermissionGate;
      /**
       * 本次请求**真实可选**的答复档位（P4）。
       *
       * 由适配器决定，UI 不补齐：SDK 四档、CLI 双向只两档、ACP 是服务端给的。
       * 缺省 = 该适配器没有声明（老路径），前端退回「拒绝 / 允许」两个按钮。
       */
      options?: PermissionOption[];
      /**
       * A132：服务端兜底兑现的时刻（epoch ms）。
       *
       * 缺省 = 该适配器没有超时兜底（ACP 的 `pendingPerms` 是裸 Map，无 setTimeout）。
       * 此时 UI 显示「无超时」——**不许伪造一个倒计时**。
       */
      expiresAt?: number;
    }
  /**
   * 服务端叙述（2026-11-12 持久授权审计）。
   *
   * 投影成 NoteBlock（与群聊编排叙述同一块型、同一条渲染路：灰色小胶囊）。
   * 为什么不复用 text：text 块是**回答正文**，机器生成的审计行续写进正文
   * 就是替 Agent 说话；为什么不用 raw：raw 是「映射不到的旁路」，A149 已定
   * 不在界面上渲染，而授权审计恰恰是要求**看得见**的。首任生产者是权限
   * 桥接的「已授权范围自动放行」—— 这件事必须留在轨迹里可查，又不能落成
   * 一条假消息。
   */
  | { type: 'note'; text: string; level?: 'info' | 'warn' };

// ============= Agent 描述 =============

/** Agent 的接入方式，决定用哪个适配器。 */
/**
 * 接入方式。
 *
 * `http` 是「只有 HTTP API、没有 CLI」的模型走的路（豆包 / Kimi 等）。
 * 它**没有工具调用循环**，所以只能承载 chat / write 能力，不能标 code / tools。
 */
export type AgentKind = 'sdk' | 'cli' | 'acp' | 'mcp' | 'http' | 'mock';

/** Agent 能力标签，用于场景包与任务分派时筛选。 */
export type AgentCapability =
  | 'chat'      // 通用问答
  | 'code'      // 代码生成与审查
  | 'write'     // 长文本写作
  | 'tools'     // 可读写文件 / 执行命令
  | 'image'     // 可生成图像
  | 'video'     // 可生成视频
  | 'search';   // 可联网检索

/**
 * 事件能力：这个 Agent 能把「过程」暴露到什么粒度。
 *
 * 与 AgentCapability 分开的理由见 AgentDescriptor.eventCapabilities 的注释。
 * `text` / `done` / `error` 是所有适配器都能给的，不列在这里。
 *
 * 联合类型本体在 `shared/capabilities.ts` —— 后端与前端必须用同一份定义，
 * 手抄镜像迟早漂（这个项目已经有过一份 20 类漂移的先例）。这里保留旧名字，
 * 是为了让 20 多个既有引用不用改。
 */
export type AgentEventCapability = EventCapability;

/** Agent 能承接的结构化任务类别（参考 A2A AgentSkill）。 */
export interface AgentSkill {
  /** 稳定机器键，用于编排与过滤；同一个 Agent 内唯一 */
  id: string;
  /** 面向用户的任务名 */
  name: string;
  /** 适用任务说明 */
  description: string;
  /** 适合匹配用户任务的关键词 */
  tags?: string[];
  /** 支持的输入/输出媒体类型，如 text/plain、application/json */
  inputModes?: string[];
  outputModes?: string[];
}

/** 可解释的技能匹配：技能名/说明/标签与用户任务的词项重合分数。 */
export function scoreAgentSkills(skills: readonly AgentSkill[], prompt: string): number {
  const tokens = (value: string) => {
    const parts = value.toLocaleLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_+#.-]+/gu) ?? [];
    return parts.flatMap(part => {
      if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(part)) return [part];
      if (part.length < 2) return [part];
      const bigrams = Array.from({ length: part.length - 1 }, (_, i) => part.slice(i, i + 2));
      return [part, ...bigrams];
    });
  };
  const promptTokens = new Set(tokens(prompt));
  if (promptTokens.size === 0) return 0;
  let best = 0;
  for (const skill of skills) {
    const words = new Set(tokens([skill.id, skill.name, skill.description, ...(skill.tags ?? [])].join(' ')));
    let score = 0;
    for (const word of words) {
      if (promptTokens.has(word)) score += word.length > 1 ? 2 : 1;
      else if (word.length >= 2 && [...promptTokens].some(token => token.includes(word) || word.includes(token))) score += 1;
    }
    best = Math.max(best, score);
  }
  return best;
}

/** 结构化产物数据上限，避免原生适配器把巨型 payload 写入 SSE/SQLite。 */
export const MAX_ARTIFACT_DATA_BYTES = 256 * 1024;

const SKILL_META: Record<AgentCapability, { name: string; description: string }> = {
  chat: { name: '问答', description: '回答问题并分析信息' },
  code: { name: '代码任务', description: '编写、审查或修改代码' },
  write: { name: '写作', description: '撰写或编辑长短文本' },
  tools: { name: '工具操作', description: '使用 Agent 自身支持的工具完成任务' },
  image: { name: '图像生成', description: '根据提示生成图像' },
  video: { name: '视频生成', description: '使用账号已开通的原生工具生成视频' },
  search: { name: '联网检索', description: '检索并综合在线信息' },
};

/**
 * 可用性状态。前端据此渲染徽标与修复指引。
 *
 * P0（2026-11-14，诊断分类学契约）：联合类型本体收编进 `shared/diagnostics.ts`
 * （与 capabilities 同一条纪律——手抄镜像迟早漂），这里保留旧名字作再导出，
 * 20 多个既有引用不用改。`availabilityToDiagnostic` 就在这一份上定义，
 * 探测侧到诊断契约的映射因此不可能漂。
 */
export type AgentAvailability = ProbeAvailability;

/**
 * 一条 Agent 在「本机没有」时，用户该怎么把它弄到机器上（A71）。
 *
 * 为什么不用一句话说清（原来的 `installHint` 就是一句话）：那 14 句话把
 * **三件不同的事**混在了一起 —— 安装命令、登录步骤、环境变量。典型如 codex：
 * `npm i -g @openai/codex，然后 codex login`。界面只能整句显示，
 * 用户不知道哪半截该粘到终端、哪半截是装完之后的事。
 *
 * 拆开之后每个字段只有一个用途：
 *   - `command` 整行可复制到终端（**只复制，不代跑**，理由见 PLAN-AGENT-INSTALL §3）
 *   - `note`    装完之后还要做什么（登录 / 填 Key）
 *   - `url`     核实过的官方页（核实不到就**不写**，不画按钮）
 */
export type InstallMethod =
  /** npm 全局包，要求本机有 Node */
  | 'npm'
  /** 厂商提供的 PowerShell 安装脚本（`irm … | iex`），只在终端里由用户自己跑 */
  | 'script'
  /** 桌面端安装器，没有命令行安装方式 */
  | 'installer'
  /** 不需要安装，缺的是 API Key / 登录 */
  | 'key'
  /** 本应用没收录可信的安装入口 —— 界面不画按钮，只写说明 */
  | 'unknown';

export interface AgentInstall {
  method: InstallMethod;
  /** npm 包名（`method:'npm'` 必填，且必须出现在 `command` 里） */
  pkg?: string;
  /** 逐字命令，用于展示与复制 */
  command?: string;
  /** 官方下载页或 API 接入文档，必须为 HTTPS 且使用 `INSTALL_HOSTS` 中的域名。 */
  url?: string;
  /** 执行该命令的前置条件（用于界面如实提示「本机缺 Node」这类信息） */
  requires?: 'node' | 'powershell' | 'none';
  /** 装完之后还要做什么。**不是**安装步骤 */
  note?: string;
  /** 这条链接/命令的核实日期（ISO 日期）。链接会烂，这个字段是让它烂了能被发现 */
  checkedAt?: string;
  /** 怎么核实的（给人看的依据，便于下次复核时照着重做一遍） */
  checkedFrom?: string;
}

/**
 * 运行时环境探测结果（A71）。
 *
 * 与 `AgentInstall` 分开：前者是**静态元数据**（写死在定义表里），
 * 这个是**本机实况**（有没有 Node、有没有 PowerShell）。
 * 混在一起会让「换个机器同一份定义就变了」这件事变得说不清。
 */
export interface InstallEnv {
  /** PATH 里有没有 node。**不报告版本号** —— 见 installEnv.ts 顶部说明 */
  node?: { ok: boolean };
  /** PATH 里有没有 powershell / pwsh */
  powershell?: { ok: boolean };
}

/** Agent 的静态描述（不随探测结果变化）。 */
export interface AgentDescriptor {
  /** 稳定标识，如 'codex' */
  id: string;
  /** 展示名，如 'Codex' */
  name: string;
  /** 厂商，如 'OpenAI' */
  vendor?: string;
  /** 接入方式 */
  kind: AgentKind;
  /**
   * 用户自建 Agent（A114）。
   *
   * 名册页据此给出「删除」入口，并把 Key 输入框藏起来（自建 Agent 的 Key
   * 在「登录配置」分区管，创建对话框里只填一次）。
   *
   * 为什么不按 id 前缀（`custom-`）判：前缀是实现细节，用户看不见；
   * 而界面要区分「内置收录」与「用户自己加的」，这是个**产品语义**，
   * 该由描述层显式声明。
   */
  custom?: boolean;
  /**
   * 搜索/添加的 ACP Agent 来源。来自 ACP Registry 的条目由本应用管理
   * 运行组件，移除时会一并清理；本地 ACP 只删接入声明。
   */
  customAcp?: {
    source: 'registry' | 'local';
    registryAgentId?: string;
    registryVersion?: string;
    distribution?: 'binary' | 'npx' | 'uvx';
  };
  /** 能力标签 */
  capabilities: AgentCapability[];
  /** 细化的任务技能；缺省时由通用能力标签派生兼容技能 */
  skills?: AgentSkill[];
  /**
   * 事件能力（E1）。
   *
   * `capabilities` 描述「这个 Agent 会干什么」（问答/写代码/生图），
   * 这里描述「它能把过程暴露到什么粒度」。两者不能混用：
   * 一个能写代码的 Agent 完全可能只吐纯文本，UI 若按业务能力推断
   * 「它应该有工具卡片」，就必然出现永远空着的折叠条。
   *
   * 缺省（undefined）= 只有最小公共集：text / done / error。
   */
  eventCapabilities?: AgentEventCapability[];
  /** 一句话说明，用于名册页 */
  description?: string;
  /** Logo 键，前端用它在 AGENT_LOGOS 里取官方 SVG（与 Agent id 同名） */
  icon?: string;
  /** 主题色 */
  color?: string;
  /** 探测/接入所需的外部命令名（用于展示修复指引） */
  command?: string;
  /** 未就绪时的安装 / 修复指引 */
  installHint?: string;
  /**
   * 结构化的获取方式（A71）。有它时界面按 method 出按钮；
   * 没有时退回 `installHint` 纯文字 —— 老条目不会因为缺字段而崩。
   */
  install?: AgentInstall;

  /* ── 产品族元数据（A68，全部可选）────────────────────────────────
   *
   * 解决的问题：同一个厂商可能有 agent / CLI / IDE，有国际版 / 国内版，
   * 光看 `name` 分不清「两个 Kimi 为什么是两个条目」「这个 Qoder 是哪个区的」。
   *
   * ⚠️ 与 `kind` 的区别：`kind` 是**我们怎么接**（sdk/cli/acp/mcp/http），
   * `surface` 是**产品本身是什么形态**。同一个产品可以既有 IDE 又有 CLI
   * （qoder / cursor / antigravity / kimi 都是），可通过运行组件或桌面端公开网关接入，
   * 所以 `surface` 永远不该出现 `ide`（见 verify:family 的断言）。
   *
   * 为什么把「机器键」和「官方显示名」分成两个字段：`authScope` 要参与唯一性断言
   * （必须稳定、不能有空格和标点），而界面上必须显示**厂商自己的叫法**
   * （腾讯叫「国内版/国际版」、Kimi 叫「中国站/国际站」），两者不能兼得。
   */

  /**
   * 产品族标识（机器可读，同族共用）。
   * 例：`kimi`（开放平台与 Kimi Code 同族）、`google`（Gemini 与 Antigravity 同族）。
   */
  family?: string;
  /** 产品族的**官方显示名**。例：`WorkBuddy`、`Kimi`、`火山方舟`。 */
  familyName?: string;
  /** 产品形态（≠ 接入方式 `kind`）。`ide` 是保留值，本项目不接。 */
  surface?: 'cli' | 'acp' | 'sdk' | 'http' | 'desktop' | 'ide';
  /** 凭据属于哪个市场。`any` = 不分区 / 跟随模型 provider / 本地运行。 */
  region?: 'cn' | 'intl' | 'any';
  /** 区域在**该厂商官方口径里**叫什么（腾讯「国内版」、Kimi「中国站」…）。 */
  regionName?: string;
  /**
   * 账号体系标识（机器可读）—— 决定**额度算谁的**。
   * 不同 `authScope` 必须是两条目：一个子进程只能持一份凭据，
   * 合成一条就是「切了等于没切」的假控件。
   */
  authScope?: string;
  /** 账号体系的官方叫法。例：`腾讯云账号`、`Kimi 开放平台 API Key`。 */
  authScopeName?: string;
  /** 此接入使用 API Key，即使 Agent 运行在本地 CLI 或 SDK 中。 */
  apiKeyOnly?: boolean;
  apiAccess?: { customEndpoint: boolean };
  /**
   * 运行时请求打到哪些主机（不含协议）。
   *
   * **不是**在定义表里另写一份：它由 `AgentDefinition.backendHosts` 在
   * `registry.toInfo()` 里派生出来。理由很直接 —— 这份数据是给用户看
   * 「我的请求到底发去哪」的，一旦有两份来源就一定会漂移，漂了就是骗人。
   * 本地子进程类 Agent（无固定端点）留空，界面上不显示这一行，不写「未知」。
   */
  endpointHosts?: string[];
  /**
   * 同族的其他条目（不含自己），由 `registry.toInfo()` 从定义表派生。
   *
   * 为什么放在后端算：资料页要回答的那个问题 ——「这两个 Kimi 到底是不是一回事」
   * —— 答案取决于**对方**的账号体系，而单个 descriptor 看不到别人。
   * 客户端自己算就得先拿到全量名册再按 family 过滤，多一处容易漂的重复逻辑；
   * 后端本来就持有全表，算一次给出去最省事也最准。
   */
  familyPeers?: Array<{
    id: string;
    name: string;
    /** 对方的账号体系：与自己的相同 = 共用额度；不同 = 额度不互通 */
    authScope?: string;
    regionName?: string;
  }>;
  /**
   * 同厂、但**没有接入**的另一个版本（A69 / PLAN §6 P2）。
   *
   * 与 `familyPeers` 的区别是「接没接」：peers 在名册里能点开，siblings 只有一句
   * 「检测到了，为什么没接」。之所以要暴露这个，是因为用户机器上装着
   * `~/.qoder-cn` / `~/.workbuddy-ai` 时，名册只有一个条目会让人以为「不支持」
   * 甚至「现在这条就是国际版」。
   *
   * 由 `familyHints.ts` 探测，**只在真的探测到时挂上**；探不到就不出现，
   * 不写「未知」占位。
   */
  localSiblings?: Array<{
    id: string;
    name: string;
    regionName: string;
    detectedPath: string;
    evidence: string;
    /** 没接入的具体原因（与 nextStep 互斥） */
    blockedBy?: string;
    /** 可接入时要用户准备什么 */
    nextStep?: string;
  }>;
  /**
   * 上次实际请求走的账号体系（目前只有 zcode 提供）。
   *
   * 措辞必须是「上次」：zcode 把当前 provider 存在加密字段里读不出来，
   * 所以这里给的是**使用记录**（`model_usage` 表），带时间与来源。
   */
  lastRequest?: {
    account: 'zai' | 'bigmodel' | 'custom' | 'unknown';
    accountLabel: string;
    model: string;
    at: string;
    source: string;
  };
}

/** Agent 的动态状态（每次探测更新）。 */
export interface AgentStatus {
  /** 仅在本机发现，尚未连接或校验登录。 */
  onDemand?: boolean;
  /** The resolved CLI advertised a per-invocation auto-approval flag. */
  nativeAutoApproval?: boolean;
  /** 本地配置变化时刷新模型清单，不把凭据文件信息传入前端。 */
  catalogRevision?: number;
  availability: AgentAvailability;
  /** 单聊和群聊分别配置时，单独报告群聊目标是否可用。 */
  groupReady?: boolean;
  /** 是否在本机找到可执行文件 */
  installed: boolean;
  /** 可执行文件绝对路径 */
  binaryPath?: string;
  /** 独立 CLI 可以存在，但 Clab 尚未找到接入要求的 SDK。 */
  sdkMissing?: true;
  /** SDK 入口已找到，当前平台的可执行文件缺失或损坏。 */
  sdkBinaryMissing?: true;
  transport?: 'cli';
  /** 找到的厂商桌面程序。可调用的运行时仍由 installed 表示。 */
  desktopInstallations?: { name: string; path: string }[];
  /** 厂商桌面端保存的登录标记，独立于当前接入通道的认证。 */
  desktopSignedIn?: boolean;
  /** 厂商命令或握手已确认当前接入通道的凭据可用。 */
  credentialVerified?: true;
  /** 版本号 */
  version?: string;
  /** 面向用户的状态说明（兼容旧消费者；新 UI 优先读下面两个字段） */
  message?: string;
  /**
   * 状态结论 token：只放「握手成功 / 检测到本地登录态 / 探测超时」这类结论。
   * 解释、限制、文件时间一律不进这里 —— 详情页主行只认这一档。
   */
  statusSummary?: string;
  /**
   * 状态说明 token：必要的排查提示（未校验 / 文件时间 / 等待秒数）。
   * 真实检测通过后由前端统一隐藏，避免陈旧提示冒充事实。
   */
  statusDetail?: string;
  /**
   * 需要登录时的认证地址。
   *
   * 单独一个字段而不是让前端从 message 里抠 URL：message 是给人看的
   * 自然语言，抠 URL 等于把解析规则藏进 UI；而且 address 里可能带
   * state 等一次性参数，抠错一个字符登录就失败。
   */
  authUrl?: string;
  /** 最近一次调用失败的原因（用于把运行时错误反馈到名册页） */
  lastError?: string;
  /** 探测时间（ISO） */
  probedAt: string;
  /**
   * P0：这份状态说明的溯源（来源 / 探测时刻 / 是否向服务方校验过）。
   *
   * 只对**声称读到登录态**的状态给（SDK 适配器）。CLI 的 `--version`
   * 探测不涉及账号与权益，硬塞一份溯源反而让每个 Agent 都多一行噪音。
   * `verified` 恒为 false：SDK 的 authenticate 只读 CLI 本地缓存。
   */
  provenance?: Provenance;
  /**
   * 探测动作本身的结果分类（A177）。
   *
   * 与 `availability` 是**两个维度**：availability 说的是「这个 Agent 现在能不能用」，
   * probeState 说的是「这次探测动作本身发生了什么」。
   * 典型冲突：SDK 冷启动 initialize 超时——availability 仍是 `needs-auth`
   * （看起来像没登录），但 probeState 是 `timeout`，界面必须说「探测超时」
   * 而不是「未登录」，否则用户会反复去登录一个其实已经登录好的账号。
   */
  probeState?: AgentProbeState;
  /**
   * P0：最近一次**运行期**失败的诊断归类（诊断分类学契约，shared/diagnostics）。
   *
   * 为什么只在运行期失败时存：探测侧的诊断由 `toAgentInfo` 从 availability
   ** 派生（探测结果是状态的本体），而运行期失败是比探测更新的事实——
   * 名册显示「在线」但上一轮 401 的情况必须以运行期为准（A222 的教训）。
   * canary（P1）落地后同样写这里，source 区分谁说的。
   */
  lastDiagnostic?: Diagnostic;
  /**
   * P1：最近一次真实健康度检测（canary）。checking → ok | failed。
   *
   * 与 lastDiagnostic 的分工：lastDiagnostic 是「最近一次失败」的事实，
   * lastCanary 是「最近一次主动检测」的事实——成功时它是**更新的好消息**，
   * 优先级合并（toAgentInfo 按 at 取最新）时它负责把过期的坏消息顶掉。
   */
  lastCanary?: CanaryState;
}

/**
 * 探测动作的结果分类（A177）。
 *
 * - `timeout`：探测在预算内没有返回（SDK 冷启动 / 网络挂起）
 * - `credential-invalid`：鉴权明确拒绝（401/403 / invalid key / token 过期）
 * - `probe-failed`：探测进程崩溃、权限拒绝或其它未分类错误
 * - `session-invalid`（A222）：本地登录态文件存在、但 CLI 仍要求重新登录
 *   —— 令牌过期 / 被另一个账号顶掉，**不是**「从未登录」。界面必须说
 *   「登录态失效」，否则用户会反复去登录一个本来就在的账号。
 */
export type AgentProbeState =
  | 'timeout'
  | 'credential-invalid'
  | 'probe-failed'
  | 'session-invalid';

/**
 * 权限模式与强制能力矩阵的类型，收敛在 `shared/types.ts`。
 *
 * 为什么要共享：前端要用同一份数据判断「该场景的约束落不落得了地」，
 * 两边各写一份必然漂移。这里只是再导出，外部 import 路径不变。
 */
import type { PermissionMode, PermissionSupport } from '../../shared/types.js';
import type { ScenarioTool } from '../../shared/scenarios.js';
import type { AnswerLanguage } from '../../shared/answer-language.js';
// P0 诊断分类学契约：可用性联合类型的本体 + 到诊断的映射都在 shared，
// 前后端共用同一份（防漂移纪律，见 AgentAvailability 注释）。
import type { ProbeAvailability, Diagnostic, DiagnosticClass, CanaryState } from '../../shared/diagnostics.js';
import { availabilityToDiagnostic } from '../../shared/diagnostics.js';
export type { ProbeAvailability };
export type { PermissionMode, PermissionSupport, ToolWhitelistSupport } from '../../shared/types.js';

/** 描述 + 状态，即 /api/agents 返回的条目。 */
export interface AgentInfo extends AgentDescriptor {
  status: AgentStatus;
  /**
   * 这个 Agent 的恢复指引（一句话）。
   *
   * 由注册表按定义表 id 挂上，随 `/api/agents` 下发；界面在非 ready 时展示。
   * 与 status.message 分开：message 说「现在怎么了」，这里说「下一步做什么」。
   */
  recoveryHint?: string;
  /**
   * A156：SDK 通道的厂商（`tencent` / `claude` / `codex`）。
   *
   * 前端只靠 `kind === 'sdk'` 会把 claude / codex 当成「吃平台模型清单」的
   * CodeBuddy 系，模型下拉里就会混进 WorkBuddy 的模型名。这里把定义表里的
   * `sdk.provider` 如实下发，前端才能只对 Tencent SDK 用平台清单。
   * 缺省 = 没写 provider（即 tencent），保持旧行为。
   */
  sdkProvider?: 'tencent' | 'claude' | 'codex' | 'opencode';
  /** P4-5：权限强制能力（UI 据此如实提示「该场景的只读约束落不了地」） */
  permissionSupport?: PermissionSupport;
  /**
   * 用户上传的自定义 Logo（A160）。缺省 = 用描述里的 `icon` 内置图标。
   *
   * 为什么由注册表在运行时挂、而不写进 descriptor：Logo 是**本机用户的选择**，
   * 不是这条 Agent 的固有属性 —— 写进定义表会让「恢复默认」变成改代码。
   */
  logoUrl?: string;
  /**
   * 最近一次 run 观测到的过程能力档（P2）。
   *
   * 与 `eventCapabilities`（声明）是两回事：这份是投影器数出来的事实。
   * 缺省 = 还没跑过 / 老库没记录 —— 界面据此显示「未观察到」，而不是
   * 把「不知道」画成「不支持」。
   */
  observedCapabilities?: CapabilityProfile;
  /**
   * 本机是否具备安装前置条件（A71）。只在 `install.requires` 需要时才挂上，
   * 免得 14 条都拖着一个空对象。界面据此把「跑这条命令会失败」提前说清，
   * 而不是让用户复制完才发现没装 Node。
   */
  installEnv?: InstallEnv;
  /**
   * P0：诊断契约的唯一出口（shared/diagnostics）。
   *
   * 取值优先级：运行期失败（status.lastDiagnostic，比探测新）>
   * availability 派生（探测结果是状态的本体）。canary（P1）落地后写
   * lastDiagnostic、source=canary，UI 消费方不用改。
   */
  diagnostic: Diagnostic;
  /**
   * P2：已核实的登录命令（定义表 `login` 原样透出）。缺字段 = 没核实，
   * UI 不画「打开登录」按钮（没有按钮好过有假按钮）。
   */
  login?: {
    command: string;
    args?: string[];
    acpMethodId?: string;
    ptyRequired?: boolean;
    note?: string;
    checkedAt: string;
    checkedFrom: string;
  };
  /**
   * P1：canary 状态原样下发（UI 显示「检测中…」与上次检测时间用）。
   * 结论本身已并入上面的 diagnostic（按 at 取最新），这里不再重复。
   */
  canary?: { state: CanaryState['state']; at: string };
}

// ============= 调用上下文 =============

/** Present only on user-controlled turns. Adapters expose a receiver while the
 * same invocation can still absorb input, and remove it before releasing it. */
export interface ActiveSteering {
  /** 'unavailable' guarantees no delivery. A thrown error means delivery is uncertain. */
  submit?: (message: string) => Promise<void | 'unavailable'>;
}

export interface SendContext {
  /** Only this turn's user input can supply Jimeng references, never generated group history. */
  jimengInput?: string;
  jimengTranscript?: string;
  mediaAction?: import('../../shared/media.js').MediaAction;
  steering?: ActiveSteering;
  /** Local only. Predictions never enter the agent message stream or transcript. */
  promptSuggestion?: import('../prompt-suggestions.js').SuggestionSource;
  /** Host-selected fallback. Browser requests cannot set this field. */
  sharedProviderFallbackId?: string;
  /** 本应用内的会话 ID */
  sessionId: string;
  /** 用户输入 */
  prompt: string;
  /** 当前用户消息以 /good-motion 显式选用共享技能。 */
  goodMotion?: boolean;
  /** 当前用户明确要求查会话历史，且已为此 Agent 开启主动检索。 */
  historySearchTool?: boolean;
  /** 纯净模式：不叠加 Clab 提示词包装、记忆/技能清单层与共享技能挂载。 */
  pureMode?: boolean;
  /** 系统提示词（并非所有 CLI 都支持，不支持则拼进 prompt） */
  systemPrompt?: string;
  /**
   * A209：本轮的回答语言（`auto` = 不注入任何指令）。
   *
   * 由**注册表**统一填（`server/agents/registry.ts` → `server/answer-language.ts`），
   * 适配器只负责拼到自己那条提示词里：
   *   · SDK / HTTP / Claude-SDK / ACP —— 追加到各自的 system prompt（不覆盖用户人设与项目记忆）
   *   · CLI —— `cli.ts` 不读 systemPrompt，改成给本轮 prompt 加前缀
   * 显式传 `'auto'` 表示「本轮不要指令」（群聊编排的内部阶段用），注册表不会覆盖。
   */
  answerLanguage?: AnswerLanguage;
  /** 工作目录 */
  cwd?: string;
  /**
   * A98：记忆作用域所用的目录 —— **只取会话自己绑定的那个 cwd，不做回落**。
   *
   * 为什么不复用上面的 `cwd`：`cwd` 在发送链路上会回落到 `process.cwd()`
   * （为了工具能正常跑，这是对的）。但记忆不能这么算：那样一个没绑目录的
   * 纯问答会话会莫名其妙吃进「后端进程所在仓库」的项目记忆 —— 用户在
   * 聊天窗口里问个常识问题，回答却按本仓库的规范来，比没有记忆更糟。
   *
   * `undefined` = 不注入项目层，只用全局记忆。外部或独立核对任务
   * 使用 false，跳过 Clab 的个人资料、全局与项目记忆，保留原工具权限。
   */
  memoryCwd?: string | false;
  /** 指定模型 */
  model?: string;
  /** Pi 本轮由共享模型服务生成的临时 provider 扩展。 */
  piProviderRuntime?: { providerId: string; extensionPath: string };
  /** Interpret a conversation against the supplied application state, without network tools. */
  conversationOnly?: boolean;
  /** Only interactive chat opts into reusable runtimes. */
  chatKind?: 'group' | 'direct';
  /** Private checkpoint for a regular group reply. Fall back only before submission. */
  groupMember?: { fullPrompt: string; detached?: boolean; fallbackId?: string; restoreDefault?: boolean };
  /** Mutable route shared across adapter copies. Rebuild history lazily only when resume is impossible before submission. */
  codexSync?: import('./codex-branch.js').CodexSync;
  directSession?: { fullPrompt: () => string; fallbackId?: string; detached?: boolean; unconfirmed?: boolean };
  /** Current user message explicitly requests a text answer without tools. Not an authorization decision. */
  textOnlyRequest?: boolean;
  /** A one-shot model request for material-only review, with no tools or context injection. */
  isolatedReview?: boolean;
  /** Do not substitute a configured service for the selected native account. */
  noProviderFallback?: boolean;
  /**
   * 推理/思考强度（档位值，如 `low` / `xhigh`）。
   *
   * 由模型的 `reasoning.levels` 约束取值 —— 前端只能从那里面选，
   * 不信任任意字符串（codex 传错的值会被 CLI 悄悄忽略，用户以为设了其实没有）。
   *
   * `undefined` = 不显式传参，用 CLI 自己的默认（等价于 config.toml 里那一行）。
   */
  reasoningEffort?: string;
  /** 上次调用返回的恢复令牌，用于续接上下文（CLI 的 --continue / --session） */
  resumeToken?: string | null;
  /** Restart continuations must never silently start another session. */
  requireNativeResume?: boolean;
  /** The imported native thread is the only authorized destination. */
  localThread?: boolean;
  /** Derived only from the persisted local thread link, never from a request body. */
  antigravityDesktop?: boolean;
  /**
   * A208：已经整理好的历史对话（只给**无状态**的 HTTP 直连接口用）。
   *
   * 为什么放在这里而不是让适配器自己读 chat.db：适配器不该知道库在哪；
   * 由服务端按 token 预算截好后喂进来，HTTP 适配器只负责翻译成各家的
   * messages / contents 结构。CLI 型适配器会忽略这个字段 —— 它们有自己的
   * 会话文件，再灌一份历史会把两套上下文搅在一起。
   */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /**
   * A106：由 CliAdapter 在**双向模式**下注入，告诉 buildArgs 切到 stdin 供数。
   *
   * 为什么经 ctx 传而不是适配器自己拼 argv：`--input-format stream-json`
   * 与 `--allowedTools`（variadic，必须收尾）存在位置冲突，只有 buildArgs
   * 知道该把哪个 flag 放在哪。适配器只负责「要不要双向」这个决定。
   */
  inputFormat?: 'text' | 'stream-json' | 'pi-rpc';
  /** 权限模式，映射到各 CLI 的审批参数 */
  permissionMode?: PermissionMode;
  /** Session changes affect subsequent host approval checks, not native launch settings. */
  liveApproval?: Readonly<{ mode?: PermissionMode }>;
  /**
   * Whose files and answers this turn may reuse. Built by the server.
   * `attachments` lists what the user sent in this conversation (read only).
   * `sessionId` is the conversation that holds "allow for this session" answers.
   */
  fileAccess?: Readonly<{ sessionId: string; attachments: () => readonly string[] }>;
  /** Enable the provider's web search for the research retrieval phase. */
  liveWebSearch?: boolean;
  /** 我的助理本轮可调用宿主提供的 Clab 受控能力（按轮 stdio MCP）。 */
  clabTools?: boolean;
  /**
   * 场景声明的工具白名单（**排他**语义）。
   *
   * - `undefined` → 不做限制（历史行为，保持兼容）
   * - `[]`        → 全部拒绝（场景承诺「不调用工具」）
   * - `['tools']` → 全部放行
   * - 其他        → 只放行列出的类别，判定见 `toolPolicy.ts`
   *
   * 由后端按 `scenarioId` 推导后填入，不信任前端传值。
   */
  allowedTools?: ScenarioTool[];
  /** 中止信号 */
  signal?: AbortSignal;
}

// Used only before a prompt has been submitted. A native delta must never
// become the initial prompt of a replacement thread.
export function withoutNativeSession(ctx: SendContext): SendContext {
  const direct = ctx.directSession;
  if (direct) direct.detached = true;
  if (ctx.groupMember) ctx.groupMember.detached = true;
  const prompt = direct?.fullPrompt() ?? ctx.groupMember?.fullPrompt ?? ctx.prompt;
  return { ...ctx, resumeToken: null, codexSync: undefined, prompt };
}

// ============= Provider 接口 =============

export type NativeHistoryEntry = {
  id: string; cwd: string; title: string; updated: number; created?: number; replay?: boolean;
};

export interface AgentProvider {
  /** Read-only discovery. An unknown handshake is never proof of resume support. */
  canResumeLocal?(): boolean | undefined;
  checkLocalResume?(id: string, cwd: string): Promise<boolean>;
  historyIndex?(projects?: readonly string[]): AsyncIterable<NativeHistoryEntry>;
  historyReplay?(id: string, cwd: string): Promise<Array<{ role: 'user' | 'assistant'; text: string }>>;
  readonly descriptor: AgentDescriptor;
  contextWindow?(model?: string): number | undefined;
  /** 探测本机可用性。应快速返回，不发起真实 LLM 调用。 */
  probe(): Promise<AgentStatus>;
  /** 发起一次调用，返回统一事件流。 */
  send(ctx: SendContext): AsyncIterable<AgentEvent>;
  /** 中止某个会话正在进行的调用 */
  abort(sessionId: string): void;
  /** 释放这个会话的厂商上下文。调用者须先确认会话空闲。 */
  resetSession?(sessionId: string): void | Promise<void>;
  /**
   * 回应一次 permission_request。
   * 只有可能产生该事件的适配器需要实现（目前是 SdkAdapter）。
   * @returns 是否命中了待处理的请求
   */
  resolvePermission?(requestId: string, decision: PermissionDecision): boolean;
  /**
   * 预热：在用户还没发消息之前，把「起进程」这段提前做掉。
   * 只有 SDK 系（常驻 CLI 进程）有意义；其他适配器实现为空即可。
   * 必须是「失败静默」的 —— 它只是优化，不能影响任何正常请求。
   */
  prewarm?(ctx: SendContext): void;
  /**
   * 用前凭据校验（可选）：只重读本地凭据文件，不发网络请求。
   *
   * 由注册表在「本会话第一次发消息」时调一次，把结果写回名册缓存，
   * 失效时撤回绿点。只有能廉价读盘判断的适配器才实现（Codex / Claude /
   * Kimi Code）；没有实现 = 不参与，避免把首字延迟拖长。
   */
  refreshCredential?(): AgentStatus | null;
  /**
   * 进程退出时回收本适配器持有的长驻资源（子进程 / 定时器）。
   * 只有会「跨轮存活」的适配器需要实现 —— 目前是 ACP 与 SDK 会话池。
   */
  dispose?(): void;
}

/**
 * 前端对权限请求的答复。
 *
 * 定义收敛到 `shared/permissions.ts`（P4）：带了 `optionId` 时适配器据此
 * 精确选中，`reasonCode` 用来区分「用户拒绝」与「超时 / 收尾 / 门禁」。
 */
export type { PermissionDecision, PermissionOption, PermissionReasonCode } from '../../shared/permissions.js';

// ============= 工具函数 =============

/** 把一个 provider 的 descriptor + status 组装成 API 返回结构 */
export function toAgentInfo(
  descriptor: AgentDescriptor,
  status: AgentStatus
): AgentInfo {
  const skills = descriptor.skills?.length
    ? descriptor.skills
    : descriptor.capabilities.map(capability => ({
        id: capability,
        ...SKILL_META[capability],
        tags: [capability],
        inputModes: ['text/plain'],
        outputModes: capability === 'image' || capability === 'video' ? ['text/plain', `${capability}/*`] : ['text/plain'],
      }));
  const candidates: Diagnostic[] = [];
  const canary = status.lastCanary;
  if (canary?.diagnostic) {
    candidates.push(canary.diagnostic);
  }
  if (canary && canary.state === 'ok') candidates.push({ class: 'ok', at: canary.at, source: 'canary' });
  if (status.lastDiagnostic) candidates.push(status.lastDiagnostic);
  const probe: Diagnostic = {
    class: availabilityToDiagnostic(status.availability),
    at: status.probedAt,
    source: 'probe',
    ...(status.lastError ? { detail: status.lastError } : {}),
  };
  // 握手、PATH 和本地凭据的启发式结果不能覆盖真实调用。
  // 明确的本地障碍（例如已卸载）仍可否定较早的成功。
  const inconclusive = probe.class === 'ok' || probe.class === 'unknown' ||
    status.probeState === 'timeout' || status.probeState === 'probe-failed';
  if (!candidates.length || !inconclusive) candidates.push(probe);
  candidates.sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0));
  const diagnostic = candidates[0]!;
  return {
    ...descriptor,
    skills,
    status: diagnostic.source === 'probe' ? status : {
      ...status,
      // Inconclusive pings are visible but must not block a locally ready CLI.
      availability: diagnostic.source === 'canary' && (diagnostic.class === 'unknown' || diagnostic.class === 'degraded')
        ? status.availability : CALL_AVAILABILITY[diagnostic.class],
      probeState: undefined,
      lastError: diagnostic.detail,
    },
    diagnostic,
    ...(canary ? { canary: { state: canary.state, at: canary.at } } : {}),
  };
}

const CALL_AVAILABILITY: Record<DiagnosticClass, AgentStatus['availability']> = {
  ok: 'ready',
  auth_missing: 'needs-auth',
  auth_expired: 'needs-auth',
  quota: 'unknown',
  network: 'unreachable',
  binary_broken: 'needs-setup',
  not_installed: 'needs-setup',
  degraded: 'unknown',
  unknown: 'unknown',
};

/** 未探测时的初始状态 */
export function unknownStatus(): AgentStatus {
  return {
    availability: 'unknown',
    installed: false,
    probedAt: new Date().toISOString(),
  };
}
