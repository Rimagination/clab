/**
 * 定时派活调度器（A224）。
 *
 * ## 它解决什么问题
 *
 * 会话只能由人触发。「每天早九点让某个 Agent 巡检并在群里汇报」这类排班
 * 需求无处安放。调度器把「会话 + prompt + cron 表达式」变成一等公民：
 * 到点把 prompt **当作一条普通消息**投进对应会话，产出按既有消息回流。
 *
 * ## 实现路线：自取回（self-fetch），不复制聊天路由
 *
 * 到点后调度器对本机服务器发起一次真实的 `/api/chat`（或 `/api/group-chat`）
 * 请求并排空 SSE 流。为什么不抽出「纯后台执行」的新路径：聊天路由里叠着
 * 会话落库、续接对账、悬空确认、权限桥、断线宽限、知识库注入、技能沉淀——
 * 复制一份必然漂移（这个项目已经为此交过学费，见 turn-runner.ts 顶部）。
 * 自取回让定时任务与手发消息**走完全同一条链**：权限门照卡、落库照写、
 * 续接照续。代价只是本机一次回环请求，可忽略。
 *
 * 离线期间错过的窗口按任务策略处理。补跑只执行最近一次，
 * 历史保留每次执行、跳过和重启中断的结果。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDirPath } from './paths.js';
import { nextScheduleAt, readScheduleTiming } from './schedule-time.js';
import { createSession, getMessage, getSession, type DbSession } from './db.js';
import { isAssistantChat } from '../shared/assistant-session.js';
import { isSessionWorkActive } from './run-hub.js';
import { isProjectTaskSessionReserved } from './project-task-runs.js';
import { deliverConversationTurn, type ConversationTurnTarget, type TurnServer } from './conversation-turn.js';
import { MAX_SCHEDULE_STEPS, type ScheduleArtifact, type ScheduleAttention, type ScheduleOptions, type ScheduleRun, type ScheduleStepRun, type ScheduleTiming } from '../shared/schedule.js';
import { scheduleArtifactsForAttempt } from './turn-files.js';
import { notifyWorkflowResult } from './notify.js';
import { validateDirectory } from './workspaceDir.js';
import { pruneScheduleReceipts, readCompletedScheduleStep, removeScheduleReceipts, reserveScheduleStep, scheduleReplyError, SCHEDULE_FAILURE_PROMPT, setScheduleReservation } from './schedule-receipts.js';

export interface ScheduleTask extends ScheduleOptions {
  id: string;
  /** 目标会话（direct = 单聊，group = 群聊） */
  sessionId: string;
  sessionKind: 'direct' | 'group';
  /** direct：投递给哪个 Agent。缺省用会话当前绑定的 */
  agentId?: string;
  /** group：创建时的成员快照与编排模式 */
  agentIds?: string[];
  orchestration?: string;
  /** 到点投递的指令 */
  prompt: string;
  steps?: string[];
  /** 5 段 cron（本地时区） */
  cron: string;
  timing?: ScheduleTiming;
  intervalAnchorAt?: number;
  enabled: boolean;
  createdAt: number;
  catchUp?: boolean;
  runs?: StoredRun[];
  lastRunAt?: number;
  lastStatus?: 'ok' | 'error' | 'skipped' | 'missed';
  lastError?: string;
  /** 下次触发（epoch ms）。调度与 UI 共用这一份，避免两边各算一遍 */
  nextRunAt?: number;
}

type RunInput = {
  prompt: string;
  steps?: string[];
  cwd: string | null;
  kind: 'group' | 'direct';
  target: ConversationTurnTarget;
  boundAgent?: string | null;
  workspaceRun: string;
};

type StoredStep = ScheduleStepRun & { attemptId?: string };
type StoredRun = Omit<ScheduleRun, 'steps'> & { input?: RunInput; steps?: StoredStep[] };

const STORE_PATH = path.join(dataDirPath, 'schedules.json');

/** prompt 上限：这不是聊天输入，是排班指令，够写清一件事即可 */
const MAX_PROMPT_LEN = 4000;
/** 每个会话最多挂多少条定时任务：防脚本式灌入 */
const MAX_TASKS_PER_SESSION = 10;

