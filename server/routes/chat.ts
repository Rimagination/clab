/**
 * 聊天 API。
 *
 * F0-02②③：从 server/index.ts 原样迁出，行为零改动（整区含注释逐行搬运）。
 * 49 条路由（会话消息流、群聊、工作流、停止/恢复、历史、SSE 投影）。
 * index.ts 模块内的可变状态经 deps 显式注入（见 CustomAgentRoutesDeps 先例）。
 */

import type { Express } from 'express';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { cloneSshWorkspaceProject } from '../ssh-workspace-project.js';
import path from 'node:path';
import { v4 as uuidv4, validate as isUuid } from 'uuid';
import * as db from '../db.js';
import { registerChatFollowups } from '../chat-followups.js';
import { GroupSuggestions, registerPromptSuggestions, SuggestionSource } from '../prompt-suggestions.js';
import { startSseHeartbeat } from '../sse-heartbeat.js';
import { claimContinuation, trackContinuation, validContinuation } from '../turn-continuations.js';
import { GROUP_TURN_IDLE_TIMEOUT_MS } from '../../shared/timing.js';
import {
  BUILTIN_NOTE,
  PERMISSION_RULES_PATH,
  loadPermissionRules,
  savePermissionRules,
} from '../permission-rules.js';
import type { ExtensionItem, ExtensionKind, ExtensionSource } from '../extensions/store.js';
import {
  acceptSource as extAcceptSource,
  applyNormalized as extApplyNormalized,
  deleteItem as extDeleteItem,
  findItem as extFindItem,
  listItems as extListItems,
  listSkillLabels,
  listSources as extListSources,
  listTargets as extListTargets,
  revertNormalized as extRevertNormalized,
  stats as extStats,
  toggleEnabled as extToggleEnabled,
  toggleKindEnabled as extToggleKindEnabled,
  updateLocal as extUpdateLocal,
} from '../extensions/store.js';
import { runImport as extRunImport, refreshItem as extRefreshItem, redactConfig, scanAllMcp } from '../extensions/import.js';
import { applyHits as extApplyHits } from '../extensions/normalize.js';
import { buildMcpConfig, safeAgentId } from '../extensions/distribute.js';
import { applyDrift as extApplyDrift, resolveDrift, scanDrift as extScanDrift } from '../extensions/drift.js';
import { mcpEmbeddedLogo, skillLogo } from '../extensions/logo.js';
import { linkSkill, linkSkills } from '../extensions/link-skill.js';
import { manageSkills, skillInstalls, undoSkill } from '../extensions/skill-management.js';
import { checkUpstream, updateUpstream } from '../extensions/skill-upstream.js';
import { isNativeKnowledgeExtension, requestsGoodMotion } from '../extensions/inject.js';
import {
  canLinkSkills,
  distributableTargetCount as extDistributableTargetCount,
  MATRIX_STATES as EXT_MATRIX_STATES,
  MODE_LABEL as EXT_MODE_LABEL,
  TARGETS as EXT_TARGETS,
} from '../extensions/targets.js';
import { errorTextOfBlocks, textOfBlocks, toolCallsOfBlocks, type Block, type RunEvent } from '../../shared/blocks.js';
import { findDanglingTurn, findLocalDanglingTurn, opencodeSessionDirectory, sameDirectory } from '../dangling.js';
import { isContinueRequest } from '../../shared/conversation-continue.js';
import { isAutoSessionTitle } from '../../shared/session-title.js';
import { getScenario, isPermissionMode, PERMISSION_MODE_LABEL } from '../../shared/scenarios.js';
import { parsePermissionBody } from '../../shared/permissions.js';
import { runHub, publishRunEvent, isSessionWorkActive, hasActiveWork } from '../run-hub.js';
import { sessionMoving, withWorkspaceWork, stopWorkspaceRequest } from '../workspace-activity.js';
import { followsLiveMode } from '../agents/permissions.js';
import { fileAccessFor, rememberUserAttachments } from '../attachment-access.js';
import { clearFileGrants } from '../agents/file-grants.js';
import { parseChatInvite } from '../../shared/chat-invite.js';
import { beginRunTiming, isFirstContentEvent, noteFirstContent, observeTurnText, takeRunTiming } from '../agents/runTimingMeta.js';
import { classifyProviderFailure, mergeProviderReceipt, retainProviderFailure, type TurnProviderReceipt } from '../../shared/turn-provider-receipt.js';
import { isNativeSessionMissingError } from '../../shared/diagnostics.js';
import type { TurnUsageReport } from '../../shared/turn-usage.js';
import { listPendingPermissionMeta, peekPendingPermissionMeta, resolvePermissionOnce } from '../agents/permissionMeta.js';
import { registry } from '../agents/registry.js';
import { describeOpenCodeFreeLimit, isOpenCodeQuotaQuestion, readOpenCodeFreeLimit } from '../agents/opencode-free-limit.js';
import { findDef } from '../agents/definitions.js';
import { branchBusy, savedLink } from '../agents/codex-branch.js';
import { codexSyncFor } from '../codex-handoff.js';
import { clientSource } from '../session-changes.js';
import { deltaHeader, directCursor, directHandoff, directScope, forgetDirectMember,
  nativeDirectAgent, saveDirectMember, validDirectToken } from '../direct-member-sessions.js';
import { RunProjector } from '../agents/projector.js';
import { scoreAgentSkills } from '../agents/types.js';
import { boundModelForAgent, resolveStoredModelForAgent } from '../model-routing.js';
import { getCachedDefaultModelForAgent } from '../agents/modelCatalog.js';
import { getRawCredential } from '../agent-credentials.js';
import { runProfileOf } from '../agents/capability.js';
import { maybeReprobeOnAuthError } from '../agents/auth-recovery.js';
import { validateDirectory } from '../workspaceDir.js';
import { conversationOutcome } from '../conversation-turn.js';
import { completeForwardRetry, failedForwardRetry, forwardedContext, isForwardTargetBusy, registerConversationForwardRoutes } from '../conversation-forward.js';
import { completeScheduleStep, isScheduledAttempt, mayEnterScheduleSession, scheduleReplyError, SCHEDULE_FAILURE_PROMPT, writeScheduleStepReply } from '../schedule-receipts.js';
import { beginTurnFiles, turnChangedPathsForMessage } from '../turn-files.js';
import { FILE_WORK_PROMPT, fileAcceptanceIssue, fileRecoveryPrompt } from '../file-acceptance.js';
import { finishGroupTurnTiming, finishTurnUsage, handoffEvidence, startGroupTurnTiming, startTurnUsage, teamHistory } from '../turn-records.js';
import { FORMULA_REVIEW_PROMPT } from '../../shared/formula-review.js';
import { projectIdForCwd } from '../project-ownership.js';
import { admitProjectTaskChat, isProjectTaskSessionReserved, projectRunningTasks, projectTaskRunning,
  projectTaskWithRuns, PROJECT_TASK_RUN_HEADER, registerProjectTaskRunRoutes } from '../project-task-runs.js';
import { nativeDeletionInProgress } from '../native-conversation-delete.js';
import { redactSecret } from '../log-redact.js';
import { lastTurn, retryNeedsReview, retryStart } from '../../shared/failed-turn.js';
import { isFailedAssistantRow, assembleHistory, assembleGroupTranscript, completedHistoryRows, HISTORY_TOKEN_BUDGET, SUMMARY_TOKEN_BUDGET } from '../history.js';
import { explicitRecall, requestsRecall } from '../context-policy.js';
import { agentHistoryBudget } from '../model-cache.js';
import { agentHandoffSummary, checkedHandoff, fitHandoff, handoffForTurn, withoutAttachmentPaths } from '../handoff-attachments.js';
import { groupTranscriptRows, memberCheckpoint, memberSnapshot, preserveMemberCheckpoints, type MemberSnapshot } from '../group-member-sessions.js';
import { claimTeamRecovery, startTeamRecovery, teamRecovery, type TeamRecovery } from '../team-recovery.js';
import { knowledgeRequestForPicks } from '../knowledge/request.js';
import { selectedKnowledgeRefs } from '../knowledge/picks.js';
import { buildRequestedKnowledgeContext, chatKnowledgeRequest } from '../knowledge/request-context.js';
import { isKbToolEnabled } from '../kb/optout.js';
import { isPureModeEnabled, loadPrefs } from '../preferences.js';
import { splitChatAttachments } from '../../shared/pasted-image.js';
import { isJimeng, mediaCommand, mediaProblem, nativeMediaPrompt, qoderVideoTasks } from '../../shared/media.js';
import { assetContext, conversationAssets, requestsAssets } from '../jimeng-assets.js';
import { stripLeadingGroupMentions } from '../../shared/group-addressing.js';
import { listConversationProjects } from '../library/store.js';
import { conversationAgent, conversationProjectKey } from '../../shared/conversation-agent.js';
import { sessionTaskState } from '../session-task-state.js';
import { asksForProgress, prioritizedTasks, scheduleContext } from '../context-scheduler.js';
import { routeSessionRetrieval } from '../context-semantic.js';
import { makeAgentMessage, clipMessageText, type AgentIntent } from '../../shared/agent-messages.js';
import { buildBlackboardPrefix, getTaskBlackboard, updateBlackboard, type BlackboardReport } from '../blackboard.js';
import { assembleAgentContext } from '../context-assembler.js';
import { deliveryExcerpt } from '../delivery-context.js';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE, isAssistantChat, isAssistantTopic } from '../../shared/assistant-session.js';
import { assistantName, assistantHistory, controllerScope, sessionAssistantModel } from '../assistant-session.js';
import { resolveAssistantModel } from '../assistant-model.js';
import { converseWithAssistant } from '../personal-assistant.js';
import { personalCommand, personalContext } from '../assistant/personal-chat.js';
import { attachPersonalRun } from '../assistant/personal.js';
import { safeLearningSource } from '../assistant/observations.js';
import { observeTurn } from '../assistant/learning.js';
import { assistantMemoryCommand, assistantModelRows, asksForAssistantMemory, assistantReplyPreferences, rememberAssistantMemory } from '../assistant-memory.js';
import { assistantDecisionPrompt, captureAssistantDecision, cleanAssistantDecisionTag } from '../assistant-attention.js';
import { assistantClabToolsAvailable } from '../assistant/availability.js';
import { CLAB_PEER_TOOLS_PROMPT, CLAB_TOOLS_PROMPT, CLAB_TOPIC_TOOLS_PROMPT } from '../assistant-control.js';
import { assistantTaskIds, isDelegationMember, rootTask } from '../assistant/session-links.js';
import { addressedMember, assistantScope, delegationMode, permitMember, refreshAllowance, routeAssistant } from '../assistant/routing.js';
import { currentPolicy, recordAssistantCall } from '../assistant/policy.js';
import { autoReviewOn, isReviewPrompt } from '../assistant/auto-review.js';
import { dispatchTask, dispatchForTurn, pausedDispatch, type DispatchControl } from '../assistant/dispatch.js';
import { stopChildTasks } from '../assistant/task-tree.js';
import { scheduleAutoReflect } from '../memstore/auto-reflect.js';
import { writeRunCheckpoint } from '../run-checkpoint.js';
import { reconcileWorkbuddyResumeTokens } from '../agents/wbRootEpoch.js';
import { normalizeSkillBody } from '../extensions/normalize.js';
import { scanSensitive } from '../extensions/safety.js';
import { createTurnRunner } from '../turn-runner.js';
import { groupCallLimit } from '../team-budget.js';
import { assistantTeamChoices, assistantTeamPreview } from '../assistant-team.js';
import { checkTeamDelivery, type TeamCheckScope } from '../team-checks.js';
import { recordTeamLearning, teamMemoryContext } from '../team-memory.js';
import { activeBlueprint, autoBlueprint, blueprintContext, canSetGroupModel, groupModelSettings, validMemberEffort } from '../team-blueprints.js';
import { blueprintReviewPolicy } from '../../shared/team-lab.js';
import { availableForTurn, inferGroupDecision, matchSingle } from '../smart-group.js';
import { decideGroup, discussionFollowUp, onlyMember, instructionText, requestedGroupMethod, wantsSingle } from '../../shared/smart-group.js';
import type { GroupProgressStep } from '../../shared/group-progress.js';
import { adjustGroup, GroupSchedule } from '../group-schedule.js';
import type { TeamEvent } from '../team-plan.js';
import { activeResearchSessionIds, beginResearch, previousResearch, finishResearch, isResearchDelegated, registerResearchQueueRoutes, researchExperimentStore, submitAssignmentChat,
  researchQueueReserved, researchWaitingForDecision, researchWorkerPrompt, saveResearchProgress } from '../research-queue.js';
import { RESEARCH_DRAFT_PREFIX } from '../research-evidence.js';
import { runResearchExperiment } from '../research-experiment.js';
import { getResearchTeamProfile, registerResearchTeamRoutes } from '../research-team.js';
import { registerResearchBookRoutes, submitBookChat } from '../research-book.js';
import { runOrchestration, extractMentioned, isInternalPhase, type OrchestratorDeps } from '../orchestrator.js';
import { isGroupReviewMode, isGroupReviewPhase, parseOrchestrationMode } from '../../shared/orchestration.js';
import { isResearchGreeting } from '../../shared/research-queue.js';
import { continuesGroupWork, groupAvailabilityTarget, isGroupAvailabilityQuestion, isGroupSmallTalk } from '../../shared/group-intent.js';
import { groupReplyOwnerOf, usesGroupReplyOwner } from '../../shared/group-reply-owner.js';
import { ensureResearchMembersProbed, researchMembersToProbe, researchProbeSkipReason, researchSkipReason } from '../research-probe.js';
import { WORKFLOW_TEMPLATE } from '../workflow.js';
import { WorkflowRuns } from '../workflow-runs.js';
import { localManagement as workflowLocalOnly } from '../local-access.js';
import { adoptedContext, groupHistory, groupRecorder, prepareRevision, saveRevision } from '../child-records.js';
import { createWorktrees, cleanupWorktrees, isGitWorkTree, mergeWorktree, teamWorkspaceIssue } from '../worktree.js';
import { forgetCleanedWorktrees, recoverScheduledWorktrees, registerWorktreeReviewRoutes, rememberWorktree, reopenReviewWorkspace, useReviewWorkspace } from '../worktree-review.js';
import { addGrant, listGrants, removeGrant } from '../permission-grants.js';
import {
  NotifyChannelKind,
  approvalBaseOf,
  consumeRemoteToken,
  loadNotifyConfig,
  notifyTest,
  saveNotifyConfig,
  validateNotifyUrl,
} from '../notify.js';
import { distillSkill } from '../skill-distill.js';
import {
  deleteSkill,
  listSkills,
  memoryStats,
  projectMemoryStats,
  projectScope,
  assembleMemoryContext,
  readCoreSnapshot,
  MemoryConflict,
  readSkill,
  readUserProfile,
  reindexMemory,
  searchMemory,
  writeCoreMemory,
  writeSkill,
  writeUserProfile,
} from '../memory.js';
import {
  createProjectTask,
  deleteProject,
  deleteProjectTask,
  getOrCreateProject,
  getProject,
  getProjectByPath,
  isProjectTaskStatus,
  listProjectTasks,
  listProjects,
  renameProject,
  updateProjectTask,
} from '../db.js';

export interface ChatRoutesDeps {
  /** 监听端口（index.ts 模块级；绑定后回填，SSE/审批地址用它拼） */
  serverPort: number | null;
  /** 进程监听端口（PORT 环境变量解析后的模块级常量） */
  port: number;
}

// Desktop sends wait for their PATCH. Reject a stale window rather than dispatching
// the turn with a different scope from the one shown in the composer.
function permissionChanged(mode: unknown, session: { permission_mode?: string | null }) {
  return mode != null && mode !== (session.permission_mode || 'default');
}

// A provider can finish normally after reporting that it couldn't do the work.
// A successful retry supersedes an earlier failed attempt in the same turn.
function resumedTaskBlocked(blocks: readonly Block[]) {
  const tools = blocks.filter(b => b.type === 'tool');
  if (tools.some(t => t.status === 'running' || t.status === 'pending')) return true;
  const last = tools.at(-1);
  if (last && (last.isError || last.status !== 'completed')) return true;
  const finalText = blocks.findLast(b => b.type === 'text' && !!b.text.trim());
  return finalText?.type === 'text' && /^(?:任务未完成|任务受阻|task (?:incomplete|blocked))(?=[。！：，.!,\s:]|$)/i
    .test(finalText.text.trim().replace(/\*\*/g, ''));
}

export function registerChatRoutes(app: Express, deps: ChatRoutesDeps): void {
registerResearchQueueRoutes(app);
const suggestions = registerPromptSuggestions(app);
const followups = registerChatFollowups(app, () => ({ port: deps.serverPort ?? deps.port, host: process.env.CLAB_HOST }));
registerResearchTeamRoutes(app);
registerResearchBookRoutes(app);
registerProjectTaskRunRoutes(app, () => ({ port: deps.serverPort ?? deps.port, host: process.env.CLAB_HOST }));
registerConversationForwardRoutes(app, () => ({ port: deps.serverPort ?? deps.port, host: process.env.CLAB_HOST }));
registerWorktreeReviewRoutes(app);
// ============= 聊天 API =============

// ── A244 群聊闸门 ──────────────────────────────────────────────────
// 同一个群上一轮还在执行时，新的 POST 直接 409。以前没有这把锁：同一个群
// 并发两次 POST 会同时跑两套编排——两个 turn-runner、两份用户消息、两套
// worktree 批次互相踩同一个主工作区的 index。
const groupChatBusy = new Set<string>();
/** 单轮里同时跑的棒数上限（A244）。串行模式（分派/接力/辩论）不受影响。 */
const GROUP_MAX_CONCURRENCY = 3;

/**
 * 清空会话的聊天记录（P7 群设置「删除聊天记录」）。
 *
 * 与 DELETE /api/sessions/:id 的分工：那个是「退出群聊 / 删除会话」，
 * 整条记录连同成员、场景绑定一起消失；这个只删消息，会话还在 ——
 * 清完之后群里照样能说话，只是历史要从头开始。
 * 返回删掉几条，让前端能说清「已删除 N 条记录」而不是干巴巴一句成功。
 */
app.delete("/api/sessions/:sessionId/messages", (req, res) => {
  if (isProjectTaskSessionReserved(req.params.sessionId)) return res.status(409).json({ error: '项目任务正在使用此会话' });
  try {
    const { sessionId } = req.params;
    const session = db.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "会话不存在" });
    }
    if (isSessionWorkActive(sessionId)) return res.status(409).json({ error: '请等待当前任务结束后再清空记录。' });
    const deleted = db.deleteMessagesBySession(sessionId);
    if (session.agent_id) registry.getProvider(session.agent_id)?.resetSession?.(sessionId);
    console.log(`[Sessions] 已清空 ${sessionId} 的聊天记录（${deleted} 条）`);
    res.json({ success: true, deleted });
  } catch (error: any) {
    console.error("[Clear Messages] Error:", error);
    res.status(500).json({ error: error?.message || "清空聊天记录失败" });
  }
});

/**
 * A33 分支：把「截至某条消息」的会话复制成一个新会话。
 *
 * 复制的是**会话元数据 + 截至该消息的全部消息**（含 blocks / tool_calls /
 * images / 成本统计），在新会话 id 下重新落一遍。`sdk_session_id` 不复制：
 * 各家 Agent 的会话令牌只在原进程里有效，带过去只会让新会话的第一个问题
 * 被拒。这是「另起一炉重开一局」，不是「接着原来的上下文说」。
 */
app.post("/api/sessions/:sessionId/branch", (req, res) => {
  try {
    const { sessionId } = req.params;
    const { messageId } = req.body ?? {};

    const session = db.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "会话不存在" });
    }

    const all = db.getMessagesBySession(sessionId);
    if (all.length === 0) {
      return res.status(400).json({ error: "空会话无法分支" });
    }

    // A stale selection must never broaden an assistant export to the whole chat.
    const cut = messageId ? all.findIndex(m => m.id === messageId) : -1;
    const personal = isAssistantChat(sessionId);
    if (personal && messageId && cut < 0) return res.status(409).json({ error: '原消息已变更，请刷新后再分支。' });
    const history = cut >= 0 ? all.slice(0, cut + 1) : all;
    const copied = personal ? assistantModelRows(history, assistantName(session)) : history;
    if (!copied.length) return res.status(409).json({ error: '没有可带入普通会话的对话记录。' });

    const newId = uuidv4();
    const now = new Date().toISOString();
    db.createSession({
      id: newId,
      title: `${session.title}（分支）`,
      model: session.model,
      agent_id: session.agent_id,
      sdk_session_id: null,
      kind: session.kind,
      agent_ids: session.agent_ids,
      orchestration: session.orchestration,
      cwd: session.cwd,
      // A62：分支要把档位一起带走 —— 同一份上下文才叫分支，
      // 否则分支出来的会话静默回到 CLI 默认，用户以为设过
      reasoning_effort: session.reasoning_effort,
      scenario_id: session.scenario_id,
      system_prompt: session.system_prompt,
      permission_mode: session.permission_mode,
      project_id: session.project_id,
      pinned: 0,
      created_at: now,
      updated_at: now,
    });

    db.createMessages(
      copied.map(m => ({
        // 新 id：分支会话与原会话是两条独立的记录，
        // 复制 id 会在同表里撞主键
        id: uuidv4(),
        session_id: newId,
        role: m.role,
        content: m.content,
        steered_run_id: m.steered_run_id,
        model: m.model,
        author_agent_id: m.author_agent_id,
        created_at: m.created_at,
        tool_calls: m.tool_calls,
        images: m.images,
        blocks: m.blocks,
        kb_refs: m.kb_refs,
        duration_ms: m.duration_ms,
        cost: m.cost,
        tokens: m.tokens,
      }))
    );

    const lastCopiedAt = copied[copied.length - 1]?.created_at ?? '';
    const copiedSwitches = db.getSwitchesBySession(sessionId)
      .filter(sw => cut < 0 || sw.createdAt <= lastCopiedAt);
    for (const sw of copiedSwitches) {
      db.createSessionSwitch({
        sessionId: newId,
        kind: sw.kind,
        fromAgentId: sw.fromAgentId,
        fromModel: sw.fromModel,
        toAgentId: sw.toAgentId,
        toModel: sw.toModel,
        handoffSummary: sw.handoffSummary,
        handoffPreview: sw.handoffPreview,
        createdAt: sw.createdAt,
      });
    }

    console.log(`[Sessions] 分支 ${sessionId} → ${newId}（含 ${copied.length} 条消息）`);
    db.sessionChanges.record(newId, clientSource(req), 'branch');
    res.json({ success: true, sessionId: newId, messageCount: copied.length });
  } catch (error: any) {
    console.error("[Branch Session] Error:", error);
    res.status(500).json({ error: error?.message || "分支会话失败" });
  }
});

// ════════ A226：跨 Agent 会话转交 ════════
// 单聊会话换人接力：先保存快照，等目标 Agent 成功回复并落库再消费。
// 为什么不立刻替用户发一条「接手确认」：转交是用户的决定，新 Agent 开口的第一句
// 应该留给真正的下一条指令——注入摘要只为它服务。
app.post("/api/sessions/:sessionId/handoff", (req, res) => {
  try {
    const { sessionId } = req.params;
    if (nativeDeletionInProgress(sessionId) || sessionMoving(sessionId) || isSessionWorkActive(sessionId) || isProjectTaskSessionReserved(sessionId) ||
        isForwardTargetBusy(sessionId) || !mayEnterScheduleSession(sessionId, undefined)) {
      return res.status(409).json({ error: '请等这轮任务结束后再切换 Agent。' });
    }
    const targetAgentId = String((req.body ?? {}).targetAgentId ?? '').trim();
    if (!targetAgentId) return res.status(400).json({ error: '缺少 targetAgentId' });

    const session = db.getSession(sessionId);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    if (session.archived_at || isAssistantChat(sessionId)) {
      return res.status(409).json({ error: '此会话暂时无法切换 Agent。' });
    }
    if ('expectedAgentId' in req.body && req.body.expectedAgentId !== session.agent_id) {
      return res.status(409).json({ error: '会话的 Agent 已变更，请重新打开会话。' });
    }
    if (session.kind === 'group') {
      return res.status(400).json({ error: '群聊由成员分工，没有「转交」——把新人拉进群即可' });
    }
    if (session.agent_id === targetAgentId) {
      return res.status(400).json({ error: '这个会话已经在和它对话了' });
    }
    const target = registry.get(targetAgentId);
    if (!target) return res.status(404).json({ error: `未知的 Agent: ${targetAgentId}` });

    const switchEvent = db.withTransaction(() => {
      const { handoffPreview, ...binding } = directHandoff(session, targetAgentId, target.kind, session.cwd, registry.getProvider(targetAgentId));
      db.updateSession(sessionId, {
        agent_id: targetAgentId,
        model: '',
        reasoning_effort: null,
        ...binding,
      });
      return db.createSessionSwitch({
        sessionId,
        kind: 'agent',
        fromAgentId: session.agent_id ?? null,
        fromModel: session.model ?? '',
        toAgentId: targetAgentId,
        toModel: '',
        handoffSummary: binding.handoff_context ?? undefined,
        handoffPreview,
      });
    });
    const summary = switchEvent.handoffSummary || '';
    db.sessionChanges.record(sessionId, clientSource(req), 'handoff');
    // A live-only ACP process may be the sole owner of the parked conversation.
    const previous = registry.getProvider(session.agent_id || '');
    if (previous?.descriptor.kind !== 'acp') previous?.resetSession?.(sessionId);
    if (target.kind !== 'acp') registry.getProvider(targetAgentId)?.resetSession?.(sessionId);

    console.log(
      `[Sessions] 转交 ${sessionId}: ${session.agent_id} → ${targetAgentId}` +
        `（携带摘要 ${summary.length} 字）`
    );
    res.json({
      ok: true,
      fromAgentId: session.agent_id,
      targetAgentId,
      targetName: target.name,
      carried: summary.length > 0,
      switchEvent,
    });
  } catch (error: any) {
    console.error("[Handoff] Error:", error);
    res.status(500).json({ error: error?.message || '转交失败' });
  }
});

// ════════ A228：远程审批 ════════
// 配置（设置页）+ 一次性审批链接（IM 卡片里的按钮就是这两个 GET）。

app.get("/api/notify/config", (_req, res) => {
  const cfg = loadNotifyConfig();
  // url 只回「有没有配」与尾段：完整 webhook 里嵌着机器人的密钥，前端不需要它
  res.json({
    kind: cfg.kind,
    enabled: cfg.enabled,
    externalBaseUrl: cfg.externalBaseUrl ?? null,
    hasUrl: !!cfg.url,
    urlTail: cfg.url ? cfg.url.replace(/[?&]([^=&]+)=([^&]*)/g, (_m, k) => `?${k}=***`) : null,
    approvalBase: approvalBaseOf(cfg, deps.serverPort ?? deps.port),
    workflowNotifications: cfg.workflowNotifications === true,
    workflowBaseUrl: cfg.workflowBaseUrl ?? '',
  });
});

app.put("/api/notify/config", (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prev = loadNotifyConfig();
    const kind = (['lark', 'wecom', 'dingtalk', 'generic'] as const).includes(body.kind as never)
      ? (body.kind as NotifyChannelKind)
      : prev.kind;
    // url 传 null / '' = 清空；不传 = 保持原值（编辑其他字段时不必重贴密钥 URL）
    let url = prev.url;
    if (body.url !== undefined) url = String(body.url ?? '').trim();
    const externalBaseUrl =
      body.externalBaseUrl !== undefined ? String(body.externalBaseUrl ?? '').trim() : prev.externalBaseUrl;
    if (url) {
      const err = validateNotifyUrl(url);
      if (err) return res.status(400).json({ error: err });
    }
    if (externalBaseUrl) {
      const err = validateNotifyUrl(externalBaseUrl);
      if (err) return res.status(400).json({ error: `外部可达地址不合法：${err}` });
    }
    const workflowBaseUrl = body.workflowBaseUrl === undefined ? prev.workflowBaseUrl : String(body.workflowBaseUrl ?? '').trim();
    if (body.workflowNotifications === true && !url) return res.status(400).json({ error: '发送任务更新前请填写 webhook 地址' });
    if (workflowBaseUrl) {
      try {
        const url = new URL(workflowBaseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
            url.pathname !== '/' || url.search || url.hash) throw new Error();
      } catch {
        return res.status(400).json({ error: '请输入手机接入的站点地址，例如 https://clab.example.com' });
      }
    }
    const next = {
      url,
      kind,
      enabled: body.enabled === true && !!url,
      workflowNotifications: body.workflowNotifications === undefined ? prev.workflowNotifications : body.workflowNotifications === true,
      ...(workflowBaseUrl ? { workflowBaseUrl } : {}),
      ...(externalBaseUrl ? { externalBaseUrl } : {}),
    };
    saveNotifyConfig(next);
    res.json({ ok: true, enabled: next.enabled });
  } catch (error: any) {
    console.error("[Notify] Save error:", error);
    res.status(500).json({ error: error?.message || '保存通知配置失败' });
  }
});

app.post("/api/notify/test", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prev = loadNotifyConfig();
    const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : prev.url;
    const kind = (['lark', 'wecom', 'dingtalk', 'generic'] as const).includes(body.kind as never)
      ? (body.kind as NotifyChannelKind)
      : prev.kind;
    if (!url) return res.status(400).json({ error: '先填写 webhook 地址' });
    res.json(await notifyTest({ ...prev, url, kind, enabled: true }));
  } catch (error: any) {
    console.error("[Notify] Test error:", error);
    res.status(500).json({ error: error?.message || '测试发送失败' });
  }
});

// 审批兑现。GET：IM 卡片里能点的只有链接；响应是一个极小的 HTML 结果页
// （手机浏览器打开要给人看一个结果，JSON 没有这个体验）。
app.get("/api/remote-approve/:token", (req, res) => {
  const token = String(req.params.token ?? '');
  const decision = req.query.decision === 'deny' ? 'deny' : 'allow';
  const page = (title: string, detail: string) =>
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f5f5f5">` +
    `<div style="text-align:center;padding:32px;border-radius:16px;background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.08)">` +
    `<h2 style="margin:0 0 8px">${title}</h2><p style="margin:0;color:#666">${detail}</p></div></body>`;
  try {
    const hit = consumeRemoteToken(token);
    if (!hit) {
      res.status(404).send(page('链接已失效', '这条审批链接已被使用或已过期，请回应用内处理'));
      return;
    }
    // token 与 decision 是成对铸造的：allow 链接只允许 allow——防止「点错链接前改参数」
    if (hit.decision !== decision) {
      res.status(400).send(page('链接与操作不符', '这条链接只对应一种操作，请使用卡片里的对应按钮'));
      return;
    }
    const hitAgent = resolvePermissionOnce(hit.requestId, () => registry.resolvePermissionAnywhere(hit.requestId, {
      behavior: decision,
      ...(decision === 'deny' ? { reasonCode: 'user_rejected' as const } : {}),
    }));
    if (!hitAgent) {
      res.status(404).send(page('请求已处理', '这条审批请求已被答复（本机应用内或另一条链接），无需重复处理'));
      return;
    }
    console.log(`[Permission] Remote approve: requestId=${hit.requestId} → ${decision}（${hitAgent}）`);
    res.send(page(decision === 'allow' ? '已放行' : '已拒绝', '可以关闭这个页面，回到应用继续查看'));
  } catch (error: any) {
    console.error("[Notify] Approve error:", error);
    res.status(500).send(page('处理失败', error?.message || '服务端错误，请回应用内处理'));
  }
});

