import { notifyRunsChanged, notifyTurnFinished } from './useBackgroundTasks';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { v4 as uuidv4 } from 'uuid';
import { Message, type MessageDelivery, OrchestrationMode, type PermissionMode } from '../types';
import { waitForSessionPermission } from '../lib/session-permissions';
import { parseOrchestrationMode } from '../../shared/orchestration';
import { groupReplyOptions, type GroupReplyTarget } from '../../shared/group-addressing';
import type { TurnEdit } from '../../shared/failed-turn';
import type { GroupProgressEvent } from '../../shared/group-progress';
import type { AssistantTeamStart } from '../../shared/assistant-team';
import type { WorkflowRecovery } from '../../shared/workflow-runs';
import { groupWorktreeState } from '../sessionFlags';
import { signalMember } from '../groupMotion';
// A132：与单聊共用同一个待授权队列与唯一答复出口
import { push as pushPermission, markSessionEnded } from '../permissions/permissionStore';
import {
  applyRunEvent,
  textOfBlocks,
  thinkingOfBlocks,
  toolCallsOfBlocks,
  type Block,
  type KbCitationRef,
  type RunEvent,
} from '../../shared/blocks';
import { api } from '../api';
// F0-02②：SSE 分帧/解析与单聊共用一份，不再各写一遍。
import { readSseStream } from '../lib/sse-parse';

/**
 * 群聊消息流 hook。
 *
 * 与 `useChat` 的分工：那个服务一对一（单 Agent、单气泡、可续接上下文）；
 * 这个服务群聊（多 Agent、每个 turn 一个独立气泡、按编排模式调度）。
 *
 * ## 事件契约（E1 之后）
 *
 *   group_init  { sessionId, orchestration, members, userMessageId }
 *   run_start   { runId, messageId, agentId, model, phase?, round? }
 *   block_open / block_delta / block_patch / block_close / snapshot
 *   turn_done   { agentId, messageId, runId, duration?, cost?, tokens? }
 *   group_note  { text }
 *   group_review { agentId }
 *   group_progress  { roundId, mode, taskId, agentId, name, task, status, detail? }
 *   done        { suggestionRunId? }
 *
 * 每一棒（turn）是一个独立的 run：broadcast 模式下多路并发时，
 * 靠 runId 把事件分流到各自的气泡，不再用 agentId 猜「当前在说哪个」——
 * dispatch 模式下同一个 Agent 会先后有 路由/执行/汇总 三棒，
 * 按 agentId 归位必然把汇总写进已经结束的执行气泡。
 *
 * ## A41 之后：工作流复用同一条流
 *
 * 动态工作流（/api/workflow/run）吐的是**同一套事件**，所以
 * `runWorkflowScript` 与 `sendGroupMessage` 共用下面的
 * `createEventStreamSession`：块累积逻辑只有一份（还在 shared/blocks.ts
 * 的 applyRunEvent），两处调用方各自持有一个独立的 run 状态表。
 * 如果将来加第三种「往会话里灌事件」的入口，也应该复用它而不是再抄一遍。
 */

export interface GroupProgressState {
  roundId: string;
  mode: string;
  assignments?: boolean;
  status: 'running' | 'done' | 'partial' | 'failed' | 'stopped' | 'pending' | 'interrupted';
  steps: GroupProgressEvent[];
  total: number;
  completed: number;
  members: number;
}

type GroupActivity = { stop?: () => void; progress?: GroupProgressState; guideRound?: string; workflow?: boolean;
  startup?: { stage: 'checking' | 'preparing'; startedAt: number } };
const idle: GroupActivity = {};
const activities = new Map<string, GroupActivity>();
let runningGroups: string[] = [];
export function useRunningGroups() {
  return useSyncExternalStore(subscribe, () => runningGroups);
}
const listeners = new Set<() => void>();
const storageKey = (id: string) => 'clab:group-progress:1:' + id;
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

// The SSE stream belongs to the originating session even when ChatPage switches
// sessions or temporarily unmounts. Only statistics survive a browser reload.
function activity(id: string | null): GroupActivity {
  if (!id) return idle;
  const existing = activities.get(id);
  if (existing) return existing;
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey(id)) || 'null');
    if (!saved) return idle;
    const { total, completed, members, status } = saved;
    if (![total, completed, members].every(n => Number.isInteger(n) && n >= 0 && n <= 128) ||
        !total || completed > total || members > total) return idle;
    const restored: GroupActivity = { progress: {
      mode: '', roundId: 'restored-' + id, steps: [], total, completed, members, assignments: saved.assignments === true,
      status: ['done', 'partial', 'failed', 'stopped', 'pending'].includes(status) ? status : 'interrupted',
    } };
    activities.set(id, restored);
    return restored;
  } catch { return idle; }
}