function readStore(): ScheduleTask[] {
  let raw: string;
  try {
    raw = fs.readFileSync(STORE_PATH, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (t: unknown): t is ScheduleTask =>
        !!t && typeof t === 'object' &&
        typeof (t as ScheduleTask).id === 'string' &&
        typeof (t as ScheduleTask).sessionId === 'string' &&
        typeof (t as ScheduleTask).prompt === 'string' &&
        typeof (t as ScheduleTask).cron === 'string'
    );
  } catch {
    console.error('[Scheduler] schedules.json 解析失败，按「没有定时任务」处理');
    return [];
  }
}

function writeStore(list: ScheduleTask[]): void {
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
}

export function listSchedules(sessionId?: string): ScheduleTask[] {
  const all = readStore();
  return sessionId ? all.filter(t => t.sessionId === sessionId) : all;
}

export interface CreateScheduleInput extends ScheduleOptions {
  sessionId: string;
  prompt: string;
  steps?: unknown;
  cron?: string;
  timing?: unknown;
  enabled?: boolean;
  catchUp?: boolean;
  agentId?: string;
}

function scheduleOptions(input: ScheduleOptions, sessionId: string, kind: string): ScheduleOptions {
  const { name, mode, notifyOnFailureOnly } = input;
  if (name !== undefined && (typeof name !== 'string' || name.trim().length > 80)) throw new Error('任务名称不能超过 80 字');
  if (mode !== undefined && mode !== 'thread' && mode !== 'standalone') throw new Error('请选择有效的会话方式');
  if (mode === 'standalone' && (kind !== 'direct' || isAssistantChat(sessionId))) {
    throw new Error('请用普通单聊作为独立运行的配置来源');
  }
  if (notifyOnFailureOnly !== undefined && typeof notifyOnFailureOnly !== 'boolean') throw new Error('通知设置无效');
  return {
    ...(name !== undefined && { name: name.trim() || undefined }),
    ...(mode !== undefined && { mode }),
    ...(notifyOnFailureOnly !== undefined && { notifyOnFailureOnly }),
  };
}

function parseSteps(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length >= MAX_SCHEDULE_STEPS ||
    value.some(step => typeof step !== 'string' || !step.trim() || step.trim().length > MAX_PROMPT_LEN)) {
    throw new Error(`最多设置 ${MAX_SCHEDULE_STEPS} 个步骤，每步指令为 1 至 ${MAX_PROMPT_LEN} 字。`);
  }
  return value.length ? value.map(step => step.trim()) : undefined;
}

