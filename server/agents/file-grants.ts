/**
 * "Allow for this session" answers about files outside the workspace.
 *
 * Kept apart from the tool-level memory: allowing one directory must not allow
 * the tool everywhere, and allowing the tool must not open other directories.
 * Memory only, never persisted. Credential files are never remembered.
 */
import { CREDENTIAL_PERMISSION_OPTIONS, OUTSIDE_PERMISSION_OPTIONS, type PermissionOption } from '../../shared/permissions.js';
import type { FileAsk } from './permission-gate.js';
import type { PermissionMode, SendContext } from './types.js';

interface Slot { mode: PermissionMode; keys: Set<string> }

const MAX_SESSIONS = 200;
const MAX_KEYS = 200;
const sessions = new Map<string, Map<string, Slot>>();

const directoryOf = (file: string) => file.slice(0, file.lastIndexOf('/')) || '/';

export interface FileApproval {
  /** Every target is covered by an earlier session answer. */
  granted: boolean;
  options: readonly PermissionOption[];
  /** Store the session answer. A late reply after a mode change has no effect. */
  remember(): void;
}

/** The choices for one file prompt, and whether the user already answered it. */
export function fileApproval(
  ctx: Pick<SendContext, 'sessionId' | 'fileAccess'>, agentId: string, mode: PermissionMode,
  call: { toolName: string; command: string; cwd?: string }, ask: FileAsk,
): FileApproval {
  // A shell command can do anything inside a directory, so only the same command is remembered.
  const run = ask.access === 'run';
  if (ask.kind === 'credential' || (run && !call.command) || (!run && !ask.targets.length)) {
    return { granted: false, options: CREDENTIAL_PERMISSION_OPTIONS, remember() {} };
  }
  const session = ctx.fileAccess?.sessionId ?? ctx.sessionId;
  const slots = sessions.get(session) ?? new Map<string, Slot>();
  sessions.delete(session);
  sessions.set(session, slots);
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  let slot = slots.get(agentId);
  if (slot?.mode !== mode) slots.set(agentId, slot = { mode, keys: new Set() });
  const { keys } = slot;

  const scope = ask.access === 'other' ? `other:${call.toolName}` : ask.access;
  const wanted = run
    ? [`run\n${call.cwd ?? ''}\n${call.command}`]
    : ask.targets.map(target => `${scope}\n${target.tree ? `${target.resolved}/**` : directoryOf(target.resolved)}`);
  const covered = (key: string) => {
    if (keys.has(key)) return true;
    if (run) return false;
    // A directory the user opened as a whole also covers what is below it.
    for (let directory = key.slice(scope.length + 1).replace(/\/\*\*$/, ''); directory;) {
      if (keys.has(`${scope}\n${directory}/**`)) return true;
      const slash = directory.lastIndexOf('/');
      if (slash < 0) break;
      directory = directory.slice(0, slash);
    }
    return false;
  };
  return {
    granted: wanted.every(covered),
    options: OUTSIDE_PERMISSION_OPTIONS,
    remember() {
      for (const key of wanted) if (keys.size < MAX_KEYS) keys.add(key);
    },
  };
}

/** Called whenever the saved permission of a session changes. */
export function clearFileGrants(session: string): void {
  sessions.delete(session);
}
