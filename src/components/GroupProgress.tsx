import { useId, useState } from 'react';
import { CheckCircle2, ChevronRight, CircleDashed, CircleStop, CircleX, ClipboardCheck, ListTree, LoaderCircle } from 'lucide-react';
import type { GroupProgressState } from '../hooks/useGroupChat';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import './group-work-settings.css';

const icons = { waiting: CircleDashed, running: LoaderCircle, done: CheckCircle2, failed: CircleX, stopped: CircleStop, pending: ClipboardCheck };
const muted = 'text-secondary text-[var(--td-text-color-secondary)]';

export function GroupProgress({ progress, onStop }: { progress?: GroupProgressState; onStop: () => void }) {
  if (!progress) return null;
  return <ProgressRow key={progress.roundId} progress={progress} onStop={onStop} />;
}

function ProgressRow({ progress, onStop }: { progress: GroupProgressState; onStop: () => void }) {
  const { locale } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const zh = locale === 'zh';
  const label = zh ? {
    title: '协作进度', waiting: '等待中', running: '进行中', done: '已完成', failed: '失败',
    stopped: '已停止', pending: '待人工复核', interrupted: '状态待确认', stop: '停止本轮', member: '成员', task: '协作任务',
    summary: '刷新后仅保留进度统计，具体结果请查看会话消息。',
    uncertain: '连接已中断，未确认本轮结果。请查看最新会话消息。',
  } : {
    title: 'Team progress', waiting: 'Waiting', running: 'Running', done: 'Completed', failed: 'Failed',
    stopped: 'Stopped', pending: 'Human review required', interrupted: 'Unconfirmed', stop: 'Stop round', member: 'Member', task: 'Task',
    summary: 'Only counts are retained on reload. See the conversation for results.',
    uncertain: 'The connection ended before the outcome was confirmed. Check the latest messages.',
  };
  const { steps, status, total, completed, members, mode } = progress;
  const memberCount = zh ? members + ' 位成员' : members + (members === 1 ? ' member' : ' members');
  const result = label[status] + ' ' + completed + '/' + total;
  const title = mode || label.title;
  return <section data-group-progress="" data-progress-status={status} aria-label={label.title}
    className="mx-auto mt-2 w-full max-w-[800px] border-t border-[var(--tc-divider)] pt-1">
    <div className="flex min-w-0 items-center gap-1">
      <button type="button" aria-expanded={open} aria-controls={listId} className="group-setting-row min-w-0 flex-1"
        aria-label={label.title + ' ' + title + ' ' + result} onClick={() => setOpen(value => !value)}>
        <ListTree size={16} aria-hidden="true" />
        <span className="font-medium" title={title}>{title}</span>
        <b className={muted + ' shrink-0 font-normal tabular-nums'} role="status">{result}</b>
        <ChevronRight className="group-setting-chevron" size={14} aria-hidden="true" />
      </button>
      {status === 'running' && <CompactButton variant="outline" className="shrink-0" data-group-progress-stop
        onClick={onStop}>{label.stop}</CompactButton>}
    </div>
    <div id={listId} hidden={!open} className="max-h-[min(36dvh,320px)] overflow-y-auto px-2 pb-2 [overflow-wrap:anywhere]">
      <p className={muted + ' py-1.5'}>{memberCount} / {zh ? '已完成 ' + completed + ' 项，共 ' + total + ' 项' :
        completed + ' of ' + total + ' tasks completed'}</p>
      {(status === 'interrupted' || !steps.length) && <p className={muted}>
        {status === 'interrupted' ? label.uncertain : label.summary}
      </p>}
      {steps.length > 0 && <ol className="space-y-2 pt-1">
        {steps.map(step => {
          const Icon = icons[step.status];
          const unknown = status === 'interrupted' && (step.status === 'running' || step.status === 'waiting');
          const color = step.status === 'failed' ? 'text-[var(--td-error-color)]' :
            step.status === 'pending' ? 'text-[var(--td-warning-color)]' :
            step.status === 'done' ? 'text-[var(--td-success-color)]' : 'text-[var(--td-text-color-secondary)]';
          return <li key={step.taskId} className="flex items-start gap-2 text-body" data-progress-step={unknown ? 'interrupted' : step.status}>
            <Icon size={14} aria-hidden="true" className={'mt-0.5 shrink-0 ' + color +
              (step.status === 'running' && !unknown ? ' motion-safe:animate-spin' : '')} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <strong className="font-medium">{step.name || label.member}</strong>
                <span>{step.task || label.task}</span>
                <span className={'ml-auto text-secondary ' + color}>{unknown ? label.interrupted : label[step.status]}</span>
              </div>
              {step.detail && step.detail !== step.task && <p className={muted + ' mt-0.5'}>{step.detail}</p>}
            </div>
          </li>;
        })}
      </ol>}
    </div>
  </section>;
}
