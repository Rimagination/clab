import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { conversationAgent } from '../../shared/conversation-agent.js';
import { usesOriginalThread, type LocalContinuation } from '../../shared/local-continuation.js';
import sql, * as db from '../db.js';
import { isPermissionMode } from '../../shared/scenarios.js';
import { modeUnavailable } from '../agents/permissions.js';
import { registry } from '../agents/registry.js';
import { acpHistoryAvailable, antigravityStore } from './acp-history.js';
import { hasPiSession, opencodeSessionDirectory, sameDirectory } from '../dangling.js';
import { directHandoff, directScope } from '../direct-member-sessions.js';
import { withoutAttachmentPaths } from '../handoff-attachments.js';
import { resolveModelForAgent } from '../model-routing.js';
import { librarySourceIdentity } from '../native-conversation-delete.js';
import { findDef } from '../agents/definitions.js';
import { museEntries } from './database-history.js';
import { listedHistory } from './connected-history.js';
import { validArchiveId } from '../agents/session-capabilities.js';
import { fileVersion, nativeThreadBusy, transcript } from './thread-guard.js';
import { getConversation, getConversationMeta, type LibraryMessage } from './store.js';
import { nativeActivity } from './native-activity.js';
import { inNativeClient } from '../../shared/native-activity.js';

export class ContinuationError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

function directoryExists(cwd: string) {
  try { return path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch { return false; }
}

// Codex resumes with the original thread's sandbox. Never inherit broader permissions
// just because a thread ID happens to be present in the archive.
type AccessRule = { access?: string; path?: { type?: string; value?: { kind?: string }; path?: unknown } };

function readOnlyRule(rule: AccessRule) {
  if (rule?.access !== 'read') return false;
  const p = rule.path;
  return p?.type === 'special' ? ['root', 'tmpdir', 'slash_tmp'].includes(p.value?.kind ?? '')
    : p?.type === 'path' && typeof p.path === 'string' && path.isAbsolute(p.path);
}

function codexPermission(id: string, cwd: string): LocalContinuation['nativePermission'] {
  let state: DatabaseSync | undefined;
  try {
    const home = process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    state = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true });
    const hasCwd = state.prepare('PRAGMA table_info(threads)').all().some(col => col.name === 'cwd');
    const thread = state.prepare(`SELECT sandbox_policy, rollout_path${hasCwd ? ', cwd' : ''} FROM threads WHERE id = ?`).get(id);
    if (!directoryExists(cwd)) return;
    if (hasCwd) {
      if (typeof thread?.cwd !== 'string' || !directoryExists(thread.cwd)) return;
      const from = fs.realpathSync.native(thread.cwd);
      const to = fs.realpathSync.native(cwd);
      if (process.platform === 'win32' ? !sameDirectory(from, to) : from !== to) return;
    }
    if (typeof thread?.sandbox_policy !== 'string' || typeof thread.rollout_path !== 'string' ||
        !fs.existsSync(thread.rollout_path)) return;
    const policy = JSON.parse(thread.sandbox_policy);
    switch (policy?.type) {
      case 'managed': {
        // Newer Codex builds spell out the effective file-system and network rules.
        // Only a restricted, read-only policy is equivalent to Clab's plan mode.
        const files = policy.file_system;
        if (policy.network === 'restricted' && files?.type === 'restricted' &&
            Array.isArray(files.entries) && files.entries.every(readOnlyRule) &&
            files.entries.some((entry: AccessRule) =>
              entry.path?.type === 'special' && entry.path.value?.kind === 'root')) {
          return 'plan';
        }
        return;
      }
      case 'read-only': return policy.network_access || policy.networkAccess ? undefined : 'plan';
      case 'workspace-write': return 'acceptEdits';
      case 'danger-full-access':
      case 'disabled': return 'bypassPermissions';
    }
  } catch { /* Unknown sandbox or no local thread. Offer summary instead. */ }
  finally { state?.close(); }
}

export function localDraftId(key: string) {
  return 'local-' + createHash('sha256').update(key).digest('hex');
}

