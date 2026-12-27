import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from '../i18n';
import type { UnreadReply } from '../hooks/useBackgroundTasks';
import type { Session } from '../types';
import { ClabAvatar } from './ClabAvatar';
import { CompactButton } from './CompactButton';
import type { useWorkInbox } from './WorkInbox';

interface Props {
  sessions: Session[];
  running: string[];
  unread: Map<string, UnreadReply>;
  inbox: ReturnType<typeof useWorkInbox>;
  guests: number;
  onInbox: () => void;
  onSession: (id: string) => void;
}

interface Absence {
  since: number;
  finished: Set<string>;
  pending: Set<string>;
  guests: number;
}

export function ReturnBrief(props: Props) {
  const en = useTranslation().locale === 'en';
  const latest = useRef(props);
  latest.current = props;
  const [brief, setBrief] = useState<{ done: number; replies: number; target?: string; pending: boolean }>();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    let away: Absence | undefined;
    let timer: number | undefined;
    const leave = () => {
      if (away) return;
      window.clearTimeout(timer);
      setBrief(undefined);
      setHovered(false);
      setFocused(false);
      const { inbox, guests } = latest.current;
      away = { since: Date.now(), finished: new Set(), guests, pending: new Set(inbox.pending.map(item => item.id)) };
    };
    const finish = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (id) away?.finished.add(id);
    };
    const back = () => {
      if (document.hidden || !away) return;
      const visit = away;
      away = undefined;
      const until = Date.now();
      if (until - visit.since < 60_000) return;
      // Give the sidebar and inbox focus refreshes time to settle. A run
      // disappearing from the active list is never proof of completion.
      timer = window.setTimeout(() => {
        if (document.hidden || document.querySelector('[aria-modal="true"]:not([aria-hidden="true"])')?.getClientRects().length) return;
        const { sessions, running, unread, inbox, guests } = latest.current;
        const visible = new Set(sessions.filter(s => !s.archivedAt).map(s => s.id));
        const done = new Set([...visit.finished].filter(id => visible.has(id) && !running.includes(id)));
        const targets = new Set(done);
        for (const reply of unread.values()) {
          const at = Date.parse(reply.at);
          if (visible.has(reply.sessionId) && at >= visit.since && at <= until) targets.add(reply.sessionId);
        }
        const pending = inbox.ready && !inbox.offline &&
          (guests > visit.guests || inbox.pending.some(item => !visit.pending.has(item.id)));
        if (!targets.size && !pending) return;
        setBrief({ done: done.size, replies: targets.size - done.size,
          target: targets.size === 1 ? [...targets][0] : undefined, pending });
      }, 900);
    };
    const visibility = () => {
      if (document.hidden) leave();
      else if (document.hasFocus()) back();
    };
    window.addEventListener('blur', leave);
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('clab:turn-finished', finish);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', leave);
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('clab:turn-finished', finish);
    };
  }, []);

  useEffect(() => {
    if (!brief || hovered || focused) return;
    const timer = window.setTimeout(() => setBrief(undefined), 8000);
    return () => window.clearTimeout(timer);
  }, [brief, hovered, focused]);

  if (!brief) return null;
  const { done, replies, target } = brief;
  const count = props.inbox.offline ? 0 : props.inbox.count + props.guests;
  const pending = brief.pending && count > 0;
  const parts: string[] = [];
  if (done) parts.push(en ? done + (done === 1 ? ' chat finished' : ' chats finished') : done + ' 个会话完成了任务');
  if (replies) parts.push(en ? 'New replies in ' + replies + (replies === 1 ? ' chat' : ' chats') : replies + ' 个会话有新回复');
  if (pending) parts.push(en ? count + (count === 1 ? ' item needs you' : ' items need you') : count + ' 件事等你处理');
  if (!parts.length) return null;
  const close = en ? 'Dismiss recap' : '关闭简报';
  return <aside className="tc-card tc-return-brief" data-return-brief
    onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}
    onKeyDown={e => { if (e.key === 'Escape') setBrief(undefined); }}>
    <ClabAvatar name="Clab" />
    <div role="status" className="min-w-0 flex-1">
      <div className="font-medium">{en ? 'While you were away' : '你离开这会儿'}</div>
      <div className="text-[var(--td-text-color-secondary)]">{parts.map((part, index) => (
        <span key={part} className="inline-block">{part}{index < parts.length - 1 && (en ? ', ' : '，')}</span>
      ))}</div>
    </div>
    {(pending || target) && <CompactButton variant="text" theme="primary" onClick={() => {
      setBrief(undefined);
      if (pending) props.onInbox();
      else if (target) props.onSession(target);
    }}>{pending ? (en ? 'Inbox' : '需要我') : (en ? 'View' : '查看')}</CompactButton>}
    <button type="button" className="tc-icon-btn h-8 w-8 shrink-0" aria-label={close} title={close}
      onClick={() => setBrief(undefined)}><X size={16} /></button>
  </aside>;
}
