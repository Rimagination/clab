import { findListedModel, modelName } from '../modelPresentation';
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AssistantHandoffButton, AssistantHandoffContext, handoffText } from './AssistantHandoff';
import { FeatureDialog } from './FeatureDialog';
import { ContextMenu } from './ContextMenu';
import { createPortal } from 'react-dom';
import { Loading, MessagePlugin } from 'tdesign-react';
import { ArrowLeftRight, ArrowRight, ChevronRight, Copy, FileText, Pencil, Quote, RefreshCw, TextSelect, TriangleAlert, Undo2, X } from 'lucide-react';
import { CompactButton } from './CompactButton';
import { Message, Model, RegisteredAgent, Block, SessionSwitch } from '../types';
import type { ResearchTask } from '../../shared/research-queue';
import { legacyToBlocks, runActivity, textOfBlocks } from '../../shared/blocks';
import { ProcessFlow, StreamPhaseText } from './ProcessFlow';
import { isQuietRun, type BackgroundTask } from '../hooks/useBackgroundTasks';
import { formatHandledDurationText, hasFileEdits } from '../../shared/trace';
import { TurnReviewButton } from './TurnReview';
import { ReportedTurnEdits } from './TurnEdits';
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
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE, isAssistantChat, isAssistantTopic } from '../../shared/assistant-session';
import { AssistantMessageActions, AssistantMessageRow, UserMessageRow } from './ChatMessageRows';
import { useUserProfile } from '../userProfile';
import { ImageBubble } from './ImageBubble';
import { UserMessageAttachments } from './UserMessageAttachments';
import { splitChatAttachmentPaths } from '../../shared/pasted-image';
import { mediaTool, qoderVideoTasks, type VideoTask } from '../../shared/media';
import { AnswerFigure, AnswerMarkdown } from './AnswerMarkdown';
import { HandoffDetails } from './HandoffDetails';
import { ChatImageGallery } from './ChatImageGallery';
import { hostOf, readAnswerDocument, sanitizeHttpUrl } from '../answer/renderPlan';
import { chatFileTarget } from '../../shared/chat-files';
import { ChatMedia } from './ChatFileCard';
import { AnswerLinkCards } from './AnswerResources';
import { historyHeight, useMessageWindow, type HistoryListeners } from '../hooks/useMessageWindow';
import { formatUsage } from '../utils/formatUsage';
import { stripEmoji } from '../utils/plainText';
import { useTranslation } from '../i18n';
import { KbAnswerCitations } from './kb/KbAnswerCitations';
import { useAgentLogin } from '../agentLogin';
import { LoginTerminalDialog } from './LoginTerminalDialog';
import { PermissionDock } from './PermissionDock';
import { usePermissionSnapshot } from '../permissions/permissionStore';
import { ParticleStatusOrb } from './ParticleStatusOrb';
import { assistantPolicyRejection, lastTurn, modelRejected, retryNeedsReview } from '../../shared/failed-turn';
import { AssistantRouting } from './AssistantRouting';
import { chatFailureOf, hasContentOutsideFailure, nativeFailureText, withoutFailureEcho } from '../utils/chatFailure';
import { ZCODE_NATIVE_MODEL } from '../../shared/zcode-model';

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
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

/**
 * S2-4 / S1-2：本轮总耗时按界面语言格式化 —— 2026-11-20 起收口到
 * shared/trace.formatHandledDurationText（全站唯一出口，用量小字/状态行/
 * 头部同一份），本文件不再持有本地实现。
 */

export function GroupStartupStatus({ startedAt, stage }: { startedAt: number; stage: 'checking' | 'preparing' }) {
  const { t, locale } = useTranslation();
  const elapsed = useElapsed(startedAt, true) ?? 0;
  if (!elapsed) return null;
  return <div className="tc-chat-column flex items-center gap-2 py-2 text-secondary" role="status" data-group-stage={stage}>
    <ParticleStatusOrb state="working" size={16} />
    {t(stage === 'checking' ? 'chat.status.checkingMembers' : 'chat.status.preparingGroup')}
    <span className="tabular-nums" aria-live="off">{formatHandledDurationText(elapsed * 1000, locale)}</span>
  </div>;
}

function hasInlineProcess(blocks: readonly Block[] = []) {
  return blocks.some(block => block.type === 'tool' || block.type === 'thinking');
}

/**
 * 原生事件旁路（A111）—— 数据保留，**界面不再展示**（A149）。
 *
 * A111 的初衷是「映射不到 ≠ 丢掉」：适配器认不出的原生事件不能静默消失。
 * 那部分**全部保留**，只是落点不在消息流里了：
 *    `RunProjector` 仍然把它们聚合成 `raw` 块，随消息一起落库；
 *    用户侧要查时，`data/chat.db` 的 blocks 里原样在。
 *
 * 为什么撤掉展示：用户实测反馈那一行 `原生事件 7 条 sc/system/status  sid=…`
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
 *    working —— 灰色星轨缓慢流转 + 轻呼吸，阶段文案 + 「用时 N 秒」每秒跳动；
 *    silent  —— 静默 >60s（C8 看门狗，信号即 reconnecting）粒子转橙 +
 *                「已等待 N 秒（未收到内容）」，不假装还在正常生成；
 *    done    —— 回合结束（完成 / 停止）后本行多留 ~800ms：粒子向外扩散
 *                淡出，文案定格「已处理 X 秒」，随后整行交还操作行。
 *                总耗时口径不动（S1-2 单口径）：优先 message.durationMs
 *                （服务端 run_end 盖章，与消息头部同一个
 *                formatHandledDurationText），停止没有 durationMs 时才
 *                退回「回合起点 → 散开瞬间」的本机计时。
 */