function publish(id: string, next: GroupActivity) {
  if (!!next.stop !== !!activities.get(id)?.stop) {
    runningGroups = next.stop ? [...runningGroups, id] : runningGroups.filter(key => key !== id);
  }
  activities.delete(id);
  if (next.stop || next.progress) activities.set(id, next);
  // Keep recent details in memory only, and never evict a live stop handle.
  if (activities.size > 24) {
    for (const [key, item] of activities) {
      if (!item.stop && key !== id) activities.delete(key);
      if (activities.size <= 24) break;
    }
  }
  try {
    if (next.progress) {
      const { status, total, completed, members, assignments } = next.progress;
      sessionStorage.setItem(storageKey(id), JSON.stringify({ status, total, completed, members, ...(assignments && { assignments }) }));
    } else sessionStorage.removeItem(storageKey(id));
  } catch { /* A blocked storage area must not interrupt the stream. */ }
  for (const notify of listeners) notify();
}

function progressText(input: unknown, limit: number) {
  if (typeof input !== 'string' || input.length > 8192) return '';
  // Treat progress as plain labels and short contributions. Never use a raw
  // run transcript, planner payload, thinking block or tool call as a fallback.
  if (/[{}]|CLAB_TEAM|["'](?:assignments|agentId|tool_calls|subtask|recipients)["']\s*:|<\s*\/?(?:think|reasoning|analysis)\b|(?:api[-_ ]?key|password|token|secret|密钥|密码)\s*[:=]|Bearer\s+\S+|sk-[\w-]{8,}/i.test(input)) return '';
  const text = input.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function appendProgress(previous: GroupProgressState | undefined, event: GroupProgressEvent): GroupProgressState | undefined {
  if (![event.roundId, event.taskId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 160)
    || typeof event.agentId !== 'string' || event.agentId.length > 160
    || !['waiting', 'running', 'done', 'failed', 'stopped', 'pending'].includes(event.status)
    || (previous && event.roundId !== previous.roundId)) return previous;
  const steps = previous?.steps.slice() ?? [];
  const index = steps.findIndex(item => item.taskId === event.taskId);
  if (index < 0 && steps.length >= 128) return previous;
  const old = steps[index];
  const sameMember = old?.agentId === event.agentId ? old : undefined;
  const next: GroupProgressEvent = {
    type: 'group_progress', taskId: event.taskId, roundId: event.roundId, agentId: event.agentId,
    name: progressText(event.name, 60) || sameMember?.name || '',
    task: progressText(event.task, 180) || old?.task || '',
    mode: progressText(event.mode, 40) || old?.mode || '',
    status: event.status,
    detail: progressText(event.detail, 500) || undefined,
    canCancel: event.canCancel === true,
    canSteer: event.canSteer === true,
  };
  if (event.superseded) {
    if (index >= 0) steps.splice(index,1);
  } else if (index < 0) steps.push(next);
  else steps[index] = next;
  return {
    roundId: event.roundId, mode: next.mode || previous?.mode || '', steps, status: 'running',
    assignments: event.teamRound ?? (next.mode === '分工完成' || next.mode === '分工与验收'),
    total: steps.length, completed: steps.filter(item => item.status === 'done').length,
    members: new Set(steps.map(step => step.agentId).filter(Boolean)).size,
  };
}

interface RunState {
  outcome?: 'ok' | 'aborted' | 'error';
  providerReceipt?: Message['providerReceipt'];
  runId: string;
  startedAt: Date;
  messageId: string;
  agentId: string;
  phase?: string;
  assistantName?: string;
  blocks: Block[];
  streaming: boolean;
  error?: string;
  /** 失败分类（服务端盖章；'auth' → 错误卡渲染「去登录 / 重新探测」） */
  errorKind?: string;
  /** 用户明确要求检索的回合，记录实际提供给助手的片段。 */
  kbRefs?: KbCitationRef[];
}

interface UseGroupChatOptions {
  currentSessionId: string | null;
  agentIds: string[];
  orchestration: OrchestrationMode;
  permissionMode?: PermissionMode;
  title?: string;
  /** 追加或合并一条消息到当前会话（按 id 匹配，命中则合并字段） */
  upsertMessage: (message: Message, beforeId?: string) => void;
  onInviteSync?: (sessionId: string, members: string[], mode: OrchestrationMode) => void;
  onDelivery?: (event: MessageDelivery) => void;
}

/**
 * 一次 SSE 会话的完整状态机：run 表、帧解析、块累积、落消息、断线重连。
 *
 * 抽成独立工厂函数（而不是留在 sendGroupMessage 闭包里）就是为了让
 * 工作流复用 —— 群聊与工作流的差异只在「请求发到哪个端点」。
 */
function createEventStreamSession(opts: {
  controlId?: string;
  upsertMessage: (message: Message, beforeId?: string) => void;
  currentSessionId: string | null;
  onInviteAccepted?: (sessionId: string, members: string[], mode: OrchestrationMode, userMessageId: string) => void;
  onGroupInit?: (sessionId: string, userMessageId: string, knowledgePicksAccepted: boolean) => void;
}) {
  const { upsertMessage } = opts;

  /** runId → 本轮状态 */
  const runs = new Map<string, RunState>();
  /** messageId → runId（turn_done 只带 messageId） */
  const runByMessage = new Map<string, string>();
  const lastSeq = new Map<string, number>();
  const dirty = new Set<string>();
  /**
   * A122：本端的停止把手。
   *
   * `stopped` 与「网络断了」必须区分开 —— 两者在 catch 里都是同一个读流异常，
   * 不区分就会在用户按下停止后立刻自动重连回去（等于停止无效）。
   */
  const controller = new AbortController();
  const controlId = opts.controlId ?? uuidv4();
  let stopped = false;
  let progress: GroupProgressState | undefined;
  let receivedDone = false;
  let awaitingReview = false;
  let suggestionRunId: string | undefined;
  let failed = false;
  const sessionId = opts.currentSessionId;
  let rafId: number | null = null;
  /**
   * rAF 兜底定时器，与 useChat 同一套道理：Electron 的
   * backgroundThrottling 默认开启，窗口被遮挡/最小化时 rAF 不触发，
   * 而 rafId 一旦非空就再不排新帧 —— 多 Agent 的 delta 会一起闷在
   * 内存里，直到切回窗口才整块跳出来（2026-10-19 用户实测的形态）。
   */
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const pushMessage = (r: RunState, beforeId?: string) => {
    upsertMessage({
      id: r.messageId,
      role: 'assistant',
      agentId: r.agentId,
      groupPhase: r.phase,
      assistantName: r.assistantName,
      timestamp: r.startedAt,
      isStreaming: r.streaming,
      blocks: [...r.blocks],
      ...(r.providerReceipt && { providerReceipt: r.providerReceipt }),
      // 兼容字段：列表预览、导出、旧组件仍读
      content: textOfBlocks(r.blocks),
      toolCalls: toolCallsOfBlocks(r.blocks),
      thinking: thinkingOfBlocks(r.blocks) || undefined,
      error: r.error,
      errorKind: r.errorKind,
      kbRefs: r.kbRefs,
    }, beforeId);
  };

  /** 按帧合并：一次 rAF 内多个 Agent 的 delta 只提交一轮 */
  const flush = () => {
    rafId = null;
    if (fallbackTimer != null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    for (const messageId of dirty) {
      const runId = runByMessage.get(messageId);
      const r = runId ? runs.get(runId) : undefined;
      if (r) pushMessage(r);
    }
    dirty.clear();
  };

  const schedule = (messageId: string) => {
    dirty.add(messageId);
    // rAF 与 setTimeout 双路，谁先到只提交一次，另一条被 flush 开头取消。
    // 最迟 120ms 必达 React 状态，不依赖窗口是否可见。
    if (rafId == null) rafId = requestAnimationFrame(flush);
    if (fallbackTimer == null) fallbackTimer = setTimeout(flush, 120);
  };

  const openRun = (data: any) => {
    const runId: string = data.runId;
    if (!runId) return;
    const existing = runs.get(runId);
    if (existing) return;
    // Only a stage with an explicit upstream input represents a handoff.
    // In particular, two broadcast responses can complete in any order.
    if (sessionId && data.agentId && ['relay', 'summary', 'converge'].includes(data.phase)) {
      const earlier = [...runs.values()];
      const sources = data.phase === 'relay' ? earlier.slice(-1) : earlier;
      const delivered = sources.filter(run => run.outcome === 'ok' && !run.streaming && !run.error &&
        (data.phase !== 'relay' || run.phase === 'relay'));
      if (delivered.length) signalMember(sessionId, data.agentId, delivered.map(run => run.agentId));
    }
    const r: RunState = {
      runId,
      // One clock per speaker turn. Deltas, snapshots and replayed starts must not reset it.
      startedAt: new Date(),
      messageId: data.messageId || uuidv4(),
      agentId: data.agentId || 'assistant',
      phase: data.phase,
      assistantName: typeof data.assistantName === 'string' ? data.assistantName : undefined,
      blocks: [],
      streaming: true,
    };
    runs.set(runId, r);
    runByMessage.set(r.messageId, runId);
    // 先落一个空气泡：用户能立刻看到「谁开始说话了」
    pushMessage(r, data.beforeMessageId);
  };

  const handleEvent = (data: any) => {
    if (stopped) return;
    switch (data.type) {
      case 'group_guidance': {
        if (!sessionId) break;
        const current = activities.get(sessionId);
        if (current?.stop === stop) publish(sessionId, { ...current, guideRound: data.roundId || undefined });
        break;
      }
      case 'group_review': {
        const worker = [...runs.values()].at(-1);
        if (sessionId && data.agentId && worker?.phase === 'work' &&
            worker.outcome === 'ok' && !worker.streaming && !worker.error) {
          signalMember(sessionId, data.agentId, [worker.agentId]);
        }
        break;
      }
      case 'group_stage': {
        if (!sessionId || (data.stage !== 'checking' && data.stage !== 'preparing')) break;
        const current = activities.get(sessionId);
        if (current?.stop === stop && current.startup) {
          publish(sessionId, { ...current, startup: { ...current.startup, stage: data.stage } });
        }
        break;
      }
      case 'group_progress': {
        if (!sessionId || (data.sessionId && data.sessionId !== sessionId) || activities.get(sessionId)?.stop !== stop) break;
        const next = appendProgress(progress, data);
        if (next && next !== progress) {
          progress = next;
          publish(sessionId, { ...activities.get(sessionId), stop, progress, startup: undefined });
        }
        break;
      }
      case 'group_init':
        if (data.sessionId === opts.currentSessionId && typeof data.userMessageId === 'string') {
          opts.onGroupInit?.(data.sessionId, data.userMessageId, data.knowledgePicksAccepted === true);
        }
        // 普通回合的模式只描述本次请求，不能用响应覆盖用户刚改过的群设置。
        if (data.invited && data.sessionId === opts.currentSessionId && Array.isArray(data.members)) {
          const mode = parseOrchestrationMode(data.orchestration);
          if (mode) opts.onInviteAccepted?.(data.sessionId, data.members, mode, data.userMessageId);
        }
        break;

      case 'run_start':
        notifyRunsChanged();
        if (sessionId && activities.get(sessionId)?.stop === stop && activities.get(sessionId)?.startup) {
          publish(sessionId, { ...activities.get(sessionId), stop, progress, startup: undefined });
        }
        if (typeof data.seq === 'number') lastSeq.set(data.runId, data.seq);
        openRun(data);
        break;

      case 'kb_refs': {
        // A175：知识库引用挂在气泡上，不进 blocks（不影响折叠/快照）
        if (typeof data.seq === 'number' && data.runId) lastSeq.set(data.runId, data.seq);
        const r = runs.get(data.runId);
        if (!r) break;
        r.kbRefs = Array.isArray(data.citations) ? data.citations : [];
        schedule(r.messageId);
        break;
      }

      case 'block_open':
      case 'block_delta':
      case 'block_patch':
      case 'block_close':
      case 'snapshot': {
        if (typeof data.seq === 'number' && data.runId) lastSeq.set(data.runId, data.seq);
        const r = runs.get(data.runId);
        if (!r) break;
        if (applyRunEvent(r.blocks, data as RunEvent)) schedule(r.messageId);
        break;
      }

      case 'run_end': {
        notifyRunsChanged();
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('clab:agent-runtime-settled'));
        if (typeof data.seq === 'number') lastSeq.set(data.runId, data.seq);
        const r = runs.get(data.runId);
        if (r) r.outcome = data.status;
        if (r && data.providerReceipt) {
          r.providerReceipt = data.providerReceipt;
          schedule(r.messageId);
        }
        break;
      }
      case 'turn_done': {
        const runId = data.runId || runByMessage.get(data.messageId);
        const r = runId ? runs.get(runId) : undefined;
        if (!r) break;
        r.streaming = false;
        if (data.providerReceipt) r.providerReceipt = data.providerReceipt;
        // 用量随 turn_done 下发；没有就是没有，不写 0 冒充「免费」
        pushMessage(r);
        upsertMessage({
          id: r.messageId,
          role: 'assistant',
          content: textOfBlocks(r.blocks),
          timestamp: r.startedAt,
          isStreaming: false,
          deliveredAt: r.outcome === 'ok' && !r.error ? Date.now() : undefined,
          durationMs: typeof data.duration === 'number' ? data.duration : undefined,
          cost: typeof data.cost === 'number' ? data.cost : undefined,
          tokensPerSecond: typeof data.tokensPerSecond === 'number' ? data.tokensPerSecond : undefined,
          tokens: typeof data.tokens === 'number' ? data.tokens : undefined,
          kbRefs: r.kbRefs,
        });
        break;
      }

      case 'error': {
        if (!data.runId) failed = true;
        // 有归属的错误挂到当前 run；没有归属的（编排层整体失败）单独一条
        const r = data.runId ? runs.get(data.runId) : undefined;
        if (r) {
          r.error = data.message || '未知错误';
          // auth 类错误带结构化分类（单聊与群聊同一份契约）
          r.errorKind = data.errorKind ? String(data.errorKind) : undefined;
          schedule(r.messageId);
        } else {
          upsertMessage({
            id: uuidv4(),
            role: 'assistant',
            content: '',
            agentId: data.agentId,
            timestamp: new Date(),
            error: data.message || '编排失败',
          });
        }
        break;
      }

      case 'group_user':
        upsertMessage({ id: data.messageId, role: 'user', content: data.text, timestamp: new Date(data.createdAt) });
        break;
      case 'group_note':
        // 兼容更新前的服务端，探测提示只在启动阶段显示。
        if (!data.messageId && data.text === '正在检查成员状态，首次启动可能需要几秒…') {
          const current = sessionId && activities.get(sessionId);
          if (sessionId && current && current.stop === stop && current.startup) {
            publish(sessionId, { ...current, startup: { ...current.startup, stage: 'checking' } });
          }
          break;
        }
        upsertMessage({
          id: data.messageId || uuidv4(),
          role: 'assistant',
          groupPhase: data.messageId ? undefined : 'note',
          content: data.text || '',
          timestamp: new Date(),
          note: true,
          blocks: [{ id: uuidv4(), type: 'note', text: data.text || '', level: 'info',
            speaker: data.speaker === 'clab' ? 'clab' : undefined,
            diagnosticAgentId: typeof data.diagnosticAgentId === 'string' ? data.diagnosticAgentId : undefined }],
        });
        break;

      case 'permission_request':
        pushPermission(
          {
            requestId: data.requestId,
            permissionMode: data.permissionMode,
            toolUseId: data.toolUseId || '',
            toolName: data.toolName,
            input: data.input,
            // 会话 id 可能还是空壳（本地新建的群没落库）：用空串占位。
            // 答复按 requestId 反查，本来就不依赖这个字段；这里只影响「排在第几位」。
            sessionId: opts.currentSessionId ?? '',
            timestamp: Date.now(),
            risk: data.risk,
            rule: data.rule,
            gate: data.gate,
            // P4：群聊卡片同样按服务端下发的目录渲染
            options: Array.isArray(data.options) ? data.options : undefined,
            expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : undefined,
          },
          'group',
          Date.now()
        );
        break;

      case 'done':
        receivedDone = true;
        if (data.pendingHumanReview || data.researchCompleted === false || data.researchSuperseded) awaitingReview = true;
        if (typeof data.suggestionRunId === 'string' && (runs.size === 0 || runs.has(data.suggestionRunId))) {
          suggestionRunId = data.suggestionRunId;
        }
        // All dispatched calls may finish while the round still lacks a required step.
        if (data.teamCompleted === false && !data.pendingHumanReview) failed = true;
        // 流结束 = 这一轮彻底收尾（群聊每条 run 结束只发 turn_done，
        // done 才是整条流的终点）。此刻还挂着的待答复项已被服务端按 cancelled
        // 兑现，前端留着就是永远批不掉的僵尸卡。
        //
        // 刻意**不**在 `error` 里清：群聊的 error 是**单条 run** 级别的，
        // 一个 Agent 报错不该把同会话里另一条还在等授权的卡一起抹掉。
        markSessionEnded(opts.currentSessionId ?? '');
        break;
    }
  };

  /** 读一条 SSE 流（分帧/解析见 src/lib/sse-parse.ts，与单聊共用同一份） */
  const consume = (resp: Response) => readSseStream(resp, handleEvent);

  /**
   * 带断线重连地消费：断了就把还在跑的 run 各带 seq 接回去（E5）。
   * 群聊与工作流都走这里 —— 工作流的每一次 assign/broadcast 都是真 run。
   */
  const consumeWithReconnect = async (resp: Response) => {
    try {
      await consume(resp);
    } catch (err) {
      // 用户点了停止：不重连。接回去等于「按了停止、字还在往下长」
      if (stopped) throw err;
      const active = [...runs.values()].filter(r => r.streaming);
      if (active.length === 0) throw err;
      for (const r of active) {
        const after = lastSeq.get(r.runId) ?? 0;
        if (after <= 0) continue;
        const resumed = await api.stream(`/api/runs/${r.runId}/stream?after=${after}`, { signal: controller.signal });
        if (resumed.ok) await consume(resumed);
      }
    }
  };

  /** 兜底：流正常结束但没收到 turn_done 的 run，解除流式状态 */
  const drain = () => {
    for (const r of runs.values()) {
      if (!r.streaming) continue;
      r.streaming = false;
      pushMessage(r);
    }
  };

  function settle() {
    if (!sessionId || activities.get(sessionId)?.stop !== stop) return;
    if (progress) {
      const partial = receivedDone && (
        (progress.steps.some(step => step.taskId === 'discussion-summary' && step.status === 'done') &&
         progress.steps.some(step => step.status === 'failed')) ||
        (progress.steps.some(step => step.status === 'stopped') && progress.steps.some(step => step.status === 'done')));
      const status = stopped ? 'stopped' : partial ? 'partial' : failed ? 'failed' : !receivedDone ? 'interrupted' :
        progress.steps.some(step => step.status === 'failed') ? 'failed' :
        progress.steps.some(step => step.status === 'stopped') ? 'stopped' :
        progress.steps.some(step => step.status === 'pending') ? 'pending' :
        progress.completed === progress.total ? 'done' : 'interrupted';
      const steps = progress.steps.map(step => {
        if (step.status !== 'waiting' && step.status !== 'running') return step;
        if (status !== 'stopped' && status !== 'failed') return step;
        return { ...step, status } as GroupProgressEvent;
      });
      progress = { ...progress, status, steps };
    }
    if (receivedDone && !failed && !stopped && !awaitingReview && (!progress || progress.status === 'done') &&
        runs.size && [...runs.values()].every(run => run.outcome === 'ok' && !run.error && !run.streaming)) {
      notifyTurnFinished(sessionId);
    }
    publish(sessionId, { progress });
    notifyRunsChanged();
  }

  /** 收尾：取消还没执行的合并帧（必须在 finally 里调，见 hook） */
  const dispose = () => {
    if (rafId != null) cancelAnimationFrame(rafId);
    if (fallbackTimer != null) clearTimeout(fallbackTimer);
    settle();
  };

  /**
   * 用户按「停止」（A122）：一次收掉这一轮里**所有**还在跑的路。
   *
   * 群播与工作流会同时有多路在跑，而服务端的中止是按 run 计的
   * （每一棒只杀自己那个子进程），所以要逐路发；不逐路就会留下
   * 「界面停了、某个成员还在写文件」的半停状态。
   */
  const stop = () => {
    if (stopped) return;
    stopped = true;
    api.post(`/api/runs/${controlId}/stop`).catch(() => {});
    for (const r of runs.values()) {
      if (!r.streaming) continue;
      api.post(`/api/runs/${r.runId}/stop`).catch(() => {});
    }
    controller.abort();
    drain();
    settle();
  };

  return {
    handleEvent,
    consume,
    consumeWithReconnect,
    drain,
    dispose,
    stop,
    /** 给 fetch 用：停止时掐掉本端这条 SSE */
    signal: controller.signal,
    controlId,
    /** 给调用方用：区分「用户停的」与「断线的」，前者不该贴错误气泡 */
    isStopped: () => stopped,
    get suggestionRunId() { return stopped ? undefined : suggestionRunId; },
  };
}

export function useGroupChat(options: UseGroupChatOptions) {
  const {
    currentSessionId,
    agentIds,
    orchestration,
    permissionMode,
    title,
    upsertMessage,
    onInviteSync,
    onDelivery,
  } = options;

  const current = useSyncExternalStore(subscribe, () => activity(currentSessionId));
  const isLoading = !!current.stop;
  // Group notes can follow the last reply. Keep the offer on the live composer,
  // independent of the last message and of cached group progress.
  const [suggestion, setSuggestion] = useState<{ sessionId: string; runId: string }>();
  const activeRequest = useRef<string>();
  useEffect(() => {
    setSuggestion(undefined);
    return () => { activeRequest.current = undefined; };
  }, [currentSessionId]);

  // Server-dispatched follow-ups and turns already running at page reload share
  // the normal group renderer and stop handle, without posting a second prompt.
  const watchGroup = useCallback(async (active: { runId: string; userId: string; message: string }) => {
    if (!currentSessionId || activities.get(currentSessionId)?.stop) return;
    const stream = createEventStreamSession({
      currentSessionId, upsertMessage, controlId: active.runId,
      onGroupInit: () => upsertMessage({ id: active.userId, role: 'user', content: active.message, timestamp: new Date() }),
    });
    setSuggestion(undefined);
    publish(currentSessionId, { stop: stream.stop, startup: { stage: 'preparing', startedAt: Date.now() } });
    try {
      const response = await api.stream('/api/sessions/' + encodeURIComponent(currentSessionId) +
        '/followups/' + encodeURIComponent(active.runId) + '/stream', { signal: stream.signal });
      if (response.ok) await stream.consumeWithReconnect(response);
    } catch (error) {
      if (!stream.isStopped()) console.warn('[GroupChat] 未能接回本轮进度', error);
    } finally {
      stream.drain();
      stream.dispose();
    }
  }, [currentSessionId, upsertMessage]);

  const sendGroupMessage = useCallback(
    async (messageContent: string, options?: {
      invite?: boolean; onAccepted?: () => void; replyTargets?: GroupReplyTarget[];
      knowledgePicks?: string[]; expectedReplyOwner?: string; teamRecovery?: {ticket:string;confirm:boolean};
      assistantTeam?: AssistantTeamStart;
      editTurn?: TurnEdit & { replyIds: string[] };
    }) => {
      const recovery = options?.teamRecovery;
      const edit = options?.editTurn;
      if ((!recovery && !messageContent.trim()) || isLoading) return;
      if (!currentSessionId || (!options?.invite && agentIds.length === 0)) return;
      if (activities.get(currentSessionId)?.stop) return;

      const clientMessageId = uuidv4();
      activeRequest.current = clientMessageId;
      setSuggestion(undefined);
      let deliveryPending = !!onDelivery && !options?.invite && !recovery && !edit;
      const reportDelivery = (status: MessageDelivery['status']) => {
        onDelivery?.({ sessionId: currentSessionId, messageId: clientMessageId, text: messageContent, status });
        if (status !== 'pending') deliveryPending = false;
      };
      const addUserMessage = (id: string) => upsertMessage({
        id, sentAt: Date.now(),
        role: 'user',
        content: messageContent,
        timestamp: new Date(),
      });
      if (deliveryPending) reportDelivery('pending');
      else if (!options?.invite && !recovery && !edit && !options?.assistantTeam) addUserMessage(clientMessageId);

      let inviteAccepted = false;
      let editAccepted = false;
      let teamAccepted = false;
      const stream = createEventStreamSession({
        upsertMessage,
        currentSessionId,
        onGroupInit: (_id, userMessageId, knowledgePicksAccepted) => {
          if (options?.assistantTeam) {
            if (!teamAccepted) {
              teamAccepted = true;
              addUserMessage(userMessageId);
              options.onAccepted?.();
            }
            return;
          }
          if (edit) {
            if (!editAccepted && userMessageId === edit.userId) {
              editAccepted = true;
              options?.onAccepted?.();
            }
            return;
          }
          if (knowledgePicksAccepted && !options?.invite) options?.onAccepted?.();
          if (!deliveryPending) return;
          addUserMessage(userMessageId);
          reportDelivery('accepted');
        },
        onInviteAccepted: (id, members, mode, userMessageId) => {
          if (inviteAccepted) return;
          inviteAccepted = true;
          onInviteSync?.(id, members, mode);
          addUserMessage(userMessageId);
          options?.onAccepted?.();
        },
      });
      publish(currentSessionId, { stop: stream.stop, startup: { stage: 'preparing', startedAt: Date.now() } });

      try {
        await waitForSessionPermission(currentSessionId, permissionMode);
        if (stream.isStopped()) return;
        const response = await api.stream('/api/group-chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // A122：停止要能掐掉这条流（否则气泡继续往下长字）
          signal: stream.signal,
          body: JSON.stringify(recovery ? {
            sessionId: currentSessionId, controlId: stream.controlId, teamRecovery: recovery,
          } : options?.assistantTeam ? {
            sessionId: currentSessionId, controlId: stream.controlId, clientMessageId,
            message: messageContent, assistantTeam: options.assistantTeam,
          } : {
            controlId: stream.controlId,
            sessionId: currentSessionId,
            permissionMode,
            requireExistingSession: !!currentSessionId,
            // An older server must reject an edit rather than append a new turn.
            ...(edit ? { editTurn: { ...edit, message: messageContent } } : { clientMessageId, message: messageContent }),
            promptSuggestions: true,
            knowledgePicks: options?.knowledgePicks,
            inviteFromMessage: options?.invite,
            ...groupReplyOptions(options?.replyTargets),
            expectedReplyOwner: options?.expectedReplyOwner,
            agentIds,
            orchestration,
            title,
            // A225/A244：并行隔离开关（sessionFlags 三态）。没动过开关 → undefined
            //（JSON.stringify 会丢弃该字段）→ 服务端走自动策略（并行模式 + git
            // 仓库 → 开）；true/false 是用户的明确选择，服务端原样尊重。
            worktree: groupWorktreeState(currentSessionId),
            reviewWorktrees: true,
          }),
        });

        if (!response.ok) {
          if (deliveryPending) {
            reportDelivery(response.status >= 500 || response.status === 408 ? 'unknown' : 'rejected');
            return;
          }
          if (options?.invite || recovery || edit || options?.assistantTeam) {
            const result = await response.json().catch(() => null);
            throw new Error(result?.error || `HTTP ${response.status}`);
          }
          const text = await response.text().catch(() => '');
          throw new Error(`HTTP ${response.status} ${text.slice(0, 200)}`);
        }

        await stream.consumeWithReconnect(response);
        // 兜底：流正常结束但没收到 turn_done 的 run，解除流式状态
        stream.drain();
        if (activeRequest.current === clientMessageId && stream.suggestionRunId) {
          setSuggestion({ sessionId: currentSessionId, runId: stream.suggestionRunId });
        }
      } catch (error) {
        // 用户按的停止不是失败：各路气泡已由 stop() 解除流式态，
        // 这里再补一条「请求失败」等于把用户的主动操作报成故障
        if (stream.isStopped()) return;
        if (deliveryPending) return;
        if (options?.assistantTeam && !teamAccepted) throw error;
        if (recovery || (edit && !editAccepted)) {
          MessagePlugin.error((error as Error).message);
          return;
        }
        if (options?.invite && !inviteAccepted) {
          MessagePlugin.error((error as Error).message || '邀请失败');
          return;
        }
        console.error('[GroupChat] 请求失败:', error);
        upsertMessage({
          id: uuidv4(),
          role: 'assistant',
          content: '',
          timestamp: new Date(),
          error: `请求失败：${(error as Error).message || '未知错误'}`,
        });
      } finally {
        if (deliveryPending) reportDelivery('unknown');
        stream.dispose();
      }
    },
    [currentSessionId, agentIds, orchestration, permissionMode, title, isLoading, upsertMessage, onInviteSync, onDelivery]
  );

  /**
   * 跑一段工作流脚本（A41）。
   *
   * 与 sendGroupMessage 的唯一区别是端点与请求体：脚本替掉「一句话」，
   * 事件协议完全一致，所以 run 气泡、断线重连、权限请求都是同一套。
   * 脚本里每一次 assign/broadcast 都会以正常的气泡出现在会话里。
   */
  const runWorkflowScript = useCallback(
    async (source: string, recovery?: WorkflowRecovery) => {
      if (!source.trim() || isLoading) return;
      if (!currentSessionId || agentIds.length === 0) return;

      if (activities.get(currentSessionId)?.stop) return;
      setSuggestion(undefined);
      const stream = createEventStreamSession({ upsertMessage, currentSessionId });
      publish(currentSessionId, { stop: stream.stop, workflow: true, startup: { stage: 'preparing', startedAt: Date.now() } });

      try {
        await waitForSessionPermission(currentSessionId, permissionMode);
        if (stream.isStopped()) return;
        const response = await api.stream('/api/workflow/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // A122：与群聊同一个停止把手
          signal: stream.signal,
          body: JSON.stringify({
            controlId: stream.controlId,
            sessionId: currentSessionId,
            permissionMode,
            source: recovery ? undefined : source,
            recovery,
            agentIds,
            orchestration,
            title,
          }),
        });

        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          throw new Error(detail?.error || `HTTP ${response.status}`);
        }

        await stream.consumeWithReconnect(response);
        stream.drain();
      } catch (error) {
        if (stream.isStopped()) return;
        console.error('[Workflow] 请求失败:', error);
        upsertMessage({
          id: uuidv4(),
          role: 'assistant',
          content: '',
          timestamp: new Date(),
          error: `工作流失败：${(error as Error).message || '未知错误'}`,
        });
      } finally {
        stream.dispose();
      }
    },
    [currentSessionId, agentIds, orchestration, permissionMode, title, isLoading, upsertMessage]
  );

  /**
   * 停止当前这一轮（A122）。
   *
   * 没有正在跑的流时静默不做任何事：「停止」按钮在流收尾的那一帧之后才消失，
   * 那一刻点下去不该发出一个必然 404 的请求，更不该报错。
   */
  const stopRun = useCallback(() => {
    if (currentSessionId && current.stop === activities.get(currentSessionId)?.stop) current.stop?.();
  }, [currentSessionId, current.stop]);

  /**
   * 群聊审批的答复口**已删除**（A132）。
   *
   * 旧缺陷是「卡片显示群请求、按钮却回复了 null」—— 因为 ChatPage 把 useChat 的
   * handler 递给了群聊卡片。现在 requestId 全局唯一、答复口全局唯一
   * （`permissionStore.answer()`），这类「接错线」在结构上不可能再发生。
   */
  return {
    isLoading,
    suggestionRunId: suggestion?.sessionId === currentSessionId ? suggestion.runId : undefined,
    progress: current.progress,
    guideRound: current.guideRound,
    workflow: current.workflow,
    startup: current.startup,
    watchGroup,
    sendGroupMessage,
    runWorkflowScript,
    stopRun,
  };
}
