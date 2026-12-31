import { useState, useCallback, useEffect, useRef } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { isAssistantChat } from '../../shared/assistant-session';
import { v4 as uuidv4 } from 'uuid';
import { Message, type MessageDelivery, PermissionMode, Session, CustomAgent, ImageBlock } from '../types';
// A132：答复口与待授权队列都收到全局 store 里，这里只负责把流事件喂进去。
// 以前这里既攥单值 state、又自己 fetch 答复，导致并行会话后来的顶掉前一条。
import { push as pushPermission, markSessionEnded } from '../permissions/permissionStore';
import { trackFirstSend, waitForSessionPermission } from '../lib/session-permissions';
// C8：SSE 静默看门狗。后端心跳注释帧唤醒 read()；这里检测 60s 无任何帧并重连。
import { createSilenceWatchdog } from '../lib/sse-watchdog';
// F0-02②：SSE 分帧/解析与群聊共用一份，不再各写一遍。
import { readSseStream } from '../lib/sse-parse';
import { chatFailureOf } from '../utils/chatFailure';
import { notifyRunsChanged, notifyTurnFinished } from './useBackgroundTasks';
import {
  applyRunEvent,
  sealOpenBlocks,
  textOfBlocks,
  thinkingOfBlocks,
  toolCallsOfBlocks,
  type Block,
  type RunEvent,
} from '../../shared/blocks';
import { decideModelEcho } from '../../shared/model-effective';
import { isContinueRequest } from '../../shared/conversation-continue';
import { mediaCommand, mediaProblem } from '../../shared/media';
// A210：首字分段。服务端给 t0/t1/t2，前端只补 t3 与 UI 揭示延迟。
import {
  buildTimingSummary,
  publishTiming,
  takeReveal,
  type ServerTimingMarks,
  type TimingSummary,
} from '../utils/runTiming';
import { api } from '../api';
import { lastTurn, retryStart, type TurnEdit } from '../../shared/failed-turn';
import { readTurnDraft, writeTurnDraft, discardDraftItems, draftChanged, draftPrefix, hasFiles, readDraftItem, writeDraftItem } from '../draftStorage';
import { useTranslation } from '../i18n';

const STORAGE_KEYS = {
  /**
   * A207 补充：待确认的「上一轮指令未完成」。
   *
   * 状态行要「刷新后仍常驻」，所以把可序列化的那部分按会话存一份；
   * `onNavigate` 是函数、`replacedOriginal` 是刷新前内存里的临时对象，
   * 这两项不落盘（重发时会按当前会话重新取）。
   */
  resumePrompt: 'resumePrompt',
};

interface UseChatOptions {
  currentSession: Session | undefined;
  currentSessionId: string | null;
  selectedModel: string;
  getAgent: (id: string) => CustomAgent | undefined;
  addSession: (session: Session) => void;
  updateSession: (sessionId: string, updates: Partial<Session>) => void;
  updateSessionMessages: (sessionId: string, updater: (messages: Message[]) => Message[]) => void;
  updateSessionModel: (sessionId: string, modelId: string) => void;
  setCurrentSessionId: (id: string | null) => void;
  setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
  onDelivery?: (event: MessageDelivery) => void;
  /**
   * P1：服务端把「这一轮真正生效的模型」盖章回来时通知上层回显。
   *
   * 为什么不让 `useChat` 自己改 `selectedModel`：这个 hook 拿不到那个 state
   * （它只从 options 里读一份快照），而回显必须同时更新会话里存的那份，
   * 否则切换会话时 effect 会按旧值把界面拉回去。
   *
   * `effective` 为空串 = 不传 `--model`、由 Agent 自己决定；此时**不要**
   * 把输入框清成空，只要给用户一句说明（空的下拉是个更糟的假状态）。
   */
  onModelResolved?: (info: {
    sessionId: string;
    effective: string;
    requested: string;
  }) => void;
}

interface NewChatOptions {
  editTurn?: TurnEdit;
  /**
   * 以下三项仅在「从新对话页发起第一条消息」时用于建会话。
   * 已是既有会话时，生图只需带生成选项，
   * 因此这三个字段是可选的 —— 否则调用方得为一次改尺寸而虚构一个 agentId。
   */
  agentId?: string;
  cwd?: string;
  /**
   * A62：思考强度档位。
   *
   * `''` = 用 CLI 自己的默认（显式表达「不设」），
   * 具体档位值 = 从模型 `reasoning.levels` 里选的那一个。
   * `null` = 库里存的就是「未设置」（与 `''` 等价，统一成 undefined 再下发）。
   * 前端只在模型真有档位表时才发，否则这个字段不出现（后端按 undefined 处理 = 不碰）。
   */
  reasoningEffort?: string | null;
  permissionMode?: PermissionMode;
  /** P4：场景模板 id（可选，由场景入口预置） */
  scenarioId?: string;
  /** P4：会话级系统提示词（可选，场景注入） */
  systemPrompt?: string;
  generateImage?: boolean;
  /** 生图尺寸（不传由后端取默认） */
  imageSize?: string;
  /** P4-4：生图模型（仅生图场景生效，不传由后端取默认） */
  imageModel?: string;
  keepComposerDraft?: boolean;
  assistantHandoff?: boolean;
  resumePausedMessageId?: string;
  queueItemId?: string;
  continueQueue?: boolean;
  queueRun?: { runId: string; userId: string; messageId?: string; startedAt?: number };
  onAccepted?: () => void;
  knowledgePicks?: string[];
}

  /**
   * A207：后端返回的「上一轮指令未完成」确认请求。
   *
   * 只要 /api/chat 以 409 返回它，前端就撤回刚加上的乐观气泡、把提问放回
   * 输入框，并在**消息流里的确认卡**（ResumeNotice）让用户三选一。
   */
  export interface DanglingConfirmInfo {
    kind: 'dangling-cli-turn';
    title: string;
    detail: string;
    userText: string;
    reason: string;
    source: 'opencode' | 'local';
    /** 上一轮尝试提问但工具失败的工具名（说明「问不出去」） */
    askTool: string | null;
    modelChanged: boolean;
    fromModel: string | null;
    toModel: string | null;
    cwdMismatch: { tokenCwd: string; sessionCwd: string } | null;
    /** 安全默认选项与依据（界面据此标「推荐」） */
    recommended: 'continue' | 'fresh';
    recommendReason: string;
    options: Array<{ action: 'continue' | 'fresh' | 'skip'; label: string }>;
  }

  /** 等待用户答复的那一次发送（保存足够的参数，确认后原样重发） */
  interface ResumePrompt {
    info: DanglingConfirmInfo;
    /**
     * 这次确认属于哪个会话。
     *
     * `resumePrompt` 是全局单值，切到别的会话时不能把卡片跟着带过去 ——
     * 那张卡片问的是「这个会话上一轮怎么了」，换个会话就指错了对象。
     */
    sessionId: string;
    messageContent: string;
    newChatOptions?: NewChatOptions;
    onNavigate?: (path: string) => void;
    regen?: RegenerateOptions;
    /** 重新生成时被临时替换掉的旧回复；取消确认时要还原回去 */
    replacedOriginal?: Message;
  }

  /**
   * A33「重新生成」的入参。
   *
   * `replaceMessageId`：要顶掉的那条旧回复。传了它就表示这不是一次普通
   * 发送 —— 界面不新增用户气泡（提问已在会话里），旧回复原位换成新的流式
   * 气泡，后端也不再重复落 user 消息。
   */
  interface RegenerateOptions {
    replaceMessageId: string;
    retryFailed?: boolean;
    retryConfirmed?: boolean;
  }

/** 待决项落盘时只保留刷新后仍用得上的字段（见 STORAGE_KEYS.resumePrompt） */
type PersistedResumePrompt = Pick<
  ResumePrompt,
  'info' | 'sessionId' | 'messageContent' | 'newChatOptions' | 'regen'
>;

/**
 * A207 补充：刷新后恢复待决项。
 *
 * 不校验「会话是否还存在」：App 只在 `resumePrompt.sessionId === 当前会话 id`
 * 时才显示状态行，过期条目不会串到别的会话里。形状校验只是防止手改
 * localStorage 或旧版本残留把界面喂进坏数据。
 */
