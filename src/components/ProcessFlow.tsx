/** 会话内的过程摘要、可展开的实际步骤和答案正文。 */
import { useEffect, useId, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { mergeAdjacentDuplicateTextBlocks, type Block, type TextBlock } from '../../shared/blocks';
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
import { buildTraceRows, commandPreview, isNarration, stepRows, type TraceRow } from '../trace/rows';
import type { StepCompletion } from '../trace/fold';
import { describeToolStep } from '../trace/stepSummary';
import { useTranslation, type MessageKey } from '../i18n';
import { AnswerMarkdown, TraceMarkdown } from './AnswerMarkdown';
import '../trace/processFlow.css';
import { flowIcon, isWaitingTool } from '../trace/icons';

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
  '调用': 'chat.trace.verb.call',
};

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['bash', 'shell', 'execute']);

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
    if (typeof input?.command === 'string' && input.command.trim()) return commandPreview(input.command);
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

export interface ProcessFlowProps {
  /** 一整轮的块（含思考 / 旁白 / 工具 / 答案文本）——参考页口径：一轮就是一条流 */
  blocks: readonly Block[];
  isStreaming?: boolean;
  groupMode?: boolean;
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

type TimelineEntry = { kind: 'text'; id: string; text: string; answer?: boolean } | {
  kind: 'activity'; id: string; items: (TraceItem & { completion?: StepCompletion })[];
  summary: ReturnType<typeof summarizeTrace>;
};

function timelineOf(rows: readonly TraceRow[]): TimelineEntry[] {
  const timeline: TimelineEntry[] = [];
  let items: TraceItem[] = [];
  const flush = () => {
    if (items.length) timeline.push({ kind: 'activity', id: items[0].id, items, summary: summarizeTrace(items) });
    items = [];
  };
  for (const row of rows) {
    if (!isNarration(row)) {
      items.push(row, ...row.nested);
      continue;
    }
    flush();
    const previous = timeline[timeline.length - 1];
    if (previous?.kind === 'text') previous.text += `\n\n${row.text}`;
    else timeline.push({ ...row });
  }
  flush();
  return timeline;
}

export function ProcessFlow({ blocks, isStreaming = false, groupMode = false, durationMs, cwd, at, sessionId, messageId }: ProcessFlowProps) {
  const { t, locale } = useTranslation();
  const timelineId = useId();

  // 后端去重漏网的老数据 / 跨形状重复仍可能在库里留下两份相邻正文；
  // 渲染前合掉，界面只展示一份。落库数据不动，历史可追溯。
  const visibleBlocks = useMemo(() => mergeAdjacentDuplicateTextBlocks(blocks), [blocks]);

  /** 答案 = 最后一个过程块（tool/thinking）之后的全部文本；其余文本是流内旁白 */
  let lastProcIdx = -1;
  visibleBlocks.forEach((b, i) => {
    if (b.type === 'tool' || b.type === 'thinking') lastProcIdx = i;
  });
  const answerBlocks = visibleBlocks.slice(lastProcIdx + 1).filter((b): b is TextBlock => b.type === 'text');
  const answerText = answerBlocks.map(b => b.text).join('');
  const answerId = answerBlocks.find(b => b.text.trim())?.id;
  const hasAnswer = answerId !== undefined;

  const flowBlocks = useMemo(
    () => visibleBlocks.slice(0, lastProcIdx + 1),
    [visibleBlocks, lastProcIdx]
  );
  const rows = useMemo(
    () => buildTraceRows(flowBlocks, { streaming: isStreaming, contentStarted: hasAnswer }),
    [flowBlocks, isStreaming, hasAnswer]
  );
  const progress = useMemo(() => timelineOf(rows), [rows]);
  const steps = useMemo(() => stepRows(rows), [rows]);

  /** 每秒刷新一次墙钟。 */
  const [, setTick] = useState(0);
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
    if (!Number.isFinite(start)) return durationMs ?? null;
    if (isStreaming) return Math.max(0, Date.now() - start);
    return end > start ? end - start : null;
  })();
  const clockText = clockMs != null && clockMs > 0
    ? t(isStreaming ? 'chat.flow.processing' : 'chat.flow.handled', {
        n: formatHandledDurationText(clockMs, locale ?? 'zh') ?? '',
      })
    : null;

  const runningTool = isStreaming ? [...steps].reverse().find(i => i.kind === 'tool' && i.status === 'running') : undefined;
  const runningThink = steps.some(i => i.kind === 'thinking' && i.status === 'running');
  const summary = useMemo(() => summarizeTrace(steps), [steps]);
  const unreturned = steps.length > 0 && (() => {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const it = steps[i]!;
      if (it.kind !== 'tool') continue;
      return it.completion === 'missing' || it.status === 'interrupted';
    }
    return false;
  })();

  const state = isStreaming
    ? runningTool ? 'tool' : hasAnswer ? 'answering' : runningThink ? 'thinking' : 'waiting'
    : unreturned ? 'unreturned' : summary.outcome === 'error' ? 'failed' : summary.retries ? 'retried' : 'done';
  const liveAction = (() => {
    if (runningTool?.block) {
      if (isWaitingTool('tool', runningTool.toolName)) return t('chat.trace.awaiting');
      const command = runningTool.block.input?.command;
      const step = describeToolStep(runningTool.block, typeof command === 'string' ? command : '', t);
      return t('chat.flow.runningStep', { step });
    }
    if (state === 'answering') return t('chat.trace.pill.answering');
    if (state === 'thinking') return t('chat.trace.thinkingLive');
    return t('chat.flow.waitingNext');
  })();

  const [manualFold, setManualFold] = useState<Record<string, boolean>>({});

  /** 每一步的明细独立展开。 */
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const toggleRow = (activityId: string, id: string) => {
    if (!openIds.has(id)) setManualFold(previous => ({ ...previous, [activityId]: false }));
    setOpenIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (steps.length === 0 && !hasAnswer) return null;

  const lastActivity = progress.reduce<string | undefined>((last, item) => item.kind === 'activity' ? item.id : last, undefined);
  const timeline: TimelineEntry[] = answerId !== undefined
    ? [...progress, { kind: 'text', id: answerId, text: answerText, answer: true }]
    : progress;

  return (
    <div
      className="pf"
      data-flow
      data-flow-state={isStreaming ? 'running' : 'done'}
      data-flow-pill={state}
    >
      {timeline.map(entry => {
        if (groupMode && isStreaming && (entry.kind !== 'text' || !entry.answer)) return null;
        if (entry.kind === 'text') return (
          <div className="pf-prose tc-answer min-w-0 max-w-full break-words" key={entry.id}
            data-flow-answer={entry.answer || undefined} data-flow-narration={!entry.answer || undefined}>
            <AnswerMarkdown text={entry.text} streaming={isStreaming && !!entry.answer} cwd={cwd} at={at} sessionId={sessionId}
              messageId={isStreaming ? undefined : messageId} />
            {isStreaming && entry.answer && <span className="pf-caret" aria-hidden="true" />}
          </div>
        );
        const isLast = entry.id === lastActivity;
        const active = isStreaming && isLast && !hasAnswer;
        const folded = manualFold[entry.id] ?? !active;
        const clockIsTitle = active && !folded && !!clockText;
        const stepsId = `${timelineId}-${entry.id}`;
        const activity = entry.summary;
        const count = entry.items.filter(item => item.kind === 'tool').length;
        const commands = entry.items.filter(item => item.kind === 'tool' && SHELL_TOOL_NAMES.has(item.toolName)).length;
        const stepCount = count + Number(entry.items.some(item => item.kind === 'thinking'));
        const title = [
          activity.editedFiles.length ? t('chat.trace.summary.edited', { n: activity.editedFiles.length }) : '',
          commands ? t('chat.flow.commandsRan', { n: commands }) : '',
          !activity.editedFiles.length && !commands && activity.files.length
            ? t('chat.trace.summary.read', { n: activity.files.length }) : '',
        ].filter(Boolean).join('，') || (count ? t('chat.flow.activity') : t('chat.trace.thinking'));
        const missing = activity.outcome === 'interrupted' || entry.items.some(item => item.completion === 'missing');
        const outcome = missing ? t('chat.trace.noResult') : activity.outcome === 'error'
          ? t('chat.trace.outcome.error') : activity.retries > 0 ? t('chat.trace.outcome.okRetried', { n: activity.retries }) : '';
        const diff = activity.diff;

        return (
          <div className="pf-activity" key={entry.id}>
            <button type="button" className="pf-steps-bar" data-flow-summary aria-expanded={!folded}
              aria-controls={folded ? undefined : stepsId}
              onClick={() => setManualFold(previous => ({ ...previous, [entry.id]: !folded }))}>
              <ChevronRight size={13} className={`pf-chev${!folded ? ' open' : ''}`} aria-hidden="true" />
              <span className="pf-trace-summary" aria-live={active && folded ? 'polite' : undefined}
                data-flow-clock={clockIsTitle ? clockMs ?? undefined : undefined}>
                {active ? (folded ? liveAction : clockText ?? t('chat.trace.executing')) : title}
              </span>
              {!active && outcome && <span className="pf-trace-summary">{outcome}</span>}
              {!groupMode && isLast && clockText && !clockIsTitle && <span className="pf-time" data-flow-clock={clockMs ?? undefined}>{clockText}</span>}
              {folded && stepCount > 0 && stepCount !== commands && <span className="pf-count">{t('chat.trace.stepsCount', { n: stepCount })}</span>}
              {(diff.added > 0 || diff.removed > 0) && (
                <span className="pf-diff" data-flow-diff-total={`+${diff.added} -${diff.removed}`}>
                  <span className="pf-diff-add">+{diff.added}</span>
                  <span className="pf-diff-del">-{diff.removed}</span>
                </span>
              )}
            </button>
            {!folded && <div className="pf-steps" id={stepsId} data-flow-steps>
              {entry.items.map(item => (
                <FlowRow key={item.id} item={item} open={openIds.has(item.id)} onToggle={() => toggleRow(entry.id, item.id)} />
              ))}
            </div>}
          </div>
        );
      })}
    </div>
  );
}

