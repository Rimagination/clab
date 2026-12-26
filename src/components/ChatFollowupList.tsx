import { useState } from 'react';
import { PencilLine } from 'lucide-react';
import type { ChatFollowup } from '../../shared/chat-followups';
import type { ChatFollowups } from '../hooks/useChatFollowups';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

export function ChatFollowupList({ followups, disabled, pauseControls, paused, guide }: {
  followups: ChatFollowups;
  disabled: boolean;
  pauseControls: boolean;
  paused: boolean;
  guide: (item: ChatFollowup, resume?: boolean) => void;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [edit, setEdit] = useState<ChatFollowup>();
  const [saving, setSaving] = useState(false);
  const { queue, mutate } = followups;
  const busy = disabled || saving;
  if (!queue.items.length) return null;
  const pauseReason = {
    manual: en ? 'Queue paused' : '队列已暂停',
    failed: en ? 'Previous turn failed. Queue paused' : '上次执行失败，队列已暂停',
    restart: en ? 'Queue paused after restart' : '重启后队列已暂停',
    changed: en ? 'Session changed. Check before resuming' : '会话设置已变更，请核对后继续',
    stopped: en ? 'Task stopped. Queue paused' : '任务已中止，队列已暂停',
  };
  async function save(item: ChatFollowup) {
    setSaving(true);
    if (await mutate({ action: 'edit', ...item })) setEdit(undefined);
    setSaving(false);
  }
  return <section data-queued-guidance className="mb-2 rounded-lg border border-[var(--tc-edge)] px-3 py-1 text-caption">
    <div className="flex min-h-8 items-center gap-2">
      <span role="status" className="min-w-0 flex-1 text-[var(--td-text-color-secondary)]">
        {paused ? en ? 'Resume the task first' : '请先继续当前任务' : queue.paused ? pauseReason[queue.paused]
          : en ? 'Send in order after this turn' : '本轮结束后按顺序发送'}（{queue.items.length}）
      </span>
      <CompactButton variant="text" disabled={busy || (paused && !!queue.paused)}
        onClick={() => {
          // An incomplete CLI turn may require confirmation. Use the normal composer
          // to start the first item, then release the rest only after acceptance.
          if (queue.paused && !pauseControls) guide(queue.items[0], true);
          else void mutate({ action: queue.paused ? 'resume' : 'pause' });
        }}>
        {queue.paused ? en ? 'Resume queue' : '继续队列' : en ? 'Pause queue' : '暂停队列'}
      </CompactButton>
    </div>
    <div className="max-h-[min(30vh,224px)] overflow-y-auto">
      {queue.items.map((item, index) => edit?.id === item.id
        ? <form key={item.id} className="py-1" onSubmit={event => { event.preventDefault(); void save(edit); }}>
            <textarea autoFocus rows={3} className="tc-input h-auto w-full resize-y px-2 py-1 text-body"
              aria-label={en ? 'Edit queued message' : '编辑待发送消息'} value={edit.message}
              onChange={event => setEdit({ ...edit, message: event.currentTarget.value })} />
            <div className="flex justify-end gap-2">
              <CompactButton variant="text" onClick={() => setEdit(undefined)}>{en ? 'Cancel' : '取消'}</CompactButton>
              <CompactButton type="submit" disabled={busy || !edit.message.trim()}>{en ? 'Save' : '保存'}</CompactButton>
            </div>
          </form>
        : <div key={item.id} data-queue-id={item.id} className="flex min-w-0 items-center gap-1 py-0.5">
            <span className="text-[var(--td-text-color-secondary)]">{index + 1}</span>
            <span className="min-w-0 flex-1 truncate" title={item.message}>{item.message}</span>
            <button type="button" className="tc-icon-btn size-8 shrink-0" disabled={saving || queue.dispatching === item.id}
              title={en ? 'Edit queued message' : '编辑待发送消息'} aria-label={en ? 'Edit queued message' : '编辑待发送消息'}
              onClick={() => setEdit(item)}><PencilLine size={14} aria-hidden="true" /></button>
            <CompactButton variant="text" disabled={saving || queue.dispatching === item.id}
              aria-label={t('chat.input.removeGuidance')} onClick={() => void mutate({ action: 'remove', ...item })}>
              {en ? 'Remove' : '移除'}
            </CompactButton>
            <CompactButton variant="outline" disabled={busy || queue.dispatching === item.id}
              title={pauseControls || paused ? t('chat.input.guideHint') : undefined} onClick={() => guide(item)}>
              {t(pauseControls || paused ? 'chat.input.guide' : 'chat.input.sendGuidance')}
            </CompactButton>
          </div>)}
    </div>
  </section>;
}
