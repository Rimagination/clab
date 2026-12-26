import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { Message } from '../../types';
import { useTranslation } from '../../i18n';
import { citedKbIds, KB_MARKER, openKbPanel, type KbTrace } from './panelEvents';

type InlineReferences = {
  numberById: Map<string, number>;
  label: (id: string) => string;
  open: (id?: string) => void;
};
const ReferenceContext = createContext<InlineReferences | null>(null);
export const useKbAnswerReferences = () => useContext(ReferenceContext);

export function KbAnswerCitations({ message, sessionId, children }: {
  message: Message; sessionId?: string | null; children: ReactNode;
}) {
  const { t } = useTranslation();
  const trace: KbTrace = useMemo(() => ({
    messageId: message.id,
    citations: message.kbRefs ?? [],
    citedIds: citedKbIds(message),
  }), [message.id, message.kbRefs, message.blocks, message.content]);
  const refs = useMemo(() => {
    const numberById = new Map(trace.citedIds.map((id, index) => [id, index + 1]));
    return {
      numberById,
      label: (id: string) => t('chat.kb.showReference', { n: numberById.get(id) ?? 0 }),
      open: (id?: string) => openKbPanel({ view: 'references', sessionId: sessionId ?? undefined, trace, citationId: id }),
    };
  }, [trace, sessionId, t]);
  return <ReferenceContext.Provider value={refs}>
    {children}
    <button type="button" className="kb-answer-trace" data-kb-refs data-kb-count={trace.citations.length}
      onClick={() => refs.open()}>
      {t('chat.kb.trace')}
      <span>{!trace.citations.length ? t('chat.kb.noHits') : trace.citedIds.length
        ? t('chat.kb.citedCount', { n: trace.citedIds.length })
        : t('chat.kb.returnedCount', { n: trace.citations.length })}</span>
      <span aria-hidden="true">›</span>
    </button>
  </ReferenceContext.Provider>;
}

function markerParts(text: string, refs: InlineReferences, literal: (value: string, position: number) => void,
  cite: (id: string, number: number, position: number) => void) {
  let position = 0;
  for (const match of text.matchAll(KB_MARKER)) {
    const number = refs.numberById.get(match[1]);
    if (number === undefined) continue;
    if (position < match.index!) literal(text.slice(position, match.index), position);
    cite(match[1], number, match.index!);
    position = match.index! + match[0].length;
  }
  if (position < text.length) literal(text.slice(position), position);
  return position > 0;
}

/** Native React table cells render outside the Markdown shadow root. */
export function kbCellText(text: string, refs: InlineReferences | null, plain: (value: string) => ReactNode): ReactNode {
  if (!refs?.numberById.size || !/\[KB:/i.test(text)) return plain(text);
  const nodes: ReactNode[] = [];
  markerParts(text, refs, (value, key) => nodes.push(<span key={key}>{plain(value)}</span>),
    (id, number, key) => nodes.push(<button key={key} type="button" className="kb-inline-cite" data-kb-inline={id}
      aria-label={refs.label(id)} onClick={event => {
        // Return from an expanded modal table to the answer sources dialog.
        event.currentTarget.closest<HTMLDialogElement>('dialog[open]')?.close();
        refs.open(id);
      }}>{number}</button>));
  return nodes;
}

export const KB_INLINE_CSS = `
.kb-inline-cite {
  display:inline-flex; align-items:center; justify-content:center; vertical-align:super;
  padding:0 4px; margin-inline:2px; min-width:1.4em; min-height:1.45em;
  border:0; border-radius:4px;
  color:var(--kb-citation-ink); background:var(--kb-citation-fill);
  font:600 .72em/1 var(--font-sans, sans-serif); cursor:pointer;
}
.kb-inline-cite:hover, .kb-inline-cite:focus-visible { outline:1px solid currentColor; outline-offset:1px; }
`;

/** Cherry owns the Markdown DOM and may replace it while a reply streams. */
export function decorateKbText(root: ShadowRoot, refs: InlineReferences | null) {
  // Cherry temporarily completes a trailing [label] as a link with an empty
  // destination while streaming. Restore its literal form before matching.
  for (const link of root.querySelectorAll('a[href=""], a[data-clab-empty-link]')) {
    const label = link.textContent ?? '';
    if (/^KB:[^\]\s]+$/i.test(label) && !link.closest('code, pre')) {
      link.replaceWith(document.createTextNode('[' + label + ']'));
    }
  }
  const buttons = root.querySelectorAll<HTMLButtonElement>('button[data-kb-inline]');
  for (const button of buttons) {
    const id = button.dataset.kbInline!;
    const number = refs?.numberById.get(id);
    if (number === undefined) { button.replaceWith(document.createTextNode('[KB:' + id + ']')); continue; }
    const label = refs!.label(id);
    if (button.textContent !== String(number)) button.textContent = String(number);
    if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
  }
  if (!refs?.numberById.size) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return /\[KB:/i.test(node.nodeValue ?? '') &&
        !node.parentElement?.closest('code, pre, kbd, a, button, style, script, textarea, math, [data-type="codeBlock"], .Cherry-Math, .Cherry-InlineMath')
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const texts: Text[] = [];
  for (let next = walker.nextNode(); next; next = walker.nextNode()) texts.push(next as Text);
  for (const text of texts) {
    const replacement = document.createDocumentFragment();
    const changed = markerParts(text.data, refs, value => replacement.append(value), (id, number) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'kb-inline-cite';
      button.dataset.kbInline = id;
      button.textContent = String(number);
      button.setAttribute('aria-label', refs.label(id));
      replacement.append(button);
    });
    if (changed) text.replaceWith(replacement);
  }
}