// ── 单行步骤（思考 / 工具） ─────────────────────────────────────────

function FlowRow({
  item,
  open,
  onToggle,
}: {
  item: TraceItem & { completion?: StepCompletion };
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const isThink = item.kind === 'thinking';
  const redacted = isThink && !!item.thinking?.redacted;
  /** 等待确认：权限类工具 → 盾牌图标 + 琥珀色（参考页 is-wait） */
  const waiting = !isThink && isWaitingTool('tool', item.toolName);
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
  const Icon = flowIcon(isThink ? 'thinking' : 'tool', item.toolName, typeof item.block?.input?.command === 'string' ? item.block.input.command : '');

  const verb = isThink
    ? running
      ? t('chat.trace.thinkingLive')
      : t('chat.trace.verb.thinking')
    : VERB_KEY[item.verb]
      ? t(VERB_KEY[item.verb])
      : item.verb;

  const target = isThink ? '' : targetOf(item);
  const hunks =
    !isThink && (EDIT_TOOL_NAMES.has(item.toolName) || WRITE_TOOL_NAMES.has(item.toolName))
      ? buildDiffHunks(item.toolName, item.block?.input)
      : null;
  const cmd =
    !isThink && SHELL_TOOL_NAMES.has(item.toolName)
      ? typeof item.block?.input?.command === 'string'
        ? item.block.input.command
        : ''
      : '';
  const output = !isThink ? item.block?.output ?? '' : '';
  const path = !isThink ? item.path : undefined;

  const clickable = isThink ? !!(item.thinking?.text && !redacted) : !!item.block;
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
  } else if (waiting) {
    meta = t('chat.trace.awaiting');
  } else if (state === 'error') {
    const dur = formatStepDuration(item.durationMs);
    meta = dur ? `${t('chat.trace.failed')} ${dur}` : t('chat.trace.failed');
  } else if (state === 'interrupted') {
    meta = t('chat.trace.noResult');
  } else {
    meta = running ? t('chat.trace.running') : formatStepDuration(item.durationMs) ?? '';
  }

  const thinkText = isThink ? item.thinking?.text ?? '' : '';
  const thinkNoteVisible = isThink && open && !!thinkText && !redacted;
  // A126：summary = 厂商只给了摘要，必须标注——否则用户以为看到了完整思维链
  const isSummary = isThink && item.thinking?.format === 'summary';

  return (
    <div
      className={`pf-step is-${state}`}
      data-flow-row={item.id}
      data-flow-row-state={state}
      data-flow-row-kind={isThink ? 'thinking' : 'tool'}
      data-flow-verb={isThink ? undefined : item.verb}
    >
      <Icon className="pf-ico" size={14} strokeWidth={1.75} aria-hidden="true" />
      <StepHead
        type={clickable ? 'button' : undefined}
        className="pf-step-head"
        data-clickable={clickable ? '1' : undefined}
        aria-expanded={clickable ? open : undefined}
        aria-controls={detailVisible ? detailId : undefined}
        onClick={clickable ? onToggle : undefined}
      >
        <span className="pf-verb">{redacted ? t('chat.trace.redacted') : verb}</span>
        {isSummary && (
          <span className="pf-badge" data-flow-think-badge="summary" title={t('chat.trace.summaryBadge')}>
            {t('chat.trace.summaryBadge')}
          </span>
        )}
        {target && <span className="pf-target" title={target}>{target}</span>}
        {item.diff && <DiffTag diff={item.diff} />}
        {meta && <span className="pf-meta">{meta}</span>}
        {clickable && <ChevronRight size={13} className="pf-disclosure" aria-hidden="true" />}
      </StepHead>
      {detailVisible && !isThink && (
        <div id={detailId} className="pf-detail" data-flow-detail>
          {(cmd || path) && (
            <section className="pf-tool-part">
              <h4>{t('chat.trace.input')}</h4>
              <pre data-flow-command={cmd ? '' : undefined} tabIndex={0}>{cmd || path}</pre>
            </section>
          )}
          {hunks && <div className="pf-tool-part">{renderDetailLines(detailOfEdit(hunks))}</div>}
          <section className="pf-tool-part">
            <h4>{t('chat.trace.output')}</h4>
            {output ? <pre data-flow-output tabIndex={0}>{output}</pre>
              : <p>{t(running ? 'chat.trace.outputting' : 'chat.flow.step.noOutput')}</p>}
            {item.block?.outputTruncated && <p>{t('chat.flow.outputTruncated')}</p>}
          </section>
        </div>
      )}
      {thinkNoteVisible && (
        <div id={detailId} className="pf-think-note" data-flow-think-note>
          <TraceMarkdown text={thinkText.length > THINK_NOTE_LIMIT ? `${thinkText.slice(0, THINK_NOTE_LIMIT)}…` : thinkText} />
        </div>
      )}
    </div>
  );
}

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
