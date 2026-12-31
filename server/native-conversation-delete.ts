import { closeSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import db, { type DbSession } from './db.js';
import { resolveCodexBinary } from './agents/adapters/codex-sdk.js';
import { loadSdk as loadClaudeSdk } from './agents/adapters/claude-sdk.js';
import { resolveAcpBin } from './agents/adapters/acp.js';
import { findDef } from './agents/definitions.js';
import { expandPath, findExecutable, resolveAnyLaunchTarget, runCapture, userAgentBinDirs } from './agents/probe.js';
import { registry } from './agents/registry.js';
import { isSessionWorkActive } from './run-hub.js';
import { isProjectTaskSessionReserved } from './project-task-runs.js';
import { getConversationMeta, deleteLibraryConversation } from './library/store.js';
import { dshId } from './library/acp-history.js';
import { openChatmemDatabase } from './library/local-memory.js';

const supported = new Set(['codex', 'claude', 'antigravity', 'opencode', 'gemini', 'qoder', 'qoder-cn']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sessionIdsDeleting = new Set<string>();
const nativeIdsDeleting = new Set<string>();

type Identity = { agent: string; id: string; cwd?: string };
type DeletePlan = Identity & { remove: () => Promise<void> };

export class NativeDeletionError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

class CodexBusyError extends NativeDeletionError {
  constructor() {
    super('Codex 正在使用原会话。请先在 Codex 中关闭该会话，或仅删除 Clab 副本。');
  }
}

// Codex keeps the lock file after releasing the thread. On Windows a read
// overlapping the writer's byte-range lock fails with EBUSY even at EOF.
function checkCodexWriter(id: string) {
  if (process.platform !== 'win32' || !uuid.test(id)) return;
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  let fd: number | undefined;
  try {
    fd = openSync(path.join(home, 'thread-writer-locks', id + '.lock'), 'r');
    readSync(fd, Buffer.alloc(1), 0, 1, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EBUSY') throw new CodexBusyError();
    // Missing files and other storage layouts are left to the native CLI.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function identity(agent?: string | null, id?: string | null, cwd?: string | null): Identity | undefined {
  if (!agent || !id) return;
  const validId = agent === 'opencode' ? /^ses_[a-z0-9]{8,100}$/i
    : agent === 'deepseek-harness' ? dshId
    : agent === 'zcode' ? /^sess[a-z0-9_-]{8,100}$/i : uuid;
  if (!validId.test(id)) return;
  return { agent, id, cwd: cwd || undefined };
}

export function sessionNativeIdentity(session: DbSession) {
  if (session.kind !== 'group') return identity(session.agent_id, session.sdk_session_id, session.cwd);
}

export function libraryNativeIdentity(key: string): Identity | undefined {
  const source = librarySourceIdentity(key);
  return source && identity(source.agent, source.id, source.cwd);
}

// Readable source IDs and deletable IDs have different requirements. Adding
// a new history transport must never grant a new deletion operation.
export function librarySourceIdentity(key: string): Identity | undefined {
  const row = getConversationMeta(key);
  if (!row || row.source === 'own') return;
  if (row.source !== 'chatmem') return { agent: row.source, id: row.source_id, cwd: row.project_dir || undefined };
  const archive = openChatmemDatabase();
  if (!archive) return;
  try {
    const source = archive.prepare(`SELECT source_agent, source_conversation_id FROM conversations
      WHERE conversation_id=?`).get(row.source_id);
    if (typeof source?.source_agent === 'string' && typeof source.source_conversation_id === 'string') {
      return { agent: source.source_agent, id: source.source_conversation_id, cwd: row.project_dir || undefined };
    }
  } catch { /* An older archive may not contain a native session identifier. */ }
  finally { archive.close(); }
}

function linkedSessions(target: Identity): string[] {
  const rows = db.prepare('SELECT id FROM sessions WHERE agent_id=? AND sdk_session_id=? UNION SELECT session_id FROM group_member_sessions WHERE agent_id=? AND token=?')
    .all(target.agent, target.id, target.agent, target.id);
  return rows.flatMap(row => typeof row.id === 'string' ? [row.id] : []);
}

function isBusy(sessionId: string): boolean {
  return isSessionWorkActive(sessionId) || isProjectTaskSessionReserved(sessionId) || sessionIdsDeleting.has(sessionId);
}

export function nativeDeletionInProgress(sessionId: string): boolean {
  return sessionIdsDeleting.has(sessionId);
}

async function binaryFor(agent: string): Promise<string | null> {
  if (agent === 'codex') {
    // The desktop CLI may have the delete command before a bundled SDK runtime does.
    return findExecutable(process.platform === 'win32' ? 'codex.exe' : 'codex') ?? await resolveCodexBinary();
  }
  const def = findDef(agent);
  if (!def) return null;
  if (agent === 'antigravity') return resolveAcpBin(def);
  return def.cli ? findExecutable(def.cli.bin, [...(def.extraPaths ?? []).map(expandPath), ...userAgentBinDirs()], def.cli.binExts ?? []) : null;
}

async function resolvePlan(target?: Identity): Promise<DeletePlan> {
  if (!target) throw new NativeDeletionError('没有可核对的 Agent 中的原会话 ID。');
  if (!supported.has(target.agent)) throw new NativeDeletionError('此 Agent 当前没有可按会话 ID 安全调用的删除接口。');
  const { agent, id, cwd } = target;
  if (linkedSessions(target).some(isBusy)) throw new NativeDeletionError('请先停止正在使用这条原会话的任务。');
  if (agent === 'codex') checkCodexWriter(id);

  if (agent === 'claude') {
    const sdk = await loadClaudeSdk().catch(() => undefined);
    if (!sdk || typeof sdk.deleteSession !== 'function' || typeof sdk.getSessionInfo !== 'function') {
      throw new NativeDeletionError('当前 Claude Code SDK 无原生删除接口。');
    }
    return { ...target, remove: async () => {
      try {
        const settings = cwd ? { dir: cwd } : undefined;
        if (!await sdk.getSessionInfo(id, settings)) throw new Error('missing session');
        await sdk.deleteSession(id, settings);
        if (await sdk.getSessionInfo(id, settings)) throw new Error('session still present');
      }
      catch { throw new NativeDeletionError('Claude Code 未能删除这条原会话。请确认会话仍存在，且未被使用。'); }
    } };
  }

  const binary = await binaryFor(agent).catch(() => null);
  if (!binary) throw new NativeDeletionError('无法找到该 Agent 的本机运行组件。');
  const program = resolveAnyLaunchTarget(binary);
  const run = (args: string[], project?: string) => runCapture(program, args, { cwd: project, timeoutMs: 15000 });
  const check = (result: Awaited<ReturnType<typeof run>>) => {
    if (result.timedOut || result.code !== 0 || /unknown (?:command|option)|(?:session|thread)[^\r\n]*not found|invalid (?:session|option)|no session|failed to delete|cannot delete|unable to delete/i.test(result.stderr)) {
      throw new NativeDeletionError('Agent 未确认原会话已删除。请检查 Agent 版本和会话状态。');
    }
  };

  return { ...target, remove: async () => {
    if (agent === 'antigravity') {
      const list = async () => {
        const result = await run(['conversations', 'list', '--limit', '0']);
        check(result);
        return result.stdout.split(/\r?\n/).find(line => line.trimStart().startsWith(id + ' '));
      };
      const row = await list();
      if (!row) throw new NativeDeletionError('Antigravity 的本机历史中找不到这条会话。');
      if (/\sactive\s/i.test(row)) throw new NativeDeletionError('请先在 Antigravity 中关闭这条会话。');
      check(await run(['conversations', 'clean', id, '--yes']));
      if (await list()) throw new NativeDeletionError('Antigravity 保留了这条会话，可能仍在使用或刚刚更新。');
      return;
    }
    const args = agent === 'codex' ? ['delete', id, '--force']
      : agent === 'opencode' ? ['session', 'delete', id] : ['--delete-session', id];
    const projectScoped = agent === 'gemini' || agent.startsWith('qoder');
    const result = await run(args, projectScoped ? cwd : undefined);
    if (agent === 'codex' && result.code !== 0) checkCodexWriter(id);
    check(result);
    if (!/^\s*(?:(?:successfully )?deleted (?:session|thread)\b|(?:session|thread)(?: .*?)? (?:successfully )?deleted\b|removed (?:session|thread)\b|已删除|删除成功)/im.test(result.stdout + '\n' + result.stderr)) {
      throw new NativeDeletionError('Agent 没有回报删除结果，Clab 保留了会话副本。');
    }
  } };
}

export async function nativeDeletionOptions(target?: Identity) {
  try {
    const plan = await resolvePlan(target);
    return { available: true, agent: plan.agent, target: `${plan.agent}:${plan.id}` };
  } catch (error) {
    if (error instanceof CodexBusyError) return { available: false, agent: 'codex', reason: error.message, reasonCode: 'codex_busy' };
    return { available: false, agent: target?.agent, reason: (error as Error).message };
  }
}

function removeImportedCopies(target: Identity) {
  const keys = [`${target.agent}:${target.id}`];
  const archive = openChatmemDatabase();
  if (archive) {
    try {
      const rows = archive.prepare(`SELECT conversation_id FROM conversations WHERE source_agent=? AND source_conversation_id=?`)
        .all(target.agent, target.id);
      for (const row of rows) keys.push(`chatmem:${row.conversation_id}`);
    } catch { /* Legacy sources may lack provenance. */ }
    finally { archive.close(); }
  }
  for (const key of keys) deleteLibraryConversation(key, true);
  return keys;
}

export async function deleteNativeConversation(target: Identity | undefined, confirmed: string | undefined, verify: () => Identity | undefined) {
  if (!target || confirmed !== `${target.agent}:${target.id}`) throw new NativeDeletionError('原会话已变更，请重新确认。');
  const plan = await resolvePlan(target);
  const key = `${plan.agent}:${plan.id}`;
  const sessionIds = linkedSessions(plan);
  const current = verify();
  if (!current || current.agent !== plan.agent || current.id !== plan.id || current.cwd !== plan.cwd ||
      nativeIdsDeleting.has(key) || sessionIds.some(isBusy)) throw new NativeDeletionError('会话状态已变更或正在使用，请刷新后再试。');
  nativeIdsDeleting.add(key);
  for (const id of sessionIds) sessionIdsDeleting.add(id);
  try {
    for (const id of sessionIds) await registry.getProvider(plan.agent)?.resetSession?.(id);
    await plan.remove();
    try {
      db.prepare('DELETE FROM group_member_sessions WHERE agent_id=? AND token=?').run(plan.agent, plan.id);
      db.prepare('UPDATE sessions SET sdk_session_id=NULL, sdk_thread_permission=NULL WHERE agent_id=? AND sdk_session_id=?').run(plan.agent, plan.id);
      return removeImportedCopies(plan);
    } catch (error) {
      console.error('[Native Session Deletion] Could not update Clab records:', error);
      throw new NativeDeletionError('Agent 已删除原会话，Clab 副本清理失败。可以单独删除 Clab 副本。', 500);
    }
  } finally {
    for (const id of sessionIds) sessionIdsDeleting.delete(id);
    nativeIdsDeleting.delete(key);
  }
}
