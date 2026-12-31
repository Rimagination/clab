/**
 * SDK 系适配器共用的工具审批桥。
 *
 * ## 为什么抽成一处
 *
 * `@tencent-ai/agent-sdk` 与 `@anthropic-ai/claude-agent-sdk` 都提供
 * `canUseTool` 回调，形状几乎一致（toolName / input / options →
 * allow|deny）。审批逻辑里夹着四道**安全闸门**：
 *
 *   1. 场景工具白名单（`toolPolicy`）
 *   2. 高危门禁、用户规则与文件范围（`permission-gate`）
 *   3. bypass 模式放行（只表示「不弹窗」，不等于「连高危也放」）
 *   4. 本会话的「始终允许 / 始终拒绝」记忆
 *
 * 顺序本身就是安全约束（记忆必须在门禁之后，bypass 必须在白名单之后）。
 * 如果两个适配器各写一份，任何一次调整只改到其中一处都会让另一条通道
 * 悄悄变松 —— 这类分叉在生产里表现为「同一个场景，换个 Agent 就能删库」。
 * 所以收敛到这一个函数，两家 SDK 只负责把回调接进来。
 *
 * ## 返回值为什么用本地类型
 *
 * 两家的 `PermissionResult` 都兼容 `{behavior:'allow'|'deny', ...}`，
 * 但各自还带一堆自家字段。这里只产出公共子集，调用方按自己的类型收窄，
 * 避免把某一家 SDK 的类型泄漏进通用层。
 */

import { randomUUID } from 'node:crypto';
import type { AsyncQueue, PendingReplies } from '../channel.js';
import { decideToolAccess, isFileEdit, toolApprovalMode } from '../toolPolicy.js';
import { evaluateToolCall } from '../permission-gate.js';
import { commandOf } from '../file-access.js';
import { fileApproval } from '../file-grants.js';
import { currentPermissionRules } from '../../permission-rules.js';
// 「该 Agent 永久」的落库查询（2026-11-12 变体 A）。带失效式缓存，
// 命中即自动放行 —— 但只能省「问用户」，省不掉它前面的每一道门禁。
import { hasAgentGrant } from '../../permission-grants.js';
import {
  buildDenialMessage,
  reasonCodeOfKind,
  type PermissionOption,
} from '../../../shared/permissions.js';
import type { AgentEvent, PermissionDecision, SendContext } from '../types.js';
import { isKbMcpTool, KB_MCP_ALLOWED_TOOL_IDS } from '../../kb/tool.js';
import { isClabMcpTool } from '../../../shared/assistant-control.js';

/** 两家 SDK 都认的最小审批结果 */
export type ToolApproval =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message?: string };

/** 「本会话始终允许 / 始终拒绝」的记忆槽 */
export interface ApprovalMemory {
  allow: Set<string>;
  deny: Set<string>;
}

/** Start a fresh slot when the mode changes, even without a resume token.
 * A late reply to the old turn can only update its own slot. */
export class SessionApprovals extends Map<string, ApprovalMemory & { mode: SendContext['permissionMode'] }> {
  forTurn(sessionId: string, mode: SendContext['permissionMode'] = 'default'): ApprovalMemory {
    const previous = this.get(sessionId);
    if (previous?.mode === mode) return previous;
    const next = { mode, allow: new Set<string>(), deny: new Set<string>() };
    this.set(sessionId, next);
    return next;
  }
}

export interface ApprovalBridgeDeps {
  queue: AsyncQueue<AgentEvent>;
  replies: PendingReplies<PermissionDecision>;
  memory: ApprovalMemory;
  ctx: SendContext;
  sessionId: string;
  /**
   * 发起方的 Agent id（2026-11-12 持久授权）。授权键是 agentId + toolName，
   * 没有它就查不了表 —— 缺省时跳过持久授权检查，照旧弹卡
   * （宁可多问，不做查不到键的乐观放行）。
   */
  agentId?: string;
  /** 前端可选的答复档位（WorkBuddy 与 Claude 用同一套 SDK 档位） */
  options: readonly PermissionOption[];
  /** 等待上限；与前端倒计时一致 */
  expiresInMs: number;
}

