import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FeatureDialog } from './FeatureDialog';
import { CalendarClock, Files, IdCard, MoreHorizontal, Search } from 'lucide-react';
import { openConversationTool } from './ConversationNavigator';
import { PanelHeader } from './PanelHeader';
import { ClabAvatar } from './ClabAvatar';
import { StatusDot } from './StatusDot';
import { AgentDetailModal } from './AgentDetailModal';
import { ScheduleManager } from './ScheduleDialog';
import { ImReplyBinding } from './ImReplyBinding';
import { WechatBinding } from './WechatBinding';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE, isAssistantChat } from '../../shared/assistant-session';
import { WorkspaceBadge } from './WorkspaceBadge';
import { MENU_ITEM_CLASS } from './menuItem';
import { agentStatusViewOf, type RegisteredAgent } from '../types';
import { useAgentRemarks } from '../agentRemarks';
import { useTranslation, type MessageKey } from '../i18n';
import { isAutoSessionTitle } from '../../shared/session-title';

/** 状态词仍由 `agentStatusViewOf` 判定，这里只把它的 key 映射到文案表 */
const STATUS_KEY: Record<string, MessageKey> = {
  ready: 'status.ready',
  'needs-auth': 'status.needs-auth',
  'needs-setup': 'status.needs-setup',
  unreachable: 'status.unreachable',
  'not-installed': 'status.not-installed',
  unsupported: 'status.unsupported',
  unknown: 'status.unknown',
  'probe-timeout': 'status.probe-timeout',
  'credential-invalid': 'status.credential-invalid',
  'probe-failed': 'status.probe-failed',
  'needs-key': 'status.needs-key',
  'session-invalid': 'status.session-invalid',
};

interface ChatHeaderProps {
  assistantTools?: ReactNode;
  assistantTopics?: ReactNode;
  detailsAction?: ReactNode;
  agent: RegisteredAgent | undefined;
  authRequired?: boolean;
  hideStatus?: boolean;
  /** 会话已绑定但 Agent 未注册（例如后端已下线该 Agent）时的兜底标题 */
  fallbackTitle: string;
  /** A63：会话的工作目录（undefined = 未指定，Agent 用后端进程目录） */
  cwd?: string;
  /** A63：换工作目录。'' = 清空回默认。不传则栏头不渲染工作区徽标 */
  onCwdChange?: (cwd: string) => void;
  /**
   * N-1：这是不是一条「还没开始」的空壳会话（新建会话页）。
   * true 时顶栏显示「新会话」、不显示 Agent 状态 —— 正文正在让用户选 Agent，
   * 顶栏提前顶着某个人的名字是「预选」的假象。只改显示态，不改选择逻辑。
   */
  isNewChatShell?: boolean;
  /** 单栏（窄屏）模式下返回列表；宽屏不传 */
  onBack?: () => void;
  /** 知识库面板按会话维度开关，必须知道当前会话 */
  sessionId?: string;
  /** 会话标题 */
  sessionTitle?: string;
  onOpenSession: (id: string, messageId?: string) => void;
}

/**
 * 会话头部（一对一）—— 一行紧凑条。
 *
 * ## 从「88px 联系人卡片」压成「52px 一行」
 *
 * 原来这里是 PanelHeader 的标准规格：头像 + 名字 + 在线状态 + 模型按钮 +
 * 详情 + 删除，88px 高。看着像一张名片，但它每天出现几十次，而**聊天区
 * 才是用户真正要看的地方** —— 一道 88px 的横条压在消息列表上面，
 * 窄窗口里能少看好几条消息。
 *
 * 现在的取舍：
 *   - **不显示头像**：头像在消息流里每条都有，头部再放一个大的属于重复；
 *     名字 + 状态点已经说清「在跟谁说话」。
 *   - **模型选择移出头**：输入框底部本来就有模型下拉（ChatInput 的
 *     footer-prefix），头部再放一个同功能按钮是冗余控件。
 *   - 会话管理统一放在会话列表右键菜单，顶栏只保留当前会话的工具。
 *
 * ## 详情是弹窗，不是抽屉
 *
 * 早先点「Agent 详情」会在头部内部展开一块详情区，把消息区整体往下推。
 * 现在改成浮层弹窗（AgentDetailModal）：背后的会话一动不动，点空白即关。
 * 这样头部高度永远是 52px，两栏的分隔线不会跳。
 */
