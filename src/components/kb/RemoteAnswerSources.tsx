import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { KbReferences } from './KbReferences';
import { KB_PANEL_EVENT, type KbPanelRequest } from './panelEvents';
import { useTranslation } from '../../i18n';
import './knowledge-dock.css';

/** Paired devices read the evidence snapshot already included in the reply. */
export function RemoteAnswerSources({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const [request, setRequest] = useState<KbPanelRequest>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<KbPanelRequest>).detail;
      if (detail?.view === 'references' && detail.sessionId === sessionId && detail.trace) setRequest(detail);
    };
    window.addEventListener(KB_PANEL_EVENT, onOpen);
    return () => window.removeEventListener(KB_PANEL_EVENT, onOpen);
  }, [sessionId]);
  useEffect(() => {
    if (request && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [request]);
  return request && <dialog ref={dialog} aria-labelledby="remote-answer-sources-title" className="remote-answer-sources kb-dock"
    onClick={event => { if (event.target === dialog.current) dialog.current?.close(); }} onClose={() => setRequest(undefined)}>
    <section>
      <header><h2 id="remote-answer-sources-title">{t('chat.kb.trace')}</h2>
        <button type="button" className="tc-icon-btn" aria-label={t('chat.kb.closeTrace')} title={t('chat.kb.closeTrace')} onClick={() => dialog.current?.close()}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <KbReferences sessionId={sessionId} trace={request.trace} request={request} savedOnly />
    </section>
  </dialog>;
}