function readPersistedResumePrompt(): ResumePrompt | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.resumePrompt);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<PersistedResumePrompt> | null;
    if (
      !saved
      || !saved.info
      || saved.info.kind !== 'dangling-cli-turn'
      || typeof saved.sessionId !== 'string'
      || !saved.sessionId
      || typeof saved.messageContent !== 'string'
      || !saved.messageContent
    ) {
      return null;
    }
    return {
      info: saved.info,
      sessionId: saved.sessionId,
      messageContent: saved.messageContent,
      newChatOptions: saved.newChatOptions,
      regen: saved.regen,
    };
  } catch {
    return null;
  }
}

function persistResumePrompt(prompt: ResumePrompt | null) {
  try {
    if (!prompt) {
      localStorage.removeItem(STORAGE_KEYS.resumePrompt);
      return;
    }
    const saved: PersistedResumePrompt = {
      info: prompt.info,
      sessionId: prompt.sessionId,
      messageContent: prompt.messageContent,
      newChatOptions: prompt.newChatOptions,
      regen: prompt.regen,
    };
    localStorage.setItem(STORAGE_KEYS.resumePrompt, JSON.stringify(saved));
  } catch {
    // 隐私模式等写不进去：本次确认照常可用，只是刷新后状态行会丢
  }
}

/**
 * 一轮对话的句柄（A142 起每会话一个）。
 *
 * `sessionId` 在 `run_start` 之前可能是前端自己造的临时会话 id，`applyInit()`
 * 拿到后端真值后会改写它 —— 所以它必须是**可变字段**，而且改写时要同步搬
 * `turnsRef` 的 key（否则停止键会按旧 id 找一个已经不存在的句柄）。
 */
interface Turn {
  controller: AbortController;
  controlId?: string;
  runId: string | null;
  stopped: boolean;
  canPause: boolean;
  pause?: { sent: boolean; resolve: (messageId: string | null) => void };
  /** 流式气泡的落点；run_start 之后要换成后端返回的真 id */
  sessionId: string;
  messageId: string;
  /**
   * A122 第四段绳：把本轮仍开着的块就地收口并立刻刷进 React。
   * `handleStop` 掐断 SSE 之后服务端的 `block_close` 就再也送不到了，
   * 不补这一下，thinking 块的 spinner 与秒表会一直挂着（假停止观感）。
   */
  seal?: () => void;
  flushPending?: () => void;
}