// 权限响应 API
// 权限请求可能来自任意 Agent（SDK 的 canUseTool、ACP 的 session/request_permission），
// 所以这里不绑定具体 Agent —— 直接问注册表谁能认领这个 requestId。
app.post("/api/permission-response", (req, res) => {
  const parsed = parsePermissionBody(req.body);
  if (!parsed.ok) {
    // 非法 behavior 静默改成 deny，用户会看到「我点了允许，它却拒了」，
    // 而日志里一切正常 —— 必须在边界上报错（与 A119/A123 的口径一致）
    return res.status(400).json({ error: parsed.error });
  }

  const { requestId } = req.body ?? {};
  if (typeof requestId !== 'string' || !requestId.trim()) {
    return res.status(400).json({ error: 'requestId 必须是非空字符串' });
  }

  const { decision } = parsed;
  console.log(
    `[Permission] Response: requestId=${requestId}, behavior=${decision.behavior}`
    + (decision.optionId ? `, option=${decision.optionId}` : '')
    + (decision.reasonCode ? `, reason=${decision.reasonCode}` : '')
  );

  // 「该 Agent 永久」（2026-11-12 变体 A）：与 allow 答复**同一个请求**里落库，
  // 避免前端分两次调用造成竞态（先答后存之间工具可能已经再次触发）。
  // 落库键取自服务端待答复元数据（permission_request 事件经过投影器时记下），
  // **不信前端传来的任何 agentId / toolName** —— 授权键的来源只能是事件流。
  const key = requestId.trim();
  const meta = peekPendingPermissionMeta(key);
  const hit = resolvePermissionOnce(key, () => registry.resolvePermissionAnywhere(key, decision));

  if (!hit) {
    console.log(`[Permission] Request not found: ${requestId}`);
    return res.status(404).json({ error: "权限请求不存在或已超时" });
  }

  const persisted = decision.behavior === 'allow' && parsed.persistAgent && meta?.agentId === hit && !meta.gate
    && addGrant(meta.agentId, meta.toolName);

  res.json({ success: true, agentId: hit, ...(persisted ? { persisted: true } : {}) });
});

// 持久授权管理（2026-11-12 变体 A）：设置→权限管理 的数据源。
// 只列 agentId+toolName 粒度的持久档；会话级授权在适配器内存里，
// 重启即失效，不在此列（设置页如实说明，不假装能列出）。
app.get("/api/permission-grants", (_req, res) => {
  res.json({ grants: listGrants() });
});

app.delete("/api/permission-grants", (req, res) => {
  // agentId + toolName：query 优先（撤销链接可收藏），JSON body 兜底
  const q = req.query as Record<string, unknown>;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const agentId = typeof q.agentId === 'string' && q.agentId.trim()
    ? q.agentId
    : typeof b.agentId === 'string' ? b.agentId : '';
  const toolName = typeof q.toolName === 'string' && q.toolName.trim()
    ? q.toolName
    : typeof b.toolName === 'string' ? b.toolName : '';
  if (!agentId.trim() || !toolName.trim()) {
    return res.status(400).json({ error: 'agentId 与 toolName 都不能为空' });
  }
  const removed = removeGrant(agentId, toolName);
  if (!removed) {
    return res.status(404).json({ error: '授权不存在（可能已撤销）' });
  }
  console.log(`[Permission] 持久授权已撤销: ${agentId.trim()} · ${toolName.trim()}`);
  res.json({ success: true });
});

/**
 * 由场景推导本轮的工具白名单（P4-5）。
 *
 * 为什么在**后端**推导，而不是让前端把 `allowedTools` 塞进请求体：
 * 白名单是约束，由被约束方自己声明就等于没有约束。前端只负责给出
 * `scenarioId`，真正的 `tools` 从前后端共享的场景定义里查（`shared/scenarios.ts`）。
 *
 * 优先级：本次请求带的 scenarioId > 会话里已绑定的 scenario_id。
 * 两者都没有 → 返回 undefined（不做限制，保持历史行为）。
 */
function allowedToolsFor(
  scenarioId: string | undefined,
  sessionScenarioId?: string | null
) {
  return getScenario(scenarioId || sessionScenarioId || undefined)?.tools;
}

/**
 * 发送消息并获取流式响应。
 *
 * 关键：这里**不再**区分 Agent 类型。所有 Agent 都通过 registry.stream()
 * 拿到同一套 AgentEvent 流，本函数只负责「事件 → SSE → 落库」的翻译。
 * 新增一个 Agent 时这个文件不需要改。
 */
