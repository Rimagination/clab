/** 会话内的过程摘要、可展开的实际步骤和答案正文。 */
import { memo, useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Check, ChevronRight, Copy, SquareEqual } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { api } from '../api';
import { copyText } from '../clipboard';
import { mergeAdjacentDuplicateTextBlocks, type Block, type ToolBlock } from '../../shared/blocks';
import {
  baseName,
  buildDiffHunks,
  formatHandledDurationText,
  formatStepDuration,
  summarizeTrace,
  EDIT_TOOL_NAMES,
  WRITE_TOOL_NAMES,
  type DiffHunk,
  type TraceDiff,
  type TraceItem,
} from '../../shared/trace';
import { buildTraceRows, commandPreview, stepRows } from '../trace/rows';
import type { StepCompletion } from '../trace/fold';
import { liveToolLabel } from '../trace/stepSummary';
import { useTranslation, type MessageKey } from '../i18n';
import { isQuietRun, type BackgroundTask } from '../hooks/useBackgroundTasks';
import { AnswerMarkdown, TraceMarkdown } from './AnswerMarkdown';
import '../trace/processFlow.css';
import { flowIcon, isWaitingTool, SHELL_TOOL_NAMES } from '../trace/icons';

/** 轨迹动词（shared/trace 的中文常量产出）→ i18n 键。 */
const VERB_KEY: Record<string, MessageKey> = {
  '写入': 'chat.trace.verb.write',
  '编辑': 'chat.trace.verb.edit',
  '已读取': 'chat.trace.verb.readDone',
  '删除': 'chat.trace.verb.delete',
  '检查': 'chat.trace.verb.check',
  '执行': 'chat.trace.verb.run',
  '搜索': 'chat.trace.verb.search',
  '获取': 'chat.trace.verb.fetch',
  '查看': 'chat.trace.verb.view',
  '使用技能': 'chat.trace.verb.skill',
  '生成图像': 'chat.trace.verb.image',
  '生成视频': 'chat.trace.verb.video',
  '查询视频结果': 'chat.trace.verb.retrieve',
  '调用': 'chat.trace.verb.call',
};

function shellCommand(input?: Record<string, unknown>): string {
  const command = input?.command ?? input?.cmd;
  return typeof command === 'string' ? command : '';
}

/** 详情/思考正文的展示上限（真实输出远长于演示页，不设上限会把流撑爆） */
const DETAIL_LINE_LIMIT = 160;
const THINK_NOTE_LIMIT = 2000;

/** 行内单行内容：文件步骤给文件名，其余给命令/查询/URL/主入参 */
function targetOf(item: { path?: string; toolName: string; block?: { input?: Record<string, unknown> }; target: string }): string {
  if (item.path) return baseName(item.path);
  const input = item.block?.input;
  if (SHELL_TOOL_NAMES.has(item.toolName)) {
    const description = typeof input?.description === 'string' ? input.description.trim() : '';
    if (description) return description.split(/\r?\n/, 1)[0];
    const command = shellCommand(input);
    if (command.trim()) return commandPreview(command);
  }
  if (input) {
    for (const k of ['query', 'url', 'pattern', 'skill']) {
      const v = input[k];
      if (typeof v === 'string' && v.trim()) return v.trim().split(/\r?\n/, 1)[0];
    }
  }
  return item.target || '';
}

/** `+109 -16` / `+N` / `±0`（口径与数据层 lineDiff 一致） */
function DiffTag({ diff }: { diff: TraceDiff }) {
  if (diff.known) {
    return (
      <span className="pf-diff" data-flow-diff={`+${diff.added} -${diff.removed}`}>
        <span className="pf-diff-add">+{diff.added}</span>
        <span className="pf-diff-del">-{diff.removed}</span>
      </span>
    );
  }
  if (diff.added > 0) {
    return (
      <span className="pf-diff" data-flow-diff={`+${diff.added}`}>
        <span className="pf-diff-add">+{diff.added}</span>
      </span>
    );
  }
  return (
    <span className="pf-diff" data-flow-diff="±0">
      <span className="pf-diff-none">±0</span>
    </span>
  );
}