function currentSource(source: NonNullable<ReturnType<typeof transcript>>) {
  try {
    const file = fs.lstatSync(source.filename);
    if (!file.isFile()) return false;
    // Indexed files are refreshed on selection. Never attach a different
    // file inserted at the same path between preview and send.
    return !/^\d+:[\d.]+$/.test(source.version) || fileVersion(file) === source.version;
  } catch { return false; }
}

function inspect(key: string) {
  const row = getConversationMeta(key);
  if (!row || row.source === 'own') throw new ContinuationError('没有找到这条外部会话。', 404);
  const agentId = conversationAgent(row.agent, row.source);
  const identity = librarySourceIdentity(key);
  // Display aliases such as zcode-codex are not interchangeable native ID namespaces.
  const origin = identity?.agent === agentId && validArchiveId(agentId, identity.id) ? identity : undefined;
  const nativeKey = origin ? origin.agent + ':' + origin.id : null;
  const linked = sql.prepare(`SELECT session_id AS id FROM local_conversation_links
    WHERE conv_key = ? OR native_key = ? ORDER BY (conv_key = ?) DESC LIMIT 1`).get(key, nativeKey, key);
  const existing = linked ?? (origin && sql.prepare(`SELECT id FROM sessions
    WHERE kind = 'direct' AND agent_id = ? AND sdk_session_id = ?
    ORDER BY archived_at IS NULL DESC, updated_at DESC LIMIT 1`).get(origin.agent, origin.id));
  const cwd = row.project_dir || '';
  const missingCwd = !!cwd && !directoryExists(cwd);
  const nativePermission = origin && agentId === 'codex' ? codexPermission(origin.id, cwd) : undefined;
  const source = nativeKey ? transcript(nativeKey) : undefined;
  const spec = findDef(agentId)?.localHistory;
  const database = (source ? source.filename.endsWith('.db') : spec?.format === 'opencode')
    ? spec?.openCodeStore : undefined;
  const knownDir = origin && database ? opencodeSessionDirectory(origin.id, database) : null;
  const store = origin && agentId === 'antigravity' ? antigravityStore(origin.id, cwd) : undefined;
  const provider = registry.getProvider(agentId);
  const listing = listedHistory(key, agentId, cwd);
  let indexMatches = true;
  if (origin && listing?.origin === 'muse') {
    try { indexMatches = museEntries(origin.id).some(entry => sameDirectory(entry.cwd,cwd)); }
    catch { indexMatches = false; }
  }
  const support = provider?.canResumeLocal ? provider.canResumeLocal() : spec?.targeted ? undefined : true;
  const scope = origin && directScope({ system_prompt: null, scenario_id: null }, agentId,
    provider?.descriptor.kind, cwd || process.cwd(), 'default')?.();
  const busy = origin ? nativeThreadBusy(agentId, origin.id) : undefined;
  const sourceCurrent = !source || (!!busy || currentSource(source));
  const missingThread = !indexMatches || !sourceCurrent || !!database && !knownDir ||
    (!!origin && agentId === 'pi' && !hasPiSession(origin.id, cwd)) ||
    (!!origin && agentId === 'antigravity' && !store) ||
    (!!origin && agentId === 'deepseek-harness' && !listing?.matches && !acpHistoryAvailable(agentId, origin.id, cwd)) ||
    (spec?.format === 'gemini' && !source && row.source === 'chatmem');
  const directoryMismatch = !!knownDir && (!cwd || !sameDirectory(knownDir, cwd));
  const candidate = !!origin && !!scope && !missingCwd && !missingThread && !directoryMismatch && listing?.matches !== false &&
    (!spec?.targeted || !!listing?.matches && key === nativeKey) &&
    (!source || (source.verified !== 0 && (spec?.format !== 'cursor' || source.verified === 1))) &&
    (agentId !== 'codex' || !!nativePermission) && (agentId !== 'claude' || !!cwd);
  const native = candidate && support === true;
  const needsCheck = candidate && support === undefined && !!provider?.checkLocalResume;
  const nativeOnly = !row.message_count && (!!listing || !!source?.verified);
  const revision = createHash('sha256').update(JSON.stringify([row, nativeKey, native || needsCheck,
    nativeOnly, nativePermission, missingCwd, store, scope, source?.version])).digest('hex');
  const plan: LocalContinuation = {
    key, draftId: localDraftId(key),
    active: nativeKey && (agentId === 'claude' || agentId === 'codex')
      ? nativeActivity().find(item => item.id === nativeKey && inNativeClient(item)) : undefined,
    busy: (native || needsCheck) ? busy : undefined,
    needsCheck, nativeOnly, targeted: spec?.targeted && !!listing,
    problem: native || needsCheck ? undefined : listing?.matches === false ? 'account'
      : missingThread ? 'missingThread' : directoryMismatch ? 'directory'
      : support === false ? 'unsupported' : 'unverified',
    revision, agentId, cwd, missingCwd, native, nativePermission,
    antigravityDesktop: store === 'antigravity' || undefined,
    sessionId: typeof existing?.id === 'string' ? existing.id : undefined,
  };
  return { plan, origin, nativeKey, row, store };
}

