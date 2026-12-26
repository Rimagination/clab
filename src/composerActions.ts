import type { Session } from './types';
import { readDraftItem } from './draftStorage';
import type { ComposerDraftExtras } from './components/ChatInput';

export interface ComposerTrigger {
  kind: '/' | '@' | '$' | '#' | 'drafts' | 'context' | 'template';
  start: number;
  end: number;
  query: string;
}

/** Inspect only the token at the caret. Leave group addressing and ordinary paths alone. */
export function composerTrigger(text: string, caret: number, group: boolean): ComposerTrigger | undefined {
  const match = /(?:^|\s|[，。；：、？！]|[\u3400-\u9fff](?=[@＠$#]))([/@＠$#])([^\s@＠$#，。；：、？！,;:!?()[\]{}]*)$/.exec(text.slice(0, caret));
  if (!match) return;
  const kind = (match[1] === '＠' ? '@' : match[1]) as ComposerTrigger['kind'];
  const query = match[2];
  if ((group && kind === '@') || (kind === '$' && /^\d/.test(query)) ||
      (kind !== '@' && /[/\\]/.test(query))) return;
  return { kind, start: caret - query.length - 1, end: caret, query };
}

/** ACP reports current context separately from the per-turn token total. */
export function composerUsage(session?: Session) {
  const reply = session?.messages.slice().reverse().find(message => message.role === 'assistant');
  if (!reply || (reply.agentId && session?.agentId && reply.agentId !== session.agentId) ||
      (reply.model && session?.model && reply.model !== session.model)) return {};
  const tokens = reply.tokens;
  for (let i = (reply.blocks?.length ?? 0) - 1; i >= 0; i--) {
    const block = reply.blocks![i];
    if (block.type !== 'raw') continue;
    const report = block.entries.slice().reverse().find(entry => entry.channel === 'acp:usage_update' && !entry.truncated);
    if (!report) continue;
    const usage = report.payload as { used?: number; size?: number } | null;
    if (typeof usage?.used === 'number' && Number.isSafeInteger(usage.used) && usage.used >= 0 &&
        typeof usage.size === 'number' && Number.isSafeInteger(usage.size) && usage.size > 0) {
      return { tokens, context: { used: usage.used, size: usage.size } };
    }
    break;
  }
  return { tokens };
}

export interface SavedDraft {
  id: string;
  text: string;
  attachments: ComposerDraftExtras['attachments'];
}

export const savedDraftsKey = (id?: string) => 'clab.savedDrafts.' + (id ?? 'new');

export function readSavedDrafts(key: string): SavedDraft[] {
  const drafts = JSON.parse(readDraftItem(key) ?? '[]') as SavedDraft[];
  if (!Array.isArray(drafts) || !drafts.every(draft => typeof draft?.id === 'string' &&
    typeof draft.text === 'string' && Array.isArray(draft.attachments) &&
    draft.attachments.every(file => typeof file?.path === 'string' && typeof file.name === 'string' &&
      ['file', 'image', 'video', 'folder'].includes(file.kind)))) {
    throw new Error('Invalid saved drafts');
  }
  return drafts;
}