export function createSchedule(
  input: CreateScheduleInput,
  session: { kind?: string | null; agent_id?: string | null; agent_ids?: string | null; orchestration?: string | null }
): ScheduleTask | { error: string } {
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) return { error: '请填写到点要执行的指令' };
  if (prompt.length > MAX_PROMPT_LEN) return { error: `指令不能超过 ${MAX_PROMPT_LEN} 字` };
  const now = Date.now();
  let timing: ScheduleTiming;
  let steps: string[] | undefined;
  try { timing = readScheduleTiming(input.timing, input.cron); steps = parseSteps(input.steps); }
  catch (error) { return { error: (error as Error).message }; }
  const next = nextScheduleAt(timing, now);
  if (!next) return { error: '请选择未来的运行时间，或检查 Cron 日期组合' };

  const all = readStore();
  if (all.filter(t => t.sessionId === input.sessionId).length >= MAX_TASKS_PER_SESSION) {
    return { error: `一个会话最多挂 ${MAX_TASKS_PER_SESSION} 条定时任务` };
  }

  const kind = session.kind === 'group' ? 'group' : 'direct';
  let options: ScheduleOptions;
  try { options = scheduleOptions(input, input.sessionId, kind); }
  catch (error) { return { error: (error as Error).message }; }
  let agentIds: string[] | undefined;
  let orchestration: string | undefined;
  if (kind === 'group') {
    try {
      agentIds = session.agent_ids ? (JSON.parse(session.agent_ids) as string[]) : undefined;
    } catch {
      agentIds = undefined;
    }
    orchestration = session.orchestration || 'dispatch';
    if (!agentIds || agentIds.length === 0) return { error: '群聊没有成员快照，无法排班' };
  }

  const task: ScheduleTask = {
    ...options,
    id: `sched-${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    sessionId: input.sessionId,
    sessionKind: kind,
    ...(kind === 'direct'
      ? { agentId: input.agentId || session.agent_id || undefined }
      : { agentIds, orchestration }),
    prompt,
    steps,
    cron: timing.kind === 'cron' ? timing.cron : '',
    timing,
    enabled: input.enabled !== false,
    catchUp: input.catchUp === true,
    createdAt: now,
    nextRunAt: next,
  };
  all.push(task);
  writeStore(all);
  return task;
}

export function updateSchedule(
  id: string,
  patch: ScheduleOptions & { prompt?: string; steps?: unknown; cron?: string; timing?: unknown; enabled?: boolean; catchUp?: boolean }
): ScheduleTask | { error: string } | null {
  const all = readStore();
  const i = all.findIndex(t => t.id === id);
  if (i < 0) return null;
  const next = { ...all[i] };
  try { Object.assign(next, scheduleOptions(patch, next.sessionId, next.sessionKind)); }
  catch (error) { return { error: (error as Error).message }; }
  if (patch.steps !== undefined) {
    try { next.steps = parseSteps(patch.steps); }
    catch (error) { return { error: (error as Error).message }; }
  }
  if (patch.prompt !== undefined) {
    const prompt = String(patch.prompt).trim();
    if (!prompt || prompt.length > MAX_PROMPT_LEN) return { error: `指令需为 1 至 ${MAX_PROMPT_LEN} 字` };
    next.prompt = prompt;
  }
  const now = Date.now();
  let changingTime = false;
  if (patch.timing !== undefined || patch.cron !== undefined) {
    const previousTiming = next.timing ?? { kind: 'cron', cron: next.cron };
    try { next.timing = readScheduleTiming(patch.timing, patch.cron); }
    catch (error) { return { error: (error as Error).message }; }
    changingTime = JSON.stringify(previousTiming) !== JSON.stringify(next.timing);
    if (changingTime) {
      next.cron = next.timing.kind === 'cron' ? next.timing.cron : '';
      next.intervalAnchorAt = next.timing.kind === 'interval' ? now : undefined;
    }
  }
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
  if (changingTime || (next.enabled && !all[i].enabled)) {
    next.nextRunAt = followingSchedule(next, now);
    if (!next.nextRunAt) return { error: '请选择未来的运行时间，或检查 Cron 日期组合' };
  }
  if (patch.catchUp !== undefined) next.catchUp = patch.catchUp;
  all[i] = next;
  writeStore(all);
  return next;
}

function followingSchedule(task: ScheduleTask, now: number) {
  return nextScheduleAt(task.timing ?? { kind: 'cron', cron: task.cron }, now, task.intervalAnchorAt ?? task.createdAt);
}

function advanceSchedule(task: ScheduleTask, now: number) {
  task.nextRunAt = followingSchedule(task, now);
  if (task.timing?.kind === 'once') task.enabled = false;
}

export function deleteSchedule(id: string): boolean {
  const all = readStore();
  const next = all.filter(t => t.id !== id);
  if (next.length === all.length) return false;
  writeStore(next);
  return true;
}

const running = new Map<string, string>();
const TICK_MS = 20_000;
const MAX_HISTORY = 50;
let timer: NodeJS.Timeout | null = null;
let server: TurnServer | undefined;

function scheduleRunView({ input: _input, steps, ...run }: StoredRun): ScheduleRun {
  return { ...run, steps: steps?.map(({ attemptId: _attemptId, ...step }) => step) };
}

export function scheduleView(task: ScheduleTask) {
  return { ...task, runs: task.runs?.map(scheduleRunView), runtime: { running: running.has(task.id) } };
}

export function artifactsForScheduleRun(task: ScheduleTask, run: StoredRun): ScheduleArtifact[] {
  const steps: { attemptId: string; step: number }[] = [];
  const visited = new Set<string>();
  for (let entry: StoredRun | undefined = run; entry && !visited.has(entry.id);
    entry = task.runs?.find(candidate => candidate.id === entry?.resumedFrom)) {
    visited.add(entry.id);
    entry.steps?.forEach(({ attemptId }, index) => {
      if (attemptId) steps.push({ attemptId, step: index + 1 });
    });
  }
  const files = new Map<string, ScheduleArtifact>();
  for (const { attemptId, step } of steps) {
    for (const { id, path: filePath, size, root } of scheduleArtifactsForAttempt(run.sessionId ?? task.sessionId, attemptId)) {
      const key = root + '\0' + filePath;
      if (!files.has(key)) files.set(key, { id, path: filePath, size, step });
    }
  }
  return [...files.values()].sort((a, b) => a.step - b.step || a.path.localeCompare(b.path));
}

export function scheduleAttention(): ScheduleAttention[] {
  const visible = listSchedules().flatMap(task => {
    const runs = task.runs ?? [];
    const answered = new Set(runs.map(run => run.resumedFrom));
    return runs.filter(run => !answered.has(run.id) && (run.status === 'error' || run.trigger === 'resume'))
      .map(run => ({ task, run }));
  }).sort((a, b) => b.run.startedAt - a.run.startedAt).slice(0, 50);
  return visible.map(({ task, run }) => ({ taskId: task.id, sessionTitle: getSession(run.sessionId ?? task.sessionId)?.title ?? '定时任务',
    title: task.name || (run.input?.prompt ?? task.prompt).split(/\r?\n/)[0].slice(0, 100),
    run: scheduleRunView(run), artifacts: artifactsForScheduleRun(task, run).slice(0, 100) }));
}

function savedMessage(sessionId: string, ...ids: (string | undefined)[]) {
  return ids.find(id => id && getMessage(id)?.session_id === sessionId);
}

function saveRun(task: ScheduleTask, run: StoredRun) {
  const runs = (task.runs ?? []).filter(entry => entry.id !== run.id);
  task.runs = [run, ...runs].sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_HISTORY);
  const latest = task.runs.find(entry => entry.status !== 'running');
  if (latest && latest.status !== 'running') {
    task.lastRunAt = latest.startedAt;
    task.lastStatus = latest.status;
    task.lastError = latest.error;
  }
}

export function startScheduler(deps: TurnServer): void {
  stopScheduler();
  server = deps;
  const tasks = readStore();
  const now = Date.now();
  const catchups: ScheduleTask[] = [];
  const activeReceipts = new Set<string>();
  for (const task of tasks) {
    for (const run of task.runs ?? []) {
      if (run.status === 'running') {
        const step = run.steps?.find(entry => entry.status === 'running');
        if (running.has(task.id)) {
          if (step?.attemptId) activeReceipts.add(step.attemptId);
          continue;
        }
        const sessionId = run.sessionId ?? task.sessionId;
        const receipt = step?.attemptId && readCompletedScheduleStep(sessionId, step.attemptId);
        if (step && receipt) Object.assign(step, receipt, { status: 'ok' });
        else if (step) Object.assign(step, { status: 'error', finishedAt: now,
          messageId: savedMessage(sessionId, step.messageId, step.attemptId), error: 'Clab 已关闭，本步执行中断' });
        const success = run.steps?.every(entry => entry.status === 'ok');
        saveRun(task, { ...run, status: success ? 'ok' : 'error', finishedAt: now,
          messageId: savedMessage(sessionId, step?.messageId, run.messageId, run.id),
          error: success ? undefined : 'Clab 已关闭，本轮执行中断' });
      }
    }
    if (!task.enabled || (task.nextRunAt ?? Infinity) > now) continue;
    // One overdue execution per schedule, even if multiple windows elapsed.
    const missedAt = task.nextRunAt!;
    advanceSchedule(task, now);
    if (task.catchUp) catchups.push(task);
    else saveRun(task, {
      id: randomUUID(), trigger: 'timer', status: 'missed', startedAt: missedAt, finishedAt: now,
      error: 'Clab 当时未运行',
    });
  }
  writeStore(tasks);
  pruneScheduleReceipts(activeReceipts);
  for (const task of catchups) fire(task.id, 'catchup');
  timer = setInterval(() => {
    for (const task of readStore()) {
      if (task.enabled && (task.nextRunAt ?? Infinity) <= Date.now()) fire(task.id, 'timer');
    }
  }, TICK_MS);
  timer.unref?.();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
  server = undefined;
}

export function runScheduleNow(id: string) {
  return fire(id, 'manual');
}

export function resumeScheduleRun(id: string, runId: string) {
  return fire(id, 'resume', runId);
}

// Copy execution settings only. No native thread, messages, handoff,
// paused turn, queue or assistant tools travel to the new conversation.
function standaloneSession(source: DbSession, task: ScheduleTask, startedAt: number): DbSession {
  const now = new Date(startedAt);
  const label = task.name || task.prompt.split(/\r?\n/)[0].trim().slice(0, 40);
  const stamp = now.toLocaleString('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return {
    id: randomUUID(), title: `${label} ${stamp}`, kind: 'direct', sdk_session_id: null,
    agent_id: task.agentId ?? source.agent_id, model: source.model, reasoning_effort: source.reasoning_effort,
    cwd: source.cwd, project_id: source.project_id, permission_mode: source.permission_mode,
    system_prompt: source.system_prompt, scenario_id: source.scenario_id, agent_ids: null, orchestration: null,
    created_at: now.toISOString(), updated_at: now.toISOString(),
  };
}

function fire(id: string, trigger: ScheduleRun['trigger'], runId?: string): { run: ScheduleRun } | { status: number; error: string } {
  const deps = server;
  if (!deps) return { status: 503, error: '定时任务服务尚未启动' };
  const tasks = readStore();
  const task = tasks.find(entry => entry.id === id);
  if (!task) return { status: 404, error: '定时任务不存在' };
  const previous = runId ? task.runs?.find(entry => entry.id === runId) : undefined;
  if (trigger === 'resume' && (!previous || previous.status !== 'error' || task.runs?.some(run => run.resumedFrom === runId))) {
    return { status: 409, error: '该轮无法续跑，请查看最新的续跑记录' };
  }
  // A resume belongs to the failed run, even if the task has since changed mode.
  const standalone = !previous && task.mode === 'standalone';
  const session = getSession(previous?.sessionId ?? task.sessionId);
  const problem = !session || session.archived_at ? '会话已归档或不存在'
    : running.has(id) ? '该定时任务正在执行'
    : standalone && (session.kind !== 'direct' || isAssistantChat(session.id) ||
        (task.agentId && task.agentId !== session.agent_id)) ? '来源会话的类型或 Agent 已变更，请重新选择会话'
    : standalone && session.cwd && validateDirectory(session.cwd) === 'not-found' ? '来源会话的工作目录不可用'
    : !standalone && ([...running.values()].includes(session.id) || isSessionWorkActive(session.id) || isProjectTaskSessionReserved(session.id))
      ? '该会话已有任务在执行' : undefined;
  if (problem && (trigger === 'manual' || trigger === 'resume')) return { status: session ? 409 : 404, error: problem };

  const run: StoredRun = { id: randomUUID(), trigger, status: 'running', startedAt: Date.now(), resumedFrom: previous?.id };
  if (trigger === 'timer') advanceSchedule(task, run.startedAt);
  if (problem || !session) {
    Object.assign(run, { status: 'skipped', finishedAt: Date.now(), error: problem });
    saveRun(task, run);
    writeStore(tasks);
    return { run: scheduleRunView(run) };
  }
  const kind = session.kind === 'group' ? 'group' : 'direct';
  const target = kind === 'group' ? {
    agentIds: (task.sessionKind === 'group' ? task.agentIds : undefined) ?? JSON.parse(session.agent_ids ?? '[]') as string[],
    orchestration: (task.sessionKind === 'group' ? task.orchestration : undefined) ?? session.orchestration ?? 'dispatch',
  } : { agentId: session.agent_id ?? task.agentId ?? undefined, model: session.model || undefined };
  const input: RunInput = previous?.input
    ? { ...previous.input, target: { ...previous.input.target } }
    : { prompt: task.prompt, steps: task.steps, cwd: session.cwd ?? null, kind, target,
      boundAgent: session.agent_id, workspaceRun: run.id };
  const originalAgent = input.boundAgent ?? input.target.agentId ?? 'workbuddy';
  const currentAgent = session.agent_id ?? target.agentId ?? 'workbuddy';
  if (input.cwd !== (session.cwd ?? null) || input.kind !== kind ||
    (previous?.input && kind === 'direct' && originalAgent !== currentAgent)) {
    return { status: 409, error: '原会话的工作目录、类型或执行 Agent 已变更，请恢复原设置后续跑。' };
  }
  // 旧版续跑记录可能保留了任务创建时的 Agent；上面的检查已确认它仍与当前会话一致。
  if (previous && kind === 'direct' && input.target.agentId !== currentAgent) input.target.agentId = currentAgent;
  if (previous && input.cwd && validateDirectory(input.cwd) === 'not-found') {
    return { status: 409, error: '原工作目录不可用，请恢复目录后续跑。' };
  }
  const { name, notifyOnFailureOnly } = task;
  const destination = standalone ? standaloneSession(session, task, run.startedAt) : session;
  run.sessionId = destination.id;
  run.input = input;
  const prompts = [input.prompt, ...(input.steps ?? [])];
  run.steps = prompts.map((_, index) => {
    const saved = previous?.steps?.[index];
    return saved?.status === 'ok' ? { ...saved } : { status: 'pending' };
  });
  saveRun(task, run);
  writeStore(tasks);
  running.set(id, destination.id);
  setScheduleReservation(destination.id, run.id);
  void executeSteps(deps, destination, run.steps)
    .catch(error => console.error('[Scheduler] 保存运行结果失败', error))
    .finally(() => { setScheduleReservation(destination.id); running.delete(id); });
  return { run: scheduleRunView(run) };

  async function executeSteps(connection: TurnServer, original: NonNullable<typeof session>, steps: StoredStep[]) {
    const firstPending = steps.findIndex(step => step.status !== 'ok');
    for (const [index, step] of steps.entries()) {
      if (step.status === 'ok') continue;
      const attemptId = index === 0 ? run.id : randomUUID();
      Object.assign(step, { status: 'running', startedAt: Date.now(), attemptId });
      if (!persist(run)) return;
      const recovering = !!previous && index === firstPending;
      const priorStep = previous?.steps?.[index];
      const priorError = recovering && (priorStep?.error ?? previous.error);
      const priorId = recovering ? priorStep?.messageId ?? previous.messageId : steps[index - 1]?.messageId;
      const priorMessage = priorId ? getMessage(priorId) : undefined;
      const context = priorMessage?.role === 'assistant' && priorMessage.session_id === original.id
        ? `上一轮已保存的回复（作为进展资料）：\n${priorMessage.content.slice(-2400)}` : '';
      const prompt = [
        recovering ? '请继续上一次失败或中断的定时任务。先核对这条会话里的进展与工作区现有产物，只处理尚未完成的部分。' : '',
        recovering ? '如果上次操作可能已经生效，请先确认结果，再决定是否重试，避免重复提交、发送或发布。' : '',
        prompts.length > 1 ? `执行定时任务第 ${index + 1} / ${prompts.length} 步。只执行本步。` : '',
        priorError && `上次失败信息（作为诊断资料）：${priorError.slice(0, 1000)}`,
        context,
        kind === 'group' ? SCHEDULE_FAILURE_PROMPT : '',
        prompts.length > 1 ? `本步指令：\n${prompts[index]}`
          : recovering ? `原任务指令：\n${prompts[index]}` : prompts[index],
      ].filter(Boolean).join('\n\n');
      let result: { error?: string; messageId?: string };
      try {
        if (standalone && index === 0) createSession(original);
        reserveScheduleStep(original.id, attemptId);
        const session = getSession(original.id);
        if (!session || session.archived_at || session.cwd !== original.cwd || session.kind !== original.kind ||
          (kind === 'direct' && (session.agent_id ?? input.target.agentId ?? 'workbuddy') !== originalAgent)) {
          throw new Error('会话的工作目录或执行 Agent 已变更，请恢复后续跑。');
        }
        result = await deliverConversationTurn(connection, session, prompt, {
          ...input.target, resume: recovering, scheduleWorkspaceRun: input.workspaceRun, clientMessageId: attemptId,
          onMessage: messageId => {
            if (step.messageId === messageId) return;
            step.messageId = messageId;
            run.messageId = messageId;
            persist(run);
          },
        });
      } catch (error) { result = { error: (error as Error).message }; }
      const receipt = readCompletedScheduleStep(original.id, attemptId);
      const reply = result.messageId ? getMessage(result.messageId) : undefined;
      const error = receipt ? undefined : result.error ?? scheduleReplyError(reply);
      Object.assign(step, {
        status: error ? 'error' : 'ok', finishedAt: receipt?.finishedAt ?? Date.now(), error,
        messageId: savedMessage(original.id, receipt?.messageId, result.messageId, step.messageId, attemptId),
      });
      run.messageId = step.messageId ?? run.messageId;
      const finished = !!error || index === steps.length - 1;
      if (finished) Object.assign(run, { status: error ? 'error' : 'ok', error, finishedAt: step.finishedAt });
      const saved = persist(run);
      removeScheduleReceipts([attemptId]);
      if (!saved) return;
      if (finished) {
        if (error || !notifyOnFailureOnly) {
          notifyWorkflowResult(original.id, name || original.title, error ? 'error' : 'ok');
        }
        return;
      }
    }
  }

  function persist(entry: StoredRun) {
    const latest = readStore();
    const target = latest.find(entry => entry.id === id);
    if (!target) return false;
    saveRun(target, entry);
    writeStore(latest);
    return true;
  }
}