app.post("/api/chat", withWorkspaceWork(async (req, res, ac, liveApproval) => {
  const {
    sessionId,
    requireExistingSession,
    clientMessageId,
    message,
    model,
    systemPrompt,
    cwd,
    permissionMode,
    agentId: requestedAgentId,
    // P4：场景模板 id（可选）
    scenarioId,
    // A62：思考强度档位（可选）。前端只在模型真有档位表时才发，
    // 发 null / 不发的语义不同：null = 用户选了「CLI 默认」（要清掉旧值），
    // undefined = 这一项不碰。
    reasoningEffort,
    // A33 重新生成：为 true 时 message 是「会话里最后一条 user 消息」的内容，
    // 它已经在库里了 —— 这一轮不再重复落一条；同时把被顶掉的那条 assistant
    // 回复删掉，否则刷新后会看到同一问两答。
    regenerate = false,
    // 被重新生成顶掉的那条 assistant 消息 id（regenerate 时必带）
    replaceMessageId,
    editTurn,
    // A207：用户对「上一轮指令未完成」确认框的答复。
    // 'continue' = 就在原 CLI 会话上继续；'fresh' = 清掉续接令牌、新建会话。
    resumeChoice: rawResumeChoice,
    resumePausedMessageId,
    queueItemId,
    // A210：前端 fetch 发出的时刻（epoch ms）。老客户端不带这个字段时
    // 服务端把 t0 回落成 t1 —— 宁可少一段「请求在途」，也不编时间基准。
    clientSentAt,
    backgroundTurn,
  } = req.body;

  if ((queueItemId !== undefined && (queueItemId !== clientMessageId || typeof sessionId !== 'string' || regenerate || backgroundTurn)) ||
      (typeof sessionId === 'string' && !followups.admit(sessionId, queueItemId, message))) {
    return res.status(409).json({ error: '队列正在发送或消息已变更，请重新查看会话。' });
  }
  if (typeof sessionId === 'string' && nativeDeletionInProgress(sessionId)) {
    return res.status(409).json({ error: '正在删除 Agent 中的原会话，请稍后再试。' });
  }
  if (!mayEnterScheduleSession(sessionId, backgroundTurn === true ? clientMessageId : undefined)) {
    return res.status(409).json({ error: '此会话正在执行定时任务。' });
  }
  const projectTaskRun = req.header(PROJECT_TASK_RUN_HEADER);
  if (!admitProjectTaskChat(sessionId, projectTaskRun)) {
    return res.status(409).json({ error: '项目任务正在使用此会话' });
  }
  if (typeof sessionId === 'string' && isForwardTargetBusy(sessionId, clientMessageId)) {
    return res.status(409).json({ error: '这条转发正在处理，请等本轮结束。' });
  }
  const topic = isAssistantTopic(sessionId);
  const assistant = isAssistantChat(sessionId);
  if (topic && res.locals.device) return res.sendStatus(403);
  if (topic && !db.getSession(sessionId)) return res.sendStatus(404);
  // Guest proposals are rerouted to this handler. Paired devices also share
  // the handler, but neither is a source for desktop personalization.
  const desktopInput = !res.locals.device && req.originalUrl.split('?')[0] === '/api/chat';
  if (editTurn !== undefined && (!desktopInput || !editTurn || typeof editTurn.userId !== 'string' ||
      typeof editTurn.tailId !== 'string' || typeof sessionId !== 'string' || typeof message !== 'string' ||
      !message.trim() || regenerate || backgroundTurn || projectTaskRun || req.body.restartTicket ||
      queueItemId !== undefined || resumePausedMessageId !== undefined)) {
    return res.status(400).json({ error: '无法修改这一轮消息。' });
  }
  let pickedRefs: ReturnType<typeof selectedKnowledgeRefs>;
  if (!backgroundTurn && !projectTaskRun && !regenerate && !resumePausedMessageId) {
    try { pickedRefs = selectedKnowledgeRefs(sessionId, req.body.knowledgePicks); }
    catch (err) { return res.status(400).json({ error: (err as Error).message }); }
  }
  const assistantDelegated = assistant && /后台|长任务|长期|离开后|不在线/.test(typeof message === 'string' ? message : '');
  const restart = req.body.restartTicket ? claimContinuation(req.body.restartTicket, sessionId) : undefined;
  if (req.body.restartTicket && (!restart || isSessionWorkActive(sessionId, true))) {
    return res.status(409).json({ error: '原任务已变更，跳过续接。' });
  }
  const boundSession = sessionId ? db.getSession(sessionId) : undefined;
  if (permissionMode != null && !isPermissionMode(permissionMode)) {
    return res.status(400).json({ error: '权限模式不合法' });
  }
  if (requireExistingSession === true && boundSession && !backgroundTurn && permissionChanged(permissionMode, boundSession)) {
    return res.status(409).json({ error: '会话权限已变更，请刷新并核对后重新发送。' });
  }
  const continuePaused = resumePausedMessageId !== undefined ||
    (!!boundSession?.paused_message_id && !editTurn && !regenerate && !backgroundTurn && rawResumeChoice !== 'fresh' &&
      rawResumeChoice !== 'skip' && typeof message === 'string' && isContinueRequest(message));
  const pausedTask = continuePaused && boundSession?.paused_message_id && !regenerate && !backgroundTurn
    ? db.getMessage(boundSession.paused_message_id) : undefined;
  if (continuePaused && (!pausedTask || pausedTask.role !== 'user' || pausedTask.session_id !== sessionId ||
      (resumePausedMessageId !== undefined && resumePausedMessageId !== pausedTask.id))) {
    return res.status(409).json({ error: '暂停的任务已变更，请重新打开会话。' });
  }
  if (pausedTask && isSessionWorkActive(pausedTask.session_id, true)) {
    return res.status(409).json({ error: '请等当前任务保存进度后再继续。' });
  }
  if (assistant && pausedTask && typeof message === 'string' && addressedMember(splitChatAttachments(message)?.text ?? message)) {
    return res.status(409).json({ error: '点名的消息请在当前任务结束后单独发送。' });
  }
  const linked = !assistant && typeof sessionId==='string' && assistantScope(sessionId);
  const memberTask = linked && assistantTaskIds().includes(sessionId);
  const memberTurn = linked && (backgroundTurn || memberTask);
  const policy = assistant || memberTurn ? currentPolicy() : undefined;
  const sessionMode = (backgroundTurn ? undefined : permissionMode) || boundSession?.permission_mode || (assistant ? 'plan' : 'default');
  const fixed = (assistant ? boundSession?.agent_id : requestedAgentId) ?? boundSession?.agent_id ?? 'workbuddy';
  const replayAgent = assistant && regenerate && typeof replaceMessageId === 'string'
    ? db.getMessage(replaceMessageId)?.author_agent_id : undefined;
  // Handoffs include quoted diagnostics. Do not interpret an agent name or a
  // capability mentioned in that evidence as a routing instruction.
  const assistantHandoff = assistant && !backgroundTurn && req.body.assistantHandoff === true;
  // The controller checks its own assignments. Task titles in that notice must not pick a member either.
  const autoReview = assistant && backgroundTurn === true && isReviewPrompt(clientMessageId);
  const autoRoute = assistant && policy?.auto && boundSession && typeof message === 'string';
  // A resume belongs to its original task, even when the new instruction
  // would normally select a different member. Never replay it in a new child.
  const dispatchId = assistant && pausedTask ? boundSession?.paused_dispatch_id ?? undefined : undefined;
  const previousDispatch = dispatchId ? pausedDispatch(dispatchId, sessionId) : undefined;
  if (dispatchId && (!previousDispatch?.agent_id || !autoRoute || !policy?.delegate)) {
    return res.status(409).json({ error: '原委派任务或授权已变更，请在委派任务中核对后继续。' });
  }
  const needsController = autoRoute && (assistantHandoff || autoReview || pickedRefs || scenarioId || boundSession.scenario_id ||
    splitChatAttachments(message) || boundSession.handoff_context || restart);
  const route = autoRoute
    ? await routeAssistant(assistantHandoff || autoReview || pausedTask || restart ? '' : message, sessionMode,
      pausedTask ? previousDispatch?.agent_id || fixed : replayAgent || (needsController ? fixed : undefined), undefined, fixed) : undefined;
  if (dispatchId && !route?.choice) return res.status(409).json({ error: route?.denied || '原委派成员不可用。' });
  const agentId = route?.choice?.agent ?? fixed;
  const media = !backgroundTurn && !projectTaskRun && !pausedTask && !restart && typeof message === 'string'
    ? mediaCommand(message) : undefined;
  if (media?.action === 'cogview') {
    return res.status(400).json({ error: '请在空闲的单聊中单独发送 /cogview 文字描述。' });
  }
  if (media) {
    const problem = mediaProblem(media, agentId);
    if (problem || assistant || memberTurn) {
      return res.status(400).json({ error: problem === 'media.missingPrompt' ? '请在命令后输入生成描述。'
        : '请在已开通对应工具的 Agent 单聊中使用这个命令。' });
    }
    if (sessionMode === 'plan') return res.status(400).json({ error: '当前为只读模式，无法调用媒体工具。请先更改会话权限。' });
    if (boundModelForAgent(agentId) !== undefined) {
      return res.status(409).json({ error: '当前 Agent 绑定了外部模型。请切回原生账号或选择其他可用 Agent。' });
    }
    if (media.action === 'retrieve' && agentId === 'qoder' && !boundSession?.sdk_session_id) {
      return res.status(409).json({ error: '未找到原 Qoder 会话，未提交新任务。' });
    }
  }
  const retrieveVideo = media?.action === 'retrieve' && agentId === 'qoder';
  const alternate = assistant && (!!previousDispatch || agentId !== fixed);
  const managedMode = route?.choice?.permission ?? (memberTurn ? delegationMode(sessionId) : undefined);
  if (memberTurn && !memberTask && managedMode && sessionMode!==managedMode) {
    return res.status(403).json({error:'目标会话的权限与当前委派不一致。'});
  }
  // A detached view may have lost its stream. Never reset the active native
  // session (including pending approvals) just because another prompt arrived.
  if (typeof sessionId === 'string' && isSessionWorkActive(sessionId, true)) {
    return res.status(409).json({ error: '该会话已有任务在执行，请先查看进度、排队或停止当前任务。' });
  }
  const clabTools = Boolean(
    !alternate && policy?.delegate !== false && (assistant || (typeof sessionId === 'string' && isDelegationMember(sessionId))) && assistantClabToolsAvailable(agentId)
  );

  console.log(`\n[Chat] ========== 新请求 ==========`);
  console.log(`[Chat] Agent: ${agentId}`);
  console.log(`[Chat] SessionId: ${sessionId}`);
  console.log(`[Chat] Model: ${model}`);
  console.log(`[Chat] Message: ${message?.slice(0, 100)}${message?.length > 100 ? '...' : ''}`);

  if (!message) {
    return res.status(400).json({ error: "消息不能为空" });
  }
  const requestedPermissionMode = memberTask && managedMode ? managedMode
    : assistant && backgroundTurn ? undefined : permissionMode || undefined;
  const provider = registry.getProvider(agentId);
  if (!provider) {
    return res.status(404).json({ error: `未知的 Agent: ${agentId}` });
  }

  // A63：工作目录在**建会话 / 起流之前**就校验。确定不存在的直接 400，
  // 报错说成「工作目录不存在」—— 而不是让用户等流式开始后看到一句
  // 裸的 spawn ENOENT，那时候他早就忘了自己改过工作目录。
  if (typeof cwd === 'string' && cwd && validateDirectory(cwd) === 'not-found') {
    return res.status(400).json({ error: `工作目录不存在：${cwd}` });
  }

  // 获取或创建会话
  let session = boundSession;
  if (!session && requireExistingSession === true) return res.status(404).json({ error: '会话不存在' });
  if (session?.archived_at) return res.status(409).json({ error: '请先取消归档，再继续会话' });
  if (session?.kind === 'group') return res.status(409).json({ error: '此会话已是群聊，请刷新后再发。' });
  if (!alternate && session?.agent_id && session.agent_id !== agentId) {
    return res.status(409).json({ error: '会话的 Agent 已变更，请重新打开会话后再发。' });
  }
  const now = new Date().toISOString();

  // 会话里存的模型可能是修复前的历史遗留值：那时所有会话都被写成了平台
  // 默认模型（claude-sonnet-4），对非 SDK Agent 来说那并不是用户的选择。
  // `resolveStoredModelForAgent` 还会把 Tencent SDK 清单里已下线的旧名回退成
  // undefined（不传 --model，交给 SDK 默认）。
  const requestedModel = assistant && session ? (await resolveAssistantModel(previousDispatch ? sessionAssistantModel(previousDispatch)
    : alternate ? {agentId} : sessionAssistantModel(session))).model
    : model || session?.model || undefined;
  const resolvedModel = resolveStoredModelForAgent(agentId, requestedModel);
  if (boundModelForAgent(agentId, resolvedModel) === '') {
    return res.status(409).json({ error: '请在对话框中选择已启用的模型后再发送。' });
  }
  if (restart) {
    // A controller can use the agent default without pinning it in sessions.
    const originalModel = assistant ? db.default.prepare('SELECT model FROM turn_usage WHERE id=? AND session_id=?')
      .get(restart.run_id, sessionId)?.model ?? session?.model : session?.model;
    if ((resolvedModel || '') !== originalModel) return res.status(409).json({ error: '原模型已变更，跳过续接。' });
  }

  // Validate before mutating session settings. withSessionWork includes
  // requests still preparing their turn, before a run id has been created.
  let retryRows: db.DbMessage[] | undefined;
  let retryFailed = false;
  let replaced: db.DbMessage[] = [];
  let editedPrompt: db.DbMessage | undefined;
  // A one-use restart ticket resumes an unfinished prompt. There is no
  // completed reply to validate, replace or delete.
  if (!restart && (regenerate || editTurn)) {
    if (!session || isSessionWorkActive(session.id, true)) {
      return res.status(409).json({ error: '会话正在运行或已变更，请核对后再试。' });
    }
    retryRows = db.getMessagesBySession(session.id);
    const turn = lastTurn(retryRows);
    const reply = turn?.replies.at(-1);
    if (!turn || isScheduledAttempt(session.id, turn.prompt.id) ||
        (editTurn ? (turn.prompt.id !== editTurn.userId || turn.tailId !== editTurn.tailId ||
          (!reply && editTurn.unansweredContent !== turn.prompt.content) || turn.prompt.images ||
          turn.replies.some(row => row.images)) :
          (!reply || reply.id !== replaceMessageId || turn.prompt.content !== message ||
            (reply.author_agent_id && reply.author_agent_id !== agentId)))) {
      return res.status(409).json({ error: '会话已有更新或此轮不支持替换，未重复发送。请查看最新回复。' });
    }
    retryFailed = !editTurn && !!reply && isFailedAssistantRow(reply);
    if (editTurn) {
      editedPrompt = turn.prompt;
      replaced = turn.replies;
      retryRows = retryRows.slice(0, turn.index);
    } else {
      replaced = turn.replies.slice(retryFailed ? retryStart(turn.replies, isFailedAssistantRow) : -1);
    }
    if ((editTurn || retryFailed) && (!replaced.length || replaced.some(r => retryNeedsReview(r.blocks, r.tool_calls))) &&
        (editTurn ? editTurn.confirmed : req.body.retryConfirmed) !== true) {
      return res.status(409).json({ error: '上一轮可能已执行部分操作，请核对结果后确认重试。' });
    }
  }

  if (!session) {
    console.log(`[Chat] 创建新会话`);
    session = db.createSession({
      id: sessionId || uuidv4(),
      title: message.slice(0, 30) + (message.length > 30 ? '...' : ''),
      // '' 表示「由 Agent 自行决定」—— model 列是 NOT NULL，
      // 而用平台默认值占位会把别的 Agent 的模型名谎报成它的模型
      model: resolvedModel ?? '',
      // 首条消息发出时才真正落库，此时必须带上 agentId，
      // 否则刷新后前端无法还原会话属于哪个 Agent
      agent_id: agentId,
      sdk_session_id: null,
      // 这个端点只服务一对一；群聊走 /api/group-chat
      kind: 'direct',
      agent_ids: null,
      orchestration: null,
      // P4：工作目录与场景绑定随首条消息落库（刷新后仍在）
      cwd: cwd || null,
      reasoning_effort: reasoningEffort || null,
      permission_mode: requestedPermissionMode ?? null,
      scenario_id: scenarioId || null,
      system_prompt: systemPrompt || null,
      // A220：项目归属必须与 `POST /api/sessions` 同源。项目入口新建的是前端
      // 本地空壳，首条消息才在这里落库；以前没写 project_id，而项目视图按
      // `s.projectId === selectedProject.id` 过滤（App.tsx），于是刚建的会话
      // 在下次启动 `backfillSessionProjects()` 之前根本不出现在项目里。
      // 走唯一推导入口：与回填共用 getOrCreateProject / 路径归一化，
      // cwd 为空时不建项目（纯问答不属于任何项目）；目录不存在已由本路由
      // 上方的 validateDirectory(cwd) === 'not-found' 挡成 400，不会走到这里。
      project_id: projectIdForCwd(cwd),
      created_at: now,
      updated_at: now,
    });
    db.sessionChanges.record(session.id, clientSource(req), 'create');
  } else {
    // 兼容历史数据/老会话：缺什么补什么，用户不必清库。
    // agent_id 决定 IM 身份层（头像/状态）；cwd / scenario / system_prompt 是 P4 新增，
    // 老会话为 NULL，首次带值对话时补上。
    const patch: Parameters<typeof db.updateSession>[1] = {};
    if (!session.agent_id && agentId) patch.agent_id = agentId;
    if (!assistant && resolvedModel !== session.model) patch.model = resolvedModel ?? '';
    if (!session.cwd && cwd) patch.cwd = cwd;
    // 档位与 cwd 不同：它是**随时可改的会话设置**，不是「建会话时定死」。
    // 所以只要前端显式带了值就覆盖（含 null = 回到 CLI 默认），
    // 而不是 cwd 那种「只在为空时补」。
    if (reasoningEffort !== undefined) patch.reasoning_effort = reasoningEffort || null;
    if (requestedPermissionMode && requestedPermissionMode !== session.permission_mode) {
      patch.permission_mode = requestedPermissionMode;
      clearFileGrants(session.id);
    }
    if (!session.scenario_id && scenarioId) patch.scenario_id = scenarioId;
    if (!session.system_prompt && systemPrompt) patch.system_prompt = systemPrompt;
    if (Object.keys(patch).length > 0) {
      const previousToken = session.sdk_session_id;
      db.updateSession(session.id, patch);
      // Scope changes can invalidate native bindings in database triggers.
      session = db.getSession(session.id)!;
      if (previousToken && !session.sdk_session_id) await provider.resetSession?.(session.id);
    }
  }

  const selectedModel = resolvedModel;
  liveApproval.sessionId = session.id;
  // A212：先对账再取令牌 —— 换根后旧令牌已被批量作废（含本会话行），本轮
  // 直接新建 CLI 会话，不把 `No conversation found` 暴露给用户。workbuddy
  // 之外的对账没有意义（水位线只属于 workbuddy），memo 短路后热路径零开销。
  const wbEpoch = agentId === 'workbuddy' ? reconcileWorkbuddyResumeTokens() : null;
  let resumeToken = alternate || wbEpoch && wbEpoch.invalidated > 0 ? null : session.sdk_session_id;

  // A123：生效顺序与 cwd / 档位一致 —— 请求体 > 会话里存的值 > 'default'。
  // 放在续接判定之前算，因为下面要用它决定「旧线程还能不能续」。
  const effectivePermissionMode = managedMode || requestedPermissionMode ||
    session.permission_mode || (assistant ? 'plan' : 'default');

  // Clear both the persisted thread and adapter-side approvals on a mode change.
  if (
    resumeToken &&
    (session.sdk_thread_permission ?? 'default') !== effectivePermissionMode
  ) {
    console.log(
      `[Chat] ${agentId} 权限档变更（${session.sdk_thread_permission ?? '未记录'} → ${effectivePermissionMode}），丢弃续接令牌并新建线程`
    );
    db.updateSession(session.id, {
      sdk_session_id: null,
      sdk_thread_permission: null,
    });
    await provider.resetSession?.(session.id);
    resumeToken = null;
  }

  /**
   * A207：切模型 / 重发之前先确认「CLI 会话里是否留着没答完的指令」。
   *
   * 为什么必须挡在落库之前：确认请求一旦返回，这一轮就不存在 ——
   * 先写 user 消息再问，用户选「新建会话」时库里会多出一条没有对应回复的提问，
   * 刷新后就是新的悬空回合。
   *
   * 判定分两层：
   *   · 本地 chat.db 只看「最后一条助手消息是否失败」，健康会话不解锁额外开销；
   *   · opencode 能读到自己的会话库，就以它的结构为准（已答完的不打扰用户）。
   * 判定为权威的那份理由会写进确认文案，用户能看出是额度、超时还是别的原因。
   */
  let historyRows: db.DbMessage[] = [];
  try {
    historyRows = retryRows ?? db.getMessagesBySession(session.id);
  } catch {
    historyRows = [];
  }

  const direct = !alternate && nativeDirectAgent(agentId, provider.descriptor.kind);
  const nativeScope = direct ? directScope(session, agentId, provider.descriptor.kind, cwd || session.cwd || process.cwd(),
    effectivePermissionMode, scenarioId || session.scenario_id || undefined) : undefined;
  const scope = assistant ? controllerScope(nativeScope, clabTools) : nativeScope;
  const saved = direct ? memberCheckpoint(session.id, agentId) : undefined;
  const imported = db.localImport(session.id);
  const local = !saved ? imported : undefined;
  const enteringLocal = !!local && !regenerate && !editTurn && local.imported_tail_id === historyRows.at(-1)?.id;
  // A failed first send may leave the original token without a checkpoint.
  // Keep enforcing the import boundary even when the failed turn has added rows.
  const originalToken = !!local && local.native_key === agentId + ':' + resumeToken;
  const invalidImport = local && (enteringLocal || originalToken) &&
    (!originalToken || !local.native_scope || local.native_scope !== scope?.());
  const cursor = saved && directCursor(saved, scope, agentId, historyRows);
  const pendingDelta = session.handoff_context?.startsWith(deltaHeader);
  if (direct && resumeToken && (!validDirectToken(agentId, resumeToken) || invalidImport ||
      (!(assistant && restart) && (assistant || saved || pendingDelta) && cursor?.token !== resumeToken))) {
    forgetDirectMember(session.id, agentId);
    db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
    await provider.resetSession?.(session.id);
    resumeToken = null;
  }

  const forwardRetry = !editTurn && !pausedTask && backgroundTurn !== true ? failedForwardRetry(session.id, historyRows, message) : undefined;
  const explicitResumeChoice = rawResumeChoice === 'fresh' || rawResumeChoice === 'skip' || rawResumeChoice === 'continue'
    ? rawResumeChoice : null;
  // A failed forward has its own saved context. Resend it using a fresh native session.
  const automaticForwardRetry = !!forwardRetry && !explicitResumeChoice;
  const scheduledRequest = backgroundTurn === true && isScheduledAttempt(session.id, clientMessageId);
  const continueRequested = !editTurn && !scheduledRequest && !regenerate && isContinueRequest(message);
  // A retry sends the saved prompt once, without an old native pending turn.
  const lastReply = historyRows.at(-1);
  const plainFailure = lastReply?.role === 'assistant' && (!lastReply.author_agent_id || lastReply.author_agent_id === agentId) &&
    isFailedAssistantRow(lastReply)
    && !retryNeedsReview(lastReply.blocks, lastReply.tool_calls);
  // A busy branch rejected the request before dispatch. An explicit retry is safe on that same branch.
  const retryBranch = agentId === 'codex' && !!resumeToken && plainFailure && lastReply.blocks?.includes(branchBusy);
  let resumeChoice = editTurn || (retryFailed && !retryBranch) ? 'fresh' : explicitResumeChoice ??
    (retryBranch ? 'continue' : null) ??
    (automaticForwardRetry || (plainFailure && !continueRequested && !backgroundTurn && !pausedTask && !restart)
      ? 'fresh' : continueRequested ? 'continue' : null);
  if ((automaticForwardRetry || resumeChoice === 'fresh' || resumeChoice === 'skip') && isSessionWorkActive(session.id, true)) {
    return res.status(409).json({ error: '该会话已有任务在执行' });
  }

  const pausedReply = pausedTask && historyRows.find(row => row.role === 'assistant' && row.id === session!.paused_reply_id);
  let pausedGuidance = pausedTask ? [session.paused_guidance, !isContinueRequest(message) && message]
    .filter(Boolean).join('\n\n') : '';
  if (pausedTask && !alternate && (provider.descriptor.kind === 'acp' || !pausedReply || historyRows.at(-1)?.id !== pausedReply.id ||
      pausedReply.author_agent_id !== agentId || (pausedReply.model ?? '') !== (selectedModel ?? '') ||
      session.paused_permission_mode !== effectivePermissionMode)) {
    // ACP cancellation is a notification. A new native session avoids racing the cancelled prompt.
    // Other adapters can keep their thread if it matches the paused reply and selected settings.
    resumeToken = null;
    db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
    provider.resetSession?.(session.id);
  }

  const attachmentRoot = cwd && session.cwd && path.relative(session.cwd, cwd) ? null : session.cwd;
  const historyQuery = splitChatAttachments(message)?.text ?? message;
  // Validate native cursors against the full log, but never let the turn being
  // regenerated or a preference command enter the assistant's history paths.
  const lastPrompt = regenerate && (assistant || provider.descriptor.kind === 'http')
    ? historyRows.findLastIndex(row => row.role === 'user') : -1;
  const priorRows = lastPrompt < 0 ? historyRows : historyRows.slice(0, lastPrompt);
  const controllerName = assistant ? assistantName(session) : '';
  const modelRows = alternate ? [] : assistant ? assistantModelRows(priorRows, controllerName) : priorRows;
  const historyLimit = (fallback: number, prompt = message) =>
    agentHistoryBudget(agentId, selectedModel, fallback, prompt, session.system_prompt, undefined, provider);
  const freshHistory = (hints?: import('../history.js').HistoryHints) => agentHandoffSummary(
    completedHistoryRows(modelRows),
    attachmentRoot, true, {}, '', historyLimit(SUMMARY_TOKEN_BUDGET), historyQuery, undefined, hints);
  let freshSummary = '';
  if (continueRequested && resumeChoice === 'continue' && resumeToken && agentId === 'opencode') {
    const directory = opencodeSessionDirectory(resumeToken);
    if (directory && !sameDirectory(directory, cwd || session.cwd || process.cwd())) {
      db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
      resumeToken = null;
    }
  }
  // 有原生续接令牌时，用户消息（包括「继续」）原样交给 CLI/SDK 在原会话里处理；
  // 上下文和进度都在原生会话里，Clab 不再拼「原任务」提示词或另起会话。
  // ACP 的取消是通知，续接语义不同，保留原有兜底。
  const nativeContinue = !!resumeToken && provider.descriptor.kind !== 'acp';
  if (retrieveVideo && (!nativeContinue || resumeChoice === 'fresh' || resumeChoice === 'skip' ||
      !qoderVideoTasks(historyRows).has(media.prompt))) {
    return res.status(409).json({ error: '无法在原 Qoder 会话核对该视频任务，未提交新任务。请回到原会话查看。' });
  }
  const unfinished = !session.handoff_context && resumeChoice === 'continue' && continueRequested && !nativeContinue
    ? resumeToken ? findDanglingTurn(agentId, resumeToken, historyRows) : findLocalDanglingTurn(historyRows)
    : null;
  const unfinishedRequest = unfinished && (isContinueRequest(unfinished.userText)
    ? historyRows.findLast(row => row.role === 'user' && !isContinueRequest(row.content))?.content
    : unfinished.userText);
  let earlierFailedRequest: string | undefined;
  if (!session.handoff_context && !unfinishedRequest && continueRequested && resumeChoice === 'continue' && provider.descriptor.kind === 'acp') {
    // ACP may have replied to an earlier “继续” after losing the actual task.
    const taskIndex = historyRows.findLastIndex(row => row.role === 'user' && !isContinueRequest(row.content));
    const retryIndex = historyRows.findIndex((row, index) => index > taskIndex && row.role === 'user');
    if (taskIndex >= 0 && retryIndex > taskIndex) {
      earlierFailedRequest = findLocalDanglingTurn(historyRows.slice(taskIndex, retryIndex))?.userText;
    }
  }
  if (assistant && backgroundTurn && resumeToken && findDanglingTurn(agentId, resumeToken, historyRows)) {
    db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
    resumeToken = null;
  }
  if (!pausedTask && resumeToken && !resumeChoice && runHub.activeRuns().every(r => r.sessionId !== session.id)) {
    // An error from B is not an unfinished command in A's native thread.
    const nativeRows = pendingDelta && cursor ? historyRows.slice(0, cursor.next) : historyRows;
    const dangling = findDanglingTurn(agentId, resumeToken, nativeRows);
    const last = nativeRows.at(-1);
    // An independent scheduled invocation cannot answer the interactive dialog.
    // Only discard a failed, tool-free turn. Preserve confirmation for partial work.
    if (scheduledRequest && dangling?.source === 'local' && !dangling.askTool &&
        last?.role === 'assistant' && !last.tool_calls) {
      resumeChoice = 'fresh';
    } else if (dangling) {
      const preview =
        dangling.userText.replace(/\s+/g, ' ').trim().slice(0, 90)
        || '（无法读取指令原文）';
      const lastAssistant = nativeRows.findLast(r => r.role === 'assistant');
      const fromModel = lastAssistant?.model || session.model || '';
      const modelChanged = !!fromModel && !!selectedModel && fromModel !== selectedModel;
      const effectiveCwd = cwd || session.cwd || process.cwd();
      // 归属目录只有 opencode 读得到；别的 CLI 拿不到就如实不提示，不瞎猜。
      const tokenCwd = agentId === 'opencode' ? opencodeSessionDirectory(resumeToken) : null;
      const cwdMismatch =
        tokenCwd && !sameDirectory(tokenCwd, effectiveCwd)
          ? { tokenCwd, sessionCwd: effectiveCwd }
          : null;

      const lines = [
        dangling.askTool
          ? '上一轮尝试向你提问，但问题没有送达（非交互运行），模型随后可能按自己的假设继续了。'
          : '上次回复未完成，部分操作可能已经执行。请先核对结果，再决定是否沿用原会话。',
        `未完成的指令：${preview}`,
      ];
      if (modelChanged) {
        lines.push(`上一轮使用的模型是 ${fromModel}，本轮将使用 ${selectedModel}。`);
      }
      if (cwdMismatch) {
        lines.push(
          `该 CLI 会话属于目录 ${cwdMismatch.tokenCwd}，与当前工作目录 ${cwdMismatch.sessionCwd} 不一致。` +
          '本轮不会自动改写；新建会话会从当前工作目录开始。'
        );
      }
      // 契约：在用户作答之前，这一轮不会启动；任何选项都是显式选择，
      // 模型没有机会自己批准执行有副作用的操作。
      lines.push('确认前不会发送本次请求。');

      const recommendReason = cwdMismatch
        ? '该 CLI 会话属于另一个目录，续接会带上那个目录的上下文'
        : modelChanged
          ? '续接会把旧指令直接交给新模型，容易重放'
          : dangling.askTool
            ? '上一轮没等到你回答就继续了，续接可能再次越过确认'
            : '不续接旧 CLI 会话，旧指令不会被重放';

      console.log(`[Chat] 发现悬空 CLI 回合（${dangling.source}），等待用户确认`);
      return res.status(409).json({
        confirm: {
          kind: 'dangling-cli-turn',
          title: '上一轮指令未完成',
          detail: lines.join('\n'),
          userText: preview,
          reason: dangling.reason,
          source: dangling.source,
          askTool: dangling.askTool ?? null,
          modelChanged,
          fromModel: fromModel || null,
          toModel: selectedModel || null,
          cwdMismatch,
          /** 安全默认：不续接（避免旧指令被重放），并向用户说明依据 */
          recommended: 'fresh',
          recommendReason,
          options: [
            { action: 'continue', label: '继续那一条' },
            { action: 'fresh', label: '新建会话（带历史摘要）' },
          ],
        },
      });
    }
  }

  /**
   * 用户选了「新建会话」：清掉续接令牌，下一轮 CLI 自己起新会话。
   *
   * 只清令牌、不改 cwd —— 目录不一致时提示归提示，用户的工作目录不该被
   * 悄悄改掉。历史摘要只是背景，措辞里明确写了「不是待办指令」。
   */
  if (!pausedTask && (resumeChoice === 'fresh' || resumeChoice === 'skip')) {
    if (assistant && saved) forgetDirectMember(session.id, agentId);
    if (!editTurn && !retryFailed) db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
    resumeToken = null;
    await provider.resetSession?.(session.id);
    if (!session.handoff_context && provider.descriptor.kind !== 'http') freshSummary = freshHistory();
    console.log(
      resumeChoice === 'skip'
        ? `[Chat] 用户跳过确认：按新建 CLI 会话继续（假设：不续接旧会话，旧指令不会被重放）`
        : `[Chat] 已清空续接令牌，新建 CLI 会话${freshSummary ? '（附带历史摘要）' : ''}`
    );
  } else if (resumeChoice === 'continue' && resumeToken) {
    console.log(`[Chat] 用户选择继续原 CLI 会话: ${redactSecret(resumeToken)}`);
  }
  if (!resumeToken && !freshSummary && !session.handoff_context && provider.descriptor.kind !== 'http') {
    freshSummary = freshHistory();
  }

  // 转发和换人可以同时发生，分别保留。不要在调用前消费，认证失败和用户中止均可重试。
  const forwardPrefix = forwardRetry?.context || forwardedContext(session.id, backgroundTurn === true ? clientMessageId
    : regenerate === true ? db.getLatestUserMessageId(session.id) : undefined);
  // A delta only makes sense paired with the exact thread it was built for.
  // A fresh retry or a changed route needs the full bounded handoff instead.
  const fullHandoff = () => agentHandoffSummary(modelRows, attachmentRoot, true, handoffEvidence(session.id),
    '', historyLimit(SUMMARY_TOKEN_BUDGET), historyQuery);
  const checked = pendingDelta && !resumeToken ? fullHandoff()
    : pendingDelta ? deltaHeader + checkedHandoff(session.handoff_context!.slice(deltaHeader.length),
      modelRows, attachmentRoot, true)
    : session.handoff_context && checkedHandoff(session.handoff_context, modelRows,
      attachmentRoot, provider.descriptor.kind !== 'http');
  // A returning controller can miss other controllers' turns and delegated
  // results. Build its delta at send time so it never becomes a saved handoff
  // or suppresses local commands, identity and private preferences.
  const controllerDelta = assistant && !checked && cursor && resumeToken === cursor.token &&
    cursor.next < priorRows.length ? agentHandoffSummary(
      completedHistoryRows(assistantModelRows(priorRows.slice(cursor.next), controllerName)),
      attachmentRoot, true, handoffEvidence(session.id, cursor.reply), deltaHeader,
      historyLimit(SUMMARY_TOKEN_BUDGET), historyQuery) : '';
  const handoffBudget = (fixedText: string) => agentHistoryBudget(agentId, selectedModel,
    provider.descriptor.kind === 'http' ? HISTORY_TOKEN_BUDGET : SUMMARY_TOKEN_BUDGET,
    fixedText, session.system_prompt, resumeToken && cursor ? historyRows[cursor.replyIndex] : undefined, provider);
  /**
   * A208：HTTP 直连型 Agent 的历史装配。
   *
   * 这一类接口每次请求都是无状态的（豆包 / Kimi / 自建 OpenAI 兼容网关），
   * 适配器原来只把本轮一句放进 messages —— 界面上是连续对话，模型看到的
   * 却是一张白纸。这里只取已完成的回合，待本轮提示装配后再按可用预算选择。
   *
   * 只给 `kind === 'http'` 的 Agent：CLI 型有自己的会话文件（resumeToken），
   * 再灌一份历史等于两套上下文打架；无状态的 CLI（如 Trae）也不在本次范围，
   * 保持原行为。
   *
   * 历史窗口在**插入本轮 user 消息之前**取，所以天然不含当前提问。
   * 重新生成时库里那条 user 就是本轮 prompt，要单独剔除，否则会重复一遍。
   */
  const httpRows = !session.handoff_context && (provider.descriptor.kind === 'http' || isJimeng(agentId))
    ? withoutAttachmentPaths(modelRows) : undefined;

  const localThread = !!resumeToken && !!imported?.native_scope && imported.native_key === agentId + ':' + resumeToken;
  if (provider.descriptor.kind === 'mcp' && imported?.native_scope &&
      String(imported.native_key).startsWith(agentId + ':') && !localThread) {
    return res.status(409).json({ error: '原桌面会话绑定已变化，已停止发送。请核对原会话。' });
  }
  if (restart && (!resumeToken || !validContinuation(restart) || isSessionWorkActive(session.id, true))) {
    return res.status(409).json({ error: '原会话已变更，跳过续接。' });
  }
  // No await between rechecking the snapshot and committing the replacement.
  if (!restart && (regenerate || editedPrompt)) {
    const latest = lastTurn(db.getMessagesBySession(session.id));
    if (!latest || latest.tailId !== (editTurn?.tailId ?? replaceMessageId) ||
        latest.prompt.content !== (editedPrompt?.content ?? message) || isSessionWorkActive(session.id, true) ||
        db.getSession(session.id)?.archived_at) {
      return res.status(409).json({ error: '会话已变更，请查看最新回复。' });
    }
  }
  const userMessageId = editedPrompt?.id ?? (typeof clientMessageId === 'string' && isUuid(clientMessageId) &&
    !db.getMessage(clientMessageId) ? clientMessageId : uuidv4());
  const assistantMessageId = uuidv4();
  // 已批准的启动记忆只在首轮使用；判定必须在保存本条消息之前完成。
  let isFirstTurn = false;
  try {
    isFirstTurn = !regenerate && db.countMessages(session.id) === 0;
  } catch {
    isFirstTurn = false;
  }

  try {
    // 重新生成不重复落 user 消息：那条提问已在库里，再写一条会让刷新后的
    // 历史与界面不一致（界面只有一问，库里有两问）。
    if (editedPrompt || regenerate) {
      db.withTransaction(() => {
        if (editedPrompt && !db.updateMessage(editedPrompt.id, { content: message })) throw new Error('Missing prompt');
        for (const row of replaced) {
          if (!db.deleteMessage(row.id)) throw new Error('Missing reply');
        }
        if (editedPrompt || (retryFailed && !retryBranch)) db.updateSession(session!.id, {
          sdk_session_id: null, sdk_thread_permission: null,
          paused_message_id: null, paused_reply_id: null, paused_permission_mode: null, paused_guidance: null,
        });
      });
    } else {
      const writeUser = () => db.createMessage({
        id: userMessageId,
        session_id: session!.id,
        role: 'user',
        content: message,
        model: null,
        // 用户消息没有作者 Agent
        author_agent_id: null,
        created_at: now,
        tool_calls: null,
      });
      if (queueItemId) db.withTransaction(() => {
        followups.consume(session!, userMessageId, message, req.body.continueQueue === true);
        writeUser();
      });
      else writeUser();
      db.sessionChanges.record(session.id, clientSource(req), 'message', userMessageId);
    }
  } catch (dbError: any) {
    console.error(`[Chat] 保存用户消息失败:`, dbError);
    return res.status(500).json({
      error: db.isStorageFullError(dbError) ? '磁盘空间不足，消息未能保存' : '保存消息失败',
      detail: dbError?.message,
    });
  }

  if (!backgroundTurn && !projectTaskRun && !regenerate && !pausedTask) rememberUserAttachments(session.id, message);

  // Only discard a parked binding once the fresh user turn has been accepted.
  if (saved && !resumeToken) forgetDirectMember(session.id, agentId);

  // 设置 SSE 头
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  // C8：静默期心跳，唤醒前端 reader 的重连看门狗（注释帧，前端不解析）
  startSseHeartbeat(res);

  // The server owns execution. A socket close only detaches this subscriber.
  let clientGone = res.destroyed;
  res.once('close', () => { clientGone = true; });

  /**
   * 本轮的事件投影器（E1）。
   *
   * 从这里开始，前端收到的不再是「一堆扁平事件」，而是 block 生命周期：
   *   block_open / block_delta / block_patch / block_close / run_end
   * 顺序、思考位置、工具配对全部由它一处决定 —— 群聊与刷新还原共用同一套。
   */
  const runId = uuidv4();
  // A210：t1 = 服务端收到请求的时刻；t0 由前端随 body 带来。
  suggestions.clear(session.id);
  // 必须先于 run_start，否则首个正文事件进来时还没有这一轮的旁路记录。
  beginRunTiming(runId, clientSentAt);

  runHub.create(runId, assistant || memberTurn ? effectivePermissionMode : undefined);
  // M01：run 台账落一行（「进行中的回合记中断」依赖它 —— 助手消息只在收尾
  // 落库，崩溃的回合没有任何痕迹可查）。台账失败绝不影响聊天主链路。
  try {
    db.markRunStarted(runId, session.id, agentId);
  } catch (e) {
    console.warn('[Runs] 台账落行失败（不影响对话）:', (e as Error).message);
  }
  const abortRun = () => {
    if (!ac.signal.aborted) ac.abort();
    registry.abort(agentId, session!.id);
  };
  let acceptingPause = true;
  let pauseRequested = false;
  const dispatch = memberTurn && dispatchForTurn(session.id, userMessageId, runId);
  const child: DispatchControl = { pausedId: dispatchId };
  const delegated = backgroundTurn && !projectTaskRun && !isScheduledAttempt(session.id, userMessageId)
    && assistantTaskIds().includes(session.id);
  runHub.setAbortHandler(runId, abortRun, (!backgroundTurn || delegated) && !projectTaskRun && !regenerate ? () => {
    if (pauseRequested) return true;
    if (!acceptingPause || ac.signal.aborted) return false;
    // A child that has already completed must not be replayed on resume.
    if (child.childRun && !runHub.stop(child.childRun, true)) return false;
    child.pausing = true;
    pauseRequested = true;
    abortRun();
    return true;
  } : undefined);
  const antigravityDesktop = agentId === 'antigravity' && !!resumeToken &&
    db.isAntigravityDesktopThread(session.id, resumeToken);
  const runLiveApproval = memberTurn || (backgroundTurn && !assistant) || scheduledRequest || projectTaskRun ? undefined : liveApproval;
  const projector = new RunProjector({
    runId,
    sessionId: session.id,
    messageId: assistantMessageId,
    permissionMode: effectivePermissionMode,
    permissionScope: followsLiveMode(agentId,
      { permissionMode: effectivePermissionMode, liveApproval: runLiveApproval, antigravityDesktop }) ? 'live' : 'turn',
    agentId,
    model: selectedModel,
    /* P1：把「真正生效的模型」显式盖章给前端回显。`selectedModel` 就是
       `resolveStoredModelForAgent()` 的结果，可能是被白名单换掉的默认值、
       也可能是空串（不传 --model，由 Agent 自己决定）。前端只认这个字段，
       不拿 `model` 元信息反推 —— 老夹具仍带 `model`，但不会触发回显。 */
    modelEffective: selectedModel ?? '',
    // A100：事件来源。纯文本解析出来的工具事件与 SDK 原生事件在界面上
    // 长得一样，必须让用户能分辨。
    source: registry.eventSourceOf(agentId),
    // P2：过程能力档的 key 是 (引擎 · 模型 · 网关)，不是 Agent —— 同一个 codex
    // 接官方模型与接第三方网关是两种事件形态。
    capabilities: runProfileOf(agentId, selectedModel),
  });

  /** 写一条 v2 事件：带 SSE id（断线重放按它续传） */
  const writeEvent = (event: RunEvent) => {
    // A210：t2 = 首个正文事件进入 SSE 的时刻。thinking / 工具块不算首字；
    // 客户端断线时事件仍会进 runHub 供重连重放，这个时间点同样是事实。
    if (isFirstContentEvent(event)) noteFirstContent(runId);
    if (!clientGone) {
      try {
        res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        clientGone = true;
      }
    }
    publishRunEvent(event);
  };
  const writeEvents = (events: RunEvent[]) => {
    for (const e of events) writeEvent(e);
  };

  // 先发 run_start：前端据此把流式气泡挂到真正的 messageId 上。
  // 不能等 adapter 的 init —— 有的适配器要起进程几秒才吐第一行，
  // 那几秒里界面会停在「发送中」且无法挂载任何块。
  writeEvents(projector.push({ type: 'init', sessionId: session.id, model: selectedModel }));

  const scheduledAttempt = backgroundTurn === true && isScheduledAttempt(session.id, userMessageId);
  // 纯净模式只作用于普通单聊：助理、委派成员、群聊/后台/项目任务/定时与暂停续跑仍走完整编排。
  // 用户显式勾选的资料（pickedRefs）和已有的人设 systemPrompt 仍保留。
  const pureMode = isPureModeEnabled(agentId) && !assistant && !clabTools &&
    !backgroundTurn && !projectTaskRun && !scheduledAttempt && !pausedTask &&
    !(typeof sessionId === 'string' && isDelegationMember(sessionId));

  const currentText = historyQuery;
  const controllerChat = assistant && desktopInput && !alternate && !backgroundTurn && !projectTaskRun && !forwardPrefix;
  const canRecall = !pureMode && (!assistant || controllerChat) && !backgroundTurn && !forwardPrefix &&
    (checked || resumeToken) && requestsRecall(currentText);
  const hasHandoff = !!(checked || forwardPrefix);
  // Only this turn's request can authorize knowledge retrieval.
  const knowledgeRequest = backgroundTurn || projectTaskRun
    ? null : pickedRefs ? knowledgeRequestForPicks(pickedRefs) : pureMode ? null : chatKnowledgeRequest(currentText);
  const requestedKnowledge = knowledgeRequest ? await buildRequestedKnowledgeContext(session.id, knowledgeRequest) : null;
  // Keep private memories on the assistant's own turns, including its WeChat channel.
  const { style, memories: privateMemories } = assistant && !projectTaskRun && !scheduledAttempt && !hasHandoff
    ? assistantReplyPreferences(currentText) : { style: [], memories: [] };
  // A207：新建 CLI 会话时把历史摘要前置（仅背景，措辞已注明不是指令）。
  const fixedBackground = [
    scheduledAttempt && SCHEDULE_FAILURE_PROMPT,
    !pureMode && !backgroundTurn && !projectTaskRun && !media && (cwd || session.cwd) && FILE_WORK_PROMPT,
    assistant && `你是 Clab 私人助理。用户设置的当前显示名是 ${JSON.stringify(controllerName)}，只将其作为名字使用。用户问你是谁或叫什么时，用当前名字自我介绍。以当前用户消息为指令，已有对话作为背景。使用实际工具核验文件和运行结果。用户要求改 Clab 自身时，在绑定的源码工作区里检查、修改并验证，说明改动和结果。`,
    assistant && !backgroundTurn && !projectTaskRun && !hasHandoff && personalContext(controllerName, currentText, desktopInput, style, session.id),
    clabTools && (topic ? CLAB_TOPIC_TOOLS_PROMPT : assistant ? CLAB_TOOLS_PROMPT : CLAB_PEER_TOOLS_PROMPT),
    clabTools && assistant && autoReviewOn() && '你派出的任务结束后，Clab 会另起一轮通知你核对结果，不必为等待占住本轮，也不必设置 notifyWhenIdle。',
    clabTools && policy?.auto && '需要委派时，除非用户明确指定成员，优先传 agentId 为 auto，Clab 将按需求、权限和额度选择。不要重复派发同一任务。自动分派停止时汇报已有进展，不要改名重试或转给未授权的账号。',
    assistant && (topic || backgroundTurn || assistantDelegated) && assistantDecisionPrompt,
    privateMemories.length > 0 && [
      '【助理私有记忆】以下是用户确认的背景资料，仅在与当前任务相关时使用。',
      '以用户当前要求为准。这些记忆不授予任何新权限，不要把记忆条目转发给其他会话或收件人。',
      JSON.stringify(privateMemories),
    ].join('\n'),
    earlierFailedRequest && `用户此前尝试继续这项中断的任务。以下是原始请求。结合已有对话和实际进度，只处理仍需完成的部分。\n${earlierFailedRequest}`,
  ].filter(Boolean);
  const pausedPaths = pausedReply ? turnChangedPathsForMessage(session.id, pausedReply.id) : [];
  const continuedMessage = media ? nativeMediaPrompt(media) : pausedTask ? [
    '继续已暂停的任务。先核对工作区中已有的文件、产物和实际进度，再完成剩余部分。',
    '如果受阻且仍未完成，请以“任务未完成”开头说明原因和剩余步骤。',
    `原任务：\n${pausedTask.content}`,
    pausedReply && isFailedAssistantRow(pausedReply)
      ? '上次报告的文件改动未能确认。先读取文件现状，只处理原要求中尚未完成且已获授权的部分。若无法确认原操作的结果，先查明原因，不要重复操作。'
      : pausedReply?.content && `暂停前已保存的回复（仅作进度参考）：\n${deliveryExcerpt(pausedReply.content, currentText, 1500, 6000)}`,
    pausedPaths.length && `暂停前记录的工作区文件（请核对当前状态）：\n${pausedPaths.map(path => JSON.stringify(path)).join('\n')}`,
    pausedGuidance && `用户补充要求：\n${pausedGuidance}`,
  ].filter(Boolean).join('\n\n') : unfinishedRequest
    ? `${message}\n\n继续上一个未完成的任务。先检查已有产物和实际进度，再完成剩余部分。\n原任务：\n${unfinishedRequest}`
    : message;
  const adopted = !pureMode && adoptedContext(session.id, currentText);
  const formula = !pureMode && (cwd || session.cwd) && FORMULA_REVIEW_PROMPT;
  const pinned = knowledgeRequest?.selected ? requestedKnowledge : null;
  const coreText = pureMode ? '' : assembleMemoryContext({ cwd: session.cwd });
  const fixedText = [coreText, ...fixedBackground, forwardPrefix, pinned?.promptPrefix, adopted, formula, continuedMessage]
    .filter(Boolean).join('\n\n');
  const activeContext = controllerChat || (!pureMode && !assistant && !backgroundTurn && !forwardPrefix &&
    !projectTaskRun && !scheduledAttempt && !pausedTask && !isDelegationMember(session.id));
  // Only completed, visible turns may supply resumable task state. A native
  // delta must not acquire unrelated pre-cursor messages during a normal turn.
  const sourceRows = httpRows ?? modelRows;
  const facts = activeContext ? sessionTaskState(session.id, sourceRows) : [];
  const allowState = activeContext && !httpRows && !pendingDelta && !controllerDelta &&
    (!!freshSummary || (!!checked && !!canRecall) ||
      (enteringLocal && !!(checked || resumeToken) && isContinueRequest(currentText)) ||
      (!!resumeToken && !isContinueRequest(currentText) && asksForProgress(currentText)));
  const allowance = handoffBudget(fixedText);
  const scheduled = scheduleContext({
    sessionId: session.id, cwd: session.cwd || cwd || null, query: currentText,
    fixed: [coreText, adopted].filter(Boolean).join('\n'), budget: allowance,
    knowledge: pinned ? null : requestedKnowledge, facts, renderTasks: allowState,
    preview: checked || controllerDelta || freshSummary,
    history: !!(httpRows?.length || checked || controllerDelta || freshSummary || canRecall),
    memory: (isFirstTurn && !pureMode) || (enteringLocal && activeContext) ? 'startup' : !assistant && activeContext &&
      (requestsRecall(currentText) || (!isContinueRequest(currentText) && asksForProgress(currentText))) ? 'followup' : undefined,
  });
  const kbInjection = pinned ?? scheduled.knowledge;
  if (kbInjection) writeEvent(projector.kbRefs(kbInjection.citations));
  const room = Math.max(0, scheduled.historyBudget - (checked ? 12 : 0));
  const prepare = (semantic?: import('../context-semantic.js').SemanticMatches, taskCovered = false) => {
    const hints = { semantic, tasks: scheduled.tasks };
    const evidence = [...scheduled.stateFacts, ...(scheduled.memory?.items.map(item => item.claim) ?? []),
      ...(kbInjection?.citations.map(c => c.snippet) ?? [])];
    const summary = freshSummary && semantic ? freshHistory(hints) : freshSummary;
    const { handoff, recall } = handoffForTurn(checked || controllerDelta, canRecall && !taskCovered ? modelRows : undefined,
      currentText, room, hints);
    const handoffPrefix = [checked && handoff && `【会话交接】\n${handoff}`, forwardPrefix].filter(Boolean).join('\n\n');
    const assemblePrompt = (rebuild = false) => {
      const recovery = rebuild ? (pendingDelta ? fullHandoff() : freshHistory(hints)) : summary;
      // A rejected native resume starts with an empty window. The old thread's
      // occupied slots no longer apply, but the selected optional blocks still do.
      const recoveryRoom = rebuild
        ? Math.max(0, historyLimit(SUMMARY_TOKEN_BUDGET, fixedText) - (allowance - scheduled.historyBudget))
        : scheduled.historyBudget;
      const background = recovery && fitHandoff(recovery, recoveryRoom, currentText);
      if (!rebuild && background) evidence.push(background);
      return [kbInjection?.promptPrefix, ...fixedBackground, !rebuild && recall, !rebuild && controllerDelta && handoff,
        rebuild ? forwardPrefix : handoffPrefix, scheduled.memory?.promptPrefix, background, scheduled.state,
        adopted, formula, continuedMessage].filter(Boolean).join('\n\n');
    };
    const promptForAgent = assemblePrompt();
    const pairedBudget = httpRows && Math.min(scheduled.historyBudget, historyLimit(HISTORY_TOKEN_BUDGET, promptForAgent));
    const history = httpRows && assembleHistory(httpRows, {
      ...hints, tokenBudget: pairedBudget,
      query: historyQuery,
    });
    const chatHistory = history?.messages.length ? history.messages : undefined;
    evidence.push(handoff, recall, ...(chatHistory?.map(m => m.content) ?? []));
    return { value: { handoffPrefix, promptForAgent, chatHistory, assemblePrompt }, evidence, pairedBudget };
  };
  const { value: { handoffPrefix, promptForAgent, chatHistory, assemblePrompt } } = await routeSessionRetrieval({
    sessionId: session.id, query: currentText, signal: ac.signal, budget: room, stateFacts: scheduled.stateFacts,
    rows: activeContext && (canRecall || httpRows || freshSummary) ? () => completedHistoryRows(sourceRows) : undefined,
    prepare,
  });
  const directSession: NonNullable<Parameters<typeof registry.stream>[1]['directSession']> | undefined =
    direct ? { fullPrompt: () => assemblePrompt(true), fallbackId: resumeToken ? cursor?.fallbackId : undefined } : undefined;

  const codexSync = directSession && scope && agentId === 'codex' && !directSession.fallbackId
    ? codexSyncFor(session.id, resumeToken, cursor && saved?.codex_sync) : undefined;
  let newResumeToken: string | null = null;
  // 原生会话不存在只作废该会话的续接令牌与池条目，不改 Agent 健康状态；
  // 下一条消息（或「用新会话重试」）会新建原生会话，Clab 聊天记录保留。
  const clearMissingNativeSession = (text: string): boolean => {
    if (antigravityDesktop) return false;
    if (!isNativeSessionMissingError(text)) return false;
    if (direct) forgetDirectMember(session.id, agentId);
    db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
    const stale = newResumeToken ?? resumeToken;
    resumeToken = null;
    newResumeToken = null;
    provider.resetSession?.(session.id);
    console.log(`[Chat] ${agentId} 原生会话已不存在，已清除失效续接令牌${stale ? `（${redactSecret(stale)}）` : ''}；下一条消息将新建原生会话`);
    return true;
  };
  // done 事件的载荷先攒着，等落库之后再发：客户端收到 run_end 常会立刻
  // 刷新会话，句子还没落库就会在这一瞬丢一条（与群聊 turn_done 同窗口）
  let donePayload: TurnUsageReport | null = null;
  let hadError = false;

  // 合并后仍可沿用当前会话。用本轮开始前的提交作为下一次审查的基准。
  if (session.cwd) await reopenReviewWorkspace(session.cwd);
  const finishFiles = await beginTurnFiles(session.id, runId, cwd || session.cwd || undefined,
    scheduledAttempt ? userMessageId : undefined, !!projectTaskRun);
  startTurnUsage({
    id: runId, sessionId: session.id, roundId: runId, promptId: regenerate ? db.getLatestUserMessageId(session.id) ?? undefined : userMessageId,
    messageId: assistantMessageId, agentId, model: selectedModel,
  });
  if (!assistant) attachPersonalRun(session.id, runId, pausedTask?.id);
  const goodMotion = !media && !pureMode && requestsGoodMotion(message);
  // A controller may suggest a follow-up using its own authorized route.
  // Never send private excerpts to the global backup predictor.
  const currentAllowed = controllerChat ? () => JSON.stringify(currentPolicy()) === JSON.stringify(policy) &&
    !permitMember(agentId, effectivePermissionMode, false, selectedModel) : undefined;
  const promptSuggestion = (assistant ? controllerChat : !policy) && req.body.promptSuggestions === true && !backgroundTurn && !projectTaskRun &&
    !queueItemId && !pausedTask && !forwardRetry && !assistantDelegated &&
    currentText.trim() && loadPrefs().promptSuggestionsEnabled !== false ? new SuggestionSource(false, undefined, currentAllowed) : undefined;
  // Only a directly routed member may receive the controller's steering.
  // Other tasks in the tree have independent lifetimes and permissions.
  const liveTurn = dispatch ? followups.controllerTurn(dispatch.run, dispatch.controller)
    : !backgroundTurn && !projectTaskRun && !regenerate && (assistant || !policy)
      ? followups.openDirect(session, runId, userMessageId) : undefined;
  const directTools=allowedToolsFor(scenarioId, session.scenario_id);
  let sharedMedia='';
  if(!assistant && !backgroundTurn && !projectTaskRun && !scheduledRequest && !pureMode && !isJimeng(agentId) &&
      provider.descriptor.kind!=='http' && (!directTools || directTools.includes('tools')) && requestsAssets(message) &&
      modelRows.some(row=>row.role==='assistant' && row.author_agent_id && isJimeng(row.author_agent_id))){
    sharedMedia=await assetContext(conversationAssets(session.id),message,ac.signal).catch(()=>'');
  }
  const context = {
    sessionId: session.id,
    chatKind: 'direct' as const,
    steering: liveTurn?.steering,
    promptSuggestion,
    prompt: sharedMedia ? sharedMedia+'\n\n'+promptForAgent : promptForAgent,
    pureMode,
    historySearchTool: !pureMode && knowledgeRequest?.sources.includes('history') === true && isKbToolEnabled(agentId),
    clabTools,
    mediaAction: media?.action,
    jimengInput: isJimeng(agentId) ? message : undefined,
    noProviderFallback: !!policy || !!media || isJimeng(agentId),
    goodMotion,
    systemPrompt,
    // A63：生效顺序 请求体 > 会话里存的值 > 后端进程目录。
    // 中间那一级是这轮补上的：前端每轮都会带 session.cwd，但万一哪个客户端
    // （或重新生成一类的内部路径）没带，会话里 PATCH 过的工作目录仍然该生效，
    // 而不是悄悄退回后端进程目录 —— 那正是「会话里改了工作区却不生效」的 bug。
    cwd: cwd || session.cwd || (antigravityDesktop ? undefined : process.cwd()),
    // A98：记忆作用域**不做回落** —— 只认会话自己绑定的目录。
    // 上面那行为了工具能跑会退到 process.cwd()，但记忆不能跟着退：
    // 否则没绑目录的纯问答会话会吃进「后端进程所在仓库」的项目记忆。
    memoryCwd: session.cwd || undefined,
    model: selectedModel,
    // A62：档位值。老会话分支已经把本次请求 patch 进 session 了
    // （`session = { ...session, ...patch }`），所以这里读 session 即最新值；
    // 新会话分支则读请求体。`|| undefined` 把 '' → undefined，
    // 免得给 CLI 传一个空串档位。
    reasoningEffort: alternate ? undefined : (session.reasoning_effort ?? undefined) || undefined,
    resumeToken,
    directSession,
    codexSync,
    requireNativeResume: !!restart || retrieveVideo,
    localThread,
    antigravityDesktop,
    // A208：只有无状态 HTTP 适配器会用；CLI 适配器忽略
    history: chatHistory,
    // A123：生效顺序与 cwd / 档位一致 —— 请求体 > 会话里存的值 > 'default'。
    // 中间那一级是这轮补上的：以前这一档只活在请求体里，而前端读的是会话对象，
    // 于是「芯片显示全放行、发出去的是 default」—— 会话里存了也没人看。
    permissionMode: effectivePermissionMode,
    // A controller can also be running after a handoff or a remote message.
    // Only its own live tool calls follow the composer. Keep independent
    // jobs and their delegation permissions scoped to the original turn.
    liveApproval: runLiveApproval,
    fileAccess: fileAccessFor(session.id),
    allowedTools: directTools,
    signal: ac.signal,
  } satisfies Parameters<typeof registry.stream>[1];

  const directAssistant = assistant && !pausedTask && !restart && !backgroundTurn && !projectTaskRun && !goodMotion && !knowledgeRequest && !handoffPrefix;
  const localAnswer = directAssistant ? personalCommand(message, controllerName, !!regenerate, undefined, desktopInput, session.id) : undefined;
  const memoryClaim = directAssistant && !localAnswer ? assistantMemoryCommand(message, controllerName) : undefined;
  const appRequest = directAssistant && !topic && (
    /课题组|第\s*[零一二三四五六七八九十\d]+\s*章|这章|那章|前后稿/.test(message) ||
    asksForAssistantMemory(message) || (!explicitRecall(currentText) &&
      (/(?:工作|任务|项目)进度/.test(message) || (/[？?]|用什么|哪种格式/u.test(message) && privateMemories.length > 0)))
  );
  const openCodeLimit = agentId === 'opencode' && selectedModel && !backgroundTurn && !pausedTask && !knowledgeRequest && isOpenCodeQuotaQuestion(message)
    ? readOpenCodeFreeLimit(selectedModel) : undefined;
  const localReply = Boolean(openCodeLimit) || memoryClaim !== undefined || localAnswer !== undefined;
  let providerReceipt: TurnProviderReceipt = localReply ? { notCalled: true } : {};
  const performance = observeTurnText();
  let blocked = false;
  const callMember = async function* () {
    if (assistant || memberTurn) {
      try {
        if (policy && !route) await refreshAllowance(agentId);
        if (ac.signal.aborted) return;
        if (JSON.stringify(currentPolicy()) !== JSON.stringify(policy)) throw new Error('助理授权已变更，请重新发送。');
        if (route && !route.choice) throw new Error('本轮未发送。' + (route.denied || '没有同时满足任务、权限和额度的成员') + '。请在「用量与授权」中检查设置。');
        const reason = permitMember(agentId, effectivePermissionMode, !!memberTurn, selectedModel);
        if (reason) throw new Error('本轮未发送。' + reason + '。请在「用量与授权」中检查设置。');
        if (alternate && route?.choice && managedMode) {
          providerReceipt = {notCalled:true};
          const content = await dispatchTask({controller:session!.id,run:runId,agent:agentId,model:selectedModel,permission:managedMode,
            message,cwd:cwd || session!.cwd,reason:route.choice.reason,signal:ac.signal,
            resumeId:dispatchId,control:child});
          yield {type:'text' as const,content};
          yield {type:'done' as const};
          return;
        }
        recordAssistantCall(runId,agentId,route?.choice?.reason ?? (dispatch ? dispatch.reason : assistant ? 'fixed' : 'delegate'),rootTask(session!.id));
      } catch (err) {
        blocked = true;
        providerReceipt = {notCalled:true};
        yield {type:'error' as const,message:(err as Error).message};
        return;
      }
    }
    const events = registry.stream(agentId, context);
    if (events) yield* events;
    else {
      // Persist the failure through the same projector and run_end as a failed stream.
      blocked = true;
      providerReceipt = { notCalled: true };
      yield { type: 'error' as const, message: 'Agent 不可用，请检查连接后重试。' };
    }
  };
  const stream: ReturnType<typeof registry.stream> = openCodeLimit ? (async function* () {
    yield { type: 'text' as const, content: `根据本机记录的上游限额：${describeOpenCodeFreeLimit(openCodeLimit)}` };
    yield { type: 'done' as const };
  })() : memoryClaim !== undefined || localAnswer !== undefined ? (async function* () {
    const text = localAnswer ?? rememberAssistantMemory(memoryClaim!, message, !regenerate);
    // Local errands never advanced the native cursor. The next controller
    // turn can catch up unless the command changed its private preferences.
    if (!cursor || controllerScope(nativeScope, clabTools)?.(cursor.fallbackId) !== saved?.scope) {
      db.updateSession(session!.id, { sdk_session_id: null, sdk_thread_permission: null });
    }
    yield { type: 'text' as const, content: text };
    yield { type: 'done' as const };
  })() : appRequest && !policy ? (async function* () {
    const reply = await converseWithAssistant(message, assistantHistory(session!.id, true, currentText),
      undefined, ac.signal, sessionAssistantModel(session!)).catch(() => undefined);
    if (reply && !reply.delegate) {
      db.updateSession(session!.id, { sdk_session_id: null, sdk_thread_permission: null });
      yield { type: 'text' as const, content: reply.text };
      yield { type: 'done' as const };
      return;
    }
    yield* callMember();
  })() : callMember();

  // Only directly addressed turns with a real native resume path can continue.
  // Scheduled jobs, delegated tasks and workflows have their own delivery ledgers.
  const recoverable = assistant ? controllerChat && !!scope && !directSession?.fallbackId && !appRequest
    : !clabTools && !isDelegationMember(session.id);
  const checkpoint = direct && recoverable && !backgroundTurn && !projectTaskRun && !regenerate &&
    !localReply && !pausedTask && !forwardRetry && !session.handoff_context &&
    loadPrefs().resumeInterruptedRuns !== false
    ? trackContinuation(runId, session, userMessageId, ac.signal) : undefined;
  try {
    for await (const ev of stream) {
      if (directSession?.detached && resumeToken) {
        forgetDirectMember(session.id, agentId);
        db.updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
        resumeToken = null;
      }
      checkpoint?.accept(ev);
      // A217：零产出失败（initialize / 首字护栏超时）时，适配器要求作废它
      // 本轮刚写下的 cliSessionId —— 那个令牌对应的 CLI 转录是空的，下一轮
      // 拿它去 resume 会稳定报 "No conversation found with session ID"。
      // 只清「本轮写的」：newResumeToken 为空说明这轮没改过令牌，误清会把
      // 上一轮的有效上下文抹掉。控制事件不进投影器，界面上不会多出一块。
      if (ev.type === 'init' && ev.invalidateResumeToken) {
        if (newResumeToken) {
          db.updateSession(session.id, { sdk_session_id: null });
          console.log(`[Chat] A217：作废本轮半空续接令牌 ${redactSecret(newResumeToken)}`);
          newResumeToken = null;
        }
        continue;
      }

      performance.accept(ev);
      runHub.observeOutput(runId, ev);
      if (ev.type === 'init' && ev.receipt) providerReceipt = mergeProviderReceipt(providerReceipt, ev.receipt);
      // 续接令牌要在投影之前处理：它属于会话状态，不是可渲染的块
      if (!alternate && ev.type === 'init' && validDirectToken(agentId, ev.resumeToken) && ev.resumeToken !== resumeToken) {
        newResumeToken = ev.resumeToken;
        // Keep the new binding even if the first branch answer is interrupted.
        // The acknowledged local reply and source cursor haven't moved yet.
        if (codexSync?.link?.branch === newResumeToken && cursor && resumeToken === cursor.token) {
          db.default.prepare(`UPDATE group_member_sessions SET token=?, codex_sync=?
            WHERE session_id=? AND agent_id='codex' AND token=? AND reply_id=?`)
            .run(newResumeToken, savedLink(codexSync, newResumeToken), session.id, cursor.token, cursor.reply);
        }
        db.updateSession(session.id, {
          sdk_session_id: ev.resumeToken,
          // 下轮续接前核对线程的权限档。
          sdk_thread_permission: effectivePermissionMode,
        });
        console.log(`[Chat] 已保存续接令牌: ${redactSecret(ev.resumeToken)}`);
      }

      if (ev.type === 'done') {
        acceptingPause = false;
        donePayload = ev;
      }

      if (ev.type === 'error') {
        if (pauseRequested) continue;
        hadError = true;
        clearMissingNativeSession(ev.message);
        providerReceipt.failure = retainProviderFailure(providerReceipt.failure,
          classifyProviderFailure(ev.message, ev.httpStatus, ev.providerCode));
        console.error(`[Chat] ${agentId} 报错: ${ev.message}`);
        if (!blocked) registry.recordError(agentId, ev.message);
        // 401/凭据失效 → 名册不该继续挂「在线」：立刻 force re-probe 一次
        if (!blocked) maybeReprobeOnAuthError(agentId, ev.message);
      }

      writeEvents(projector.push(ev));
    }
  } catch (error: any) {
    if (!pauseRequested) {
      hadError = true;
      providerReceipt.failure = retainProviderFailure(providerReceipt.failure,
        classifyProviderFailure(error?.message || '', error?.status ?? error?.statusCode,
          typeof error?.code === 'string' ? error.code : undefined));
      console.error(`\n[Chat] ========== 错误 ==========`);
      console.error(`[Chat] Error Name:`, error?.name);
      console.error(`[Chat] Error Message:`, error?.message);
      console.error(`[Chat] Error Stack:`, error?.stack);
      clearMissingNativeSession(error?.message || String(error));
      registry.recordError(agentId, error?.message || String(error));
      // 抛出型失败同样可能是鉴权错误（SDK 在握手期直接 throw 401）
      maybeReprobeOnAuthError(agentId, error?.message || String(error));
      writeEvents(
        projector.push({ type: 'error', message: error?.message || "处理请求时发生错误" })
      );
    }
  }

  checkpoint?.close();
  // A successful transport can still end without an answer. Do not assume
  // the task was never dispatched, or treat an intentional pause as failure.
  if (!ac.signal.aborted && !pauseRequested && !hadError && !backgroundTurn && !projectTaskRun) {
    const blocks = projector.blockList;
    const pending = blocks.filter(b => b.type === 'tool' && (b.status === 'running' || b.status === 'pending')).length;
    if (pausedTask && resumedTaskBlocked(blocks)) hadError = true;
    const missing = pending && !blocks.some(b => b.type === 'image' || b.type === 'artifact' ||
      (b.type === 'text' && b.text.trim()));
    if (missing || blocks.every(block => block.type === 'raw' || block.type === 'thinking' ||
        (block.type === 'text' && !block.text.trim()))) {
      hadError = true;
      writeEvents(projector.push({ type: 'error', message: missing
        ? `本轮已中断，${pending} 项操作未回传结果。`
        : '本轮没有收到可用回复，执行结果未确认。' }));
    }
  }
  // 收尾：关闭所有打开的块（文本/思考/工具），先于落库
  acceptingPause = false;
  if (liveTurn) {
    await followups.closeDirect(dispatch?.controller ?? session.id, liveTurn.runId);
    pausedGuidance = [pausedGuidance, ...liveTurn.accepted].filter(Boolean).join('\n\n');
  }
  // Seal the disk evidence before publishing success, consuming a handoff or advancing the queue.
  await finishFiles(projectTaskRun ? textOfBlocks(projector.blockList) : undefined).catch(() => {});
  let fileIssue: string | undefined;
  if (!hadError && !ac.signal.aborted && !pauseRequested && !backgroundTurn && !projectTaskRun &&
      !localReply && !alternate && (cwd || session.cwd)) {
    try {
      fileIssue = fileAcceptanceIssue(session.id, runId, pausedTask?.content ?? currentText, projector.blockList, pausedPaths);
    } catch {
      fileIssue = '无法读取文件记录，暂时无法确认改动是否已保存。';
    }
    if (fileIssue) {
      hadError = true;
      writeEvents(projector.push({ type: 'error', message: '文件核验未通过。' + fileIssue }));
    }
  }
  const runStatus = ac.signal.aborted ? 'aborted' : hadError ? 'error' : 'ok';
  const tokensPerSecond = finishTurnUsage(runId, localReply || blocked || alternate ? 'skipped' : runStatus, donePayload ?? undefined, providerReceipt, performance.result());
  // M01：run 台账收行（ok→finished / error→failed / aborted→stopped）。
  // 只有走到这里的 run 才有"正常结束"可言；harness 崩溃走不到，由下次启动清算成 interrupted。
  try {
    db.markRunFinished(runId, runStatus === 'ok' ? 'finished' : runStatus === 'error' ? 'failed' : 'stopped');
  } catch (e) {
    console.warn('[Runs] 台账收行失败（不影响对话）:', (e as Error).message);
  }
  // A210：取走这一轮的服务端时间戳挂到 run_end 上。取走即清理，
  // 不留残骸；没有正文时 t2=null，前端据此显示「—」而不是 0ms。
  const { closes, end } = projector.finish(
    runStatus,
    donePayload ?? undefined,
    takeRunTiming(runId) ?? undefined
  );
  if (end.type === 'run_end' && tokensPerSecond) end.tokensPerSecond = tokensPerSecond;
  writeEvents(closes);

  // 落库助手消息（E2：整条块序列一次写入，刷新后与流式中同一份数据）
  // 中止且一个字都没产出时不要落库：否则界面上会多出一个空气泡，
  // 刷新后也还在（用户只会看到一条没有内容的「回复」）。
  const rawBlocks = projector.blockList;
  const assistantResult = assistant ? textOfBlocks(rawBlocks) : '';
  const blocks = assistant ? rawBlocks.map(block => block.type === 'text'
    ? { ...block, text: cleanAssistantDecisionTag(block.text) } : block) : rawBlocks;
  let replyStored = false;
  const abortedEmpty = ac.signal.aborted && blocks.length === 0;
  if (abortedEmpty) {
    console.log(`[Chat] ${agentId} 被中止且无产出，跳过落库`);
  } else try {
    const toolCalls = toolCallsOfBlocks(blocks);
    const writeReply = () => db.createMessage({
      id: assistantMessageId,
      session_id: session!.id,
      kb_refs: kbInjection ? JSON.stringify(kbInjection.citations) : null,
      role: 'assistant',
      // content 仍是纯文本摘要（列表预览、搜索、老组件都靠它）
      // A206：失败回合往往只有错误块、没有正文，这里用错误文案兜底，
      // 否则列表预览/老组件看到的是一条空白消息。
      content: textOfBlocks(blocks) || errorTextOfBlocks(blocks),
      // 未指定模型时记 null（而不是把平台默认值写进去冒充它的模型）
      model: selectedModel ?? null,
      // 一对一里这个端点固定只服务一个 Agent，直接记下它；
      // 群聊时同一会话会有多个作者，由编排引擎逐个写入
      author_agent_id: agentId,
      created_at: liveTurn?.accepted.length ? now : new Date().toISOString(),
      // tool_calls 保留：老版本前端/导出逻辑仍读它
      tool_calls: toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
      // 真正驱动渲染的是这一列（顺序、思考位置、工具状态都在里面）
      blocks: blocks.length > 0 ? JSON.stringify(blocks) : null,
      // P6 成本统计：耗时/费用/token 跟着这条消息一起落库。
      duration_ms: donePayload?.durationMs ?? null,
      cost: donePayload?.cost ?? null,
      tokens: donePayload?.tokens ?? null,
    }, { unread: runStatus === 'ok' && !ac.signal.aborted });
    const persistReply = () => {
      if (runStatus === 'ok' && backgroundTurn === true && clientMessageId === userMessageId) {
        writeScheduleStepReply(session.id, userMessageId, assistantMessageId, writeReply);
      } else writeReply();
      replyStored = true;
    };
    if ((session.handoff_context || direct) && runStatus === 'ok' && !localReply &&
        blocks.some(b => b.type !== 'raw' && b.type !== 'thinking')) {
      db.withTransaction(() => {
        persistReply();
        db.updateSession(session.id, { handoff_context: null });
        if (direct && !directSession?.unconfirmed) saveDirectMember(session, agentId, scope, assistantMessageId,
          newResumeToken ?? (directSession?.detached ? null : resumeToken), directSession?.fallbackId, codexSync, runId);
      });
    } else persistReply();
    if (activeContext && runStatus === 'ok' && !ac.signal.aborted && !localReply) {
      const input = db.getMessage(regenerate ? db.getLatestUserMessageId(session.id) ?? '' : userMessageId);
      const output = db.getMessage(assistantMessageId);
      if (input && output) sessionTaskState(session.id, assistant ? assistantModelRows([input, output], controllerName) : [input, output]);
    }
    if (desktopInput && !clientSource(req) && runStatus === 'ok' && !backgroundTurn && !projectTaskRun && !regenerate && !pausedTask &&
        !handoffPrefix && !forwardRetry && !pureMode && !localReply && !goodMotion && !assistantDelegated) {
      const enrolled = observeTurn(session.id, userMessageId, agentId, currentText, Date.parse(now), assistantMessageId);
      if (enrolled && !assistant) {
        scheduleAutoReflect(session.id, userMessageId, agentId, Date.parse(now));
        try {
          const r = safeLearningSource(currentText) && distillSkill({ prompt: currentText, blocks, durationMs: donePayload?.durationMs ?? null,
            agentId, aborted: ac.signal.aborted, hadError });
          if (r && r.status === 'created') console.log('[Skill] 沉淀新技能', r.name);
        } catch { console.error('[Skill] 沉淀失败（不影响聊天）'); }
      }
    }
    if (runStatus === 'ok' && forwardRetry) completeForwardRetry(session.id, forwardRetry.id);
    if (assistant && runStatus === 'ok' &&
      (topic || assistantDelegated || (backgroundTurn && Date.now() - Date.parse(now) >= 60_000))) {
      captureAssistantDecision(assistantMessageId, assistantResult);
    }

    // Count after saving the reply. Guidance can add messages while the turn runs.
    const firstExchange = !regenerate && db.countMessages(session.id) <= 2;
    // 重新生成不改标题：那条权重判据只对「新会话的第一轮」有意义
    if (topic && runStatus === 'ok' && firstExchange && !backgroundTurn && db.getSession(session.id)?.title === '新对话') {
      const name = currentText.trim().split(/[。！？\n]/)[0].slice(0, 32);
      if (name && safeLearningSource(currentText)) db.updateSession(session.id, { title: name });
    }
    if (!assistant && firstExchange) {
      db.updateSession(session.id, {
        // 保留已有的委派和定时任务名称，避免首轮结束后被指令正文覆盖。
        ...((!delegated && !scheduledAttempt && (!editedPrompt || session.title ===
          editedPrompt.content.slice(0, 30) + (editedPrompt.content.length > 30 ? '...' : ''))) || isAutoSessionTitle(session.title)
          ? { title: message.slice(0, 30) + (message.length > 30 ? '...' : '') } : {}),
        model: selectedModel,
      });
    }
  } catch (dbError: any) {
    console.error(`[Chat] 保存助手消息失败:`, dbError);
  }

  // 落库之后才发 run_end：客户端收到它可能立刻刷新会话
  // P2：能力档的 observed 只在 run_end 上是事实，跟着这一条一起落库。
  if (end.type === 'run_end' && end.capabilities) {
    try {
      db.saveCapabilityProfile(end.capabilities);
    } catch (e: any) {
      // 能力档是过程统计，写失败不该让已经完成的这一轮变成失败
      console.error('[Capability] 保存观测结果失败:', e?.message ?? e);
    }
  }
  let pausedMessageId: string | null | undefined = editedPrompt || retryFailed ? null : undefined;
  if (pauseRequested || (fileIssue && !pausedTask && !session.paused_message_id && !regenerate && replyStored)) {
    const originalTask = continueRequested && historyRows.findLast(row => row.role === 'user' && !row.steered_run_id && !isContinueRequest(row.content));
    pausedMessageId = pausedTask?.id ?? (originalTask ? originalTask.id : userMessageId);
    db.updateSession(session.id, {
      paused_message_id: pausedMessageId,
      paused_dispatch_id: child.pausedId,
      paused_reply_id: db.getMessage(assistantMessageId) ? assistantMessageId : pausedTask ? session.paused_reply_id ?? null : null,
      paused_permission_mode: effectivePermissionMode,
      paused_guidance: pausedGuidance || null,
    });
  } else if (pausedTask && ((runStatus === 'ok' && replyStored) || (runStatus === 'aborted' && assistantTaskIds().includes(session.id)))) {
    db.updateSession(session.id, { paused_message_id: null, paused_reply_id: null, paused_permission_mode: null, paused_guidance: null });
    pausedMessageId = null;
  } else if (pausedTask) {
    pausedMessageId = pausedTask.id;
    if (pausedGuidance) db.updateSession(session.id, { paused_guidance: pausedGuidance });
  }
  if (promptSuggestion) {
    promptSuggestion.observe(agentId, runStatus, blocks, providerReceipt);
    const issue = promptSuggestion.issue;
    const promptId = regenerate ? db.getLatestUserMessageId(session.id) : userMessageId;
    const fileRecovery = fileIssue && pausedMessageId
      ? { taskId: pausedMessageId, text: fileRecoveryPrompt(currentText, fileIssue) } : undefined;
    if (end.type === 'run_end' && promptId && (replyStored || (pauseRequested && abortedEmpty)) &&
        (runStatus !== 'aborted' || pauseRequested) && (fileIssue ? !!fileRecovery : !issue || promptSuggestion.canPredictGap) &&
        !localReply && !followups.hasPending(session.id) && loadPrefs().promptSuggestionsEnabled !== false) {
      suggestions.offer({ sessionId: session.id, runId, messageId: replyStored ? assistantMessageId : '',
        paused: pauseRequested, fileRecovery, issues: issue && [issue],
        userId: promptId, agentId, model: selectedModel, sessionModel: session.model, source: promptSuggestion });
      end.canSuggestPrompt = true;
    } else promptSuggestion.controller.abort();
  }
  writeEvent(end.type === 'run_end' && pausedMessageId !== undefined ? { ...end, pausedMessageId } : end);
  followups.finish(session.id, runStatus === 'ok' && !replyStored ? 'error' : runStatus);

  console.log(`[Chat] 请求完成 ✓ (${agentId})`);
  res.end();
}));