export function ChatHeader({
  agent,
  authRequired = false,
  hideStatus = false,
  fallbackTitle,
  isNewChatShell = false,
  cwd,
  onCwdChange,
  onBack,
  sessionId,
  sessionTitle,
  assistantTools,
  assistantTopics,
  detailsAction,
  onOpenSession,
}: ChatHeaderProps) {
  const { t, locale } = useTranslation();
  const [showDetail, setShowDetail] = useState(false);
  // A224：定时任务管理（⋯ 菜单入口）
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [imOpen, setImOpen] = useState(false);
  const moreRef = useRef<HTMLDetailsElement>(null);
  const remarks = useAgentRemarks();
  const displayName = (agent && remarks[agent.id]) || agent?.name || fallbackTitle;
  const taskTitle = sessionTitle && !isAutoSessionTitle(sessionTitle) && sessionTitle !== agent?.name
    ? sessionTitle
    : displayName;
  const isAssistant = isAssistantChat(sessionId);
  const title = isAssistant ? sessionTitle || ASSISTANT_SESSION_TITLE : isNewChatShell ? t('chat.newSession') : taskTitle;

  const meta = agent ? agentStatusViewOf(authRequired ? {
    kind: agent.kind, apiKeyOnly: agent.apiKeyOnly,
    status: { availability: 'needs-auth' },
  } : agent) : null;
  /** 状态词由 `agentStatusViewOf` 的 key 决定展示语言，判定逻辑不变 */
  const statusText = isAssistant && meta?.labelKey === 'contacts.runtimeReady' && agent?.kind !== 'http'
    ? (locale === 'en' ? 'Client ready' : '客户端就绪')
    : agent && meta ? t((meta.labelKey as MessageKey | undefined) ?? STATUS_KEY[meta.key] ?? 'status.unknown') : t('chat.offline');

  const closeMore = () => {
    if (moreRef.current) moreRef.current.open = false;
  };

  /**
   * details 元素不会自动在点击空白处收起，需要手动补。
   *
   * ⚠️ 必须用 `pointerdown`，不能用 `click`（A118）：输入框
   * `<t-chat-sender>` 是 shadow DOM，它在内部把 mousedown / click 吃掉了
   * （实测点 textarea 时 document 只收到 pointerdown / focusin / pointerup），
   * 用 click 的话「点输入框关不掉菜单」。完整实测见 WorkspaceBadge 的注释。
   */
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const el = moreRef.current;
      if (el?.open && !el.contains(e.target as Node)) {
        el.open = false;
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, []);

  return (
    <PanelHeader
      compact
      // 容器查询的容器挂在「这一行」上（见 kb-ui.css 的 .chat-row）。
      // 会话头部要按**这一行**的可用宽度降级：右侧工作区一展开，窗口宽度
      // 没变但这一行少了 300px，媒体查询量不出来。
      rowClassName={isAssistant ? 'chat-row assistant-chat-row' : 'chat-row'}
      surface="content"
      className="relative"
      onBack={onBack}
      backLabel={t('chat.back')}
      leading={isAssistant ? <ClabAvatar name={title} /> : undefined}
      // 名字允许被截断，但截断后的完整名字要能读回来：
      // h1 自带 truncate，这里再套一层只为挂 title（原生悬停提示）。
      // N-1：空壳会话（新建页）显示「新会话」，不预选 Agent。
      title={assistantTopics ??
        <span className="block truncate" title={title}>
          {title}
        </span>
      }
      badge={!assistantTopics &&
        <>
          {!isNewChatShell && agent && taskTitle !== displayName && (
            <span
              className="tc-chat-header-agent max-w-[8rem] shrink-0 truncate text-secondary"
              style={{ color: 'var(--td-text-color-secondary)' }}
              title={displayName}
            >
              {displayName}
            </span>
          )}
          {/* 在线状态紧贴名字：IM 里「在跟谁说话 / 他能不能回」是同一眼要读到的信息。
              N-1：新建页还没有「在跟谁说话」这个事实，状态一并隐藏 ——
              挂着某个 Agent 的「在线」等于把预选画在头上。 */}
          {!isNewChatShell && !hideStatus && (meta ? (
            <span
              // 状态点是**读数**不是装饰：宽度再紧也不参与压缩，更不能折行 ——
              // 折成「在 / 线」两行时，徽标比名字还占高，52px 的单行头部直接破功。
              data-chat-status
              className="flex shrink-0 items-center gap-1 whitespace-nowrap text-secondary"
              style={{ color: meta.color }}
              title={authRequired ? statusText : agent?.status.message || statusText}
            >
              <StatusDot color={meta.dot} shape={meta.dotShape} size={6} statusLabel={statusText} />
              {statusText}
            </span>
          ) : (
            <span
              data-chat-status
              className="shrink-0 whitespace-nowrap text-secondary"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {t('chat.offline')}
            </span>
          ))}
          {/* A35（反馈）：这里原来还有一个「正在输入…」小徽标，删掉了。
              理由有二：
                1. 它是**假的** —— 这个位置跟的是「对方正在敲键盘」这个 IM 语义，
                   而 Agent 不会先敲再发，请求一发出去就已经在生成；
                2. 它是**多余的** —— 消息流末尾的状态行（正在处理 / 正在思考 /
                   正在调用工具）比这里更准确，还会走进度秒数。两处同时闪，
                   等于同一件事说两遍。 */}
        </>
      }
      actions={
        <>
          {assistantTools}
          {onCwdChange && <WorkspaceBadge cwd={cwd} onChange={onCwdChange} />}
          {detailsAction}
          <details ref={moreRef} className="relative" data-chat-more>
          <summary
            className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-lg bg-transparent transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ color: 'var(--td-text-color-secondary)' }}
            title={t('chat.more')}
            aria-label={t('chat.moreActions')}
          >
            <MoreHorizontal size={16} />
          </summary>

          <div
            className="tc-glass absolute right-0 top-full z-30 mt-1 w-[160px] overflow-hidden rounded-xl py-1 shadow-popup"
            data-chat-more-menu
            /* P2：给浮层哨兵一个识别点。这个菜单是自绘的（不是 TDesign 弹层），
                       不加这个属性，浏览器预览视图会把它盖住 —— 用户看到的是
                       「点了 ⋯ 没反应」。 */
            data-clab-overlay
          >
            <button
              type="button"
              onClick={() => {
                closeMore();
                setShowDetail(true);
              }}
              className={MENU_ITEM_CLASS}
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              <IdCard size={14} />
              {t('chat.agentDetail')}
            </button>
            {sessionId && !isNewChatShell && <>
              <button type="button" className={MENU_ITEM_CLASS} data-find-in-chat
                onClick={() => { closeMore(); openConversationTool(sessionId, 'chat-find'); }}>
                <Search size={14} />{locale === 'en' ? 'Find in chat' : '在会话中查找'}
              </button>
              <button type="button" className={MENU_ITEM_CLASS} data-show-chat-files
                onClick={() => { closeMore(); openConversationTool(sessionId, 'chat-files'); }}>
                <Files size={14} />{locale === 'en' ? 'Chat files' : '会话文件'}
              </button>
            </>}
            {/* A224：定时任务。低频配置，收在「⋯」里与详情同一层；
                有 sessionId 才渲染（新建空壳会话还没落库，没有可挂任务的对象） */}
            {sessionId && (
              <button
                type="button"
                onClick={() => {
                  closeMore();
                  setScheduleOpen(true);
                }}
                className={MENU_ITEM_CLASS}
                style={{ color: 'var(--td-text-color-primary)' }}
                data-chat-schedule
              >
                <CalendarClock size={14} />
                {t('chat.schedule')}
              </button>
            )}
            {sessionId && <button type="button" className={MENU_ITEM_CLASS} onClick={() => {
              closeMore();
              setImOpen(true);
            }}>IM 续办</button>}
          </div>
        </details>
        </>
      }
    >
      {/* 详情改成浮层弹窗：不再往下顶消息区，点空白即关 */}
      <AgentDetailModal open={showDetail} agent={agent} onClose={() => setShowDetail(false)} />

      {/* A224：定时任务管理。入口菜单已挡掉无 sessionId 的场景 */}
      {sessionId && scheduleOpen && (
        <ScheduleManager
          key={sessionId}
          onOpenSession={onOpenSession}
          scope={{ id: sessionId, title: sessionTitle || agent?.name || '', kind: 'direct' }}
          onClose={() => setScheduleOpen(false)}
        />
      )}
      {sessionId && imOpen && <FeatureDialog title="IM 续办" subtitle={sessionTitle} width={440} onClose={() => setImOpen(false)}>
        <div className="clab-feature-body">
          {sessionId === ASSISTANT_SESSION_ID ? <WechatBinding /> : <ImReplyBinding key={sessionId} owner="session" id={sessionId} expanded />}
        </div>
      </FeatureDialog>}
    </PanelHeader>
  );
}
