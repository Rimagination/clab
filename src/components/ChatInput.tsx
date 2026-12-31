import { findListedModel, modelName, modelReasoning } from '../modelPresentation';
import { useRef, useImperativeHandle, useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Select, Tooltip, MessagePlugin } from 'tdesign-react';
import { modifierRequiredForSend } from '../prefs';
import { ChatSender } from '@tdesign-react/chat';
import { signalMember } from '../groupMotion';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import {
  Plus,
  Command,
  FileUp,
  FolderOpen,
  Image as ImageIcon,
  LoaderCircle,
  // A62：思考强度下拉的前缀图标。与附件菜单同一套图标体系（lucide），
  // 和权限模式的 tdesign 图标粗细才一致。
  // A113：输入框右键菜单的图标。仍走 lucide —— 与附件菜单同一套粗细。
  Undo2,
  Redo2,
  Scissors,
  Copy,
  ClipboardPaste,
  TextCursorInput,
  Eraser,
  ChevronDown,
  Lock,
  Unlock,
  PencilLine,
  ListChecks,
  ExternalLink,
  Square,
  Pause,
  Play,
} from 'lucide-react';
import { ComposerAttachments, attachmentButtonAction, composeMessage, type ComposerAttachment as Attachment } from './ComposerAttachments';
import { v4 as uuidv4 } from 'uuid';
import type { ChatFollowup } from '../../shared/chat-followups';
import type { ChatFollowups } from '../hooks/useChatFollowups';
import { ChatFollowupList } from './ChatFollowupList';
import { useComposerActions } from './ComposerActions';
import type { Session } from '../types';
import { rememberDraftSession, saveDraftFiles } from '../draftStorage';
import { PromptSuggestion, usePromptSuggestion } from './PromptSuggestion';
import { Model, PermissionMode, RegisteredAgent, AgentModelSource, CliConfiguredModel } from '../types';
import { mediaCommand, mediaProblem, supportsNativeMedia } from '../../shared/media';
import { localFilePath } from '../workspace';
import { isModeGap, supportLimitation } from '../scenarios';
import { PermissionGapNotice } from './PermissionGapNotice';
import { ModelEffortButton, ModelSelectPopup } from './ModelSelectPopup';
import { ModelAvatar } from './ModelAvatar';
import { MENU_ITEM_SM_CLASS } from './menuItem';
// A93：输入框字号对齐正文。CSS 穿不过 TDesign 的两层 shadow，只能往那层
// shadow root 里注入样式表 —— 为什么以及踩过哪些坑，见该文件开头。
import { applySenderTypography } from '../senderTextarea';
// 2026-11-20：输入框 URL 高亮（透明文字 + 镜像层）与光标处的 URL 识别。
import { applySenderHighlight, findUrlAt } from '../senderHighlight';
// A113：输入框右键菜单的执行体。穿透两层 shadow 找 textarea、下编辑命令。
import { findSenderTextarea, senderEdit } from '../senderEdit';
import { ATTACH_CHAT_FILE, type ChatFileLocation } from '../answer/media';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';
import {
  MAX_PASTED_IMAGE_BYTES, PASTED_IMAGE_EXTENSIONS,
} from '../../shared/pasted-image';
import { groupMentionName, groupReplyTargets, type GroupReplyTarget } from '../../shared/group-addressing';
import { QuotaHint } from './QuotaPace';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { GroupComposerMenu, type GroupModelSelection } from './GroupComposerMenu';
import { GroupComposerControls, type GroupControls } from './GroupComposerControls';
import './group-composer.css';

interface ChatInputProps {
  /** The chat header hosts quota information. Standalone composers keep it inline. */
  statusHost?: HTMLDivElement | null;
  session?: Session;
  modelAgentId?: string;
  mediaAgents?: RegisteredAgent[];
  groupSuggestionRunId?: string;
  skipSuggestion?: boolean;
  inputValue: string;
  selectedModel: string;
  models: Model[];
  /**
   * 模型清单的来源与可切换性（A151）。
   *
   * 不传按「有列表就可选」处理。`selectable: false` 时下拉变成**只读清单**：
   * 能看有哪些模型、能看当前用的是哪个，但点了不会改。
   */
  modelSource?: AgentModelSource;
  /**
   * 「本机 CLI 配置里写过的模型名」（自动发现并可选）。
   * 原样继续传给 ModelSelectPopup，由它在列表下方单独成一组；不传 = 无此组。
   * 与 modelSource / canPickModel / readonly 那套闸门完全独立。
   */
  configuredModels?: CliConfiguredModel[];
  /**
   * 标定一个「未验证」模型（A151 / P2）。
   *
   * 只有 qoder 家族会传：官方清单里 CLI 没列出来的那些模型，点之前先真跑
   * 一次看 CLI 认不认。不传 = 未验证也可直接选（其余 Agent 的清单本来就
   * 全部来自枚举，没有「未验证」这一态）。
   */
  onSelectUnverified?: (modelId: string) => Promise<{ ok: boolean; message?: string }>;
  onSetModelEnabled?: (modelId: string, enabled: boolean) => Promise<void>;
  isLoading: boolean;
  permissionMode: PermissionMode;
  continuation?: { description: string; originalMode?: PermissionMode };
  placeholder?: string;
  draftControls?: ReactNode;
  agentControls?: ReactNode;
  agentSwitching?: boolean;
  modelSwitching?: boolean;
  openModelsRef?: React.Ref<() => void>;
  sendBlocked?: boolean;
  draftExtras: ComposerDraftExtras;
  onSend: (message: string, targets?: GroupReplyTarget[], onAccepted?: () => void) => void | false;
  onStop: () => void;
  onPause?: () => Promise<string | null>;
  pausing?: boolean;
  paused?: boolean;
  onResume?: (guidance?: string) => void;
  onGuide?: (item: ChatFollowup, onAccepted: () => void, continueQueue?: boolean) => Promise<void>;
  followups?: ChatFollowups;
  clearQueuedDraft?: (draft: string) => void;
  onChange: (value: string) => void;
  onModelChange: (modelId: string) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  /**
   * 会话的推理强度。`''` 表示使用当前模型的默认档位。
   */
  reasoningEffort?: string;
  /** A62：改档位。控件不渲染时不会被调用 */
  onReasoningEffortChange?: (value: string) => void;
  /** 群聊输入 @ 的候选成员。 */
  mentionMembers?: RegisteredAgent[];
  assistantAgents?: RegisteredAgent[];
  groupControls?: GroupControls;
  materialOnly?: boolean;
  /**
   * P4-5：会话中的权限强制缺口提示（文案由 ChatPage 算好）。
   *
   * 与 NewChatView 那条同源：权限模式选择器就在本组件底部，
   * 提示跟它同屏，用户切换后立刻能看到承诺有没有落空。
   */
  permissionGap?: string | null;
  /** 运行中的一轮仍用旧权限时的说明 */
  pendingPermission?: string | null;
  permissionSupport?: RegisteredAgent['permissionSupport'];
  /**
   * A73：「添加模型」按钮。跳「设置 → 模型清单」去刷新枚举。
   *
   * 不传就不渲染底部那条通栏 —— 调用方（聊天里的输入框）拿不到路由，
   * 摆一个点了没反应的按钮比不摆更糟。
   */
  onAddModel?: () => void;
  onRefreshModelList?: () => void;
}

/* ── 附件（A35）─────────────────────────────────────────────────────
 *
 * 需求：输入框里加一个附件按钮，支持图片 / 文档 / 视频 / 文件夹。
 *
 * ## 为什么不做「上传」
 *
 * 这是一个**本地** Agent 应用：Agent 跑在这台机器上，本来就能直接读盘。
 * 把文件传一遍再让 Agent 去读一个临时副本，既慢又多一份可能过期的数据。
 * 所以这里的语义是「把本机路径告诉 Agent」—— 消息里附上绝对路径，
 * 由 Agent 自己决定怎么读（这正是它与云端聊天机器人的区别）。
 *
 * ## 路径从哪来
 *
 * Electron 32 起 `File.path` 被移除，唯一正路是 `webUtils.getPathForFile`，
 * 由 preload 暴露成 `window.clab.getFilePath`（见 electron/preload.cjs）。
 * 浏览器开发态没有这层桥，退化成文件名 —— 不伪造路径，宁可信息少一点。
 *
 * ## 文件夹为什么只出一颗 chip
 *
 * `<input webkitdirectory>` 会把目录下**所有文件**都列出来（可能上千个）。
 * 逐个列成 chip 会把输入区顶穿，而且用户要表达的就是「这个目录」。
 * 所以取第一个文件的完整路径、减去它的 `webkitRelativePath`，反推出目录
 * 绝对路径，只挂一颗 chip。
 */
