import type { ReactNode, Ref } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { Copy, Forward, GitBranch, Image as ImageIcon, PencilLine, Repeat2, Share2 } from 'lucide-react';
import { useTranslation } from '../i18n';
import type { RegisteredAgent } from '../types';
import type { UserProfile } from '../userProfile';
import { AVATAR_SIZE } from '../avatarStyle';
import { AgentAvatar } from './AgentAvatar';
import { ClabAvatar } from './ClabAvatar';
import { UserAvatar } from './UserAvatar';

// 只负责会话呈现。历史记录保留自己的正文解析、文件来源和分页，操作按能力传入。
type RowProps = { id: string; rowRef?: Ref<HTMLDivElement>; children?: ReactNode };

export function UserMessageRow({ id, rowRef, profile, text, timestamp, sentAt, attachments, clientSource, children, onEdit, onForward, extraAction }: RowProps & {
  extraAction?: ReactNode;
  clientSource?: string;
  profile: UserProfile; text: string; timestamp?: Date; sentAt?: number; attachments?: ReactNode;
  onEdit?: () => void; onForward?: () => void;
}) {
  const { locale } = useTranslation();
  return (
    <div id={'msg-' + id} data-message-id={id} ref={rowRef}
      className={(sentAt ? '' : 'tc-msg-enter ') + 'flex flex-row-reverse gap-3'}>
      <UserAvatar nickname={profile.nickname} avatar={profile.avatar} image={profile.avatarImage} className="self-start" />
      <div className="tc-user-msg ml-auto flex min-w-0 max-w-[80%] flex-col items-end gap-1">
        {clientSource && <span data-client-source={clientSource} className="text-caption text-[var(--td-text-color-secondary)]">
          {locale === 'en' ? 'Sent via ' : '由 '}{clientSource}{locale === 'en' ? '' : ' 发送'}
        </span>}
        {attachments}
        {children && <div className="tc-bubble-user min-w-0 max-w-full whitespace-pre-wrap break-words px-4 py-3">{children}</div>}
        {(text || onEdit || onForward || extraAction) && <UserMessageActions text={text} timestamp={timestamp}
          onEdit={onEdit} onForward={onForward} extraAction={extraAction} />}
      </div>
    </div>
  );
}

export function AssistantMessageRow({ id, rowRef, agent, agentId, fallbackName, assistantName, modelName,
  msgIsImage, onShowAgentDetail, hideHeader, report, receipt, children }: RowProps & {
  agent?: RegisteredAgent; agentId?: string; fallbackName?: string; assistantName?: string; modelName?: string;
  msgIsImage?: boolean; onShowAgentDetail?: (id: string) => void; hideHeader?: boolean; report?: ReactNode; receipt?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div id={'msg-' + id} data-message-id={id} ref={rowRef} data-research-report={report ? true : undefined}
      className="tc-msg-enter tc-msg-assistant flex min-w-0 max-w-full flex-col gap-2">
      {report}
      {!hideHeader && (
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
                const id = agentId || agent?.id;
                if (onShowAgentDetail && id) onShowAgentDetail(id);
              }}
              disabled={!onShowAgentDetail}
              title={agent ? t('chat.msg.agentDetailTitle', { name: agent.name }) : undefined}
              aria-label={agent ? t('chat.msg.agentDetailAria', { name: agent.name }) : undefined}
              data-agent-avatar={agentId || agent?.id || undefined}
              data-group-mention-avatar={agentId || agent?.id || undefined}
              className="shrink-0 rounded-[var(--tc-avatar-radius)] disabled:cursor-default"
            >
              {assistantName ? (
                <ClabAvatar name={assistantName} />
              ) : (
                <AgentAvatar
                  id={agentId || agent?.id || 'assistant'}
                  name={agent?.name || fallbackName || 'Agent'}
                  icon={agent?.icon}
                  src={agent?.logoUrl}
                  color={agent?.color}
                  showStatus={false}
                />
              )}
            </button>
          )}
          <span
            className="min-w-0 truncate text-secondary font-medium"
            style={{ color: 'var(--td-text-color-secondary)' }}
            data-msg-agent={agent?.id || undefined}
          >
            {msgIsImage ? t('chat.msg.imageGeneration') : assistantName || agent?.name || fallbackName || 'Agent'}
          </span>
          {!msgIsImage && modelName && (
            <span
              className="shrink-0 text-secondary"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {modelName}
            </span>
          )}
        </div>
      )}
      {receipt}
      <div className="flex min-w-0 max-w-full flex-col gap-1">{children}</div>
    </div>
  );
}

export function AssistantMessageActions({ timestamp, actions, children }: {
  timestamp?: Date; actions?: MessageActionsProps; children?: ReactNode;
}) {
  const time = formatMessageTimestamp(timestamp);
  return (
    <div className="tc-actions tc-actions-assistant mt-0.5 flex items-center gap-0.5">
      {actions && <MessageActions {...actions} />}
      {children}
      {time && <span className="tc-msg-time" data-msg-time title={time}>
        <span className="tc-msg-date">{time.slice(0, -5)}</span>{time.slice(-5)}
      </span>}
    </div>
  );
}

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

// 悬停或键盘聚焦时显示。编辑只在调用方允许替换该轮时出现。
function UserMessageActions({
  text,
  timestamp,
  onEdit,
  onForward,
  extraAction,
}: {
  extraAction?: ReactNode;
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
      {extraAction}
    </div>
  );
}