export function previewContinuation(key: string) {
  return inspect(key).plan;
}

export function linkedConversationKeys(sessions: db.DbSession[]) {
  const keys = new Set<string>();
  for (const link of sql.prepare('SELECT conv_key, native_key FROM local_conversation_links').all()) {
    keys.add(String(link.conv_key));
    if (link.native_key) keys.add(String(link.native_key));
  }
  for (const s of sessions) {
    if (s.kind === 'direct' && s.agent_id && s.sdk_session_id) keys.add(s.agent_id + ':' + s.sdk_session_id);
  }
  return [...keys];
}

function historyRows(sessionId: string, agent: string, messages: LibraryMessage[], start: number): db.DbMessageInput[] {
  const result: db.DbMessageInput[] = [];
  // Keep the archival sequence even if multiple entries have equal, missing or skewed clocks.
  const end = Date.now() - messages.length - 1;
  let last = 0;
  for (const { role, content: raw, segments, ts } of messages) {
    if (role !== 'user' && role !== 'assistant') continue;
    // Library previews may flatten reasoning, tool output and errors into content.
    const content = segments?.length ? segments.filter(s => s.kind === 'text').map(s => s.text).join('\n') : raw;
    if (!content?.trim() || (role === 'assistant' && segments?.some(s => s.kind === 'error'))) continue;
    last = Math.max(last + 1, Math.min(ts || last || start, end));
    result.push({
      id: randomUUID(), session_id: sessionId, role, content, model: null,
      author_agent_id: role === 'assistant' ? agent : null,
      created_at: new Date(last).toISOString(), tool_calls: null,
    });
  }
  if (!result.length) throw new ContinuationError('这条记录没有可以接续的对话。');
  return withoutAttachmentPaths(result);
}

// Network and process startup stay outside the transaction. Re-read the
// original binding, scope and revision before committing the import.
export async function continueSelectedHistory(key: string, input: Record<string, unknown>) {
  const { plan, origin } = inspect(key);
  if (!plan.sessionId && plan.revision === input.revision && origin && !plan.busy && !plan.active &&
      usesOriginalThread(plan, String(input.agentId), String(input.cwd), String(input.permissionMode))) {
    const provider = registry.getProvider(plan.agentId);
    if (provider?.checkLocalResume) {
      let supported: boolean;
      try { supported = await provider.checkLocalResume(origin.id, plan.cwd); }
      catch (err) { throw new ContinuationError(plan.targeted ? (err as Error).message : '未能连接原助手，已保留草稿。请检查连接后重试。'); }
      if (!supported || provider !== registry.getProvider(plan.agentId)) {
        throw new ContinuationError('原助手当前无法续接这条会话，已保留草稿。请核对续接提示。');
      }
      return prepareContinuation(key, input, provider);
    }
  }
  return prepareContinuation(key, input);
}