/**
 * Clients open many files without asking the host, so `canUseTool` never sees
 * them. Both SDKs run this before each tool and then ask the host for the
 * calls that need a decision. The bridge below still makes that decision.
 */
export function needsHostApproval(ctx: SendContext, toolName: string, input: unknown): boolean {
  if (isKbMcpTool(toolName) || isClabMcpTool(toolName)) return false;
  return evaluateToolCall({
    toolName,
    input: input && typeof input === 'object' ? input as Record<string, unknown> : {},
    cwd: ctx.cwd,
    rules: currentPermissionRules(),
    mode: toolApprovalMode(ctx),
    attachments: ctx.fileAccess?.attachments,
  }).decision !== 'allow';
}

export const ASK_HOST = { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'ask' as const } };

/** Native mode for clients whose approvals come to Clab. Editing and full
 * access are decided per call here, so a change during the turn applies to the
 * next tool. Read-only stays native, because the client also blocks writes. */
export function hostApprovedMode(mode: SendContext['permissionMode']): 'default' | 'plan' {
  return mode === 'plan' ? 'plan' : 'default';
}

/**
 * 建一个 `canUseTool` 处理器。
 *
 * 调用方每次 send() 建一个（闭包里的 queue 与 ctx 都是本轮专属），
 * 但 memory 由适配器按会话持有 —— 跨轮生效正是「始终允许」的语义。
 */
