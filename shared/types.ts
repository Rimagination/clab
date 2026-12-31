/**
 * 前后端共享的类型（只有类型，没有任何运行时依赖）。
 *
 * 为什么需要这一层：`PermissionMode` 与 `PermissionSupport` 原本在
 * `src/types.ts` 与 `server/agents/types.ts` 里**各写一份**。当初是刻意的
 * （前端不能 import server 模块），但代价是两份定义会漂移 —— 而 P4-5 之后
 * 前端要靠 `PermissionSupport` 判断「这个场景的约束落不落得了地」，
 * 后端要靠同一份数据决定怎么下发，**两边必须严格同构**。
 *
 * 所以收敛到这里，两边各自 `export type { … }` 再导出，外部 import 路径不变。
 *
 * ⚠️ 本文件只允许放**类型与纯常量**，不许 import 任何 server/ 或 src/ 模块，
 *    否则会重新引入环依赖。
 */

/** 权限模式，映射到各 CLI 的审批/沙箱参数 */
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';

/**
 * 工具白名单的强制能力（P4-5）。
 *
 * 「工具白名单」= 场景声明只允许某几类工具时，适配器能不能真的拦住其余工具。
 * 这和 `PermissionSupport.enforced`（权限模式）是两件事：
 * 一个 Agent 可能能强制只读，却不能按类别裁剪工具。
 */
export interface ToolWhitelistSupport {
  /** 是否真的能按场景声明的类别拦截工具调用 */
  enforced: boolean;
  /** 不能强制时给用户看的一句话（必须写明依据） */
  limitation?: string;
}

/**
 * 某个 Agent 的**真实**强制能力（P4-5）。
 *
 * 声明它而不是默默忽略，是因为「忽略」会让用户以为约束已生效。
 * 具体数值由 `server/agents/permissions.ts` 维护，且每条都要有实测依据。
 */
/**
 * 会话切换权限对正在执行的一轮的作用。
 * live = 后续工具调用立即按新权限处理，turn = 下一条消息起生效，
 * fixed = 本轮权限由流程规定（如只读评审），不跟随会话。
 */
export type RunPermissionScope = 'live' | 'turn' | 'fixed';

export interface PermissionSupport {
  /** 具备实际执行路径的模式，其他显式模式在调用前拦截。 */
  enforced: PermissionMode[];
  /** 纯文本提供方没有本机工具或审批通道。 */
  textOnly?: boolean;
  /** 默认模式沿用外部会话，Clab 不能为它覆盖审批策略。 */
  externallyManaged?: boolean;
  /** 无法完整强制时给用户看的一句话 */
  limitation?: string;
  /** 原生名称相似但做不到所选模式的约束。 */
  deviates?: PermissionMode[];
  /** 工具白名单的强制能力；缺省视为「不能强制」 */
  toolWhitelist?: ToolWhitelistSupport;
}
