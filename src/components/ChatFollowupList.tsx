import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CornerDownRight, ChevronDown, Ellipsis, ListEnd, ListOrdered, LoaderCircle, Pause, PencilLine, Play, Trash2 } from 'lucide-react';
import { ContextMenu } from './ContextMenu';
import { ComposerAttachments, composeMessage, queuedContent } from './ComposerAttachments';
import type { ChatFollowup } from '../../shared/chat-followups';
import type { ChatFollowups } from '../hooks/useChatFollowups';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

export function ChatFollowupList({ followups, disabled, running, group, paused, guide }: {
  followups: ChatFollowups;
  disabled: boolean;
  running: boolean;
  group: boolean;
  paused: boolean;
  guide?: (item: ChatFollowup, resume?: boolean) => void;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [edit, setEdit] = useState<ChatFollowup & ReturnType<typeof queuedContent>>();
  const [folded, setFolded] = useState(false);
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLButtonElement; x: number; y: number }>();
  const listId = useId();
  const [saving, setSaving] = useState(false);
  const { queue, mutate } = followups;
  const busy = disabled || saving;
  const compact = !!queue.items.length && !queue.paused && !paused && !folded && !edit;
  const list = useRef<HTMLDivElement>(null);
  const newest = queue.items.at(-1)?.id;
  useLayoutEffect(() => {
    if (compact && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [compact, newest]);
  useEffect(() => {
    if (edit && !queue.items.some(item => item.id === edit.id)) setEdit(undefined);
    if (!queue.items.length) setFolded(false);
    if (menu && (!compact || !queue.items.some(item => item.id === menu.id))) setMenu(undefined);
  }, [queue.items, edit, compact, menu]);
  if (!queue.items.length) return null;
  const pauseReason = {
    manual: en ? 'Queue paused' : '队列已暂停',
    failed: en ? 'Previous turn failed. Queue paused' : '上次执行失败，队列已暂停',
    restart: en ? 'Queue paused after restart' : '重启后队列已暂停',
    changed: en ? 'Session changed. Check before resuming' : '会话设置已变更，请核对后继续',
    stopped: en ? 'Task stopped. Queue paused' : '任务已中止，队列已暂停',
  };
  const status = paused ? en ? 'Resume the task first' : '请先继续当前任务'
    : queue.paused ? pauseReason[queue.paused] : en ? 'Send in order after this turn' : '本轮结束后按顺序发送';
  const queueLabel = (en ? 'Queued ' : '待发送 ') + queue.items.length;
  const pauseLabel = queue.paused ? en ? 'Resume queue' : '继续队列' : en ? 'Pause queue' : '暂停队列';
  const guideLabel = t(running || paused ? 'chat.input.guide' : 'chat.input.sendGuidance');
  const guideHint = running ? t('chat.input.guideHint') : guideLabel;
  const moreLabel = en ? 'More queued message actions' : '更多待发送操作';
  const pauseButton = <button type="button" className="tc-queue-action" disabled={busy || (paused && !!queue.paused)}
    aria-label={pauseLabel} title={pauseLabel} onClick={() => {
      if (queue.paused && !running && !group) guide?.(queue.items[0], true);
      else void mutate({ action: queue.paused ? 'resume' : 'pause' });
    }}>
    {queue.paused ? <Play size={14} /> : <Pause size={14} />}
    <span>{pauseLabel}</span>
  </button>;
  const editLabel = en ? 'Edit queued message' : '编辑待发送消息';
  async function save() {
    if (!edit || busy || queue.dispatching === edit.id) return;
    const message = composeMessage(edit.text.trim(), edit.files);
    if (!message) return;
    setSaving(true);
    try {
      if (await mutate({ action: 'edit', id: edit.id, version: edit.version, message })) setEdit(undefined);
    } finally {
      setSaving(false);
    }
  }
  return <section data-queued-guidance className="tc-send-queue" data-compact={compact || undefined} data-paused={!!queue.paused || paused || undefined}>
    {!compact && <header>
      <button type="button" className="tc-queue-toggle" aria-expanded={!folded} aria-controls={listId}
        title={status} aria-label={queueLabel} onClick={() => setFolded(!folded)}>
        <ListOrdered size={16} aria-hidden="true" />
        <span role="status">{queueLabel}</span>
        <ChevronDown size={14} className="tc-queue-chevron" aria-hidden="true" />
      </button>
      <span className="tc-queue-status" role="status">{status}</span>
      {pauseButton}
    </header>}
    <div ref={list} id={listId} hidden={folded} className="tc-queue-items" onScroll={() => menu && setMenu(undefined)}>
      {queue.items.map((item, index) => {
        const sending = queue.dispatching === item.id;
        const current = edit?.id === item.id ? edit : undefined;
        const { text, files } = current ?? queuedContent(item.message);
        const beginEdit = () => setEdit({ ...item, text, files });
        return <div key={item.id} data-queue-id={item.id} className="tc-queue-row" aria-busy={sending}>
          {compact ? <button type="button" className="tc-queue-toggle" aria-expanded
            aria-label={en ? `Collapse queue, message ${index + 1} of ${queue.items.length}` : `收起队列，${queueLabel} 条，第 ${index + 1} 条`}
            title={status} aria-controls={listId} onClick={() => setFolded(true)}>
            {sending ? <LoaderCircle size={14} className="animate-spin" /> : (
              <ListEnd size={14} strokeWidth={1.75} className="-scale-x-100" aria-hidden="true" />
            )}
          </button> : <span className="tc-queue-index">{sending ? <LoaderCircle size={13} className="animate-spin" /> : index + 1}</span>}
          {current ? <form onSubmit={event => { event.preventDefault(); void save(); }}
            onKeyDown={event => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && !saving) setEdit(undefined);
            }}>
            {!!files.length && <ComposerAttachments files={files} onRemove={at => {
              if (!saving) setEdit({ ...current, files: files.filter((_, i) => i !== at) });
            }} />}
            <textarea autoFocus rows={2} className="tc-input" disabled={saving || sending}
              aria-label={editLabel} value={text}
              onChange={event => setEdit({ ...current, text: event.currentTarget.value })} />
            <div className="flex justify-end gap-2">
              <CompactButton variant="text" disabled={saving} onClick={() => setEdit(undefined)}>{en ? 'Cancel' : '取消'}</CompactButton>
              <CompactButton type="submit" disabled={busy || sending || (!text.trim() && !files.length)}>{en ? 'Save' : '保存'}</CompactButton>
            </div>
          </form> : <>
            <div className="tc-queue-content">
              {!!files.length && <ComposerAttachments files={files} compact />}
              {!!text && <span className="tc-queue-message" title={text}>{text}</span>}
            </div>
            <div className="tc-queue-controls">
              {guide && <button type="button" className="tc-queue-action tc-queue-guide" disabled={busy || sending || !!edit}
                title={guideHint} aria-label={guideLabel} onClick={() => guide(item)}>
                <CornerDownRight size={14} aria-hidden="true" />{guideLabel}
              </button>}
              {!compact && <button type="button" className="tc-icon-btn size-8" disabled={saving || sending || !!edit}
                title={editLabel} aria-label={editLabel} onClick={beginEdit}>
                <PencilLine size={14} aria-hidden="true" />
              </button>}
              <button type="button" className="tc-icon-btn size-8" disabled={saving || sending}
                title={t('chat.input.removeGuidance')} aria-label={t('chat.input.removeGuidance')}
                onClick={() => void mutate({ action: 'remove', ...item })}>
                <Trash2 size={14} aria-hidden="true" />
              </button>
              {compact && <button type="button" className="tc-icon-btn size-8" title={moreLabel} aria-label={moreLabel}
                aria-haspopup="menu" aria-expanded={menu?.id === item.id} disabled={sending}
                onClick={event => {
                  const anchor = event.currentTarget;
                  const { right, bottom } = anchor.getBoundingClientRect();
                  setMenu(menu?.id === item.id ? undefined : { id: item.id, anchor, x: right, y: bottom + 4 });
                }}><Ellipsis size={15} aria-hidden="true" /></button>}
              {compact && menu?.id === item.id && <ContextMenu anchor={menu.anchor} x={menu.x} y={menu.y}
                align="end" label={moreLabel} onClose={() => setMenu(undefined)} items={[
                  { key: 'edit', icon: <PencilLine size={15} />, label: editLabel, disabled: sending, onSelect: beginEdit },
                  { key: 'pause', icon: <Pause size={15} />, label: pauseLabel, disabled: busy || sending,
                    onSelect: () => void mutate({ action: 'pause' }) },
                ]} />}
            </div>
          </>}
        </div>;
      })}
    </div>
  </section>;
}