type AttachmentKind = Attachment['kind'];

export interface ComposerDraftExtras {
  attachments: Attachment[];
  replySelections?: Map<string, GroupModelSelection>;
}

const MAX_ATTACHMENTS = 10;

/**
 * 输入区可选弹层的名字。
 *
 * 它们共用一个 `openSelect` —— 同一时刻只允许一个展开（反馈：
 * 「点另一个时前一个没有自动关闭」）。
 *
 * 为什么不能指望组件库自己关：这几个 Select 挂在 `ChatSender` 的
 * shadow DOM 插槽里，宿主会吃掉 slotted 节点的 pointerdown / 兼容性 mouse
 * 事件（附件菜单那段注释里已实测过）。TDesign 的 outside-click 挂在
 * document 上，根本收不到「用户点了另一个 Select」这个事件，
 * 于是第一个弹层就永远不知道自己该关。
 *
 * 所以改成受控：谁被打开就把名字写进 state，其余的一律 `popupVisible=false`。
 * 这样「互斥」由我们保证，不依赖事件是否能穿透 shadow 边界。
 */
type OpenSelect = 'model' | 'permission';

function kindOf(file: File): AttachmentKind {
  const t = file.type || '';
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/')) return 'video';
  return 'file';
}


/** File → 磁盘绝对路径（拿不到就用文件名，绝不编造路径） */
function filePathOf(file: File): string {
  return localFilePath(file) || file.name;
}


// 权限模式配置
// A115（需求）：「权限图标替换为黑白色，不要彩色」＋「深色模式下那颗锁
// 还是黑色看不清」。四档原来各带一个彩色 hex，#1f1f1f 的锁在深色输入框底上
// 几乎消失。现在全部走 index.css 的 --tc-perm-* 中性阶（跟随主题），
// 颜色退出编码，只由形状区分四档。
//
// A141（用户指出「这个功能框的图标明显太大」）：四个图标**必须显式给 size={14}**。
// 不给的话 lucide 默认渲染 24px —— 实测菜单行里 24px 的图标压在 13px 的
// 「默认 / 自动编辑 / 只读 / 全放行」旁边，比文字大近一倍，行高被撑到 36px。
// 14 与全站主流图标档一致（项目里 size={14} 有 70+ 处，13px 正文配 14px 图标）。
// 不要改成 16：那一档是给「单独成行」的标题图标用的，与 13px 标签并排会偏重。
const PERMISSION_MODE_CONFIG: Record<PermissionMode, {
  shortKey: MessageKey;
  descKey: MessageKey;
  icon: React.ReactNode;
  color: string;
}> = {
  'default': {
    shortKey: 'chat.permission.default',
    descKey: 'chat.permission.defaultDesc',
    icon: <Lock size={14} />,
    color: 'var(--tc-perm-default)',
  },
  'acceptEdits': {
    shortKey: 'chat.permission.acceptEdits',
    descKey: 'chat.permission.acceptEditsDesc',
    icon: <PencilLine size={14} />,
    color: 'var(--tc-perm-accept)',
  },
  'plan': {
    // 中文文案仍与 shared/scenarios.ts 的 PERMISSION_MODE_LABEL 一致；
    // 权限缺口提示里的模式词由 ChatPage 按同一个 key 渲染，两边不会漂移。
    shortKey: 'chat.permission.plan',
    descKey: 'chat.permission.planDesc',
    icon: <ListChecks size={14} />,
    color: 'var(--tc-perm-plan)',
  },
  'bypassPermissions': {
    shortKey: 'chat.permission.bypass',
    descKey: 'chat.permission.bypassDesc',
    icon: <Unlock size={14} />,
    color: 'var(--tc-perm-bypass)',
  },
};