/**
 * 后台任务：还在跑、但用户可能已经离开的那些 run（A36）。
 *
 * 只读、无副作用。前端每 5 秒拉一次，用它在消息列表底部显示
 * 「N 个后台任务运行中」——在此之前，切到别的会话之后，原来那轮
 * 是死是活界面上完全看不出来。
 *
 * 注意路由顺序：这条必须写在 `/api/runs/:runId/stream` **之前**也没关系
 * （路径段数不同，不会互相吞），但放在一起更便于对照阅读。
 */
/**
 * 记忆总览：MEMORY / USER / skills 列表 + 预算统计。
 *
 * A98：带 `?cwd=` 时额外返回 `project` 段（该项目的记忆与统计）。
 * **顶层字段仍然只表示全局层** —— 这样既有的设置页一行都不用改，
 * 新增的项目层由前端按需读取。
 */
app.get("/api/memory", (req, res) => {
  try {
    const cwd = typeof req.query.cwd === "string" ? req.query.cwd : "";
    const project = projectScope(cwd);
    res.json({
      ...readCoreSnapshot(),
      user: readUserProfile(),
      skills: listSkills().map(s => ({ name: s.name, title: s.title, tokens: s.tokens })),
      stats: memoryStats(),
      project: project
        ? {
            cwd,
            key: project.key,
            name: getProjectByPath(cwd)?.name ?? cwd,
            ...readCoreSnapshot(cwd),
            skills: listSkills(cwd)
              .filter(s => s.scope === "project")
              .map(s => ({ name: s.name, title: s.title, tokens: s.tokens })),
            stats: projectMemoryStats(cwd),
          }
        : null,
    });
  } catch (error: any) {
    console.error("[Memory] read error:", error);
    res.status(500).json({ error: error?.message || "读取记忆失败" });
  }
});

/**
 * 保存 MEMORY / USER。
 *
 * 超预算**照样保存**、只在注入时截断：在保存时就砍内容，
 * 用户会在编辑框里静默丢掉刚写的后半段（Hermes 也是冻结快照语义）。
 *
 * A98：`scope: 'project'` + `cwd` 时写项目层。**默认仍是 global** ——
 * 老前端不传 scope 的行为必须一字不差，否则用户在设置页存一次全局记忆
 * 会莫名其妙写进某个项目里。
 * `user`（画像）不接受项目作用域：它描述「这个人」，不随仓库变。
 */
app.put("/api/memory", (req, res) => {
  try {
    const { core, user, cwd, scope, expectedRevision } = req.body ?? {};
    const isProject = scope === "project";
    if (isProject && (typeof cwd !== "string" || !cwd.trim())) {
      res.status(400).json({ error: "scope=project 时必须提供 cwd" });
      return;
    }
    const out: Record<string, unknown> = {};
    if (expectedRevision !== undefined && typeof expectedRevision !== "string") {
      res.status(400).json({ error: "记忆版本无效。" });
      return;
    }
    if (typeof core === "string") out.core = writeCoreMemory(core, isProject ? cwd : null, expectedRevision);
    if (typeof user === "string") out.user = writeUserProfile(user);
    res.json({
      ok: true,
      ...out,
      stats: memoryStats(),
      projectStats: isProject ? projectMemoryStats(cwd) : null,
    });
  } catch (error: any) {
    if (error instanceof MemoryConflict) {
      res.status(409).json({ error: error.message, code: "MEMORY_CONFLICT" });
      return;
    }
    console.error("[Memory] write error:", error);
    res.status(500).json({ error: error?.message || "保存记忆失败" });
  }
});

/** 全文检索（FTS5）。查询词做语法转义，输入减号也不会炸。 */
app.post("/api/memory/search", (req, res) => {
  try {
    const { query, limit, cwd, includeSkills } = req.body ?? {};
    if (typeof query !== "string" || !query.trim()) {
      res.status(400).json({ error: "query 不能为空" });
      return;
    }
    // 带 cwd 时搜「全局 + 该项目」；不带只搜全局（见 searchMemory 的说明）
    const hits = searchMemory(
      query,
      Math.min(Number(limit) || 10, 50),
      typeof cwd === "string" ? cwd : null,
      includeSkills !== false
    );
    res.json({ hits });
  } catch (error: any) {
    console.error("[Memory] search error:", error);
    res.status(500).json({ error: error?.message || "检索失败" });
  }
});

const skillCwd = (req: { query: Record<string, unknown>; body?: any }): string | null => {
  const fromQuery = typeof req.query.cwd === "string" ? req.query.cwd : "";
  const fromBody = typeof req.body?.cwd === "string" ? req.body.cwd : "";
  return fromQuery || fromBody || null;
};

app.get("/api/memory/skills/:name", (req, res) => {
  const skill = readSkill(req.params.name, skillCwd(req));
  if (!skill) {
    res.status(404).json({ error: "技能不存在" });
    return;
  }
  res.json(skill);
});

app.put("/api/memory/skills/:name", (req, res) => {
  const { body } = req.body ?? {};
  if (typeof body !== "string") {
    res.status(400).json({ error: "body 不能为空" });
    return;
  }
  const r = writeSkill(req.params.name, body, skillCwd(req));
  if ("error" in r) {
    res.status(400).json({ error: r.error });
    return;
  }
  res.json({ ok: true, name: r.name, stats: memoryStats() });
});

app.delete("/api/memory/skills/:name", (req, res) => {
  if (!deleteSkill(req.params.name, skillCwd(req))) {
    res.status(404).json({ error: "技能不存在" });
    return;
  }
  res.json({ ok: true, stats: memoryStats() });
});

// ── 扩展（A164）──────────────────────────────────────────────────────────
//
// 导入、审阅和删除只改变 Clab 副本。用户明确选择单项同步时才能创建目标目录链接。
// kind 只认 skill / mcp，非法值一律 400 —— 不静默纠正（见 AGENTS.md §2 的四步法）。

function parseExtKind(raw: string): ExtensionKind | null {
  return raw === "skill" || raw === "mcp" ? raw : null;
}

function extensionLogo(item: ExtensionItem, sources: ExtensionSource[]): string | undefined {
  if (item.kind === 'mcp') return mcpEmbeddedLogo(item.configJson);
  if (skillLogo(item.name, sources)) return `/api/extensions/skill/${encodeURIComponent(item.name)}/logo`;
}

app.get('/api/composer/skills', (_req, res) => {
  res.json(listSkillLabels().filter(skill => !isNativeKnowledgeExtension(skill.name)));
});

app.get("/api/extensions", (_req, res) => {
  const items = extListItems().map(it => {
    const sources = extListSources(it.id);
    /* 「还有几个 Agent 真的能收到」：通道 × 本机实存目录 × 差集（不由自己持有）。
       0 ⇒ 开关置灰。口径见 server/extensions/targets.ts 的 distributableTargetCount。 */
    const targetCount = extDistributableTargetCount({
      kind: it.kind,
      presentAgentIds: sources.map(s => s.agentId),
    });
    return {
      ...it,
      logoSrc: extensionLogo(it, sources),
      linkProtected: it.kind === 'skill' && isNativeKnowledgeExtension(it.name),
      sources,
      sourceCount: sources.length,
      targetCount,
      distributable: targetCount > 0,
    };
  });
  res.json({
    items,
    stats: extStats(),
    targets: EXT_TARGETS.map(t => ({ ...t, canLinkSkills: canLinkSkills(t) })),
    modeLabel: EXT_MODE_LABEL,
    /* 六档状态的 label / rank / available / tone / hint。
       **排序键只在数据层定义一处**：前端按 rank 分组，不自己写状态顺序。 */
    matrixStates: EXT_MATRIX_STATES,
  });
});

/* 分发预览（P2）：告诉界面「这条会被送进哪些 Agent、以什么形态」。
   只读 —— 真正的配置文件在发消息时生成（见 distribute.ts）。

   ⚠️ 必须注册在 `/api/extensions/:kind/:name` **之前**：否则 Express 会把它
   当成 kind='distribute' / name='preview' 匹配走，parseExtKind 直接 400。 */
