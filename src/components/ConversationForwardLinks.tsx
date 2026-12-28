import { useEffect, useState } from 'react';
import { ArrowUpLeft, ChevronRight, Forward, Loader2 } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';

interface ForwardLink {
  id: string;
  sourceId: string;
  sourceMessageId: string;
  sourceTitle: string;
  targetId: string;
  targetTitle: string;
  targetAgentId: string | null;
  status: 'running' | 'done' | 'error';
  error?: string;
}

interface ForwardProps {
  sessionId: string;
  refreshMessages: (id: string, force: boolean) => void;
  openSession: (id: string, messageId: string) => void;
  agentName?: (id: string) => string | undefined;
}

export function useConversationForwards(sessionId: string, refreshMessages: ForwardProps['refreshMessages']) {
  const [links, setLinks] = useState<ForwardLink[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let wasRunning = false;
    const read = async () => {
      try {
        const res = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/forwards`, { signal: controller.signal });
        if (!res.ok) throw new Error();
        const data = await res.json() as { forwards?: ForwardLink[] };
        if (controller.signal.aborted) return;
        const forwards = Array.isArray(data.forwards) ? data.forwards : [];
        setLinks(forwards);
        const incomingRunning = forwards.some(link => link.targetId === sessionId && link.status === 'running');
        if (wasRunning && !incomingRunning) refreshMessages(sessionId, true);
        wasRunning = incomingRunning;
        if (forwards.some(link => link.status === 'running')) timer = window.setTimeout(read, 1500);
      } catch {
        if (!controller.signal.aborted && wasRunning) timer = window.setTimeout(read, 2500);
      }
    };
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [refreshMessages, sessionId]);

  return links;
}

export function ConversationForwardLinks({ refreshMessages, ...props }: ForwardProps) {
  const links = useConversationForwards(props.sessionId, refreshMessages);
  return <ForwardList {...props} links={links} />;
}

export function ForwardList({ links, sessionId, openSession, agentName, history }: Omit<ForwardProps, 'refreshMessages'> & {
  links: ForwardLink[];
  history?: boolean;
}) {
  const { t } = useTranslation();
  if (!links.length) return null;
  return <div data-conversation-forwards className={history ? 'grid gap-1 text-secondary'
    : 'mx-6 flex shrink-0 gap-2 overflow-x-auto pb-1 text-secondary'}>
    {links.map(link => {
      const incoming = link.targetId === sessionId;
      const targetName = (link.targetAgentId && agentName?.(link.targetAgentId)) || link.targetTitle;
      return <div key={link.id} className={`flex min-w-0 shrink-0 items-center gap-2 text-[var(--td-text-color-secondary)] ${history ? 'flex-wrap' : ''}`}>
        <button type="button" data-forward-link={incoming ? 'origin' : 'target'}
          className={`inline-flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 text-left hover:bg-[var(--tc-fill-hover)] ${history ? 'max-w-full' : 'max-w-[min(55vw,360px)]'}`}
          title={incoming ? link.sourceTitle : link.targetTitle}
          onClick={() => openSession(incoming ? link.sourceId : link.targetId, incoming ? link.sourceMessageId : link.id)}>
          {incoming ? <ArrowUpLeft size={14} className="shrink-0" aria-hidden="true" /> : <Forward size={14} className="shrink-0" aria-hidden="true" />}
          <span className="truncate">{incoming ? t('handoff.original', { name: link.sourceTitle }) : t('handoff.sentTo', { name: targetName })}</span>
          <ChevronRight size={13} className="shrink-0" aria-hidden="true" />
        </button>
        {incoming && link.status === 'running' && <span role="status" className="flex items-center gap-1.5">
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />{t('handoff.running')}
        </span>}
        {(incoming || history) && link.status === 'error' && <span role="status" title={link.error ?? undefined}
          className="max-w-[min(45vw,320px)] truncate text-[var(--td-error-color)]">{link.error || t('handoff.failed')}</span>}
      </div>;
    })}
  </div>;
}