export function useChat(options: UseChatOptions) {
  const { t } = useTranslation();
  const {
    currentSession,
    currentSessionId,
    selectedModel,
    getAgent,
    updateSessionModel,
    setCurrentSessionId,
    setSessions,
    onModelResolved,
    onDelivery,
  } = options;

  /**
   * P1 / A142：回显生效模型前的「这一轮属于谁」判定要用**最新**的当前会话，
   * 不能用渲染时的 `currentSessionId` 快照。会话 A 还在流、用户切到 B 时，
   * A 迟到的 run_start 若按旧快照判定就会把 B 的输入框改成 A 的模型。
   * 每次渲染同步一次，是这份 hook 里读「此刻在看哪个会话」的唯一出处。
   */
  const currentSessionIdRef = useRef(currentSessionId);
  currentSessionIdRef.current = currentSessionId;

  /**
   * A142：**每个会话一轮**，不是「全应用一轮」。
   *
   * 原来这里是一个 `useState(false)` 的布尔 + 一个 `turnRef` 单值，等于把整个
   * 应用当成「一次只能干一件事」。后果实测（`.tmp/probe-concurrency.mjs`）：
   * 会话 A 还在回复时切到会话 B，输入框仍然挂着「停止」态 ——
   *   ① B 的消息根本发不出去（`POST /api/chat` 里没有 B，一次都没有）；
   *   ② 更糟的是那颗按钮还是**停止键**，点下去停的是 **A** 的 run。
   * 用户报的「提示后台一个任务进行中」就是这一条：后台任务胶囊在提示
   * 另一个会话还在跑，而输入区把整个应用锁住了。
   *
   * 现在按会话记：`Map<sessionId, Turn>`。同一会话仍然互斥（CLI 一个进程
   * 同时只跑一个 prompt，并发两轮会把上一轮顶掉 —— 见 sdk.ts 顶部注释），
   * 但**不同会话之间互不影响**，这才是用户要的。
   */
  const turnsRef = useRef<Map<string, Turn>>(new Map());
  useEffect(() => {
    if (!currentSessionId) return;
    const reveal = () => {
      if (!document.hidden) turnsRef.current.get(currentSessionId)?.flushPending?.();
    };
    reveal();
    document.addEventListener('visibilitychange', reveal);
    return () => document.removeEventListener('visibilitychange', reveal);
  }, [currentSessionId]);
  /** 正在跑的会话 id。派生给 UI 的 `isLoading` 只反映**当前会话** */
  const [runningIds, setRunningIds] = useState<string[]>([]);
  const [pausingIds, setPausingIds] = useState<string[]>([]);
  /** A207：等待用户答复的悬空回合确认（同一时刻只会有一个） */
  const [resumePrompt, setResumePrompt] = useState<ResumePrompt | null>(readPersistedResumePrompt);

  /**
   * A207 补充：待决项跟着状态一起落盘。
   *
   * 初始值直接从 localStorage 恢复，所以刷新后状态行仍然在；用户在
   * 弹层里作答（或直接在输入框改写发送）时 setResumePrompt(null)
   * 会触发这里把旧条目清掉 —— 不留过期数据。
   */
  useEffect(() => {
    persistResumePrompt(resumePrompt);
  }, [resumePrompt]);

  const draftValues = useRef(new Map<string | null, string>());
  const [, refreshDraft] = useState(0);
  useEffect(() => {
    const changed = () => refreshDraft(version => version + 1);
    window.addEventListener(draftChanged, changed);
    return () => window.removeEventListener(draftChanged, changed);
  }, []);
  const readDraft = useCallback((id: string | null) => {
    const fallback = draftValues.current.get(id);
    if (fallback !== undefined) return fallback;
    try {
      return id ? readDraftItem(draftPrefix + id) ?? '' : '';
    } catch {
      return '';
    }
  }, []);
  const writeDraft = useCallback((id: string | null, value: string, expected?: string) => {
    const previous = readDraft(id);
    if ((expected !== undefined && previous !== expected) || previous === value) return;
    if (id) {
      try {
        writeDraftItem(draftPrefix + id, value);
        draftValues.current.delete(id);
      } catch { draftValues.current.set(id, value); }
    } else draftValues.current.set(id, value);
    refreshDraft(version => version + 1);
  }, [readDraft]);
  const inputValue = readDraft(currentSessionId);

  useEffect(() => {
    // The legacy draft only has an identifiable owner when it matches a saved resume prompt.
    const pending = readPersistedResumePrompt();
    if (!pending || pending.regen || pending.newChatOptions?.keepComposerDraft) return;
    try {
      if (localStorage.getItem('draftInput') === pending.messageContent &&
          readDraftItem(draftPrefix + pending.sessionId) === null) {
        writeDraft(pending.sessionId, pending.messageContent);
      }
    } catch { /* Storage can be unavailable. */ }
  }, [writeDraft]);
  /**
   * 本轮的「停止」把手（A122）。
   *
   * 三件事各管一段，缺一件就停不干净：
   *   · controller —— 掐掉本端这条 SSE。不掐的话气泡会一直往下长字。
   *   · runId —— 让服务端**立刻**中止子进程。断开 fetch 只取消订阅
   *     （那是给网络抖动准备的），Agent 照旧在改文件、照旧烧额度。
   *   · stopped —— 「用户主动停」和「网络断了」在 catch 里长得一模一样
   *     （都是一个 AbortError / 读流异常）。没有这个标记，断线重连会把刚
   *     停掉的流又接回来，并且给用户贴一条「请求失败」。
   *
   * A142 起这些把手**每轮一个**（存在 `turnsRef` 里），不再是全局单值 ——
   * 单值下停谁全看「最后一次发送是谁」，两个会话同时在跑就会停错人。
   */
  const isLoading = currentSessionId ? runningIds.includes(currentSessionId) : false;

  const saveInput = useCallback((value: string) => writeDraft(currentSessionId, value), [currentSessionId, writeDraft]);
  const appendDraftToSession = useCallback((id: string, note: string) => {
    writeDraft(id, [readDraft(id).trimEnd(), note].filter(Boolean).join('\n\n'));
  }, [readDraft, writeDraft]);
  const clearInputIfUnchanged = useCallback((value: string, restore = '') => writeDraft(currentSessionId, restore, value), [currentSessionId, writeDraft]);
  const discardDraft = useCallback((id: string) => {
    draftValues.current.delete(id);
    try {
      discardDraftItems(id);
    }
    catch { /* Storage can be unavailable. */ }
  }, []);

  /**
   * A227：停掉某个会话正在跑的那一轮（打断并追加 与 停止按钮 共用同一份实现）。
   *
   * 原先这段逻辑只长在 handleStop 里；「追加发送」要做的是同一件事
   * （掐 SSE + 服务端立刻中止子进程 + 收口 spinner），复制一份必然漂移。
   * 返回是否真的停了东西（发送链路据此决定要不要带「上一轮被打断」的说明）。
   */
  const stopActiveTurn = useCallback((sessionId: string): boolean => {
    const turn = turnsRef.current.get(sessionId);
    if (!turn || turn.stopped) return false;

    turn.stopped = true;
    const stopId = turn.runId || turn.controlId;
    if (stopId) api.post('/api/runs/' + stopId + '/stop').catch(() => {});
    turn.controller.abort();
    // 第四段绳：SSE 一断，服务端 finish() 补发的 block_close 就到不了了。
    // 不在这里收口，thinking 块的 spinner 和「已用 Ns」会一直挂着。
    turn.seal?.();
    // 立刻摘掉：不等 finally（abort 到 finally 之间还隔着一次读流 reject，
    // 那段时间按钮仍是「停止」，用户会以为没点上）
    setRunningIds(prev => prev.filter(id => id !== sessionId));
    setSessions(prev => prev.map(s => (
      s.id !== sessionId
        ? s
        : {
            ...s,
            messages: s.messages.map(m => (
              m.id === turn.messageId ? { ...m, isStreaming: false } : m
            )),
          }
    )));
    // 停止后让会话列表立即刷新运行状态。
    notifyRunsChanged();
    return true;
  }, [setSessions]);

  const requestPause = useCallback((turn: Turn) => {
    const pause = turn.pause;
    if (!pause || pause.sent || !turn.runId) return;
    pause.sent = true;
    void api.post(`/api/runs/${turn.runId}/pause`, { signal: AbortSignal.timeout(8000) }).then(response => {
      if (!response.ok) throw new Error(String(response.status));
    }).catch(() => {
      if (turn.pause !== pause) return;
      turn.pause = undefined;
      setPausingIds(ids => ids.filter(id => id !== turn.sessionId));
      pause.resolve(null);
      MessagePlugin.warning(t('chat.input.pauseFailed'));
    });
  }, [t]);

  const handlePause = useCallback(async (): Promise<string | null> => {
    const turn = currentSessionId ? turnsRef.current.get(currentSessionId) : undefined;
    if (!turn?.canPause || turn.stopped || turn.pause) return null;
    return new Promise(resolve => {
      turn.pause = { sent: false, resolve };
      setPausingIds(ids => [...ids, turn.sessionId]);
      requestPause(turn);
    });
  }, [currentSessionId, requestPause]);

  // 发送消息
  const sendMessage = useCallback(async (
    messageContent: string,
    newChatOptions?: NewChatOptions,
    onNavigate?: (path: string) => void,
    /** A33 重新生成：带上它就是「重跑最后一轮」，不是新提问 */
    regen?: RegenerateOptions,
    /** A207：用户对「上一轮指令未完成」的答复，确认后原样重发时带上 */
    resumeChoice?: 'continue' | 'fresh' | 'skip'
  ) => {
    if (!messageContent.trim()) return;
    const watching = newChatOptions?.queueRun;
    if (!watching && currentSession && !currentSession.isLocal) {
      try {
        await waitForSessionPermission(currentSession.id, currentSession.permissionMode);
      } catch (error) {
        MessagePlugin.warning((error as Error).message);
        return false;
      }
    }
    const editTurn = newChatOptions?.editTurn;
    if (editTurn) {
      const turn = lastTurn(currentSession?.messages ?? []);
      if (!turn || turn.prompt.id !== editTurn.userId || turn.tailId !== editTurn.tailId || currentSession?.isLocal) {
        MessagePlugin.warning(t('chat.edit.stale'));
        return false;
      }
    }
    const media = newChatOptions?.resumePausedMessageId || watching || newChatOptions?.generateImage
      ? undefined : mediaCommand(messageContent);
    const problem = media && mediaProblem(media, currentSession?.agentId || newChatOptions?.agentId || 'workbuddy');
    if (problem || (media?.action === 'cogview' && (editTurn || regen || newChatOptions?.queueItemId))) {
      MessagePlugin.warning(t(problem || 'media.directOnly'));
      return false;
    }
    const imagePrompt = media?.action === 'cogview' ? media.prompt : undefined;
    /* A142：只拦「这个会话」自己。以前是 `|| isLoading`，全局一个布尔，
       于是别的会话在跑 = 谁都发不出去，而且按钮还是停止键（点了停错人）。
       同一会话仍然要拦：CLI 一个进程同时只跑一个 prompt，并发两轮会把上一轮
       顶掉（`cli.ts` 的 `running.set(sessionId, child)` 是覆盖写）。

       A227 改动：同一会话在跑时**不再拦**，改为「打断并追加」——
       停掉当前轮，然后让这条新指令照常走发送链。以前弹一句「等它结束，
       或先点停止」就把用户挡回来，可用户的意图明明是「我有更急的事」：
       让他先点停止再发，等于把一次意图拆成两次操作。被打断的那轮照旧
       落库（部分产出保留），新指令成为下一轮。 */
    const busy = currentSessionId ? turnsRef.current.get(currentSessionId) : undefined;
    if ((editTurn || regen || media?.action === 'retrieve') && busy) return false;
    if (watching && (busy || !currentSessionId || currentSession?.isLocal)) return false;
    if (busy?.pause || (busy && !busy.stopped && newChatOptions?.resumePausedMessageId)) return false;
    // `stopped` 的不算忙：用户按了停止之后 Map 里那条要等 finally 才摘掉，
    // 这中间他完全可能马上重发一条 —— 那一下不该被自己刚才的停止挡住。
    const interrupted = !!(busy && !busy.stopped && currentSessionId && stopActiveTurn(currentSessionId));
    if (interrupted) {
      MessagePlugin.warning('已打断上一轮，正在发送你的新指令');
    }

    /**
     * A207 补充：待确认期间，用户直接在输入框里改写后发送 = 自由输入出口。
     *
     * 按「新建会话」处理：旧 CLI 会话不再续接，新指令不会和那条没答完的
     * 旧指令混在一起。弹层正文里已经写明这一点。
     *
     * 只认**同一个会话**的待决项：待确认是「这个会话上一轮怎么了」，
     * 在别的会话里发消息不该把它悄悄清掉（否则切走再切回就看不出卡在哪了）；
     * 也不该把 `fresh` 这个答复带到别的会话上。
     */
    const pendingHere = resumePrompt && resumePrompt.sessionId === (currentSessionId ?? '')
      ? resumePrompt
      : null;
    const effectiveResumeChoice = newChatOptions?.resumePausedMessageId ? undefined
      : resumeChoice ?? (pendingHere && !isContinueRequest(messageContent) ? 'fresh' : undefined);
    if (pendingHere) setResumePrompt(null);

    let sessionId = currentSessionId;
    let currentCwd = currentSession?.cwd;
    // A62：档位是**随时可改的会话设置**。`''` 与 undefined 语义不同：
    // '' = 用户明确选了「CLI 默认」（后端据此清掉旧值），undefined = 不碰。
    let currentReasoning: string | undefined = currentSession?.reasoningEffort ?? undefined;
    let currentAgentId = currentSession?.agentId || 'workbuddy';
    let currentPermissionMode = currentSession?.permissionMode || 'default';
    // P4：会话级（场景注入）的 systemPrompt / scenarioId
    let currentSystemPrompt = currentSession?.systemPrompt;
    let currentScenarioId = currentSession?.scenarioId;
    
    // 如果没有当前会话，使用新对话页面的选项创建新会话
    if (!sessionId && newChatOptions) {
      const requestedAgentId = newChatOptions.agentId || 'workbuddy';
      const selectedAgent = getAgent(requestedAgentId);
      const agentPermissionMode = selectedAgent?.permissionMode || 'default';
      const requestedMode = newChatOptions.permissionMode;
      const finalPermissionMode =
        requestedMode && requestedMode !== 'default' ? requestedMode : agentPermissionMode;

      /* A162：目标 Agent 与当前会话的 Agent **不同**时，绝不沿用界面上的模型名。
         模型名是各 Agent 私有的命名空间（opencode 的 `zai/glm-4.7` 之于 gemini），
         写进新会话就是一个「界面显示已选中、发出去被忽略」的假值，而且会随
         会话落库。留空由后端解释成「用该 Agent 自己的默认模型」。

         没有当前会话时（这个分支的兜底形态）**照旧沿用**：那种情况下
         `selectedModel` 就是用户刚在新对话页上亲手选的，不存在「别的 Agent
         的残留」—— 一刀切留空会把用户的选择丢掉，那是另一种 bug。 */
      const carryModel =
        currentSession?.agentId && currentSession.agentId !== requestedAgentId
          ? ''
          : selectedModel;

      const newSession: Session = {
        id: uuidv4(),
        title: messageContent.slice(0, 30) + (messageContent.length > 30 ? '...' : ''),
        model: carryModel,
        agentId: requestedAgentId,
        cwd: newChatOptions.cwd || undefined,
        // A62：新会话从新对话页带来的档位（没摆下拉就 undefined）
        reasoningEffort: newChatOptions.reasoningEffort ?? undefined,
        // P4：场景绑定（当前无 UI 提供，字段先打通，P4-3 接上入口）
        scenarioId: newChatOptions.scenarioId || undefined,
        systemPrompt: newChatOptions.systemPrompt || undefined,
        permissionMode: finalPermissionMode,
        createdAt: new Date(),
        messages: [],
        // 本条消息正是落库的触发点，不必再回头 GET 一次
        isLocal: true,
      };
      
      setSessions(prev => [newSession, ...prev]);
      setCurrentSessionId(newSession.id);
      sessionId = newSession.id;
      currentCwd = newSession.cwd;
      currentReasoning = newSession.reasoningEffort ?? undefined;
      currentAgentId = newSession.agentId || 'workbuddy';
      currentPermissionMode = newSession.permissionMode || 'default';
      currentSystemPrompt = newSession.systemPrompt;
      currentScenarioId = newSession.scenarioId;
      
      // 空值不必写进 sessionModels —— 那张表是「这个会话记下的模型」，
      // 记一个空串只会让恢复逻辑多走一次 falsy 分支。
      if (carryModel) updateSessionModel(newSession.id, carryModel);
      
      onNavigate?.(`/chat/${newSession.id}`);
    }

    const imageMode = imagePrompt !== undefined || newChatOptions?.generateImage === true;
    const tempUserMessageId = editTurn?.userId ?? watching?.userId ?? newChatOptions?.queueItemId ?? uuidv4();
    const tempAssistantMessageId = watching?.messageId || uuidv4();
    const draftOwner = currentSessionId;
    const sentDraft = readDraft(draftOwner);
    const clearComposer = !newChatOptions?.keepComposerDraft && !regen && (!resumeChoice || sentDraft === messageContent);
    const editing = draftOwner ? readTurnDraft(draftOwner) : undefined;
    const replacesDraft = editing && (editTurn || (regen?.retryFailed && editing.tailId === regen.replaceMessageId));
    let composerCleared = false;
    const clearSentDraft = () => {
      if (draftOwner && editing && replacesDraft && readTurnDraft(draftOwner)?.tailId === editing.tailId) {
        writeTurnDraft(draftOwner);
        if (readDraft(draftOwner) === sentDraft) {
          writeDraft(draftOwner, editing.previous, sentDraft);
          composerCleared = true;
        }
        return;
      }
      if (!clearComposer || !sentDraft || readDraft(draftOwner) !== sentDraft) return;
      writeDraft(draftOwner, '', sentDraft);
      composerCleared = true;
    };
    const deliverySessionId = sessionId;
    let awaitingReplacement = !!editTurn || !!regen?.retryFailed;
    let deliveryPending = !awaitingReplacement && !!onDelivery && !!deliverySessionId && !regen && !watching;
    const reportDelivery = (status: MessageDelivery['status']) => {
      if (deliverySessionId) onDelivery?.({ sessionId: deliverySessionId, messageId: tempUserMessageId, text: messageContent, status });
      if (status !== 'pending') deliveryPending = false;
    };

    const userMessage: Message = {
      id: tempUserMessageId,
      role: 'user',
      content: imagePrompt ?? messageContent,
      timestamp: new Date()
    };

    const assistantMessage: Message = {
      id: tempAssistantMessageId,
      role: 'assistant',
      content: '',
      model: imageMode ? newChatOptions?.imageModel : selectedModel,
      agentId: currentAgentId,
      timestamp: new Date(watching?.startedAt ?? Date.now()),
      isStreaming: true,
      imageGeneration: imageMode || undefined,
      contentBlocks: []
    };

    // A207：确认请求回来时要还原这一条。必须在乐观替换之前取。
    const replacedOriginal = regen
      ? currentSession?.messages.find(m => m.id === regen.replaceMessageId)
      : undefined;

    const showMessages = (sentAt = Date.now()) => setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      if (watching?.messageId && s.messages.some(m => m.id === watching.messageId)) {
        return { ...s, messages: s.messages.map(m => m.id === watching.messageId
          ? { ...m, isStreaming: true, error: undefined, timestamp: assistantMessage.timestamp } : m) };
      }
      if (editTurn || regen?.retryFailed) {
        const last = lastTurn(s.messages);
        if (!last || last.tailId !== (editTurn?.tailId ?? regen?.replaceMessageId)) return s;
        const prompt = editTurn ? { ...last.prompt, content: messageContent } : last.prompt;
        const title = (text: string) => text.slice(0, 30) + (text.length > 30 ? '...' : '');
        return {
          ...s, pausedMessageId: null, dangling: null,
          title: !last.index && s.title === title(last.prompt.content) ? title(prompt.content) : s.title,
          messages: [...s.messages.slice(0, last.index), prompt,
            ...last.replies.slice(0, editTurn ? 0 : retryStart(last.replies, reply => !!chatFailureOf(reply))),
            assistantMessage],
        };
      }
      if (regen) {
        // 重新生成：**原位**换掉旧回复 —— 不新增用户气泡（提问已在会话里），
        // 也不把新回复接在旧回复后面（那会让一问问出两个答案）。
        return {
          ...s,
          messages: s.messages.map(m =>
            m.id === regen.replaceMessageId ? { ...assistantMessage } : m
          ),
        };
      }
      const newTitle = s.messages.length === 0 && s.isLocal
        ? userMessage.content.slice(0, 30) + (userMessage.content.length > 30 ? '...' : '')
        : s.title;
      return {
        ...s,
        title: newTitle,
        messages: s.messages.some(message => message.id === userMessage.id)
          ? [...s.messages, assistantMessage] : [...s.messages,
            watching || newChatOptions?.queueItemId || newChatOptions?.resumePausedMessageId || resumeChoice
              ? userMessage : { ...userMessage, sentAt }, assistantMessage]
      };
    }));

    if (deliveryPending) reportDelivery('pending');
    else if (!awaitingReplacement) showMessages();
    if (!awaitingReplacement && !deliveryPending && !imageMode) clearSentDraft();

    // A122：这一轮的停止把手。气泡此刻还是临时 id，run_start 到达后由
    // applyInit 换成后端真值（换错的后果是停止时点不到正在流的那条消息）。
    const controller = new AbortController();
    const turn: Turn = {
      controller,
      runId: watching?.runId ?? null,
      controlId: watching || imageMode ? undefined : uuidv4(),
      stopped: false,
      canPause: !imageMode && !regen,
      // sessionId 理论上一定有（新对话路径在上面已经造好本地会话），
      // 但 `sessionId!` 是个谎：真为空时 Map 的 key 会变成 undefined，
      // 停止键就永远找不到这一轮。用临时消息 id 兜底，applyInit 会搬走。
      sessionId: sessionId || tempAssistantMessageId,
      messageId: tempAssistantMessageId,
    };
    turnsRef.current.set(turn.sessionId, turn);
    setRunningIds(prev => (prev.includes(turn.sessionId) ? prev : [...prev, turn.sessionId]));

    const agent = getAgent(currentAgentId);
    // 会话级（场景注入）的 systemPrompt 优先于 Agent 自带的：
    // 场景模板要能覆盖 Agent 的默认人设，否则「问答=只读」这类约束落不了地。
    const systemPrompt = currentSystemPrompt || agent?.systemPrompt;

    let realSessionId: string = sessionId!;
    let realAssistantMessageId = tempAssistantMessageId;
    let pausedMessageId: string | null = null;
    let reportedAcceptance = false;
    let canOfferNextPrompt = false;
    let usedModel = selectedModel;
    /** P1：一局只回显一次。断线重连会重放 run_start，不能每条都弹提示 */
    let modelResolvedDone = false;
    let errorText = '';
    let deliveredAt: number | undefined;
    /**
     * 本轮的块序列（E3）。
     *
     * 流式期间**原地累积**，按帧（requestAnimationFrame）刷进 React 状态：
     * 每个 token 都 setSessions 会让长回复每帧重渲染几十次，实测明显掉帧。
     * 一次 rAF 内的所有 delta 合并成一次提交，视觉上仍是逐字，成本却低一个量级。
     */
    let blocks: Block[] = [];
    let rafId: number | null = null;
    /**
     * rAF 的兜底定时器。
     *
     * rAF 一度是 flushNow 的唯一出路，而 Electron 的 backgroundThrottling
     * 默认开启：窗口被遮挡/最小化时 rAF 根本不触发，且 rafId 一旦非空
     * schedule() 就再不排新帧 —— 整轮 delta 闷在内存里，直到切回窗口
     * 才「一整块跳出来」（2026-10-19 用户实测复现的形态）。
     * 当前会话额外挂一个 120ms 的 setTimeout 双保险。切到其他会话后只更新列表预览。
     */
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let runId: string | null = null;
    let lastSeq = 0;

    const flushNow = () => {
      // A timeout, stop or terminal event can win the race with the animation frame.
      if (rafId != null) cancelAnimationFrame(rafId);
      rafId = null;
      if (fallbackTimer != null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (blocks.length === 0) return;
      patchAssistant({
        blocks: [...blocks],
        // 兼容字段同步派生：列表预览、搜索、旧组件仍读它们
        content: textOfBlocks(blocks),
        toolCalls: toolCallsOfBlocks(blocks),
        thinking: thinkingOfBlocks(blocks) || undefined,
      });
    };

    turn.flushPending = () => { if (fallbackTimer != null) flushNow(); };
    let firstTextPending = true;
    const schedule = () => {
      // Inactive chats still consume every SSE event. Coalesce their list previews
      // at most four times a second, and drain on focus, stop and completion.
      const current = realSessionId === currentSessionIdRef.current;
      if (!document.hidden && current) {
        if (firstTextPending && blocks.some(block => block.type === 'text' && !!block.text)) {
          firstTextPending = false;
          flushNow();
          return;
        }
        if (rafId == null) rafId = requestAnimationFrame(flushNow);
      }
      if (fallbackTimer == null) fallbackTimer = setTimeout(flushNow, current ? 120 : 250);
    };

    /**
     * A122 第四段绳的把手。`handleStop` 掐断 SSE 之后，服务端在 finish()
     * 里补发的 block_close 就再也送不到了（stopped 分支还不许重连），
     * 所以必须在本地把开着的块收口并**立刻**刷进 React —— 等 finally
     * 那次读流 reject 中间还会隔一帧，用户先看到的就是没停干净的画面。
     */
    turn.seal = () => {
      if (sealOpenBlocks(blocks)) flushNow();
    };

    /** 统一更新助手消息的可变字段，避免每个分支重复写一大段 */
    const patchAssistant = (patch: Partial<Message>) => {
      setSessions(prev => prev.map(s => {
        if (s.id !== realSessionId) return s;
        const tail = s.messages.length - 1;
        const index = s.messages[tail]?.id === realAssistantMessageId ? tail :
          s.messages.findIndex(message => message.id === realAssistantMessageId);
        if (index < 0) return s;
        const messages = s.messages.slice();
        messages[index] = { ...messages[index], ...patch };
        return { ...s, messages };
      }));
    };

    let finishCreation = !watching && !imageMode && (!currentSession || currentSession.isLocal)
      ? trackFirstSend(turn.sessionId) : undefined;
    try {
      // The server owns automatic delivery. Rejoining its existing stream must never POST a second turn.
      const response = watching
        ? await api.stream(`/api/runs/${encodeURIComponent(watching.runId)}/stream?after=0`, { signal: controller.signal })
        : await api.stream(imageMode ? '/api/image' : '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A122：停止时掐掉这条流（生图端点同样受益：断开即中止）
        signal: controller.signal,
        body: JSON.stringify(imageMode ? {
          sessionId,
          clientMessageId: tempUserMessageId,
          controlId: turn.controlId,
          requireExistingSession: !!currentSession && !currentSession.isLocal,
          // 生图端点的入参叫 prompt（它不是对话消息，是一次生成请求）
          prompt: imagePrompt ?? messageContent,
          imageModel: newChatOptions?.imageModel,
          size: newChatOptions?.imageSize,
          textModel: selectedModel,
          permissionMode: currentPermissionMode,
          reasoningEffort: currentReasoning,
          agentId: currentAgentId,
          cwd: currentCwd,
          systemPrompt,
          ...(regen
            ? { regenerate: true, replaceMessageId: regen.replaceMessageId }
            : {}),
        } : {
          sessionId,
          clientMessageId: tempUserMessageId,
          controlId: turn.controlId,
          requireExistingSession: !!currentSession && !currentSession.isLocal,
          message: messageContent,
          editTurn,
          promptSuggestions: !newChatOptions?.keepComposerDraft,
          assistantHandoff: newChatOptions?.assistantHandoff,
          knowledgePicks: newChatOptions?.knowledgePicks,
          model: selectedModel,
          systemPrompt,
          // A210：t0。渲染进程与内嵌 Express 同机同钟，Date.now() 可直接相减；
          // 生图端点不走投影器，不带这个字段。
          clientSentAt: Date.now(),
          cwd: currentCwd,
          // A62：档位值。模型没有档位表时前端不发这个键，
          // 后端收到 undefined 就不碰会话里已有的值。
          reasoningEffort: currentReasoning,
          permissionMode: currentPermissionMode,
          // 决定后端把这次调用路由到哪个适配器
          agentId: currentAgentId,
          // P4：场景模板 id（后端据此落库，便于刷新后还原场景）
          scenarioId: currentScenarioId,
          // A33 重新生成：后端据此跳过 user 消息、删掉被顶掉的旧回复
          ...(regen
            ? {
                regenerate: true,
                replaceMessageId: regen.replaceMessageId,
                retryConfirmed: regen.retryConfirmed,
              }
            : {}),
          // A207：用户已确认「继续 / 新建 / 跳过」，本轮不再弹同一个确认
          ...(effectiveResumeChoice ? { resumeChoice: effectiveResumeChoice } : {}),
          resumePausedMessageId: newChatOptions?.resumePausedMessageId,
          queueItemId: newChatOptions?.queueItemId,
          continueQueue: newChatOptions?.continueQueue,
        })
      });

      // 生图端点在「缺密钥 / 未知 provider」时返回的是普通 JSON 400（不是 SSE）。
      // 不先判断就会拿 JSON 当 SSE 逐行解析，结果什么都不发生 ——
      // 用户只看到一个永远转圈、最后静默停下的气泡，完全不知道为什么。
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        let body: any = null;
        try {
          body = await response.json();
          if (body?.error) detail = String(body.error);
        } catch {
          // 非 JSON 响应（网关错误页等），保留状态码
        }

        // A207：上一轮指令未完成 —— 后端在落库前就挡住了本轮。
        // 这里要把乐观气泡撤回：后端没有写 user 消息，留着它就是一条
        // 永远等不到回复的悬空提问（刷新后又会变成新的悬空回合）。
        const confirm = body?.confirm;
        if (!awaitingReplacement && confirm?.kind === 'dangling-cli-turn') {
          setSessions(prev => prev.map(s => {
            if (s.id !== sessionId) return s;
            if (regen) {
              // 原位还原旧回复；旧回复在后端也还没被删除
              return {
                ...s,
                messages: s.messages.map(m =>
                  m.id === tempAssistantMessageId ? (replacedOriginal ?? m) : m
                ),
              };
            }
            return {
              ...s,
              messages: s.messages.filter(
                m => m.id !== tempUserMessageId && m.id !== tempAssistantMessageId
              ),
            };
          }));
          // 普通提问放回输入框：用户点「取消」时不丢内容；重新生成没有输入框语义，跳过
          if (deliveryPending) reportDelivery('rejected');
          else if (!regen && !newChatOptions?.keepComposerDraft) writeDraft(draftOwner, sentDraft || messageContent, '');
          setResumePrompt({
            info: confirm as DanglingConfirmInfo,
            sessionId: sessionId ?? '',
            messageContent,
            newChatOptions,
            onNavigate,
            regen,
            replacedOriginal,
          });
          return false;
        }

        errorText = `${imageMode ? '生图失败' : '请求失败'}：${detail}`;
        if (watching) {
          // Reattaching never owns the user's saved prompt. Leave it intact
          // even if the host dropped the stream between discovery and GET.
          patchAssistant({ isStreaming: false, error: errorText });
        }
        else if (deliveryPending) reportDelivery(response.status >= 500 || response.status === 408 ? 'unknown' : 'rejected');
        else if (awaitingReplacement) MessagePlugin.error(detail);
        else if (newChatOptions?.resumePausedMessageId || newChatOptions?.queueItemId || (!regen && !imageMode)) {
          setSessions(prev => prev.map(s => s.id === sessionId ? {
            ...s, messages: s.messages.filter(m => m.id !== tempUserMessageId && m.id !== tempAssistantMessageId),
          } : s));
          MessagePlugin.error(detail);
        }
        else patchAssistant({
          isStreaming: false,
          error: errorText,
        });
        return false;
      }

      /** A210：本轮首个正文增量到达前端的时刻（t3）。断线重放也走同一个
       *  handleEvent，所以这个变量按 send() 一轮一份，不放在 hook 级 state。 */
      let firstContentAt: number | null = null;
      /** 重连可能重放 run_end，汇总只允许发布一次 */
      let timingPublished = false;
      /** A210 归因：run_start 事件携带的 agentId + modelEffective，run_end 汇总时带上 */
      let runAttribution: { agentId: string; model: string | null } | null = null;

      /** init / run_start 共用：把临时会话与气泡 id 换成后端的真值 */
      const applyInit = (sid: string, mid: string, modelId?: string, modelEffective?: string) => {
        finishCreation?.(sid === turn.sessionId);
        finishCreation = undefined;
        if (sid) realSessionId = sid;
        if (mid) realAssistantMessageId = mid;
        if (modelId) usedModel = modelId;

        /* P1：把服务端盖章的生效模型回显到输入框。
         *
         * 只认 `modelEffective`（`/api/chat` 从 resolveStoredModelForAgent 的结果
         * 写入），不拿 `model` 元信息反推 —— 历史夹具都带 `model: 'stub-model'`，
         * 拿它回显会凭空改掉夹具里的选中值，那是一次静默的产品行为变更。
         *
         * 三道闸：① 一局只做一次（重连会重放）；② 这一轮必须属于用户此刻
         * 正在看的会话（A142 并发，别的会话不许改我的输入框）；③ 生效值
         * 与请求值真的不同才动 —— 相同还回显纯属多余渲染。 */
        if (modelEffective !== undefined && !modelResolvedDone) {
          modelResolvedDone = true;
          const decision = decideModelEcho({
            declared: modelEffective,
            alreadyDone: false,
            watching: currentSessionIdRef.current,
            turnSessionId: sessionId,
            realSessionId,
            requested: selectedModel,
          });
          if (decision.echo) {
            usedModel = decision.effective;
            onModelResolved?.({
              sessionId: realSessionId,
              effective: decision.effective,
              requested: decision.requested,
            });
            const notice = decision.effective ? `模型已按 Agent 的实际配置生效：${decision.effective}`
              : '这个 Agent 本轮由自己决定模型，输入框里的名称不生效';
            MessagePlugin.info(isAssistantChat(realSessionId)
              ? { content:notice, placement:'bottom', style:{ pointerEvents:'none' } }
              : notice);
          }
        }

        // 停止要落在这条气泡上，而它的 id 在这里才从临时值换成后端真值
        if (turn.sessionId !== realSessionId) {
          // A142：key 跟着搬。不搬的话 `turnsRef` 里留着一条按旧 id 索引的
          // 死句柄 —— 停止键按新 id 找不到它（点了没反应），而旧 id 又永远
          // 不会再来第二次 send，那条记录就一直挂着。
          const oldKey = turn.sessionId;
          turnsRef.current.delete(oldKey);
          turn.sessionId = realSessionId;
          turnsRef.current.set(realSessionId, turn);
          setRunningIds(prev => [...prev.filter(id => id !== oldKey), realSessionId]);
          if (turn.pause) setPausingIds(prev => [...prev.filter(id => id !== oldKey), realSessionId]);
        }
        turn.messageId = realAssistantMessageId;

        if (realSessionId !== sessionId) {
          setSessions(prev => prev.map(s => (s.id === sessionId ? { ...s, id: realSessionId } : s)));
          setCurrentSessionId(realSessionId);
          sessionId = realSessionId;
        }

        if (awaitingReplacement && sid === deliverySessionId && mid) {
          awaitingReplacement = false;
          showMessages();
          clearSentDraft();
        }
        if (deliveryPending && sid === deliverySessionId && mid) {
          showMessages();
          if (!imageMode) clearSentDraft();
          reportDelivery('accepted');
        }
        setSessions(prev => prev.map(s => {
          if (s.id !== realSessionId) return s;
          return {
            ...s,
            isLocal: false,
            messages: s.messages.map(m =>
              m.id === tempAssistantMessageId ? { ...m, id: realAssistantMessageId } : m
            ),
          };
        }));
      };

      /** 把一条 SSE 事件应用到本地状态 */
      const handleEvent = (data: any) => {
        // C8：重连后收到第一个真实事件 = 连接恢复，撤掉「正在重连」提示。
        // 只在登记过提示时清一次，避免每个事件都 setState。
        if (reconnectingShown) {
          reconnectingShown = false;
          patchAssistant({ reconnecting: false });
        }
        if (imageMode) {
          if (data.type === 'init') {
            applyInit(data.sessionId, data.assistantMessageId, data.model);
          } else if (data.type === 'image') {
            const imgs: ImageBlock[] = Array.isArray(data.images)
              ? data.images.filter((im: any) => im && typeof im.url === 'string' && im.url)
              : [];
            for (const im of imgs) {
              blocks.push({ id: `img-${blocks.length}`, type: 'image', image: im });
            }
            flushNow();
            // images 与 blocks 同时写：前者与 DB 的 images 列对齐，
            // 后者供本次流式渲染保持顺序
            patchAssistant({ images: imgs });
            if (imgs.length && turnsRef.current.get(turn.sessionId) === turn) clearSentDraft();
          } else if (data.type === 'error') {
            errorText = data.message || '未知错误';
            patchAssistant({ error: errorText });
          } else if (data.type === 'done') {
            flushNow();
            if (!turn.stopped && !errorText && blocks.some(b => b.type === 'image')) deliveredAt = Date.now();
            patchAssistant({ isStreaming: false, deliveredAt });
          }
          return;
        }

        switch (data.type) {
          case 'run_start':
            notifyRunsChanged();
            runId = data.runId ?? null;
            turn.runId = runId;
            // 如果请求级停止和 run_start 交错，再按服务端的运行编号补一次。
            if (turn.stopped && turn.runId) {
              api.post(`/api/runs/${turn.runId}/stop`).catch(() => {});
            }
            if (typeof data.seq === 'number') lastSeq = data.seq;
            applyInit(data.sessionId, data.messageId, data.model, data.modelEffective);
            requestPause(turn);
            if (!reportedAcceptance) {
              reportedAcceptance = true;
              newChatOptions?.onAccepted?.();
            }
            /* A210 归因：run_start 事件本身带 agentId + modelEffective（服务端真值），
               run_end 汇总时传给 buildTimingSummary，使 window.__CLAB_TIMING_STATS__()
               能按通道分组算 p50/p95。agentId 缺失时兜底取当前会话的 agentId。 */
            runAttribution = {
              agentId: typeof data.agentId === 'string' ? data.agentId : currentAgentId,
              model: typeof data.modelEffective === 'string' ? data.modelEffective : null,
            };
            break;

          case 'kb_refs':
            // A175：知识库引用只挂在消息上，不参与块状态
            if (typeof data.seq === 'number') lastSeq = data.seq;
            patchAssistant({ kbRefs: Array.isArray(data.citations) ? data.citations : [] });
            break;

          case 'block_open':
          case 'block_delta':
          case 'block_patch':
          case 'block_close':
          case 'snapshot':
            if (typeof data.seq === 'number') lastSeq = data.seq;
            // A210：t3 与服务端 t2 用同一判据 —— 非 thinking 的
            // block_delta / text 型 block_open 才算「首字」，工具块不算。
            // 判据两边写死同一条，否则分段相减会量到不同的东西。
            if (
              firstContentAt === null &&
              ((data.type === 'block_delta' && data.channel !== 'thinking') ||
                (data.type === 'block_open' && data.block?.type === 'text'))
            ) {
              firstContentAt = Date.now();
            }
            if (applyRunEvent(blocks, data as RunEvent)) schedule();
            break;

          case 'error':
            // 服务端明确报错 = 本轮结束，挂在它上面的待答复项不会再有人兑现
            markSessionEnded(realSessionId);
            errorText = data.message || '未知错误';
            patchAssistant({
              error: errorText,
              // auth 类错误（WorkBuddy 401 等）带结构化分类：错误卡据此
              // 渲染「去登录 / 重新探测」。缺字段 = 普通错误，不加动作行。
              ...(data.errorKind ? { errorKind: String(data.errorKind) } : {}),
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
                sessionId: realSessionId,
                timestamp: Date.now(),
                risk: data.risk,
                rule: data.rule,
                gate: data.gate,
                // 缺省保持缺省：没声明选项 ≠ 给了 0 个选项
                options: Array.isArray(data.options) ? data.options : undefined,
                // 没有超时兜底的适配器（ACP）不带这个字段，UI 画「无超时」——
                // 不许在这里补一个 Date.now()+5min 冒充
                expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : undefined,
              },
              'single',
              Date.now()
            );
            break;

          case 'run_end':
            canOfferNextPrompt = !!data.canSuggestPrompt && !turn.stopped &&
              (currentSessionIdRef.current === realSessionId || currentSessionIdRef.current === sessionId);
            if (data.status === 'ok' && !turn.stopped && !turn.pause && !errorText && !blocks.some(b => b.type === 'error')) {
              deliveredAt ??= Date.now();
            }
            if (data.status === 'aborted' && !blocks.length) {
              // An empty pause has no assistant bubble to carry the live suggestion.
              const pausedOffer = data.canSuggestPrompt && !turn.stopped && currentSessionIdRef.current === realSessionId;
              setSessions(prev => prev.map(s => s.id === realSessionId
                ? { ...s, messages: s.messages.filter(row => row.id !== realAssistantMessageId)
                  .map(row => pausedOffer && row.id === data.pausedMessageId ? { ...row, suggestionRunId: data.runId } : row) }
                : s));
            }
            // 本轮收尾：服务端 `PendingReplies.clear()` 已把这些按 cancelled 兑现，
            // 前端再留一张卡就是永远批不掉的僵尸卡
            markSessionEnded(realSessionId);
            if (typeof data.pausedMessageId === 'string' || data.pausedMessageId === null) {
              pausedMessageId = data.pausedMessageId;
              setSessions(prev => prev.map(s => s.id === realSessionId ? { ...s, pausedMessageId, dangling: null } : s));
            }
            if (turn.pause || data.pausedMessageId !== undefined) notifyRunsChanged();
            if (typeof data.seq === 'number') lastSeq = data.seq;
            flushNow();
            /* A210：汇总这一轮的首字分段。
               t0/t1/t2 来自 run_end.timing，t3 是本地首个正文增量，
               UI 揭示延迟由 useSmoothText 采样、经 takeReveal() 配对取走。
               uiSmoothMs 单独一列，绝不并入 ttftMs —— 那是动画慢，不是 Agent 慢。
               没有 timing（老服务端 / 本轮无正文）就不落字段，不编 0ms。 */
            let timingSummary: TimingSummary | null = null;
            if (!timingPublished) {
              const marks = data.timing as ServerTimingMarks | undefined;
              const reveal = takeReveal();
              timingSummary = buildTimingSummary(marks, firstContentAt, reveal?.delayMs ?? null, runAttribution);
              if (timingSummary) {
                publishTiming(timingSummary);
                timingPublished = true;
              }
            }
            patchAssistant({
              isStreaming: false,
              deliveredAt,
              ...(canOfferNextPrompt
                ? { suggestionRunId: data.runId } : {}),
              durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
              cost: typeof data.cost === 'number' ? data.cost : undefined,
              tokensPerSecond: typeof data.tokensPerSecond === 'number' ? data.tokensPerSecond : undefined,
              tokens: typeof data.tokens === 'number' ? data.tokens : undefined,
              ...(timingSummary ? { timing: timingSummary } : {}),
            });
            break;
        }
      };

      /** C8：静默看门狗。60s 无任何帧（含后端心跳）→ abort 走 seq 重连，不再永久转圈。 */
      let silentReconnect = false;
      /** 「正在重连」提示是否已经登记到 UI（收到首个事件时清一次） */
      let reconnectingShown = false;
      const watchdog = createSilenceWatchdog({
        onSilent: () => {
          silentReconnect = true;
          // abort 让阻塞中的 reader.read() 抛错 → 落到下面的 catch 走重连。
          // 不碰 turn.stopped：那是「用户主动停止」的专属标记，不能混淆。
          controller.abort();
        },
      });

      /** 读一条 SSE 流（分帧/解析见 src/lib/sse-parse.ts，与群聊共用同一份） */
      const consume = (resp: Response) =>
        // 读到任何字节就算「连接活着」——心跳注释帧也在这里 refresh。
        readSseStream(resp, handleEvent, { onChunk: () => watchdog.touch() });

      try {
        watchdog.start();
        await consume(response);
      } catch (err) {
        // 用户点了停止：这条异常是**我们自己**造成的，绝不能走重连 ——
        // 接回去等于「按了停止、字还在往下长」，而服务端还会白跑一轮。
        if (turn.stopped) throw err;
        // 断线重连（E5）：带着最后收到的 seq 接回去，不重发整轮
        if (runId && lastSeq > 0) {
          // C8：静默超时触发的重连给用户一句可见说明，不假装还在正常生成。
          // 用不阻塞的方式挂到正在流的消息上；重连一旦读到帧（consume 里 touch）
          // 就会由首个事件把状态覆盖掉。
          if (silentReconnect) { reconnectingShown = true; patchAssistant({ reconnecting: true }); }
          const resumed = await api.stream(`/api/runs/${runId}/stream?after=${lastSeq}`);
          if (!resumed.ok) throw err;
          await consume(resumed);
        } else {
          throw err;
        }
      } finally {
        watchdog.stop();
      }

    } catch (error) {
      const userStopped = turn.stopped === true;
      if (awaitingReplacement && !userStopped) MessagePlugin.warning(t('chat.edit.unknown'));
      if (!userStopped) console.error('Chat error:', error);
      if (!userStopped) errorText = `请求失败：${(error as Error).message || '未知错误'}`;
      // 必须按 realAssistantMessageId 匹配：applyInit() 早就把气泡 id 从
      // 临时值换成了后端真值，这里再用 tempAssistantMessageId 就一个都
      // 匹配不上 —— 错误贴不上、isStreaming 也不置 false，永久转圈。
      // run_start 之前出错时两者恰好相等，所以真 id 覆盖两种情况。
      setSessions(prev => prev.map(s => {
        if (s.id === sessionId) {
          return {
            ...s,
            messages: s.messages.map(m =>
              m.id === realAssistantMessageId
                ? {
                    ...m,
                    isStreaming: false,
                    // 用户自己按的停止不是失败：已经吐出来的字留着，
                    // 不贴「请求失败：signal is aborted without reason」这种内部话
                    error: userStopped
                      ? m.error
                      : errorText,
                  }
                : m
            )
          };
        }
        return s;
      }));
    } finally {
      finishCreation?.(false);
      if (deliveryPending) reportDelivery('unknown');
      // 看门狗：不管 run_end 有没有到、流有没有正常读完，这一轮都必须收尾。
      // isStreaming 停在 true 的代价是气泡永久转圈 —— 宁多关一次，不可漏关。
      // blocks 里可能还闷着没提交的尾帧，先冲掉再关。
      // 第四段绳兜底：任何没收到服务端 closes 的出口（停止 / 报错 / 断流 /
      // 早退）都在这里收口；正常 run_end 的块已是终态，seal 不会动它们。
      sealOpenBlocks(blocks);
      flushNow();
      patchAssistant({ isStreaming: false });
      if (turn.stopped && !blocks.length && !imageMode) {
        setSessions(prev => prev.map(s => s.id === realSessionId
          ? { ...s, messages: s.messages.filter(row => row.id !== realAssistantMessageId) } : s));
      }
      // A142：只摘掉**这一轮**，别的会话继续跑。
      // 用 turn.sessionId（applyInit 可能已经换成后端真值）而不是闭包里的
      // sessionId —— 后者是发送那一刻的快照，换过 id 就摘错了。
      //
      // A227：还必须确认 Map 里挂着的**就是这一轮**。「打断并追加」会在同一
      // 会话上立刻起下一轮并覆盖这个键 —— 旧轮的 finally 迟到一步，无条件
      // delete 就会把新轮的停止把手拆掉（停止键失效、runningIds 被误摘，
      // 气泡还在长字按钮却变回了发送）。
      if (turnsRef.current.get(turn.sessionId) === turn) {
        if (!imageMode && !newChatOptions?.keepComposerDraft && !watching && !turn.stopped &&
            (errorText || blocks.some(block => block.type === 'error')) && !textOfBlocks(blocks).trim()) {
          const owner = reportedAcceptance ? realSessionId : draftOwner;
          // CLI help and native model refusals don't require editing the prompt.
          const failure = chatFailureOf({ ...assistantMessage, error: errorText }, blocks);
          const leaveEmpty = failure?.native || failure?.kind === 'cli-usage' || failure?.reason.includes('未检测到 OpenCode 的 --auto');
          if (reportedAcceptance && !canOfferNextPrompt && !leaveEmpty && owner && (composerCleared || regen?.retryFailed || !sentDraft) &&
              !readDraft(owner) && !hasFiles(owner) && !readTurnDraft(owner)) {
            const userId = regen ? lastTurn(currentSession?.messages ?? [])?.prompt.id : tempUserMessageId;
            if (userId) {
              writeTurnDraft(owner, { userId, tailId: realAssistantMessageId, previous: '', recovered: true });
              writeDraft(owner, messageContent, '');
            }
          } else if (!reportedAcceptance && composerCleared && !regen) {
            writeDraft(draftOwner, messageContent, '');
          }
        }
        turnsRef.current.delete(turn.sessionId);
        setRunningIds(prev => prev.filter(id => id !== turn.sessionId));
        if (deliveredAt && !turn.stopped && !errorText) notifyTurnFinished(turn.sessionId);
        notifyRunsChanged();
        window.dispatchEvent(new Event('clab:agent-runtime-settled'));
      }
      if (turn.pause) {
        const pause = turn.pause;
        turn.pause = undefined;
        setPausingIds(ids => ids.filter(id => id !== turn.sessionId));
        pause.resolve(pausedMessageId);
        if (!pausedMessageId && errorText) MessagePlugin.warning(t('chat.input.pauseFailed'));
      }
    }
  }, [currentSession, currentSessionId, selectedModel, getAgent, updateSessionModel, setCurrentSessionId, setSessions, onModelResolved, resumePrompt, onDelivery, readDraft, writeDraft, requestPause, t]);

  /**
   * A33 重新生成：用这条 assistant 回复**之前**的最近一条 user 消息重跑一轮。
   *
   * 为什么从界面消息里重新取提问，而不是让调用方把 prompt 传进来：
   * 那条提问已经落库、也可能被折叠进历史里，界面上的这一份才是用户
   * 「刚刚看到的」；前端重发一遍内容即可，后端不会重复落库。
   */
  const regenerate = useCallback(
    async (message: Message, action?: { freshNative?: boolean; retryConfirmed?: boolean }) => {
      if (isLoading) return;
      const msgs = currentSession?.messages ?? [];
      const idx = msgs.findIndex(m => m.id === message.id);
      let prompt = '';
      for (let i = (idx < 0 ? msgs.length : idx) - 1; i >= 0; i--) {
        if (msgs[i].role === 'user') {
          prompt = msgs[i].content;
          break;
        }
      }
      if (!prompt) {
        MessagePlugin.warning('找不到这条回复对应的提问，无法重新生成');
        return;
      }
      const image = message.images?.find(item => item.provider);
      const retryFailed = !image && !message.imageGeneration && !!chatFailureOf(message);
      if (idx < 0 || (retryFailed && idx !== msgs.length - 1)) return;
      if (retryFailed && currentSession && readTurnDraft(currentSession.id) && readDraft(currentSession.id) !== prompt) {
        MessagePlugin.info(t('chat.edit.changed'));
        return;
      }
      const options = image || message.imageGeneration
        ? { generateImage: true, imageSize: image?.size, imageModel: image?.model ?? message.model }
        : undefined;
      await sendMessage(
        prompt,
        options,
        undefined,
        { replaceMessageId: message.id, retryFailed, retryConfirmed: action?.retryConfirmed },
        action?.freshNative ? 'fresh' : undefined
      );
    },
    [currentSession, isLoading, sendMessage, readDraft, t]
  );

  /**
   * 停止本轮（A122）。
   *
   * 这里原本只有一句 `setIsLoading(false)`：发送键变回可点，而 Agent 一个字没停 ——
   * SSE 还在读、气泡还在往下长字（A121 的匀速揭示还会继续吐），子进程还在改文件。
   * 用户看到的就是「点了停止，还在进行」。现在三处一起收：
   *   1. 让服务端**立刻**中止这一 run
   *   2. 掐掉本端这条 SSE，并靠 stopped 标记躲过断线重连
   *   3. 关掉这条气泡的流式态，别留一个永久转圈的它
   */
  const handleStop = useCallback(() => {
    // A142：停的是**当前会话**那一轮，不是「最后一次发送的那一轮」。
    // 单值 `turnRef` 时代这里没有会话概念，于是「在 B 里点停止」会把 A 掐掉 ——
    // 探针里就是这么复现的（B 的发送键当时还画着停止图标）。
    // A227：停止序列收进 stopActiveTurn（与「打断并追加」共用），这里只剩调度。
    if (!currentSessionId) return;
    stopActiveTurn(currentSessionId);
  }, [currentSessionId, stopActiveTurn]);

  /**
   * A207：处理「上一轮指令未完成」的确认结果。
   *
   * 确认后原样重发同一条消息，只是多带一个 `resumeChoice`；
   * 后端据此续接或清令牌，不再重复弹确认。
   */
  const resolveResumeConfirm = useCallback(async (choice: 'continue' | 'fresh' | 'skip' | 'cancel') => {
    const pending = resumePrompt;
    if (!pending || pending.sessionId !== currentSessionId || turnsRef.current.has(pending.sessionId)) return;
    setResumePrompt(null);
    if (choice === 'cancel') {
      // 提问原文已在 409 分支放回输入框；重新生成没有输入框语义，到此为止
      return;
    }
    await sendMessage(
      pending.messageContent,
      pending.newChatOptions,
      pending.onNavigate,
      pending.regen,
      // 跳过 = 按安全默认（新建、不续接旧 CLI 会话）继续，假设已写在卡片上
      choice === 'skip' ? 'skip' : choice
    );
  }, [resumePrompt, sendMessage, currentSessionId]);

  // A132：`resolvePermission` 与 `permissionRequest` 都搬走了。
  // 答复的唯一出口是 `permissionStore.answer()`（它做送达判定：只有 200 才摘卡），
  // 队列也由 store 统一持有 —— 这里不再需要对外暴露任何权限相关的东西。
  return {
    isLoading,
    /** 正在跑的会话 id 列表（a142）。会话列表用它派生「正在跑」粒子角标，
        派生口径与 isLoading（当前会话那份）完全同源，不另起轮询。 */
    runningIds,
    inputValue,
    setInputValue: saveInput,
    appendDraftToSession,
    clearInputIfUnchanged,
    discardDraft,
    hasComposerDraft: (id: string) => Boolean(readDraft(id).trim() || hasFiles(id)),
    sendMessage,
    regenerate,
    handleStop,
    handlePause,
    canPause: !!(currentSessionId && turnsRef.current.get(currentSessionId)?.canPause),
    pausing: !!(currentSessionId && pausingIds.includes(currentSessionId)),
    /** A207：悬空回合确认（为空 = 消息流里不显示确认卡） */
    resumePrompt,
    resolveResumeConfirm,
  };
}