export function ChatInput({
  session,
  modelAgentId = session?.agentId,
  mediaAgents,
  groupSuggestionRunId,
  skipSuggestion,
  inputValue,
  selectedModel,
  models,
  modelSource,
  configuredModels,
  onSelectUnverified,
  onSetModelEnabled,
  isLoading,
  permissionMode,
  continuation,
  reasoningEffort = '',
  onReasoningEffortChange,
  onSend,
  onStop,
  onPause,
  pausing = false,
  paused = false,
  onResume,
  onGuide,
  followups,
  clearQueuedDraft,
  onChange,
  onModelChange,
  onPermissionModeChange,
  statusHost,
  placeholder,
  mentionMembers,
  assistantAgents,
  groupControls,
  materialOnly = false,
  permissionGap,
  pendingPermission,
  permissionSupport,
  onAddModel,
  onRefreshModelList,
  draftControls,
  agentControls,
  agentSwitching = false,
  modelSwitching = false,
  openModelsRef,
  sendBlocked = false,
  draftExtras,
}: ChatInputProps) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const chatSenderRef = useRef<any>(null);

  const isGroup = !!mentionMembers;
  const agentPicker = draftControls ?? agentControls;
  const [replySelections, setReplySelections] = useState(() => draftExtras.replySelections ?? new Map<string, GroupModelSelection>());
  const [mention, setMention] = useState<{ start: number; end: number; query: string; modelMemberId?: string }>();
  const [mentionIndex, setMentionIndex] = useState(0);
  const groupComposer = useRef<HTMLDivElement>(null);
  const mentionedMembers = useMemo(() => mentionMembers && /[@＠]/.test(inputValue)
    ? groupReplyTargets(inputValue, mentionMembers) : [], [inputValue, mentionMembers]);
  const priorMentions = useRef(mentionedMembers);
  useEffect(() => {
    if (session?.id && inputValue) {
      for (const member of mentionedMembers) {
        if (!priorMentions.current.some(old => old.id === member.id)) signalMember(session.id, member.id);
      }
    }
    priorMentions.current = mentionedMembers;
  }, [mentionedMembers, session?.id, inputValue]);
  useEffect(() => {
    if (!replySelections.size) return;
    // 删除点名时只清除该成员的本轮模型。
    const kept = new Map([...replySelections].filter(([id]) => mentionedMembers.some(agent => agent.id === id)));
    if (kept.size === replySelections.size) return;
    draftExtras.replySelections = kept;
    setReplySelections(kept);
  }, [mentionedMembers, replySelections, draftExtras]);
  const mentionChoices = mention ? (mentionMembers ?? []).filter(agent =>
    agent.id.toLowerCase().includes(mention.query) || agent.name.toLowerCase().includes(mention.query)) : [];

  useEffect(() => {
    if (!mention) return;
    const closeOutside = (event: PointerEvent) => {
      if (!groupComposer.current?.querySelector('[data-composer-mentions]')?.contains(event.target as Node)) setMention(undefined);
    };
    document.addEventListener('pointerdown', closeOutside, true);
    return () => document.removeEventListener('pointerdown', closeOutside, true);
  }, [mention]);

  useEffect(() => {
    if (!mention) return;
    groupComposer.current?.querySelector('[role="option"][aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [mention, mentionIndex]);

  function locateMention(value: string, caret: number) {
    const mark = /(^|[^\w.+%@/\-])[@＠]([^\s@＠，。；：、？！,;:!?()[\]{}]*)$/.exec(value.slice(0, caret));
    if (!mark) {
      setMention(undefined);
      return;
    }
    setMentionIndex(0);
    setMention({ start: caret - mark[2].length - 1, end: caret, query: mark[2].toLowerCase() });
  }

  function replaceComposerText(start: number, end: number, value: string) {
    const next = inputValue.slice(0, start) + value + inputValue.slice(end);
    onChange(next);
    const textarea = findSenderTextarea();
    if (textarea) {
      textarea.focus();
      requestAnimationFrame(() => {
        // A new edit or Select All can arrive before the sender paints this edit.
        if (!textarea.isConnected || textarea.value !== next || textarea.selectionStart !== textarea.selectionEnd) return;
        textarea.setSelectionRange(start + value.length, start + value.length);
      });
    }
    return next;
  }

  function insertMention(agent: RegisteredAgent, selection?: GroupModelSelection) {
    if (!mention || !mentionMembers) return;
    const rest = inputValue.slice(0, mention.start) + inputValue.slice(mention.end);
    const alreadyNamed = groupReplyTargets(rest, mentionMembers).some(item => item.id === agent.id);
    replaceComposerText(mention.start, mention.end, alreadyNamed ? '' : `@${groupMentionName(agent, mentionMembers)} `);
    if (selection) {
      draftExtras.replySelections = new Map(replySelections).set(agent.id, selection);
      setReplySelections(draftExtras.replySelections);
    }
    setMention(undefined);
  }

  const reasoning = !isGroup && onReasoningEffortChange
    ? modelReasoning(modelAgentId, modelSource?.selectable === false ? modelSource.currentModel || '' : selectedModel, models, en)
    : undefined;
  const activeEffort = reasoning?.levels.find(level => level.value === reasoningEffort);

  /** 当前展开的下拉（见 OpenSelect 注释：五个弹层互斥） */
  const [openSelect, setOpenSelect] = useState<OpenSelect | null>(null);

  /**
   * A141：权限模式说明 tooltip 的受控开关。
   *
   * 为什么必须自己管：TDesign 的 `Tooltip disabled` 只是**不再响应触发事件**，
   * 已经弹出来的那块不会自己收回去。实测点开权限菜单时鼠标就停在触发器上，
   * tooltip 早已显示，`disabled` 设成 true 后它照样压在菜单上，把第四档
   * 「全放行」整块盖住（截图里直接看不见）。
   * 改成受控：菜单一展开，`visible` 立刻算成 false —— 不依赖组件内部状态。
   */
  const [permTipVisible, setPermTipVisible] = useState(false);
  const showPermTip = permTipVisible && openSelect !== 'permission';
  useEffect(() => {
    if (!showPermTip) return;
    // 选完权限后焦点可能一直留在选择器上。给浮层的退出动画留出 200ms。
    const timer = window.setTimeout(() => setPermTipVisible(false), 3000 - 200);
    return () => window.clearTimeout(timer);
  }, [showPermTip]);

  const modelTrigger = useRef<HTMLButtonElement>(null);
  const effortTrigger = useRef<HTMLButtonElement>(null);
  const modelChip = useRef<HTMLDivElement>(null);
  const [openEffort, setOpenEffort] = useState(false);
  const [modelAnchor, setModelAnchor] = useState<DOMRect | null>(null);
  const closeModelPopup = useCallback(() => setOpenSelect(null), []);

  useImperativeHandle(openModelsRef, () => toggleModelPopup);

  function toggleModelPopup(effort = false) {
    if (openSelect === 'model' && effort === openEffort) {
      closeModelPopup();
    } else if (modelChip.current) {
      setOpenEffort(effort);
      setModelAnchor(modelChip.current.getBoundingClientRect());
      setOpenSelect('model');
    }
  }

  useEffect(() => {
    if (openSelect !== 'model') return;
    const update = () => {
      if (modelChip.current) setModelAnchor(modelChip.current.getBoundingClientRect());
    };
    window.addEventListener('resize', update);
    const observer = new ResizeObserver(update);
    const sender = chatSenderRef.current as HTMLElement | null;
    if (sender) observer.observe(sender);
    if (modelChip.current) observer.observe(modelChip.current);
    return () => {
      window.removeEventListener('resize', update);
      observer.disconnect();
    };
  }, [openSelect]);

  /* ── 附件（A35）── */
  const [attachments, setAttachmentState] = useState(draftExtras.attachments);
  useEffect(() => {
    rememberDraftSession(session);
  }, [session, inputValue, attachments]);
  const attachmentsRef = useRef(attachments);
  const setAttachments = useCallback((update: (previous: Attachment[]) => Attachment[]) => {
    const next = update(attachmentsRef.current);
    attachmentsRef.current = next;
    draftExtras.attachments = next;
    saveDraftFiles(session?.id, next);
    setAttachmentState(next);
  }, [draftExtras, session?.id]);
  /**
   * 撤销 blob URL（缩略/预览的生命周期跟草稿走）。
   * 移除、清空和发送时撤销。切换会话时保留该会话草稿的预览。
   */
  const revokePreview = useCallback((a?: Attachment) => {
    if (a?.previewUrl) {
      try {
        URL.revokeObjectURL(a.previewUrl);
      } catch {
        /* 已撤销 */
      }
    }
  }, []);
  const removeAttachment = (path: string) => setAttachments(previous => {
    revokePreview(previous.find(attachment => attachment.path === path));
    return previous.filter(attachment => attachment.path !== path);
  });
  const clearAttachments = () => setAttachments(previous => {
    previous.forEach(revokePreview);
    return [];
  });
  /**
   * 附件菜单。存的是**视口坐标**而不是布尔值 —— 菜单要 portal 到 body，
   * 原因见下面 attachMenu 的渲染处（ChatSender 里点不动）。
   */
  const [attachMenu, setAttachMenu] = useState<{ left: number; bottom: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const attachBoxRef = useRef<HTMLDivElement>(null);
  const attachMenuRef = useRef<HTMLDivElement>(null);

  // 点外面收起附件菜单（与 GroupMemberPanel 的邀请面板同一手法）。
  // 菜单已 portal 到 body，不在 attachBoxRef 里，所以要单独判一次。
  useEffect(() => {
    if (!attachMenu) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (attachBoxRef.current?.contains(t)) return;
      if (attachMenuRef.current?.contains(t)) return;
      setAttachMenu(null);
    };
    const closeMenu = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setAttachMenu(null);
      attachBoxRef.current?.querySelector<HTMLButtonElement>('[data-attach-toggle]')?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', closeMenu);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', closeMenu);
    };
  }, [attachMenu]);

  type DropPoint = { x: number; y: number };
  const arrivals = useRef(new Map<string, DropPoint | undefined>());
  useLayoutEffect(() => {
    const pending = arrivals.current;
    if (!pending.size) return;
    const sender = chatSenderRef.current as HTMLElement | null;
    if (sender && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      let delay = 0;
      for (const tile of sender.querySelectorAll<HTMLElement>('[data-attachment]')) {
        const path = tile.dataset.attachment!;
        if (!pending.has(path)) continue;
        const point = pending.get(path);
        // The strip clips overflow. Only the small icon travels outside it.
        if (point && delay < 120) {
          const target = tile.querySelector('.tc-attachment-icon, .tc-attachment-thumb') ?? tile;
          const rect = target.getBoundingClientRect();
          const token = document.createElement('span');
          token.className = 'tc-attachment-flight';
          token.ariaHidden = 'true';
          const icon = target.querySelector('svg, img');
          if (icon) token.append(icon.cloneNode(true));
          token.style.left = (rect.left + rect.width / 2 - 14) + 'px';
          token.style.top = (rect.top + rect.height / 2 - 14) + 'px';
          document.body.append(token);
          const dx = point.x - rect.left - rect.width / 2, dy = point.y - rect.top - rect.height / 2;
          const move = token.animate([
            { translate: dx + 'px ' + dy + 'px', rotate: '8deg', opacity: .85 },
            { translate: '0 0', rotate: '0deg', opacity: 0 },
          ], { duration: 300, delay, fill: 'backwards', easing: 'cubic-bezier(.2,.7,.25,1)' });
          move.onfinish = move.oncancel = () => token.remove();
        }
        tile.animate([
          { translate: '0 6px', scale: '.92', opacity: 0 },
          { translate: '0 -1px', scale: '1.02', opacity: 1, offset: .75 },
          { translate: '0 0', scale: '1' },
        ], { duration: 250, delay: delay + (point ? 90 : 0), fill: 'backwards', easing: 'ease-out' });
        delay = Math.min(delay + 40, 120);
      }
    }
    pending.clear();
  }, [attachments]);

  const mergeAttachments = useCallback((picked: Attachment[], point?: DropPoint) => {
    setAttachments(prev => {
      const seen = new Set(prev.map(a => a.path));
      const merged = [...prev];
      for (const attachment of picked) {
        if (merged.length >= MAX_ATTACHMENTS || seen.has(attachment.path)) {
          revokePreview(attachment);
          continue;
        }
        seen.add(attachment.path);
        merged.push(attachment);
        arrivals.current.set(attachment.path, point);
      }
      return merged;
    });
  }, [revokePreview, setAttachments]);

  useEffect(() => {
    if (!session?.id || materialOnly) return;
    const attach = (event: Event) => {
      const file = (event as CustomEvent<ChatFileLocation>).detail;
      if (!file || file.sessionId !== session.id || typeof file.path !== 'string') return;
      if (!attachmentsRef.current.some(item => item.path === file.path)) {
        if (attachmentsRef.current.length >= MAX_ATTACHMENTS) return;
        const image = file.image instanceof Blob && file.image.type.startsWith('image/');
        mergeAttachments([{ path: file.path, name: file.path.split(/[\\/]/).pop()!, size: file.size,
          kind: image ? 'image' : file.video ? 'video' : 'file',
          previewUrl: image ? URL.createObjectURL(file.image!) : undefined }]);
      }
      event.preventDefault();
      requestAnimationFrame(() => findSenderTextarea()?.focus());
    };
    window.addEventListener(ATTACH_CHAT_FILE, attach);
    return () => window.removeEventListener(ATTACH_CHAT_FILE, attach);
  }, [session?.id, materialOnly, mergeAttachments]);

  const addFolder = useCallback((files: FileList | null) => {
    if (!files?.length) return;
    const first = files[0] as File & { webkitRelativePath?: string };
    const full = filePathOf(first);
    const rel = first.webkitRelativePath || '';
    // 相对路径有几段，目录就在完整路径上往前退几段
    const relDepth = rel ? rel.split('/').length : 1;
    const sep = full.includes('\\') ? '\\' : '/';
    const parts = full.split(/[\\/]/);
    const folderPath =
      parts.length > relDepth ? parts.slice(0, parts.length - relDepth).join(sep) : full;
    const name = rel ? rel.split('/')[0] : parts[parts.length - 1] || t('chat.input.folder');
    let total = 0;
    for (let i = 0; i < files.length; i++) total += files[i].size;
    mergeAttachments([{ path: folderPath, name, size: total, kind: 'folder' }]);
  }, [mergeAttachments, t]);

  // Save an image on the host before giving the Agent and the message history a path to it.
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [pendingPastes, setPendingPastes] = useState(0);
  const pasteLifetime = useRef<AbortController>();

  useEffect(() => {
    const controller = new AbortController();
    pasteLifetime.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!pasteNote) return;
    const t = window.setTimeout(() => setPasteNote(null), 4000);
    return () => window.clearTimeout(t);
  }, [pasteNote]);

  const addFiles = useCallback(async (files: File[], fromClipboard = false, folders?: ReadonlySet<File>, point?: DropPoint) => {
    if (!files.length) return;
    setAttachMenu(null);
    const signal = pasteLifetime.current?.signal;
    if (!signal || signal.aborted) return;
    const available = MAX_ATTACHMENTS - attachmentsRef.current.length;
    if (!available) {
      setPasteNote(t('chat.input.pasteLimit'));
      return;
    }

    setPasteNote(files.length > available ? t('chat.input.pasteLimit') : null);
    const uploading = files.some(file => PASTED_IMAGE_EXTENSIONS.has(file.type));
    if (uploading) setPendingPastes(count => count + 1);
    const picked: Attachment[] = [];
    try {
      for (const file of files.slice(0, available)) {
        if (signal.aborted) break;
        const ext = PASTED_IMAGE_EXTENSIONS.get(file.type);
        if (folders?.has(file)) {
          const path = localFilePath(file);
          if (path) picked.push({ path, name: file.name, kind: 'folder', size: 0 });
          else setPasteNote(t('chat.input.dropFolderPicker'));
          continue;
        }
        if (!ext && !fromClipboard) {
          const kind = kindOf(file);
          picked.push({ path: filePathOf(file), name: file.name, size: file.size, kind,
            previewUrl: kind === 'image' ? URL.createObjectURL(file) : undefined });
          continue;
        }
        if (!ext || file.size > MAX_PASTED_IMAGE_BYTES) {
          setPasteNote(t(ext ? 'chat.input.pasteTooLarge' : 'chat.input.pasteUnsupportedFormat'));
          continue;
        }
        try {
          const response = await api.post('/api/chat/pasted-image', {
            headers: { 'Content-Type': file.type },
            body: file,
            signal,
          });
          const path = response.ok ? (await response.json()).path : null;
          if (signal.aborted) break;
          if (typeof path !== 'string' || !path) throw new Error('Image not saved');
          picked.push({
            path,
            name: fromClipboard && (!file.name || file.name === 'image.png')
              ? t('chat.input.pastedImageName', { ext }) : file.name,
            size: file.size,
            kind: 'image',
            previewUrl: URL.createObjectURL(file),
          });
        } catch {
          if (!signal.aborted) setPasteNote(t(fromClipboard ? 'chat.input.pasteSaveFailed' : 'chat.input.attachImageSaveFailed'));
        }
      }
      if (signal.aborted) {
        picked.forEach(revokePreview);
      } else if (picked.length) {
        mergeAttachments(picked, point);
      }
    } finally {
      if (uploading && !signal.aborted) setPendingPastes(count => count - 1);
    }
  }, [mergeAttachments, revokePreview, t]);

  useEffect(() => {
    const el = chatSenderRef.current as HTMLElement | null;
    if (!el?.addEventListener) return;
    const onPaste = (e: ClipboardEvent) => {
      if (materialOnly) return;
      const files = Array.from(e.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'));
      if (!files.length) {
        for (const item of Array.from(e.clipboardData?.items ?? [])) {
          if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      // 没有图片 → 不拦，纯文字粘贴走默认行为
      if (files.length === 0) return;
      e.preventDefault();
      void addFiles(files, true);
    };
    el.addEventListener('paste', onPaste);
    return () => el.removeEventListener('paste', onPaste);
  }, [materialOnly, addFiles]);

  // 与正文 md_p 共用对话字体和字号。
  // 为什么只能这么做、为什么 CSS 的三条路都不通，见 src/senderTextarea.ts。
  useEffect(() => applySenderTypography(), []);

  // 2026-11-20：URL 高亮镜像层（textarea 文字透明 + 同位镜像染色）。
  // 挂载/重试/清理全在 applySenderHighlight 里，这里只负责装上。
  useEffect(() => applySenderHighlight(), []);

  /* ── A113：输入框右键菜单 ────────────────────────────────────────────
   *
   * 需求「输入框内要支持右键弹窗的完整功能」。之所以必须自己做一份菜单，
   * 而不是靠浏览器原生：那一棵 textarea 在两层 shadow root 里，Chromium 对
   * shadow 内可编辑元素的原生菜单**不总是完整**（打包版实测没有「粘贴」）。
   *
   * 三条边界：
   *  1. **只拦输入框内的右键**。点附件、点权限模式、点别处，一律放行原生菜单
   *     —— 用 composedPath 找 textarea，不靠坐标猜。
   *  2. 菜单项失败要说话。读不到剪贴板 / 没有选中内容时给一行提示，否则用户
   *     只会觉得「点了没反应」，然后反复点。
   *  3. 撤销/重做走 execCommand：浏览器自己维护 undo 栈，自己拼插入逻辑会把
   *     用户的撤销历史打碎。 */
  const [editMenu, setEditMenu] = useState<{ x: number; y: number } | null>(null);
  /** 光标处的 URL（右键时算一次）：有值时菜单多一项「打开链接」 */
  const [caretUrl, setCaretUrl] = useState<string | null>(null);

  useEffect(() => {
    const el = chatSenderRef.current as HTMLElement | null;
    if (!el?.addEventListener) return;
    const onContextMenu = (e: MouseEvent) => {
      const path = e.composedPath();
      const ta = path.find(n => n instanceof HTMLTextAreaElement) as HTMLTextAreaElement | undefined;
      if (!ta) return;
      e.preventDefault();
      setCaretUrl(findUrlAt(ta, ta.selectionStart ?? 0));
      setEditMenu({ x: e.clientX, y: e.clientY });
    };
    el.addEventListener('contextmenu', onContextMenu);
    return () => el.removeEventListener('contextmenu', onContextMenu);
  }, []);

  const openExternal = useCallback((url: string) => {
    const clab = (window as unknown as { clab?: { externalOpen?: (url: string) => Promise<unknown> } }).clab;
    void clab?.externalOpen?.(url);
  }, []);

  const runEdit = useCallback(async (action: Parameters<typeof senderEdit>[0]) => {
    const r = await senderEdit(action, files => addFiles(files, true));
    if (!r.ok && r.note) MessagePlugin.warning(r.note);
  }, [addFiles]);

  const withAttachments = useCallback((text: string) => composeMessage(text, attachments), [attachments]);

  /**
   * 这份清单能不能在这里切（A151）。
   *
   * `selectable: false` 的清单只用来**展示**：不算「必须选模型」，
   * 也不允许把某一条写进会话 —— 写进去也不会生效，那是假控件。
   */
  const canPickModel = models.length > 0 && (modelSource?.selectable ?? true);
  const canPickConfigured = !!configuredModels?.length && (modelSource?.selectable ?? true);

  /**
   * 手动填模型名模式（P3）。
   *
   * 这一类 Agent（gemini / claude / pi / antigravity / kimicli）接受 `--model`
   * 但没有枚举命令，`models` 恒为空。原来的界面会显示「模型由 Agent 决定」——
   * 那是一句假话：应用明明能把模型名传下去，只是不知道有哪些可选。
   * 所以这里多一档：有输入框、能填、填完先标定一次。
   */
  const manualModel = !!modelSource?.manual && !isGroup;

  /**
   * 是否必须选中模型才能发送。
   * 只有当该 Agent 确实提供**可选**模型列表时才成立；自管模型的 Agent
   * （models 为空）与只读清单都不应因为没有 selectedModel 就被禁言。
   * 群聊与独立 CogView 命令无需选择文本模型。
   */
  const media = !isGroup && !materialOnly && mediaAgents ? mediaCommand(withAttachments(inputValue)) : undefined;
  const mediaIssue = media && mediaProblem(media, modelAgentId || 'workbuddy', {
    directOnly: !!assistantAgents || (media.action === 'cogview' && isLoading),
    plan: permissionMode === 'plan',
    externalModel: !!modelSource?.sharedProvider,
  });
  const preferred = media?.action === 'image' || media?.action === 'video' ? media.action : undefined;
  const alternatives = mediaIssue === 'media.unverified' && preferred
    ? mediaAgents?.filter(a => a.status.availability === 'ready' && supportsNativeMedia(a.id, preferred))
      .map(a => a.name).join(' / ') : undefined;
  const mediaHint = mediaIssue ? alternatives ? t('media.alternatives', { agents: alternatives }) : t(mediaIssue)
    : media?.action === 'cogview' ? t('media.cogview')
    : media?.action === 'retrieve' ? t('media.lookupHint')
    : media ? t('media.native', { agent: mediaAgents?.find(a => a.id === modelAgentId)?.name || modelAgentId || 'WorkBuddy' }) : '';
  const modelRequired = !draftControls && !isGroup && canPickModel && media?.action !== 'cogview';
  const modelSelected = Boolean(selectedModel) &&
    (modelSource?.sharedProvider?.automatic !== false || models.some(model => model.modelId === selectedModel)) &&
    !models.some(model => model.modelId === selectedModel && model.enabled === false);
  const sharedModelUnavailable = !isGroup && modelSource?.sharedProvider?.available === false;
  const research = groupControls?.mode === 'research';
  const runningControls = isLoading && (!!onPause || (isGroup && (!!followups || research)));
  const [guiding, setGuiding] = useState(false);
  const submitting = useRef(false);
  const guidanceReady = runningControls && (!!followups || research) && !pausing && !guiding && !sendBlocked && !pendingPastes &&
    (!!inputValue.trim() || attachments.length > 0);
  const modelUnavailable = sharedModelUnavailable || canPickModel && !modelSelected;
  const quick = useComposerActions({
    enabled: !materialOnly, en, group: isGroup, session, value: inputValue, models,
    assistantAgents, permissionMode,
    attachments, maxAttachments: MAX_ATTACHMENTS, busy: !!pendingPastes || guiding || sendBlocked,
    clearAttachments, mergeAttachments, replace: replaceComposerText, openModels: toggleModelPopup,
  });
  const suggestionRunId = skipSuggestion ? undefined : isGroup ? groupSuggestionRunId : session?.messages.at(-1)?.suggestionRunId;
  const [composing, setComposing] = useState(false);
  const composerEmpty = !inputValue && !composing && !quick.visible && !attachments.length && !pendingPastes;
  // The stream may finish before the queue reports that the same run ended.
  // Wait for the snapshot instead of discarding the one-use offer on pause.
  const settling = isLoading || pausing || !!followups?.queue.active;
  const suggestion = usePromptSuggestion(session?.id, settling ? undefined : suggestionRunId,
    selectedModel, !sendBlocked && !agentSwitching && !modelSwitching && !guiding &&
      (isGroup || !modelUnavailable) && !followups?.queue.items.length && !followups?.queue.dispatching, composerEmpty);
  const acceptedRecovery = useRef<{ runId?: string; text: string }>();
  function acceptSuggestion() {
    const input = findSenderTextarea();
    if (!suggestion.text || !input || input.disabled || input.value || inputValue) return;
    acceptedRecovery.current = suggestion.resumePausedMessageId ? { runId: suggestionRunId, text: suggestion.text } : undefined;
    replaceComposerText(0, 0, suggestion.text);
  }

  async function sendGuidance(item: ChatFollowup, continueQueue?: boolean) {
    if (!onGuide || guiding || !followups) return;
    setGuiding(true);
    let accepted = false;
    try {
      await onGuide(item, () => {
        accepted = true;
        void followups.refresh();
        setGuiding(false);
      }, continueQueue);
    } finally {
      if (!accepted) setGuiding(false);
    }
  }

  const handleSend = useCallback((e: any) => {
    if (sendBlocked || sharedModelUnavailable || pendingPastes || pausing || guiding) return;
    if (mediaIssue) {
      MessagePlugin.warning(mediaHint);
      return;
    }
    const content = e?.detail?.value || e?.detail?.message || e?.detail || e?.message || inputValue;
    const text = (typeof content === 'string' && content.trim()) || inputValue.trim();
    // A35：只挂了附件、没写正文时也要能发出去
    const hasSomething = !!text || (!materialOnly && attachments.length > 0);
    if (hasSomething && (runningControls || !modelRequired || modelSelected)) {
      const targets = !materialOnly && mentionedMembers.length
        ? mentionedMembers.map(({ id }) => {
          const choice = replySelections.get(id);
          return { agentId: id, modelId: choice?.modelId, reasoningEffort: choice?.reasoningEffort };
        }) : undefined;
      // Research submits through the page's research queue, including while the stop button is visible.
      if (runningControls && !research) {
        if (!followups || submitting.current) return;
        submitting.current = true;
        setGuiding(true);
        void followups.mutate({ action: 'add', id: uuidv4(), message: withAttachments(text), targets }).then(saved => {
          if (!saved) return;
          clearQueuedDraft?.(inputValue);
          if (attachments.length) setAttachments(previous => previous.filter(file => {
            if (!attachments.includes(file)) return true;
            revokePreview(file);
            return false;
          }));
        }).finally(() => { submitting.current = false; setGuiding(false); });
        return;
      } else {
        const clearSentFiles = () => {
          if (!materialOnly && attachments.length) setAttachments(previous => previous.filter(file => {
            if (!attachments.includes(file)) return true;
            revokePreview(file);
            return false;
          }));
        };
        // Only an explicitly accepted, unchanged suggestion can resume its original task.
        const accepted = acceptedRecovery.current;
        if (onResume && paused && !attachments.length && accepted && text === accepted.text &&
            accepted.runId === suggestionRunId && suggestion.resumePausedMessageId &&
            session?.pausedMessageId === suggestion.resumePausedMessageId) {
          acceptedRecovery.current = undefined;
          onResume(text);
          return;
        }
        if (onSend(materialOnly ? inputValue : withAttachments(text), targets, clearSentFiles) === false) return;
        draftExtras.replySelections = undefined;
        if (replySelections.size) setReplySelections(new Map());
      }
      setMention(undefined);
      if (!materialOnly) setAttachments(prev => {
        for (const a of prev) revokePreview(a);
        return [];
      });
    }
  }, [inputValue, modelSelected, modelRequired, mediaIssue, mediaHint, onSend, attachments, materialOnly, pendingPastes, revokePreview, sendBlocked, sharedModelUnavailable, setAttachments, withAttachments, mentionedMembers, replySelections, draftExtras, pausing, guiding, runningControls, research, followups, clearQueuedDraft,
    onResume, paused, suggestionRunId, suggestion.resumePausedMessageId, session?.pausedMessageId]);

  const handleChange = (e: any) => {
    // Blur may deliver a native change or repeat the last input as focus enters a menu.
    const next = typeof e === 'string' ? e : e?.detail;
    if (typeof next !== 'string' || next === inputValue) return;
    onChange(next);
    const caret = findSenderTextarea()?.selectionStart ?? next.length;
    if (isGroup && !materialOnly) locateMention(next, caret);
    quick.locate(next, caret);
  };

  const currentModeConfig = PERMISSION_MODE_CONFIG[permissionMode];
  const modeGap = permissionSupport && isModeGap(permissionMode, permissionSupport)
    ? permissionMode === 'default' && permissionSupport.externallyManaged
      ? supportLimitation(permissionSupport)
      : t('chat.permissionGap.agent', { mode: t(currentModeConfig.shortKey), reason: supportLimitation(permissionSupport) })
    : null;
  const sendReady = !isLoading && !agentSwitching && !sendBlocked && !sharedModelUnavailable && !guiding && pendingPastes === 0 && (!modelRequired || modelSelected) &&
    (Boolean(inputValue.trim()) || (!materialOnly && attachments.length > 0));
  const showResume = paused && !sendReady;
  const taskActionLabel = isGroup ? (en ? 'Stop this round' : '停止本轮')
    : t(showResume ? 'chat.input.resumeTask' : pausing ? 'chat.input.pausing' : 'chat.input.pauseTask');

  // 只读配置不会写入 selectedModel，按钮和菜单共用 Agent 报告的当前模型。
  const shared = modelSource?.sharedProvider;
  const currentModelId = modelSource?.currentModel || (shared?.available ? shared.model : undefined);
  const displayModelId = modelSource?.selectable === false ? currentModelId : selectedModel;
  const listedModel = findListedModel(models, displayModelId);
  const displayModel = listedModel?.enabled === false ? undefined : listedModel;
  const desktopModel = session?.agentId === 'mimo-desktop';
  const displayModelName = desktopModel ? t('mimo.model') : displayModelId
    ? modelName(displayModelId, shared?.automatic && shared.available ? shared.model : displayModel?.name || configuredModels?.find(m => m.id === displayModelId)?.label)
    : t(manualModel ? 'chat.input.manualModel' : canPickModel || canPickConfigured ? 'chat.input.chooseModel' : 'chat.input.configureModels');
  const modelSettingsNote = desktopModel ? t('mimo.modelHint') : shared ? t(!shared.available ? 'chat.input.sharedModelUnavailable' : !modelSelected && !shared.automatic ? 'chat.input.sharedModelNeeded'
    : shared.automatic ? 'chat.input.sharedModelFallback' : 'chat.input.sharedModelBound', { provider: shared.name })
    : models.length || canPickConfigured || manualModel ? modelSource?.note
    : modelSource?.note || t(modelSource?.loading ? 'chat.input.discoveringModels' : 'chat.input.noDiscoveredModels');

  const quota = !materialOnly && <QuotaHint warningOnly agentId={!isGroup ? modelAgentId
          : !mentionedMembers.length && groupControls?.owner === ASSISTANT_SESSION_ID ? groupControls.assistant?.agentId : undefined}
        model={isGroup ? groupControls?.assistant?.model : displayModelId}
        memberModel={id => replySelections.get(id)?.modelId || groupControls?.models.defaults?.[id]
          || (!mentionedMembers.length && groupControls?.profileModels?.[id])
          || replySelections.get(id)?.displayModel?.modelId}
        targets={!isGroup ? undefined : mentionedMembers.length ? mentionedMembers
          : mentionMembers?.filter(agent => agent.id === groupControls?.owner)}
        members={mentionMembers} />;
  return (
    <div
      className="tc-chat-composer px-4 pb-3 pt-2"
      data-send-ready={sendReady ? '' : undefined}
    >
      {quick.dialog}
      {statusHost === undefined ? quota : statusHost && createPortal(quota, statusHost)}
      {/* A215：内容列宽度与居中规则的唯一来源（.tc-chat-column，见 index.css）。
          流内的「上一轮指令未完成」状态条用的是同一个类，改宽度只改一处。 */}
      <div className="tc-chat-column relative" ref={groupComposer}
        onCompositionStartCapture={() => setComposing(true)}
        onCompositionEndCapture={() => setComposing(false)}
        onKeyDownCapture={event => {
          if ((event.target as Element).closest('[data-queued-guidance]')) return;
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (quick.keyDown(event)) return;
          if (event.key === 'Escape' && mention) {
            event.stopPropagation();
            event.preventDefault();
            setMention(undefined);
            findSenderTextarea()?.focus();
            return;
          }
          if (!event.nativeEvent.composedPath().some(node => node instanceof HTMLTextAreaElement)) return;
          if (suggestion.text && !mention && !event.shiftKey && !event.ctrlKey && !event.metaKey &&
              !event.altKey && (event.key === 'Tab' || event.key === 'ArrowRight' || event.key === 'Escape')) {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === 'Escape') suggestion.dismiss();
            else acceptSuggestion();
            return;
          }
          if (!mention && event.key === 'Enter' && modifierRequiredForSend()) {
            // Keep plain Enter in the textarea. Prevent ChatSender's default send handler.
            event.stopPropagation();
            if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              if (!event.repeat && (sendReady || guidanceReady)) handleSend(event);
            }
            return;
          }
          if (!mention) return;
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
            setMention(undefined);
            return;
          }
          if (!['Enter', 'Tab', 'ArrowDown', 'ArrowUp'].includes(event.key) || event.shiftKey || event.ctrlKey || event.metaKey) return;
          if (event.key === 'Tab' && !mentionChoices.length) { setMention(undefined); return; }
          event.preventDefault();
          event.stopPropagation();
          if (!mentionChoices.length) return;
          if (event.key === 'Enter' || event.key === 'Tab') insertMention(mentionChoices[mentionIndex] ?? mentionChoices[0]);
          else setMentionIndex(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + mentionChoices.length) % mentionChoices.length);
        }}>
        {quick.menu}
        {mention && !materialOnly && <GroupComposerMenu sessionId={session?.id}
          members={mentionChoices} activeIndex={mentionIndex} selected={mentionedMembers} selections={replySelections}
          modelMemberId={mention.modelMemberId} onModel={modelMemberId => {
            setMention({ ...mention, modelMemberId });
            if (!modelMemberId) findSenderTextarea()?.focus();
          }}
          onSelect={insertMention} onDone={() => setMention(undefined)} />}
        <PermissionGapNotice message={permissionGap ?? modeGap} testId="live-permission-gap" />
        <PermissionGapNotice message={pendingPermission} testId="pending-permission" />
        {mediaHint && <div role="status" data-media-route={media?.action}
          className="mb-2 px-2.5 text-caption text-[var(--td-text-color-secondary)]">{mediaHint}</div>}

        {!pendingPastes && pasteNote && (
          <div
            role="status"
            className="mb-2 rounded-lg px-2.5 py-1.5 text-caption"
            style={{
              backgroundColor: 'var(--td-bg-color-secondarycontainer)',
              color: 'var(--td-text-color-secondary)',
            }}
            data-paste-note
          >
            {pasteNote}
          </div>
        )}

        {followups && <ChatFollowupList followups={followups} running={runningControls} group={isGroup}
          paused={paused} guide={onGuide ? (item, resume) => void sendGuidance(item, resume) : undefined}
          disabled={guiding || pausing || (!isGroup && modelUnavailable) || agentSwitching || sendBlocked || (isLoading && !runningControls)} />}

        <div className="tc-composer-dropzone"
          onDragEnterCapture={event => {
            if (materialOnly || !event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            dragDepth.current++;
            setDragging(true);
          }}
          onDragOverCapture={event => {
            if (materialOnly || !event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeaveCapture={() => {
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (!dragDepth.current) setDragging(false);
          }}
          onDropCapture={event => {
            dragDepth.current = 0;
            setDragging(false);
            if (materialOnly || !event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            event.stopPropagation();
            const files = Array.from(event.dataTransfer.files);
            const items = Array.from(event.dataTransfer.items).filter(item => item.kind === 'file');
            const folders = new Set(files.filter((_, i) => items[i]?.webkitGetAsEntry?.()?.isDirectory));
            void addFiles(files, false, folders, { x: event.clientX, y: event.clientY });
            findSenderTextarea()?.focus();
          }}>
        {dragging && <div className="tc-attachment-drop" role="status">
          <span className="tc-drop-icons" aria-hidden="true">
            <FileUp size={19} strokeWidth={1.6} /><ImageIcon size={19} strokeWidth={1.6} />
          </span>
          {t('chat.input.dropFiles')}
        </div>}
        <ChatSender
          ref={chatSenderRef}
          value={inputValue}
          placeholder={suggestion.text ? ' ' : placeholder ?? t('chat.input.placeholder')}
          disabled={agentSwitching || (!runningControls && modelRequired && !modelSelected)}
          sendBtnDisabled={!sendReady && !guidanceReady}
          loading={isLoading && !runningControls}
          autosize={{ minRows: 1, maxRows: 6 }}
          actions={['send']}
          onSend={handleSend}
          onStop={onStop}
          onChange={handleChange}
        >
          {(runningControls || showResume) && <div slot="actions" className="flex shrink-0 items-center gap-1">
            <button type="button" className="tc-btn-brand tc-chat-task-action"
              disabled={showResume ? !onResume || modelUnavailable || agentSwitching || sendBlocked || guiding : pausing}
              title={showResume ? `${t('chat.input.paused')}，${taskActionLabel}` : taskActionLabel}
              aria-label={taskActionLabel}
              {...attachmentButtonAction(() => isGroup ? onStop() : showResume ? onResume?.() : void onPause?.())}>
              {isGroup ? <Square size={11} fill="currentColor" aria-hidden="true" />
                : showResume ? <Play size={16} aria-hidden="true" /> : <Pause size={16} aria-hidden="true" />}
            </button>
          </div>}
          {!materialOnly && (attachments.length > 0 || pendingPastes > 0) && (
            <div slot="inner-header" data-attachments>
              {attachments.length > 0 && <ComposerAttachments files={attachments}
                onRemove={index => removeAttachment(attachments[index].path)} onClear={clearAttachments} />}
              {pendingPastes > 0 && <span className="tc-attachment-saving" role="status" data-paste-note>
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />{t('chat.input.pastePending')}
              </span>}
            </div>
          )}
          {/* 模型选择器和权限模式选择器放在 footer-prefix 插槽 */}
          <div slot="footer-prefix" className="flex flex-wrap items-center gap-2">
            {/* 附件（A35）：放在最左 —— 与 IM 里「+」的位置一致，先选东西再打字 */}
            <div ref={attachBoxRef} className="relative" hidden={materialOnly}>
              <button
                type="button"
                /* 用 pointerdown 而不是 click 打开菜单：ChatSender 的宿主会在
                   pointerdown 上做处理（实测兼容性 mouse 事件被拦掉，slotted
                   按钮收不到 click）。pointerdown 一定先到，用它最稳。 */
                onPointerDown={e => {
                  // 别把焦点从输入框抢走 —— 用户接着还要打字
                  e.preventDefault();
                  const r = e.currentTarget.getBoundingClientRect();
                  setAttachMenu(prev =>
                    prev ? null : { left: r.left, bottom: window.innerHeight - r.top + 6 }
                  );
                }}
                onKeyDown={e => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  const r = e.currentTarget.getBoundingClientRect();
                  setAttachMenu(prev =>
                    prev ? null : { left: r.left, bottom: window.innerHeight - r.top + 6 }
                  );
                }}
                title={t('chat.input.addAttachment')}
                aria-label={t('chat.input.addAttachment')}
                aria-expanded={!!attachMenu}
                aria-haspopup="menu"
                data-attach-toggle
                data-has-attachment={attachments.length ? '1' : '0'}
                /* A75：底色不再写内联 —— 内联 backgroundColor 的优先级高于
                   Tailwind 的 hover:bg-[...]，会把悬停反馈整个压死（这颗按钮
                   实测 hover 完全没有变化）。两态都交给 index.css 里
                   [data-attach-toggle] 那组规则，组件只负责打标记。 */
                className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors"
                style={{
                  color: attachments.length
                    ? 'var(--td-brand-color)'
                    : 'var(--td-text-color-secondary)',
                }}
              >
                <Plus size={18} strokeWidth={1.8} aria-hidden="true" />
              </button>

              {/* 菜单 portal 到 body：留在 ChatSender 的 slot 里点不动
                  （同上，宿主把兼容性 mouse 事件吃掉了），而且浮层本来也
                  不该被输入区的圆角裁切。 */}
              {!materialOnly && attachMenu &&
                createPortal(
                  <div
                    ref={attachMenuRef}
                    role="menu"
                    className="tc-glass fixed z-[60] overflow-hidden rounded-lg py-1 shadow-popup"
                    style={{
                      width: en ? 210 : 204,
                      left: attachMenu.left,
                      bottom: attachMenu.bottom,
                      // A115 续：内联描边会压掉 .tc-glass 的 border-color
                      // （内联优先级高于 class），所以显式走 --tc-glass-border；
                      // 删掉了事会连 1px 的边框宽度都没有。
                      border: '1px solid var(--tc-glass-border)',
                    }}
                    data-attach-menu
                  >
                    <button type="button" role="menuitem" data-attach-kind="image"
                      onClick={() => { setAttachMenu(null); imageInputRef.current?.click(); }}
                      className={MENU_ITEM_SM_CLASS}>
                      <ImageIcon size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
                      {t('chat.input.attachImage')}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-attach-kind="file"
                      onClick={() => {
                        setAttachMenu(null);
                        fileInputRef.current?.click();
                      }}
                      className={MENU_ITEM_SM_CLASS}
                      style={{ color: 'var(--td-text-color-primary)' }}
                    >
                      <FileUp size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
                      {t('chat.input.attachFile')}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-attach-kind="folder"
                      onClick={() => {
                        setAttachMenu(null);
                        dirInputRef.current?.click();
                      }}
                      className={MENU_ITEM_SM_CLASS}
                      style={{ color: 'var(--td-text-color-primary)' }}
                    >
                      <FolderOpen size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
                      {t('chat.input.attachFolder')}
                    </button>
                    <button type="button" role="menuitem" data-composer-commands
                      className={MENU_ITEM_SM_CLASS} style={{ color: 'var(--td-text-color-primary)' }}
                      onClick={() => { setAttachMenu(null); quick.open(); }}>
                      <Command size={14} style={{ color: 'var(--td-text-color-secondary)' }} />
                      {en ? 'Commands' : '快捷操作'}<span className="ml-auto text-secondary">/</span>
                    </button>
                  </div>,
                  document.body
                )}

              <input ref={imageInputRef} type="file" multiple hidden data-attach-input="image"
                accept={Array.from(PASTED_IMAGE_EXTENSIONS.keys()).join(',')}
                onChange={event => {
                  void addFiles(Array.from(event.target.files ?? []));
                  event.target.value = '';
                }} />
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                accept="image/*,video/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.md,.json,.csv,.log,.zip"
                onChange={e => {
                  void addFiles(Array.from(e.target.files ?? []));
                  e.target.value = '';
                }}
                data-attach-input="file"
              />
              <input
                ref={dirInputRef}
                type="file"
                multiple
                hidden
                // webkitdirectory 不在 React 的 input 类型里，只能绕过类型检查；
                // 它是 Chromium 的标准属性，Electron 里可用。
                {...({ webkitdirectory: '' } as Record<string, string>)}
                onChange={e => {
                  addFolder(e.target.files);
                  e.target.value = '';
                }}
                data-attach-input="folder"
              />
            </div>
            {!materialOnly && (
              <>
            <div data-permission-mode-select>
              {/* A141：菜单展开时**收起**这个 tooltip（受控，见 permTipVisible）。
                  两者的出现位置都是「触发器上方」，菜单一展开就被
                  「每次操作都需要确认」整块盖住第四档（实测截图里
                  「全放行」直接看不见）。加 `pointer-events: none` 只能
                  保证点得到，看不见仍然是缺陷。
                  为什么不是干脆删掉 tooltip：它讲的是**当前档位的语义**
                  （菜单行只有图标+短标签，没有说明），菜单收起时仍然有用 ——
                  要的是「两者不同时出现」，不是「删掉一个」。 */}
              <Tooltip
                content={continuation ? <>{t(currentModeConfig.descKey)}<br />{continuation.description}</> : t(currentModeConfig.descKey)}
                placement="top"
                visible={showPermTip}
                onVisibleChange={setPermTipVisible}
              >
                <Select
                  borderless
                  className="clab-chip-select"
                  value={permissionMode}
                  onChange={(value) => onPermissionModeChange(value as PermissionMode)}
                  size="medium"
                  style={{ width: en ? 128 : 112 }}
                  suffixIcon={<ChevronDown size={14} />}
                  popupVisible={openSelect === 'permission'}
                  onPopupVisibleChange={v => setOpenSelect(v ? 'permission' : null)}
                  panelBottomContent={continuation && <div className="px-3 py-2 text-secondary whitespace-normal text-[var(--td-text-color-secondary)]">
                    {continuation.description}
                  </div>}
                  prefixIcon={
                    /* A84（需求）：图标外不要再套一块 `${color}15` 的浅色圆角方块。
                       那块底本来是想「给图标一个容器」，实际效果是图标本体（同色、
                       14px、细描边）和同色低透明度的底糊在一起，越看越脏。
                       去掉底以后图标直接压在输入框底色上。
                       A115：底色没了以后，图标的明度就成了唯一负担 —— 四档现在走
                       --tc-perm-* 中性阶（跟随主题），不再出现深色底上压一颗近黑的锁。 */
                    <span
                      className="flex items-center justify-center w-5 h-5"
                      style={{ color: currentModeConfig.color }}
                    >
                      {currentModeConfig.icon}
                    </span>
                  }
                  popupProps={{
                    overlayClassName: 'clab-choice-popup permission-select-popup',
                    overlayInnerStyle: { width: continuation ? (en ? 252 : 216) : (en ? 190 : 160), padding: '6px 4px' }
                  }}
                >
                  {(Object.keys(PERMISSION_MODE_CONFIG) as PermissionMode[]).map(mode => {
                    const config = PERMISSION_MODE_CONFIG[mode];
                    return (
                      <Select.Option 
                        key={mode} 
                        value={mode} 
                        label={t(config.shortKey)}
                      >
                        <div className="flex items-center gap-2 py-0.5">
                          {/* A84：同 prefixIcon，去掉 `${color}15` 方块，只留图标。
                             A115：颜色走 --tc-perm-* 中性阶（黑白），见上方配置注释 */}
                          <span
                            className="flex items-center justify-center w-5 h-5 shrink-0"
                            style={{ color: config.color }}
                          >
                            {config.icon}
                          </span>
                          <span className="text-body leading-5">{t(config.shortKey)}</span>
                          {continuation?.originalMode === mode && <span className="ml-auto text-secondary text-[var(--td-text-color-secondary)]">
                            {en ? 'Original' : '原会话'}
                          </span>}
                        </div>
                      </Select.Option>
                    );
                  })}
                </Select>
              </Tooltip>
            </div>
            {/* 两个选择器共用剩余空间，窄到放不下时整组换行。不要用未截断的模型名参与外层折行。 */}
            {!isGroup && <div className="flex min-w-0 flex-[1_1_240px] items-center gap-2" data-composer-pickers>
              {agentPicker && <>
                <div data-agent-divider="" className="h-5 w-px shrink-0 rounded-full" style={{ backgroundColor: 'var(--td-component-stroke)' }} />
                {agentPicker}
              </>}
              <div ref={modelChip} data-composer-model
                className={`ml-auto flex min-w-0 items-center rounded-lg text-body ${reasoning ? 'max-w-[min(284px,100%)]' : 'max-w-[min(232px,100%)]'}`}>
                <button type="button" ref={modelTrigger} data-model-trigger aria-haspopup="dialog"
                  aria-expanded={openSelect === 'model' && !openEffort} disabled={agentSwitching || modelSwitching}
                  title={shared?.available ? displayModelName + '（' + shared.name + '）' : displayModelName}
                  onPointerDown={event => { if (event.button === 0) { event.preventDefault(); toggleModelPopup(); } }}
                  onClick={event => { if (event.detail === 0) toggleModelPopup(); }}
                  className="clab-chip flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-body text-[var(--td-text-color-primary)]">
                  {displayModelId && (
                    <ModelAvatar agentId={modelAgentId} id={displayModelId} name={displayModelName} provider={displayModel?.providerName ?? shared?.name} size={17} />
                  )}
                  <span className="min-w-0 truncate">{displayModelName}</span>
                  {!reasoning && <ChevronDown size={14} className="shrink-0 text-[var(--td-text-color-secondary)]" />}
                </button>
                {reasoning && <ModelEffortButton buttonRef={effortTrigger} label={activeEffort?.label}
                  expanded={openSelect === 'model' && openEffort} disabled={agentSwitching || modelSwitching}
                  onToggle={() => toggleModelPopup(true)} />}
              </div>
              {openSelect === 'model' && modelAnchor && (
                <ModelSelectPopup
                  agentId={modelAgentId}
                  reasoningView={openEffort}
                  onReasoningViewChange={setOpenEffort}
                  models={models}
                  value={selectedModel}
                  configuredModels={configuredModels}
                  readonly={!canPickModel && !canPickConfigured && !manualModel}
                  manual={manualModel}
                  note={modelSettingsNote}
                  onRefresh={onRefreshModelList}
                  refreshing={modelSource?.loading}
                  currentId={currentModelId}
                  onSelectUnverified={onSelectUnverified}
                  onSetModelEnabled={onSetModelEnabled}
                  reasoning={reasoning?.levels.length && onReasoningEffortChange ? {
                    ...reasoning,
                    modelName: displayModelName,
                    value: activeEffort?.value ?? '',
                    onChange: onReasoningEffortChange,
                  } : undefined}
                  onChange={modelId => {
                    const next = modelReasoning(modelAgentId, modelId, models, en);
                    if (modelId !== selectedModel && reasoningEffort && !next?.levels.some(level => level.value === reasoningEffort)) {
                      onReasoningEffortChange?.('');
                    }
                    onModelChange(modelId);
                    closeModelPopup();
                  }}
                  onClose={closeModelPopup}
                  onAddModel={() => {
                    closeModelPopup();
                    onAddModel?.();
                  }}
                  anchor={modelAnchor}
                  triggerRef={openEffort ? effortTrigger : modelTrigger}
                />
              )}
            </div>}
              </>
            )}
            {mentionMembers && groupControls && <GroupComposerControls controls={groupControls} members={mentionMembers}
              targets={materialOnly ? [] : mentionedMembers} selections={replySelections} />}
          </div>
        </ChatSender>
        </div>
        {suggestion.text && <PromptSuggestion text={suggestion.text} accept={acceptSuggestion} />}
      </div>

      {/* A113：输入框右键菜单。分组按「改内容 / 搬内容 / 清空」三段 ——
          与系统编辑菜单的顺序一致，用户不用重新学。 */}
      {editMenu && (
        <ContextMenu
          x={editMenu.x}
          y={editMenu.y}
          onClose={() => setEditMenu(null)}
          items={[
            ...(caretUrl
              ? [
                  {
                    key: 'openurl',
                    label: t('chat.edit.openLink'),
                    icon: <ExternalLink size={14} />,
                    onSelect: () => openExternal(caretUrl),
                    divider: true,
                  },
                ]
              : []),
            { key: 'undo', label: t('chat.edit.undo'), icon: <Undo2 size={14} />, onSelect: () => void runEdit('undo') },
            { key: 'redo', label: t('chat.edit.redo'), icon: <Redo2 size={14} />, onSelect: () => void runEdit('redo') },
            { key: 'cut', label: t('chat.edit.cut'), icon: <Scissors size={14} />, onSelect: () => void runEdit('cut'), divider: true },
            { key: 'copy', label: t('chat.edit.copy'), icon: <Copy size={14} />, onSelect: () => void runEdit('copy') },
            { key: 'paste', label: t('chat.edit.paste'), icon: <ClipboardPaste size={14} />, onSelect: () => void runEdit('paste') },
            {
              key: 'selectall',
              label: t('chat.edit.selectAll'),
              icon: <TextCursorInput size={14} />,
              onSelect: () => void runEdit('selectAll'),
              divider: true,
            },
            {
              key: 'clear',
              label: t('chat.edit.clear'),
              icon: <Eraser size={14} />,
              danger: true,
              onSelect: () => void runEdit('clear'),
            },
          ] satisfies ContextMenuItem[]}
        />
      )}

    </div>
  );
}