app.get("/api/extensions/distribute/preview", (req, res) => {
  const agentId = safeAgentId(req.query.agentId);
  if (!agentId) {
    res.status(400).json({ error: "缺少或非法 agentId" });
    return;
  }
  try {
    /* 预览会实际生成 `data/extensions/mcp-<agentId>.json` —— 调用方（qoder 启动）
       需要这个文件路径，而不仅仅是 servers 映射。写盘路径由 `safeAgentId` 约束
       只能落在 dataDir 内（原来的路径穿越缺陷已修）。 */
    const r = buildMcpConfig(agentId);
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "生成分发预览失败" });
  }
});

/* ══════════ A168 / P4：差异检测（本机源文件 vs OPC 库）══════════
 *
 * `GET` 只读扫描，`POST /apply` 逐条应用（走与全量导入同一套判定）。
 *
 * ⚠️ 两条都**必须注册在 `/api/extensions/:kind/:name` 之前**：否则 `drift`
 * 会被当成 `kind` 匹配走，`parseExtKind` 直接 400 —— 表现为「差异接口永远
 * 返回 400，看着像参数写错了」。（`distribute/preview` 踩过同一个坑。）
 */
app.get("/api/extensions/drift", (_req, res) => {
  try {
    res.json(extScanDrift());
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "扫描差异失败" });
  }
});

app.post('/api/extensions/drift/resolve', workflowLocalOnly, (req, res) => {
  const { action, review } = req.body ?? {};
  if ((action !== 'keep' && action !== 'remove') || typeof review?.itemId !== 'string' ||
      !Number.isInteger(review.revision) || !(review.sourceHash === null || typeof review.sourceHash === 'string')) {
    res.status(400).json({ error: '请选择要保留或移除的副本。' });
    return;
  }
  const result = resolveDrift(action, review);
  if (!result.ok) {
    res.status(409).json({ ...result, error: '来源或副本已变化，未执行操作。请查看最新清单。' });
    return;
  }
  res.json(result);
});

app.post("/api/extensions/drift/apply", (req, res) => {
  const raw = (req.body ?? {}).entries;
  if (!Array.isArray(raw) || raw.length === 0) {
    res.status(400).json({ error: "entries 必须是非空数组" });
    return;
  }
  if (raw.length > 200) {
    res.status(400).json({ error: "一次最多应用 200 条" });
    return;
  }
  const entries: Array<{ kind: "skill" | "mcp"; name: string }> = [];
  for (const e of raw as Array<Record<string, unknown>>) {
    const kind = parseExtKind(typeof e?.kind === "string" ? e.kind : "");
    if (!kind) {
      res.status(400).json({ error: `kind 只能是 skill 或 mcp：${String(e?.kind)}` });
      return;
    }
    const name = typeof e?.name === "string" ? e.name.trim() : "";
    if (!name) {
      res.status(400).json({ error: "name 不能为空" });
      return;
    }
    entries.push({ kind, name });
  }
  try {
    res.json(extApplyDrift(entries));
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "应用差异失败" });
  }
});

app.get('/api/extensions/installs', workflowLocalOnly, (_req, res) => {
  res.json({ installs: skillInstalls() });
});

app.post('/api/extensions/installs/:action', workflowLocalOnly, async (req, res) => {
  if (!req.is('application/json') || req.get('x-clab-skill-management') !== '1') return res.sendStatus(403);
  const { action } = req.params;
  const { entries, undo, name, latest } = req.body ?? {};
  try {
    if (action === 'check') return res.json({ upstream: await checkUpstream() });
    if (hasActiveWork()) return res.status(409).json({ error: '有任务正在运行，请在任务结束后操作。' });
    if (action === 'upstream' && typeof name === 'string' && typeof latest === 'string') {
      return res.json(await updateUpstream(name, latest));
    }
    if (action === 'undo' && typeof undo === 'string') {
      if (!undoSkill(undo)) return res.status(409).json({ error: '原位置或备份已变化，无法安全撤销。' });
      return res.json({ ok: true });
    }
    if ((action === 'uninstall' || action === 'update') && Array.isArray(entries) && entries.length &&
        entries.length <= (action === 'uninstall' ? 1 : 500) &&
        entries.every(e => typeof e?.target === 'string' && (action === 'uninstall' || typeof e.source === 'string')) &&
        new Set(entries.map(e => e.target)).size === entries.length) {
      return res.json({ results: manageSkills(entries, action === 'uninstall') });
    }
    return res.status(400).json({ error: '请重新选择技能和目标助手。' });
  } catch (e) {
    const msg = (e as Error).message;
    return res.status(409).json({ error: /^[\u4e00-\u9fff]/.test(msg) || msg.startsWith('GitHub 查询失败')
      ? msg : '操作未完成，请检查网络和安装目录后重试。' });
  }
});

app.post('/api/extensions/skills/link', workflowLocalOnly, (req, res) => {
  const { from, to, entries } = req.body ?? {};
  if (!req.is('application/json') || typeof from !== 'string' || typeof to !== 'string' ||
      !Array.isArray(entries) || !entries.length || entries.length > 200 ||
      entries.some(e => typeof e?.name !== 'string' || !e.name || typeof e.sourceHash !== 'string' || !e.sourceHash)) {
    return res.status(400).json({ error: '请选择来源、目标和 1 到 200 项技能。' });
  }
  try {
    return res.json({ results: linkSkills(from, to, entries) });
  } catch {
    return res.status(500).json({ error: '无法核对技能，请检查本机目录并刷新扩展。' });
  }
});

app.post('/api/extensions/skill/:name/link', workflowLocalOnly, (req, res) => {
  const { from, to, sourceHash } = req.body ?? {};
  if (!req.is('application/json') || typeof from !== 'string' || typeof to !== 'string' ||
      typeof sourceHash !== 'string' || !sourceHash) {
    return res.status(400).json({ error: '请选择来源、目标和要同步的技能。' });
  }
  try {
    const result = linkSkill(req.params.name, from, to, sourceHash);
    return res.status(result.outcome === 'conflict' ? 409 : 200).json(result);
  } catch {
    return res.status(500).json({ error: '同步未能确认，请检查本机目录并刷新扩展。重试不会覆盖已有文件。' });
  }
});

app.get("/api/extensions/skill/:name/logo", (req, res) => {
  const item = extFindItem('skill', req.params.name);
  const logo = item && skillLogo(item.name, extListSources(item.id));
  if (!logo) {
    res.sendStatus(404);
    return;
  }
  res.sendFile(logo.file, {
    headers: {
      'Content-Type': logo.type,
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
    },
  });
});

app.get("/api/extensions/:kind/:name", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  const sources = extListSources(item.id);
  res.json({
    item: { ...item, logoSrc: extensionLogo(item, sources) },
    sources,
    targets: extListTargets(item.id),
    modeLabel: EXT_MODE_LABEL,
  });
});

app.put("/api/extensions/:kind/:name", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const b = req.body ?? {};
  const patch: { body?: string; title?: string; description?: string; configJson?: string } = {};
  // 逐字段判存在：`undefined` = 不动，传空串 = 明确清空（与 updateSession 同一口径）
  if (typeof b.body === "string") {
    /* 正文（技能）过敏感扫描：命中则置空并带 blockedReason，与导入时的口径一致。
       PUT 编辑是用户主动写副本，但副本也不能存密钥 —— 否则本地数据库就是密钥库。
       接口响应里也必须把命中情况告诉用户，不然他会以为保存成功、实则内容被清了。 */
    const hits = scanSensitive(b.body);
    if (hits.length > 0) {
      patch.body = ""; // 置空，不存原文
      // 同时 title/description 如果也带敏感内容一并清（与 skillPayload blocked 口径对齐）
      if (typeof b.title === "string" && scanSensitive(b.title).length > 0) patch.title = "";
      if (typeof b.description === "string" && scanSensitive(b.description).length > 0) patch.description = "";
      const updated = extUpdateLocal(kind, req.params.name, patch);
      res.status(400).json({
        error: "正文命中敏感内容，已拒绝落库",
        hits,
        item: updated,
      });
      return;
    }
    patch.body = b.body;
  }
  if (typeof b.title === "string") patch.title = b.title;
  if (typeof b.description === "string") patch.description = b.description;
  if (typeof b.configJson === "string") {
    // MCP 配置必须是合法 JSON，否则存进去界面就打不开了
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(b.configJson);
    } catch {
      res.status(400).json({ error: "configJson 不是合法 JSON" });
      return;
    }
    /* MCP 配置走 redactConfig 深度脱敏：value 命中敏感规则换成 `***`（不是拒绝），
       与导入口径一致——MCP 结构需要保留才能用，只是密钥不能明文存库。 */
    const { config, hits } = redactConfig(parsed);
    patch.configJson = JSON.stringify(config, null, 2);
    if (hits.length > 0) {
      const updated = extUpdateLocal(kind, req.params.name, patch);
      res.json({ ok: true, item: updated, redacted: true, hits });
      return;
    }
  }
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: "没有可更新的字段" });
    return;
  }
  const updated = extUpdateLocal(kind, req.params.name, patch);
  if (!updated) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  res.json({ ok: true, item: updated });
});

app.delete("/api/extensions/:kind/:name", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  if (!extDeleteItem(kind, req.params.name)) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  res.json({ ok: true, stats: extStats() });
});

/* ══════════ B：enabled 开关（单条 + 整批）══════════
 *
 * 关闭后：
 * - 技能：`skillsForAgent()` 遍历条目时会跳过 `!enabled` 的（注入层已实现）
 * - MCP：`buildMcpConfig()` 遍历条目时会跳过 `!enabled` 的（分发层已实现）
 * - 会话启动时 argv / systemPrompt 里不会出现这条，省 token、省运行开销
 *
 * 两个路由同时支持 `PATCH /.../enabled`（单条）和 `PATCH /.../kind-enabled`（整批），
 * 前者在详情页的单条开关触发，后者在列表页的 kind 级开关触发。 */
app.patch("/api/extensions/:kind/:name/enabled", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const on = !!(req.body && req.body.enabled);
  const updated = extToggleEnabled(kind, req.params.name, on);
  if (!updated) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  res.json({ ok: true, item: updated });
});

app.patch("/api/extensions/:kind/kind-enabled", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const on = !!(req.body && req.body.enabled);
  /* 只改有分发目标的条目；`skipped` 是无目标被跳过的数量，
     由前端翻译成「已跳过 N 条无可分发」——静默跳过等于假装改过了。 */
  const { changed, skipped } = extToggleKindEnabled(kind, on);
  res.json({ ok: true, kind, enabled: on, changed, skipped, stats: extStats() });
});

app.post("/api/extensions/import", (_req, res) => {
  try {
    res.json(extRunImport());
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "导入失败" });
  }
});

app.post("/api/extensions/:kind/:name/refresh", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const r = extRefreshItem(kind, req.params.name);
  const item = extFindItem(kind, req.params.name);
  res.json({ ...r, item, targets: item ? extListTargets(item.id) : [] });
});

// 冲突三选一里的「用源的覆盖」
app.post("/api/extensions/:kind/:name/accept-source", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  /* 顺序：先**只读**确认源还在磁盘上 → 清 locally_modified → refreshItem。
     旧顺序是 accept → refresh：accept 先清标志，refresh 再换正文。但如果 refresh
     因「源没了」返回 missing，用户的本地编辑已经丢了。
     新顺序必须分三步：
     1. 先只查源文件在不在（读盘，不写库）；
     2. 源不在 → 409，保留本地编辑让用户自己决定；
     3. 源在 → 清 locally_modified → refreshItem 把正文换成源的样子。
     这样 importOne 就不会因 locally_modified=1 返回 conflict 了。 */
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  const sources = extListSources(item.id);
  if (sources.length === 0) {
    res.status(409).json({ ok: false, error: '没有来源记录' });
    return;
  }
  // 只读验证源还在（不碰库）
  let sourcePresent = false;
  try {
    if (kind === 'skill') {
      for (const s of sources) {
        const fp = path.join(s.path, 'SKILL.md');
        if (fs.existsSync(fp)) { sourcePresent = true; break; }
      }
    } else {
      // MCP：重扫一遍配置文件看这条名字还在不在
      const all = scanAllMcp();
      sourcePresent = all.some(m => m.name === req.params.name);
    }
  } catch { /* 异常算源不在，保守点 */ }
  if (!sourcePresent) {
    res.status(409).json({ ok: false, error: '源文件已不在磁盘上，无法接受源覆盖' });
    return;
  }
  if (!extAcceptSource(kind, req.params.name)) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  const r = extRefreshItem(kind, req.params.name);
  const updated = extFindItem(kind, req.params.name);
  res.json({ ok: true, ...r, item: updated });
});

/* ══════════ A166 / P1：归一化（预览 → 逐条确认 → 回滚）══════════
 *
 * 三步分开是刻意的：**归一化绝不自动应用**（PLAN-EXTENSIONS.md §8.3）。
 * 预览是纯函数，不碰库；应用要用户明确传 `accepted`；
 * 回滚靠 `body_original` 这一列。
 *
 * 只有技能有正文，MCP 是配置（归一化对它没有意义）—— 对 mcp 一律 400，
 * 不静默返回空 diff（那会让前端以为「这条不需要归一化」）。
 */
