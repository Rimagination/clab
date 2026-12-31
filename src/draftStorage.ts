import type { Session } from './types';
import type { ComposerDraftExtras } from './components/ChatInput';

interface DraftBridge {
  load(): Promise<[string, string][] | null>;
  write(key: string, value: string): Promise<boolean>;
  onChange(listener: (key: string, value: string) => void): void;
}

let desktop: Map<string, string> | undefined;
let bridge: DraftBridge | undefined;
export const draftChanged = 'clab:composer-draft-changed';
export const draftPrefix = 'clab.conversationDraft.';
const localPrefix = 'clab.draftSession.';
const filesPrefix = 'clab.draftFiles.';
const editPrefix = 'clab.turnEdit.';
export const storyboardPrefix = 'clab.jimengBoard.';

export interface TurnDraft {
  userId: string;
  tailId: string;
  previous: string;
  recovered?: boolean;
}

export function readTurnDraft(id: string): TurnDraft | undefined {
  try {
    const item = JSON.parse(readDraftItem(editPrefix + id) || 'null');
    if (typeof item?.userId === 'string' && typeof item.tailId === 'string' &&
        typeof item.previous === 'string') return item;
  } catch { /* Ignore invalid metadata. Never discard the draft text. */ }
}

export function writeTurnDraft(id: string, item?: TurnDraft) {
  writeDraftItem(editPrefix + id, item ? JSON.stringify(item) : null);
  window.dispatchEvent(new CustomEvent(draftChanged, { detail: editPrefix + id }));
}

// Hydrate before mounting any composer. A late response must never overwrite typing.
export async function prepareDrafts() {
  const api = (window as Window & { clab?: { drafts?: DraftBridge } }).clab?.drafts;
  if (!api) return;
  try {
    const rows = await api.load();
    if (!rows) return;
    desktop = new Map(rows);
    bridge = api;
    api.onChange((key, value) => {
      if (value) desktop!.set(key, value);
      else desktop!.delete(key);
      window.dispatchEvent(new CustomEvent(draftChanged, { detail: key }));
    });
  } catch { /* Browser builds and unavailable profiles keep localStorage support. */ }
}

export function readDraftItem(key: string) {
  return desktop ? desktop.get(key) ?? null : localStorage.getItem(key);
}

export function writeDraftItem(key: string, value: string | null) {
  const fallback = () => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  };
  if (!desktop || !bridge) return fallback();
  if ((desktop.get(key) ?? '') === (value ?? '')) return;
  if (value) desktop.set(key, value);
  else desktop.delete(key);
  // Dispatch immediately, without a debounce that can lose the last keystroke on exit.
  void bridge.write(key, value ?? '').then(ok => {
    if (!ok && (desktop?.get(key) ?? '') === (value ?? '')) fallback();
  }).catch(() => { /* The in-memory copy is still available to the composer. */ });
}

export function discardDraftItems(id: string) {
  for (const prefix of [draftPrefix, 'clab.savedDrafts.', filesPrefix, localPrefix, editPrefix]) {
    writeDraftItem(prefix + id, null);
  }
  for (const key of desktop?.keys() ?? Object.keys(localStorage)) {
    if (key.startsWith(storyboardPrefix + id + '.')) writeDraftItem(key, null);
  }
}

export function hasFiles(id: string) {
  return desktop?.has(filesPrefix + id) ?? false;
}

export function readDraftFiles(id: string): ComposerDraftExtras['attachments'] {
  const raw = desktop?.get(filesPrefix + id);
  if (!raw) return [];
  try {
    const files = JSON.parse(raw);
    if (Array.isArray(files) && files.every(file => typeof file?.path === 'string' &&
      typeof file.name === 'string' && ['file', 'image', 'video', 'folder'].includes(file.kind))) return files;
  } catch { /* A malformed attachment must not hide the draft text. */ }
  return [];
}

export function saveDraftFiles(id: string | undefined, files: ReturnType<typeof readDraftFiles>) {
  if (!desktop || !id) return;
  const refs = files.map(({ path, name, size, kind }) => ({ path, name, size, kind }));
  writeDraftItem(filesPrefix + id, refs.length ? JSON.stringify(refs) : null);
}

function hasLocalContent(id: string) {
  return desktop?.has(draftPrefix + id) || hasFiles(id) || desktop?.has('clab.savedDrafts.' + id);
}

// A new conversation has no server row until the first send. Keep just its
// identity and routing, never messages, permissions or a request to send.
export function rememberDraftSession(session?: Session) {
  if (!desktop || !session) return;
  const { id, title, model, agentId, createdAt, cwd } = session;
  writeDraftItem(localPrefix + id, session.isLocal && hasLocalContent(id)
    ? JSON.stringify({ title, model, agentId, createdAt, cwd }) : null);
}

export function restoreDraftSessions(sessions: Session[]): Session[] {
  if (!desktop) return sessions;
  const existing = new Set(sessions.map(s => s.id));
  const restored: Session[] = [];
  for (const [key, raw] of desktop) {
    if (!key.startsWith(localPrefix)) continue;
    const id = key.slice(localPrefix.length);
    if (existing.has(id) || !hasLocalContent(id)) {
      writeDraftItem(key, null);
      continue;
    }
    try {
      const { title, model, agentId, createdAt, cwd } = JSON.parse(raw);
      if (typeof title !== 'string' || typeof model !== 'string' || !Number.isFinite(Date.parse(createdAt))) continue;
      restored.push({ id, title, model, agentId, cwd, createdAt: new Date(createdAt),
        messages: [], isLocal: true, permissionMode: 'default' });
    } catch { /* Ignore a damaged local entry without interrupting the server list. */ }
  }
  return [...restored, ...sessions];
}
