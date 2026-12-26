import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loading, MessagePlugin } from 'tdesign-react';
import { ArrowLeftRight, ArrowRight, Brain, ChevronRight, CircleAlert, ClipboardCheck, Copy, FileText, Forward, GitBranch, LogIn, PencilLine, Quote, RefreshCw, Repeat2, Share2, TextSelect, Image as ImageIcon } from 'lucide-react';
import { Message, Model, RegisteredAgent, Block, ThinkingBlock, ToolBlock, SessionSwitch } from '../types';
import { legacyToBlocks, runActivity, textOfBlocks } from '../../shared/blocks';
import { AgentTrace } from './AgentTrace';
import { ProcessFlow } from './ProcessFlow';
import { canGroupProcess } from '../trace/rows';
import { shouldFoldProcess } from '../trace/fold';
import { formatHandledDurationText, hasFileEdits } from '../../shared/trace';
import { RoundAudit } from './RoundAudit';
import { TurnReviewButton } from './TurnReview';
import { ReviewChatMessages } from './ReviewFollowUp';
import { GroupAgentCheck } from './GroupAgentCheck';
import { ProviderReceipt } from './ProviderReceipt';
import { hideFormulaEvidence } from '../../shared/formula-review';
import { useVerifications } from '../hooks/useVerifications';
import { installCherryCodeIconFix } from './cherryCodeIcon';
import { installAnswerLinkDecor } from '../answer/linkDecor';
import { AgentAvatar } from './AgentAvatar';
import { ModelAvatar } from './ModelAvatar';
import { ClabAvatar } from './ClabAvatar';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE } from '../../shared/assistant-session';
import { AVATAR_SIZE } from '../avatarStyle';
import { UserAvatar } from './UserAvatar';
import { useUserProfile } from '../userProfile';
import { ImageBubble } from './ImageBubble';
import { UserMessageAttachments } from './UserMessageAttachments';
import { splitChatAttachments } from '../../shared/pasted-image';
import { AnswerFigure, AnswerMarkdown } from './AnswerMarkdown';
import { ChatImageGallery } from './ChatImageGallery';
import { hostOf, readAnswerDocument, sanitizeHttpUrl } from '../answer/renderPlan';
import { chatAudioFile, chatDocumentFile } from '../../shared/chat-media';
import { AnswerAudio } from './AnswerAudio';
import { AnswerLinkCards } from './AnswerResources';
import { chatVideoFile } from '../../shared/chat-video';
import { chatImageFile } from '../../shared/markdown-image';
import { AnswerVideo } from './AnswerVideo';
import { SMOOTH_SETTLE_MS } from '../hooks/useSmoothText';
import { historyHeight, useMessageWindow, type HistoryListeners } from '../hooks/useMessageWindow';
import { TypingText } from './TypingText';
import { formatUsage } from '../utils/formatUsage';
import { stripEmoji } from '../utils/plainText';
import { useTranslation } from '../i18n';
import { KbAnswerCitations } from './kb/KbAnswerCitations';
import { useAgentLogin } from '../agentLogin';
import { LoginTerminalDialog } from './LoginTerminalDialog';
import { PermissionDock } from './PermissionDock';
import { ParticleStatusOrb } from './ParticleStatusOrb';
import { chatFailureOf, hasContentOutsideFailure, withoutFailureEcho } from '../utils/chatFailure';
import { parseZcodeModelId, ZCODE_NATIVE_MODEL } from '../../shared/zcode-model';

/* ── 消息呈现（A33）─────────────────────────────────────────────────────
 *
 * 呈现形态：思考过程折叠在上、答案全宽、操作行贴底。
 * 新部件全部做成展示层：秒数 tick、按钮反馈各自持状态，与消息数据流
 * （rAF 批刷 / 断线续传 / 服务端投影）互不干扰 —— 那套一行不动。
 * ────────────────────────────────────────────────────────────────────── */

/** 流式已用秒数：active 时每秒 tick，停表即清定时器 */
function useElapsed(startedAt: number | undefined, active: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  if (!startedAt) return null;
  return Math.max(0, Math.round((now - startedAt) / 1000));
}

/**
 * S2-4 / S1-2：本轮总耗时按界面语言格式化 —— 2026-11-20 起收口到
 * shared/trace.formatHandledDurationText（全站唯一出口，用量小字/状态行/
 * 头部同一份），本文件不再持有本地实现。
 */

function hasInlineProcess(blocks: readonly Block[] = []) {
  return blocks.some(block => block.type === 'tool' || block.type === 'thinking') &&
    blocks.every(block => block.type === 'raw' || block.type === 'tool' || block.type === 'thinking' || block.type === 'text');
}

/**
 * 思考块。
 *
 * 「原 Agent 给什么，前端就展示什么」—— 三种能力状态必须长得不一样：
 *   raw      完整推理链，正文收在浅灰圆角卡片里（2026-10-30 起改版：
 *            不再是左细线铺开，灰卡把「这是过程」与答案正文分开）；
 *   summary  只有厂商摘要，挂「摘要」角标（不标就会让人以为看到了完整思维链）；
 *   未提供   根本不渲染 —— 本组件只在存在 thinking 块时被调用。
 *
 * 展开策略（2026-10-26 既定口径，覆盖 A 的「最新一条默认展开」）：
 *   1. 正在流的思考 → 展开（此刻它就是正文）；
 *   2. 这条消息已经有答案正文 → 折叠。答案出现了，过程就该让位 —— 一屏里
 *      思考 + 轨迹 + diff 全铺开，答案会被挤到屏幕外；
 *   3. 其余（历史、无正文）→ 折叠。
 *
 * `<details>` 的 open 直接写 `!collapse && (streaming || defaultOpen)`：
 * React 只在 prop 值变化时写 DOM，值不变就不会覆盖用户的手动折叠 / 展开。
 * 所以「答案开始流」这一跳会把思考从 open 翻成 closed（true→false，写 DOM），
 * 之后用户再点开，prop 不变 → 不写 DOM → 用户的选择保留。
 * 别在这里改成受控 state —— 那会把用户的选择吃掉。
 */
function ThinkingView({
  block,
  defaultOpen = false,
  collapse = false,
}: {
  block: ThinkingBlock;
  defaultOpen?: boolean;
  collapse?: boolean;
}) {
  const { t } = useTranslation();
  const streaming = block.state === 'streaming';
  const live = useElapsed(block.startedAt, streaming);
  const secs =
    block.endedAt && block.startedAt
      ? Math.max(0, Math.round((block.endedAt - block.startedAt) / 1000))
      : null;

  return (
    <details
      className="tc-thinking tc-think mb-2"
      open={!collapse && (streaming || defaultOpen)}
      data-think-format={block.format}
    >
      <summary className="cursor-pointer select-none">
        {streaming ? (
          <Loading size="small" />
        ) : (
          <Brain size={13} style={{ flexShrink: 0 }} />
        )}
        <span className="tc-think-title">{streaming ? t('chat.thinking.live') : t('chat.thinking.title')}</span>
        {streaming ? (
          <span className="tc-think-meta">{t('chat.thinking.used', { n: live ?? 0 })}</span>
        ) : secs != null ? (
          <span className="tc-think-meta">{t('chat.thinking.usedShort', { n: secs })}</span>
        ) : null}
        {block.format === 'summary' && <span className="tc-think-badge">{t('chat.thinking.summary')}</span>}
        <span className="tc-think-meta">{t('chat.thinking.chars', { n: block.text.length })}</span>
      </summary>
      <div className="tc-think-body whitespace-pre-wrap">
        {/* A83：思考正文在流式时逐字浮现；思考结束后传 false ——
            历史消息打开时不该「重打一遍」。 */}
        <TypingText text={block.text} animate={streaming} />
      </div>
    </details>
  );
}

/**
 * 原生事件旁路（A111）—— 数据保留，**界面不再展示**（A149）。
 *
 * A111 的初衷是「映射不到 ≠ 丢掉」：适配器认不出的原生事件不能静默消失。
 * 那部分**全部保留**，只是落点不在消息流里了：
 *   · `RunProjector` 仍然把它们聚合成 `raw` 块，随消息一起落库；
 *   · 用户侧要查时，`data/chat.db` 的 blocks 里原样在。
 *
 * 为什么撤掉展示：用户实测反馈那一行 `原生事件 7 条 sc/system/status · sid=…`
 * 紧贴在 Agent 头像下面，是整条消息的第一行 —— 它是一句**调试信息**，
 * 而绝大多数会话里它长得像「这条消息出错了」。展示成本恒定、收益只在
 * 排查那一次，所以从消息流里拿掉；块本身不动，将来要做一个「开发者面板」
 * 再把它挂上去，不需要动投影层。`renderBlock` 的 `raw` 分支见下。
 */

/**
 * 回合状态行（A34 → 2026-11-19 星轨粒子环降噪改版）。
 *
 * 文案不用任何厂商的专属说法，改成中性的「正在处理」，
 * 并按**分阶段语义**给状态行不同文案：
 *   thinking → 正在思考 / tool → 正在调用 <name> / writing → 正在生成
 *   idle（刚发出、还没有块）→ 正在处理
 * 阶段由 shared/blocks 的 runActivity() 推导，前后端同一套判据。
 *
 * 指示器采用**星轨粒子环**（ParticleStatusOrb，16px 盒 / 12 颗）：
 * 空心窄环 + 局部亮弧，与 13px 状态文案同层级。三态：
 *   · working —— 灰色星轨缓慢流转 + 轻呼吸，阶段文案 + 「用时 N 秒」每秒跳动；
 *   · silent  —— 静默 >60s（C8 看门狗，信号即 reconnecting）粒子转橙 +
 *                「已等待 N 秒（未收到内容）」，不假装还在正常生成；
 *   · done    —— 回合结束（完成 / 停止）后本行多留 ~800ms：粒子向外扩散
 *                淡出，文案定格「已处理 X 秒」，随后整行交还操作行。
 *                总耗时口径不动（S1-2 单口径）：优先 message.durationMs
 *                （服务端 run_end 盖章，与消息头部同一个
 *                formatHandledDurationText），停止没有 durationMs 时才
 *                退回「回合起点 → 散开瞬间」的本机计时。
 */
function StreamStatus({
  startedAt,
  blocks,
  imageMode,
  reconnecting,
  ended,
  endedAt,
  durationMs,
  groupAgentName,
}: {
  startedAt?: number;
  blocks?: readonly Block[];
  imageMode?: boolean;
  /** C8：SSE 静默超时后的重连中（看门狗信号）→ 粒子转橙 + 已等待文案 */
  reconnecting?: boolean;
  /** 回合已结束：粒子散开定格（~800ms 过渡，由 TurnStatusSlot 控制卸载） */
  ended?: boolean;
  /** 散开那一瞬的时钟：停止的回合没有服务端 durationMs，用它兜底计总时长 */
  endedAt?: number;
  durationMs?: number;
  groupAgentName?: string;
}) {
  const { t, locale } = useTranslation();
  const elapsed = useElapsed(startedAt, !ended);
  const elapsedText = formatHandledDurationText((elapsed ?? 0) * 1000, locale) || t('chat.turnUsage.zeroTime');
  const activity = imageMode ? 'image' : runActivity(blocks ?? []);
  /** 2026-11-21 对齐 ZCode：状态行改**计时器语义**（「工作中 · 累计时长」
      固定不变），「正在思考/调用什么」由上方活跃步骤行表达 —— 动作信息
      不再在这里与活跃行重复。生图模式保留专属文案。 */
  const label = imageMode
    ? t('chat.status.image')
    : t('chat.status.workingShort');

  /** 散开定格的总耗时（S1-2 单口径）：run_end 的 durationMs 优先 */
  const settleMs = (() => {
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
      return durationMs;
    }
    const measured = endedAt != null && startedAt ? endedAt - startedAt : 0;
    // 停止链路至少一次网络往返：钳到 1s 起，避免「已处理 0 秒」的边界态
    return Math.max(1000, measured);
  })();

  return (
    <span
      className="mt-1.5 flex items-center gap-1.5 text-body"
      /* 与下方操作行同槽位：`.tc-actions` 是 28px + `mt-0.5`，这里补上同样的
         上边距与最小高度，回合结束那一帧「状态行 → 操作行」才是纯内容替换，
         不再矮/高一档（24 + 6 与 28 + 2 同高 = 30px）。
         字号 13px（text-body）、颜色次级灰：这一行是「它现在在干什么」，
         属于实时状态而不是脚注。粒子环同步收到 16px，与字号同层级。 */
      style={{ color: 'var(--td-text-color-secondary)', minHeight: 24 }}
      data-stream-status
      data-reconnecting={reconnecting ? 'true' : undefined}
      data-stream-phase={reconnecting ? 'reconnecting' : ended ? 'done' : activity}
    >
      {/* 星轨粒子环（纯装饰，状态语义由文字承担，故 aria-hidden）：
          working 灰色亮弧流转、silent 转橙、done 散开淡出。 */}
      <ParticleStatusOrb state={ended ? 'done' : reconnecting ? 'silent' : 'working'} size={16} />
      {ended ? (
        /* 散开定格：粒子散开淡出的同时文案落到总耗时。不走打字机 ——
           这 800ms 是一次「收尾」，不是新内容。 */
        <span data-stream-settled="true">
          {t('chat.msg.handled', { duration: formatHandledDurationText(settleMs, locale) ?? '' })}
        </span>
      ) : reconnecting ? (
        /* 静默 >60s（看门狗）：已等待 N（未收到内容）。每秒递增，
           不包 TypingText —— 与「用时 N」同一理由，避免整行每秒重打。
           2026-11-20：耗时统一走 formatHandledDurationText（<1 分按秒、
           ≥1 分分+秒），状态行不再独走「N 秒」裸口径。 */
        <span>{t('chat.status.silentWait', { n: elapsedText })}</span>
      ) : groupAgentName ? (
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span>{t('chat.status.groupReplying', { name: groupAgentName })}</span>
          <span className="tabular-nums">{elapsedText}</span>
        </span>
      ) : (
        <span>
          {/* A83：阶段文案走打字机（模糊渐显 + 逐字错开）。
              只包 label、不包后面的「用时 N」—— 那个数字每秒都变，
              一起包进去会让整行每秒重打一遍（startsWith 断在数字上）。
              阶段切换（思考 → 调用工具 → 生成）时才重播，正好对应
              「换了一件事在做」这个语义。

              ⚠️ 外层必须再套一个 span：这一行是 `flex items-center gap-1.5`，
              两个 span 直接并排会被 gap 撑出 6px，渲染成「正在思考 ，用时 0 秒」
              （逗号前多一个空格）。套一层之后 gap 只作用在「指示灯 ↔ 文字」之间，
              文字内部是普通行内流，标点紧贴。 */}
          <TypingText text={label} />
          <span>{t('chat.status.elapsed', { n: formatHandledDurationText((elapsed ?? 0) * 1000, locale) ?? '' })}</span>
        </span>
      )}
    </span>
  );
}

