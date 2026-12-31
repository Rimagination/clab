import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRightToLine } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { findSenderTextarea } from '../senderEdit';

export function usePromptSuggestion(sessionId: string | undefined, runId: string | undefined,
  model: string, available: boolean, empty: boolean) {
  const [offer, setOffer] = useState<{ runId: string; model: string; text: string; resumePausedMessageId?: string }>();
  const [hidden, setHidden] = useState(false);
  const handled = useRef<string>();
  const pending = useRef<AbortController>();

  // The one-use prediction belongs to the turn, not to a particular draft.
  useEffect(() => {
    if (!sessionId || !runId) return;
    const discard = () => {
      pending.current?.abort();
      handled.current = runId;
      setOffer(undefined);
    };
    if (!available) { discard(); return; }
    window.addEventListener('clab:prompt-suggestions-changed', discard);
    return () => {
      pending.current?.abort();
      pending.current = undefined;
      window.removeEventListener('clab:prompt-suggestions-changed', discard);
      setOffer(undefined);
      setHidden(false);
    };
  }, [sessionId, runId, model, available]);

  useEffect(() => {
    if (!empty) { setHidden(false); return; }
    if (!available || !sessionId || !runId || handled.current === runId) return;
    // Let the sender clear its submitted draft and skip a StrictMode setup/cleanup cycle.
    const timer = window.setTimeout(async () => {
      if (handled.current === runId) return;
      const controller = new AbortController();
      pending.current = controller;
      handled.current = runId;
      try {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/prompt-suggestion/${encodeURIComponent(runId)}`;
        const result = await api.post(path, { signal: controller.signal });
        const { text, resumePausedMessageId } = result.ok ? await result.json() : {};
        if (!controller.signal.aborted && typeof text === 'string' && text) {
          setOffer({ runId, model, text, resumePausedMessageId });
        }
      } catch { /* Suggestions are optional. */ }
    }, 100);
    // Editing can defer the initial request, but must not cancel one already in flight.
    return () => clearTimeout(timer);
  }, [sessionId, runId, model, available, empty]);

  const current = available && offer?.runId === runId && offer?.model === model ? offer : undefined;
  return { text: empty && !hidden ? current?.text : undefined, resumePausedMessageId: current?.resumePausedMessageId,
    dismiss: () => setHidden(true) };
}

export function PromptSuggestion({ text, accept }: { text: string; accept: () => void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  // TDesign owns two shadow roots. Anchor against the real text origin, including its padding.
  useLayoutEffect(() => {
    const el = ref.current;
    const parent = el?.offsetParent;
    const input = findSenderTextarea();
    if (!el || !parent || !input) return;
    const position = () => {
      const frame = parent.getBoundingClientRect();
      const rect = input.getBoundingClientRect();
      const css = getComputedStyle(input);
      const left = input.clientLeft + parseFloat(css.paddingLeft);
      el.style.left = `${rect.left - frame.left + left}px`;
      el.style.top = `${rect.top - frame.top + input.clientTop + parseFloat(css.paddingTop)}px`;
      el.style.width = `${input.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(parent);
    observer.observe(input);
    return () => observer.disconnect();
  }, []);
  const label = t('chat.input.acceptSuggestion', { text });
  return (
    <div ref={ref} className="tc-prompt-suggestion" data-prompt-suggestion>
      <span className="min-w-0 truncate" aria-live="polite">{text}</span>
      <button type="button" aria-keyshortcuts="Tab ArrowRight" aria-label={label} title={label}
        onPointerDown={e => e.preventDefault()} onClick={accept}>
        <kbd><ArrowRightToLine size={14} aria-hidden="true" />Tab</kbd>
      </button>
    </div>
  );
}
