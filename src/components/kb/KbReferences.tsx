import { useEffect, useRef, useState } from 'react';
import { ChevronRight, MessageSquare, Quote } from 'lucide-react';
import type { KbCitationRef } from '../../../shared/blocks';
import { citationPageLabel } from '../../../shared/kb-location';
import { useTranslation } from '../../i18n';
import { KbOriginalPage } from './KbOriginalPage';
import type { KbPanelRequest, KbTrace } from './panelEvents';
import { formatTime } from './format';
import './knowledge-dock.css';

interface Props {
  sessionId: string;
  trace?: KbTrace;
  request?: KbPanelRequest;
  savedOnly?: boolean;
  onOpenConversation?: (session: string, message: string) => void;
}

export function KbReferences({ sessionId, trace, request, savedOnly, onOpenConversation }: Props) {
  const { t, locale } = useTranslation();
  const citationId = request?.citationId;
  const [manual, setManual] = useState<{ request?: KbPanelRequest; id: string | null }>();
  const expanded = manual && manual.request === request ? manual.id : citationId ?? trace?.citedIds[0];
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (citationId) selected.current?.scrollIntoView({ block: 'nearest' });
  }, [citationId, request]);
  if (!trace || !trace.citations.length) return <div className="kb-trace-empty">
    <Quote size={22} aria-hidden="true" />
    <h3>{trace ? t('chat.kb.empty') : t('chat.kb.noTrace')}</h3>
    {!savedOnly && <p>{trace ? t('chat.kb.emptyHint') : t('chat.kb.noTraceHint')}</p>}
  </div>;

  const byId = new Map(trace.citations.map(ref => [ref.citationId, ref]));
  const cited = trace.citedIds.flatMap(id => byId.get(id) ?? []);
  const remaining = [...byId.values()].filter(ref => !trace.citedIds.includes(ref.citationId));

  function card(ref: KbCitationRef, number?: number) {
    const isOpen = expanded === ref.citationId;
    const source = ref.sourceLabel || (ref.nativeSource
      ? t(ref.nativeSource === 'papers' || ref.nativeSource === 'scansci' ? 'chat.kb.nativePapers' : 'chat.kb.nativeMaterials')
      : t('chat.kb.historySession'));
    const pageLabel = citationPageLabel(ref, locale);
    const title = ref.sessionTitle || source;
    const time = ref.timeEnd && formatTime(ref.timeEnd);
    return <article key={ref.citationId} className="kb-reference" data-kb-citation={ref.citationId}>
      <button type="button" className="kb-reference-head" aria-expanded={isOpen}
        ref={citationId === ref.citationId ? selected : undefined}
        onClick={() => setManual({ request, id: isOpen ? null : ref.citationId })}>
        <span className="kb-reference-number" data-numbered={number != null ? '' : undefined}>{number ?? <Quote size={12} aria-hidden="true" />}</span>
        <span className="kb-reference-caption"><strong>{title}</strong>
          <small>{[source, pageLabel, time].filter(Boolean).join('，')}</small></span>
        <ChevronRight size={14} aria-hidden="true" className={isOpen ? 'is-expanded' : ''} />
      </button>
      {isOpen && <div className="kb-reference-content">
        {ref.snippet && <blockquote>{ref.snippet}</blockquote>}
        {!savedOnly && ref.sourceType === 'native' && <KbOriginalPage citation={ref}
          target={{ sessionId, messageId: trace!.messageId, citationId: ref.citationId }} />}
        {onOpenConversation && ref.sessionId && ref.messageIds?.[0] && <button type="button" className="kb-link" onClick={() =>
          onOpenConversation(ref.sessionId, ref.messageIds![0])}><MessageSquare size={14} /> {t('chat.kb.openMessage')}</button>}
        {!savedOnly && ref.locator && (pageLabel
          ? <details className="kb-ref-location"><summary>{t('chat.kb.locator')}</summary>{ref.locator}</details>
          : <div className="kb-ref-location">{ref.locator}</div>)}
      </div>}
    </article>;
  }
  return <section className="kb-reference-list" aria-label={t('chat.kb.traceLabel')}>
    <div className="kb-reference-count"><strong>{t('chat.kb.cited')}</strong><span>{t('chat.kb.excerptCount', { n: cited.length })}</span></div>
    {cited.length ? cited.map((ref, index) => card(ref, index + 1))
      : <p className="kb-section-desc">{t('chat.kb.uncitedHint')}</p>}
    {!!remaining.length && <details className="kb-unmarked" open={citationId && remaining.some(ref => ref.citationId === citationId) ? true : undefined}>
      <summary>{t('chat.kb.remaining', { n: remaining.length })}</summary>
      {remaining.map(ref => card(ref))}
    </details>}
  </section>;
}