/** 粒子散开定格的驻留时长（ms）。与光标行收尾（CURSOR_RETIRE_MS = 160）、
    占位收拢（PLACEHOLDER_RETIRE_MS = 220）同一量级 —— 读起来是一次动作。 */
const ORB_SETTLE_MS = 800;

/**
 * 回合状态行的槽位守卫（粒子状态行的落点，2026-11-18）。
 *
 * 为什么需要单独一层：`message.isStreaming` 翻 false 的那一帧 StreamStatus
 * 就会被卸载，粒子没有散开的机会。这一层**始终在场**（含历史消息）、内部管
 * 过渡 —— 回合活着渲染状态行；回合刚结束渲染 ~800ms 的散开定格；其余时刻
 * 返回 null 不占 DOM。粒子只在回合进行中（+ 收尾 800ms）出现，S1-2 的
 * 「已处理 X 秒」口径不新增计时器。
 *
 * 挂载时回合就已结束（历史消息 / 刷新恢复）不播散开动画 —— 与
 * StreamCursorLine 的「挂载即 settle」同一规则：没有「从有到无」可延续。
 */
function TurnStatusSlot({
  message,
  imageMode,
  groupAgentName,
  onSettleChange,
}: {
  message: Message;
  imageMode: boolean;
  groupAgentName?: string;
  /**
   * 向父层（MessageRow）同步「散开定格是否在播」。父层用它把操作行 /
   * 核对行 / 用量行**等到定格播完再挂载** —— 否则回合结束那一帧这三行
   * 先出现、800ms 后定格行又卸载，同一个位置跳两次。
   */
  onSettleChange?: (settling: boolean) => void;
}) {
  /** 回合进行中：气泡还挂着流式标记、且没有失败 */
  const active = !!message.isStreaming && !message.error;
  /** true = 回合刚结束，正在播散开定格 */
  const [settle, setSettle] = useState(false);
  /** 散开那一刻的时钟（停止的回合没有服务端 durationMs，用它计总时长） */
  const [endedAt, setEndedAt] = useState<number | undefined>(undefined);
  const prevActive = useRef(active);

  useEffect(() => {
    onSettleChange?.(settle);
  }, [settle, onSettleChange]);

  useEffect(() => {
    const was = prevActive.current;
    prevActive.current = active;
    if (active) {
      setSettle(false);
      setEndedAt(undefined);
      return;
    }
    if (!was || groupAgentName) return;
    if (message.error) return; // 失败回合：错误卡当帧接管，不散开
    setEndedAt(Date.now());
    setSettle(true);
    const timer = setTimeout(() => setSettle(false), ORB_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [active, groupAgentName, message.error]);

  if (!active && !settle) return null;
  // 2026-11-22 改版：单聊过程回合（块 ∈ raw/tool/thinking/text 且含过程块）
  // 由 ProcessFlow 的整轮时钟接管（「处理中/已处理 X 秒」），粒子状态行退场——
  // 「已工作 X 秒 + 工作中 X 秒」两套计时器并存正是被推翻的旧形态。
  // 群聊叙述（note）/ 生图 / 含图消息不走流程，状态行照旧。
  if (!groupAgentName && !imageMode && hasInlineProcess(message.blocks)) return null;
  return (
    <StreamStatus
      startedAt={message.timestamp?.getTime()}
      blocks={message.blocks}
      imageMode={imageMode}
      reconnecting={message.reconnecting}
      ended={!active}
      endedAt={endedAt}
      durationMs={message.durationMs}
      groupAgentName={groupAgentName}
    />
  );
}

/**
 * 正文末尾的流式光标行。
 *
 * 三个阶段：
 *   · `live`   —— 正在流式，显示闪烁光标；
 *   · `settle` —— 刚流完、正文还在收尾追赶（见 `SMOOTH_SETTLE_MS`），
 *                光标留到追完，随后把这一行的高度收到 0 再卸载；
 *   · `none`   —— 不占行。
 *
 * 这一行是紧跟块级 markdown 宿主之后的行盒，实测正好 1lh = 24.5px。以前
 * 收尾时只把字形藏起来、行盒永远留着 —— 于是每条「最后一轮」的回答底下，
 * 正文最后一行到操作行之间都多出这一整行空白（与末段 margin、列间距叠加
 * 就是用户看到的约 30px）。现在流式收尾仍保留 160ms 等正文追完，然后做
 * 160ms 高度收拢；历史消息挂载时就不在流式中，直接不渲染，不占一行。
 */
/** 光标行高度收拢时长（ms）。与占位收拢（StreamPlaceholder）同一档，读起来是一次动作。 */
const CURSOR_RETIRE_MS = 160;

const StreamCursorLine = memo(function StreamCursorLine({
  phase,
}: {
  phase: 'live' | 'settle' | 'none';
}) {
  // 挂载时就在流式中才显示；历史消息挂载即 settle，不占行
  const [visible, setVisible] = useState(phase === 'live');
  /**
   * 是否已经收完高度、整行卸载。
   *
   * 2026-11-15：这里从「永远留一个不可见行盒」改成「收完就卸载」。那个行盒
   * 实测正好 1lh = 24.5px —— 它才是最后一行正文与操作行之间 30px 空白里
   * 最大的一块（末段 margin 归零、列间距收到 4px、操作行 mt 2px 之后仍在）。
   * 历史消息挂载时就已经不在流式中，没有「从有到无」可延续，直接不渲染；
   * 真正的流式收尾仍先留 160ms（等正文追完）再收拢高度，不是硬跳。
   */
  const [retired, setRetired] = useState(phase !== 'live');
  const prevPhase = useRef(phase);
  useEffect(() => {
    const prev = prevPhase.current;
    prevPhase.current = phase;
    if (phase === 'live') {
      setRetired(false);
      setVisible(true);
      return;
    }
    if (phase === 'settle' && prev === 'live') {
      const hide = setTimeout(() => setVisible(false), SMOOTH_SETTLE_MS);
      const drop = setTimeout(() => setRetired(true), SMOOTH_SETTLE_MS + CURSOR_RETIRE_MS);
      return () => {
        clearTimeout(hide);
        clearTimeout(drop);
      };
    }
    setVisible(false);
    setRetired(true);
  }, [phase]);
  if (phase === 'none' || retired) return null;
  return (
    <div
      aria-hidden={visible ? undefined : true}
      style={{
        height: visible ? '1lh' : 0,
        overflow: 'hidden',
        transition: `height ${CURSOR_RETIRE_MS}ms var(--ease-tencent)`,
      }}
    >
      <span className="animate-cursor-blink ml-0.5" style={{ color: 'var(--td-brand-color)' }}>
        |
      </span>
    </div>
  );
});

/**
 * A4 首字占位，带「回合结束时的收拢」。
 *
 * 为什么要有收拢：纯工具回合（本轮没有正文）结束那一帧原本同时发生三件事 ——
 * 轨迹收起（约 220ms 动画）、状态行换成操作行（+9.5px）、这个 57.4px 的占位
 * 瞬间消失。位移彼此方向相反、且有一个是瞬时的，读起来就是「抖一下」。
 *
 * 现在占位不再瞬删：回合因「没产出正文」而结束时，把它和轨迹同向、同时长地
 * 高度收拢到 0（字形立即隐藏），三件事里最大的一件（轨迹折叠）成为唯一的主导
 * 位移，占位的 57.4px 融进同一次收拢里，不再单独跳一帧。
 *
 * 因「首字到达」而退出时不走收拢：真实正文会接管这个槽位，高度本来就连续，
 * 再收拢反而会在正文下方挤出一段空白。
 */
const PLACEHOLDER_RETIRE_MS = 220; // 与 AgentTrace 的 FOLD_MS 对齐

const StreamPlaceholder = memo(function StreamPlaceholder({
  active,
  retire,
}: {
  active: boolean;
  retire: boolean;
}) {
  const [mode, setMode] = useState<'hidden' | 'shown' | 'out'>(active ? 'shown' : 'hidden');
  const wasActiveRef = useRef(active);
  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (active) {
      setMode('shown');
      return;
    }
    // 只有「流式中 → 结束且仍无正文」才收拢；历史消息挂载、出错、生图都直接隐身
    if (wasActive && retire) {
      setMode('out');
      const timer = setTimeout(() => setMode('hidden'), PLACEHOLDER_RETIRE_MS);
      return () => clearTimeout(timer);
    }
    setMode('hidden');
  }, [active, retire]);
  /* 首字到达时 `active` 当场转 false，但 `mode` 要等 effect 才翻 —— 中间那一个
     渲染帧里占位与真实正文同时在场（实测多出一行 57.4px；重渲染慢时这一帧
     能停留 200ms+，就是肉眼看到的一次上跳再回落）。收拢态（retire）除外：
     它本来就要先按原高度起步做高度动画。 */
  if (mode === 'hidden' || (!active && !retire)) return null;
  const retiring = mode === 'out';
  return (
    <div
      className="tc-bubble-assistant tc-answer min-w-0 max-w-full break-words"
      data-stream-placeholder
      data-stream-placeholder-retiring={retiring ? '1' : undefined}
      aria-hidden="true"
      style={
        retiring
          ? {
              height: 0,
              minHeight: 0,
              overflow: 'hidden',
              opacity: 0,
              transition: `height ${PLACEHOLDER_RETIRE_MS}ms var(--ease-tencent), opacity 80ms linear`,
            }
          : {
              // 2lh + 0.6em = 正文一行 + 光标行 + markdown 段落下边距（实测 57.4px）
              height: 'calc(2lh + 0.6em)',
              minHeight: 'calc(2lh + 0.6em)',
            }
      }
    >
      {!retiring && (
        <span className="animate-cursor-blink" style={{ color: 'var(--td-brand-color)' }}>
          |
        </span>
      )}
    </div>
  );
});

interface MessageActionsProps {
  /** 纯答案文本（复制按钮用） */
  text: string;
  /** 完整 Markdown（分享按钮用：含思考与工具摘要） */
  shareText: string;
  onRegenerate?: () => void;
  onBranch?: () => void;
  onForward?: () => void;
}

