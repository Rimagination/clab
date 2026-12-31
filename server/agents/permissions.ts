/** Runtime capability contract shared by the roster, routing and execution.
 * A mode must be backed by the native adapter or the host approval bridge.
 * Tool category restrictions are independent of approval mode.
 */
import { findDef } from './definitions.js';
import { nativeRestrictions } from './native-modes.js';
import type { AgentDescriptor, PermissionMode, PermissionSupport, SendContext } from './types.js';
import { blocksPermissionMode, enforcementGap, getScenario, PERMISSION_MODE_LABEL, restrictsDangerousTools } from '../../shared/scenarios.js';

export type { PermissionSupport };

export { codexSandboxFor, type CodexSandbox } from './definitions.js';

const FULL: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const qoderSupport: PermissionSupport = {
  enforced: ['default', 'acceptEdits', 'bypassPermissions'],
  limitation: '只读需要支持限制工具和 MCP 的 Qoder 1.2.6 或更高兼容版本',
  toolWhitelist: {
    enforced: false,
    limitation: 'Qoder CLI 内部处理工具调用，适配器无法按场景类别拦截工具。',
  },
};

/**
 * Agent id → 能力矩阵。
 * 未列出的 Agent 一律按「不支持任何强制」处理（保守方向：宁可少承诺）。
 *
 * `toolWhitelist` 单独一列，因为「能强制权限模式」和「能按类别裁剪工具」
 * 是两件事 —— 一个 Agent 可能能进只读沙箱，却没有工具级开关。
 */