/** Only called on explicit send. No transcript, origin ID or handoff prompt is accepted from the client. */
export function prepareContinuation(key: string, input: Record<string, unknown>, verified?: ReturnType<typeof registry.getProvider>) {
  return db.withTransaction(() => {
    const { plan, row, origin, nativeKey, store } = inspect(key);
    if (plan.sessionId) return { sessionId: plan.sessionId, created: false };
    if (input.revision !== plan.revision) throw new ContinuationError('本机历史或运行环境已变化，请刷新后重试。');
    const { agentId, cwd, permissionMode, model, reasoningEffort } = input;
    if (typeof agentId !== 'string' || typeof cwd !== 'string' || typeof model !== 'string' ||
        !isPermissionMode(permissionMode) ||
        (reasoningEffort != null && typeof reasoningEffort !== 'string')) {
      throw new ContinuationError('请检查续聊设置。', 400);
    }
    if ((cwd && !directoryExists(cwd)) || (plan.missingCwd && !cwd)) {
      throw new ContinuationError('原工作目录不可用，请选择有效目录。');
    }
    const target = registry.get(agentId);
    if (!target || !target.status.installed || !registry.getProvider(agentId)) {
      throw new ContinuationError('请先连接这个助手，或选择其他助手。');
    }
    const reason = modeUnavailable(target, { permissionMode },
      target.status.version, target.status.nativeAutoApproval);
    if (reason) throw new ContinuationError(reason, 400);
    const useNative = usesOriginalThread(plan, agentId, cwd, permissionMode);
    if (useNative && plan.busy) throw new ContinuationError(plan.busy === 'recent'
      ? '检测到原会话最近有写入，请稍后再试。' : '原会话正在处理中，请稍后再试。');
    if (useNative && plan.active) throw new ContinuationError('原客户端仍在处理这条会话，请先跟进原会话。');
    if (useNative && plan.needsCheck && verified !== registry.getProvider(agentId)) {
      throw new ContinuationError('请先确认原助手的续接能力。');
    }
    if (!useNative && plan.nativeOnly) throw new ContinuationError('原助手未提供历史正文，只能在原会话中续接。');
    const { messages } = getConversation(key);
    const sessionId = randomUUID();
    const rows = plan.nativeOnly ? [] : historyRows(sessionId, plan.agentId, messages, row.created_at || Date.now());
    const createdAt = rows[0]?.created_at ?? new Date().toISOString();
    const project = cwd ? db.getOrCreateProject(cwd) : undefined;
    const sessionModel = resolveModelForAgent(agentId, model) ?? '';
    const title = row.title?.trim() || rows[0]?.content.slice(0, 80) || target.name;
    const session = db.createSession({
      id: sessionId, title,
      model: sessionModel, agent_id: agentId, kind: 'direct', agent_ids: null, orchestration: null,
      sdk_session_id: useNative ? origin!.id : null,
      permission_mode: permissionMode, reasoning_effort: reasoningEffort || null,
      scenario_id: null, system_prompt: null, cwd: cwd || null, project_id: project?.id ?? null,
      created_at: createdAt, updated_at: new Date().toISOString(),
    });
    for (const message of rows) db.createMessage(message);
    const scope = useNative ? directScope(session, agentId, target.kind)?.() : null;
    if (useNative) {
      if (!scope) throw new ContinuationError('无法确认原会话的运行环境，已停止续接。');
      db.updateSession(sessionId, { sdk_thread_permission: permissionMode });
    } else {
      const { handoff_context: summary, handoffPreview } = directHandoff(session, agentId, target.kind,
        session.cwd, registry.getProvider(agentId), sessionModel);
      if (!summary) throw new ContinuationError('没有可用于交接的对话内容。');
      db.updateSession(sessionId, { handoff_context: summary });
      if (agentId !== plan.agentId) db.createSessionSwitch({
        sessionId, kind: 'agent', fromAgentId: plan.agentId, toAgentId: agentId,
        toModel: sessionModel, handoffSummary: summary, handoffPreview,
      });
    }
    sql.prepare(`INSERT INTO local_conversation_links
      (conv_key, native_key, session_id, native_store, imported_through, imported_tail_id, native_scope)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(key, nativeKey, sessionId, useNative && store ? store : null, messages.at(-1)?.seq ?? -1,
        rows.at(-1)?.id ?? '', scope ?? null);
    return { sessionId, created: true, mode: useNative ? 'native' : 'summary',
      model: sessionModel, title, projectId: project?.id, createdAt };
  });
}
