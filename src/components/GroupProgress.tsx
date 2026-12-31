import { useId, useState, type ReactNode } from 'react';
import { ChevronRight, ListTree } from 'lucide-react';
import type { GroupProgressState } from '../hooks/useGroupChat';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import { AssistantHandoffButton } from './AssistantHandoff';
import { api } from '../api';
import './group-work-settings.css';

const muted = 'text-secondary text-[var(--td-text-color-secondary)]';

export interface ProgressProps {
  sessionId: string;
  progress: GroupProgressState;
  inline: boolean;
  onStop: () => void;
  member: (step: GroupProgressState['steps'][number], status: string, action?: ReactNode) => ReactNode;
  children?: ReactNode;
}

export function GroupProgress({ sessionId, progress, inline, onStop, member, children }: ProgressProps) {
  const { locale, t } = useTranslation();
  const [open, setOpen] = useState(inline && progress.steps.length > 0);
  const listId = useId();
  const zh = locale === 'zh';
  const [direction,setDirection] = useState('');
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState('');
  const [stopping,setStopping] = useState<string[]>([]);
  async function adjust(taskId?: string) {
    if (busy || (!taskId && !direction.trim())) return;
    setBusy(true);
    setFeedback('');
    try {
      const command = taskId ? {action:'stop',taskId} : {action:'steer',text:direction.trim()};
      const res = await api.post('/api/group-chat/adjust', {
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({sessionId,roundId:progress.roundId,...command}),
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error || (zh ? '调整失败' : 'Unable to adjust'));
      if (taskId) setStopping(ids=>[...ids,taskId]);
      else {
        setDirection('');
        setFeedback(zh ? '已收到，后续步骤将按补充要求执行。' : 'Updated for the next steps.');
      }
    } catch (error) { setFeedback((error as Error).message); }
    finally { setBusy(false); }
  }
  const label = zh ? {
    title: '协作进度', waiting: '等待中', running: '进行中', done: '已完成', partial: '部分完成', failed: '失败',
    stopped: '已停止', pending: '待人工复核', interrupted: '状态待确认', stop: '停止本轮',
    summary: '刷新后仅保留进度统计，具体结果请查看会话消息。',
    uncertain: '连接已中断，未确认本轮结果。请查看最新会话消息。',
  } : {
    title: 'Team progress', waiting: 'Waiting', running: 'Running', done: 'Completed', partial: 'Partial', failed: 'Failed',
    stopped: 'Stopped', pending: 'Human review required', interrupted: 'Unconfirmed', stop: 'Stop round',
    summary: 'Only counts are retained on reload. See the conversation for results.',
    uncertain: 'The connection ended before the outcome was confirmed. Check the latest messages.',
  };
  const { steps, status, total, completed, mode } = progress;
  const result = label[status] + ' ' + completed + '/' + total;
  const title = mode === '分工完成' ? (zh ? '任务分工' : 'Assignments') : mode || label.title;
  return <section data-group-progress="" data-progress-status={status} aria-label={label.title}
    className="tc-round-thread tc-chat-column">
    <div className="flex min-w-0 items-center gap-1">
      <button type="button" aria-expanded={open} aria-controls={listId} className="group-setting-row min-w-0"
        aria-label={label.title + ' ' + title + ' ' + result} onClick={() => setOpen(value => !value)}>
        <ListTree size={16} aria-hidden="true" />
        <span className="font-medium" title={title}>{title}</span>
        <b className={status === 'done' ? 'sr-only' : muted + ' shrink-0 font-normal tabular-nums'} role="status">{result}</b>
        <ChevronRight className="group-setting-chevron" size={14} aria-hidden="true" />
      </button>
      {status === 'running' && <CompactButton variant="outline" className="ml-auto shrink-0" data-group-progress-stop
        onClick={onStop}>{label.stop}</CompactButton>}
      {['failed', 'partial', 'pending', 'interrupted'].includes(status) &&
        <AssistantHandoffButton kind="group" items={[
          [sessionId, progress.roundId, title, result].join('  '),
          ...steps.filter(s => !s.superseded && (s.status === 'failed' || s.status === 'pending'))
            .map(s => [s.name, label[s.status], s.detail, s.task].filter(Boolean).join('  ')),
        ]} />}
    </div>
    <div id={listId} hidden={!open} className="tc-round-details">
      {(status === 'interrupted' || !steps.length) && <p className={muted}>
        {status === 'interrupted' ? label.uncertain : label.summary}
      </p>}
      {steps.length > 0 && <ol className="tc-round-members">
        {steps.map(step => {
          const unknown = status === 'interrupted' && (step.status === 'running' || step.status === 'waiting');
          return <li key={step.taskId} data-progress-step={unknown ? 'interrupted' : step.status}>
            {member(step, unknown ? label.interrupted : label[step.status],
              status === 'running' && step.canCancel &&
              <CompactButton variant="text" theme="default" data-stop-step={step.taskId}
                disabled={busy || stopping.includes(step.taskId)} onClick={()=>void adjust(step.taskId)}>
                {stopping.includes(step.taskId) ? (zh ? '正在停止' : 'Stopping') : (zh ? '停止此项' : 'Stop task')}
              </CompactButton>)}
          </li>;
        })}
      </ol>}
      {status === 'running' && steps.some(s=>s.canSteer) &&
        <div className="flex min-w-0 items-center gap-2 py-1" data-group-adjust="">
          <input className="min-w-0 flex-1 rounded-md bg-[var(--td-bg-color-secondarycontainer)] px-3 py-1.5 text-sm"
            aria-label={zh ? '引导内容' : 'Steering instructions'} maxLength={1500} disabled={busy}
            value={direction} onChange={e=>setDirection(e.target.value)}
            placeholder={zh ? '补充要求，调整接下来的工作…' : 'Refine the next steps…'}
            onKeyDown={event=>{
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                void adjust();
              }
            }} />
          <CompactButton variant="outline" disabled={busy || !direction.trim()} onClick={()=>void adjust()}>
            {t('chat.input.guide')}
          </CompactButton>
        </div>}
      {feedback && status === 'running' && <p className={muted} role="status">{feedback}</p>}
      {children}
    </div>
  </section>;
}