function StreamStatus({
  startedAt,
  activeRun,
  blocks,
  imageMode,
  reconnecting,
  ended,
  endedAt,
  durationMs,
  groupAgentName,
  connecting,
}: {
  startedAt?: number;
  activeRun?: BackgroundTask;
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
  connecting?: boolean;
}) {
  const { t, locale } = useTranslation();
  const elapsed = useElapsed(startedAt, !ended);
  const elapsedText = formatHandledDurationText((elapsed ?? 0) * 1000, locale) || t('chat.turnUsage.zeroTime');
  const activity = imageMode ? 'image' : runActivity(blocks ?? []);
  const waiting = activity === 'idle' && !blocks?.some(b => b.type !== 'raw' && b.type !== 'note');
  const tool = activity === 'tool' && [...(blocks ?? [])].reverse().find(b => b.type === 'tool');
  const media = tool && tool.type === 'tool' && mediaTool(tool.name);
  const stage = waiting ? t(connecting ? 'chat.status.connecting' : 'chat.status.firstOutput') : activity === 'thinking' ? t('chat.status.thinking')
    : tool && tool.type === 'tool' ? (media ? t(`chat.status.${media}`) : t('chat.status.calling', { name: tool.name }))
    : activity === 'idle' ? t('chat.status.processing') : undefined;
  const label = imageMode
    ? t('chat.status.image')
    : stage ?? t('chat.status.writing');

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
      data-stream-phase={reconnecting ? 'reconnecting' : ended ? 'done' : waiting ? 'waiting' : activity}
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
        <span>{t('chat.status.silentWait', { n: elapsedText })}</span>
      ) : (
        <span className="flex min-w-0 items-baseline gap-x-1.5">
          <StreamPhaseText moving={!isQuietRun(activeRun)} text={groupAgentName
            ? stage ? groupAgentName + ' ' + stage : t('chat.status.groupReplying', { name: groupAgentName })
            : label} />
          <span className="shrink-0 tabular-nums">{elapsedText}</span>
        </span>
      )}
    </span>
  );
}

/** 回合结束后短暂保留已用时间，再换成操作行。 */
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
 * 历史消息挂载时不播散开动画。
 */