function formatMessageTimestamp(ts: Date | undefined): string | undefined {
  if (!(ts instanceof Date) || Number.isNaN(ts.getTime())) return undefined;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${ts.getFullYear()}-${pad(ts.getMonth() + 1)}-${pad(ts.getDate())} ${pad(ts.getHours())}:${pad(ts.getMinutes())}`;
}

/**
 * 消息操作行：复制 / 重新生成 / 分享 / 分支。
 *
 * A55：删掉「好评 / 差评 / 复制所有代码块 / 代码自动换行」四个按钮 ——
 * 赞踩只是会话内假反馈（存内存、刷新即忘），留着会让用户以为平台真在收集；
 * 代码块那一组与 Cherry 代码块自带的复制按钮职责重叠，且换行开关
 * 绝大多数场景用不到。删按钮的同时把 wrapIds 状态机一并移除，
 * 不留死代码。
 *
 * 一处如实说明（不假装有而没有的能力）：
 * - 分享是**复制完整 Markdown**，不是生成链接 —— 本项目没有分享服务。
 * 分支与重新生成是真实功能，见 onBranch / onRegenerate 的接线。
 */
function MessageActions({
  text,
  shareText,
  onRegenerate,
  onBranch,
  onForward,
}: MessageActionsProps) {
  const { t } = useTranslation();
  const copy = async (content: string, tip: string) => {
    try {
      await navigator.clipboard.writeText(content);
      MessagePlugin.success(tip);
    } catch {
      MessagePlugin.warning(t('chat.copy.failedBrowser'));
    }
  };

  return (
    <>
      <button
        type="button"
        className="tc-act-btn"
        style={{ color: 'var(--td-text-color-secondary)' }}
        title={t('chat.action.copyAnswer')}
        aria-label={t('chat.action.copyAnswer')}
        onClick={() => copy(text, t('chat.copy.done'))}
      >
        <Copy size={15} />
      </button>
      {onRegenerate && (
        <button
          type="button"
          className="tc-act-btn"
          style={{ color: 'var(--td-text-color-secondary)' }}
          title={t('chat.action.regenerate')}
          aria-label={t('chat.action.regenerate')}
          onClick={onRegenerate}
        >
          <Repeat2 size={15} />
        </button>
      )}
      <button
        type="button"
        className="tc-act-btn"
        style={{ color: 'var(--td-text-color-secondary)' }}
        title={t('chat.action.shareTitle')}
        aria-label={t('chat.action.share')}
        onClick={() => copy(shareText, t('chat.copy.shareDone'))}
      >
        <Share2 size={15} />
      </button>
      {onBranch && (
        <button
          type="button"
          className="tc-act-btn"
          style={{ color: 'var(--td-text-color-secondary)' }}
          title={t('chat.action.branchTitle')}
          aria-label={t('chat.action.branch')}
          onClick={onBranch}
        >
          <GitBranch size={15} />
        </button>
      )}
      {onForward && <button type="button" className="tc-act-btn" title={t('handoff.forward')}
        aria-label={t('handoff.forward')} onClick={onForward}><Forward size={15} aria-hidden="true" /></button>}
    </>
  );
}

/**
 * 用户消息操作行（A49）：复制 / 编辑 / 分享。
 *
 * ## 为什么用户侧也要有操作行
 *
 * 助手消息底下早有一排图标（复制 / 赞 / 踩 / 重试 / 分享 / 分支），用户自己
 * 发的那条却什么都没有 —— 想「把刚才那句话再发一遍」「改两个字重发」「把
 * 这句话发给别人」都只能重新打字。反馈原话：「在我发的文字下方也要有
 * 复制、编辑、分享图标功能」。
 *
 * ## A55：默认隐藏，悬停才出现
 *
 * 反馈原话：「用户发给AI的内容下方的'复制、编辑、分享'按钮图标设计成
 * 只有鼠标移到用户发的内容上时才会出现并允许用户操作」。实现用纯 CSS：
 * `.tc-actions-user` 默认 opacity 0 + pointer-events none，由外层
 * `.tc-user-msg`（用户消息那一列）的 :hover / :focus-within 唤出。
 * 悬停目标是**整列**而不是气泡本身 —— 气泡与按钮行之间有 8px 间距，
 * 鼠标移过去点按钮的途中不会闪断；键盘 Tab 聚焦同样能唤出（focus-within）。
 *
 * ## 三个动作的语义（如实说明，不假装有而没）
 *
 * - **复制**：把这条消息的纯文本写进剪贴板；
 * - **编辑**：把内容**填回输入框**（不删原消息、不静默重发）。改完按回车
 *   就是一条新消息 —— 原消息仍在历史里。真正的「就地改并重跑」需要后端
 *   截断会话，属于另一件事，这里不冒充；
 * - **分享**：同助手侧 —— **复制 Markdown**，本项目没有分享服务。
 *
 * 与助手侧共用 `.tc-actions` / `.tc-act-btn` 两个类，尺寸、间距、悬停底色
 * 天然一致；只是不显示赞踩（对用户自己的话点赞没有意义）。
 */
function UserMessageActions({
  text,
  timestamp,
  onEdit,
  onForward,
}: {
  text: string;
  timestamp?: Date;
  onEdit?: () => void;
  onForward?: () => void;
}) {
  const { t } = useTranslation();
  const timeText = formatMessageTimestamp(timestamp);
  const copy = async (content: string, tip: string) => {
    if (!content.trim()) return;
    try {
      await navigator.clipboard.writeText(content);
      MessagePlugin.success(tip);
    } catch {
      MessagePlugin.warning(t('chat.copy.failedBrowser'));
    }
  };

  /* A55-d：鼠标点完按钮，焦点会留在按钮上，.tc-user-msg:focus-within
     会让操作行在鼠标移开后仍然不消失——与「只有鼠标移到这条消息上才
     出现」的需求相反。所以点完即失焦：键盘 Tab 聚焦依然能唤出操作行
   （focus-within 保留给键盘用户），鼠标点完就走。 */
  const afterClick = (fn: () => void) => (e: React.MouseEvent<HTMLButtonElement>) => {
    fn();
    e.currentTarget.blur();
  };

  return (
    <div className="tc-actions tc-actions-user flex items-center gap-0.5" data-user-actions>
      {timeText && <span className="tc-msg-time mr-1.5" data-msg-time>{timeText}</span>}
      <button
        type="button"
        className="tc-act-btn"
        style={{ color: 'var(--td-text-color-secondary)' }}
        title={t('chat.action.copyMessage')}
        aria-label={t('chat.action.copyMessage')}
        data-user-action="copy"
        onClick={afterClick(() => copy(text, t('chat.copy.done')))}
      >
        <Copy size={15} />
      </button>
      {onEdit && (
        <button
          type="button"
          className="tc-act-btn"
          style={{ color: 'var(--td-text-color-secondary)' }}
          title={t('chat.action.editTitle')}
          aria-label={t('chat.action.edit')}
          data-user-action="edit"
          onClick={afterClick(onEdit)}
        >
          <PencilLine size={15} />
        </button>
      )}
      <button
        type="button"
        className="tc-act-btn"
        style={{ color: 'var(--td-text-color-secondary)' }}
        title={t('chat.action.shareMessage')}
        aria-label={t('chat.action.share')}
        data-user-action="share"
        onClick={afterClick(() => copy(text, t('chat.copy.shareDone')))}
      >
        <Share2 size={15} />
      </button>
      {onForward && <button type="button" className="tc-act-btn" title={t('handoff.forward')}
        aria-label={t('handoff.forward')} onClick={afterClick(onForward)}><Forward size={15} aria-hidden="true" /></button>}
    </div>
  );
}

/* ── 选区工具条（A34；A49 重做定位 + 右键菜单加「全选」）──────────────
 *
 * 为什么需要它：正文由 TDesign ChatMarkdown 渲染在 Shadow DOM 里，
 * 原生 Ctrl+C 对「选区落在 shadow root 内」并不总是可靠（用户实测复制
 * 不了）。这里用显式的「复制 / 引用」把这条路径做成确定的：
 * 复制直接读 getSelection().toString()，引用把选中文字交给输入框。
 *
 * ## A49：反馈「选中 AI 回答只闪一下」的真实根因
 *
 * 用户侧气泡是普通 DOM，助手侧正文在 **shadow root** 里。实测
 * （`.tmp/probe-a49-rect.mjs`，真实鼠标拖选后取值）：
 *
 *     range.getBoundingClientRect() → 0×0 @ (0,0)
 *     range.getClientRects()        → []（空数组）
 *     sel.anchorNode                → 容器 DIV（端点被 retarget 了）
 *     anchorEl.getBoundingClientRect() → 768×115.6（有值）
 *
 * 也就是说 **选区本身算不出任何矩形**。而旧代码里有一条
 * `if (rect.width === 0 && rect.height === 0) setPos(null)`，于是：
 *   · 左键拖选：每一次 selectionchange 都被判成「没有选区」，工具条根本
 *     不出现（真实窗口里表现为「闪一下就没了」）；
 *   · 右键：onContextMenu 用 e.clientX/clientY 定位，能出来；但紧跟其后的
 *     mouseup 又跑一遍 measure → 矩形仍是 0 → 立刻收起 —— **这就是那次闪烁**。
 *
 * 修法三条：
 *  1. 矩形按「range → clientRects → 端点元素框」逐级兜底，并带上精度标记；
 *     拿不到精确矩形时改用**指针坐标**定位（松手 / 右键都自带坐标）；
 *  2. `selectionchange` 不再负责定位，只负责「选区没了就收起」。定位交给
 *     mouseup / contextmenu / keyup 各司其职 —— 去掉两个写入方互相打架这个
 *     结构性原因，而不是给 0 矩形打补丁；
 *  3. 右键菜单多一个「全选」，选中当前这条消息的正文（助手侧穿透 shadow）。
 *
 * A113 又收紧了一步：mousemove 也不再摆位。反馈「复制 agent 输出的内容
 * 时画面会跳动」—— 拖选中每经过一个 mousemove 就重算一次位置，工具条跟着
 * 手一路跳。现在拖选途中只记坐标，**松手那一刻才定位**（见 onMouseMove 注释）。
 *
 * 另外三个容易踩的点（A34 起就存在，保持不变）：
 *  - 选区可能落在 shadow root 里 —— contains() 会返回 false，必须顺着
 *    ShadowRoot.host 往上走才算得对；
 *  - 工具条自己不能把选区弄丢 —— mousedown 必须 preventDefault；
 *  - 滚动 / 点击别处要收起，否则会浮在错误的位置上。
 * ────────────────────────────────────────────────────────────────── */

/** 选区节点是否在 root 内（穿透 Shadow DOM 边界） */
function isInsideRoot(node: Node | null, root: HTMLElement): boolean {
  let n: Node | null = node;
  while (n) {
    if (n === root) return true;
    if (n instanceof ShadowRoot) {
      n = n.host;
      continue;
    }
    n = n.parentNode;
  }
  return false;
}

/** 复制纯文本：优先 clipboard API，失败时退回 execCommand */
function copyPlainText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy') ? resolve() : reject(new Error('execCommand failed'));
    } catch (e) {
      reject(e);
    } finally {
      ta.remove();
    }
  });
}

/** 选区矩形 + 精度。`precise=false` 表示只是端点元素的大致框（贴不住具体那一行） */
function rectOfSelection(
  range: Range,
  sel: Selection
): { rect: { left: number; top: number; bottom: number; width: number } | null; precise: boolean } {
  // ① 常规路径：range 自己就有框（普通 DOM 的选区都走这里）
  const r = range.getBoundingClientRect();
  if (r.width > 0 || r.height > 0) return { rect: r, precise: true };
  // ② 少数情况下 boundingRect 为空但 clientRects 有值（跨行 / 跨块选区）
  const first = range.getClientRects()[0];
  if (first && (first.width > 0 || first.height > 0)) return { rect: first, precise: true };
  // ③ shadow root 里的选区：上面两条全空（见文件头注释的实测数据）。
  //    退到端点元素 —— 横向中心与顶边仍可用，只是粗一点。
  const node = sel.focusNode ?? sel.anchorNode;
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  const b = el?.getBoundingClientRect();
  if (b && (b.width > 0 || b.height > 0)) return { rect: b, precise: false };
  return { rect: null, precise: false };
}

/**
 * 选区所在的「正文容器」（穿透 shadow 边界）。
 *
 * 助手侧命中 `.chat-markdown`（真正的正文在它的 shadow root 里），
 * 用户侧命中 `.tc-bubble-user`。「全选」用它来界定「这条消息的正文」，
 * 而不是整篇文档 —— 后者会把时间戳、按钮、相邻消息一起选进去。
 */
function messageTextContainer(node: Node | null): HTMLElement | null {
  let n: Node | null = node;
  while (n) {
    if (
      n instanceof HTMLElement &&
      (n.classList.contains('chat-markdown') || n.classList.contains('tc-bubble-user'))
    ) {
      return n;
    }
    n = n instanceof ShadowRoot ? n.host : n.parentNode;
  }
  return null;
}

/**
 * 把 **shadow root 内**的 host 级选区整形成「端点全是文本节点」的 Range。
 *
 * ## 为什么需要（A54 实测）
 *
 * Blink 对 shadow 内容的选区，`anchorNode/focusNode` 上报的是**宿主层的
 * 元素端点**（真实窗口实测：`DIV` offset 0 → `DIV` offset 0），于是：
 *   · `range.getBoundingClientRect()` → 0×0，`getClientRects()` → 空；
 *   · `rectOfSelection` 只能靠端点元素框或指针坐标兜底，工具条贴不准；
 *   · 选区高亮按块盒子渲染，可能把块间空白一并画蓝（用户报的「选取溢出」）。
 *
 * ## 做法
 *
 * 按 `sel.toString()` 的文本，在 shadow 内按文档序的文本节点序列里定位
 * 起止点，重建 Range。选区文本按 `\n` 切段逐段映射 —— Blink 的
 * `Selection.toString()` 在块边界插 `\n`，而文本节点拼接串里没有这个
 * 分隔，不切段就会整串找不到。
 *
 * 找 shadow root 有三条路（A54 实测逐条补上）：
 *  1) 端点本来就在 shadow 里（selectAll 等自己人建的选区）——向上走即到；
 *  2) 端点被 retarget 到宿主 host 元素本身（端点元素自带 shadowRoot）；
 *  3) 端点是 light DOM 包裹层 div.chat-markdown（Blink 对 shadow 内拖选的
 *     上报形态），host 是它的子节点 —— 从包裹层里找 t-chat-md-content。
 * 三条路都只负责「找到 shadow」，选区是否真的全在这个 shadow 里，由后面
 * 的文本映射兜底：映射不上就放弃整形，绝不让选区变形。
 *
 * ## 边界
 *
 *   · 只在**整个选区都在同一个 shadow root 里**时整形；跨出影子边界
 *     （例如拖到消息底部的时间戳行）的选区原样保留，不碰。
 *   · 任一段落按序找不到 → 放弃整形，**保住原生选区**，绝不把用户
 *     选中的东西弄丢。
 *   · light DOM（用户消息气泡）里的选区浏览器自己就是精确的，直接返回 false。
 */
function normalizeSelection(sel: Selection | null): boolean {
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  // 选区所在的 shadow root：
  // 1) 自己人建的选区（selectAll 等）端点就在 shadow 里，向上走能遇到；
  // 2) 用户拖选产生的原生选区，端点被 Blink retarget 到宿主 host 元素
  //    （light DOM 层），向上走永远遇不到 ShadowRoot —— shadowRoot 是
  //    host 的子节点而非祖先。所以端点元素本身就带 shadowRoot 时，那
  //    就是目标 shadow（A54 实测：anchorNode = <t-chat-md-content>）。
  let n: Node | null = range.commonAncestorContainer;
  let shadow: ShadowRoot | null = null;
  while (n) {
    if (n instanceof ShadowRoot) {
      shadow = n;
      break;
    }
    n = n.parentNode;
  }
  if (!shadow) {
    for (const endpoint of [sel.anchorNode, sel.focusNode]) {
      let p: Node | null = endpoint;
      while (p) {
        if (p instanceof Element && p.shadowRoot) {
          shadow = p.shadowRoot;
          break;
        }
        p = p.parentNode;
      }
      if (shadow) break;
    }
  }
  if (!shadow) {
    // 3) A54 实测的第三种形态：用户拖选后 anchorNode 是 light DOM 的
    //    包裹层 div.chat-markdown 本身（host 是它的子节点，向上找不到）。
    //    只有端点容器就在包裹层内时才走这条路 —— 选区跨出影子边界到
    //    页脚行时 commonAncestor 是消息行（包裹层的兄弟/父级），
    //    closest 命不中，天然不会误判。选定 shadow 后仍要过文本映射，
    //    映射不上照样放弃，双保险。
    const container = range.commonAncestorContainer;
    const mdWrap = container instanceof Element ? container.closest('.chat-markdown') : null;
    const mdHost = mdWrap?.querySelector('t-chat-md-content');
    if (mdHost?.shadowRoot) shadow = mdHost.shadowRoot;
  }
  if (!shadow) return false; // light DOM：浏览器自己的选区就是精确的
  const text = sel.toString();
  if (!text.trim()) return false;

  // shadow 内按文档序收集文本节点，拼成「全文字符串 + 每节点的区间」
  const walker = document.createTreeWalker(shadow, NodeFilter.SHOW_TEXT);
  const spans: { node: Text; start: number; len: number }[] = [];
  let full = '';
  let t: Node | null;
  while ((t = walker.nextNode())) {
    const s = t.textContent ?? '';
    if (!s) continue;
    spans.push({ node: t as Text, start: full.length, len: s.length });
    full += s;
  }
  const locate = (pos: number): [Text, number] | null => {
    for (const s of spans) {
      if (pos >= s.start && pos <= s.start + s.len) return [s.node, pos - s.start];
    }
    return null;
  };

  // 逐段按序映射；任何一段找不到就整体放弃
  let cursor = 0;
  let first = -1;
  let last = -1;
  for (const seg of text.split('\n')) {
    if (!seg) continue;
    const at = full.indexOf(seg, cursor);
    if (at < 0) return false;
    if (first < 0) first = at;
    last = at + seg.length;
    cursor = last;
  }
  if (first < 0) return false;
  const start = locate(first);
  const end = locate(last);
  if (!start || !end) return false;

  try {
    const rebuilt = document.createRange();
    rebuilt.setStart(start[0], start[1]);
    rebuilt.setEnd(end[0], end[1]);
    sel.removeAllRanges();
    sel.addRange(rebuilt);
    return true;
  } catch {
    return false; // 端点跨树等异常：维持原生选区
  }
}

/** 工具条自身（点它不算「点了别处」） */
function inToolbar(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('[data-selection-toolbar]');
}

/** 选区工具条的模式：拖选出来的（复制/引用）/ 右键弹出的（多一个全选） */
type SelMode = 'drag' | 'context';

interface SelPos {
  top: number;
  left: number;
  text: string;
  below: boolean;
  mode: SelMode;
}

function SelectionToolbar({
  rootRef,
  onQuote,
}: {
  rootRef: React.RefObject<HTMLElement>;
  onQuote?: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [pos, setPos] = useState<SelPos | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let raf = 0;
    /** 指针位置：拖选时持续更新，选区算不出矩形时靠它定位 */
    const pointer = { x: 0, y: 0, down: false };
    /** 右键菜单开着：紧跟其后的 mouseup 不能把它降级成普通拖选条 */
    let contextPinned = false;

    /** 当前选区（必须非空、且落在消息区里） */
    const readSelection = () => {
      const sel = window.getSelection();
      const text = sel?.toString() ?? '';
      if (!sel || sel.rangeCount === 0 || !text.trim()) return null;
      const range = sel.getRangeAt(0);
      if (!isInsideRoot(range.commonAncestorContainer, root)) return null;
      return { range, sel, text };
    };

    /** 定位并显示。`at` 是这次事件自带的指针坐标（右键 / 松手） */
    const place = (mode: SelMode, at?: { x: number; y: number }) => {
      const cur = readSelection();
      if (!cur) {
        setPos(null);
        return;
      }
      const geo = rectOfSelection(cur.range, cur.sel);
      const px = at?.x ?? (pointer.down ? pointer.x : null);
      const py = at?.y ?? (pointer.down ? pointer.y : null);
      // 有指针坐标就贴指针（拖选 / 松手 / 右键都自带坐标）。
      // 只有键盘选没有指针时才退回矩形 —— 而键盘选的选区经过
      // normalizeSelection 整形后，矩形已经是精确的。
      // 为什么不看 precise：shadow 里 range 的矩形要么是 0×0（端点被
      // 上报成宿主层元素），要么是整块 union —— 拿它定位，工具条会在
      // 拖选途中跟着选区外接框乱跳（A54 用户报的「屏闪」之一）。
      const usePointer = px !== null && py !== null;
      const box = usePointer
        ? { left: px as number, top: py as number, bottom: py as number, width: 0 }
        : geo.rect;
      if (!box) {
        setPos(null);
        return;
      }
      // 选区 / 指针贴近窗口顶部时，工具条翻到下方 —— 否则会被顶出可视区
      const below = box.top < 52;
      setPos({
        top: below ? box.bottom + 8 : box.top - 8,
        left: Math.min(window.innerWidth - 12, Math.max(12, box.left + box.width / 2)),
        text: cur.text,
        below,
        mode,
      });
    };

    const schedule = (mode: SelMode) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => place(mode));
    };

    const onMouseDown = (e: MouseEvent) => {
      if (inToolbar(e.target)) return;
      pointer.down = true;
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      // 左键按下 = 要开始一次新的选择，右键菜单模式到此结束
      if (e.button === 0) contextPinned = false;
    };

    const onMouseMove = (e: MouseEvent) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      // A113：拖选途中**只记坐标，不摆位**。
      //
      // 反馈「复制 agent 输出的内容时画面会跳动」。根因就在这里：旧代码
      // 在 pointer.down 时对每个 mousemove 都 schedule('drag') → place() 用
      // 指针坐标重算 top/left → 工具条跟着手一路跳。选中一大段文字时要经过
      // 几十个 mousemove，工具条就跳几十下，视觉上就是「画面在抽」。
      //
      // 现在把时机收敛成用户自己说的那条：**松开鼠标才弹**。拖选中这里只负责
      // 记住终点坐标，真正的定位在 onMouseUp 里做一次。
      // （A49 当时选 mousemove 跟随是为了治「闪一下就没了」，但那是定位数据
      //  缺失导致的；A54 之后 normalizeSelection + mouseup 定位已经能稳定出来，
      //  继续跟着手跳只是副作用。）
    };

    const onMouseUp = (e: MouseEvent) => {
      // A54 实测：拖选松手点往往正落在工具条上（工具条就贴在选区终点上方），
      // 老代码在这里 inToolbar 就整体 return —— 结果 normalizeSelection 和
      // pointer.down=false 都被跳过：shadow 选区永不整形、拖选状态粘滞。
      // 现在拆分：整形与状态复位永远做；只有「重摆位置」在落点是工具条时
      // 跳过（那通常是用户要去点按钮，或刚在工具条自己的文字上拖选）。
      normalizeSelection(window.getSelection());
      pointer.down = false;
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      if (inToolbar(e.target)) return;
      // 松手这一刻的指针就是「选区终点」，直接按它定位：
      // shadow 里矩形为空也不会再被判成「没有选区」→ 不再闪一下就没
      place(contextPinned ? 'context' : 'drag', { x: e.clientX, y: e.clientY });
    };

    /**
     * 右键：**只有当前确实有一段落在消息区内的非空选区**时才拦掉原生菜单
     * 并就地弹出工具条；没有选区时一律放行，右键该有的一切（检查元素、
     * 复制链接等）都不受影响。
     */
    const onContextMenu = (e: MouseEvent) => {
      if (!readSelection()) return;
      e.preventDefault();
      contextPinned = true;
      // 右键前也整形：复制 / 引用拿到的是精确选区，工具条贴指针
      normalizeSelection(window.getSelection());
      place('context', { x: e.clientX, y: e.clientY });
    };

    /** 键盘选（Shift + 方向键 / Ctrl+A）没有指针，退回矩形或端点元素框 */
    const onKeyUp = (e: KeyboardEvent) => {
      const shifted =
        e.shiftKey ||
        e.key === 'Shift' ||
        e.key.startsWith('Arrow') ||
        e.key === 'a' ||
        e.key === 'A';
      if (!shifted) return;
      // 键盘选同样可能是 host 级选区，整形成精确 Range 后才能拿到真矩形
      normalizeSelection(window.getSelection());
      schedule(contextPinned ? 'context' : 'drag');
    };

    /**
     * A49：这里**只做收起，不做定位**。
     *
     * 旧版把定位也放在这里，于是同一个状态有两个写入方：右键刚用鼠标坐标
     * 摆好，紧跟的 mouseup 又按「算不出来的矩形」把它清掉 —— 用户看到的就是
     * 闪一下。现在定位职责分给 mousemove / mouseup / contextmenu / keyup。
     *
     * A54：拖选途中（pointer.down）完全不在这里收起 —— 拖选时
     * selectionchange 每一小段选区变化都会触发，此时收起会与 mousemove
     * 的持续摆位互相打架，工具条表现为不停闪烁。拖选中想要的位置由
     * mousemove 负责；选没了的情况在松手那一刻的 place() 里收。
     */
    const onSelectionChange = () => {
      if (pointer.down) return;
      if (!readSelection()) setPos(null);
    };

    const hide = () => {
      if (pointer.down) return; // 拖选途中的自动滚动不该把工具条收掉
      setPos(null);
    };

    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [rootRef]);

  if (!pos) return null;

  const done = () => {
    window.getSelection()?.removeAllRanges();
    setPos(null);
  };

  /**
   * 全选：选中**当前这条消息的正文**。
   *
   * 助手侧正文在 shadow root 里，range 必须落在 shadow 树内部才有效
   * （端点跨树会被浏览器拒绝），所以对宿主用 `selectNodeContents(shadowRoot)`。
   * 用户侧就是气泡本身。
   *
   * 选完**不动位置**、只把文本换掉：否则工具条会跳到整块正文的上方，
   * 手刚移过去点「复制」就会扑空。
   */
  const selectAll = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const target = messageTextContainer(sel.getRangeAt(0).commonAncestorContainer);
    if (!target) return;
    const mdHost = target.matches('t-chat-md-content')
      ? target
      : target.querySelector('t-chat-md-content');
    const range = document.createRange();
    const sr = (mdHost as HTMLElement | null)?.shadowRoot;
    if (sr) range.selectNodeContents(sr);
    else range.selectNodeContents(target);
    sel.removeAllRanges();
    sel.addRange(range);
    // 整形成文本节点端点：selectNodeContents(shadowRoot) 的端点是 shadow
    // 根本身，getBoundingClientRect 同样是 0×0，复制/再次定位都会吃亏
    normalizeSelection(sel);
    setPos(p => (p ? { ...p, text: sel.toString() } : p));
  };

  return createPortal(
    <div
      className={`tc-sel-toolbar${pos.below ? ' tc-sel-toolbar--below' : ''}`}
      data-selection-toolbar
      data-sel-mode={pos.mode}
      style={{
        top: pos.top,
        left: pos.left,
        transform: pos.below ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
      }}
      onMouseDown={e => e.preventDefault()}
    >
      <button
        type="button"
        className="tc-sel-btn"
        data-sel-action="copy"
        onClick={async () => {
          try {
            await copyPlainText(pos.text);
            MessagePlugin.success(t('chat.selection.copied'));
          } catch {
            MessagePlugin.warning(t('chat.copy.failedClipboard'));
          }
          done();
        }}
      >
        <Copy size={13} /> {t('chat.selection.copy')}
      </button>
      <span className="tc-sel-sep" aria-hidden="true" />
      <button
        type="button"
        className="tc-sel-btn"
        data-sel-action="quote"
        onClick={() => {
          onQuote?.(pos.text);
          done();
        }}
      >
        <Quote size={13} /> {t('chat.selection.quote')}
      </button>
      {/* 右键菜单专属：多一个「全选」。拖选出来的小条保持两项 —— 它贴着手，
          多一项反而更容易点错。 */}
      {pos.mode === 'context' && (
        <>
          <span className="tc-sel-sep" aria-hidden="true" />
          <button type="button" className="tc-sel-btn" data-sel-action="selectall" onClick={selectAll}>
            <TextSelect size={13} /> {t('chat.selection.selectAll')}
          </button>
        </>
      )}
    </div>,
    document.body
  );
}

/**
 * 编排叙述行。
 *
 * 渲染成居中的弱化文字而不是气泡：它是**过程说明**（「主控决定交给
 * OpenCode」「第 2/2 棒」），不是谁的发言。做成气泡会让用户误以为
 * 某个 Agent 说了这句话，也会把真正的发言挤出视觉焦点。
 *
 * A3：提到模块作用域 —— 它只依赖 message，留在 ChatMessages 里每帧都会
 * 换一个新函数，MessageRow 的 memo 就白做了。
 */
function renderNoteRow(message: Message): React.ReactNode {
  return (
    <div key={message.id} className="flex justify-center py-1" data-note>
      <span
        className="text-center text-caption"
        style={{ color: 'var(--td-text-color-placeholder)' }}
      >
        {message.content}
      </span>
    </div>
  );
}

/**
 * auth 类错误的恢复动作行（WorkBuddy 401 这一类）。
 *
 * 为什么是独立组件而不是 errorBlock 里的一段 JSX：它有两份**自己的**瞬时状态
 * （探测中 / 探测结果提示），而 errorBlock 处在 renderAssistantContent 这个
 * 无 hooks 的渲染函数里 —— 塞进去就只能把状态提升到整条消息列表，一次点击
 * 让几十条历史消息跟着重算。
 *
 * 两个按钮、两条硬边界：
 *   · 支持浏览器授权的 SDK 可以按需启动登录流，探测返回的 authUrl 仅作兼容。
 *   · 其余连接按已有入口打开登录配置，缺少入口时允许重新探测。
 *
 * 尺寸走 32 档 `.tc-btn-brand` / `.tc-btn-secondary`（A124 定档）而不是
 * 24 档：这一行是**卡片级的主恢复动作**（本修复的产品核心就是让用户
 * 一键脱困），与资料页「去登录」主按钮同一形态；A137 棘轮也明说新控件
 * 要走 `.tc-btn-*` 或默认尺寸，不开第三套 24 档。
 */
function AuthErrorActions({ agentId, agent, onOpenCredential, onAuthRecovered }: {
  agentId?: string;
  agent?: RegisteredAgent;
  onOpenCredential?: (agentId: string) => void;
  onAuthRecovered?: (agentId: string) => void;
}) {
  const { t } = useTranslation();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const terminalAgent = agent?.login && (agent.kind === 'cli' || agent.kind === 'acp') ? agent : undefined;
  const authUrl = agent?.status.authUrl;
  const canStartLogin = agent?.kind === 'sdk' && !agent.apiKeyOnly;
  const hasLogin = !!(terminalAgent || canStartLogin || authUrl);
  const login = useAgentLogin(agentId, authUrl, ok => {
    if (ok && agentId) onAuthRecovered?.(agentId);
  }, canStartLogin);

  if (!hasLogin && !onOpenCredential) return null;

  return (
    <div className="tc-chat-failure-actions" data-auth-error-actions={agentId ?? ''}>
      <div className="flex flex-wrap items-center gap-2">
        {agentId && hasLogin && (
          <button
            type="button"
            className="tc-btn-brand"
            data-auth-login-btn
            disabled={!terminalAgent && !login.canOpen}
            onClick={terminalAgent ? () => setTerminalOpen(true) : login.openLogin}
          >
            {t('chat.error.goLogin')}<ChevronRight size={14} aria-hidden="true" />
          </button>
        )}
        {agentId && onOpenCredential && (!hasLogin || login.phase === 'failed' || login.phase === 'timed-out') && (
          <button type="button" className={hasLogin ? 'tc-btn-secondary' : 'tc-btn-brand'} onClick={() => onOpenCredential(agentId)}>
            {t('chat.error.openCredentials')}
          </button>
        )}
      </div>
      {login.label && (
        <div
          className="text-caption"
          data-agent-login-state={login.phase}
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          {login.label}
        </div>
      )}
      {terminalOpen && terminalAgent && (
        <LoginTerminalDialog
          agent={terminalAgent}
          onClose={() => setTerminalOpen(false)}
          onStatusChanged={() => onAuthRecovered?.(terminalAgent.id)}
        />
      )}
    </div>
  );
}

interface MessageRowProps {
  message: Message;
  researchReport?: boolean;
  /** 最新一条助手消息：只有它的思考块默认展开 */
  isLastAssistant: boolean;
  userProfile: ReturnType<typeof useUserProfile>;
  verifications: ReturnType<typeof useVerifications>['rows'];
  hasReviewSnapshot: boolean;
  refreshVerifications: ReturnType<typeof useVerifications>['refresh'];
  currentSessionId?: string | null;
  assistantName?: string;
  sessionCwd?: string | null;
  reviewPending?: boolean;
  onReviewAsk?: (text: string) => Promise<boolean>;
  resolveAgent: (id?: string) => RegisteredAgent | undefined;
  toBlocks: (message: Message) => Block[];
  messageToMarkdown: (message: Message) => string;
  formatModelName: (modelId: string) => string;
  /**
   * 助手正文。签名里带上 isLastAssistant 是**必要的**：正文渲染依赖它
   * （思考块默认展开）。如果只靠闭包读最新值，被 memo 跳过的旧行会一直
   * 保持「我是最后一条」的渲染结果。
   */
  groupMode?: boolean;
  renderContent: (message: Message, isLastAssistant: boolean) => React.ReactNode;
  onShowAgentDetail?: (agentId: string) => void;
  onEditMessage?: (message: Message) => void;
  onRegenerate?: (message: Message, action?: { freshNative?: boolean }) => void;
  onBranch?: (message: Message) => void;
  onForward?: (message: Message) => void;
}

/**
 * A3：单条消息行，memo 化。
 *
 * 流式期间 ChatMessages 每帧都会重渲染（`messages` 换引用），此前整个
 * `messages.map` 会跟着重跑：几十条历史消息的 Cherry 正文全部重新赋一遍
 * content。历史消息的内容根本不会变，这里按 `message` 引用短路 ——
 * 只有正在流式的那一条会真正重算。
 *
 * 所有回调类 prop 必须由父组件用 `useCallback` 稳定，否则 memo 恒失效。
 */
const MessageRow = memo(function MessageRow({
  message,
  researchReport,
  isLastAssistant,
  userProfile,
  verifications,
  hasReviewSnapshot,
  refreshVerifications,
  currentSessionId,
  assistantName,
  sessionCwd,
  reviewPending = false,
  onReviewAsk,
  resolveAgent,
  toBlocks,
  messageToMarkdown,
  formatModelName,
  renderContent,
  groupMode = false,
  onShowAgentDetail,
  onEditMessage,
  onRegenerate,
  onBranch,
  onForward,
}: MessageRowProps) {
  const { t, locale } = useTranslation();
  /**
   * 粒子状态行的「散开定格」是否在播（2026-11-18）。定格的 ~800ms 里，
   * 操作行 / 核对行 / 用量行先不挂载 —— 否则回合结束那一帧它们先出现、
   * 定格行卸载时同一位置又跳一次（见 TurnStatusSlot.onSettleChange）。
   * hooks 必须在 note 早退之前调用（条件早退不能跳过 hook）。
   */
  const [auditOpen, setAuditOpen] = useState(false);
  const [statusSettling, setStatusSettling] = useState(false);
  const diagnosticNote = message.blocks?.find(block => block.type === 'note' && block.diagnosticAgentId);
  if (diagnosticNote?.type === 'note' && diagnosticNote.diagnosticAgentId) {
    return <div id={`msg-${message.id}`} data-message-id={message.id} data-clab-connection-check
      className="tc-msg-enter grid min-w-0 gap-2">
      <div className="text-secondary font-medium text-[var(--td-text-color-secondary)]" data-msg-agent="clab">
        {t('chat.groupCheck.system')}
      </div>
      <GroupAgentCheck agentId={diagnosticNote.diagnosticAgentId} agent={resolveAgent(diagnosticNote.diagnosticAgentId)} />
    </div>;
  }
  if (message.note && message.role === 'assistant' && !message.agentId && (
    message.blocks?.some(block => block.type === 'note' && block.speaker === 'clab') ||
    /^(?:research-greeting-|group-assignment-)/.test(message.id)
  )) return <div id={`msg-${message.id}`} data-message-id={message.id} className="tc-msg-enter flex min-w-0 flex-col gap-2">
    <div className="flex items-center gap-2" data-msg-header>
      <ClabAvatar name="Clab" />
      <span className="text-secondary font-medium text-[var(--td-text-color-secondary)]" data-msg-agent="clab">Clab</span>
    </div>
    <p className="whitespace-pre-wrap break-words text-body">{message.content}</p>
  </div>;
  // 编排叙述行：不套气泡外壳，直接居中一行
  if (message.note) return <>{renderNoteRow(message)}</>;

  const msgAgent = resolveAgent(message.agentId);
  const blocks = message.role === 'assistant' ? toBlocks(message) : [];
  const failure = chatFailureOf(message, blocks);
  const failureOnly = !!failure && !hasContentOutsideFailure(withoutFailureEcho(blocks, failure));
  const imageMode = !!message.imageGeneration || !!message.images?.some(image => image.provider);
  // 这条消息是不是生图产物（新数据走 blocks，老数据走 contentBlocks / images）
  const msgIsImage = !!(
    message.imageGeneration ||
    (message.images && message.images.length > 0) ||
    message.blocks?.some(b => b.type === 'image') ||
    message.contentBlocks?.some(b => b.type === 'image')
  );
  // 有内联过程时，耗时已显示在活动行。用量只补充费用和 token。
  const footerUsage = message.role === 'assistant'
    ? formatUsage({
        cost: message.cost,
        tokens: message.tokens,
        durationMs: !msgIsImage && hasInlineProcess(blocks) ? undefined : message.durationMs,
      }, locale)
    : null;

  /**
   * A206：空助手消息不再画成「一行 Agent 名字 + 什么都没有」的空泡。
   *
   * 之前失败回合只把错误挂在实时流上，落库后是一条 content 为空、
   * blocks 也为空的助手消息 —— 刷新历史后就是 25 个空泡。现在新失败
   * 回合都有 error 块可看；这条兜底只针对**已经结束且确实没有任何
   * 可见内容**的老数据（raw 块按设计不渲染，不算可见）。
   *
   * 正在流式的消息不能走这里：它此刻就是空的，但状态行「正在处理」
   * 正需要显示。
   */
  if (message.role === 'assistant' && !message.isStreaming && !msgIsImage) {
    const visible = !!message.error || message.kbRefs !== undefined
      // content 在库里是 NOT NULL，但夹具 / 内存中的消息可能只给 blocks。
      // 这里少一个兜底就是整页 ErrorBoundary（A206 引入后 think-view 曾整段假红）。
      || (message.content ?? '').trim().length > 0
      || toBlocks(message).some(b =>
        b.type === 'text' ? b.text.trim().length > 0 : b.type !== 'raw'
      );
    if (!visible) return null;
  }

  const attachments = message.role === 'user' ? splitChatAttachments(message.content) : undefined;
  const userText = attachments?.text ?? message.content;
  const showFooter = message.role === 'assistant' && !message.isStreaming && !statusSettling;
  const canAudit = showFooter && !message.error && !!currentSessionId && !!message.id && hasFileEdits(blocks);
  const footerTime = showFooter && !message.error ? formatMessageTimestamp(message.timestamp) : undefined;

  return (
    <div
      // 知识库来源卡的「回到原对话」只带 messageId，落地页靠这个锚点定位
      id={`msg-${message.id}`}
      data-message-id={message.id}
      data-research-report={researchReport || undefined}
      // A35：助手侧整条改成纵向（头部一行 + 正文一行），用户侧保持
      // 「头像在右、气泡在左」的横向排布。
      className={
        message.role === 'user'
          ? 'tc-msg-enter flex flex-row-reverse gap-3'
          : 'tc-msg-enter tc-msg-assistant flex min-w-0 max-w-full flex-col gap-2'
      }
    >
      {researchReport && <div className="research-report-label"><FileText size={15} aria-hidden="true" />{t('chat.research.reportLabel')}</div>}
      {message.role === 'user' ? (
        // 用户侧：品牌色圆 + 人像图标。用户没有「官方 logo」，
        // 与 Agent 侧的品牌 logo 形成清晰的左右对照。
        //
        // A26：底色从「品牌色实心」改成**随透明度在实心与淡底之间插值**。
        // 实心圆在 100% 透明度下是玻璃上的一颗黑点（深色主题是一颗白点），
        // 是用户报的「扎眼」里最集中的一处。
        //
        // 为什么不直接换成淡底：那会连不透明模式下的观感一起改掉，
        // 而那一档用户是认可的。用 color-mix 按 --clab-t 插值，t=0 时
        // 100% 品牌色（与原来完全一致），t=1 时 100% 淡底 —— 中间平滑过渡。
        // 图标色同理：白 → 品牌色，否则淡底上的白图标会消失。
        //
        // A115：用户在「我的资料」里换过头像/昵称后，这里跟着变 ——
        // 否则「换了头像」在聊天里看不到任何效果，用户会以为没保存。
        // 没设置头像时使用默认螃蟹头像。
        <UserAvatar
          nickname={userProfile.nickname}
          avatar={userProfile.avatar}
          image={userProfile.avatarImage}
          className="self-start"
        />
      ) : null}

      {/* A35（反馈）：助手侧改成「头部一行 + 正文另起一行」。
          原话：「模型回答的内容，不能与 logo 放在同一行，要换行，
          logo 后面展示的是 agent 的名字」。

          改前头像与正文是同一行 flex 的两个子项，正文的第一行就贴在
          logo 右边，读起来像「这个 logo 在说话」；而且非群聊时那行小字
          显示的是**模型名**，用户根本看不到「是谁在回答」。
          现在：头部 = 头像 + Agent 名 + （模型名，作为次要信息跟在后
          面），正文整宽从下一行开始。群聊与单聊用同一套头部，不再分叉。 */}
      {message.role === 'assistant' && (!failureOnly || message.providerReceipt) && (
        <div className="flex min-w-0 items-center gap-2" data-msg-header>
          {msgIsImage ? (
            // 生图产物用**专属**头像：图是生图 provider 画的，不是会话绑定的
            // 那个 Agent 画的。套用它的头像会让人以为「Hermes 会画图」。
            // A26：同样按透明度插值到淡底（理由见上面用户头像）。
            <div
              className="flex shrink-0 items-center justify-center rounded-[var(--tc-avatar-radius)]"
              style={{
                width: AVATAR_SIZE,
                height: AVATAR_SIZE,
                backgroundColor:
                  'color-mix(in srgb, #D54941 calc((1 - var(--clab-t, 0)) * 100%), rgb(213 73 65 / 0.14))',
                color: 'color-mix(in srgb, #fff calc((1 - var(--clab-t, 0)) * 100%), #D54941)',
              }}
              title={t('chat.msg.imageGeneration')}
            >
              <ImageIcon size={14} />
            </div>
          ) : (
            // 头像是按钮：点它弹出这个 Agent 的详情（P7）——
            // 用户看到头像的第一直觉就是「这是谁，点开看看」。
            <button
              type="button"
              onClick={() => {
                const id = message.agentId || msgAgent?.id;
                if (onShowAgentDetail && id) onShowAgentDetail(id);
              }}
              disabled={!onShowAgentDetail}
              title={msgAgent ? t('chat.msg.agentDetailTitle', { name: msgAgent.name }) : undefined}
              aria-label={msgAgent ? t('chat.msg.agentDetailAria', { name: msgAgent.name }) : undefined}
              data-agent-avatar={message.agentId || msgAgent?.id || undefined}
              className="shrink-0 rounded-[var(--tc-avatar-radius)] disabled:cursor-default"
            >
              {assistantName ? (
                <ClabAvatar name={assistantName} />
              ) : (
                <AgentAvatar
                  id={message.agentId || msgAgent?.id || 'assistant'}
                  name={msgAgent?.name || 'Agent'}
                  icon={msgAgent?.icon}
                  src={msgAgent?.logoUrl}
                  color={msgAgent?.color}
                  showStatus={false}
                />
              )}
            </button>
          )}
          <span
            className="min-w-0 truncate text-secondary font-medium"
            style={{ color: 'var(--td-text-color-secondary)' }}
            data-msg-agent={msgAgent?.id || undefined}
          >
            {msgIsImage ? t('chat.msg.imageGeneration') : assistantName || msgAgent?.name || 'Agent'}
          </span>
          {!groupMode && !msgIsImage && message.model && !message.providerReceipt && (
            <span
              className="shrink-0 text-secondary"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {formatModelName(message.model)}
            </span>
          )}
          {/* 2026-11-20 用户拍板：头部右上角的总耗时移除（A36 引入）。
              回合耗时只保留在两个不打扰阅读的位置：流式/散开的状态行
              （「已处理 X」，由 StreamStatus 承担）与用量小字（有费用或
              token 时）。data-msg-duration 随之退役，verify:a36 [1] 已跟随。 */}
        </div>
      )}

      {message.role === 'assistant' && !groupMode && message.providerReceipt && <ProviderReceipt receipt={message.providerReceipt} />}
      <div
        className={`flex flex-col gap-1 ${message.role === 'user' ? 'items-end max-w-[80%] ml-auto tc-user-msg' : 'min-w-0 max-w-full'}`}
      >

        {/* 用户消息。
            A136：去掉 `leading-relaxed`（1.625）—— 行高与字号现在都在
            `.tc-bubble-user` 里定义（1.75，与助手正文同档）。留着一个
            Tailwind 行高类会和那条规则抢同一个属性，谁赢取决于打包后的
            样式顺序，改一次打包可能就变一次。 */}
        {attachments && <UserMessageAttachments files={attachments.files} />}
        {message.role === 'user' && userText && (
          <div className="tc-bubble-user whitespace-pre-wrap px-4 py-3 break-words">
            {userText}
          </div>
        )}

        {/* 用户消息操作行（A49）：复制 / 编辑 / 分享。
            位置与助手侧对称 —— 助手在正文下方、用户在自己的气泡下方；
            因为外层是 `items-end`，这一行自然右对齐贴在气泡右下。
            A55：默认隐藏，只在悬停 / 聚焦这条用户消息时淡入
            （见 index.css 的 .tc-actions-user）。 */}
        {message.role === 'user' && (
          <UserMessageActions
            text={message.content}
            timestamp={message.timestamp}
            onEdit={onEditMessage ? () => onEditMessage(message) : undefined}
            onForward={onForward ? () => onForward(message) : undefined}
          />
        )}

        {/* 助手消息 - 按顺序渲染内容块 */}
        {message.role === 'assistant' && renderContent(message, isLastAssistant)}

        {/* 回合状态行（A34 → 2026-11-19 星轨粒子环）：进行中 = 灰色亮弧流转 +
            阶段文案 + 秒数跳动；静默 >60s（看门狗）= 粒子转橙 + 已等待；
            回合结束（停止 / 完成）= 粒子散开 ~800ms 定格「已处理 X 秒」，
            随后把这一行交还给操作行（原「状态行 → 操作行」同槽位替换不变）。 */}
        {message.role === 'assistant' && !failure && (
          <TurnStatusSlot
            message={message}
            imageMode={imageMode}
            groupAgentName={groupMode && !imageMode ? assistantName || msgAgent?.name || message.agentId || 'Agent' : undefined}
            onSettleChange={setStatusSettling}
          />
        )}

        {message.role === 'assistant' && !failureOnly && !message.isStreaming && !statusSettling && currentSessionId && message.id && !imageMode &&
          (hasReviewSnapshot || verifications.some(row => row.message_id === message.id)) && (
          <TurnReviewButton key={`${currentSessionId}:${message.id}`} sessionId={currentSessionId} messageId={message.id}
            pending={reviewPending} hasSnapshot={hasReviewSnapshot} rows={verifications.filter(v => v.message_id === message.id)}
            onUpdated={refreshVerifications} onAsk={onReviewAsk} />
        )}

        {canAudit && (!groupMode || auditOpen) && (
            <RoundAudit
              embedded={groupMode}
              sessionId={currentSessionId}
              messageId={message.id}
              cwd={sessionCwd ?? undefined}
              rows={verifications.filter(v => v.message_id === message.id)}
              stepCount={toBlocks(message).filter(b => b.type === 'tool').length}
              onUpdated={refreshVerifications}
            />
          )}

        {showFooter && (!message.error || footerUsage) && (
          <div className="tc-actions tc-actions-assistant mt-0.5 flex items-center gap-0.5">
            {!message.error && <MessageActions
              /* 复制与屏幕正文一致，分享保留完整 Markdown。 */
              text={stripEmoji(readAnswerDocument(hideFormulaEvidence(textOfBlocks(toBlocks(message)))).text)}
              shareText={messageToMarkdown(message)}
              onRegenerate={onRegenerate ? () => onRegenerate(message) : undefined}
              onBranch={onBranch ? () => onBranch(message) : undefined}
              onForward={onForward ? () => onForward(message) : undefined}
            />}
            {groupMode && canAudit && (
              <button type="button" className="tc-act-btn" title={t('chat.audit.title')}
                aria-label={t('chat.audit.title')} aria-expanded={auditOpen}
                onClick={() => setAuditOpen(open => !open)}>
                <ClipboardCheck size={16} aria-hidden="true" />
              </button>
            )}
            {footerUsage && <span className="tc-msg-usage" data-usage={footerUsage} title={footerUsage}>{footerUsage}</span>}
            {footerTime && <span className="tc-msg-time" data-msg-time title={footerTime}>
              <span className="tc-msg-date">{footerTime.slice(0, -5)}</span>{footerTime.slice(-5)}
            </span>}
          </div>
        )}
      </div>
    </div>
  );
});

// Scrolling mounts just the rows crossing the window, without reconciling the full timeline.
function HistoryRow({ message, index, pinned, listeners, children }: {
  message: Message; index: number; pinned: boolean; listeners: HistoryListeners; children: React.ReactNode;
}) {
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    listeners.set(message.id, setVisible);
    return () => { listeners.delete(message.id); };
  }, [listeners, message.id]);
  return <div data-history-slot={message.id} data-history-index={index} className="min-w-0">
    {pinned || message.isStreaming || visible ? children :
      <div id={'msg-' + message.id} data-message-id={message.id} style={{ height: historyHeight(message) }} aria-hidden="true" />}
  </div>;
}

interface ChatMessagesProps {
  historyOrigin?: 'latest' | 'start';
  messages: Message[];
  switches?: SessionSwitch[];
  models: Model[];
  messagesEndRef: React.RefObject<HTMLDivElement>;
  /**
   * 按 agentId 反查注册表条目。
   *
   * 一对一给 `id => agent`（会话只绑定一个 Agent）；群聊给
   * `registry.getAgent`，因为同一条消息流里会出现多个作者，
   * 每个气泡要用**它自己**的头像和名字，而不是会话头部那一个。
   */
  getAgent?: (id: string) => RegisteredAgent | undefined;
  /** 会话绑定的 Agent，作为反查不到时的兜底 */
  agent?: RegisteredAgent;
  /** 群聊模式：在气泡上方显示作者名，并渲染编排叙述行 */
  groupMode?: boolean;
  researchMode?: boolean;
  researchReportId?: string;
  renderResearchActivity?: (process?: React.ReactNode) => React.ReactNode;
  /**
   * 点 Agent 头像 → 弹该 Agent 的详情（P7）。
   *
   * 不传（或某个 Agent 反查不到）时头像就是死的静态图 —— 老用法不受影响。
   */
  onShowAgentDetail?: (agentId: string) => void;
  /**
   * 重新生成：用这条 assistant 消息之前的最后一条 user 消息重跑一轮。
   * 不传时消息底部不显示「重新生成」按钮（群聊等暂不支持的场景）。
   */
  onRegenerate?: (message: Message, action?: { freshNative?: boolean }) => void;
  /**
   * 分支：把「截至这条消息」的会话复制成一个新会话并跳过去。
   * 不传时不显示「分支」按钮。
   */
  onBranch?: (message: Message) => void;
  onForward?: (message: Message) => void;
  /**
   * 引用：把用户选中的一段文字塞进输入框（以 Markdown 引用块形式）。
   * 不传时选区工具条只显示「复制」。
   */
  onQuote?: (text: string) => void;
  onReviewAsk?: (text: string) => Promise<boolean>;
  reviewPending?: boolean;
  onOpenCredential?: (agentId: string) => void;
  onAuthRecovered?: (agentId: string) => void;
  /**
   * 编辑（A49）：把某条**用户消息**的内容填回输入框，让用户改完重发。
   * 不传时用户消息下方不出现「编辑」按钮。
   */
  onEditMessage?: (message: Message) => void;
  currentSessionId?: string | null;
  /**
   * 当前会话显示名：审批卡卡头「{name} 请求」一行用它（2026-11-18 内嵌化，
   * 卡片回到消息流里，见下方 PermissionDock 挂载点的说明）。
   */
  sessionTitle?: string;
  /**
   * 会话绑定的工作目录（A97）。验证面板据此探测「这个项目能跑哪些检查」；
   * 不传时面板只显示「会话未绑定工作目录」，不会给出一个跑不了的按钮。
   */
  sessionCwd?: string;
}

export function ChatMessages({
  historyOrigin,
  messages,
  switches,
  models,
  messagesEndRef,
  getAgent,
  agent,
  groupMode = false,
  researchMode = false,
  researchReportId,
  renderResearchActivity,
  /** 点 Agent 头像 → 弹该 Agent 的详情（P7） */
  onShowAgentDetail,
  onRegenerate,
  onBranch,
  onForward,
  onQuote,
  onReviewAsk,
  reviewPending,
  onOpenCredential,
  onAuthRecovered,
  onEditMessage,
  currentSessionId,
  sessionTitle,
  sessionCwd,
}: ChatMessagesProps) {
  const { t } = useTranslation();
  /** 消息区根节点：选区工具条用它判断「选区是不是在这片消息里」 */
  const rootRef = useRef<HTMLDivElement>(null);
  const history = useMessageWindow(rootRef, messages, researchMode ? undefined : historyOrigin);
  /** A115：用户自己的资料（昵称 + 头像）—— 用户消息那颗头像用它渲染 */
  const userProfile = useUserProfile();
  /** A97：验证结果（按会话取一次，前端按 message_id 分组） */
  const { rows: verifications, reviewIds, refresh: refreshVerifications } = useVerifications(currentSessionId, reviewPending);
  /**
   * A56：Cherry 代码块「复制」按钮的字体图标换成内联 SVG。
   * 按钮在 shadow DOM 里且 hover 时才创建，安装后由模块内部的
   * MutationObserver 持续盯着（新消息 + hover 重建两条路径）。
   */
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    return installCherryCodeIconFix(root);
  }, []);
  /**
   * A174：正文外链的行内装饰（11px 外链图标 + 行内「推测」标签）。
   * 与上面同一套机制 —— 目标节点在 Cherry 的 shadow DOM 里，且每次重渲染
   * 都会重建，只能靠 MutationObserver 持续补。
   */
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    return installAnswerLinkDecor(root);
  }, []);
  /**
   * 兜底复制：正文在 Shadow DOM 里时，浏览器默认的 copy 偶尔拿不到选区。
   * 这里在消息区捕获 copy 事件，若剪贴板还没有 text/plain，就手动填入选区文本。
   */
  const handleCopy = useCallback((e: React.ClipboardEvent<HTMLDivElement>) => {
    const text = window.getSelection()?.toString();
    if (!text) return;
    if (!e.clipboardData.getData('text/plain')) {
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
    }
  }, []);

  const resolveAgent = useCallback(
    (id?: string): RegisteredAgent | undefined => {
      if (!id) return agent;
      return getAgent?.(id) ?? agent;
    },
    [getAgent, agent]
  );
  const formatModelName = useCallback((modelId: string) => {
    const model = models.find(m => m.modelId === modelId);
    const name = model?.name || modelId;
    return name
      .replace(/^(Claude|GPT|Gemini|Kimi|DeepSeek|Qwen|GLM)\s*/i, '')
      .replace(/-/g, ' ')
      .trim() || name;
  }, [models]);

  /**
   * 旧消息 → 块序列。
   *
   * 新消息直接用 `message.blocks`；老消息只有 content / tool_calls / images
   * 三列（顺序信息已丢），由 `legacyToBlocks` 按旧版渲染顺序还原。
   * 三条分支最终都收敛到同一个渲染器 —— 这样「流式中」和「刷新后」
   * 不会再出现两种长相。
   */
  const toBlocks = useCallback((message: Message): Block[] => {
    if (message.blocks && message.blocks.length > 0) return message.blocks;

    if (message.contentBlocks && message.contentBlocks.length > 0) {
      return message.contentBlocks.map((b, i): Block => {
        if (b.type === 'text') {
          return { id: `cb-${i}`, type: 'text', text: b.text, state: 'done' };
        }
        if (b.type === 'image') {
          return { id: `cb-${i}`, type: 'image', image: b.image };
        }
        const t = b.toolCall;
        return {
          id: `cb-${i}`,
          type: 'tool',
          toolId: t.id,
          name: t.name,
          input: t.input,
          output: t.result,
          status:
            t.status === 'completed' ? 'completed' : t.status === 'error' ? 'failed' : 'running',
          isError: t.isError,
          startedAt: 0,
          endedAt: 0,
        };
      });
    }

    return legacyToBlocks({
      content: message.content,
      thinking: message.thinking,
      toolCalls: message.toolCalls,
      images: message.images,
    });
  }, []);

  /** 把一条消息导出成 Markdown（分享按钮用）：答案 + 思考 + 工具摘要 */
  const messageToMarkdown = useCallback((message: Message): string => {
    const parts: string[] = [];
    for (const b of toBlocks(message)) {
      if (b.type === 'text') {
        parts.push(b.text);
      } else if (b.type === 'thinking' && b.text) {
        parts.push(`> **思考过程**\n>\n> ${b.text.split('\n').join('\n> ')}`);
      } else if (b.type === 'tool') {
        // 「中止」与「未回传」不能都写成「失败」：导出给别人的文档里，
        // 前者是用户自己停的，后者是我们没拿到结果，责任完全不同。
        const outcome =
          b.status === 'interrupted'
            ? '结果未回传'
            : b.status === 'failed' || b.isError
              ? '失败'
              : b.status === 'cancelled'
                ? '已中止'
                : '完成';
        parts.push(`- 工具 \`${b.name}\`：${outcome}`);
      }
    }
    return parts.join('\n\n');
  }, [toBlocks]);

  // 渲染单个内容块
  const renderBlock = (
    block: Block,
    index: number,
    isStreaming?: boolean,
    isLast?: boolean,
    defaultOpen?: boolean,
    collapse?: boolean,
    at?: string,
    /**
     * 这段话是不是「本轮最后一段非空正文」。
     *
     * 光标行（`StreamCursorLine`）占着 1lh = 24.5px 的行盒。以前只有
     * `isLast`（= 最后一个**块**）才保留行盒，于是正文后面又来一个工具时，
     * 这段正文立刻从 live 掉到 none，整条消息瞬矮 24.5px。而 `isLast` 这个
     * 位置判据本身与「光标该不该在」无关 —— 工具插到正文下面并不代表正文
     * 写完了。改用「最后一段正文」判据：它后面就算挂上了轨迹，行盒也留着
     * （settle 态，字形不可见），下一段正文接管时才把行盒平移过去。
     */
    tailText?: boolean,
    messageId?: string,
  ): React.ReactNode => {
    if (block.type === 'text') {
      /**
       * A4：空文本块不渲染。
       *
       * `block_open` 先到、第一个 delta 还没到的那几十毫秒里，块已经在
       * `blocks` 里但 `text` 是空的。以前这里会画出一个空容器（外加一个
       * 光标），与首字占位同时在场 —— 屏幕上是两个光标，正文到达时还要
       * 少掉一个 flex gap 的高度。空块交给占位表达即可。
       */
      const text = hideFormulaEvidence(block.text);
      if (text.trim().length === 0) return null;
      return (
        <div
          key={block.id}
          className="tc-bubble-assistant tc-answer min-w-0 max-w-full leading-relaxed break-words"
        >
          {/* 只有「正在增长的这一块」才做匀速揭示；历史正文直接出全文 */}
          <AnswerMarkdown
            text={text}
            streaming={!!isStreaming && !!isLast}
            cwd={sessionCwd}
            at={at}
            sessionId={currentSessionId}
            messageId={isStreaming ? undefined : messageId}
          />
          <StreamCursorLine
            phase={
              isStreaming && isLast
                ? 'live'
                : (isStreaming || defaultOpen) && tailText
                  ? 'settle'
                  : 'none'
            }
          />
        </div>
      );
    }

    if (block.type === 'thinking') {
      return (
        <ThinkingView
          key={block.id}
          block={block}
          defaultOpen={defaultOpen}
          collapse={collapse}
        />
      );
    }

    if (block.type === 'tool') {
      // 正常路径下 tool 块不会走到这里（renderAssistantContent 已把它们
      // 收进轨迹段）。留着这条兜底：万一将来有人单独渲染一个 tool 块，
      // 得到的是「一条只有一步的轨迹」，而不是空白。
      return <AgentTrace key={block.id} blocks={[block]} isStreaming={!!isStreaming} />;
    }

    if (block.type === 'image') {
      return <ImageBubble key={block.id} image={block.image} />;
    }

    if (block.type === 'artifact') {
      if (!isStreaming && messageId && block.uri && chatAudioFile(block.uri)) {
        return <AnswerAudio key={block.id} messageId={messageId} source={block.uri} label={block.name} note={block.description} />;
      }
      if (!isStreaming && messageId && block.uri && chatVideoFile(block.uri)) {
        return <AnswerVideo key={block.id} messageId={messageId} source={block.uri} label={block.name} />;
      }
      const isFileChanges = block.mediaType === 'application/vnd.clab.file-changes+json';
      if (!isFileChanges && !block.mediaType.startsWith('image/') && block.uri && block.data === undefined) {
        const remote = sanitizeHttpUrl(block.uri);
        const localFile = !isStreaming && messageId ? chatDocumentFile(block.uri) : undefined;
        if (remote || localFile) {
          return <div key={block.id} data-artifact={block.id}>
            <AnswerLinkCards messageId={messageId} items={[{
              label: block.name, mediaType: block.mediaType, url: remote ?? block.uri,
              host: remote ? hostOf(remote) : '', localFile,
            }]} />
            {block.description && <div className="text-caption text-[var(--td-text-color-secondary)]">{block.description}</div>}
          </div>;
        }
      }
      const changedFiles = isFileChanges && Array.isArray(block.data)
        ? block.data.filter((item): item is { path: string; kind: string } =>
            !!item && typeof item === 'object' &&
            typeof (item as { path?: unknown }).path === 'string' &&
            typeof (item as { kind?: unknown }).kind === 'string'
          )
        : [];
      const imageData = block.mediaType.startsWith('image/') &&
        !!block.data && typeof block.data === 'object' &&
        (block.data as { encoding?: unknown }).encoding === 'base64' &&
        typeof (block.data as { content?: unknown }).content === 'string'
        ? (block.data as { content: string }).content
        : undefined;
      const safeArtifactHref = (() => {
        if (!block.uri) return undefined;
        if (block.uri.startsWith('/')) return block.uri;
        try {
          const url = new URL(block.uri);
          return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
        } catch {
          return undefined;
        }
      })();
      return (
        <div
          key={block.id}
          className="my-2 rounded-lg px-3 py-2"
          style={{ backgroundColor: 'var(--td-bg-color-container)', border: '1px solid var(--tc-divider)' }}
          data-artifact={block.id}
        >
          <div className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {block.name}
          </div>
          {block.description && (
            <div className="mt-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {block.description}
            </div>
          )}
          <div className="mt-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            {block.mediaType}
          </div>
          {safeArtifactHref && (
            <a
              className="mt-2 inline-flex min-h-8 items-center text-secondary underline"
              href={safeArtifactHref}
              target="_blank"
              rel="noreferrer"
              style={{ color: 'var(--td-brand-color)' }}
            >
              {t('chat.artifact.open')}
            </a>
          )}
          {imageData && (
            <ChatImageGallery standalone images={[{
              src: `data:${block.mediaType};base64,${imageData}`,
              alt: block.description || block.name,
            }]} />
          )}
          {!imageData && block.mediaType.startsWith('image/') && block.uri &&
           (safeArtifactHref && (/^https?:/i.test(safeArtifactHref) || /^\/api\/images\/[\w.-]+$/.test(safeArtifactHref)) ||
            !isStreaming && messageId && chatImageFile(block.uri)) && (
            <AnswerFigure figure={{ kind: 'figure', source: block.uri, alt: block.description || block.name }}
              messageId={isStreaming ? undefined : messageId} />
          )}
          {isFileChanges && (
            <ul className="mt-2 space-y-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {changedFiles.length ? changedFiles.map((file, fileIndex) => (
                  <li key={`${file.path}-${fileIndex}`} className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 rounded px-1.5 py-0.5" style={{ backgroundColor: 'var(--td-bg-color-page-container)' }}>{file.kind}</span>
                    <code className="min-w-0 break-all">{file.path}</code>
                  </li>
                )) : <li>{t('chat.artifact.noChanges')}</li>}
            </ul>
          )}
          {block.data !== undefined && !imageData && !isFileChanges && (
            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
              {typeof block.data === 'string' ? block.data : JSON.stringify(block.data, null, 2)}
            </pre>
          )}
        </div>
      );
    }

    // A111：原生事件旁路。放在 fallback 之前 —— fallback 读 `block.text`，
    // 而 RawBlock 没有这个字段（加类型时 TS 会当场报错，正是这条分支存在的证明）。
    // A149：不再渲染（理由见上面 RawEventsView 位置的注释）。返回 null 而不是
    // 落到 fallback：fallback 会把「有一条原始事件」画成一个灰色小胶囊，那正是
    // 用户要求撤掉的东西。
    if (block.type === 'raw') {
      return null;
    }

    // A206：失败原因块本身不参与正文/过程区渲染 —— 它已经被提到消息末尾
    // 单独画成红色失败卡（见 renderAssistantContent 里的 errorBlock）。
    if (block.type === 'error') {
      return null;
    }

    return (
      <div key={block.id} className="flex justify-center py-0.5">
        <span
          className="rounded-full px-3 py-1 text-caption"
          style={{
            backgroundColor: 'var(--td-bg-color-secondarycontainer)',
            color: 'var(--td-text-color-placeholder)',
          }}
        >
          {block.text}
        </span>
      </div>
    );
  };

  // 渲染 assistant 消息内容
  /**
   * 一条助手回复 → 块序列（A36：工具与思考合成「执行轨迹」）。
   *
   * 分组规则（2026-11-03 起，2026-11-07 修锚点）：`answerStartIdx` 之前的
   * 全部块（工具 + 思考 + 开场旁白）合并成**一个** `AgentTrace`；答案起点
   * 之后照旧平铺，其中再次出现的工具组各自成段、追加在正文下面。
   *
   * 为什么不再按 text 断段：一轮过程被切成多段之后，收拢时就会留下好几条
   * 摘要和夹在中间的旁白，整轮仍占半屏。答案**之前**的旁白属于过程，
   * 必须跟着轨迹一起收。
   *
   * 但答案**之后**再来的工具不能把已显示的正文再吸回过程区（那是用户
   * 看得到的回跳）：锚点跟着**文本**走、不跟着**工具**走，尾部工具另起
   * 轨迹段追加在正文下面 —— 见下面 `lastTextIdx` / `anchorToolIdx` 的注释。
   *
   * 为什么思考块也吞进去：紧跟在工具之后的思考是「为什么这么调」的注解，
   * 交给 AgentTrace 后会缩进挂到上一步下面（见 trace.ts 的 buildTrace）；
   * 开头的思考则作为轨迹的第一行，不再单独占一块。
   *
   * 保险：过程区里没有工具（纯思考 / 纯文本消息）或夹着 AgentTrace 不认识
   * 的块（image / artifact / note）时，退回原来的逐段渲染。
   *
   * `defaultOpen`：这条消息是不是会话里**最新一条助手消息**。它只对「有思考、
   * 但还没有正文」的消息起作用（正在思考的那条另由 block.state 决定）。
   *
   * `hasAnswer`：这条消息里已经有正文回答（最后一个工具之后的那段文本）。它一旦
   * 成立，答案之前的思考块与轨迹条各自收起（ThinkingView / AgentTrace 的
   * auto-collapse），把版面让给答案。
   * 刻意**不**看 `message.isStreaming`：一轮结束后答案还在，过程也不该重新铺开
   * （否则每轮收尾都会「哗」地展开一片）。
   *
   * 过程与答案同一平面（2026-10-30 改版）：`answerStartIdx` 之前的块
   * （思考 / 中途旁白 / 轨迹条）与答案**直接平铺**，不再有总收起条、导轨或
   * 分隔线；旁白与答案同字号同档，过程块各自管自己的折叠。
   */
  const renderAssistantContent = (message: Message, defaultOpen = false) => {
    const imageMode = !!message.imageGeneration || !!message.images?.some(image => image.provider);
    /** A174：证据块摘要里的时间（消息时间，取到分钟；没有就不显示） */
    const messageClock = (() => {
      const ts = message.timestamp;
      if (!(ts instanceof Date) || Number.isNaN(ts.getTime())) return undefined;
      return `${String(ts.getHours()).padStart(2, '0')}:${String(ts.getMinutes()).padStart(2, '0')}`;
    })();
    const allBlocks = toBlocks(message);
    const failure = chatFailureOf(message, allBlocks);
    const blocks = failure ? withoutFailureEcho(allBlocks, failure) : allBlocks;
    const failedAgent = failure ? resolveAgent(message.agentId) : undefined;
    const upstreamFailure = message.providerReceipt?.failure;
    const auth = failure?.kind === 'auth' && (!upstreamFailure || upstreamFailure.kind === 'unknown') && !message.providerReceipt?.notCalled;
    const sessionMissing = failure?.kind === 'session-missing';
    const usesKey = failedAgent?.kind === 'http' || failedAgent?.apiKeyOnly;
    const networkHint = (failedAgent?.id ?? message.agentId) === 'antigravity'
      ? 'agentDetail.environmentNetwork' : 'chat.error.networkHint';
    const FailureIcon = auth ? LogIn : sessionMissing ? RefreshCw : CircleAlert;
    const errorBlock = failure ? (
      <section className="tc-chat-failure" data-chat-failure={failure.kind}>
        <span className="tc-chat-failure-icon"><FailureIcon size={17} aria-hidden="true" /></span>
        <div className="tc-chat-failure-content">
          <div className="tc-chat-failure-copy" role="status">
            <strong>{auth ? t(usesKey ? 'chat.error.credentialTitle' : 'chat.error.loginTitle', { name: failedAgent?.name ?? 'Agent' })
              : sessionMissing ? t('chat.error.sessionMissingTitle')
              : t(failure.kind === 'balance' ? 'chat.error.balanceTitle' : 'chat.error.replyUnavailable')}</strong>
            {failure.kind === 'balance' ? <p>{t('chat.error.balanceHint')}</p>
              : sessionMissing ? <p>{t('chat.error.sessionMissingHint')}</p>
              : (!upstreamFailure || upstreamFailure.kind === 'unknown') && <p>{message.providerReceipt?.notCalled ? failure.reason
              : auth ? t(usesKey ? 'chat.error.credentialHint' : 'chat.error.loginHint')
              : t(failure.kind === 'quota' ? 'chat.error.quotaHint' : failure.kind === 'network' ? networkHint : 'chat.error.retryHint')}</p>}
          </div>
          {auth && <AuthErrorActions agentId={message.agentId ?? failedAgent?.id} agent={failedAgent}
            onOpenCredential={onOpenCredential} onAuthRecovered={onAuthRecovered} />}
          {sessionMissing && onRegenerate && (
            <div className="tc-chat-failure-actions">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="tc-btn-brand"
                  data-chat-failure-new-session
                  onClick={() => onRegenerate(message, { freshNative: true })}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {t('chat.error.sessionMissingAction')}
                </button>
              </div>
            </div>
          )}
          <details className="tc-chat-failure-details">
            <summary><ChevronRight size={14} aria-hidden="true" />{t('chat.error.details')}</summary>
            <pre>{failure.message}</pre>
          </details>
        </div>
      </section>
    ) : null;

    if (failure && !hasContentOutsideFailure(blocks)) return errorBlock;

    /**
     * 有工具或思考的回复用 ProcessFlow 按消息顺序呈现。
     * 旧的「答案锚点 + 尾部工具另起轨迹段」拆段路径就此退役——中途旁白留在流内，
     * 不再把每段旁白误判成答案、不再产生各自计时的碎片轨迹（那正是截图里
     * 「已工作 20 秒 / 已工作 4 秒 / 工作中 38 秒」三个时钟并存的根源）。
     * 含 image / artifact / note 的消息（生图 / 群聊叙述 / 证据块）不走流程，
     * 保留旧的逐段路径不动。
     */
    if (!imageMode && hasInlineProcess(blocks)) {
      return (
        <>
          <ProcessFlow
            blocks={blocks}
            isStreaming={!!message.isStreaming}
            groupMode={groupMode}
            durationMs={message.durationMs}
            cwd={sessionCwd}
            at={messageClock}
            sessionId={currentSessionId}
            messageId={message.id}
          />
          {errorBlock}
        </>
      );
    }

    const processNodes: React.ReactNode[] = [];
    const answerNodes: React.ReactNode[] = [];
    /**
     * 正文锚点：**最后一段非空正文之前**的最后一个工具。
     *
     * 旧判定是「最后一个工具之后出现非空文本」。它把锚点绑在「最后一个工具」上，
     * 于是正文已经显示之后再来一次工具调用，锚点立刻右移到现在还没有文本的
     * 位置 → `hasAnswer` 落假 → 已经显示在正文区的那段文字被重新划进过程区，
     * 轨迹当场折一次。用户看到的就是「正文被吸进折叠区」。
     *
     * 新判定只让**文本**移动锚点，不让**工具**移动：
     *   · 最后一段正文之前没有工具（纯文本回合）→ 从 0 开始找；
     *   · 最后一段正文之后还有工具（尾部工具，比如答完再跑一次校验）
     *     → 这些工具不参与锚定，正文原地留在正文区，工具另起一条轨迹段
     *       追加在下面（见下面 while 循环里 `push` 的分区）。
     *
     * 为什么不是「第一个工具之后一律算正文」：那会让首个工具之后的每段
     * 中途旁白都变成永久正文，多步回合重新变成「好几条摘要 + 夹在中间的
     * 旁白」，正是 2026-11-03 改版要消掉的版面问题。
     *
     * 已知残余（保留不改）：`[正文A][工具][正文B]` 里 B 一出现，A 会并入轨迹一次。
     * 块序列没有旁白 / 答案语义；用 ref 冻结「已进正文区」的起点会让 live 与刷新后
     * （按位置重算）呈现不一致，故仍按位置划界 —— 不是待修 bug。
     */
    const lastTextIdx = blocks.reduce(
      (acc, b, idx) => (b.type === 'text' && b.text.trim().length > 0 ? idx : acc),
      -1
    );
    const anchorToolIdx =
      lastTextIdx >= 0
        ? blocks.reduce(
            (acc, b, idx) => (b.type === 'tool' && idx < lastTextIdx ? idx : acc),
            -1
          )
        : -1;
    /**
     * 答案起点：锚点之后**第一段**非空文本的下标。
     *
     * 取「第一段」而不是「最后一段」：同一段正文可能被拆成多个 text 块，
     * 它们属于同一个答案区，都要留在外面。-1 = 还没有答案。
     */
    const answerStartIdx = (() => {
      for (let k = anchorToolIdx + 1; k < blocks.length; k++) {
        const b = blocks[k]!;
        if (b.type === 'text' && b.text.trim().length > 0) return k;
      }
      return -1;
    })();
    const hasAnswer = answerStartIdx >= 0;

    /** 落在答案起点之后的进答案区，其余进过程区（直接平铺，不再套壳） */
    const push = (idx: number, node: React.ReactNode) => {
      if (hasAnswer && idx >= answerStartIdx) {
        answerNodes.push(node);
        return;
      }
      processNodes.push(node);
    };

    /**
     * 过程区 = 答案起点之前的全部块（工具 + 思考 + 中途旁白）。
     *
     * 2026-11-03：不再按 text 断段。收拢时整轮过程必须只剩**一条**摘要，
     * 中途旁白属于过程，跟着轨迹一起收，不再单独占行把答案往下推。
     *
     * 两个保险：过程区里得真的有工具（纯思考/纯文本消息不硬套摘要条）；
     * 且不能夹着 AgentTrace 不认识的块（image / artifact / note），
     * 遇到这种就退回原来的逐段渲染，保证其它块不会被吞掉。
     */
    const processEnd = hasAnswer ? answerStartIdx : blocks.length;
    const processBlocks = blocks.slice(0, processEnd);
    const groupProcess = canGroupProcess(processBlocks) && !processBlocks.some(block => block.type === 'text' && block.text.trim());
    // 正文出现即收；本轮结束（!isStreaming）也收 —— 没产出正文的轮不能摊着
    const collapseProcess = shouldFoldProcess({
      hasAnswer,
      streaming: !!message.isStreaming,
    });

    if (groupProcess) {
      processNodes.push(
        <AgentTrace
          key={`trace-${message.id}`}
          blocks={processBlocks}
          isStreaming={!!message.isStreaming}
          collapse={collapseProcess}
        />
      );
    }

    /**
     * A4：首字占位。
     *
     * 以前正文气泡要等第一个 token 到达才被插入，那一帧整条消息从
     * 「头部 + 状态行」一下长出一行正文：状态行往下跳一行，贴底的那条
     * 消息还要被滚动容器再拽一次。这里在**同一个槽位**先放一个与正文块
     * 同字体、同行高的光标行 —— 位置不变、高度提前占住，正文到达时只是
     * 把光标换成文字。
     *
     * 三个不显示的条件：
     *   · 已经有答案（`hasAnswer`）：真实正文已经接管这个槽位；
     *   · 失败（`message.error`）：错误卡在下方，光标会像「还在生成」；
     *   · 生图（`imageMode`）：图像产物不走文字气泡，光标是错误暗示。
     *
     * 用 `aria-hidden` + 纯装饰：读屏软件不该念出一个光标。
     */
    /* 2026-11-15：还没有任何内容块时不占位。
       刚发出请求的那几十毫秒里 `blocks` 是空数组，之前的占位行会先撑出
       一行光标（实测 57.4px）+ 列间距，状态行被推到下面，形成一个空洞；
       而此刻唯一该出现的是「正在处理」。有块之后（思考 / 工具 / 空文本块）
       照旧占位 —— 那时光标确实在等正文，行盒提前占住才有意义。 */
    const showAnswerPlaceholder =
      !!message.isStreaming && !hasAnswer && !message.error && !imageMode && blocks.length > 0;

    // 合并后从答案起点继续；未合并时仍从 0 开始走原来的逐段规则。
    let i = groupProcess ? processEnd : 0;
    while (i < blocks.length) {
      const block = blocks[i];
      if (block.type === 'tool') {
        const group: Block[] = [];
        let j = i;
        while (
          j < blocks.length &&
          (blocks[j].type === 'tool' || blocks[j].type === 'thinking')
        ) {
          group.push(blocks[j]);
          j++;
        }
        push(
          i,
          <AgentTrace
            key={`trace-${group[0].id}`}
            blocks={group}
            isStreaming={!!message.isStreaming}
            collapse={collapseProcess}
          />
        );
        i = j;
      } else {
        push(
          i,
          renderBlock(
            block,
            i,
            message.isStreaming,
            i === blocks.length - 1,
            defaultOpen,
            hasAnswer,
            messageClock,
            i === lastTextIdx,
            message.id,
          )
        );
        i++;
      }
    }

    return (
      <>
        {processNodes}
        {/* A4：与正文块同一个槽位、同一套排版类（字体/行高/断行），
            所以正文第一行落进来时高度与位置都不变；回合无正文地结束时
            由组件自己收拢，避免和轨迹折叠抢同一帧。 */}
        <StreamPlaceholder
          active={showAnswerPlaceholder}
          retire={!message.isStreaming && !hasAnswer && !message.error && !imageMode}
        />
        {answerNodes}
        {errorBlock}
      </>
    );
  };

  /**
   * A3：把正文渲染函数变成**引用稳定**的回调。
   *
   * `renderAssistantContent` 依赖大量本轮的状态（toBlocks / lastAssistantId /
   * resolveAgent ...），每帧都会是新函数；直接当 prop 传下去，MessageRow 的
   * memo 永远命中不了。这里用 ref 装最新实现、对外暴露一个空依赖的稳定壳：
   * 未变化的行被 memo 跳过（根本不会调用），变化的行调用时读到的仍是最新
   * 闭包。渲染期给 ref 赋值不产生副作用，废弃的并发渲染下一帧会被覆盖。
   */
  const renderContentRef = useRef<(message: Message, isLastAssistant: boolean) => React.ReactNode>(
    () => null
  );
  renderContentRef.current = (message, isLastAssistant) => {
    const content = renderAssistantContent(message, isLastAssistant);
    return message.kbRefs ? (
      <KbAnswerCitations message={message} sessionId={currentSessionId}>{content}</KbAnswerCitations>
    ) : content;
  };
  const renderContent = useCallback(
    (message: Message, isLastAssistant: boolean) =>
      renderContentRef.current(message, isLastAssistant),
    []
  );

  // 最新一条助手消息的 id —— 只有它的思考块默认展开。
  // 反向找第一条，而不是比索引：中途插入的编排叙述行（note）不该让「最后一条」
  // 错位，且最后一条可能是用户消息，此时没有消息需要默认展开。
  let lastAssistantId: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') { lastAssistantId = messages[i].id; break; }
  }
  const { rows, lastQuestionIndex } = useMemo(() => {
    const grouped: (Message | Message[])[] = [];
    let lastQuestionIndex = -1;
    for (const message of messages) {
      const process = researchMode && message.role === 'assistant' && (
        message.groupPhase === 'note' || /^research-(?:plan|search|review)$/.test(message.groupPhase ?? '') ||
        /^## (?:研究计划|检索记录|证据审阅)(?:\s|$)/.test(message.content) ||
        message.error || message.blocks?.some(block => block.type === 'error')
      );
      if (!process) {
        if (message.role === 'user') lastQuestionIndex = grouped.length;
        grouped.push(message);
      } else {
        const previous = grouped.at(-1);
        if (Array.isArray(previous)) previous.push(message);
        else grouped.push([message]);
      }
    }
    return { rows: grouped, lastQuestionIndex };
  }, [messages, researchMode]);

  const switchModelLabel = useCallback((modelId: string) => {
    const id = (modelId ?? '').trim();
    if (!id) return t('chat.switch.defaultModel');
    const known = models.find(model => model.modelId === id);
    if (known?.name) return known.name;
    if (id === ZCODE_NATIVE_MODEL) return t('chat.switch.zcodeNative');
    return parseZcodeModelId(id)?.modelId ?? id;
  }, [models, t]);
  const switchAgentLabel = useCallback((agentId: string | null) => {
    if (!agentId) return t('chat.switch.unknownAgent');
    return getAgent?.(agentId)?.name ?? agentId;
  }, [getAgent, t]);
  const renderSwitchRow = (event: SessionSwitch) => {
    const modelSwitch = event.kind === 'model';
    const kindLabel = t(modelSwitch ? 'chat.switch.model' : 'chat.switch.agent');
    const fromLabel = modelSwitch ? switchModelLabel(event.fromModel) : switchAgentLabel(event.fromAgentId);
    const toLabel = modelSwitch ? switchModelLabel(event.toModel) : switchAgentLabel(event.toAgentId);
    const fromModel = modelSwitch ? models.find(model => model.modelId === event.fromModel) : undefined;
    const toModel = modelSwitch ? models.find(model => model.modelId === event.toModel) : undefined;
    const renderEndpoint = (side: 'from' | 'to', label: string) => {
      const isFrom = side === 'from';
      const modelId = isFrom ? event.fromModel : event.toModel;
      const catalog = isFrom ? fromModel : toModel;
      const agentId = isFrom ? event.fromAgentId : event.toAgentId;
      return (
        <span
          data-switch-from={isFrom ? '' : undefined}
          data-switch-to={isFrom ? undefined : ''}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5"
          title={label}
        >
          {modelSwitch
            ? <ModelAvatar id={modelId} name={catalog?.name ?? label} provider={catalog?.providerName} size={18} />
            : <AgentAvatar id={agentId ?? undefined} name={label} tileSize={18} showTooltip={false} />}
          <span className="min-w-0 truncate text-body text-[var(--td-text-color-primary)]">{label}</span>
        </span>
      );
    };
    return (
      <section
        key={`switch-${event.id}`}
        data-session-switch-row
        data-switch-kind={event.kind}
        data-switch-id={event.id}
        role="group"
        aria-label={t('chat.switch.aria', { kind: kindLabel, from: fromLabel, to: toLabel })}
        className="flex min-h-[38px] min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-1.5 text-secondary"
      >
        <ArrowLeftRight size={14} strokeWidth={1.75} aria-hidden="true"
          className="shrink-0 text-[var(--td-text-color-secondary)]" />
        <span className="shrink-0 font-medium text-[var(--td-text-color-secondary)]">{kindLabel}</span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          {renderEndpoint('from', fromLabel)}
          <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true"
            className="shrink-0 text-[var(--td-text-color-secondary)]" />
          {renderEndpoint('to', toLabel)}
        </span>
      </section>
    );
  };

  const renderRow = (message: Message) => (
    <MessageRow
      key={message.id}
      message={message}
      researchReport={message.id === researchReportId && message.role === 'assistant'}
      isLastAssistant={message.id === lastAssistantId}
      userProfile={userProfile}
      verifications={verifications}
      hasReviewSnapshot={reviewIds.has(message.id)}
      refreshVerifications={refreshVerifications}
      currentSessionId={currentSessionId}
      assistantName={message.assistantName ?? (currentSessionId === ASSISTANT_SESSION_ID ? sessionTitle || ASSISTANT_SESSION_TITLE : undefined)}
      sessionCwd={sessionCwd}
      reviewPending={reviewPending}
      onReviewAsk={onReviewAsk}
      resolveAgent={resolveAgent}
      toBlocks={toBlocks}
      messageToMarkdown={messageToMarkdown}
      formatModelName={formatModelName}
      groupMode={groupMode}
      renderContent={renderContent}
      onShowAgentDetail={onShowAgentDetail}
      onEditMessage={onEditMessage}
      onRegenerate={onRegenerate}
      onBranch={onBranch}
      onForward={onForward}
    />
  );
  const recentSteps = renderResearchActivity
    ? rows.slice(lastQuestionIndex + 1).filter(Array.isArray).flat() : [];
  const renderHistoryRow = (message: Message, index: number) => {
    if (!history.enabled || message.note) return renderRow(message);
    return <HistoryRow message={message} index={index} pinned={history.pinned(index)} listeners={history.listeners}>
      {renderRow(message)}
    </HistoryRow>;
  };
  const timeline = useMemo(() => {
    const visibleSwitches = groupMode ? [] : switches ?? [];
    if (visibleSwitches.length === 0) {
      return rows.map((row, index) => ({ kind: 'row' as const, row, index }));
    }
    const orderedSwitches = visibleSwitches
      .map((event, seq) => {
        const at = Date.parse(event.createdAt);
        return { event, at: Number.isFinite(at) ? at : 0, seq };
      })
      .sort((a, b) => a.at - b.at || a.seq - b.seq);
    const rowTime = (row: Message | Message[]) => {
      const last = Array.isArray(row) ? row[row.length - 1] : row;
      const at = last?.timestamp instanceof Date ? last.timestamp.getTime() : 0;
      return Number.isFinite(at) ? at : 0;
    };
    const items: Array<
      | { kind: 'row'; row: Message | Message[]; index: number }
      | { kind: 'switch'; event: SessionSwitch }
    > = [];
    let rowIndex = 0;
    let switchIndex = 0;
    while (rowIndex < rows.length || switchIndex < orderedSwitches.length) {
      const nextRow = rows[rowIndex];
      const nextSwitch = orderedSwitches[switchIndex];
      if (nextRow !== undefined && (!nextSwitch || rowTime(nextRow) <= nextSwitch.at)) {
        items.push({ kind: 'row', row: nextRow, index: rowIndex });
        rowIndex++;
      } else if (nextSwitch) {
        items.push({ kind: 'switch', event: nextSwitch.event });
        switchIndex++;
      }
    }
    // 同一位置连续切换只留最新状态，避免堆叠多条记录。
    const visible: typeof items = [];
    for (const item of items) {
      const last = visible.length - 1;
      const previous = visible[last];
      if (item.kind === 'switch' && previous?.kind === 'switch') {
        // 换人后可能紧接着手选模型。状态行仍只展示最后一次切换，另保留对应的交接快照。
        visible[last] = item.event.kind === 'model' && previous.event.handoffSummary
          ? { ...item, event: { ...item.event, handoffSummary: previous.event.handoffSummary } }
          : item;
      } else visible.push(item);
    }
    return visible;
  }, [rows, switches, groupMode]);

  const renderResearchProcess = (steps: Message[], inline = false) => {
    const title = steps.some(message => message.error || message.blocks?.some(block => block.type === 'error'))
      ? t('chat.research.processIncomplete') : t('chat.research.process');
    const content = <div className="mt-1 flex min-w-0 flex-col gap-4">{steps.map(renderRow)}</div>;
    return inline ? <div data-research-process role="group" aria-label={title}>{content}</div> : (
      <details className="min-w-0" data-research-process>
        <summary className="tc-research-summary"><ChevronRight size={14} aria-hidden="true" />{title}</summary>
        <div className="pl-5">{content}</div>
      </details>
    );
  };

  return <ReviewChatMessages.Provider value={messages}>
    <div
      ref={rootRef}
      className="tc-chat-column flex min-w-0 flex-col gap-6"
      /* 消息行容器的稳定锚点。此前 `verify:groupchat` 是按
         `max-w-3xl` 这个**宽度类名**找它的，宽度一改成固定值
         整段断言就静默空转（rows=[]，于是「作者名标签」全红而看不出原因）。
         宽度是设计变量，不该被测试依赖 —— 留个 data 钩子。 */
      data-msg-list
      onCopy={handleCopy}
    >
      {timeline.map(item => item.kind === 'switch' ? (
        <Fragment key={item.event.id}>
          {renderSwitchRow(item.event)}
          {item.event.handoffSummary && (
            <details data-handoff-summary className="group -mt-6 min-w-0 pl-5 text-caption text-[var(--td-text-color-secondary)]">
              <summary className="flex min-h-8 w-fit cursor-pointer items-center gap-1 rounded focus-visible:shadow-[var(--tc-focus-shadow)]">
                <ChevronRight size={14} className="group-open:rotate-90" aria-hidden="true" />
                {t('chat.switch.handoff')}
              </summary>
              <div className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-body [overflow-wrap:anywhere]">
                {item.event.handoffSummary}
              </div>
            </details>
          )}
        </Fragment>
      ) : (
        <Fragment key={Array.isArray(item.row) ? item.row[0].id : item.row.id}>
          {Array.isArray(item.row)
            ? (!renderResearchActivity || item.index <= lastQuestionIndex) && renderResearchProcess(item.row)
            : renderHistoryRow(item.row, item.index)}
        </Fragment>
      ))}
      {renderResearchActivity?.(recentSteps.length ? renderResearchProcess(recentSteps, true) : undefined)}
      
      {/* 审批卡回到消息流（2026-11-18 内嵌化，ui-review P-1）：原右下角浮层
          盖住输入框、抢走视线，现在卡在消息列末尾、输入框上方，整列同宽。
          数据仍来自全局 permissionStore（队列 / 归属 / 送达判定在那边）；
          切走的会话由列表角标 + 「等待授权」预览承接（见 PermissionDock
          头注释），不是把卡还挂回 props 透传的老路。 */}
      <PermissionDock currentSessionId={currentSessionId ?? null} sessionLabel={sessionTitle} />

      <div ref={messagesEndRef} />
      {/* 选区工具条：复制 / 引用。portal 到 body，避免被滚动容器裁掉 */}
      <SelectionToolbar rootRef={rootRef} onQuote={onQuote} />
    </div>
  </ReviewChatMessages.Provider>;
}