const MATRIX: Record<string, PermissionSupport> = {
  'jimeng-canvas': { enforced: FULL, toolWhitelist: { enforced: true } },
  'jimeng-drama': { enforced: FULL, toolWhitelist: { enforced: true } },
  // SDK 适配器把 permissionMode 原样交给 SDK，并用 canUseTool 回调做逐次审批
  workbuddy: {
    enforced: FULL,
    toolWhitelist: {
      enforced: true,
      // 说明边界而不是含糊过去：SDK 对**不需要授权**的只读工具（如 Read/Grep）
      // 可能直接放行、不经过 canUseTool。这不影响白名单的有效性 ——
      // 需要拦的是会改磁盘/执行命令的那批工具，而它们恰恰必须走授权回调。
      limitation: '仅对会触发授权的工具生效（只读工具由 SDK 自动放行，不在拦截目标内）',
    },
  },

  // definitions.ts 的 geminiApproval() 映射到 --approval-mode。
  // gemini 0.63.0 --help 实测四值：default=逐次询问 / auto_edit=自动批编辑 /
  // yolo=全放行 / plan=只读，四档一一对应，含 default。
  //
  // 曾经的 bug（2026-10-17 修复）：default 被映射成 plan（只读），造成
  // 「工作场景 + gemini → 改不了文件」的困惑。已按 gemini 自己的语义修正。
  // 运行期注意：`-p` 非交互子进程无法应答审批提示，gemini 对 default 档位
  // 自行 fail-closed（需要审批的不放行）—— 那是 CLI 的行为，我们不再替它改语义。
  gemini: {
    enforced: FULL,
    toolWhitelist: {
      enforced: false,
      // `gemini --help` 里确实有 --allowed-tools，但已被标注 DEPRECATED；
      // 且本机 gemini 后端不可达（代理拦截），改了无法实测。不声称支持。
      limitation: '`--allowed-tools` 在 gemini 中已标记废弃，且本机不可达无法实测，故未采用',
    },
  },

  // 本次新增：映射到 -s/--sandbox（--help 实测 read-only/workspace-write/danger-full-access）
  codex: {
    enforced: FULL,
    toolWhitelist: {
      enforced: false,
      // codex 只有沙箱级别（管写盘/网络），没有「允许哪些工具」的开关
      limitation: 'codex 只有沙箱级别（-s），没有工具级白名单，只能约束写盘与网络',
    },
  },

  // ZCode 0.17.1 rejects ordinary writes and shell redirection in native plan
  // mode. Clab also removes ExitPlanMode for the duration of a read-only turn.
  zcode: {
    enforced: ['default', 'plan', 'bypassPermissions'],
    limitation: '自动编辑需要支持 edit 模式的 ZCode 版本',
    toolWhitelist: { enforced: false, limitation: 'ZCode 按原生计划模式校验工具权限，Clab 未适配完整的工具类别白名单。' },
  },
  // cursor-agent -f / --yolo. Workspace trust alone does not grant tool access.
  cursor: {
    enforced: ['default','bypassPermissions'],
    limitation: 'Cursor 的计划模式不能保证只读，且不支持只自动批准文件编辑',
    toolWhitelist: { enforced: false, limitation: 'Cursor CLI 不支持按场景限制工具类别。' },
  },

  // Only versions with an explicit built-in tool list and strict MCP restriction support read-only.
  qoder: qoderSupport,
  'qoder-cn': qoderSupport,

  opencode: {
    enforced: ['default', 'bypassPermissions'],
    limitation:
      '只读和自动编辑需要支持独立权限配置的 OpenCode 2.6.7 或更高兼容版本',
    toolWhitelist: {
      enforced: false,
      limitation: 'opencode 没有工具级开关（`opencode run --help` 实测无相关参数）',
    },
  },

  hermes: {
    enforced: ['default', 'acceptEdits', 'bypassPermissions'],
    limitation:
      'ACP 只提供交互式审批（session/request_permission），没有只读模式；工具是否放行取决于 Hermes 自身策略',
    toolWhitelist: {
      enforced: true,
      // ACP 的授权请求是我们回的包，所以能在这一层直接拒绝；
      // 但「不发起授权请求」的工具（如纯思考）无从拦截。
      limitation: '仅对发起 session/request_permission 的工具生效',
    },
  },

  // claude 2.1.291 --help 实测：--permission-mode 有 acceptEdits / auto /
  // bypassPermissions / manual / dontAsk / plan 六值，四档权限模式全部可落地
  // （default → manual，语义同为「逐次询问」）；--allowedTools 收 variadic 工具名，
  // 工具名逐个在 claude.exe 里 grep 验证过（Read/Write/Edit/Glob/Grep/
  // NotebookEdit/Bash/WebSearch/WebFetch）。
  //
  // ⚠️ 运行期未经真实验证：本机 claude 未登录（需 `claude` → `/login`），
  // 无法发起一次真实调用；声称的依据是 --help 证据 + buildArgs 反证断言
  // （verify:permission 逐条核对产出参数）。登录后建议补一次真机冒烟。
  claude: {
    enforced: FULL,
    toolWhitelist: {
      enforced: true,
      limitation:
        'argv 无法表达「一个工具都不许」（空名单跳过 --allowedTools，由只读模式兜底）；["tools"] 按语义不限制；运行期未真实验证（本机未登录）',
    },
  },

  // agy 1.5.18 ACP reports default / accept-edits / auto / plan via session config.
  // Its plan mode still writes. Newer versions run read-only with deny rules, see antigravity-readonly.ts.
  antigravity: {
    enforced: ['default', 'acceptEdits', 'bypassPermissions'],
    deviates: ['plan'],
    limitation: '只读需要 Antigravity CLI 1.6.6 或更高兼容版本',
    toolWhitelist: {
      enforced: true,
      limitation: '仅对发起 session/request_permission 的工具生效',
    },
  },

  'mimo-desktop': {
    enforced: [], externallyManaged: true,
    limitation: '工具权限由 MiMo Desktop 的目标会话管理，请在桌面端设置并处理审批',
    toolWhitelist: { enforced: false, limitation: 'MiMo Desktop 网关不支持按轮限制工具。' },
  },

  pi: {
    // Print mode runs built-in tools without an approval dialog. Newer Pi can
    // isolate read and edit tools independently of external extensions and MCP.
    enforced: ['default','bypassPermissions'],
    limitation: '只读和自动编辑需要支持工具白名单及禁用 MCP 的 Pi 1.11 或更高兼容版本',
    toolWhitelist: { enforced: false },
  },
  kimicli: {
    // kimi -p always uses auto. --yolo, --auto and --plan conflict with -p.
    enforced: ['bypassPermissions'],
    limitation: 'Kimi Code 的非交互模式固定自动执行，请明确选择完全访问或更换成员',
    toolWhitelist: { enforced: false },
  },
  trae: { enforced: FULL, toolWhitelist: { enforced: false } },
  'grok-build': { enforced: FULL, toolWhitelist: { enforced: false } },
  deveco: {
    enforced: ['default'],
    limitation: 'DevEco 仅在本机 run 命令明确支持 --auto 时可用完全访问',
    toolWhitelist: { enforced: false },
  },
};

