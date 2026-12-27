import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRightToLine } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { findSenderTextarea } from '../senderEdit';

export function usePromptSuggestion(sessionId: string | undefined, runId: string | undefined,
  model: string, available: boolean) {
  const [offer, setOffer] = useState<{ runId: string; model: string; text: string }>();
  const handled = useRef<string>();
  const pending = useRef<AbortController>();
  const dismiss = () => {
    pending.current?.abort();
    handled.current = runId;
    setOffer(undefined);
  };

  useEffect(() => {
    if (!sessionId || !runId || handled.current === runId) return;
    if (!available) { dismiss(); return; }
    const controller = new AbortController();
    pending.current = controller;
    // Let the sender clear its submitted draft and skip a StrictMode setup/cleanup cycle.
    const timer = window.setTimeout(async () => {
      if (controller.signal.aborted || handled.current === runId) return;
      handled.current = runId;
      try {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/prompt-suggestion/${encodeURIComponent(runId)}`;
        const result = await api.post(path, { signal: controller.signal });
        const text = result.ok && (await result.json()).text;
        if (!controller.signal.aborted && typeof text === 'string' && text && (findSenderTextarea()?.value ?? '') === '') {
          setOffer({ runId, model, text });
        }
      } catch { /* Suggestions are optional. */ }
    }, 100);
    window.addEventListener('clab:prompt-suggestions-changed', dismiss);
    return () => {
      controller.abort();
      clearTimeout(timer);
      pending.current = undefined;
      window.removeEventListener('clab:prompt-suggestions-changed', dismiss);
      setOffer(undefined);
    };
  }, [sessionId, runId, model, available]);

  return { text: available && offer && offer.runId === runId && offer.model === model ? offer.text : undefined, dismiss };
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