/** 编辑/写入的详情行（参考页形态：mono + +/-/上下文着色，超长截断） */
function detailOfEdit(hunks: DiffHunk[]): { kind: 'add' | 'del' | 'ctx'; text: string }[] {
  const lines: { kind: 'add' | 'del' | 'ctx'; text: string }[] = [];
  for (const h of hunks) {
    for (const l of h.lines) {
      const prefix = l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  ';
      lines.push({ kind: l.kind === 'add' ? 'add' : l.kind === 'del' ? 'del' : 'ctx', text: prefix + l.text });
    }
  }
  return lines;
}

/** Only the phase text changes key. The timer, disclosure and live region stay mounted. */
export function StreamPhaseText({ text, moving = true }: { text: string; moving?: boolean }) {
  return <span className="tc-phase-slot" aria-live="polite" aria-atomic="true">
    <span key={text} className="tc-phase-text" data-phase-moving={moving || undefined}>{text}</span>
  </span>;
}

export interface ProcessFlowProps {
  /** 一整轮的块（含思考 / 旁白 / 工具 / 答案文本）——参考页口径：一轮就是一条流 */
  blocks: readonly Block[];
  pendingTools?: ReadonlySet<string>;
  isStreaming?: boolean;
  memberName?: string;
  renderSupplement: (block: Block, index: number) => React.ReactNode;
  reconnecting?: boolean;
  activeRun?: BackgroundTask;
  startedAt?: number;
  /**
   * 服务端 run_end 盖章的整轮时长（S1-2 单口径）。回合结束后时钟优先用它——
   * 块时间戳只覆盖过程块，答案段的时长不在里面；流式中没有它，用块起点现算。
   */
  durationMs?: number;
  /** AnswerMarkdown 的透传参数（与旧答案区同一渲染器，真实回复是 markdown） */
  cwd?: string;
  at?: string;
  sessionId?: string | null;
  messageId?: string;
}

type RowState = 'running' | 'done' | 'error' | 'interrupted' | 'wait';

type TimelineEntry = { kind: 'text'; id: string; text: string; answer: boolean } |
  { kind: 'supplement'; id: string; block: Block; index: number } | {
  kind: 'activity'; id: string; items: (TraceItem & { completion?: StepCompletion })[];
  summary: ReturnType<typeof summarizeTrace>;
};

/** Split on visible content so images and files keep their place outside the disclosure. */
function timelineOf(blocks: readonly Block[], streaming: boolean, pendingTools: boolean) {
  const progress: TimelineEntry[] = [];
  const answer: TimelineEntry[] = [];
  const steps: ReturnType<typeof stepRows> = [];
  const lastStep = blocks.reduce((last, block, index) =>
    block.type === 'tool' || block.type === 'thinking' ? index : last, -1);
  const hasAnswer = blocks.some((block, i) => i > lastStep && block.type === 'text' && block.text.trim());
  let pending: Block[] = [];
  const flush = (index: number) => {
    if (!pending.length) return;
    const group = stepRows(buildTraceRows(pending, { streaming, pendingTools, contentStarted: hasAnswer || index < lastStep }));
    pending = [];
    steps.push(...group);
    const items = group.flatMap(item => [item, ...item.nested]);
    if (items.length) progress.push({ kind: 'activity', id: items[0].id, items, summary: summarizeTrace(group) });
  };
  blocks.forEach((block, index) => {
    if (block.type === 'raw' || block.type === 'error') return;
    if (block.type === 'thinking' || block.type === 'tool') {
      pending.push(block);
      return;
    }
    const isAnswer = index > lastStep;
    const target = isAnswer ? answer : progress;
    if (block.type === 'text' && !isAnswer && !block.text.trim()) return;
    flush(index);
    if (block.type !== 'text') {
      target.push({ kind: 'supplement', id: block.id, block, index });
      return;
    }
    const previous = target[target.length - 1];
    const text = isAnswer ? block.text : block.text.trim();
    if (previous?.kind === 'text') previous.text += isAnswer ? text : `\n\n${text}`;
    else target.push({ kind: 'text', id: block.id, text, answer: isAnswer });
  });
  flush(blocks.length);
  return { progress, steps, hasAnswer, answer };
}

