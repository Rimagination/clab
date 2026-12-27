import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import type { TeamRecoveryView } from '../../shared/team-recovery';
import { CompactButton } from './CompactButton';

export function TeamRecoveryNotice({ sessionId, latest, onResume }: {
  sessionId: string;
  latest?: string;
  onResume: (choice: { ticket: string; confirm: boolean }) => Promise<void>;
}) {
  const { locale } = useTranslation();
  const zh = locale === 'zh';
  const [view, setView] = useState<TeamRecoveryView | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const response = await api.get('/api/group-chat/recovery?sessionId=' + encodeURIComponent(sessionId),
        {signal:controller.signal, cache:'no-store'}).catch(() => undefined);
      if (controller.signal.aborted || !response?.ok) return;
      if (response.status === 202) {
        timer = setTimeout(load, 2500);
        return;
      }
      const saved = await response.json().catch(() => null);
      if (!controller.signal.aborted) setView(saved);
    }
    setView(null);
    setChecking(false);
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, latest]);
  if (!view) return null;
  const { completed, total, awaitingReview, uncertain, ticket, issue } = view;
  return <div className="tc-chat-column py-2 text-caption text-[var(--td-text-color-secondary)]" data-team-recovery>
    <div className="flex flex-wrap items-center gap-2" role="status">
      <RotateCcw size={14} aria-hidden="true" />
      <span>{zh ? `上次分工已完成 ${completed}/${total} 项` : `${completed}/${total} tasks completed`}</span>
      {awaitingReview > 0 && <span>{zh ? `${awaitingReview} 项已交付待核对` : `${awaitingReview} ready for review`}</span>}
      {issue ? <span>{issue}</span> : !checking &&
        <CompactButton variant="outline" onClick={() => uncertain.length ? setChecking(true) : void onResume({ticket,confirm:false})}>
          {zh ? '从断点继续' : 'Resume tasks'}
        </CompactButton>}
      <CompactButton variant="text" onClick={() => setView(null)}>{zh ? '暂不处理' : 'Later'}</CompactButton>
    </div>
    {checking && <div className="mt-2 grid gap-1">
      <p>{zh ? '以下任务可能已改动文件或执行外部操作，请核对后再重试。' :
        'Check for changes to files or external actions before retrying these tasks.'}</p>
      {uncertain.map((text,i) => <p key={i} className="break-words">{text}</p>)}
      <div className="flex gap-2">
        <CompactButton variant="outline" onClick={() => void onResume({ticket,confirm:true})}>
          {zh ? '已核对，继续未完成任务' : 'Checked, resume unfinished tasks'}
        </CompactButton>
        <CompactButton variant="text" onClick={() => setChecking(false)}>{zh ? '取消' : 'Cancel'}</CompactButton>
      </div>
    </div>}
  </div>;
}