app.get("/api/extensions/:kind/:name/normalize", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  if (kind !== "skill") {
    res.status(400).json({ error: "只有技能正文可以归一化，MCP 是配置不是正文" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  if (item.body == null) {
    res.status(409).json({
      error: "这条没有正文可归一化",
      reason: item.blocked ? "命中敏感内容，正文未落库" : "正文为空",
    });
    return;
  }
  const r = normalizeSkillBody(item.body, item.name);
  res.json({
    changed: r.changed,
    hits: r.hits,
    summary: r.summary,
    // 全文预览（前端可以直接铺 diff 视图）
    preview: r.text,
    // 已经归一化过的话告诉前端「能回滚」
    hasOriginal: item.bodyOriginal != null,
  });
});

app.post("/api/extensions/:kind/:name/normalize", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  if (kind !== "skill") {
    res.status(400).json({ error: "只有技能正文可以归一化，MCP 是配置不是正文" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  if (item.body == null) {
    res.status(409).json({ error: "这条没有正文可归一化" });
    return;
  }
  const r = normalizeSkillBody(item.body, item.name);
  if (!r.changed) {
    res.status(409).json({ error: "没有可归一化的内容", summary: r.summary });
    return;
  }
  /* `accepted` 是 hit 的下标数组（「逐条确认」）；不传 = 全部接受。
     传了空数组是明确错误 —— 那等于「点了接受但一条都不选」，
     静默写回原文会让用户以为操作成功。 */
  const body = req.body ?? {};
  let selected: number[] | undefined;
  if (Array.isArray(body.accepted)) {
    const list: number[] = body.accepted
      .filter((n: unknown) => Number.isInteger(n))
      .map(Number);
    if (list.length === 0) {
      res.status(400).json({ error: "accepted 为空数组：没有选中任何一条" });
      return;
    }
    const bad = list.find((n: number) => n < 0 || n >= r.hits.length);
    if (bad !== undefined) {
      res.status(400).json({ error: `accepted 下标越界：${bad}（共 ${r.hits.length} 条）` });
      return;
    }
    /* 去重：`accepted: [0,0]` 只改 1 条，`applied` 也必须报 1。
       报数字比实际做的多是「撒谎」，用户会以为漏改了。 */
    selected = [...new Set(list)];
  }
  const nextBody = extApplyHits(item.body, r.hits, selected);
  const updated = extApplyNormalized(kind, req.params.name, nextBody);
  res.json({ ok: true, applied: selected ? selected.length : r.hits.length, item: updated });
});

app.post("/api/extensions/:kind/:name/revert-normalize", (req, res) => {
  const kind = parseExtKind(req.params.kind);
  if (!kind) {
    res.status(400).json({ error: "kind 只能是 skill 或 mcp" });
    return;
  }
  const item = extFindItem(kind, req.params.name);
  if (!item) {
    res.status(404).json({ error: "扩展不存在" });
    return;
  }
  if (item.bodyOriginal == null) {
    res.status(409).json({ error: "这条没有归一化记录，无可回滚" });
    return;
  }
  res.json({ ok: true, item: extRevertNormalized(kind, req.params.name) });
});

// ── 项目（A98）──────────────────────────────────────────────────────────
//
// 项目由「目录」唯一确定：path 存归一化后的路径，同一个目录永远只有一行。
// 前端不需要先建项目再用 —— POST 一个路径就会「取或建」。

app.get("/api/projects", (_req, res) => {
  try {
    const sessions = db.getAllSessions();
    const liveProjects = new Map<string, { count: number; agents: Set<string> }>();
    for (const s of sessions) {
      if (!s.project_id || s.archived_at) continue;
      const live = liveProjects.get(s.project_id) ?? { count: 0, agents: new Set<string>() };
      live.count++;
      if (s.agent_id) live.agents.add(conversationAgent(s.agent_id));
      if (s.agent_ids) {
        let members: unknown;
        try { members = JSON.parse(s.agent_ids); } catch { /* 旧会话的成员字段可能无法读取 */ }
        if (Array.isArray(members)) {
          for (const id of members) if (typeof id === 'string' && id) live.agents.add(conversationAgent(id));
        }
      }
      liveProjects.set(s.project_id, live);
    }
    const byPath = new Map(listProjects().map(p => [conversationProjectKey(p.path), {
      ...p,
      managed: true,
      sessionCount: liveProjects.get(p.id)?.count ?? 0,
      archiveCount: 0,
      agents: new Set(liveProjects.get(p.id)?.agents),
      memory: projectMemoryStats(p.path),
    }]));
    for (const archive of listConversationProjects(sessions.map(s => s.id))) {
      const key = conversationProjectKey(archive.project_dir);
      const existing = byPath.get(key);
      const lastActive = new Date(archive.last_active_at ?? 0).toISOString();
      if (existing) {
        existing.archiveCount = archive.count;
        existing.sessionCount += archive.count;
        for (const agent of archive.agents) existing.agents.add(agent);
        if (lastActive > existing.last_opened_at) existing.last_opened_at = lastActive;
      } else {
        const id = 'archive-' + createHash('sha256').update(key).digest('hex').slice(0, 24);
        byPath.set(key, {
          id,
          path: archive.project_dir,
          name: archive.project_dir.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || archive.project_dir,
          created_at: lastActive,
          last_opened_at: lastActive,
          managed: false,
          sessionCount: archive.count,
          archiveCount: archive.count,
          agents: new Set(archive.agents),
          memory: null,
        });
      }
    }
    res.json({ projects: [...byPath.values()]
      .sort((a, b) => b.last_opened_at.localeCompare(a.last_opened_at) || a.name.localeCompare(b.name))
      .map(({ agents, ...project }) => ({ ...project, agents: [...agents] })) });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "读取项目失败" });
  }
});

app.post("/api/projects", async (req, res) => {
  const { name, cloneUrl } = req.body ?? {};
  let { cwd } = req.body ?? {};
  let projectName = name;
  if (cloneUrl !== undefined) {
    if (process.env.CLAB_SSH_WORKSPACE !== '1' || !process.env.CLAB_LOCAL_TOKEN) return res.sendStatus(404);
    try {
      cwd = await cloneSshWorkspaceProject(cloneUrl);
      projectName ??= cwd.split(/[\\/]/).pop().replace(/-[a-f0-9]{12}$/, '');
    } catch (error) { return res.status(409).json({ error: (error as Error).message }); }
  }
  if (typeof cwd !== "string" || !cwd.trim()) {
    res.status(400).json({ error: "cwd 不能为空" });
    return;
  }
  // 与建会话时同一把尺子：不存在的目录不落库
  if (validateDirectory(cwd) === "not-found") {
    res.status(400).json({ error: `工作目录不存在：${cwd}` });
    return;
  }
  const project = getOrCreateProject(cwd, typeof projectName === "string" ? projectName : undefined);
  if (!project) {
    res.status(400).json({ error: "无法从该路径推导项目" });
    return;
  }
  res.json({ project });
});

app.patch("/api/projects/:id", (req, res) => {
  const { name } = req.body ?? {};
  if (typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name 不能为空" });
    return;
  }
  if (!renameProject(req.params.id, name)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.json({ ok: true, project: getProject(req.params.id) });
});

app.delete("/api/projects/:id", (req, res) => {
  if (projectRunningTasks(req.params.id)) return res.status(409).json({ error: '请先停止此项目中正在执行的任务' });
  // 只删项目行并解绑会话，**不删记忆文件** —— 那是用户的真实内容。
  // 项目任务会被外键级联删掉（PRAGMA foreign_keys 已开）：任务是「这个项目
  // 还要做什么」，项目没了它就没有归属，留着只会变成查不到的孤儿行。
  if (!deleteProject(req.params.id)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.json({ ok: true });
});

// ── 项目任务（A119）──────────────────────────────────────────────────────
//
// 挂在项目下而不是会话下：任务跨会话存在，绑会话会随会话删除一起消失。
// 状态三档 todo / doing / done，非法值一律 400 —— 见 updateProjectTask 的注释。

app.get("/api/projects/:id/tasks", (req, res) => {
  // 项目不存在时给 404 而不是空数组：空数组会让界面显示「还没有任务」，
  // 用户以为自己删光了，实际是深链指向了一个已删的项目。
  if (!getProject(req.params.id)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.set('Cache-Control', 'no-store').json({ tasks: listProjectTasks(req.params.id).map(projectTaskWithRuns) });
});

app.post("/api/projects/:id/tasks", (req, res) => {
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  if (!title) {
    res.status(400).json({ error: "任务内容不能为空" });
    return;
  }
  if (!getProject(req.params.id)) {
    res.status(404).json({ error: "项目不存在" });
    return;
  }
  res.json({ task: createProjectTask(req.params.id, title) });
});

app.patch("/api/tasks/:taskId", (req, res) => {
  if (projectTaskRunning(req.params.taskId)) return res.status(409).json({ error: '请先停止正在执行的任务' });
  const { title, status } = req.body ?? {};
  if (status !== undefined && !isProjectTaskStatus(status)) {
    res.status(400).json({ error: `无效的任务状态：${String(status)}` });
    return;
  }
  // A229：指派 / 改派。**不校验** agentId 是否在名册里——名册是动态的，
  // 指给一个「还没装」的 Agent 是合法的排班动作，装好即生效。
  const assignee =
    req.body?.assigneeAgentId === null
      ? null // 明确传 null = 撤销指派
      : typeof req.body?.assigneeAgentId === "string" && req.body.assigneeAgentId.trim()
        ? req.body.assigneeAgentId.trim()
        : undefined; // 不传 = 不动
  const task = updateProjectTask(req.params.taskId, {
    title: typeof title === "string" ? title : undefined,
    status,
    assignee,
  });
  if (!task) {
    res.status(404).json({ error: "任务不存在" });
    return;
  }
  res.json({ task });
});

app.delete("/api/tasks/:taskId", (req, res) => {
  if (projectTaskRunning(req.params.taskId)) return res.status(409).json({ error: '请先停止正在执行的任务' });
  if (!deleteProjectTask(req.params.taskId)) {
    res.status(404).json({ error: "任务不存在" });
    return;
  }
  res.json({ ok: true });
});

/** 手动重建索引（改坏了索引或外部动过 skills/ 时用）。 */
app.post("/api/memory/reindex", (_req, res) => {
  try {
    res.json({ ok: true, ...reindexMemory(), stats: memoryStats() });
  } catch (error: any) {
    console.error("[Memory] reindex error:", error);
    res.status(500).json({ error: error?.message || "重建索引失败" });
  }
});

/** 权限规则读取（A40）。 */
app.get("/api/permission-rules", (_req, res) => {
  try {
    res.json({ rules: loadPermissionRules(), note: BUILTIN_NOTE, path: PERMISSION_RULES_PATH });
  } catch (error: any) {
    console.error("[PermissionRules] read error:", error);
    res.status(500).json({ error: error?.message || "读取权限规则失败" });
  }
});

/** 权限规则保存。整份覆盖提交（规则量小，不必做增量）。 */
app.put("/api/permission-rules", (req, res) => {
  try {
    const rules = savePermissionRules(req.body?.rules ?? []);
    res.json({ ok: true, rules });
  } catch (error: any) {
    console.error("[PermissionRules] write error:", error);
    res.status(500).json({ error: error?.message || "保存权限规则失败" });
  }
});

app.get("/api/runs/active", (req, res) => {
  if (req.query.power === "1") {
    const busy = hasActiveWork();
    return res.json({ busy, awake: loadPrefs().keepAwakeWhileWorking !== false && busy });
  }
  const exclude = typeof req.query.exclude === "string" ? req.query.exclude : "";
  const approvals = listPendingPermissionMeta();
  const runs = runHub.activeRuns().filter(r => r.sessionId !== exclude).map(run => {
    const waiting = approvals.filter(a => a.runId ? a.runId === run.runId :
      a.sessionId === run.sessionId && a.agentId === run.agentId);
    const progress = runHub.progress(run.runId);
    return { ...run, ...progress,
      approvals: waiting.length, approvalSince: waiting.length ? Math.min(...waiting.map(a => a.at)) : undefined,
      activity: waiting.length ? 'approval' : progress?.pending ? 'tool' : runHub.activity(run.runId) };
  });
  if (req.query.sidebar === '1') return res.set('Cache-Control', 'no-store').json({
    runs, unread: db.unreadReplies(), sessionRevision: db.sessionChanges.revision(),
  });
  if (req.query.research !== '1') return res.json({ runs });
  res.json({ runs, researchSessionIds: activeResearchSessionIds().filter(id => id !== exclude) });
});

/**
 * 即时停止一个还在跑的 run（A122）。
 *
 * 断开 SSE 只取消订阅，主动停止才中止任务。
 * 语义：只对「还在跑且注册过中止动作」的 run 有效。已结束 / 不存在的 run 回 404，
 * 因为这里没有任何东西可停；不返回 200 假装成功，否则前端会以为停过了一次已结束的对话。
 */
app.post("/api/runs/:runId/stop", (req, res) => {
  const { runId } = req.params;
  const sessionId = runHub.activeRuns().find(run => run.runId === runId)?.sessionId;
  const stopped = runHub.stop(runId) || stopWorkspaceRequest(runId);
  if (!stopped) {
    return res.status(404).json({ error: "该运行已结束或不存在，无需中止" });
  }
  if (sessionId) stopChildTasks(sessionId, runId);
  console.log(`[Stop] 已中止 run ${runId}`);
  res.json({ ok: true, runId });
});

app.post('/api/runs/:runId/pause', (req, res) => {
  if (!runHub.stop(req.params.runId, true)) {
    return res.status(409).json({ error: '任务已结束或暂时无法暂停。' });
  }
  res.status(202).json({ ok: true });
});

/**
 * 断线重放的流端点（E5）。
 *
 * 前端在流中断后带着 `after=<最后收到的 seq>` 重新连上来：
 *   - 缓冲里还有这段 → 补发缺的事件
 *   - 已经滚出缓冲 → 只发 snapshot（当前全部块，已覆盖到最新 seq）；再回放缓冲会重复正文
 *   - run 已过期/不存在 → 404，前端退回「重新拉一次会话」
 *
 * 与 POST 的区别：这里只读，不触发任何 Agent 调用，也不会因为断开而中止运行。
 */
app.get("/api/runs/:runId/stream", (req, res) => {
  const { runId } = req.params;
  const after = Number(req.query.after) || 0;

  const backlog = runHub.replay(runId, after);
  if (!backlog) {
    return res.status(404).json({ error: "该运行已结束或不存在" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  startSseHeartbeat(res);

  let closed = false;
  const write = (ev: RunEvent) => {
    if (closed || res.writableEnded) return;
    try {
      res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    } catch {
      closed = true;
    }
  };

  for (const ev of backlog) write(ev);

  if (runHub.isFinished(runId)) {
    res.end();
    return;
  }

  let unsubscribe: (() => void) | null = null;
  const cleanup = () => {
    closed = true;
    unsubscribe?.();
    unsubscribe = null;
  };

  unsubscribe = runHub.subscribe(runId, ev => {
    write(ev);
    if (ev.type === 'run_end') {
      cleanup();
      if (!res.writableEnded) res.end();
    }
  });

  // 订阅失败（run 在 replay 与 subscribe 之间被清理）：直接结束，前端会走 404 兜底
  if (!unsubscribe) {
    res.end();
    return;
  }

  res.on('close', cleanup);
});

/**
 * 群聊编排端点。
 *
 * 与 /api/chat 的分工：那个端点服务一对一（单 Agent、可续接上下文）；
 * 这个端点服务群聊（多 Agent、按编排模式调度、不做上下文续接）。
 * 两者共用同一套 AgentEvent 协议，只是群聊的每个内容事件都多带一个
 * `agentId`，前端据此把不同 Agent 的输出分流到各自的流式气泡里。
 *
 * 新增的 SSE 事件（一对一里不会出现）：
 *   group_init  —— 开场：成员名单与编排模式
 *   turn_start  —— 某个 Agent 开始发言（前端新建一个气泡）
 *   turn_done   —— 该 Agent 发言结束
 *   group_note  —— 编排过程说明（谁被跳过、主控选了谁、第几棒）
 */
app.get('/api/group-chat/recovery', workflowLocalOnly, (req,res) => {
  const id = req.query.sessionId;
  if (typeof id !== 'string') return res.json(null);
  if (groupChatBusy.has(id)) return res.status(202).json(null);
  res.json(teamRecovery(id)?.view ?? null);
});

app.post('/api/group-chat/adjust', workflowLocalOnly, async (req,res) => {
  const {sessionId,roundId} = req.body ?? {};
  if (typeof sessionId !== 'string' || typeof roundId !== 'string') return res.status(400).json({error:'缺少群聊或轮次。'});
  const error = req.body.queueItemId !== undefined
    ? await followups.steer(sessionId, req.body.queueItemId, req.body.version,
        (text, paths) => adjustGroup(sessionId, roundId, { action:'steer', text }, paths))
    : await adjustGroup(sessionId, roundId, req.body);
  if (error === 'queued') return req.body.queueItemId !== undefined
    ? res.status(202).json({ queued: true })
    : res.status(409).json({ error: '当前成员暂时无法接收运行中引导。' });
  if (error) return res.status(409).json({error});
  res.json({ok:true});
});

const teamBusy = (id: string) => groupChatBusy.has(id) || sessionMoving(id) || isProjectTaskSessionReserved(id) ||
  researchQueueReserved(id) || isSessionWorkActive(id, true);
app.get('/api/group-chat/assistant', workflowLocalOnly, async (req, res) => {
  if (res.locals.device) return res.sendStatus(403);
  const id = req.query.sessionId;
  if (id === undefined) return res.json(assistantTeamChoices());
  if (typeof id !== 'string') return res.sendStatus(400);
  try { res.json(await assistantTeamPreview(id, teamBusy)); }
  catch (error) { res.status(409).json({ error: (error as Error).message }); }
});

app.post("/api/group-chat", (req,res,next) => req.body?.assistantTeam === undefined && req.body?.childRevision === undefined && req.body?.teamRecovery === undefined && req.body?.editTurn === undefined
  ? next() : workflowLocalOnly(req,res,next), withWorkspaceWork(async (req, res, ac, liveApproval) => {
  const receivedAt = Date.now();
  let teamCheck: TeamCheckScope | undefined;
  let launchMode: 'leader' | 'supervisor' | undefined;
  if (req.body.assistantTeam !== undefined) {
    const { assistantTeam, sessionId, controlId, clientMessageId, message } = req.body;
    if (res.locals.device || req.originalUrl.split('?')[0] !== '/api/group-chat' || req.header(PROJECT_TASK_RUN_HEADER) ||
        req.get('x-clab-research-worker') || typeof sessionId !== 'string' || typeof assistantTeam?.revision !== 'string' ||
        typeof message !== 'string' || !message.trim() || message.length > 12000)
      return res.status(400).json({ error: '请核对本轮协作任务。' });
    try {
      const view = await assistantTeamPreview(sessionId, teamBusy);
      if (view.blocked) throw Error(view.blocked);
      if (assistantTeam.revision !== view.revision) throw Error('群设置或仓库已变化，请重新检查后再启动。');
      if (view.tests && assistantTeam.allowTests !== true) throw Error('请先确认运行本项目的测试。');
      launchMode = view.review ? 'supervisor' : 'leader';
      teamCheck = { head: view.head, tests: view.tests };
      // Ignore client-supplied roles, directories, permissions and model overrides.
      req.body = { sessionId, controlId, clientMessageId, message, requireExistingSession: true,
        orchestration: view.orchestration, agentIds: view.members.map(m => m.id), worktree: !!view.head,
        reviewWorktrees: true };
    } catch (error) { return res.status(409).json({ error: (error as Error).message }); }
  }
  const { editTurn } = req.body;
  if (editTurn !== undefined && (res.locals.device || req.originalUrl.split('?')[0] !== '/api/group-chat' ||
      !editTurn || typeof editTurn.userId !== 'string' || typeof editTurn.tailId !== 'string' ||
      !Array.isArray(editTurn.replyIds) || typeof req.body.sessionId !== 'string' ||
      req.body.teamRecovery !== undefined || req.body.childRevision !== undefined || req.body.inviteFromMessage ||
      req.body.queueItemId !== undefined || req.body.backgroundTurn || req.header(PROJECT_TASK_RUN_HEADER) ||
      req.get('x-clab-research-worker'))) {
    return res.status(400).json({ error: '无法修改这一轮群聊消息。' });
  }
  let resuming: ReturnType<typeof claimTeamRecovery> | undefined;
  if (req.body.teamRecovery !== undefined) {
    const { teamRecovery: recovery, sessionId: id, controlId } = req.body;
    if (typeof id !== 'string' || typeof recovery?.ticket !== 'string' || req.header(PROJECT_TASK_RUN_HEADER))
      return res.status(400).json({error:'恢复请求无效。'});
    if (groupChatBusy.has(id) || sessionMoving(id) || isProjectTaskSessionReserved(id) || researchQueueReserved(id))
      return res.status(409).json({error:'该群正在处理任务，请稍后再继续。'});
    try {
      resuming = claimTeamRecovery(id,recovery.ticket,recovery.confirm === true);
      teamCheck = resuming.options.teamCheck;
      if (teamCheck) launchMode = resuming.mode;
      const original = db.getSession(id)!;
      // Only use the saved request. A retry may not substitute a new prompt, directory or permission.
      req.body = { ...resuming.options, sessionId:id, controlId, requireExistingSession:true,
        message:db.getMessage(resuming.origin)!.content, agentIds:JSON.parse(original.agent_ids!),
        orchestration:original.orchestration, permissionMode:original.permission_mode };
    } catch (error) { return res.status(409).json({error:(error as Error).message}); }
  }
  const {
    sessionId,
    requireExistingSession,
    clientMessageId,
    inviteFromMessage,
    queueItemId,
    backgroundTurn,
    scheduleWorkspaceRun,
    replyTarget,
    replyModels,
    replyEfforts,
    agentIds = [],
    orchestration: requestedMode = 'dispatch',
    model,
    cwd,
    // A62：思考强度档位。群聊的每个成员都可能是 CLI Agent，
    // 这一档对它们同样成立（档位表不同，见 modelCatalog）
    reasoningEffort,
    permissionMode,
    // P4：场景模板 id / 会话级系统提示词（可选）
    scenarioId,
    systemPrompt,
    // A225：群聊并行隔离（git worktree）。三态（A244）：
    //   true  = 强制开（任何模式，只要绑定了 git 目录）；
    //   false = 强制关（用户明确不要隔离）；
    //   undefined = 自动——并行模式（广播/带队/@多人）+ git 仓库 → 开，
    //   其余情况不开。前端未动过开关时不发这个字段，走自动。
    worktree,
    reviewWorktrees,
    // A244：主控成员（dispatch 的路由者 / leader 的队长）。缺省 = 成员列表第一个
    controllerAgentId,
    expectedReplyOwner,
    // 群名。用户可能在建群后、发第一条消息之前就改过群名 ——
    // 那时会话还没落库（前端是本地空壳），改名只能攒着，随首条消息一起带上。
    // 不带的话，落库时会用「首条消息前 30 字」把用户起的名字盖掉。
    title,
  } = req.body;

  const message = editTurn ? editTurn.message : req.body.message;
  const scheduledMessage = backgroundTurn === true && typeof clientMessageId === 'string' ? clientMessageId : undefined;
  let pickedRefs: ReturnType<typeof selectedKnowledgeRefs>;
  if (!backgroundTurn && !req.header(PROJECT_TASK_RUN_HEADER)) {
    try { pickedRefs = selectedKnowledgeRefs(sessionId, req.body.knowledgePicks); }
    catch (err) { return res.status(400).json({ error: (err as Error).message }); }
  }
  if (!mayEnterScheduleSession(sessionId, scheduledMessage)) {
    return res.status(409).json({ error: '此会话正在执行定时任务。' });
  }
  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: "消息不能为空" });
  }

  if ((queueItemId !== undefined && (queueItemId !== clientMessageId || typeof sessionId !== 'string' || inviteFromMessage || backgroundTurn)) ||
      (typeof sessionId === 'string' && !followups.admit(sessionId, queueItemId, message, true))) {
    return res.status(409).json({ error: '群聊正在发送队列消息或设置已变更，请核对后再试。' });
  }

  if (permissionMode != null && !isPermissionMode(permissionMode)) return res.status(400).json({ error: '权限模式不合法' });
  const mode = parseOrchestrationMode(requestedMode);
  if (!mode) {
    return res.status(400).json({ error: '未知的群聊编排模式' });
  }

  const existingSession = typeof sessionId === 'string' ? db.getSession(sessionId) : null;
  if (!existingSession && requireExistingSession === true) return res.status(404).json({ error: '会话不存在' });
  if (existingSession?.archived_at) return res.status(409).json({ error: '请先取消归档，再继续会话' });
  if (backgroundTurn === true && existingSession &&
      (isSessionWorkActive(existingSession.id, true) || isProjectTaskSessionReserved(existingSession.id))) {
    return res.status(409).json({ error: '该会话已有任务在执行' });
  }
  let orchestration = mode;
  let invitation: { agentId: string; prompt: string } | undefined;
  if (inviteFromMessage === true) {
    if (!existingSession) return res.status(404).json({ error: '请先发送一条消息再邀请成员。' });
    if (isProjectTaskSessionReserved(existingSession.id) || isSessionWorkActive(existingSession.id, true)) {
      return res.status(409).json({ error: '当前任务仍在处理，请等这一轮结束再邀请成员。' });
    }
    const parsed = parseChatInvite(message, registry.list());
    if (!parsed?.agentId) return res.status(400).json({ error: '未找到唯一匹配的 Agent，请使用通讯录中的完整名称。' });
    invitation = { agentId: parsed.agentId, prompt: parsed.prompt };
    orchestration = parseOrchestrationMode(existingSession.orchestration) ?? 'dispatch';
  }
  if (requireExistingSession === true && existingSession && permissionChanged(permissionMode, existingSession)) {
    return res.status(409).json({ error: '会话权限已变更，请刷新并核对后重新发送。' });
  }
  const workerItem = typeof sessionId === 'string' && orchestration === 'research' && !invitation
    ? researchWorkerPrompt(sessionId, req.get('x-clab-research-worker'), req.get('x-clab-research-item'))
    : undefined;
  const registeredMembers: string[] = existingSession?.kind === 'group'
    ? JSON.parse(existingSession.agent_ids ?? '[]')
    : Array.isArray(agentIds) ? agentIds.filter((id): id is string => typeof id === 'string') : [];
  let isReview = isGroupReviewMode(orchestration);
  if (isReview && (invitation || replyTarget !== undefined || replyModels !== undefined || replyEfforts !== undefined)) {
    return res.status(400).json({ error: '评审模式按群规则送审。请直接发送原稿。' });
  }
  const mentioned = teamCheck || resuming || isReview || invitation || workerItem || backgroundTurn === true
    ? [] : extractMentioned(message, [...new Set(registeredMembers)], id => registry.get(id)?.name ?? id);
  if (replyTarget !== undefined && (
    invitation || workerItem || backgroundTurn === true ||
    !replyTarget || typeof replyTarget.agentId !== 'string' || !registeredMembers.includes(replyTarget.agentId) ||
    !registry.get(replyTarget.agentId) ||
    (replyTarget.modelId !== undefined && (typeof replyTarget.modelId !== 'string' || !replyTarget.modelId.trim() || replyTarget.modelId.length > 512))
  )) return res.status(400).json({ error: '请选择群聊中的有效成员与模型。' });
  const named = !teamCheck && !resuming && !mentioned.length && !replyTarget && orchestration === 'dispatch' && !invitation && !backgroundTurn
    ? onlyMember(splitChatAttachments(message)?.text ?? message, registeredMembers.map(id=>({id,name:registry.get(id)?.name ?? id}))) : undefined;
  const directRecipients = mentioned.length ? mentioned : replyTarget ? [replyTarget.agentId as string] : named ? [named] : [];
  // 多选的收件人只由正文点名决定。先校验所有指定模型，再启动任一成员。
  if (replyModels !== undefined && (replyTarget !== undefined || mentioned.length < 2 ||
    !replyModels || typeof replyModels !== 'object' || Array.isArray(replyModels))) {
    return res.status(400).json({ error: '请为本轮点名的群成员选择模型。' });
  }
  const overrides: [string, unknown][] = replyModels !== undefined ? Object.entries(replyModels) : [];
  if (directRecipients.length === 1 && directRecipients[0] === replyTarget?.agentId && replyTarget.modelId) {
    overrides.push([directRecipients[0], replyTarget.modelId]);
  }
  const directModels: Record<string, string> = Object.create(null);
  for (const [id, modelId] of overrides) {
    const agent = registry.get(id);
    if (!directRecipients.includes(id) || !agent || typeof modelId !== 'string' || !modelId.trim() || modelId.length > 512) {
      return res.status(400).json({ error: '请选择群聊中的有效成员与模型。' });
    }
    if (!canSetGroupModel(id, modelId)) {
      return res.status(400).json({ error: `${agent.name} 当前无法使用指定的模型，请重新选择。` });
    }
    directModels[id] = modelId;
  }
  // One turn only. Scope each choice to the addressed member, never to the group session.
  const directEfforts: Record<string, string> = Object.create(null);
  if (replyEfforts !== undefined) {
    if (!replyEfforts || typeof replyEfforts !== 'object' || Array.isArray(replyEfforts)) {
      return res.status(400).json({ error: '请为本轮点名的群成员选择推理强度。' });
    }
    for (const [id, value] of Object.entries(replyEfforts)) {
      if (!directRecipients.includes(id) || !validMemberEffort(value)) {
        return res.status(400).json({ error: '所选成员或推理强度无效。' });
      }
      directEfforts[id] = value;
    }
  }
  const directed = directRecipients.length > 0;
  let revision: ReturnType<typeof prepareRevision>;
  if (req.body.childRevision !== undefined) {
    const choice = req.body.childRevision;
    if (!existingSession || existingSession.kind !== 'group' || !choice || typeof choice.id !== 'string' ||
        typeof choice.version !== 'string' || message.length > 12000 || mentioned.length || !replyTarget ||
        invitation || backgroundTurn || replyTarget.modelId || replyModels || replyEfforts || workerItem || isReview ||
        orchestration !== (existingSession.orchestration || 'dispatch') || req.header(PROJECT_TASK_RUN_HEADER) ||
        isProjectTaskSessionReserved(existingSession.id) || cwd || permissionMode || systemPrompt || scenarioId ||
        model || req.body.knowledgePicks || worktree !== undefined || sessionMoving(existingSession.id)) {
      return res.status(400).json({error:'请只指定一位原群成员，不要在修订要求中另行点名或更改权限。'});
    }
    try { revision = prepareRevision(existingSession,choice.id,choice.version,replyTarget.agentId,message); }
    catch (error) { return res.status(400).json({error:(error as Error).message}); }
    if (!revision) return res.status(409).json({error:'分工、依赖结果或成员权限已变化，请刷新并核对最新版本。'});
  }
  if (!directed && !invitation && existingSession?.kind === 'group' && usesGroupReplyOwner(orchestration) &&
    typeof expectedReplyOwner === 'string' && groupReplyOwnerOf(existingSession.group_reply_owner, registeredMembers) !== expectedReplyOwner) {
    return res.status(409).json({ error: '群协调人已变更。请刷新会话后重试。' });
  }
  function handleResearchCommand(bookSession: NonNullable<typeof existingSession>) {
    if (directed || invitation || workerItem || orchestration !== 'research') return false;
    const sessionId = bookSession.id;
    const sendReply = (userMessageId: string, replyId: string, text: string) => {
      if (scheduledMessage) completeScheduleStep(sessionId, scheduledMessage, replyId);
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      for (const event of [
        { type: 'group_init', sessionId, orchestration, members: JSON.parse(bookSession.agent_ids ?? '[]'), userMessageId },
        { type: 'group_note', messageId: replyId, text, speaker: 'clab' },
        { type: 'done', researchCompleted: true },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    };
    const config = submitAssignmentChat(bookSession, message.trim());
    if (config) {
      sendReply(config.userMessageId, config.replyId, config.text);
      return true;
    }
    const userMessageId = uuidv4();
    const handled = submitBookChat(bookSession, message.trim(), userMessageId, reply => {
      const replyId = uuidv4();
      const created_at = new Date().toISOString();
      db.createMessages([
        { id: userMessageId, session_id: sessionId, role: 'user', content: message, model: null,
          author_agent_id: null, created_at, tool_calls: null },
        { id: replyId, session_id: sessionId, role: 'assistant', content: reply, model: null,
          author_agent_id: null, created_at, tool_calls: null,
          blocks: JSON.stringify([{ id: replyId, type: 'note', text: reply, level: 'info', speaker: 'clab' }]) },
      ]);
      sendReply(userMessageId, replyId, reply);
    });
    return handled;
  }
  if (!editTurn && existingSession && handleResearchCommand(existingSession)) return;
  const configuredTeam = typeof sessionId === 'string' && orchestration === 'research' && !invitation && !directed ? getResearchTeamProfile(sessionId) : undefined;
  if (!directed && !invitation && !workerItem && orchestration === 'research' && typeof sessionId === 'string' && researchWaitingForDecision(sessionId)) {
    return res.status(409).json({ error: '请先答复研究决定，或把下一项任务加入队列。' });
  }
  if (typeof sessionId === 'string' && (groupChatBusy.has(sessionId) || (researchQueueReserved(sessionId) && !workerItem))) {
    return res.status(409).json({ error: '该群正在处理任务，请稍候再发。' });
  }

  let edited: ReturnType<typeof lastTurn<db.DbMessage>>;
  if (editTurn) {
    if (existingSession?.kind !== 'group' || (existingSession.orchestration || 'dispatch') !== mode ||
        isProjectTaskSessionReserved(sessionId) || isSessionWorkActive(sessionId, true)) {
      return res.status(409).json({ error: '群聊正在运行或设置已变更，请核对后再试。' });
    }
    edited = lastTurn(db.getMessagesBySession(sessionId));
    // Group replies can arrive in a different order from their storage order.
    const replies = new Set(editTurn.replyIds);
    if (!edited || edited.prompt.id !== editTurn.userId || isScheduledAttempt(sessionId, edited.prompt.id) ||
        edited.prompt.images || edited.replies.length !== replies.size ||
        edited.replies.some(row => !replies.has(row.id) || row.images) ||
        (!edited.replies.length && editTurn.unansweredContent !== edited.prompt.content)) {
      return res.status(409).json({ error: '群聊已有更新或此轮不支持替换，未重复发送。请查看最新回复。' });
    }
    if (editTurn.confirmed !== true && (!edited.replies.length ||
        edited.replies.some(row => retryNeedsReview(row.blocks, row.tool_calls)))) {
      return res.status(409).json({ error: '请先核对本轮已执行的操作，再确认替换。' });
    }
  }

  // A244：成员去重。以前重复 id 会让同一 Agent 并发跑两次——两个子进程
  // 写同一个检出（worktree 槽位还按 agentId 收敛成一个 Map，第二批覆盖第一批）。
  const sourceMembers = edited || directed || isReview || (!invitation && existingSession?.kind === 'group' && typeof expectedReplyOwner === 'string')
    ? registeredMembers : invitation && existingSession
    ? existingSession.kind === 'group'
      ? JSON.parse(existingSession.agent_ids ?? '[]') as string[]
      : [existingSession.agent_id]
    : Array.isArray(agentIds) ? agentIds : [];
  const members = [...new Set<string>(sourceMembers.filter((v: unknown): v is string => typeof v === 'string' && !!v))];
  const alreadyMember = !!invitation && members.includes(invitation.agentId);
  if (alreadyMember && existingSession?.kind !== 'group') {
    return res.status(400).json({ error: '这位 Agent 已在当前对话中，请邀请另一位成员。' });
  }
  if (invitation && !alreadyMember) members.push(invitation.agentId);
  for (const agent of Object.values(configuredTeam?.roles ?? {})) {
    if (!members.includes(agent)) members.push(agent);
  }
  if (members.length === 0) {
    return res.status(400).json({ error: "群聊至少需要一个成员" });
  }

  // 编排层要靠 availability 决定「谁能上」，状态来自探测缓存。
  // P1：探测必须放在 SSE 头之后 —— 冷启动时 SDK 单探最长 120 秒，
  // 放在头之前会让前端「点发送后零帧」。这里只记录意图，真正等待挪到下面。
  const membersJson = JSON.stringify(members);
  const now = new Date().toISOString();

  let preparedSession = existingSession;
  if (!preparedSession) {
    console.log(`[GroupChat] 创建群聊会话，成员 ${members.join(', ')}`);
    preparedSession = db.createSession({
      id: sessionId || uuidv4(),
      // 有用户起的群名就用它，否则退回首条消息的截断
      title:
        (typeof title === 'string' && title.trim()) ||
        message.slice(0, 30) + (message.length > 30 ? '...' : ''),
      // 群聊没有单一模型：每个成员在调用时各自解析。'' = 未指定
      model: model || '',
      // 群聊没有单一归属 Agent
      agent_id: null,
      sdk_session_id: null,
      kind: 'group',
      agent_ids: membersJson,
      orchestration,
      permission_mode: permissionMode ?? null,
      // P4：群聊同样可绑定工作目录/场景
      cwd: cwd || null,
      // A62：群聊也存档位（turn-runner 会真的传给每个成员）
      reasoning_effort: reasoningEffort || null,
      scenario_id: scenarioId || null,
      system_prompt: systemPrompt || null,
      created_at: now,
      updated_at: now,
    });
    db.sessionChanges.record(preparedSession.id, clientSource(req), 'create');
    if (handleResearchCommand(preparedSession)) return;
  } else if (!teamCheck && !edited && !resuming && !invitation && !directed && backgroundTurn !== true) {
    // 成员与模式以本次请求为准 —— 用户可能刚在群聊头部改过
    db.updateSession(preparedSession.id, { agent_ids: membersJson, orchestration });
    preparedSession = { ...preparedSession, agent_ids: membersJson, orchestration };
  }

  const inviteChanges = invitation ? {
    agent_ids: membersJson,
    orchestration,
    ...(preparedSession.kind === 'group' ? {} : {
      kind: 'group' as const, model: '', agent_id: null, sdk_session_id: null,
      sdk_thread_permission: null, scenario_id: null, system_prompt: null, handoff_context: null, reasoning_effort: null,
    }),
  } : undefined;
  const session = inviteChanges ? { ...preparedSession, ...inviteChanges } : preparedSession;

  groupChatBusy.add(session.id);
  if (launchMode) orchestration = launchMode;
  const isResearch = orchestration === 'research' && !invitation && !directed;
  const taskPrompt = invitation?.prompt ?? workerItem?.prompt ?? message;
  const userText = invitation?.prompt ?? workerItem?.text ?? message;
  const promptText = splitChatAttachments(userText)?.text ?? userText;
  // Apply a requested method to this turn only, after the saved preference has
  // been recorded. Pinned roles, explicit recipients and scheduled jobs win.
  if (orchestration === 'dispatch' && !directed && !invitation && !revision && !backgroundTurn && !resuming &&
      !req.header(PROJECT_TASK_RUN_HEADER)) {
    const requested = requestedGroupMethod(promptText);
    if (requested && !wantsSingle(instructionText(promptText)) && !activeBlueprint(session.id)) orchestration = requested;
  }
  const isAiCross = orchestration === 'ai-cross' && !invitation && !directed;
  const ordinaryGroup = !isResearch && !isAiCross && !isReview && !invitation;
  const intentText = directed ? stripLeadingGroupMentions(promptText, directRecipients.flatMap(id => [id, registry.get(id)?.name ?? id])) : promptText;
  const smallTalk = !teamCheck && isGroupSmallTalk(intentText);
  const diagnostic = !teamCheck && !resuming && ordinaryGroup && !directed && !backgroundTurn && !req.header(PROJECT_TASK_RUN_HEADER)
    && isGroupAvailabilityQuestion(promptText) && groupAvailabilityTarget(promptText, registry.list());
  const currentTask = !directed && !smallTalk && continuesGroupWork(intentText) ? getTaskBlackboard(session.id) : null;
  const continueTask = !!currentTask?.plan && !currentTask.resolved_at;
  const auto = orchestration === 'dispatch' && !directed && !invitation && !smallTalk;
  const explicitSingle = !teamCheck && ordinaryGroup && !directed && wantsSingle(instructionText(intentText));
  const selectedPlan = !directed && !invitation && !smallTalk && !explicitSingle &&
    (auto || orchestration === 'leader' || orchestration === 'supervisor') ? activeBlueprint(session.id) : undefined;
  let decision = decideGroup(intentText,!!selectedPlan);
  // A direct follow-up changes this turn only. Preserve explicit recipients,
  // adopted workflows and scheduled/recovery requests.
  const requested = !teamCheck && ordinaryGroup && !directed && !invitation && !smallTalk &&
    !resuming && !revision && !workerItem && !backgroundTurn && !req.header(PROJECT_TASK_RUN_HEADER)
    ? discussionFollowUp(intentText) : undefined;
  // A question about progress or capabilities never submits a new deliverable.
  // Explicitly required reviews and adopted templates still gate execution.
  const followUp = requested && (requested.followUp === 'brief' || requested.followUp === 'capability' ||
    (!selectedPlan && orchestration !== 'supervisor' && (requested.mode === 'leader' || decision.mode === 'solo')))
    ? requested : undefined;
  const routeByIntent = auto || !!followUp;
  if (followUp) decision = followUp;
  if (auto && continueTask && !explicitSingle && !decision.followUp && decision.mode === 'solo') {
    const prior = decideGroup(currentTask!.plan!,!!selectedPlan);
    decision = {mode:prior.mode === 'discussion' ? 'discussion' : 'leader', writing:prior.writing, reason:'继续未完成的团队任务'};
  }
  const autoTeam = routeByIntent && decision.mode === 'leader';
  const template = !directed && !invitation && !smallTalk && !explicitSingle && (autoTeam || orchestration === 'leader' || orchestration === 'supervisor')
    ? selectedPlan ?? (teamCheck ? undefined : autoBlueprint(decision.writing)) : undefined;
  const verifyDelegated = auto && session.group_auto_review === 1;
  let effectiveMode = template?.spec.review || (verifyDelegated && autoTeam) ? 'supervisor' :
    routeByIntent && decision.mode !== 'solo' ? decision.mode : orchestration;
  if (resuming) effectiveMode = resuming.mode;
  isReview = isGroupReviewMode(effectiveMode);
  let directReply = !resuming && ordinaryGroup && !directed && (smallTalk || explicitSingle || (routeByIntent && decision.mode === 'solo'));
  let teamRound = !directReply && !directed && !invitation && (effectiveMode === 'supervisor' || effectiveMode === 'leader');
  const owner = !directed && !invitation && (directReply || usesGroupReplyOwner(effectiveMode))
    ? groupReplyOwnerOf(session.group_reply_owner ?? (typeof controllerAgentId === 'string' ? controllerAgentId.trim() : undefined), members) : undefined;
  const assistantSession = owner === ASSISTANT_SESSION_ID ? db.getSession(ASSISTANT_SESSION_ID) : undefined;
  const ownerAgent = owner === ASSISTANT_SESSION_ID ? assistantSession?.agent_id || undefined : owner;
  const ownerName = owner === ASSISTANT_SESSION_ID ? assistantSession?.title.trim() || ASSISTANT_SESSION_TITLE : undefined;
  const assistantRunSession = `${session.id}-assistant`;
  const executionMembers = () => ownerAgent && !members.includes(ownerAgent) ? [ownerAgent, ...members] : members;
  // 点名只影响本条消息。即使正文包含「分工」或「继续」，也不接管群任务的进度。
  let trackTask = !directed && !smallTalk && !diagnostic && !invitation && !isReview && !directReply;
  const routingNotes: string[] = [];
  const reviewRoundId = resuming?.round ?? uuidv4();
  let schedule: GroupSchedule | undefined;
  let recovery: TeamRecovery | undefined;
  let finishGroupFiles: (() => Promise<void>) | undefined;
  const scheduledAttempt = isScheduledAttempt(session.id, scheduledMessage) ? scheduledMessage : undefined;
  const finishWorktreeFiles: Array<() => Promise<void>> = [];
  const releaseWorkspace: Array<() => void> = [];
  let researchCompleted = false;
  let orchestrationFinished = false;
  let groupSuggestions: GroupSuggestions | undefined;
  const groupOutcome = conversationOutcome(true);
  try {
    // 落库用户消息（无作者）
    const userMessageId = edited?.prompt.id ?? resuming?.origin ?? workerItem?.id ?? (
      typeof clientMessageId === 'string' && isUuid(clientMessageId) && !db.getMessage(clientMessageId)
        ? clientMessageId : uuidv4()
    );
    try {
      const userMessage: db.DbMessageInput = {
        id: userMessageId,
        session_id: session.id,
        role: 'user',
        content: message,
        model: null,
        author_agent_id: null,
        created_at: now,
        tool_calls: null,
      };
      if (edited) {
        // No await between validating the last turn and replacing it. Never insert a second prompt.
        db.withTransaction(() => {
          if (!db.updateMessage(userMessageId, { content: message })) throw new Error('Missing prompt');
          for (const reply of edited.replies) {
            if (!db.deleteMessage(reply.id)) throw new Error('Missing reply');
          }
          // The history trigger covers content changes. Resending identical text also needs a fresh thread.
          db.default.prepare('DELETE FROM group_member_sessions WHERE session_id=? AND prompt_id=?').run(session.id, userMessageId);
        });
      } else if (inviteChanges) {
        db.default.exec('SAVEPOINT chat_invite');
        try {
          db.updateSession(session.id, inviteChanges);
          db.createMessage(userMessage);
          db.default.exec('RELEASE chat_invite');
        } catch (error) {
          db.default.exec('ROLLBACK TO chat_invite; RELEASE chat_invite');
          throw error;
        }
      } else if (queueItemId) {
        db.withTransaction(() => {
          followups.consume(session, userMessageId, message, false);
          db.createMessage(userMessage);
        });
      } else if (!resuming && (!workerItem || !db.getMessage(userMessageId))) {
        db.createMessage(userMessage);
      }
      if (!backgroundTurn && !req.header(PROJECT_TASK_RUN_HEADER) && !resuming && !invitation && !workerItem) {
        rememberUserAttachments(session.id, message);
      }
      if (!edited && !resuming && !workerItem) db.sessionChanges.record(session.id, clientSource(req), 'message', userMessageId);
    } catch (dbError: any) {
      console.error(`[GroupChat] 保存用户消息失败:`, dbError);
      return res.status(500).json({
        error: db.isStorageFullError(dbError) ? '磁盘空间不足，消息未能保存' : '保存消息失败',
        detail: dbError?.message,
      });
    }

    suggestions.clear(session.id);
    if (req.body.promptSuggestions === true && !backgroundTurn && !req.header(PROJECT_TASK_RUN_HEADER) &&
        !workerItem && !resuming && !revision && intentText.trim() && loadPrefs().promptSuggestionsEnabled !== false) {
      groupSuggestions = new GroupSuggestions();
    }

    // SSE 头
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    const stream = ordinaryGroup && !backgroundTurn && !revision && !req.header(PROJECT_TASK_RUN_HEADER) && req.body.controlId
      ? followups.openGroup(session.id, req.body.controlId, userMessageId) : undefined;
    const sse = (payload: Record<string, unknown>) => {
      groupOutcome.accept(payload);
      stream?.emit(payload);
      if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (scheduledAttempt && payload.type === 'turn_done' && typeof payload.messageId === 'string') {
        const reason = scheduleReplyError(db.getMessage(payload.messageId));
        if (reason) sse({ type: 'error', message: reason });
      }
    };

    const emitConnectionCheck = (agent: { id: string; name: string }) => {
      const replyId = uuidv4();
      const text = `${agent.name} 连接检查`;
      db.createMessage({
        id: replyId, session_id: session.id, role: 'assistant', content: text, author_agent_id: null,
        model: null, created_at: new Date().toISOString(), tool_calls: null,
        blocks: JSON.stringify([{ id: replyId, type: 'note', text, level: 'info', speaker: 'clab', diagnosticAgentId: agent.id }]),
      });
      sse({ type: 'group_note', messageId: replyId, text, speaker: 'clab', diagnosticAgentId: agent.id });
    };

    if (diagnostic) {
      sse({ type: 'group_init', sessionId: session.id, orchestration, members, userMessageId });
      emitConnectionCheck(diagnostic);
      sse({ type: 'done' });
      return res.end();
    }

    if (owner === ASSISTANT_SESSION_ID && !ownerAgent) {
      const replyId = uuidv4();
      const text = '我的助理尚未绑定 Agent。请打开「我的助理」完成绑定，或在群设置里选择一位成员。';
      db.createMessage({ id: replyId, session_id: session.id, role: 'assistant', content: text, author_agent_id: null,
        model: null, created_at: new Date().toISOString(), tool_calls: null,
        blocks: JSON.stringify([{ id: replyId, type: 'note', text, level: 'warn', speaker: 'clab' }]),
      });
      sse({ type: 'group_init', sessionId: session.id, orchestration, members, userMessageId });
      sse({ type: 'group_note', messageId: replyId, text, speaker: 'clab' });
      sse({ type: 'done' });
      return res.end();
    }

    if (isResearch && workerItem?.mode !== 'steer' && isResearchGreeting(taskPrompt)) {
      const text = '你好！把想查证的问题发到群里，就可以开始研究。';
      const replyId = `research-greeting-${userMessageId}`;
      if (!db.getMessage(replyId)) db.createMessage({
        id: replyId, session_id: session.id, role: 'assistant', content: text,
        author_agent_id: null, model: null, created_at: new Date().toISOString(), tool_calls: null,
        blocks: JSON.stringify([{ id: replyId, type: 'note', text, level: 'info', speaker: 'clab' }]),
      });
      sse({ type: 'group_init', sessionId: session.id, orchestration, members, userMessageId });
      sse({ type: 'group_note', messageId: replyId, text, speaker: 'clab' });
      if (scheduledMessage) completeScheduleStep(session.id, scheduledMessage, replyId);
      sse({ type: 'done', researchCompleted: true });
      return res.end();
    }
    startGroupTurnTiming(session.id, reviewRoundId, receivedAt);
    startSseHeartbeat(res);

    /** 成员展示名（note 与交接物里都用人话；查不到就退回 id） */
    const memberNameOf = (id: string) => registry.get(id)?.name || id;
    const displayNameOf = (id: string) => id === ownerAgent && ownerName ? ownerName : memberNameOf(id);

    // 客户端断开 → 宽限 20 秒后中止**所有**正在跑的成员（群聊可能同时有多个子进程）。
    // 宽限期内前端可以用各 run 的重放端点接回来（E5），期间事件不会丢。
    const abortRound = () => {
      if (ac.signal.aborted) return;
      ac.abort();
      for (const id of executionMembers()) registry.abort(id, ownerName && id === ownerAgent ? assistantRunSession : session.id);
    };
    const onDemand = loadPrefs().onDemandAgents === true;
    if (onDemand) await registry.discoverLocal();
    // Eligibility, assignments and the native call must agree on the same permission.
    const turnPermission = teamCheck && !teamCheck.head ? 'plan' : resuming ? resuming.options.permissionMode :
      requireExistingSession === true ? session.permission_mode : permissionMode || session.permission_mode;
    const workPermission = isPermissionMode(turnPermission) ? turnPermission : isAiCross ? 'plan' : 'default';
    const canWork = (id: string) => !registry.modeError(id, workPermission);
    const researchProgress = isResearch ? beginResearch(session.id, userMessageId, taskPrompt, abortRound, configuredTeam,
      id => members.includes(id) && canWork(id) && availableForTurn(id)) : undefined;
    const researchTeam = researchProgress?.teamProfile;
    for (const agent of Object.values(researchTeam?.roles ?? {})) {
      if (!members.includes(agent)) members.push(agent);
    }
    let stoppedByLimit: string | undefined;
    const endGroupResponse = () => {
      const reason = turn.blocked || stoppedByLimit;
      const researchSuperseded = isResearch && finishResearch(session.id, researchCompleted, text =>
        groupNote(text, true, false, `research-summary-${userMessageId}-${uuidv4()}`),
        reason || (turnsUsed >= MAX_TURNS ? `本轮已用完 ${MAX_TURNS} 次调用额度。` : undefined));
      if (!isResearch && stoppedByLimit && !ac.signal.aborted) groupNote(stoppedByLimit, true);
      finishGroupTurnTiming(reviewRoundId, routingNotes);
      const done = isResearch ? { type: 'done', researchCompleted, researchSuperseded } :
        { type: 'done', ...((teamRound || teamIncomplete) && { teamCompleted: !teamIncomplete && !pendingHuman && !ac.signal.aborted }),
          ...(pendingHuman && !teamIncomplete && !ac.signal.aborted && {pendingHumanReview:true}) };
      if (scheduledMessage && !ac.signal.aborted) {
        groupOutcome.accept(done);
        const outcome = groupOutcome.result();
        if (!outcome.error && outcome.messageId) completeScheduleStep(session.id, scheduledMessage, outcome.messageId);
      }
      const offer = !ac.signal.aborted && !res.destroyed && !pendingHuman &&
        (!isResearch || (!researchSuperseded && !researchWaitingForDecision(session.id))) && !followups.hasPending(session.id)
        ? groupSuggestions?.take(session, userMessageId, !orchestrationFinished, directRecipients) : undefined;
      if (offer) suggestions.offer(offer);
      sse(offer ? { ...done, suggestionRunId: offer.runId } : done);
      res.end();
    };
    /**
     * 「让某个 Agent 就给定 prompt 发言」搬到了 server/turn-runner.ts（A41）：
     * 动态工作流的 dispatch/broadcast/relay/debate 走的是同一份实现，
     * 群聊路由只留下 SSE 与断开口。
     */
    // A225：worktree 批次。在下面按需创建；createTurnRunner 的 cwdFor 用闭包取值
    let wtBatch: Awaited<ReturnType<typeof createWorktrees>> | null = null;
    const settings = ordinaryGroup || isResearch ? groupModelSettings(session.id, members) : undefined;
    const groupDefaults = settings?.defaults ?? {};
    const memberEfforts = { ...settings?.efforts, ...directEfforts };
    // A different one-turn model has its own levels. An explicit reset also wins for this turn.
    for (const [id, selected] of Object.entries(directModels)) {
      if (selected !== groupDefaults[id] && directEfforts[id] === undefined) delete memberEfforts[id];
    }
    const crossModels = isAiCross ? Object.fromEntries(members.map(id => [id, resolveStoredModelForAgent(id,
      model || session.model || (id === 'claude' ? getRawCredential(id).model : undefined) || getCachedDefaultModelForAgent(id))])) : undefined;
    const reviewModels = isReview ? Object.fromEntries(members.map(id => [id, resolveStoredModelForAgent(id,
      getCachedDefaultModelForAgent(id) || findDef(id)?.defaultModel)])) : undefined;
    const assistantModel = assistantSession && ownerAgent && registry.getProvider(ownerAgent)
      ? await resolveAssistantModel(sessionAssistantModel(assistantSession)) : undefined;
    const budgetMs = Number(process.env.CLAB_GROUP_DEADLINE_MS);
    const turnDeadline = Math.min(resuming?.options.deadline ?? Infinity, budgetMs > 0 ? Date.now() + budgetMs : Infinity);
    let snapshot: MemberSnapshot | undefined;
    liveApproval.sessionId = session.id;
    const turn = createTurnRunner({
      memberHistory: () => snapshot,
      independentResearchReview: !!researchProgress?.blueprint?.spec.review,
      promptSuggestions: groupSuggestions,
      session: directed || isReview ? { ...session, model: '' } : session,
      enforceTeamLimits: true, deadline: turnDeadline, onBudgetNote: text => routingNotes.push(text),
      model: directed || isReview ? undefined : model,
      roundId: reviewRoundId,
      promptId: userMessageId,
      memberEfforts,
      // A research profile supplies defaults only for members without a group override.
      pinnedModels: directed ? { ...groupDefaults, ...directModels }
        : reviewModels ?? crossModels ?? { ...researchTeam?.models, ...groupDefaults },
      assistant: ownerName && ownerAgent ? {
        agentId: ownerAgent, name: ownerName, model: assistantModel?.model,
        reasoningEffort: assistantSession?.reasoning_effort || undefined,
        sessionId: assistantRunSession,
      } : undefined,
      // A244：请求体 > 会话里存的目录（与一对一 /api/chat 同一口径）。
      // 以前群聊只认请求体，会话里 PATCH 过的目录在第二轮就悄悄失效，
      // 兜底直接退到服务进程目录——在那里写文件是事故。
      cwd: cwd || session.cwd || undefined,
      // A225：worktree 隔离时按成员取各自的检出目录。wtBatch 在下面才创建，
      // 用闭包取值（未启用时恒为 undefined，回落共享目录）
      cwdFor: agentId => wtBatch?.slots.get(agentId)?.dir,
      reasoningEffort: reasoningEffort || session.reasoning_effort || undefined,
      // A123：每一棒也要吃会话里存的权限档（请求体没带时兜住），与一对一同一口径
      fixedPermission: isReview,
      permissionMode: workPermission,
      liveApproval: isReview || backgroundTurn || (teamCheck && !teamCheck.head)
        ? undefined : liveApproval,
      scenarioId,
      triggerPrompt: taskPrompt,
      lookupOnline: decision.lookupOnline,
      // Only actual team coordination uses the isolated review path. Smart
      // routing may still change the mode after this runner is constructed.
      get teamRound() { return teamRound; },
      // workerItem.prompt 可能含旧任务与编排说明。仅本次实际提交的用户文本可授权检索。
      knowledgeRequest: backgroundTurn || req.header(PROJECT_TASK_RUN_HEADER) ? null :
        workerItem?.pickedRefs ? knowledgeRequestForPicks(workerItem.pickedRefs) :
        pickedRefs ? knowledgeRequestForPicks(pickedRefs) : chatKnowledgeRequest(stripLeadingGroupMentions(
        splitChatAttachments(userText)?.text ?? userText, members.flatMap(id => [id, displayNameOf(id)])
      )),
      signal: ac.signal,
      // A244 闸门：并发信号量（默认 3 棒）+ 单棒空闲超时（shared/timing.ts，
      // env CLAB_GROUP_IDLE_TIMEOUT_MS 可覆盖——env 在消费方读，shared 常量
      // 要跟客户端 watchdog 同文件打包，浏览器里没有 process）。
      maxConcurrency: GROUP_MAX_CONCURRENCY,
      idleTimeoutMs: Number(process.env.CLAB_GROUP_IDLE_TIMEOUT_MS) || GROUP_TURN_IDLE_TIMEOUT_MS,
      // A122：界面上的「停止」走这里按下 controller
      abortTurn: () => {
        if (!ac.signal.aborted) ac.abort();
      },
      emitBlocks: events => {
        for (const e of events) {
          if (e.type === 'run_start') console.log('[GroupChat] memberStartMs=%d', Date.now() - receivedAt);
          if (e.type === 'run_end' || e.type === 'error') groupOutcome.accept({ ...e });
          stream?.emit(e);
          try {
            if (!res.destroyed && !res.writableEnded) res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
          } catch {
            // 客户端已断开：继续跑完并落库，事件仍在 runHub 里等重连
          }
        }
      },
      emitFrame: sse,
    });
    const runAgent = turn.runAgent;

    // ── S1：多智能体协议账本 ─────────────────────────────────────────
    // 每一个状态转移都写一封结构化信封：用户发起 → 派活 → 汇报/交接 → 完成。
    // 信封只做索引（正文截断，全文在 messages 里）；写失败不影响主链路。
    let lastRelaySender: string | null = null;
    // S2：预算守卫与黑板素材
    const MAX_TURNS = Math.min(groupCallLimit(), turn.budget?.limits.calls ?? Infinity, template?.spec.calls ?? researchProgress?.blueprint?.spec.calls ?? Infinity);
    let turnsUsed = resuming ? (db.default.prepare("SELECT count(*) AS n FROM turn_usage WHERE session_id=? AND round_id=? AND status<>'skipped'")
      .get(session.id,reviewRoundId) as {n:number}).n : 0;
    let teamIncomplete = false;
    const saveTask = groupRecorder(session.id,userMessageId);
    // A member's answer is not an accepted version until the combined snapshot passes.
    const submissions = new Map<string, Parameters<typeof saveTask>>();
    const recordTask: typeof saveTask = (...args) => {
      if (teamCheck?.head && args[2] === 'done') {
        submissions.set(args[0].id, args);
        return;
      }
      saveTask(...args);
    };
    const history = !directed && !invitation ? teamHistory(session.id, reviewRoundId) : undefined;
    let pendingHuman = false;
    const progress = (event:GroupProgressStep) => {
      const mode = template?.spec.name ?? ({ discussion:'自由讨论',leader:'分工完成',supervisor:'分工与验收',research:'深度研究',
        review:'分项评审',broadcast:'独立作答','blind-review':'跨厂商盲审','ai-cross':'跨厂商复核',
        relay:'顺序接力',debate:'正反辩论',dispatch:'自动协作' })[effectiveMode];
      const name = event.agentId ? displayNameOf(event.agentId) : event.status === 'pending' ? '人工复核' : '待分配';
      sse({ ...(schedule?.track(event) ?? event), type:'group_progress', roundId:reviewRoundId, mode, name,
        teamRound: effectiveMode === 'leader' || effectiveMode === 'supervisor' });
    };
    const groupNote = (text: string, persist?: boolean, detail?: boolean, messageId = uuidv4()) => {
      if (detail) { routingNotes.push(text); return; }
      if (!persist) return sse({ type: 'group_note', text });
      db.createMessage({
        id: messageId, session_id: session.id, role: 'assistant', content: text,
        author_agent_id: null, model: null, created_at: new Date().toISOString(), tool_calls: null,
        blocks: JSON.stringify([{ id: messageId, type: 'note', text, level: 'info', speaker: 'clab' }]),
      });
      sse({ type: 'group_note', messageId, text, speaker: 'clab' });
    };
    let checked = false;
    const verifyDelivery = async () => {
      if (!wtBatch) return;
      if (!teamCheck || teamIncomplete || turn.blocked) return teamWorkspaceIssue(wtBatch, displayNameOf);
      const run = schedule?.snapshot();
      if (schedule?.unapplied || run?.cancelled.length || run?.results.some(r => run.superseded.includes(r.task)))
        return '有已执行的分工被取消或替换，请核对原改动。';
      const step = { taskId: 'team-tests', agentId: '', task: '本地回归测试' };
      progress({ ...step, status: 'running' });
      const writes = [...submissions.values()].flatMap(([task]) => task.writes);
      const result = await checkTeamDelivery(wtBatch, teamCheck, displayNameOf, ac.signal, writes);
      checked = true;
      progress({ ...step, status: result.status, detail: result.report });
      if (result.status === 'failed') return '自动验收未通过。' + result.report;
      if (result.status === 'pending') pendingHuman = true;
      groupNote((result.status === 'pending' ? '待人工验收。' : '自动验收通过。') + result.report, true);
    };
    const questions = new Map<string, string>();
    const teamEvents: TeamEvent[] = [];
    const delivered = new Set<string>();
    const outputs = new Map<BlackboardReport, string>();
    const boardReports: BlackboardReport[] = [];
    const reportsByMessage = new Map<string, string>();
    if (resuming) {
      // Reconnect exactly this saved round. Only IDs selected by the task's
      // dependency graph below can become inputs to a new dispatch.
      const reports = db.default.prepare(`SELECT id, json_extract(payload,'$.messageId') AS message
        FROM agent_messages WHERE session_id=? AND intent='report' AND json_valid(payload)
        AND json_extract(payload,'$.userMessageId')=? AND json_extract(payload,'$.status')='ok'`);
      for (const row of reports.iterate(session.id, userMessageId)) {
        if (typeof row.message === 'string') reportsByMessage.set(row.message, String(row.id));
      }
    }
    const recordEnvelope = (input: Parameters<typeof makeAgentMessage>[0]) => {
      const m = makeAgentMessage({ ...input, payload: { ...input.payload, userMessageId } });
      try {
        db.insertAgentMessage(m);
      } catch {
        /* 审计失败不阻断 */
      }
      return m;
    };
    const intentForPhase = (
      phase: string,
      round?: number
    ): AgentIntent => {
      if (phase === 'relay') return lastRelaySender ? 'handoff' : 'dispatch';
      if (phase === 'debate') return (round ?? 1) <= 1 ? 'propose' : 'critique';
      if (phase === 'team-review' || isGroupReviewPhase(phase) || phase === 'research-review' || phase === 'research-report-check' || phase === 'cross-review') return 'critique';
      if (phase === 'converge' || phase === 'research-report') return 'report';
      return 'dispatch';
    };
    const runAgentWithEnvelope: OrchestratorDeps['runAgent'] = async (agentId, prompt, phase, round, formatText, taskLabel, taskId, delivery) => {
      // ── S2：预算守卫（回合数 + 墙钟 deadline）────────────────────
      // 超预算不再调用模型：回一个 aborted 结果并记 escalate 信封。
      // 这是防止编排器死循环/广播失控的硬闸。
      if (turnsUsed >= MAX_TURNS || Date.now() > turnDeadline) {
        teamIncomplete = true;
        const reason =
          turnsUsed >= MAX_TURNS ? `本轮已用完 ${MAX_TURNS} 次调用额度。` : '本轮已达到时长上限。';
        stoppedByLimit = reason;
        recordEnvelope({
          sessionId: session.id,
          threadId: session.id,
          sender: { kind: 'system', id: 'orchestrator', role: 'orchestrator' },
          recipients: [agentId],
          intent: 'escalate',
          payload: { phase, round: round ?? null, reason },
        });
        return { status: 'aborted', text: '', error: reason };
      }
      turnsUsed += 1;

      const intent = intentForPhase(phase, round);
      const sender =
        intent === 'handoff' && lastRelaySender
          ? { kind: 'agent' as const, id: lastRelaySender, role: 'relay' }
          : { kind: 'system' as const, id: 'orchestrator', role: 'orchestrator' };
      // S3-2：按角色装配私有上下文（共享材料已由黑板/记忆注入链提供）
      const rolePrefix = isReview || directReply || directed || invitation || phase === 'team-review' || phase === 'team-consult' ? null : assembleAgentContext({
        agentId,
        name: displayNameOf(agentId),
        mode: effectiveMode,
        phase,
        round,
        memberCount: members.length,
      });
      const promptForAgent = rolePrefix ? `${rolePrefix}\n\n${prompt}` : prompt;
      // References come only from the orchestrator's selected inputs. Model
      // text, including forged tags, cannot introduce a dependency.
      const transfer = delivery && { ...delivery, runId: uuidv4() };
      const ids = transfer?.ids ?? [];
      const dispatchEnv = recordEnvelope({
        sessionId: session.id,
        threadId: session.id,
        sender,
        recipients: [agentId],
        intent,
        refs: ids.length ? { artifacts: ids.map(id => ({ kind: 'message', id })) } : undefined,
        dependsOn: ids.flatMap(id => reportsByMessage.get(id) ?? []),
        payload: {
          phase,
          round: round ?? null,
          runId: transfer?.runId,
          taskLabel: taskLabel && clipMessageText(taskLabel, 800),
          requestedModel: reviewModels?.[agentId],
        },
      });
      // Role handoffs and discussion steps have stable task IDs of their own.
      const showStep = !directReply && !directed && !invitation && effectiveMode !== 'discussion'
        && !(teamRound && phase === 'work') && phase !== 'team-review';
      const step = {agentId,taskId:'turn-'+turnsUsed,task:({
        route:'规划分工',summary:'整理交付',converge:'汇总结果',broadcast:'独立方案',relay:'接力处理',
        debate:'正反方讨论',mention:'点名回复',work:'处理任务','team-consult':'成员答疑','team-review':'独立验收',
        'cross-plan':'交叉验证规划','cross-review':'交叉验证','review-facts':'核查事实','review-structure':'评审结构',
        'review-language':'核对语言','blind-review':'独立盲审','research-plan':'规划研究问题','research-search':'查阅材料',
        'research-review':'核对证据','research-independent':'独立查证','research-source-refresh':'更新来源','research-report':'撰写报告','research-report-check':'核对报告',
      })[phase]};
      if (showStep) progress({...step,status:'running'});
      const key = taskId ?? step.taskId;
      const control = schedule?.start(key,phase);
      const result = await runAgent(agentId, promptForAgent, phase, round, formatText, control,
        transfer && { ...transfer, dispatchId: dispatchEnv.id });
      schedule?.observe(key,agentId,phase,result);
      if (revision && phase === 'mention') {
        saveRevision(revision,userMessageId,result.messageId,result.status === 'ok' && !ac.signal.aborted);
      } else if (result.messageId && phase === 'mention' && directed && directRecipients.length > 1) {
        // Real assignments are recorded by team-run. A call or handoff is not a new task.
        recordTask({id:step.taskId,subtask:step.task+'，'+intentText.slice(0,100),acceptance:'',
          requires:[],writes:[],dependsOn:[],covers:[]},agentId,result.status==='ok'?'done':
          result.status==='aborted'?'stopped':'failed',result,result.error);
      }
      if (showStep) progress({...step,status:ac.signal.aborted || control?.signal.aborted ? 'stopped' :
        result.status === 'ok' && result.text.trim() ? 'done' : 'failed',
        detail:isInternalPhase(phase) || isResearch ? undefined : result.text.slice(0,360)});
      const reportEnv = recordEnvelope({
        sessionId: session.id,
        threadId: session.id,
        sender: { kind: 'agent', id: agentId, role: 'member' },
        recipients: ['orchestrator'],
        intent: result.status === 'ok' ? 'report' : result.status === 'aborted' ? 'abstain' : 'escalate',
        correlationId: dispatchEnv.id,
        refs: result.messageId ? { artifacts: [{ kind: 'message', id: result.messageId }] } : undefined,
        payload: {
          status: result.status,
          text: result.text.trimStart().startsWith('CLAB_TEAM ') ? 'CLAB_TEAM ' : undefined,
          reportedModel: result.model,
          messageId: result.messageId,
          error: result.error ?? null,
          phase,
          round: round ?? null,
        },
      });
      if (result.status === 'ok' && result.messageId && !result.superseded && !control?.signal.aborted)
        reportsByMessage.set(result.messageId, reportEnv.id);
      // S5/P2：每棒汇报后打一个检查点（时间旅行锚点）
      writeRunCheckpoint(session.id, {
        label: `${phase}:${agentId}:${result.status}`,
        phase,
        agentId,
        status: result.status,
        state: { round: round ?? null, turnsUsed, mode: effectiveMode, schedule:schedule?.snapshot() },
      });
      // S2：黑板蒸馏素材（只取非内部阶段的真实产出）
      if (!isInternalPhase(phase) && phase !== 'research-report' && !(teamRound && result.text.trimStart().startsWith('CLAB_TEAM '))) {
        const report: BlackboardReport = {
          agentId,
          phase,
          name: displayNameOf(agentId),
          status: result.status,
          text: result.status === 'ok' && formatText ? formatText(result.text) : result.text || '',
          envelopeId: reportEnv.id,
        };
        boardReports.push(report);
        if (teamRound && phase === 'work') outputs.set(report, result.messageId ?? '');
      }
      if (phase === 'relay' && result.status === 'ok') lastRelaySender = agentId;
      return result;
    };

    // 用户发起（群聊的起点信封）
    recordEnvelope({
      sessionId: session.id,
      threadId: session.id,
      sender: { kind: 'user', id: 'user', role: 'user' },
      recipients: 'group',
      intent: 'dispatch',
      refs: { artifacts: [{ kind: 'message', id: userMessageId }] },
      payload: { mode: orchestration },
    });

    sse({
      type: 'group_init',
      sessionId: session.id,
      orchestration,
      members,
      userMessageId,
      ...(pickedRefs?.length && taskPrompt ? { knowledgePicksAccepted: true } : {}),
      ...(invitation ? { invited: invitation.agentId } : {}),
    });
    if (invitation) {
      const name = displayNameOf(invitation.agentId);
      const text = alreadyMember ? `${name} 已在当前对话中。` : `已邀请 ${name} 加入当前对话。`;
      const id = uuidv4();
      db.createMessage({
        id, session_id: session.id, role: 'assistant', content: text, model: null,
        created_at: new Date().toISOString(), author_agent_id: null, tool_calls: null,
        blocks: JSON.stringify([{ id, type: 'note', text, level: 'info' }]),
      });
      sse({ type: 'group_note', messageId: id, text });
      if (!taskPrompt) return endGroupResponse();
    }

    // P1：先让前端拿到 group_init，再等探测。
    // 缓存热时不发 note，避免每轮都多一条噪声。
    const consult = !resuming && auto && decision.uncertain && !backgroundTurn && !req.header(PROJECT_TASK_RUN_HEADER) && MAX_TURNS >= 4 && members.length > 1;
    // Prove read-only support before a research assignment. Known compatible
    // members can stay disconnected until selected. Direct mentions take priority.
    const eligibleToProbe = invitation ? [invitation.agentId] : directed ? directRecipients
      : isResearch ? workPermission === 'plan' ? researchMembersToProbe(executionMembers(), registry, onDemand)
        : onDemand ? [] : executionMembers().filter(canWork)
      : onDemand ? [] : isReview ? members.filter(id => registry.supportsIsolatedReview(id))
      : directReply && ownerAgent && !consult && !decision.skill && !decision.followUp ? [ownerAgent]
        : executionMembers();
    const checking = !researchProgress?.experimentRequest && registry.needsProbe(eligibleToProbe);
    const prepareFiles = async () => {
      const start = Date.now();
      finishGroupFiles = await beginTurnFiles(session.id, reviewRoundId, cwd || session.cwd || undefined, scheduledAttempt);
      console.log('[GroupChat] workspaceMs=%d', Date.now() - start);
    };
    const checkMembers = async () => {
      const start = Date.now();
      sse({ type: 'group_stage', stage: 'checking' });
      if (isResearch) await ensureResearchMembersProbed(eligibleToProbe, registry.ensureProbed.bind(registry));
      else await registry.ensureProbed(eligibleToProbe);
      console.log('[GroupChat] probeMs=%d', Date.now() - start);
      if (!ac.signal.aborted) sse({ type: 'group_stage', stage: 'preparing' });
    };
    // 明确点名时无需等待路由决策。并行准备工作区与成员，二者均完成才允许执行。
    if (checking) {
      await Promise.all([checkMembers(), directed && !isReview && prepareFiles()]);
      if (ac.signal.aborted) return endGroupResponse();
    }

    let responder = ownerAgent ?? members[0];
    if (consult && ownerAgent) {
      const inferred = await inferGroupDecision(intentText,executionMembers(),ownerAgent,
        (id,request) => runAgentWithEnvelope(id,request,'team-consult'));
      if (ac.signal.aborted) return endGroupResponse();
      if (inferred) {
        decision = inferred.decision;
        directReply = decision.mode === 'solo';
        effectiveMode = decision.mode === 'solo' ? 'dispatch' : verifyDelegated && decision.mode === 'leader' ? 'supervisor' : decision.mode;
        trackTask = !directReply;
        teamRound = decision.mode === 'leader';
        if (inferred.agent && canWork(inferred.agent))
          responder = inferred.agent;
      } else routingNotes.push('本轮未取得可靠的协调建议，沿用本地判断。');
    }
    if (routeByIntent) {
      if (directReply) responder = matchSingle(decision, members, responder, workPermission);
      routingNotes.push(decision.reason + (directReply ? '，' + displayNameOf(responder) : ''));
    }
    // A244：群聊背景转录。取本轮提问之前的已完成发言（末尾悬空的 user 就是
    // 本轮提问，装配器会跳过它），带 token 预算截断；读不到就不注入。
    // 这解决「把刚才那个再改一下」里「刚才」无据可依的问题；
    // 普通成员在实际派发时按各自的原生续接记录替换成增量背景。
    let previousStudy: ReturnType<typeof previousResearch>;
    let messageForOrchestration = revision?.prompt ?? taskPrompt;
    if (!isReview) {
      if (!finishGroupFiles) await prepareFiles();
      if (ac.signal.aborted) return endGroupResponse();
      try {
        const messages = groupTranscriptRows(session.id);
        // 恢复任务时只读提问当时的背景，已完成的研究步骤从结构化进度恢复。
        const origin = resuming || isResearch || invitation ? messages.findIndex(row => row.id === userMessageId) : -1;
        // Confirmed role changes reach agents via the scheduler. Pending proposals and expired one-offs stay out of prompts.
        const history = groupHistory(session.id,origin < 0 ? messages : messages.slice(0, origin + 1));
        // A resumed research run is anchored at its original question. Never attach
        // a member thread that might have already seen a later user request.
        const currentResearch = isResearch && origin >= 0 && !messages.slice(origin + 1).some(row => row.role === 'user');
        const useHints = ((ordinaryGroup && !workerItem) || currentResearch) && !revision && !backgroundTurn &&
          !scheduledMessage && !req.header(PROJECT_TASK_RUN_HEADER) && history.at(-1)?.id === userMessageId;
        const earlier = useHints ? history.slice(0, -1) : [];
        if (useHints && researchProgress && currentResearch) {
          previousStudy = previousResearch(session.id, researchProgress, new Set(earlier.map(row => row.id)));
        }
        const tasks = useHints ? prioritizedTasks(sessionTaskState(session.id, earlier, true), taskPrompt).tasks : undefined;
        const { value: { transcript, hints } } = await routeSessionRetrieval({
          sessionId: session.id, query: taskPrompt, signal: ac.signal, budget: SUMMARY_TOKEN_BUDGET,
          rows: useHints ? () => earlier : undefined,
          prepare(semantic) {
            const hints = { tasks, semantic };
            const transcript = revision ? '' : assembleGroupTranscript(history, memberNameOf, hints);
            return { value: { transcript, hints }, evidence: [transcript] };
          },
        });
        if (transcript) {
          messageForOrchestration = `${transcript}\n\n【本次请求】\n${taskPrompt}`;
        }
        if (useHints) {
          snapshot = memberSnapshot(history, memberNameOf, taskPrompt, messageForOrchestration, hints);
        }
      } catch (e: any) {
        console.warn('[GroupChat] 群聊背景读取失败（不影响本轮）:', e?.message ?? e);
      }
      const forward = backgroundTurn === true ? forwardedContext(session.id, clientMessageId) : '';
      if (forward) messageForOrchestration = `${forward}\n\n${messageForOrchestration}`;

      // S2：任务黑板前置（所有成员共享的工作记忆；读失败不影响本轮）
      try {
        const boardPrefix = trackTask && continueTask && !isResearch ? buildBlackboardPrefix(session.id) : null;
        if (boardPrefix) {
          messageForOrchestration = `${boardPrefix}\n\n${messageForOrchestration}`;
          console.log('[GroupChat] 注入任务黑板前缀');
        }
      } catch (e: any) {
        console.warn('[GroupChat] 黑板读取失败（不影响本轮）:', e?.message ?? e);
      }
    }

    if (teamRound) {
      if (template) routingNotes.push('团队模板 ' + template.spec.name + ' v' + template.version);
      try {
        const experience = teamMemoryContext(session.id, intentText);
        if (experience) messageForOrchestration = experience + '\n\n' + messageForOrchestration;
      } catch { routingNotes.push('本轮未能读取团队经验。'); }
    }
    const soloGuide = ordinaryGroup && !revision && !backgroundTurn && !req.header(PROJECT_TASK_RUN_HEADER) &&
      (directReply || directRecipients.length === 1);
    if (soloGuide || (!directed && !invitation && !directReply))
      schedule = new GroupSchedule(effectiveMode, intentText, reviewRoundId, userMessageId);
    // Limit independent answers before allocating worktrees. An offline
    // member must not occupy a slot that could go to an available member.
    if (!directReply && !directed && effectiveMode === 'broadcast') {
      const maxFanout = Math.min(Math.max(Math.floor(Number(process.env.CLAB_GROUP_MAX_FANOUT) || 4), 1), 12, MAX_TURNS - turnsUsed);
      if (schedule && members.length > maxFanout) {
        const eligible = schedule.rank(members,{
          isUsable: availableForTurn,
          canWork,
          history:id=>history?.get(id),
          economyCost:id=>turn.budget?.economyCost(id),
          skillScore:(id,task)=>scoreAgentSkills(registry.get(id)?.skills ?? [],task),
        });
        const selected = new Set(eligible.slice(0,Math.max(0,maxFanout)));
        const droppedMembers = members.filter(id=>!selected.has(id));
        members.splice(0,members.length,...members.filter(id=>selected.has(id)));
        sse({
          type: 'group_note',
          text: `本轮最多安排 ${maxFanout} 人独立作答，已跳过 ${droppedMembers.map(displayNameOf).join('、')}。`,
        });
        if (!members.length) teamIncomplete = true;
      }
    }

    try {
      // ── A225/A244：worktree 隔离的创建 ────────────────────────────
      // 三态语义（见上文解构处注释）：
      //   worktree === true   → 强制开（任何模式，只要绑定了 git 目录）；
      //   worktree === false  → 强制关（用户明确不要隔离）；
      //   undefined（前端没动过开关时不发这个字段）→ 自动：并行模式 +
      //     git 仓库才开。并行 = 广播 / 带队 / @ 到多个成员；分派、接力、
      //     辩论是串行的，不会同时写目录，不值得为它们建检出。
      // 单成员的「群」没有并行互踩问题，同样跳过。
      const isParallelMode = directed ? directRecipients.length > 1 : effectiveMode === 'broadcast' || teamRound;
      const wantWorktree = !directReply && !invitation && !isResearch && !isAiCross && !isReview &&
        (worktree === true || (worktree === undefined && isParallelMode)) &&
        executionMembers().length > 1 &&
        typeof session.cwd === 'string' &&
        !!session.cwd;
      if (wantWorktree) {
        // wantWorktree 已确认 session.cwd 是非空字符串；TS 的收尾进不了分支，这里收一次
        const repoDir = session.cwd as string;
        const isRepo = await isGitWorkTree(repoDir);
        if (!isRepo) {
          if (teamCheck) throw Error('无法创建独立工作树，已停止分工。');
          sse({
            type: 'group_note',
            text: isParallelMode
              ? `并行执行但没有隔离可用（${repoDir} 不是 git 仓库）：成员将同时写同一目录，输出可能互相覆盖。` +
                '建议先把目录提交进 git，或改用接力、分派这类串行模式'
              : `已开启并行隔离，但工作目录不是 git 仓库（${repoDir}），本轮退回共享目录执行`,
          });
        } else {
          const recipients = directed ? directRecipients : executionMembers();
          const scheduleRun = backgroundTurn === true && typeof scheduleWorkspaceRun === 'string' && isUuid(scheduleWorkspaceRun)
            ? scheduleWorkspaceRun : undefined;
          const workspaceRun = scheduleRun ?? (teamRound && !backgroundTurn ? reviewRoundId : undefined);
          const recovered = (scheduleRun || resuming) && workspaceRun
            ? await recoverScheduledWorktrees(session.id, workspaceRun, repoDir, recipients) : undefined;
          if (resuming && (recovered?.size !== resuming.slots.length || resuming.slots.some(id => !recovered?.has(id))))
            throw Error('原工作树不完整，已停止恢复。');
          wtBatch = await createWorktrees(repoDir, recipients, session.id, recovered, teamCheck?.head);
          if (teamRound && !backgroundTurn) for (const slot of wtBatch.slots.values())
            rememberWorktree('group', session.id, wtBatch, slot, workspaceRun);
          if (reviewWorktrees === true || backgroundTurn === true) {
            for (const slot of wtBatch.slots.values()) {
              if (!teamRound || backgroundTurn) rememberWorktree('group', session.id, wtBatch, slot, scheduleRun);
              releaseWorkspace.push(useReviewWorkspace(slot.dir));
              if (scheduledAttempt) finishWorktreeFiles.push(await beginTurnFiles(session.id, uuidv4(), slot.dir, scheduledAttempt));
            }
          }
          if (teamCheck && (wtBatch.failures.length || wtBatch.slots.size !== recipients.length ||
              [...wtBatch.slots.values()].some(slot => slot.baseCommit !== teamCheck!.head)))
            throw Error('未能在同一基准上为所有成员创建独立工作树，已停止分工。');
          for (const f of wtBatch.failures) {
            sse({ type: 'group_note', text: `${displayNameOf(f.agentId)} 的隔离检出创建失败（${f.reason}），退回共享目录` });
          }
          if (recovered?.size) {
            sse({ type: 'group_note', text: `本轮继续使用 ${recovered.size} 个已有隔离工作树。` });
          } else if (wtBatch.hadLeftovers) {
            sse({ type: 'group_note', text: `上次保留的隔离检出还在 ${wtBatch.root}（本轮用新检出，旧目录原样不动）` });
          }
          const made = wtBatch.slots.size;
          if (made > 0) {
            const ending = reviewWorktrees === true || backgroundTurn === true ? '如有改动，可在聊天里审查' : '结束后逐个汇合';
            sse({ type: 'group_note', text: `已开启并行隔离：${made} 位成员各在独立检出中执行，${ending}` });
          }
        }
      } else if (teamCheck?.head) {
        throw Error('未取得独立工作树，已停止分工。');
      } else if (!teamCheck && worktree === false && isParallelMode && members.length > 1 && session.cwd) {
        // 用户明确关了隔离却要并行写目录：如实提醒一句（不是错误——
        // 用户可能就是要对比式问答，多数成员并不会写文件）
        sse({ type: 'group_note', text: '并行隔离已关闭：并行成员将在同一目录执行，写文件时可能互相覆盖' });
      }

      // 成员完成标记：汇合时只处理真的跑完编排的成员（中止/失败的不汇合——
      // 半途而废的改动也可能是有用的，但它没有走完编排，由用户自己在检出里看）
      if (teamRound && !backgroundTurn && !revision && !workerItem && !req.header(PROJECT_TASK_RUN_HEADER)) {
        recovery = startTeamRecovery(session, userMessageId, reviewRoundId, effectiveMode === 'supervisor' ? 'supervisor' : 'leader',
          { model, cwd, reasoningEffort, scenarioId, controllerAgentId, worktree, reviewWorktrees, teamCheck,
            permissionMode:turnPermission, deadline:Number.isFinite(turnDeadline) ? turnDeadline : undefined,
            knowledgePicks:req.body.knowledgePicks }, wtBatch, resuming);
        if (resuming) routingNotes.push('从已保存的分工继续，沿用已完成的交付和本轮预算。');
      }
      if (schedule) {
        if (ordinaryGroup && !isReview && !backgroundTurn && !resuming && !req.header(PROJECT_TASK_RUN_HEADER)) {
          schedule.connect(session.id, action => {
            // A changed plan must not be resurrected by an old recovery ticket.
            recovery?.discard();
            const stopped = action.action === 'stop' && schedule?.step(action.taskId);
            if (stopped) progress(stopped);
            const messageId = uuidv4();
            if (action.action === 'steer') {
              const createdAt = new Date().toISOString();
              db.createMessage({ id: messageId, session_id: session.id, role: 'user', content: action.text,
                model: null, author_agent_id: null, created_at: createdAt, tool_calls: null });
              sse({ type: 'group_user', messageId, text: action.text, createdAt });
              return;
            }
            const text = '已请求停止此项，其他独立任务继续。';
            db.createMessage({id:messageId,session_id:session.id,role:'assistant',content:text,author_agent_id:null,
              model:null,created_at:new Date().toISOString(),tool_calls:null,
              blocks:JSON.stringify([{id:messageId,type:'note',text,level:'info',speaker:'clab'}])});
            sse({type:'group_note',messageId,text,speaker:'clab'});
          }, available => sse({ type: 'group_guidance', roundId: available ? reviewRoundId : null }));
        }
      }
      const recordBlockedMember = async (id: string, phase: 'mention' | 'work') => {
        if (ac.signal.aborted) return true;
        const agent = registry.get(id);
        const status = agent?.status;
        const permissionError = agent && registry.modeError(id, workPermission);
        // 探测超时只说明状态未知。点名和群协调人走真实调用，由 Agent 返回结果。
        const reason = permissionError ? permissionError
          : status?.availability === 'ready' || status?.availability === 'unknown' ? undefined
            : status?.statusSummary || status?.message || '成员尚未就绪。';
        if (!reason) return false;
        await turn.skipAgent(id, phase, `${displayNameOf(id)} 已跳过。\n${reason}`);
        if (!permissionError && agent && id === ownerAgent && !backgroundTurn) emitConnectionCheck(agent);
        return true;
      };
      // A solo reply has no later planning step. Only the running client may
      // accept a steer. Normal queued messages belong to the next round.
      const runReply = async (id: string, prompt: string, phase: 'work' | 'mention') => {
        if (!soloGuide || !schedule) return runAgentWithEnvelope(id, prompt, phase);
        await runAgentWithEnvelope(id, prompt, phase, undefined, undefined, undefined, GroupSchedule.soloReply);
        await schedule.pendingSteering;
      };
      try {
        if (directed) {
          await Promise.all(directRecipients.map(async id => {
            if (await recordBlockedMember(id, 'mention')) return;
            await runReply(id, messageForOrchestration, 'mention');
          }));
        } else if (directReply) {
          const id = responder;
          const guidance = decision.followUp === 'capability'
            ? '这次只是在询问能力。结合当前权限、工具和可见材料，简短说明自己能查什么、还缺什么。不要开始执行，不替其他成员承诺。'
            : decision.followUp === 'lookup'
              ? '承接群聊中的问题，在本轮权限和用户指定范围内实际查证。优先核对原始材料，列明实际查到的来源和仍无法核实的部分。不要把其他成员的推断当作事实。'
              : decision.followUp === 'brief' ? '承接上文直接简答本次追问，不重复各成员的完整发言。' : '';
          if (!(await recordBlockedMember(id, 'work')))
            await runReply(id, guidance ? guidance + '\n\n' + messageForOrchestration : messageForOrchestration, 'work');
        } else if (invitation) {
          const id = invitation.agentId;
          if (!(await recordBlockedMember(id, 'work'))) {
            await runAgentWithEnvelope(id, messageForOrchestration, 'work');
          }
        // Research validates assigned roles and chooses its lead from eligible members.
        } else if (!isResearch && effectiveMode !== 'discussion' && ownerAgent && await recordBlockedMember(ownerAgent, 'work')) {
          if (teamRound) teamIncomplete = true;
        } else await runOrchestration(
          {
            mode: effectiveMode,
            members: executionMembers(),
            prompt: messageForOrchestration,
            hasGroupTranscript: !!snapshot?.full && messageForOrchestration.endsWith(snapshot.full),
            taskPrompt,
            teamBrief: template && blueprintContext(template.spec, template.picks),
            fixedRoles: template?.spec.roles.map((r,i) => ({ ...r, assigned: template.picks[i] || undefined })),
            teamCriteria: template && JSON.stringify({ deliverable: template.spec.deliverable, acceptance: template.spec.acceptance }),
            allowDraft: blueprintReviewPolicy(template) === 'draft'
              && orchestration !== 'supervisor' && !verifyDelegated && !backgroundTurn && !scheduledMessage && !req.header(PROJECT_TASK_RUN_HEADER),
            maxTurns: MAX_TURNS - turnsUsed,
            signal: ac.signal,
            researchProgress,
            previousStudy,
            researchRoles: researchProgress?.assignments,
            researchDelegated: isResearch && isResearchDelegated(session.id),
            saveResearchProgress: isResearch ? (progress, outcome) => saveResearchProgress(session.id, userMessageId, progress, outcome) : undefined,
            runExperiment: isResearch ? ({ cwd, mode, checkpoint }, required, saveCheckpoint) => runResearchExperiment(cwd, researchExperimentStore,
              researchProgress?.experiment, { mode, required, signal: ac.signal, checkpoint, saveCheckpoint }) : undefined,
            prepareExperimentReview: async ids => {
              const eligible = ids.filter(canWork);
              if (registry.needsProbe(eligible)) await registry.ensureProbed(eligible);
            },
            publishResearchReport: isResearch ? (id, content) => {
              const message = db.getMessage(id);
              if (message?.session_id !== session.id || message.role !== 'assistant') return false;
              const blocks: Block[] = message.blocks ? JSON.parse(message.blocks) : [];
              const text = blocks.findLast(block => block.type === 'text');
              if (text?.type === 'text') text.text = content;
              else blocks.push({ id: uuidv4(), type: 'text', text: content, state: 'done' });
              const update = () => db.updateMessage(id, { content, blocks: JSON.stringify(blocks) });
              // Removing the UI draft label does not edit the writer's actual answer.
              // A real correction must still invalidate native history through the normal trigger.
              return message.content === RESEARCH_DRAFT_PREFIX + content
                ? preserveMemberCheckpoints(session.id, userMessageId, update) : update();
            } : undefined,
            // A244：主控可指定；不合法（不在成员列表）时编排层自行回落第一个成员
            controllerAgentId:
              researchProgress?.controllerAgentId ?? ownerAgent ?? (typeof controllerAgentId === 'string' && controllerAgentId.trim()
                ? controllerAgentId.trim()
                : undefined),
          },
          {
            runAgent: runAgentWithEnvelope,
            schedule,
            teamRecovery: recovery,
            progress,
            recordTask,
            pendingHumanReview: () => { pendingHuman = true; },
            note: groupNote,
            displayName: displayNameOf,
            capabilities: id => registry.get(id)?.capabilities ?? [],
            history: id => history?.get(id),
            economyCost: id => turn.budget?.economyCost(id),
            sharedTeamWorkspace: teamRound && !!(cwd || session.cwd) && (!wtBatch || wtBatch.failures.length > 0) && turnPermission !== 'plan',
            teamIncomplete: () => { teamIncomplete = true; },
            teamDelivered: result => { if (result.messageId) delivered.add(result.messageId); },
            teamWorkspaceIssue: verifyDelivery,
            teamEvent: event => {
              teamEvents.push(event);
              const entry = recordEnvelope({
                sessionId: session.id, threadId: session.id,
                sender: { kind: 'agent', id: event.from, role: event.kind === 'review' ? 'reviewer' : 'member' },
                recipients: [event.to],
                intent: event.kind === 'review' ? event.accepted ? 'confirm' : 'reject' :
                  event.kind === 'question' ? 'propose' : event.kind === 'answer' ? 'report' : 'handoff',
                correlationId: event.kind === 'answer' ? questions.get(event.task) : userMessageId,
                payload: { team: { ...event, text: clipMessageText(event.text, 800) } },
              });
              if (event.kind === 'question') questions.set(event.task, entry.id);
            },
            canSearch: id => id === 'codex' || (registry.get(id)?.capabilities.includes('search') ?? false),
            canPlan: id => registry.canEnforce(id, 'plan'),
            canReview: id => registry.supportsIsolatedReview(id) && availableForTurn(id),
            canWork: isAiCross ? canWork :
              // A personal assistant outside the group may coordinate, but cannot pick up group work.
              teamRound ? id => members.includes(id) && availableForTurn(id) &&
                canWork(id) :
              effectiveMode === 'discussion' ? canWork : undefined,
            modelFor: reviewModels || crossModels ? id => (reviewModels ?? crossModels)?.[id] : undefined,
            retryReadOnlyWork: (isAiCross || teamRound) && workPermission === 'plan',
            skillScore: (id, task) => {
              const agent = registry.get(id);
              return agent ? scoreAgentSkills(agent.skills ?? [], teamRound ? task : message) : 0;
            },
            // 协作选人优先使用已就绪的成员。已确定的主控按与直接回复相同的规则尝试调用。
            isUsable: id => {
              if (isReview) return true;
              if (isResearch && !canWork(id)) return false;
              if (isResearch && registry.get(id)?.status.probeState === 'timeout') return false;
              return availableForTurn(id) || (id === ownerAgent && registry.get(id)?.status.availability === 'unknown');
            },
            unavailableLabel: isResearch ? id => {
              const status: Parameters<typeof researchSkipReason>[1] = registry.get(id)?.status ?? {};
              const reason = workPermission === 'plan' ? researchSkipReason(canWork(id), status)
                : status.probeState === 'timeout' || canWork(id) ? researchProbeSkipReason(status)
                : `不支持「${PERMISSION_MODE_LABEL[workPermission]}」`;
              return `${displayNameOf(id)}（${reason}）`;
            } : undefined,
          }
        );
        schedule?.close(session.id);
        if (schedule?.changed && (schedule.unapplied || schedule.snapshot().cancelled.length || (wtBatch && !checked))) {
          teamIncomplete = true;
          if (schedule.unapplied && !ac.signal.aborted) sse({type:'group_note',text:'调整要求已保存，本轮没有可继续执行的步骤。'});
        }
        if (turn.blocked && !ac.signal.aborted) {
          teamIncomplete = true;
          if (!teamRound && !isResearch) sse({ type: 'error', message: turn.blocked });
        }
        if (teamCheck && !checked && !ac.signal.aborted) {
          if (teamCheck.head) teamIncomplete = true;
          groupNote(teamIncomplete ? '分工未完成，未运行回归测试。' : '本轮为只读协作，未运行项目测试。', true);
        }
        orchestrationFinished = !ac.signal.aborted && !teamIncomplete && !pendingHuman;
        for (const [task, agent, , answer] of submissions.values()) {
          if (orchestrationFinished) saveTask(task, agent, 'done', answer);
          else saveTask(task, agent, ac.signal.aborted ? 'stopped' : teamIncomplete ? 'failed' : 'pending',
            answer, teamIncomplete ? '本轮未通过验收，请查看群聊中的记录。' : '本轮尚未完成验收。');
        }
        if (teamRound && !ac.signal.aborted && !teamIncomplete) recovery?.finish();
        if (teamRound && !ac.signal.aborted) {
          try { recordTeamLearning(session.id, userMessageId, intentText, teamEvents, orchestrationFinished); }
          catch { routingNotes.push('本轮未能保存团队经验。'); }
        }
        // S1：一轮编排的收口信封（含中止状态，便于回放时还原真实结局）
        recordEnvelope({
          sessionId: session.id,
          threadId: session.id,
          sender: { kind: 'system', id: 'orchestrator', role: 'orchestrator' },
          recipients: 'group',
          intent: orchestrationFinished ? 'done' : 'escalate',
          payload: { mode: directed ? 'mention' : effectiveMode, members, aborted: ac.signal.aborted, teamIncomplete, pendingHuman, turnsUsed, budget: MAX_TURNS },
        });
        // S2：把本轮蒸馏进任务黑板（无新增信息时不产生新版本）
        try {
          const state = trackTask && !teamIncomplete && !pendingHuman && !ac.signal.aborted ? updateBlackboard(session.id, {
            userMessage: schedule?.direction ? schedule.direction + '\n原始要求\n' + intentText : intentText,
            continueTask,
            reports: boardReports.filter(report => !outputs.has(report) || delivered.has(outputs.get(report)!)),
          }) : null;
          if (state) {
            // S5：停滞信号（连续 ≥2 轮有成员执行但无任何增量）→ 升级给用户
            if (state.stall_count >= 2) {
              recordEnvelope({
                sessionId: session.id,
                threadId: session.id,
                sender: { kind: 'system', id: 'orchestrator', role: 'orchestrator' },
                recipients: 'group',
                intent: 'escalate',
                payload: {
                  reason: `检测到停滞：连续 ${state.stall_count} 轮无进展`,
                  progress: state.progress,
                },
              });
              sse({
                type: 'group_note',
                text: `检测到停滞：连续 ${state.stall_count} 轮没有新进展。建议换成员、调整分工，或手动介入。`,
              });
            }
          }
        } catch (e: any) {
          console.warn('[GroupChat] 黑板更新失败（不影响本轮）:', e?.message ?? e);
        }
        // S5/P2：收口检查点（放在黑板更新之后：快照里带本轮产出的黑板版本）
        writeRunCheckpoint(session.id, {
          label: 'done',
          phase: 'done',
          status: ac.signal.aborted ? 'aborted' : teamIncomplete || pendingHuman ? 'error' : 'ok',
          state: { turnsUsed, budget: MAX_TURNS, mode: effectiveMode, schedule:schedule?.snapshot() },
        });
      } finally {
        // A244 清理规则（反转后）：只有 merged / clean 的槽位被清（在
        // mergeWorktree 内部完成）；failed / conflict 进 keep——分支与检出
        // 原样保留。中止 / 异常路径一个槽位都不删。
        if (wtBatch) {
          if (releaseWorkspace.length) {
            sse({ type: 'group_note', text: '工作树已保留。如有代码改动，可在聊天中的「审查代码改动」查看。' });
          } else if (orchestrationFinished) {
            // 串行汇合：并发 merge 会互相踩主区的 index
            const keep = new Set<string>();
            for (const [agentId, slot] of wtBatch.slots) {
              const outcome = await mergeWorktree(wtBatch, slot, displayNameOf(agentId));
              switch (outcome.kind) {
                case 'merged':
                  sse({
                    type: 'group_note',
                    text: `已汇合 ${displayNameOf(agentId)} 的改动（${outcome.files} 个文件）`,
                  });
                  break;
                case 'clean':
                  sse({ type: 'group_note', text: `${displayNameOf(agentId)} 没有文件改动` });
                  break;
                case 'conflict':
                  // 冲突现场保留：分支与检出都留着，用户自己去解
                  keep.add(agentId);
                  sse({
                    type: 'group_note',
                    text:
                      `${displayNameOf(agentId)} 的改动与主工作区冲突：${outcome.files.join('、')}。` +
                      `已停止自动汇合，改动保留在分支 ${outcome.branch}（检出：${outcome.dir}），解完后自行合并或删除`,
                  });
                  break;
                case 'failed':
                  // A244：失败也保留。以前这里不进 keep，cleanupWorktrees 会把
                  // 分支与检出连成果一起删掉（提交身份缺失 / 钩子拒绝 / 主区脏
                  // 都会走到这里）。现在原样留下并告诉用户在哪。
                  keep.add(agentId);
                  sse({
                    type: 'group_note',
                    text: `汇合 ${displayNameOf(agentId)} 的改动失败：${outcome.reason}。` +
                      `改动已原样保留——分支 ${slot.branch}，检出 ${slot.dir}；可自行取回或删除`,
                  });
                  break;
              }
            }
            await cleanupWorktrees(wtBatch, keep);
            if (teamRound && !backgroundTurn) forgetCleanedWorktrees(wtBatch, reviewRoundId, keep);
          } else {
            // A244：被中止 / 编排抛异常——以前这里把所有检出连成果一起清掉。
            // 现在一个都不删：现场原样保留，note 告诉用户去哪找。
            if (wtBatch.slots.size > 0) {
              sse({
                type: 'group_note',
                text: `${ac.signal.aborted ? '本轮已中止' : teamIncomplete ? '部分任务未完成或未通过验收' : pendingHuman ? '草稿待人工复核' : '编排异常中断'}：${wtBatch.slots.size} 个隔离检出与分支未合并、未删除，` +
                  `原样保留在 ${wtBatch.root}，可自行取回或清理`,
              });
            }
          }
        }
      }
      researchCompleted = isResearch && !ac.signal.aborted && !researchProgress?.experimentRequest;
    } catch (err: any) {
      orchestrationFinished = false;
      if (teamRound) teamIncomplete = true;
      console.error(`[GroupChat] 编排失败:`, err);
      if (teamCheck && !checked && !ac.signal.aborted) groupNote('协作中止，未完成回归测试。' + (err?.message || ''), true);
      sse({ type: 'error', message: err?.message || '编排失败' });
    }

    console.log(`[GroupChat] 请求完成 ✓ (${orchestration})`);
    await finishGroupFiles?.().catch(() => {});
    finishGroupFiles = undefined;
    await Promise.allSettled(finishWorktreeFiles.splice(0).map(finish => finish()));
    endGroupResponse();
  } finally {
    schedule?.close(session.id);
    groupSuggestions?.dispose();
    for (const release of releaseWorkspace) release();
    await finishGroupFiles?.().catch(() => {});
    await Promise.allSettled(finishWorktreeFiles.map(finish => finish()));
    finishGroupTurnTiming(reviewRoundId, routingNotes);
    // A244：互斥锁只在真正结束时释放（探测期间离开、500、编排异常全都会经过）
    groupChatBusy.delete(session.id);
    followups.finish(session.id, ac.signal.aborted ? 'aborted' : groupOutcome.result().error ? 'error' : 'ok');
    if (isResearch) finishResearch(session.id, false);
  }
}));

/**
 * 工作流示例脚本（给设置/编辑器里的「填入示例」用）。
 * 单独一个端点而不是写死在前端：示例要和服务端原语的真实签名一起演进。
 */
app.get("/api/workflow/template", (_req, res) => {
  res.json({ template: WORKFLOW_TEMPLATE });
});

const workflowRuns = new WorkflowRuns(db.default);
app.get('/api/workflow/runs', workflowLocalOnly, (req, res) => {
  const session = typeof req.query.sessionId === 'string' && db.getSession(req.query.sessionId);
  if (!session || session.kind !== 'group' || session.archived_at) return res.sendStatus(404);
  if (req.query.runId === undefined) return res.json({ runs: workflowRuns.list(session.id) });
  const detail = typeof req.query.runId === 'string' && workflowRuns.detail(session.id, req.query.runId);
  if (!detail) return res.sendStatus(404);
  res.json(detail);
});

/**
 * 动态工作流端点（A41）。
 *
 * 与 /api/group-chat 的分工：那个端点把用户的一句话交给**固定五种编排模式**之一；
 * 这个端点把一段用户/主 agent 写的脚本（TypeScript）在沙箱里跑起来，
 * 脚本自己决定怎么组合 assign / broadcast / relay / debate。
 *
 * 复用的是同一套「一棒发言」（server/turn-runner.ts），所以脚本里每一次
 * 工具调用都会以正常的 Agent 气泡出现在会话里，断线重放、落库、A39 沉淀
 * 全部照旧 —— 工作流不是另一条暗道。
 *
 * 协议：不发明新帧。`ctx.note()` → group_note；最终结论 → group_note；
 * 失败 → error；结束 → done。前端零改动即可显示。
 */
app.post("/api/workflow/run", workflowLocalOnly, withWorkspaceWork(async (req, res, ac, liveApproval) => {
  const {
    sessionId,
    source: requestedSource,
    recovery,
    agentIds = [],
    model,
    cwd,
    // A62：同群聊 —— 工作流的每一棒都真的把档位传给对应成员
    reasoningEffort,
    permissionMode,
    scenarioId,
  } = req.body ?? {};

  // A244：与群聊同口径——成员去重（重复 id 会让同一 Agent 并发跑两次）
  const members: string[] = [...new Set(
    (Array.isArray(agentIds) ? agentIds : []).filter((v: unknown): v is string => typeof v === 'string')
  )];

  if (!sessionId) {
    return res.status(400).json({ error: "工作流必须挂在既有群会话上（缺 sessionId）" });
  }
  if (members.length === 0) {
    return res.status(400).json({ error: "工作流至少需要一个成员" });
  }
  if (recovery === undefined && (typeof requestedSource !== 'string' || !requestedSource.trim())) {
    return res.status(400).json({ error: "工作流脚本不能为空" });
  }

  const session = db.getSession(sessionId);
  if (!session) {
    return res.status(404).json({ error: "会话不存在，请先建群再跑工作流" });
  }
  if (session.archived_at) return res.status(409).json({ error: '请先取消归档，再运行工作流' });
  if (permissionMode != null && !isPermissionMode(permissionMode)) return res.status(400).json({ error: '权限模式不合法' });
  if (permissionChanged(permissionMode, session)) {
    return res.status(409).json({ error: '会话权限已变更，请刷新并核对后重新运行工作流。' });
  }
  if (session.kind !== 'group' || isSessionWorkActive(session.id, true) || isProjectTaskSessionReserved(session.id) ||
      groupChatBusy.has(session.id) || researchQueueReserved(session.id) || !mayEnterScheduleSession(session.id, undefined)) {
    return res.status(409).json({ error: '请在空闲群会话中执行工作流。' });
  }
  let savedMembers: unknown;
  try { savedMembers = JSON.parse(session.agent_ids ?? '[]'); } catch { savedMembers = []; }
  if (!Array.isArray(savedMembers) || members.some(id => !savedMembers.includes(id))) {
    return res.status(409).json({ error: '成员已变化，请刷新群会话。' });
  }
  const binding = {
    members, cwd: cwd || session.cwd || process.cwd(), model: model || session.model || undefined,
    reasoningEffort: reasoningEffort || session.reasoning_effort || undefined,
    permissionMode: isPermissionMode(session.permission_mode) ? session.permission_mode : undefined,
    scenarioId: session.scenario_id || scenarioId || undefined,
  };
  let workflow;
  try {
    workflow = workflowRuns.start({ sessionId, source: requestedSource, recovery, binding });
  } catch (error) {
    return res.status(409).json({ error: (error as Error).message });
  }
  const { source, id: roundId } = workflow;
  db.sessionChanges.record(session.id, clientSource(req), 'workflow');

  // Include gaps between steps and the initial probe, when there is no live run yet.
  groupChatBusy.add(session.id);
  try {
    // P1：同群聊 —— 探测放在 SSE 头之后，前端先拿到反馈再等状态。
    const needsProbe = registry.needsProbe(members);

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    startSseHeartbeat(res);

    const sse = (payload: Record<string, unknown>) => {
      if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };


    // 触发词写明了这是工作流：A39 沉淀时能区分「一句话」和「一整段流程」
    const triggerPrompt = `[工作流] ${String(source).slice(0, 200)}`;
    const startedAt = Date.now();

    const turn = createTurnRunner({
      session,
      model: binding.model,
      roundId,
      enforceTeamLimits: true,
      cwd: cwd || session.cwd || undefined,
      reasoningEffort: binding.reasoningEffort,
      permissionMode: binding.permissionMode,
      liveApproval,
      scenarioId: binding.scenarioId,
      triggerPrompt,
      signal: ac.signal,
      // A122：工作流与群聊同一个停止入口
      abortTurn: () => {
        if (!ac.signal.aborted) ac.abort();
      },
      emitBlocks: events => {
        for (const e of events) {
          try {
            if (!res.destroyed && !res.writableEnded) res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
          } catch {
            // 断开也跑完：事件在 runHub 里等重连
          }
        }
      },
      emitFrame: sse,
    });

    sse({ type: 'group_init', sessionId: session.id, orchestration: 'workflow', members, userMessageId: null });
    if (needsProbe) {
      sse({ type: 'group_stage', stage: 'checking' });
      await registry.ensureProbed(members);
      if (!ac.signal.aborted) sse({ type: 'group_stage', stage: 'preparing' });
      if (ac.signal.aborted) {
        console.log('[Workflow] 探测期间客户端离开，跳过本轮');
        return res.end();
      }
    }
    sse({ type: 'group_note', text: recovery ? '从断点恢复工作流，复用已完成的结果。' : '工作流开始执行' });

    if (!recovery || !db.default.prepare("UPDATE group_turn_timing SET ended=NULL,status='running' WHERE id=? AND session_id=?")
      .run(roundId, session.id).changes) startGroupTurnTiming(session.id, roundId, startedAt);
    try {
      const outcome = await workflow.execute({
        runAgent: (id, prompt, phase, round, delivery) =>
          turn.runAgent(id, prompt, phase, round, undefined, undefined, delivery),
        members,
        memorySearch: (query, limit) =>
          searchMemory(query, limit).map(h => ({ key: h.key, title: h.title, snippet: h.snippet })),
        note: text => sse({ type: 'group_note', text }),
      }, ac.signal);

      if (outcome.ok) {
        const brief = outcome.steps.map(s => `${s.name}(${s.args})`).slice(0, 8).join(' → ') || '（没有调用任何原语）';
        const summary = [
          `工作流完成，用时 ${(outcome.durationMs / 1000).toFixed(1)}s`,
          `调用链：${brief}`,
          outcome.output !== null && outcome.output !== undefined
            ? `返回值：${JSON.stringify(outcome.output).slice(0, 300)}`
            : '',
          outcome.logs.length ? `日志：${outcome.logs.slice(0, 5).join('；')}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        sse({ type: 'group_note', text: summary });
      } else {
        sse({ type: 'error', message: outcome.error ?? '工作流失败' });
      }
    } catch (err: any) {
      console.error('[Workflow] 运行失败:', err);
      sse({ type: 'error', message: err?.message || '工作流运行失败' });
    } finally {
      finishGroupTurnTiming(roundId);
    }

    sse({ type: 'done' });
    console.log('[Workflow] 请求完成 ✓');
    res.end();
  } finally {
    ac.abort();
    groupChatBusy.delete(session.id);
    workflow.close();
  }
}));

// ============= 生图 API（P4-4） =============
// F0-02②：三条生图路由已原样迁 server/routes/image.ts（行为零改动），
// 注册位置与拆分前一致（先于静态资源与验证闭环）。
}
