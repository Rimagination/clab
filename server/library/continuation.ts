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
import { historySummary, HISTORY_TOKEN_BUDGET } from '../history.js';
import { resolveModelForAgent } from '../model-routing.js';
import { libraryNativeIdentity } from '../native-conversation-delete.js';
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
function codexPermission(id: string): string | undefined {
  let state: DatabaseSync | undefined;
  try {
    const home = process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    state = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true });
    const thread = state.prepare('SELECT sandbox_policy, rollout_path FROM threads WHERE id = ?').get(id);
    if (typeof thread?.sandbox_policy !== 'string' || typeof thread.rollout_path !== 'string' ||
        !fs.existsSync(thread.rollout_path)) return;
    const policy = JSON.parse(thread.sandbox_policy);
    switch (policy?.type) {
      case 'managed': {
        // Newer Codex builds spell out the effective file-system and network rules.
        // Only a restricted, read-only policy is equivalent to Clab's plan mode.
        const files = policy.file_system;
        if (policy.network === 'restricted' && files?.type === 'restricted' &&
            Array.isArray(files.entries) && files.entries.length === 1 &&
            files.entries[0]?.access === 'read' && files.entries[0].path?.type === 'special' &&
            files.entries[0].path.value?.kind === 'root') {
          return 'plan';
        }
        return;
      }
      case 'read-only': return 'plan';
      case 'workspace-write': return 'acceptEdits';
      case 'danger-full-access':
      case 'disabled': return 'bypassPermissions';
    }
  } catch { /* Unknown sandbox or no local thread. Offer summary instead. */ }
  finally { state?.close(); }
}

const nativeAgents = new Set(['antigravity', 'deepseek-harness', 'codex', 'claude', 'pi', 'qoder', 'qoder-cn', 'workbuddy', 'zcode', 'opencode']);

export function localDraftId(key: string) {
  return 'local-' + createHash('sha256').update(key).digest('hex');
}

function inspect(key: string) {
  const row = getConversationMeta(key);
  if (!row || row.source === 'own') throw new ContinuationError('没有找到这条外部会话。', 404);
  const agentId = conversationAgent(row.agent, row.source);
  const identity = libraryNativeIdentity(key);
  // Display aliases such as zcode-codex are not interchangeable native ID namespaces.
  const origin = identity?.agent === agentId ? identity : undefined;
  const nativeKey = origin ? origin.agent + ':' + origin.id : null;
  const linked = sql.prepare(`SELECT session_id AS id FROM local_conversation_links
    WHERE conv_key = ? OR native_key = ? ORDER BY (conv_key = ?) DESC LIMIT 1`).get(key, nativeKey, key);
  const existing = linked ?? (origin && sql.prepare(`SELECT id FROM sessions
    WHERE kind = 'direct' AND agent_id = ? AND sdk_session_id = ?
    ORDER BY archived_at IS NULL DESC, updated_at DESC LIMIT 1`).get(origin.agent, origin.id));
  const cwd = row.project_dir || '';
  const missingCwd = !!cwd && !directoryExists(cwd);
  const nativePermission = origin && agentId === 'codex' ? codexPermission(origin.id) : undefined;
  const knownDir = origin && agentId === 'opencode' ? opencodeSessionDirectory(origin.id) : null;
  const store = origin && agentId === 'antigravity' ? antigravityStore(origin.id, cwd) : undefined;
  const native = !!origin && nativeAgents.has(agentId) && !missingCwd &&
    (agentId !== 'antigravity' || !!store) &&
    (agentId !== 'deepseek-harness' || acpHistoryAvailable(agentId, origin.id, cwd)) &&
    (agentId !== 'pi' || hasPiSession(origin.id, cwd)) &&
    (agentId !== 'opencode' || !!knownDir && !!cwd && sameDirectory(knownDir, cwd)) &&
    (agentId !== 'codex' || !!nativePermission) && (agentId !== 'claude' || !!cwd);
  const revision = createHash('sha256').update(JSON.stringify([row, nativeKey, native, nativePermission, missingCwd, store])).digest('hex');
  const plan: LocalContinuation = {
    key, draftId: localDraftId(key),
    active: nativeKey && (agentId === 'claude' || agentId === 'codex')
      ? nativeActivity().find(item => item.id === nativeKey && inNativeClient(item)) : undefined,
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
  for (const { role, content, ts } of messages) {
    if ((role !== 'user' && role !== 'assistant') || !content?.trim()) continue;
    last = Math.max(last + 1, Math.min(ts || last || start, end));
    result.push({
      id: randomUUID(), session_id: sessionId, role, content, model: null,
      author_agent_id: role === 'assistant' ? agent : null,
      created_at: new Date(last).toISOString(), tool_calls: null,
    });
  }
  if (!result.length) throw new ContinuationError('这条记录没有可以接续的对话。');
  return result;
}

/** Only called on explicit send. No transcript, origin ID or handoff prompt is accepted from the client. */
export function prepareContinuation(key: string, input: Record<string, unknown>) {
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
    if (useNative && plan.active) throw new ContinuationError('原客户端仍在处理这条会话，请先跟进原会话。');
    const { messages } = getConversation(key);
    const sessionId = randomUUID();
    const rows = historyRows(sessionId, plan.agentId, messages, row.created_at || Date.now());
    const project = cwd ? db.getOrCreateProject(cwd) : undefined;
    const sessionModel = resolveModelForAgent(agentId, model) ?? '';
    const title = row.title?.trim() || rows[0].content.slice(0, 80);
    db.createSession({
      id: sessionId, title,
      model: sessionModel, agent_id: agentId, kind: 'direct', agent_ids: null, orchestration: null,
      sdk_session_id: useNative ? origin!.id : null,
      permission_mode: permissionMode, reasoning_effort: reasoningEffort || null,
      scenario_id: null, system_prompt: null, cwd: cwd || null, project_id: project?.id ?? null,
      created_at: rows[0].created_at, updated_at: new Date().toISOString(),
    });
    for (const message of rows) db.createMessage(message);
    if (useNative && plan.nativePermission) db.updateSession(sessionId, { sdk_thread_permission: permissionMode });
    if (!useNative) {
      const summary = historySummary(db.getMessagesBySession(sessionId), {
        tokenBudget: target.kind === 'http' ? HISTORY_TOKEN_BUDGET : undefined,
      });
      if (!summary) throw new ContinuationError('没有可用于交接的对话内容。');
      db.updateSession(sessionId, { handoff_context: summary });
      if (agentId !== plan.agentId) db.createSessionSwitch({
        sessionId, kind: 'agent', fromAgentId: plan.agentId, toAgentId: agentId,
        toModel: sessionModel, handoffSummary: summary,
      });
    }
    sql.prepare('INSERT INTO local_conversation_links (conv_key, native_key, session_id, native_store, imported_through) VALUES (?, ?, ?, ?, ?)')
      .run(key, nativeKey, sessionId, useNative && store ? store : null, messages.at(-1)?.seq ?? -1);
    return { sessionId, created: true, mode: useNative ? 'native' : 'summary',
      model: sessionModel, title, projectId: project?.id, createdAt: rows[0].created_at };
  });
}