export function ProcessFlow({ blocks, pendingTools, isStreaming = false, memberName, reconnecting, startedAt, activeRun,
  durationMs, cwd, at, sessionId, messageId, renderSupplement }: ProcessFlowProps) {
  const { t, locale } = useTranslation();
  const timelineId = useId();

  // 后端去重漏网的老数据 / 跨形状重复仍可能在库里留下两份相邻正文；
  // 渲染前合掉，界面只展示一份。落库数据不动，历史可追溯。
  const visibleBlocks = useMemo(() => mergeAdjacentDuplicateTextBlocks(blocks), [blocks]);

  const { progress, steps, hasAnswer, answer } = useMemo(
    () => timelineOf(visibleBlocks, isStreaming, !!activeRun?.pending), [visibleBlocks, isStreaming, activeRun?.pending]);

  /** 每秒刷新一次墙钟。 */
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!isStreaming) return;
    const iv = setInterval(() => setTick(n => n + 1), 1000);
    return () => clearInterval(iv);
  }, [isStreaming]);

  // ── 整轮时钟（参考页 hdr：处理中 X 秒 / 已处理 X 秒） ──────────────
  const clockMs = (() => {
    // 回合结束：服务端盖章的 durationMs 优先（S1-2 单口径）
    if (!isStreaming && typeof durationMs === 'number' && durationMs > 0) return durationMs;
    let start = Infinity;
    let end = 0;
    for (const b of blocks) {
      if (b.type !== 'tool' && b.type !== 'thinking') continue;
      const s = b.startedAt ?? 0;
      const e = b.endedAt ?? 0;
      if (s > 0) start = Math.min(start, s);
      if (e > 0) end = Math.max(end, e);
    }
    if (isStreaming && startedAt && Number.isFinite(startedAt)) start = Math.min(start, startedAt);
    if (!Number.isFinite(start)) return durationMs ?? null;
    if (isStreaming) return Math.max(0, Date.now() - start);
    return end > start ? end - start : null;
  })();
  const clockText = clockMs != null && clockMs > 0
    ? t(isStreaming ? 'chat.flow.processing' : 'chat.flow.handled', {
        n: formatHandledDurationText(clockMs, locale ?? 'zh') ?? '',
      })
    : null;

  const liveSteps = useMemo(() => isStreaming
    ? progress.flatMap(entry => entry.kind === 'activity' ? entry.items : []) : [], [progress, isStreaming]);
  const running = isStreaming ? [...liveSteps].reverse().find(item => item.status === 'running') : undefined;
  const runningTool = isStreaming ? [...liveSteps].reverse().find(item => item.kind === 'tool' && item.status === 'running') : undefined;
  const waitingCount = pendingTools?.size ? liveSteps.filter(step =>
    step.block?.toolId && pendingTools.has(step.block.toolId)).length : 0;
  const summary = useMemo(() => summarizeTrace(steps), [steps]);
  const missingTools = !isStreaming ? blocks.filter(block => block.type === 'tool' &&
    (block.status === 'interrupted' || block.status === 'running' || block.status === 'pending')).length : 0;
  const unreturned = missingTools > 0;
  const unfinished = unreturned && !hasAnswer && !blocks.some(b => b.type === 'artifact' || b.type === 'image');

  // A progress note can be the last text for minutes while the provider prepares its next call.
  const quiet = isQuietRun(activeRun);
  const waitingTool = runningTool && isWaitingTool('tool', runningTool.toolName);
  const state = isStreaming
    ? reconnecting ? 'reconnecting' : runningTool ? 'tool' : quiet ? 'waiting' : hasAnswer ? 'answering' : running ? 'thinking' : 'waiting'
    : unreturned ? 'unreturned' : summary.outcome === 'error' ? 'failed' : summary.retries ? 'retried' : 'done';
  const liveAction = (() => {
    if (state === 'reconnecting') return t('chat.status.silentWait', {
      n: formatHandledDurationText(clockMs ?? 0, locale) || t('chat.turnUsage.zeroTime'),
    });
    if (waitingCount) return t('chat.watch.approval', { n: waitingCount });
    if (waitingTool) return t('chat.trace.awaiting');
    if (runningTool?.block) return liveToolLabel(runningTool.block, t);
    if (state === 'answering') return memberName ? t('chat.status.groupReplying', { name: memberName }) : t('chat.trace.pill.answering');
    if (state === 'thinking') return t('chat.status.thinking');
    return t('chat.flow.waitingNext');
  })();

  const [manualFold, setManualFold] = useState<Record<string, boolean>>({});

  /** 每一步的明细独立展开。 */
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const toggleRow = useCallback((activityId: string, id: string, open: boolean, standalone = false) => {
    // 流式的单条思考可能变成多步活动。此时既保留组开关，也保留这条详情的开关。
    if (standalone || !open) setManualFold(previous => ({ ...previous, [activityId]: open }));
    setOpenIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  // Streaming combines several activity groups. Preserve their original ids so
  // opening a step survives the transition back to the final, interleaved view.
  const groupOfStep = useMemo(() => {
    if (!isStreaming) return;
    const ids = new Map<string, string>();
    for (const entry of progress) {
      if (entry.kind === 'activity') for (const item of entry.items) ids.set(item.id, entry.id);
    }
    return ids;
  }, [isStreaming, progress]);

  if (steps.length === 0 && !hasAnswer) return null;

  // One stable disclosure follows the current run. Keep prose outside the folded steps.
  // Completed replies retain their original interleaving of prose and activity groups.
  const visibleProgress: TimelineEntry[] = isStreaming && liveSteps.length ? [
    ...progress.filter(entry => entry.kind !== 'activity'),
    { kind: 'activity', id: liveSteps[0].id, items: liveSteps, summary },
  ] : progress;
  const lastActivity = visibleProgress.reduce<string | undefined>((last, item) => item.kind === 'activity' ? item.id : last, undefined);
  const timeline = [...visibleProgress, ...answer];

  return (
    <div
      className="pf"
      data-flow
      data-flow-state={isStreaming ? 'running' : 'done'}
      data-flow-pill={state}
    >
      {timeline.map(entry => {
        if (entry.kind === 'supplement') return renderSupplement(entry.block, entry.index);
        if (entry.kind === 'text') {
          if (!entry.text.trim()) return null;
          const writing = isStreaming && entry.answer && entry === answer[answer.length - 1];
          return (
            <div className="pf-prose tc-answer min-w-0 max-w-full break-words" key={entry.id}
              data-flow-answer={entry.answer || undefined} data-flow-narration={!entry.answer || undefined}>
              <AnswerMarkdown text={entry.text} streaming={writing} cwd={cwd} at={at} sessionId={sessionId}
                messageId={messageId} live={isStreaming} />
            </div>
          );
        }
        const isLast = entry.id === lastActivity;
        const active = isStreaming && isLast;
        const single = entry.items.length === 1 && entry.items[0].kind === 'thinking' ? entry.items[0] : undefined;
        const hidden = !!single?.thinking?.redacted;
        const thought = hidden ? '' : single?.thinking?.text ?? '';
        const expandable = !single || !!thought.trim();
        const folded = !expandable || (single ? !openIds.has(single.id) : manualFold[entry.id] ?? true);
        const Header = expandable ? 'button' : 'div';
        const stepsId = `${timelineId}-${entry.id}`;
        const activity = entry.summary;
        const tools = entry.items.filter(item => item.kind === 'tool');
        const count = tools.length;
        const commands = tools.filter(item => SHELL_TOOL_NAMES.has(item.toolName)).length;
        const reads = new Set(tools.filter(item => item.verb === '已读取' && item.path && item.status === 'done')
          .map(item => item.path)).size;
        const stepCount = entry.items.length;
        const title = [
          activity.editedFiles.length ? t('chat.trace.summary.edited', { n: activity.editedFiles.length }) : '',
          !activity.editedFiles.length && reads ? t('chat.trace.summary.read', { n: reads }) : '',
          commands ? t('chat.flow.commandsRan', { n: commands }) : '',
        ].filter(Boolean).join(locale === 'zh' ? '，' : ', ') ||
          (count ? t('chat.flow.activity') : single ? t('chat.flow.thought') : t('chat.trace.stepsCount', { n: entry.items.length }));
        const incomplete = unfinished && isLast;
        const label = incomplete ? t('chat.watch.incomplete', { n: missingTools }) :
          hidden ? t('chat.trace.redacted') : active ? liveAction : title;
        const stepTime = single && !hidden && !active ? formatStepDuration(single.durationMs) : null;
        const showClock = !active && isLast && clockText && (!stepTime || !!durationMs && durationMs !== single?.durationMs);
        const ActivityIcon = active || !tools.length ? SquareEqual :
          flowIcon('tool', activity.editedFiles.length ? 'edit' : reads ? 'read' : commands ? 'shell' : tools[0].toolName);
        const missing = activity.outcome === 'interrupted' || entry.items.some(item => item.completion === 'missing');
        const outcome = missing ? t('chat.trace.noResult') : activity.outcome === 'error'
          ? t('chat.trace.outcome.error') : activity.retries > 0 ? t('chat.trace.outcome.okRetried', { n: activity.retries }) : '';
        const diff = activity.diff;

        return (
          <div className="pf-activity" key={entry.id} data-stream-status={active || undefined}
            data-flow-row={single?.id} data-flow-row-kind={single?.kind} data-flow-row-state={single?.status}
            data-stream-phase={active ? state : undefined} data-reconnecting={active && reconnecting || undefined}>
            <Header type={expandable ? 'button' : undefined} className="pf-steps-bar" data-flow-summary
              aria-expanded={expandable ? !folded : undefined}
              aria-controls={folded ? undefined : stepsId}
              title={hidden ? t('chat.trace.redactedReason') : label}
              onClick={!expandable ? undefined : single ? () => toggleRow(entry.id, single.id, openIds.has(single.id), true)
                : () => setManualFold(previous => ({ ...previous, [entry.id]: !folded }))}>
              <ActivityIcon size={16} strokeWidth={1.75} className="pf-activity-icon" aria-hidden="true" />
              <span className="pf-trace-summary pf-verb">
                {active && !reconnecting ? <StreamPhaseText text={label}
                  moving={!hidden && !waitingCount && !waitingTool && !quiet && state !== 'waiting'} /> : label}
              </span>
              {!hidden && single?.thinking?.format === 'summary' && <SummaryBadge />}
              {stepTime && <span className="pf-meta" data-flow-clock={isLast && !showClock ? single?.durationMs : undefined}>{stepTime}</span>}
              {expandable && <ChevronRight size={14} strokeWidth={1.75} className="pf-chev" aria-hidden="true" />}
              {!active && !incomplete && outcome && <span className="pf-outcome">{outcome}</span>}
              {!active && folded && !single && count > 0 && stepCount !== commands && <span className="pf-count">{t('chat.trace.stepsCount', { n: stepCount })}</span>}
              {!active && (diff.added > 0 || diff.removed > 0) && (
                <span className="pf-diff" data-flow-diff-total={`+${diff.added} -${diff.removed}`}>
                  <span className="pf-diff-add">+{diff.added}</span>
                  <span className="pf-diff-del">-{diff.removed}</span>
                </span>
              )}
            </Header>
            {active && state !== 'reconnecting' && clockMs != null &&
              <span className="pf-time tabular-nums" aria-live="off" data-flow-clock={clockMs}>{formatHandledDurationText(clockMs, locale) || t('chat.turnUsage.zeroTime')}</span>}
            {showClock &&
              <span className="pf-time" data-flow-clock={clockMs}>{clockText}</span>}
            {!folded && (single ? <ThinkingNote id={stepsId} text={thought} /> : <div className="pf-steps" id={stepsId} data-flow-steps data-long-trace={stepCount > 60 || undefined}>
              {entry.items.map(item => (
                <FlowRow key={item.id} item={item} cwd={cwd} open={openIds.has(item.id)} onToggle={toggleRow}
                  sessionId={sessionId} messageId={messageId}
                  approval={!!item.block?.toolId && pendingTools?.has(item.block.toolId)}
                  activityId={groupOfStep?.get(item.id) ?? entry.id}
                  liveTick={item.kind === 'thinking' && item.status === 'running' ? tick : undefined} />
              ))}
            </div>)}
          </div>
        );
      })}
    </div>
  );
}

function SummaryBadge() {
  const { t } = useTranslation();
  return <span className="pf-badge" data-flow-think-badge="summary">{t('chat.trace.summaryBadge')}</span>;
}

function ThinkingNote({ id, text }: { id: string; text: string }) {
  const { t } = useTranslation();
  const [full, setFull] = useState(false);
  const clipped = !full && text.length > THINK_NOTE_LIMIT;
  return <div id={id} className="pf-think-note" data-flow-think-note>
    <TraceMarkdown text={clipped ? text.slice(0, THINK_NOTE_LIMIT) + '…' : text} />
    {clipped && <button type="button" className="pf-show-more" onClick={() => setFull(true)}>{t('chat.flow.showMore')}</button>}
  </div>;
}

function ToolCopy({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation();
  return <button type="button" className="pf-copy" aria-label={label} title={label} onClick={async () => {
    if (await copyText(value)) void MessagePlugin.success(t('chat.copy.done'));
    else void MessagePlugin.error(t('chat.review.editor.copyFailed'));
  }}>
    <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
  </button>;
}

/** 只缩短显示值。按目录边界匹配，保留工作区外路径和原始复制值。 */
function displayPath(path: string, cwd?: string) {
  if (!cwd) return path;
  const file = path.replace(/\\/g, '/');
  const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  const prefix = file.slice(0, root.length);
  const inside = /^[a-z]:\/|^\/\//i.test(root)
    ? prefix.toLowerCase() === root.toLowerCase() : prefix === root;
  return inside && file.length > root.length ? file.slice(root.length) : path;
}

function ToolPath({ path, cwd }: { path: string; cwd?: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const short = displayPath(path, cwd);
  const split = Math.max(short.lastIndexOf('/'), short.lastIndexOf('\\')) + 1;
  if (path === short && path.length <= 24) {
    return <div className="pf-tool-head">
      <code data-flow-path>{path}</code>
      <ToolCopy label={t('chat.answer.copyPath')} value={path} />
    </div>;
  }
  return <div className="pf-tool-head">
    <button type="button" className="pf-path" title={path} aria-expanded={expanded}
      aria-label={t(expanded ? 'chat.trace.hidePath' : 'chat.trace.showPath') + ' ' + path}
      onClick={() => setExpanded(!expanded)} data-flow-path>
      <ChevronRight size={14} className="pf-chev" aria-hidden="true" />
      {expanded ? <span>{path}</span> : <span className="pf-path-short">
        {split > 0 && <span className="pf-path-dir">{short.slice(0, split)}</span>}
        <span className="pf-path-name">{short.slice(split)}</span>
      </span>}
    </button>
    <ToolCopy label={t('chat.answer.copyPath')} value={path} />
  </div>;
}

type OutputRead = { block: ToolBlock; url: string; output?: string };
const savedOutputs = new WeakMap<ToolBlock, OutputRead>();

function ToolResult({ block, sessionId, messageId, running, hunks, children }: {
  block: ToolBlock;
  sessionId?: string | null;
  messageId?: string;
  running: boolean;
  hunks: DiffHunk[] | null;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const index = block.deferredOutputIndex;
  const url = block.output === undefined && index !== undefined && sessionId && messageId
    ? `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/tool-output?` +
      new URLSearchParams({ index: String(index), blockId: block.id })
    : undefined;
  const [response, setResponse] = useState<OutputRead>();
  const saved = response?.block === block ? response : savedOutputs.get(block);
  const current = saved?.url === url ? saved : undefined;
  const output = block.output ?? current?.output;

  useEffect(() => {
    if (!url || current) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.get(url, { signal, cache: 'no-store' }).then(async res => {
      const data = res.ok ? await res.json() : null;
      if (signal.aborted) return;
      if (typeof data?.output !== 'string') throw new Error('Missing tool output');
      const value = { block, url, output: data.output };
      savedOutputs.set(block, value);
      setResponse(value);
    }).catch(() => {
      if (!signal.aborted) setResponse({ block, url });
    });
    return () => controller.abort();
  }, [block, url, current]);

  return <>
    <div className="pf-tool-body">
      {hunks && <div className="pf-tool-part">{renderDetailLines(detailOfEdit(hunks))}</div>}
      <section className="pf-tool-part" aria-label={t('chat.trace.output')}>
        {output ? <pre data-flow-output tabIndex={0}>{output}</pre>
          : url && !current ? <p role="status">{t('chat.trace.loadingOutput')}</p>
          : current && output === undefined ? <p role="alert">
            {t('chat.trace.outputLoadFailed')}{' '}
            <button type="button" className="pf-show-more" onClick={() => setResponse(undefined)}>{t('chat.error.retry')}</button>
          </p>
          : <p>{t(running ? 'chat.trace.outputting' : 'chat.flow.step.noOutput')}</p>}
      </section>
    </div>
    <div className="pf-tool-foot">
      {output && <ToolCopy label={t('chat.trace.copyOutput')} value={output} />}
      {block.outputTruncated && <span>{t('chat.flow.outputTruncated')}</span>}
      {children}
    </div>
  </>;
}

// ── 单行步骤（思考 / 工具） ─────────────────────────────────────────

const FlowRow = memo(function FlowRow({
  item,
  approval,
  cwd,
  sessionId,
  messageId,
  open,
  activityId,
  onToggle,
}: {
  item: TraceItem & { completion?: StepCompletion };
  approval?: boolean;
  cwd?: string;
  sessionId?: string | null;
  messageId?: string;
  open: boolean;
  activityId: string;
  liveTick?: number;
  onToggle: (activityId: string, id: string, open: boolean) => void;
}) {
  const { t } = useTranslation();
  const isThink = item.kind === 'thinking';
  const redacted = isThink && !!item.thinking?.redacted;
  /** 等待确认：权限类工具 → 盾牌图标 + 琥珀色（参考页 is-wait） */
  const waiting = !isThink && (approval || (item.status === 'running' && isWaitingTool('tool', item.toolName)));
  const state: RowState = waiting
    ? 'wait'
    : item.status === 'running'
      ? 'running'
      : item.status === 'error'
        ? 'error'
      : item.status === 'interrupted' || item.completion === 'missing'
          ? 'interrupted'
          : 'done';
  const running = state === 'running';
  const Icon = flowIcon(item.kind, item.toolName);

  const verbKey = item.verb === '已读取' && item.block?.status !== 'completed' ? 'chat.trace.verb.read' :
    item.verb === '调用' && SHELL_TOOL_NAMES.has(item.toolName) ? 'chat.trace.verb.run' : VERB_KEY[item.verb];
  const verb = isThink
    ? running
      ? t('chat.status.thinking')
      : t('chat.flow.thought')
    : verbKey
      ? t(verbKey)
      : item.verb;

  const target = isThink ? '' : targetOf(item);
  const hunks =
    open && !isThink && (EDIT_TOOL_NAMES.has(item.toolName) || WRITE_TOOL_NAMES.has(item.toolName))
      ? buildDiffHunks(item.toolName, item.block?.input)
      : null;
  const cmd = !isThink && SHELL_TOOL_NAMES.has(item.toolName) ? shellCommand(item.block?.input) : '';
  const path = !isThink ? item.path : undefined;

  const clickable = isThink ? !!(item.thinking?.text.trim() && !redacted) : !!item.block;
  const detailVisible = clickable && open;
  const detailId = useId();
  const StepHead = clickable ? 'button' : 'div';

  let meta = '';
  if (redacted) {
    meta = '';
  } else if (isThink) {
    // 思考行的秒数参考页是实时跳动（dur = en ?? now − st）
    if (running) {
      const startedAt = item.thinking?.startedAt ?? 0;
      meta =
        startedAt > 0
          ? formatStepDuration(Math.max(0, Date.now() - startedAt)) ?? t('chat.trace.executing')
          : t('chat.trace.executing');
    } else {
      meta = formatStepDuration(item.durationMs) ?? '';
    }
  } else if (item.block?.status === 'cancelled') {
    meta = t('chat.flow.cancelled');
  } else if (waiting) {
    meta = t('chat.trace.awaiting');
  } else if (item.completion === 'next-event') {
    meta = t('chat.watch.awaitResult');
  } else if (state === 'error') {
    const dur = formatStepDuration(item.durationMs);
    meta = dur ? `${t('chat.trace.failed')} ${dur}` : t('chat.trace.failed');
  } else if (state === 'interrupted') {
    meta = t('chat.trace.noResult');
  } else {
    meta = running ? t('chat.trace.running') : formatStepDuration(item.durationMs) ?? '';
  }

  const confirmed = state === 'done' && item.block?.status === 'completed';

  return (
    <div
      className={`pf-step is-${state}`}
      data-flow-row={item.id}
      data-flow-row-state={state}
      data-flow-row-kind={isThink ? 'thinking' : 'tool'}
      data-flow-verb={isThink ? undefined : item.verb}
    >
      <StepHead
        type={clickable ? 'button' : undefined}
        className="pf-step-head"
        data-clickable={clickable ? '1' : undefined}
        aria-expanded={clickable ? open : undefined}
        aria-controls={detailVisible ? detailId : undefined}
        onClick={clickable ? () => onToggle(activityId, item.id, open) : undefined}
      >
        <Icon className="pf-ico" size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="pf-verb">{redacted ? t('chat.trace.redacted') : verb}</span>
        {!redacted && item.thinking?.format === 'summary' && <SummaryBadge />}
        {target && <span className="pf-target" title={target}>{target}</span>}
        {clickable && <ChevronRight size={14} strokeWidth={1.75} className="pf-chev" aria-hidden="true" />}
        {item.diff && item.verb !== '已读取' && <DiffTag diff={item.diff} />}
        {meta && <span className="pf-meta">{meta}</span>}
      </StepHead>
      {detailVisible && !isThink && item.block && (
        <div id={detailId} className="pf-detail" data-flow-detail>
          {cmd ? <>
            <div className="pf-tool-head">
              <h4>Shell</h4>
              <ToolCopy label={t('chat.trace.copyCommand')} value={cmd} />
            </div>
            <pre data-flow-command tabIndex={0}>{cmd}</pre>
          </> : path ? <ToolPath path={path} cwd={cwd} /> : null}
          <ToolResult block={item.block} sessionId={sessionId} messageId={messageId} running={running} hunks={hunks}>
            {(confirmed || state === 'error' || state === 'interrupted' || item.block.status === 'cancelled') &&
              <span className="pf-tool-result" data-flow-result>
                {confirmed && <Check size={14} strokeWidth={1.75} aria-hidden="true" />}
                {confirmed ? t('chat.trace.outcome.ok') : state === 'error' ? t('chat.trace.failed') : meta}
              </span>}
          </ToolResult>
        </div>
      )}
      {detailVisible && item.thinking && <ThinkingNote id={detailId} text={item.thinking.text} />}
    </div>
  );
});

function renderDetailLines(lines: { kind: 'add' | 'del' | 'ctx'; text: string }[]) {
  const shown = lines.slice(0, DETAIL_LINE_LIMIT);
  const hidden = lines.length - shown.length;
  return (
    <>
      {shown.map((l, i) => (
        <span key={i} className={`pf-line is-${l.kind}`}>
          {l.text}
          {'\n'}
        </span>
      ))}
      {hidden > 0 && <span className="pf-line-more">…其余 {hidden} 行未显示</span>}
    </>
  );
}
