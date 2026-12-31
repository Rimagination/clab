/**
 * Files the user attached to a conversation. Agents may read exactly these
 * files without a workspace and without a prompt.
 *
 * Recorded when the user sends the message, not derived from stored messages:
 * scheduled, delegated and imported messages use the same text format, so an
 * Agent could otherwise name a file there and gain access to it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { splitChatAttachmentPaths } from '../shared/pasted-image.js';
import { dataDirPath } from './paths.js';

const FILE = path.join(dataDirPath, 'attachment-access.json');
const MAX_SESSIONS = 500;
const MAX_FILES = 200;

let sessions: Map<string, string[]> | undefined;

function load(): Map<string, string[]> {
  if (sessions) return sessions;
  sessions = new Map();
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const [id, files] of Object.entries(saved ?? {})) {
      if (Array.isArray(files)) sessions.set(id, files.filter((file): file is string => typeof file === 'string'));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[附件权限] 读取失败，读取附件时将重新确认:', (error as Error).message);
  }
  return sessions;
}

function save(all: Map<string, string[]>) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const temporary = `${FILE}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(all)), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, FILE);
  } catch (error) {
    // The list still applies until Clab restarts. Afterwards the user is asked again.
    console.warn('[附件权限] 保存失败:', (error as Error).message);
  }
}

/** Only for messages the user wrote. Never call this for background or automated turns. */
export function rememberUserAttachments(sessionId: string, message: string): void {
  const files = splitChatAttachmentPaths(message)?.paths.filter(file => path.isAbsolute(file));
  if (!files?.length) return;
  const all = load();
  const previous = all.get(sessionId) ?? [];
  const next = [...new Set([...previous, ...files])].slice(-MAX_FILES);
  if (next.length === previous.length && next.every((file, index) => file === previous[index])) return;
  all.delete(sessionId);
  all.set(sessionId, next);
  while (all.size > MAX_SESSIONS) all.delete(all.keys().next().value!);
  save(all);
}

export function userAttachments(sessionId: string): readonly string[] {
  return load().get(sessionId) ?? [];
}

export function forgetUserAttachments(sessionId: string): void {
  const all = load();
  if (all.delete(sessionId)) save(all);
}

/** What one turn may reuse from its conversation. */
export function fileAccessFor(sessionId: string) {
  return { sessionId, attachments: () => userAttachments(sessionId) };
}