/** 取某个 Agent 的能力矩阵。未知 Agent → 不支持任何强制。 */
export function permissionSupportFor(agentId: string, version?: string, nativeAutoApproval?: boolean,
  kind = findDef(agentId)?.descriptor.kind): PermissionSupport {
  if (kind === 'http') return {
    enforced: ['default','plan'], textOnly:true, limitation: '此 API 通道不执行本机工具，权限模式不影响文本回复',
    toolWhitelist: { enforced: false },
  };
  if (agentId === 'deveco' && nativeAutoApproval)
    return { ...MATRIX.deveco, enforced:['default','bypassPermissions'], limitation:'此版本 DevEco 只支持默认模式和完全访问' };
  if (agentId === 'opencode' && nativeAutoApproval === false)
    return { ...MATRIX.opencode, enforced:['default'], limitation:'未检测到 OpenCode 的 --auto 选项，请更新 OpenCode 或选择默认模式' };
  if (nativeRestrictions(agentId,version)) {
    return { enforced: FULL, toolWhitelist: MATRIX[agentId].toolWhitelist };
  }
  if (Object.hasOwn(MATRIX, agentId)) return MATRIX[agentId]!;
  if (kind === 'acp') {
    return {
      enforced: ['default','acceptEdits','bypassPermissions'],
      limitation: '此客户端仅把需要审批的工具交给 Clab，无法保证只读',
      toolWhitelist: { enforced: true, limitation: '仅对发起审批请求的工具生效' },
    };
  }
  return { enforced: [], limitation: '未知 Agent，不声称支持任何强制' };
}

/**
 * 运行中切换权限，对这一轮后续的工具调用是否生效。
 *
 * 只有逐次交给 Clab 审批的客户端做得到。以原生只读启动的客户端自己拦截写入，
 * Antigravity 的自动编辑也由它自己放行，这两种要到下一条消息才变。
 */
export function followsLiveMode(agentId: string, ctx: Pick<SendContext, 'liveApproval' | 'permissionMode' | 'conversationOnly' | 'antigravityDesktop'>): boolean {
  if (!ctx.liveApproval || ctx.conversationOnly || ctx.antigravityDesktop || ctx.permissionMode === 'plan') return false;
  if (agentId === 'antigravity') return ctx.permissionMode !== 'acceptEdits';
  return agentId === 'claude' || agentId === 'workbuddy' || findDef(agentId)?.descriptor.kind === 'acp';
}

/** 该 Agent 能否真的强制某个权限模式 */
export function canEnforce(agentId: string, mode: PermissionMode, version?: string): boolean {
  return permissionSupportFor(agentId,version).enforced.includes(mode);
}

/** Check the requested mode before handing a prompt to a native process. */
export function modeUnavailable(agent: AgentDescriptor,
  ctx: Pick<SendContext, 'permissionMode' | 'isolatedReview' | 'conversationOnly' | 'allowedTools'>, version?: string, nativeAutoApproval?: boolean) {
  if (agent.kind==='http' || agent.kind==='mock' || ctx.isolatedReview || ctx.conversationOnly) return;
  const mode=ctx.permissionMode ?? 'default';
  const support=permissionSupportFor(agent.id,version,nativeAutoApproval,agent.kind);
  if (blocksPermissionMode(mode, support)) {
    return `${agent.name} 无法执行「${PERMISSION_MODE_LABEL[mode]}」，本轮未调用。${support.limitation ?? '请切换权限或更换成员。'}`;
  }
  if ((agent.id==='opencode'||agent.id==='deveco') && mode==='bypassPermissions'
      && ctx.allowedTools && restrictsDangerousTools(ctx.allowedTools))
    return `${agent.name} 的自动审批无法同时遵守本场景的工具限制，本轮未调用。请更换成员或调整场景。`;
}

/**
 * 「这个场景要求的约束，当前 Agent 落不了地」时的提示文案；能落地则返回 null。
 *
 * ⚠️ 判据**不在本文件实现**，而是直接复用 `shared/scenarios.ts` 的
 *    `enforcementGap()` —— 场景定义已经前后端共享，UI 与后端调用的就是同一个函数。
 *
 * 之前这里是**第二份实现**（因为前端不能 import server 模块），靠
 * `verify:permission` 做逐字比对来防漂移。现在共享层消除了根因：
 * 只有一份实现，就不存在「两份写得不一样」的可能。
 */
export function describeEnforcementGap(
  agentId: string,
  scenarioId: string | undefined
): string | null {
  return enforcementGap(getScenario(scenarioId), permissionSupportFor(agentId));
}
