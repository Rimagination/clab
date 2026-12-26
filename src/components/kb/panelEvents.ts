import { Lexer, type Token, type Tokens } from 'marked';
import type { Block, KbCitationRef } from '../../../shared/blocks';
import { hideFormulaEvidence } from '../../../shared/formula-review';
import { readAnswerDocument } from '../../answer/renderPlan';

export interface KbTrace {
  messageId: string;
  citations: KbCitationRef[];
  citedIds: string[];
}

export interface KbPanelRequest {
  view: 'references';
  sessionId?: string;
  trace?: KbTrace;
  citationId?: string;
}

export const KB_PANEL_EVENT = 'clab:open-kb-panel';
export function openKbPanel(request: KbPanelRequest) {
  window.dispatchEvent(new CustomEvent<KbPanelRequest>(KB_PANEL_EVENT, { detail: request }));
}

export const KB_MARKER = /\[KB:([^\]\s]+)\]/gi;

/** Count visible citations in the same order as the answer. Literal code,
 * tool output and Markdown link destinations never cite an excerpt. */
export function citedKbIds(message: { content: string; blocks?: Block[]; kbRefs?: KbCitationRef[] }): string[] {
  if (!message.kbRefs?.length) return [];
  const allowed = new Set(message.kbRefs.map(ref => ref.citationId));
  const ids = new Set<string>();
  function visit(tokens: Token[]) {
    let rawInline = false;
    for (const token of tokens) {
      if (token.type === 'html' && 'inRawBlock' in token) {
        rawInline = !!(token.inRawBlock || token.inLink);
        continue;
      }
      if (rawInline || token.type === 'link' || token.type === 'image') continue;
      if (token.type === 'table') {
        const table = token as Tokens.Table;
        for (const row of [table.header, ...table.rows]) for (const cell of row) visit(cell.tokens);
      } else if (token.type === 'list') {
        visit((token as Tokens.List).items);
      } else if ('tokens' in token && token.tokens?.length) {
        visit(token.tokens);
      } else if (token.type === 'text') {
        for (const match of token.raw.matchAll(KB_MARKER)) if (allowed.has(match[1])) ids.add(match[1]);
      }
    }
  }
  const texts = message.blocks?.some(b => b.type === 'text')
    ? message.blocks.flatMap(b => b.type === 'text' ? [b.text] : []) : [message.content];
  for (const text of texts) {
    if (text && /\[KB:/i.test(text)) visit(Lexer.lex(readAnswerDocument(hideFormulaEvidence(text)).text));
  }
  return [...ids];
}