export function createCanUseToolBridge(
  deps: ApprovalBridgeDeps
): (toolName: string, input: Record<string, unknown>, options?: { toolUseID?: string }) => Promise<ToolApproval> {
  const { queue, replies, memory, ctx, sessionId, agentId, options, expiresInMs } = deps;

  return async (toolName, input, toolOptions) => {
    // 宿主只为本轮显式选择的对话历史授予只读检索。优先于会话权限与持久授权。
    if (isKbMcpTool(toolName)) {
      return ctx.historySearchTool && KB_MCP_ALLOWED_TOOL_IDS.some(name => name === toolName)
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: '本轮未授权使用该知识库工具。' };
    }
    if (isClabMcpTool(toolName)) {
      return ctx.clabTools && !ctx.conversationOnly
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: '本轮未接入 Clab 受控工具。' };
    }

    // ---- P4-5 工具白名单：先于任何放行判断 ----
    //
    // 顺序很关键：白名单是**场景约束**，`bypassPermissions` 只是「不弹审批」。
    // 若把 bypass 放在前面，用户选了「问答」（白名单为空）再切到全放行，
    // 就等于白名单形同虚设。
    const gate = decideToolAccess(ctx.allowedTools, toolName);
    if (!gate.allowed) {
      console.log(
        `[SDK] 工具被场景白名单拦截: ${toolName} (category=${gate.category ?? 'unlisted'})`
      );
      // 两段式：先定性「不是工具故障」，再给替代路径 —— 否则模型会重试
      return {
        behavior: 'deny',
        message: buildDenialMessage('rule_blocked', gate.reason),
      };
    }

    // ---- A40 权限门禁（规则匹配 + Bash 分类器 + 路径越界）----
    // 放在 bypass 判断**之前**：全放行的含义是「不弹窗问人」，
    // 不是「连 rm -rf / 也照跑」。后者由门禁的 dangerous 一档负责，
    // 任何模式都拦。工作目录外的文件与凭据文件只在完全访问下免问。
    const mode = toolApprovalMode(ctx);
    const verdict = evaluateToolCall({
      toolName,
      input: (input ?? {}) as Record<string, unknown>,
      cwd: ctx.cwd,
      rules: currentPermissionRules(),
      mode,
      attachments: ctx.fileAccess?.attachments,
    });
    if (verdict.decision === 'deny') {
      console.log(`[SDK] 门禁拦截 ${toolName}: ${verdict.rule} — ${verdict.reason ?? ''}`);
      return {
        behavior: 'deny',
        message: buildDenialMessage('rule_blocked', verdict.reason ?? verdict.rule),
      };
    }

    // Respect an explicit session denial before any automatic grant.
    if (memory.deny.has(toolName)) {
      return {
        behavior: 'deny',
        message: buildDenialMessage('user_denied_always', toolName),
      };
    }

    // 全放行模式直接过（risky 也不问了 —— 用户已经表态）
    if (mode === 'bypassPermissions') {
      return { behavior: 'allow', updatedInput: input };
    }

    // 文件范围要用户单独表态：下面几种针对整个工具的放行都不能代答。
    const file = verdict.decision === 'ask' && verdict.files
      ? fileApproval(ctx, agentId ?? '', mode, { toolName, command: commandOf(input ?? {}), cwd: ctx.cwd }, verdict.files)
      : undefined;
    if (file?.granted) return { behavior: 'allow', updatedInput: input };

    // 用户规则明示允许（A40 的 auto）：到这一步已经过完高危检查，
    // 不必再为「已经表过态的工具」反复弹窗。内置分类器的 risky 不享受
    // 这个待遇 —— 它只负责解释，不负责免问。
    if (!file && (verdict.auto || (mode === 'acceptEdits' && isFileEdit(toolName)))) {
      return { behavior: 'allow', updatedInput: input };
    }

    // ---- 2026-11-12 持久授权（「该 Agent 永久」）----
    // 位置在**门禁之后、会话 deny 记忆之后**：授权只能省掉「问用户」这一步，
    // 高危载荷（rm -rf 类）在它前面已经被门禁拦下；用户本会话里点过
    // 「始终拒绝」的工具也不被更早的持久授权翻案 —— 最近、最明确的表态优先。
    // 命中即走与手动允许完全相同的应答路径（allow），并留一条叙述进轨迹
    // （NoteBlock）：审计可见，但不落成一条假消息。
    if (!file && agentId && hasAgentGrant(agentId, toolName)) {
      console.log(`[SDK] 持久授权命中，自动放行: ${agentId} · ${toolName}`);
      queue.push({
        type: 'note',
        text: `权限：已授权范围自动放行（${agentId}：${toolName}）`,
        level: 'info',
      });
      return { behavior: 'allow', updatedInput: input };
    }

    if (!file && memory.allow.has(toolName)) {
      return { behavior: 'allow', updatedInput: input };
    }

    const choices = file?.options ?? options;
    const requestId = randomUUID();
    queue.push({
      type: 'permission_request',
      requestId,
      permissionMode: mode,
      toolUseId: toolOptions?.toolUseID,
      toolName,
      input: (input ?? {}) as Record<string, unknown>,
      // 弹窗上要显示「为什么问这一句」，否则用户只看到一堵墙
      risk: verdict.risk,
      rule: verdict.rule,
      gate: verdict.files?.kind,
      // A132：把服务端的兜底时刻如实带下去，前端才能画倒计时而不是自己猜。
      expiresAt: Date.now() + expiresInMs,
      options: [...choices],
    });

    // 挂起，直到前端 POST /api/permission-response
    const decision = await replies.register(
      requestId,
      () => ({ behavior: 'deny', reasonCode: 'timeout' }) as PermissionDecision,
      expiresInMs,
      // 归属到会话：别的会话收尾时不能把我的待答复项清掉
      sessionId,
      // 会话结束与超时是两件不同的事，原因码不能互相冒充
      () => ({ behavior: 'deny', reasonCode: 'cancelled' }) as PermissionDecision
    );

    const chosen = decision.optionId
      ? choices.find(o => o.id === decision.optionId)
      : undefined;
    const kind = chosen?.kind;

    if (decision.behavior === 'allow') {
      if (kind === 'allow_always') file ? file.remember() : memory.allow.add(toolName);
      return { behavior: 'allow', updatedInput: input };
    }

    const code =
      (kind && reasonCodeOfKind(kind)) || decision.reasonCode || 'user_rejected';
    if (code === 'user_denied_always') memory.deny.add(toolName);
    return {
      behavior: 'deny',
      message: buildDenialMessage(code, decision.message || toolName),
    };
  };
}