function TurnStatusSlot({
  message,
  activeRun,
  imageMode,
  groupAgentName,
  connecting,
  onSettleChange,
}: {
  message: Message;
  activeRun?: BackgroundTask;
  imageMode: boolean;
  groupAgentName?: string;
  connecting?: boolean;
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
  return (
    <StreamStatus
      activeRun={activeRun}
      startedAt={message.timestamp?.getTime()}
      blocks={message.blocks}
      imageMode={imageMode}
      reconnecting={message.reconnecting}
      ended={!active}
      endedAt={endedAt}
      durationMs={message.durationMs}
      groupAgentName={groupAgentName}
      connecting={connecting}
    />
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
 *    左键拖选：每一次 selectionchange 都被判成「没有选区」，工具条根本
 *     不出现（真实窗口里表现为「闪一下就没了」）；
 *    右键：onContextMenu 用 e.clientX/clientY 定位，能出来；但紧跟其后的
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
 *    `range.getBoundingClientRect()` → 0×0，`getClientRects()` → 空；
 *    `rectOfSelection` 只能靠端点元素框或指针坐标兜底，工具条贴不准；
 *    选区高亮按块盒子渲染，可能把块间空白一并画蓝（用户报的「选取溢出」）。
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
 *    只在**整个选区都在同一个 shadow root 里**时整形；跨出影子边界
 *     （例如拖到消息底部的时间戳行）的选区原样保留，不碰。
 *    任一段落按序找不到 → 放弃整形，**保住原生选区**，绝不把用户
 *     选中的东西弄丢。
 *    light DOM（用户消息气泡）里的选区浏览器自己就是精确的，直接返回 false。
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
 *    支持浏览器授权的 SDK 可以按需启动登录流，探测返回的 authUrl 仅作兼容。
 *    其余连接按已有入口打开登录配置，缺少入口时允许重新探测。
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
  const terminalAgent = agent?.login ? agent : undefined;
  const authUrl = agent?.status.authUrl;
  const canStartLogin = agent?.kind === 'sdk' && !agent.apiKeyOnly && !terminalAgent &&
    (agent.sdkProvider === undefined || agent.sdkProvider === 'tencent');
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

function FailedTurn({ message, kind, title, detail, action, inspect, model, busy, sessionMissing, retry,
  chooseModel, edit, earlierRisk, skip }: {
  message: Message;
  kind: string;
  title: string;
  detail?: string;
  action?: React.ReactNode;
  inspect?: () => void;
  model?: string;
  busy?: boolean;
  sessionMissing: boolean;
  retry?: ChatMessagesProps['onRegenerate'];
  chooseModel?: () => void;
  edit?: () => void;
  earlierRisk?: boolean;
  skip?: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const risk = earlierRisk || retryNeedsReview(message.blocks, message.toolCalls);
  const changed = retry && model && message.model && model !== message.model;
  const retryLabel = sessionMissing ? t('chat.error.sessionMissingAction') : risk ? t('chat.error.retryReview')
    : model ? t('chat.error.retryWith', { model }) : t('chat.error.retry');
  const resend = () => {
    if (risk && !reviewing) return setReviewing(true);
    setReviewing(false);
    retry?.(message, { freshNative: true, retryConfirmed: reviewing });
  };
  return (
    <section className="tc-chat-failure" data-chat-failure={kind}>
      <div className="tc-chat-failure-line">
        {detail ? (
          <button type="button" className="tc-chat-failure-reason" aria-expanded={expanded}
            title={t('chat.error.details')} onClick={() => setExpanded(!expanded)}>
            <strong>{title}</strong><ChevronRight size={14} aria-hidden="true" />
          </button>
        ) : <strong>{title}</strong>}
        {action}
        {chooseModel && !changed && !reviewing && (
          <CompactButton variant="text" disabled={busy} data-chat-failure-switch
            onClick={chooseModel}>{t('chat.switch.model')}</CompactButton>
        )}
        {!reviewing && (retry || edit || skip) && (
          <div className="tc-chat-failure-tools">
            {retry && <button type="button" className="tc-act-btn" disabled={busy}
              data-chat-failure-retry data-chat-failure-new-session={sessionMissing || undefined}
              aria-label={retryLabel} title={retryLabel} onClick={resend}>
              <RefreshCw size={15} aria-hidden="true" />
            </button>}
            {edit && <button type="button" className="tc-act-btn" disabled={busy} data-chat-failure-edit
              title={t('chat.edit.action')} aria-label={t('chat.edit.action')} onClick={edit}>
              <Pencil size={15} aria-hidden="true" />
            </button>}
            {skip && <button type="button" className="tc-act-btn" disabled={busy} data-skip-failure
              title={t('chat.error.skip')} aria-label={t('chat.error.skip')} onClick={skip}>
              <X size={16} aria-hidden="true" />
            </button>}
          </div>
        )}
      </div>
      {changed && <p>{t('chat.error.retryChanged', { model })}</p>}
      {reviewing && <div className="tc-chat-failure-line">
        <span role="alert">{t('chat.error.retryRisk')}</span>
        <CompactButton variant="text" disabled={busy} onClick={resend}>{t('chat.error.retryConfirm')}</CompactButton>
        <CompactButton variant="text" onClick={() => setReviewing(false)}>{t('settings.common.cancel')}</CompactButton>
      </div>}
      {expanded && detail && <div className="tc-chat-failure-details">
        {inspect && <button type="button" onClick={inspect}>{t('chat.error.inspectOpenCode')}</button>}
        <pre>{detail}</pre>
      </div>}
    </section>
  );
}

interface MessageRowProps {
  message: Message;
  researchReport?: boolean;
  /** 最新一条助手消息：只有它的思考块默认展开 */
  isLastAssistant: boolean;
  retryKey?: string;
  restoreFailure?: React.ReactNode;
  videos?: VideoTask[];
  onRetrieveVideo?: (id: string) => void;
  userProfile: ReturnType<typeof useUserProfile>;
  verifications: ReturnType<typeof useVerifications>['rows'];
  hasReviewSnapshot: boolean;
  reviewRoundId?: string;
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
  activeRun?: BackgroundTask;
  renderContent: (message: Message, isLastAssistant: boolean, activeRun?: BackgroundTask) => React.ReactNode;
  onShowAgentDetail?: (agentId: string) => void;
  onEditMessage?: (message: Message) => void;
  onRegenerate?: (message: Message, action?: { freshNative?: boolean; retryConfirmed?: boolean }) => void;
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
  restoreFailure,
  userProfile,
  verifications,
  hasReviewSnapshot,
  reviewRoundId,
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
  activeRun,
  groupMode = false,
  videos,
  onRetrieveVideo,
  onShowAgentDetail,
  onEditMessage,
  onRegenerate,
  onBranch,
  onForward,
}: MessageRowProps) {
  const { t, locale } = useTranslation();
  /**
   * 粒子状态行的「散开定格」是否在播（2026-11-18）。定格的 ~800ms 里，
   * 操作行先不挂载 —— 否则回合结束那一帧它们先出现、
   * 定格行卸载时同一位置又跳一次（见 TurnStatusSlot.onSettleChange）。
   * hooks 必须在 note 早退之前调用（条件早退不能跳过 hook）。
   */
  const [statusSettling, setStatusSettling] = useState(false);
  // A fast reply can arrive in the same render as its first frame. Use its
  // live completion time so a remounted row never starts the sweep over.
  const deliveryRow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!message.sentAt || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const bubble = deliveryRow.current?.querySelector<HTMLElement>('.tc-user-msg');
    const sender = document.querySelector('[data-chat-composer] t-chat-sender');
    const age = Math.max(0, Date.now() - message.sentAt);
    if (!bubble || !sender || age >= 280) return;
    const from = sender.getBoundingClientRect();
    const to = bubble.getBoundingClientRect();
    const dy = Math.min(30, Math.max(8, (from.top - to.bottom) * .4));
    const move = bubble.animate([
      { translate: '-8px ' + dy + 'px', opacity: .2, scale: '.98' },
      { translate: '0 0', opacity: 1, scale: '1' },
    ], { duration: 280, delay: -age, easing: 'cubic-bezier(.18,.82,.25,1)' });
    return () => move.cancel();
  }, [message.sentAt]);
  useLayoutEffect(() => {
    if (!message.deliveredAt || message.isStreaming || message.error || document.hidden ||
        matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const age = Math.max(0, Date.now() - message.deliveredAt);
    const row = deliveryRow.current;
    if (!row || age >= 950) return;
    row.style.setProperty('--tc-delivery-delay', `-${age}ms`);
    row.dataset.justDelivered = '';
    const reset = () => {
      row.style.removeProperty('--tc-delivery-delay');
      delete row.dataset.justDelivered;
    };
    const timer = window.setTimeout(reset, 1300 - age);
    return () => {
      window.clearTimeout(timer);
      reset();
    };
  }, [message.isStreaming, message.deliveredAt, message.error]);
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
    {message.id.startsWith('research-summary-') && /\]\(https?:\/\//i.test(message.content)
      ? <div className="tc-bubble-assistant tc-answer min-w-0 max-w-full leading-relaxed break-words">
          <AnswerMarkdown text={message.content} streaming={false} cwd={sessionCwd}
            sessionId={currentSessionId} messageId={message.id} />
        </div>
      : <p className="whitespace-pre-wrap break-words text-body">{message.content}</p>}
  </div>;
  // 编排叙述行：不套气泡外壳，直接居中一行
  if (message.note) return <>{renderNoteRow(message)}</>;

  const msgAgent = resolveAgent(message.agentId);
  const blocks = message.role === 'assistant' ? toBlocks(message) : [];
  const reportedPaths = !hasReviewSnapshot && !message.isStreaming ? [...new Set(blocks.flatMap(block => {
    if (block.type !== 'artifact' || block.mediaType !== 'application/vnd.clab.file-changes+json' ||
        !Array.isArray(block.data)) return [];
    return block.data.flatMap((item: unknown) => {
      if (!item || typeof item !== 'object' || !('path' in item) || typeof item.path !== 'string' || !item.path.trim()) return [];
      return [item.path.replace(/\\/g, '/')];
    });
  }))] : [];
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
  const footerUsage = message.role === 'assistant' && !(failureOnly && failure?.native)
    ? formatUsage({
        cost: message.cost,
        tokens: message.tokens,
        tokensPerSecond: message.tokensPerSecond,
        durationMs: hasInlineProcess(blocks) ? undefined : message.durationMs,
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

  if (message.role === 'user') {
    const attachments = splitChatAttachmentPaths(message.content);
    return (
      <UserMessageRow id={message.id} rowRef={deliveryRow} profile={userProfile} sentAt={message.sentAt}
        extraAction={restoreFailure}
        clientSource={message.clientSource}
        text={message.content} timestamp={message.timestamp}
        attachments={attachments && <UserMessageAttachments paths={attachments.paths} sessionId={currentSessionId} />}
        onEdit={onEditMessage ? () => onEditMessage(message) : undefined}
        onForward={onForward ? () => onForward(message) : undefined}>
        {attachments?.text ?? message.content}
      </UserMessageRow>
    );
  }

  const showFooter = !message.isStreaming && !statusSettling;
  const reviewable = showFooter && !failureOnly && !imageMode && !!currentSessionId && !!message.id;
  const checks = reviewable ? verifications.filter(row => row.message_id === message.id) : [];
  const auditFiles = reviewable && !message.error && hasFileEdits(blocks);
  // 有快照的文件卡独立保留。历史回复没有卡片时也可从操作栏进入审阅。
  const editRound = reviewable && hasReviewSnapshot ? reviewRoundId : undefined;
  const showChecks = reviewable && (auditFiles || (!editRound && (hasReviewSnapshot || checks.length > 0)));
  const reviewProps = {
    messageId: message.id, pending: reviewPending, rows: checks,
    onUpdated: refreshVerifications, onAsk: onReviewAsk,
  };
  return (
    <AssistantMessageRow id={message.id} rowRef={deliveryRow} agent={msgAgent} agentId={message.agentId}
      assistantName={assistantName} msgIsImage={msgIsImage} onShowAgentDetail={onShowAgentDetail}
      hideHeader={failureOnly && !message.providerReceipt}
      modelName={!groupMode && !msgIsImage && message.model && !message.providerReceipt ? formatModelName(message.model) : undefined}
      report={researchReport && <div className="research-report-label"><FileText size={15} aria-hidden="true" />{t('chat.research.reportLabel')}</div>}
      receipt={!groupMode && message.providerReceipt && <ProviderReceipt receipt={message.providerReceipt} />}>
      {renderContent(message, isLastAssistant, activeRun)}
      {reportedPaths.length > 0 && <ReportedTurnEdits messageId={message.id} paths={reportedPaths} />}

      {/* 回合状态行（A34 → 2026-11-19 星轨粒子环）：进行中 = 灰色亮弧流转 +
          阶段文案 + 秒数跳动；静默 >60s（看门狗）= 粒子转橙 + 已等待；
          回合结束（停止 / 完成）= 粒子散开 ~800ms 定格「已处理 X 秒」，
          随后把这一行交还给操作行（原「状态行 → 操作行」同槽位替换不变）。 */}
      {!failure && !hasInlineProcess(blocks) && (
        <TurnStatusSlot
          message={message}
          connecting={msgAgent?.status.onDemand}
          activeRun={activeRun}
          imageMode={imageMode}
          groupAgentName={groupMode && !imageMode ? assistantName || msgAgent?.name || message.agentId || 'Agent' : undefined}
          onSettleChange={setStatusSettling}
        />
      )}

      {videos?.map(({ id, state }) => (
        <div key={id} className="flex flex-wrap items-center gap-2 text-caption text-[var(--td-text-color-secondary)]"
          data-video-task={id} role="status">
          <span>{t(`media.${state}`)}</span>
          <code className="select-text break-all">{id}</code>
          {(state === 'pending' || state === 'retry') && !message.isStreaming && (
            <CompactButton variant="text" disabled={!onRetrieveVideo} title={t('media.lookupHint')}
              onClick={() => onRetrieveVideo?.(id)}>{t('media.lookup')}</CompactButton>
          )}
        </div>
      ))}

      {editRound && currentSessionId && (
        <TurnReviewButton {...reviewProps} key={editRound} sessionId={currentSessionId} hasSnapshot roundId={editRound} />
      )}

      {showFooter && ((!failureOnly && !message.error) || footerUsage || showChecks || restoreFailure) && (
        <AssistantMessageActions timestamp={failureOnly || message.error ? undefined : message.timestamp}
          actions={failureOnly || message.error ? undefined : {
            text: stripEmoji(readAnswerDocument(hideFormulaEvidence(textOfBlocks(blocks))).text),
            shareText: messageToMarkdown(message),
            onRegenerate: onRegenerate ? () => onRegenerate(message) : undefined,
            onBranch: onBranch ? () => onBranch(message) : undefined,
            onForward: onForward ? () => onForward(message) : undefined,
          }}>
          {showChecks && currentSessionId && (
            <TurnReviewButton {...reviewProps} key={currentSessionId} sessionId={currentSessionId}
              hasSnapshot={hasReviewSnapshot && !editRound} auditFiles={auditFiles} cwd={sessionCwd ?? undefined} />
          )}
          {restoreFailure}
          {footerUsage && <span className="tc-msg-usage" data-usage={footerUsage} title={footerUsage}>{footerUsage}</span>}
        </AssistantMessageActions>
      )}
    </AssistantMessageRow>
  );
});

// Subscribe to the current row renderer only once the content enters the window.
// A streaming update must not allocate a MessageRow or reconcile its props for
// thousands of off-screen messages. The slot itself stays put for deep links.
const HistoryRenderer = createContext<(message: Message) => React.ReactNode>(() => null);

function VisibleHistoryMessage({ message }: { message: Message }) {
  const render = useContext(HistoryRenderer);
  return render(message);
}

const HistoryRow = memo(function HistoryRow({ message, index, pinned, listeners }: {
  message: Message; index: number; pinned: boolean; listeners: HistoryListeners;
}) {
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    listeners.set(message.id, setVisible);
    return () => { listeners.delete(message.id); };
  }, [listeners, message.id]);
  const mounted = pinned || message.isStreaming || visible;
  return <div data-history-slot={message.id} data-history-index={index} className="min-w-0"
    id={mounted ? undefined : 'msg-' + message.id} data-message-id={mounted ? undefined : message.id}
    aria-hidden={mounted ? undefined : true} style={mounted ? undefined : { height: historyHeight(message) }}>
    {mounted && <VisibleHistoryMessage message={message} />}
  </div>;
});

// The provider still updates visible messages. Stable chunks skip rebuilding
// thousands of placeholder elements on every delta of a long direct reply.
const chunkSize = 64;
const HistoryChunk = memo(function HistoryChunk({ rows, start, firstPinned, listeners }: {
  rows: Message[]; start: number; firstPinned: number; listeners: HistoryListeners;
}) {
  return rows.map((message, i) => <HistoryRow key={message.id} message={message} index={start + i}
    pinned={i >= firstPinned} listeners={listeners} />);
}, (a, b) => a.start === b.start && a.firstPinned === b.firstPinned && a.listeners === b.listeners &&
  a.rows.length === b.rows.length && a.rows.every((row, i) => row === b.rows[i]));

interface ChatMessagesProps {
  activeRuns?: readonly BackgroundTask[];
  historyOrigin?: 'latest' | 'start';
  messages: Message[];
  switches?: SessionSwitch[];
  models: Model[];
  retryModel?: string;
  retryBusy?: boolean;
  skippedReply?: string;
  onSkipFailure?: (replyId: string, skip: boolean) => void;
  onChooseRetryModel?: () => void;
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
  /** 仅允许在原单聊中取回已提交的视频。 */
  onRetrieveVideo?: (id: string) => void;
  /** 群聊模式：在气泡上方显示作者名，并渲染编排叙述行 */
  groupMode?: boolean;
  researchMode?: boolean;
  researchTask?: ResearchTask | null;
  groupFollowup?: React.ReactNode;
  renderResearchActivity?: (process?: React.ReactNode) => React.ReactNode;
  groupActivity?: React.ReactNode;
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
  onRegenerate?: (message: Message, action?: { freshNative?: boolean; retryConfirmed?: boolean }) => void;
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
  assistantDisplayName?: string;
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
  retryModel,
  retryBusy,
  skippedReply,
  onSkipFailure,
  onChooseRetryModel,
  messagesEndRef,
  getAgent,
  agent,
  groupMode = false,
  onRetrieveVideo,
  researchMode = false,
  researchTask,
  groupFollowup,
  renderResearchActivity,
  groupActivity,
  activeRuns,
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
  assistantDisplayName, sessionTitle,
  sessionCwd,
}: ChatMessagesProps) {
  const { t, locale } = useTranslation();
  const { items: approvals } = usePermissionSnapshot();
  const pendingTools = useMemo(() => new Set(approvals
    .filter(item => item.sessionId === currentSessionId && item.state !== 'stale')
    .map(item => item.request.toolUseId).filter(Boolean)), [approvals, currentSessionId]);
  const canHandoff = useContext(AssistantHandoffContext) && onForward && currentSessionId && !isAssistantChat(currentSessionId);
  const [menu, setMenu] = useState<{ x: number; y: number; message: Message; text: string }>();
  const [preview, setPreview] = useState<string>();
  const [instruction, setInstruction] = useState('');
  const en = locale === 'en';
  const handoffLabel = en ? 'Hand off to assistant' : '交给助理处理';
  useEffect(() => { setMenu(undefined); setPreview(undefined); }, [currentSessionId]);
  /** 消息区根节点：选区工具条用它判断「选区是不是在这片消息里」 */
  const rootRef = useRef<HTMLDivElement>(null);
  const plain = historyOrigin === 'latest' && !researchMode && !groupMode && !groupActivity &&
    !switches?.length && !messages.some(m => m.note);
  const history = useMessageWindow(rootRef, messages, researchMode ? undefined : historyOrigin, plain);
  const chunked = history.enabled && plain;
  /** A115：用户自己的资料（昵称 + 头像）—— 用户消息那颗头像用它渲染 */
  const userProfile = useUserProfile();
  /** A97：验证结果（按会话取一次，前端按 message_id 分组） */
  const { rows: verifications, reviewIds, reviewRounds, refresh: refreshVerifications } = useVerifications(currentSessionId, reviewPending);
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
    return modelName(modelId, findListedModel(models, modelId)?.name);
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
    at?: string,
    messageId?: string,
  ): React.ReactNode => {
    if (block.type === 'text') {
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
            messageId={messageId}
            live={isStreaming}
          />
        </div>
      );
    }

    // 思考与工具统一由 ProcessFlow 处理。
    if (block.type === 'thinking' || block.type === 'tool') return null;

    if (block.type === 'image') {
      return <ImageBubble key={block.id} image={block.image} sessionId={currentSessionId} />;
    }

    if (block.type === 'artifact') {
      const local = block.uri ? chatFileTarget(block.uri) : undefined;
      const imageType = block.mediaType?.startsWith('image/');
      const isImage = local && block.data === undefined ? local.kind === 'image' : imageType;
      if (!isStreaming && messageId && (local?.kind === 'audio' || local?.kind === 'video')) {
        return <ChatMedia key={block.id} messageId={messageId} source={local.source} label={block.name} note={block.description} />;
      }
      if (!isImage && block.uri && block.data === undefined) {
        const remote = sanitizeHttpUrl(block.uri);
        const localFile = !isStreaming && messageId && local?.kind === 'document' ? local.file : undefined;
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
      const imageData = imageType &&
        !!block.data && typeof block.data === 'object' &&
        (block.data as { encoding?: unknown }).encoding === 'base64' &&
        typeof (block.data as { content?: unknown }).content === 'string'
        ? (block.data as { content: string }).content
        : undefined;
      const safeArtifactHref = (() => {
        if (!block.uri) return undefined;
        if (/^\/api\/images\/[\w.-]+$/.test(block.uri) ||
          (!isImage && /^\/(?![\/\\])/.test(block.uri))) return block.uri;
        try {
          const url = new URL(block.uri);
          return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
        } catch {
          return undefined;
        }
      })();
      if (isImage) {
        const alt = block.description || block.name;
        if (imageData) return <div key={block.id} data-artifact={block.id} data-answer-image>
          <ChatImageGallery standalone images={[{ src: `data:${block.mediaType};base64,${imageData}`, alt,
            name: block.name, sessionId: currentSessionId }]} />
        </div>;
        if (block.uri && (safeArtifactHref || local?.kind === 'image')) {
          if (!safeArtifactHref && isStreaming) return null;
          return <div key={block.id} data-artifact={block.id} data-answer-image>
            <AnswerFigure figure={{ kind: 'figure', source: block.uri, alt }} messageId={messageId} sessionId={currentSessionId} />
          </div>;
        }
      }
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
          {block.data !== undefined && (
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

  // 有思考或工具时由 ProcessFlow 显示阶段，普通回复使用 TurnStatusSlot。
  const renderAssistantContent = (message: Message, defaultOpen = false, activeRun?: BackgroundTask) => {
    const imageMode = !!message.imageGeneration || !!message.images?.some(image => image.provider);
    /** A174：证据块摘要里的时间（消息时间，取到分钟；没有就不显示） */
    const messageClock = (() => {
      const ts = message.timestamp;
      if (!(ts instanceof Date) || Number.isNaN(ts.getTime())) return undefined;
      return `${String(ts.getHours()).padStart(2, '0')}:${String(ts.getMinutes()).padStart(2, '0')}`;
    })();
    // Native file events are combined once beneath the reply, outside the tool trace.
    const allBlocks = toBlocks(message).filter(block =>
      block.type !== 'artifact' || block.mediaType !== 'application/vnd.clab.file-changes+json');
    const failure = chatFailureOf(message, allBlocks);
    const blocks = failure ? withoutFailureEcho(allBlocks, failure) : allBlocks;
    const failedAgent = failure ? resolveAgent(message.agentId) : undefined;
    const upstreamFailure = message.providerReceipt?.failure;
    const accessBlocked = isAssistantChat(currentSessionId) && !!failure && assistantPolicyRejection(failure.reason);
    const missing = failure?.reason.match(/^本轮已中断，(\d+) 项操作未回传结果/);
    const fileIssue = failure?.reason.match(/^文件核验未通过。(.+)/)?.[1];
    const auth = failure?.kind === 'auth' && (!upstreamFailure || upstreamFailure.kind === 'unknown') && !message.providerReceipt?.notCalled;
    const sessionMissing = failure?.kind === 'session-missing';
    const invalidModel = failure && !auth && !sessionMissing && modelRejected(failure.reason);
    const usesKey = failedAgent?.kind === 'http' || failedAgent?.apiKeyOnly;
    const usage = failure?.kind === 'cli-usage';
    const unsupported = failure?.reason.includes('未检测到 OpenCode 的 --auto 选项');
    const latest = messages.at(-1)?.id === message.id && !message.isStreaming;
    const canSkip = latest && onSkipFailure && !imageMode;
    const canRetry = latest && defaultOpen && !imageMode && !unsupported &&
      message.blocks?.some(block => block.type === 'error') && !!onRegenerate;
    const promptIndex = failure && canRetry ? lastTurn(messages)?.index ?? -1 : -1;
    const errorBlock = !failure || dismissedReply === message ? null : failure.native ? (
      <p className="tc-chat-failure flex select-text items-start gap-2" data-chat-failure={failure.native.kind}
        role={failure.native.kind === 'free-limit' ? 'note' : 'alert'}>
        {failure.native.kind !== 'free-limit' && (
          <TriangleAlert className="mt-0.5 shrink-0 text-[var(--td-warning-color)]" size={16} aria-hidden="true" />
        )}
        <span className="min-w-0 whitespace-pre-wrap">{nativeFailureText(failure.native, t)}</span>
      </p>
    ) : fileIssue ? (
      <p className="tc-chat-failure tc-file-issue" data-chat-failure="file" role="note">
        {fileIssue}
        {canSkip && <span className="tc-chat-failure-tools">
          <button type="button" className="tc-act-btn" disabled={retryBusy} data-skip-failure
            title={t('chat.error.skip')} aria-label={t('chat.error.skip')} onClick={() => onSkipFailure(message.id, true)}>
            <X size={16} aria-hidden="true" />
          </button>
        </span>}
      </p>
    ) : (
      <FailedTurn key={retryModel} message={message} kind={failure.kind} busy={retryBusy}
        title={usage ? t('chat.error.cliUsage')
          : unsupported ? t('chat.error.noAuto')
          : missing ? t('chat.watch.incomplete', { n: Number(missing[1]) })
          : accessBlocked ? '未发送，' + failure.reason.replace(/^本轮未发送。/, '')
            .replace(/未授权该成员或 API。请在「用量与授权」中检查设置。$/, '尚未获得调用授权')
            .replace(/[。，]请在「用量与授权」中检查设置。$/, '')
          : auth ? t(usesKey ? 'chat.error.credentialTitle' : 'chat.error.loginTitle', { name: failedAgent?.name ?? 'Agent' })
          : invalidModel ? t('chat.error.modelRejected')
          : sessionMissing ? t('chat.error.sessionMissingTitle')
          : failure.kind === 'balance' ? t('chat.error.balanceTitle')
          : failure.kind === 'network' ? t('chat.error.networkHint')
          : failure.kind === 'quota' ? t('chat.error.quotaHint')
          : message.providerReceipt?.notCalled ? t('chat.error.assistantNotSent')
          : t('chat.error.noReply', { name: failedAgent?.name ?? message.assistantName ?? 'Agent' })}
        detail={accessBlocked ? undefined : failure.message}
        action={latest && (accessBlocked ? <AssistantRouting recovery /> : auth &&
          <AuthErrorActions agentId={message.agentId ?? failedAgent?.id} agent={failedAgent}
            onOpenCredential={onOpenCredential} onAuthRecovered={onAuthRecovered} />)}
        inspect={latest && (usage || unsupported) && onShowAgentDetail ? () => onShowAgentDetail('opencode') : undefined}
        model={retryModel} sessionMissing={sessionMissing} retry={canRetry ? onRegenerate : undefined}
        edit={!usage && promptIndex >= 0 && onEditMessage ? () => onEditMessage(messages[promptIndex]) : undefined}
        earlierRisk={promptIndex >= 0 && messages.slice(promptIndex + 1, -1).some(row => retryNeedsReview(row.blocks, row.toolCalls))}
        chooseModel={canRetry && !accessBlocked && (invalidModel || failure.kind === 'balance' || failure.kind === 'quota')
          ? onChooseRetryModel : undefined}
        skip={canSkip ? () => onSkipFailure(message.id, true) : undefined} />
    );

    if (failure && !hasContentOutsideFailure(blocks)) return errorBlock;

    // 图片、附件与提示沿用原有渲染器，始终显示在步骤折叠区外。
    if (hasInlineProcess(blocks)) {
      return (
        <>
          <ProcessFlow
            blocks={blocks}
            pendingTools={message.isStreaming ? pendingTools : undefined}
            activeRun={activeRun}
            isStreaming={!!message.isStreaming}
            memberName={groupMode ? message.assistantName || resolveAgent(message.agentId)?.name || message.agentId || 'Agent' : undefined}
            startedAt={message.timestamp?.getTime()}
            reconnecting={message.reconnecting}
            renderSupplement={(block, index) => renderBlock(block, index, message.isStreaming,
              index === blocks.length - 1, messageClock, message.id)}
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

    return (
      <>
        {blocks.map((block, index) => renderBlock(
          block, index, message.isStreaming, index === blocks.length - 1, messageClock, message.id,
        ))}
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
  const renderContentRef = useRef<MessageRowProps['renderContent']>(
    () => null
  );
  renderContentRef.current = (message, isLastAssistant, activeRun) => {
    const content = renderAssistantContent(message, isLastAssistant, activeRun);
    return message.kbRefs ? (
      <KbAnswerCitations message={message} sessionId={currentSessionId}>{content}</KbAnswerCitations>
    ) : content;
  };
  const renderContent = useCallback(
    (message: Message, isLastAssistant: boolean, activeRun?: BackgroundTask) =>
      renderContentRef.current(message, isLastAssistant, activeRun),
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
    if (chunked) return { rows: grouped, lastQuestionIndex };
    // Keep earlier checkpoints available under the process disclosure after a resume.
    const prefix = researchTask && `research-summary-${researchTask.id}-`;
    let latest: Message | undefined;
    if (prefix) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].id.startsWith(prefix)) { latest = messages[i]; break; }
      }
    }
    for (const message of messages) {
      const process = researchMode && message.id !== researchTask?.reportMessageId && message.role === 'assistant' && (
        (prefix && message.id.startsWith(prefix) && (message !== latest || researchTask?.status === 'running' ||
          (researchTask?.status === 'complete' && !researchTask.delivery))) ||
        message.groupPhase === 'note' || /^research-(?:plan|search|independent|review)$/.test(message.groupPhase ?? '') ||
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
  }, [messages, researchMode, chunked, researchTask?.id, researchTask?.status, researchTask?.delivery]);

  const switchModelLabel = useCallback((modelId: string) => {
    const id = (modelId ?? '').trim();
    if (!id) return t('chat.switch.defaultModel');
    if (id === ZCODE_NATIVE_MODEL) return t('chat.switch.zcodeNative');
    return modelName(id, findListedModel(models, id)?.name);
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
    const fromModel = modelSwitch ? findListedModel(models, event.fromModel) : undefined;
    const toModel = modelSwitch ? findListedModel(models, event.toModel) : undefined;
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
            ? <ModelAvatar agentId={agentId ?? undefined} id={modelId} name={catalog?.name ?? label} provider={catalog?.providerName} size={18} />
            : <AgentAvatar id={agentId ?? undefined} name={label} tileSize={18} showTooltip={false} />}
          <span className={'min-w-0 truncate text-body' + (isFrom && !modelSwitch ? '' : ' text-[var(--td-text-color-primary)]')}>{label}</span>
        </span>
      );
    };
    const label = t('chat.switch.aria', { kind: kindLabel, from: fromLabel, to: toLabel });
    const { handoffSummary: text, handoffPreview: info } = event;
    const endpoints = <>
      {renderEndpoint('from', fromLabel)}
      <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--td-text-color-secondary)]" />
      {renderEndpoint('to', toLabel)}
    </>;
    // A manual model choice can follow an Agent change at the same point in
    // the timeline. Keep the carried handoff accessible on that single row.
    const hasDetails = !modelSwitch || !!text || !!info;
    return (
      <section key={`switch-${event.id}`} data-session-switch-row data-switch-kind={event.kind} data-switch-id={event.id}
        role="group" aria-label={label} className="min-w-0 text-secondary text-[var(--td-text-color-secondary)]">
        {hasDetails ? (
          <HandoffDetails event={event} label={label}>{endpoints}</HandoffDetails>
        ) : (
          <div className="flex min-h-[38px] min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
            <ArrowLeftRight size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
            <span className="shrink-0 font-medium">{kindLabel}</span>
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">{endpoints}</span>
          </div>
        )}
      </section>
    );
  };

  const videoRows = useMemo(() => {
    const rows = new Map<string, VideoTask[]>();
    if (!groupMode && agent?.id === 'qoder') {
      for (const task of qoderVideoTasks(messages).values()) {
        rows.set(task.messageId, [...(rows.get(task.messageId) ?? []), task]);
      }
    }
    return rows;
  }, [messages, groupMode, agent?.id]);
  const latest = onEditMessage ? lastTurn(messages) : undefined;
  const editablePrompt = latest && !latest.prompt.images?.length &&
    !latest.replies.some(row => row.images?.length || row.imageGeneration) ? latest.prompt : undefined;
  // 只有错误的空回复不占一行，恢复按钮随原提问的操作栏显示。
  const dismissedIndex = skippedReply && onSkipFailure ? messages.findIndex(row => row.id === skippedReply) : -1;
  const dismissedReply = messages[dismissedIndex];
  const dismissedError = dismissedReply && chatFailureOf(dismissedReply);
  const previous = messages[dismissedIndex - 1];
  const restoreOnPrompt = dismissedError && previous?.role === 'user' && !dismissedReply.providerReceipt &&
    !hasContentOutsideFailure(withoutFailureEcho(toBlocks(dismissedReply), dismissedError));
  const restoreTarget = restoreOnPrompt ? previous : dismissedReply;
  const renderRow = (message: Message) => restoreOnPrompt && message === dismissedReply ? null : (
    <MessageRow
      key={message.id}
      message={message}
      researchReport={message.id === researchTask?.reportMessageId && message.role === 'assistant'}
      videos={videoRows.get(message.id)}
      onRetrieveVideo={videoRows.has(message.id) ? onRetrieveVideo : undefined}
      isLastAssistant={message.id === lastAssistantId}
      restoreFailure={dismissedError && message === restoreTarget && onSkipFailure ? (
        <button className="tc-act-btn" type="button" disabled={retryBusy} data-skipped-failure
          title={t('chat.error.showAgain')} aria-label={t('chat.error.showAgain')}
          onClick={() => onSkipFailure(dismissedReply.id, false)}>
          <Undo2 size={16} aria-hidden="true" />
        </button>
      ) : undefined}
      retryKey={message.id === lastAssistantId ? JSON.stringify([retryModel, retryBusy, skippedReply, messages.at(-1)?.id]) : undefined}
      userProfile={userProfile}
      verifications={verifications}
      hasReviewSnapshot={reviewIds.has(message.id)}
      reviewRoundId={reviewRounds.get(message.id)}
      refreshVerifications={refreshVerifications}
      currentSessionId={currentSessionId}
      assistantName={message.assistantName ?? (isAssistantTopic(currentSessionId) ? assistantDisplayName || ASSISTANT_SESSION_TITLE : currentSessionId === ASSISTANT_SESSION_ID ? sessionTitle || ASSISTANT_SESSION_TITLE : undefined)}
      sessionCwd={sessionCwd}
      reviewPending={reviewPending}
      onReviewAsk={onReviewAsk}
      resolveAgent={resolveAgent}
      toBlocks={toBlocks}
      messageToMarkdown={messageToMarkdown}
      formatModelName={formatModelName}
      groupMode={groupMode}
      renderContent={renderContent}
      activeRun={message.isStreaming ? activeRuns?.find(run =>
        run.sessionId === currentSessionId && run.messageId === message.id) : undefined}
      onShowAgentDetail={onShowAgentDetail}
      onEditMessage={message === editablePrompt ? onEditMessage : undefined}
      onRegenerate={!videoRows.has(message.id) && message.id === messages.at(-1)?.id && !chatFailureOf(message) ? onRegenerate : undefined}
      onBranch={onBranch}
      onForward={onForward}
    />
  );
  const recentSteps = renderResearchActivity
    ? rows.slice(lastQuestionIndex + 1).filter(Array.isArray).flat() : [];
  const renderHistoryRow = (message: Message, index: number) => {
    if (!history.enabled || message.note) return renderRow(message);
    return <HistoryRow message={message} index={index} pinned={history.pinned(index)} listeners={history.listeners} />;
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
        visible[last] = item.event.kind === 'model' && (previous.event.handoffSummary || previous.event.handoffPreview)
          ? { ...item, event: { ...item.event, handoffSummary: previous.event.handoffSummary,
            handoffPreview: previous.event.handoffPreview } }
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

  const researchActivity = renderResearchActivity?.(recentSteps.length ? renderResearchProcess(recentSteps, true) : undefined);
  const lastQuestion = rows[lastQuestionIndex];
  // Old research runs retained their evidence and draft, but no visible closing
  // message. Render it in place without rewriting history or attaching it to a later question.
  const legacyDelivery = researchTask?.delivery && lastQuestion && !Array.isArray(lastQuestion) &&
    lastQuestion.id === researchTask.id && !messages.some(m => m.id.startsWith(`research-summary-${researchTask.id}-`))
    ? renderRow({ id: `research-summary-${researchTask.id}`, role: 'assistant', note: true,
      timestamp: lastQuestion.timestamp, content: researchTask.delivery,
      blocks: [{ id: researchTask.id, type: 'note', text: researchTask.delivery, level: 'info', speaker: 'clab' }] })
    : null;
  return <ReviewChatMessages.Provider value={messages}>
    {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(undefined)} items={[
      { key: 'copy', label: en ? 'Copy' : '复制', onSelect: () => {
        void copyPlainText(menu.text).then(() => MessagePlugin.success(t('chat.copy.done')))
          .catch(() => MessagePlugin.error(t('chat.copy.failedBrowser')));
      } },
      { key: 'forward', label: t('handoff.forward'), onSelect: () => onForward?.(menu.message) },
      { key: 'assistant', label: handoffLabel, onSelect: () => {
        setPreview(handoffText(menu.text, 4000));
        setInstruction('');
      } },
    ]} />}
    {preview !== undefined && <FeatureDialog title={handoffLabel} width={520} anchor="data-message-handoff"
      subtitle={en ? 'Review the text. Attachments, tool logs and other messages are excluded.' : '核对要发送的正文，不附带附件、工具记录或其他消息。'}
      onClose={() => setPreview(undefined)}>
      <div className="clab-feature-body grid content-start gap-3">
        <textarea className="tc-input h-auto min-h-32 w-full" aria-label={en ? 'Message' : '消息正文'}
          value={preview} maxLength={4000} onChange={e => setPreview(e.target.value)} />
        <input className="tc-input w-full" value={instruction} maxLength={1000}
          placeholder={en ? 'What should the assistant do? (optional)' : '希望助理做什么（可选）'}
          aria-label={en ? 'Instructions' : '补充要求'} onChange={e => setInstruction(e.target.value)} />
      </div>
      <div className="clab-feature-footer">
        <button type="button" className="tc-btn-secondary" onClick={() => setPreview(undefined)}>{t('settings.common.cancel')}</button>
        <AssistantHandoffButton kind="message" items={[preview]} instruction={instruction}
          disabled={!preview.trim()} onSubmit={() => setPreview(undefined)} />
      </div>
    </FeatureDialog>}
    <div
      ref={rootRef}
      className="tc-chat-column flex min-w-0 flex-col gap-6"
      /* 消息行容器的稳定锚点。此前 `verify:groupchat` 是按
         `max-w-3xl` 这个**宽度类名**找它的，宽度一改成固定值
         整段断言就静默空转（rows=[]，于是「作者名标签」全红而看不出原因）。
         宽度是设计变量，不该被测试依赖 —— 留个 data 钩子。 */
      data-msg-list
      onCopy={handleCopy}
      onContextMenu={event => {
        if (!canHandoff || event.defaultPrevented || window.getSelection()?.toString().trim()) return;
        if (event.nativeEvent.composedPath().some(node => node instanceof Element &&
          node.matches('a,button,input,textarea,select,img,video,audio,[contenteditable=true],[data-group-mention-avatar],[role=button]'))) return;
        const id = (event.target as Element).closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
        const message = id && messages.find(m => m.id === id);
        if (!message || message.isStreaming || !['user', 'assistant'].includes(message.role)) return;
        const text = message.role === 'user' ? splitChatAttachmentPaths(message.content)?.text ?? message.content
          : readAnswerDocument(hideFormulaEvidence(textOfBlocks(toBlocks(message)))).text;
        if (!text.trim()) return;
        event.preventDefault();
        event.stopPropagation();
        setMenu({ x: event.clientX, y: event.clientY, message, text });
      }}
    >
      <HistoryRenderer.Provider value={renderRow}>
        {chunked ? Array.from({ length: Math.ceil(messages.length / chunkSize) }, (_, i) => {
          const start = i * chunkSize;
          return <HistoryChunk key={messages[start].id} rows={messages.slice(start, start + chunkSize)}
            start={start} firstPinned={Math.max(0, Math.min(chunkSize, history.firstPinned - start))}
            listeners={history.listeners} />;
        }) : timeline.map(item => item.kind === 'switch' ? (
          renderSwitchRow(item.event)
        ) : (
          <Fragment key={Array.isArray(item.row) ? item.row[0].id : item.row.id}>
            {Array.isArray(item.row)
              ? (!renderResearchActivity || item.index <= lastQuestionIndex) && renderResearchProcess(item.row)
              : renderHistoryRow(item.row, item.index)}
            {item.index === lastQuestionIndex && groupActivity}
            {item.index === lastQuestionIndex && researchActivity}
          </Fragment>
        ))}
      </HistoryRenderer.Provider>
      {lastQuestionIndex < 0 && groupActivity}
      {lastQuestionIndex < 0 && researchActivity}
      {legacyDelivery}
      {groupFollowup}
      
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
