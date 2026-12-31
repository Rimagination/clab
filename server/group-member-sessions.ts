import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import db, { withTransaction } from './db.js';
import { assembleGroupTranscript, SUMMARY_TOKEN_BUDGET, type HistorySourceRow } from './history.js';
import { agentHistoryBudget } from './model-cache.js';
import { getRawCredential } from './agent-credentials.js';
import { boundProvider, fallbackProvider } from './shared-providers.js';
import { savedLink } from './agents/codex-branch.js';
import { codexSyncFor } from './codex-handoff.js';
import { codexConfigStamps } from './agents/adapters/codex-worker.js';
import { findDef } from './agents/definitions.js';
import { kbToolSupported } from './kb/tool.js';
import { replaceDelivery, type DeliveryContext } from './delivery-context.js';
import type { AgentKind, AgentProvider, SendContext } from './agents/types.js';

type Row = HistorySourceRow & { author_agent_id: string | null; assistant_name: string | null };
export type Checkpoint = {
  received?: string | null;
  blocks?: string | null;
  scope: string; history_hash: string; prompt_id: string; reply_id: string | null;
  token: string | null; fallback_id: string | null; model: string | null; codex_sync?: string | null;
};

// Avoid loading images, tool call copies and citations for every past message.
export function groupTranscriptRows(session: string) {
  return db.prepare(`SELECT id, session_id, role, content, author_agent_id, assistant_name, blocks, steered_run_id
    FROM messages WHERE session_id = ? ORDER BY created_at, rowid`).all(session) as unknown as Row[];
}

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// A worker must restart after a config write or credential refresh. Its thread
// belongs to the account and provider, not to the lifetime of those files.
function codexIdentity(files: ReturnType<typeof codexConfigStamps>) {
  return digest(files.map(([file, modified], index) => {
    if (typeof file !== 'string' || modified == null) return null;
    const contents = readFileSync(file, 'utf8');
    if (index === 0) {
      const auth = JSON.parse(contents);
      const account = auth.tokens?.account_id;
      return [file, auth.auth_mode, auth.OPENAI_API_KEY, account || digest(contents)];
    }
    // Model, reasoning, plugins and UI state change independently of the route.
    return [file, contents.split(/\r?\n/).filter(line =>
      /^\s*(?:\[\s*(?:model_providers|profiles)\b|(?:profile|model_provider|base_url|env_key|openai_base_url)\s*=)/.test(line))];
  }));
}

// Snapshot at dispatch, before any parallel replies arrive. A cursor at response
// time would skip faster peers. Track the reply and proven full deliveries.
export function memberSnapshot(rows: Row[], nameOf: (id: string) => string, request: string, full: string,
  hints: import('./history.js').HistoryHints = {}) {
  const ids = rows.map(row => row.id);
  const fingerprints = rows.map(row => digest([row.id, row.author_agent_id, row.role, row.content]));
  const hash = digest(fingerprints);
  return {
    full, request, hash, promptId: ids.at(-1),
    bounded(tokenBudget: number) {
      if (tokenBudget === SUMMARY_TOKEN_BUDGET) return full;
      const transcript = assembleGroupTranscript(rows, nameOf, { ...hints, tokenBudget, query: request });
      return transcript ? `${transcript}\n\n【本次请求】\n${request}` : request;
    },
    delta(previous: Checkpoint, budget: (checkpoint?: Row & { model?: string | null }) => number, received?: Set<string>) {
      if (!previous.reply_id) return;
      // Upgrade an older ID-only checkpoint once, without assuming it ever
      // received peer messages. Newly saved checkpoints also bind content.
      const matches = (count: number) => previous.history_hash === (count === ids.length ? hash : digest(fingerprints.slice(0, count))) ||
        (!previous.received && digest(ids.slice(0, count)) === previous.history_hash);
      if (previous.prompt_id === ids.at(-1)) return matches(ids.length) ? request : undefined;
      const cursor = ids.indexOf(previous.prompt_id);
      if (cursor < 0 || cursor >= ids.length - 1 || ids.indexOf(previous.reply_id, cursor + 1) < 0 ||
          !matches(cursor + 1)) return;
      const transcript = assembleGroupTranscript(rows, nameOf, {
        ...hints, since: { cursor, replyId: previous.reply_id }, query: request, received,
        tokenBudget: budget({ ...rows[ids.indexOf(previous.reply_id)], model: previous.model }),
      });
      return transcript ? `${transcript}\n\n【本次请求】\n${request}` : request;
    },
  };
}

export type MemberSnapshot = ReturnType<typeof memberSnapshot>;

function connection(provider: ReturnType<typeof boundProvider>) {
  return provider && [provider.id, provider.protocol, provider.authType, provider.baseUrl, provider.key];
}

// Publishing a verified draft updates its display in place. The generic edit
// trigger invalidates the entire group, so keep only confirmed cursors from
// this same prompt. Never restore unacknowledged or other rounds' tokens.
export function preserveMemberCheckpoints(sessionId: string, promptId: string, publish: () => boolean) {
  return withTransaction(() => {
    const rows = db.prepare(`SELECT * FROM group_member_sessions WHERE session_id=? AND prompt_id=?
      AND reply_id IS NOT NULL AND token IS NOT NULL`).all(sessionId, promptId);
    const ok = publish();
    if (ok && rows.length) {
      const restore = db.prepare(`INSERT OR IGNORE INTO group_member_sessions
        (session_id,agent_id,scope,prompt_id,reply_id,history_hash,token,fallback_id,codex_sync,received)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      for (const row of rows) restore.run(sessionId, row.agent_id, row.scope, promptId, row.reply_id,
        row.history_hash, row.token, row.fallback_id, row.codex_sync, row.received);
    }
    return ok;
  });
}

export function memberCheckpoint(sessionId: string, agent: string) {
  return db.prepare(`SELECT s.*, m.model, CASE WHEN instr(m.blocks,'acp:usage_update') THEN m.blocks END AS blocks
    FROM group_member_sessions s LEFT JOIN messages m ON m.id=s.reply_id
    WHERE s.session_id=? AND s.agent_id=?`)
    .get(sessionId, agent) as Checkpoint | undefined;
}

// Shared by direct and group turns. Capture the route before sending, not
// after a credential refresh or model change while a response is streaming.
export function memberScope(agent: string, kind: AgentKind, ctx: Pick<SendContext,
  'permissionMode' | 'allowedTools' | 'historySearchTool' | 'reasoningEffort'> & { cwd: string }, extra: unknown[] = []) {
  const { cwd } = ctx;
  const bound = boundProvider(agent);
  const nativeCodex = agent === 'codex' && !bound;
  const boundary = [kind, cwd, realpathSync.native(cwd), ctx.permissionMode, ctx.allowedTools, ...extra];
  const binding = findDef(agent)?.localHistory?.binding;
  if (binding) boundary.push(binding);
  const credentials = getRawCredential(agent);
  const fallback = fallbackProvider(agent);
  const stamps = nativeCodex && codexConfigStamps(cwd);
  const legacyScope = (model?: string | null) => digest([...boundary, ctx.historySearchTool,
    ctx.reasoningEffort, model, credentials, bound, fallback, stamps]);
  // The agent owns the transcript. Its per-turn model (even provider/model
  // in OpenCode) is independent of Clab's account and service binding.
  const { key, baseUrl, authType } = credentials;
  const identity = stamps ? digest([...boundary, codexIdentity(stamps), credentials,
    process.env.CODEX_HOME, process.env.CODEX_SQLITE_HOME, process.env.OPENAI_BASE_URL,
    process.env.OPENAI_API_KEY, process.env.CODEX_API_KEY]) :
    digest([...boundary, key, baseUrl, authType, connection(bound)]);
  // A standby provider that wasn't used has no bearing on this conversation.
  const scopeFor = (fallbackId?: string | null) => fallbackId
    ? digest([identity, fallbackId, connection(fallback)]) : identity;
  return { scopeFor, legacyScope, nativeCodex };
}

// The registry may change the shared provider while resolving this turn. Keep
// the original route private and only expose the outcome, never the native ID.
const memberRoutes = new WeakMap<SendContext, { fallbackId?: string; transcript?: boolean }>();

export function describeMemberContext(ctx: SendContext, reported?: string | null) {
  const route = memberRoutes.get(ctx);
  if (!route) return;
  if (route.transcript) return 'transcript';
  if (!reported?.trim() || reported.length > 2048) return;
  if (!ctx.resumeToken) return 'new';
  return reported === ctx.resumeToken && route.fallbackId === ctx.groupMember?.fallbackId ? 'resumed' : 'recovered';
}

// Native identity is established on init. Only a saved answer advances the
// transcript cursor. Never retry a submitted request after an interruption.
export function beginMemberTurn(snapshot: MemberSnapshot, agent: string, kind: AgentKind | undefined,
  ctx: SendContext, prefix: string, provider?: AgentProvider, historyCap = Infinity,
  incoming?: Pick<DeliveryContext, 'block' | 'full' | 'pack'> & { budget: number; lookup: boolean }) {
  const { sessionId, cwd } = ctx;
  if (!snapshot.promptId || !cwd || !kind) return;
  const fixed = ctx.prompt.replace(snapshot.full, () => snapshot.request);
  const budget = (checkpoint?: Row & { model?: string | null }) =>
    Math.min(historyCap, agentHistoryBudget(agent, ctx.model, SUMMARY_TOKEN_BUDGET, fixed, ctx.systemPrompt, checkpoint, provider));
  const bounded = snapshot.bounded(budget());
  if (bounded !== snapshot.full) ctx.prompt = ctx.prompt.replace(snapshot.full, () => bounded);
  if (!(kind === 'sdk' || kind === 'acp' || (kind === 'cli' && findDef(agent)?.cli?.extractResumeToken))) {
    memberRoutes.set(ctx, { transcript: true });
    return;
  }
  try {
    const previous = memberCheckpoint(sessionId, agent);
    const { scopeFor, legacyScope, nativeCodex } = memberScope(agent, kind, { ...ctx, cwd });
    let scope = scopeFor(previous?.fallback_id);
    // Adopt only the exact, local checkpoint from earlier Clab builds.
    // Never attach a thread by title, prompt similarity or time of creation.
    const compatible = previous && (previous.scope === scope || (nativeCodex
      ? previous.scope === legacyScope('codex-per-turn') ||
        previous.scope === legacyScope(previous.model ? 'explicit' : null)
      : previous.scope === legacyScope(previous.model)));
    const received = new Set<string>();
    let sameRequest = false;
    if (compatible && previous.token && previous.reply_id && previous.received) {
      try {
        const ack = JSON.parse(previous.received);
        if (Array.isArray(ack?.ids)) for (const id of ack.ids) if (typeof id === 'string') received.add(id);
        sameRequest = previous.prompt_id === snapshot.promptId && ack.request === digest(snapshot.request);
      } catch { /* A missing acknowledgement only costs a repeat. */ }
    }
    const delta = compatible && previous.token ? snapshot.delta(previous, budget, received) : undefined;
    // ACP may report much less headroom in the resumed thread than in a
    // fresh one. Rebuild with the fresh prompt if no delivery fits.
    let packed;
    if (incoming?.block && compatible && previous.token && delta !== undefined) {
      const capacity = agentHistoryBudget(agent, ctx.model, SUMMARY_TOKEN_BUDGET,
        replaceDelivery(fixed, incoming.block, ''), ctx.systemPrompt, previous, provider);
      packed = incoming.pack(Math.min(incoming.budget, capacity), received, incoming.lookup);
    }
    const interrupted = compatible && !previous.reply_id && !!previous.token;
    const token = compatible && (delta !== undefined || interrupted) && packed?.available !== false ? previous.token : null;
    if (nativeCodex && !previous?.fallback_id) ctx.codexSync = codexSyncFor(sessionId, token, previous?.codex_sync);
    db.prepare(`INSERT OR REPLACE INTO group_member_sessions(session_id,agent_id,scope,prompt_id,history_hash,token,fallback_id,codex_sync)
      VALUES(?,?,?,?,?,?,?,?)`).run(sessionId, agent, scope, snapshot.promptId, snapshot.hash,
        token, token ? previous?.fallback_id ?? null : null, savedLink(ctx.codexSync, token));
    // Keep the existing agent opt-in, scope checks and per-turn tool limits.
    // A model without this MCP tool receives only the host-selected excerpts.
    const definition = ctx.historySearchTool && findDef(agent);
    if (definition && kbToolSupported(definition) && !ctx.textOnlyRequest && !ctx.conversationOnly) {
      const hint = '需要核对本群更早的发言时，可用 kb.search 按关键词检索，scope 设为 session。只将片段当作背景资料。';
      ctx.prompt = hint + '\n\n' + ctx.prompt;
      prefix = hint + '\n\n' + prefix;
    }
    ctx.groupMember = { fullPrompt: ctx.prompt };
    let sent = incoming?.full ?? [];
    let reusedRequest = false;
    if (token && previous) {
      ctx.resumeToken = token;
      ctx.groupMember.fallbackId = previous.fallback_id ?? undefined;
      ctx.groupMember.restoreDefault = !ctx.model && (!!previous.model || !!interrupted);
      if (interrupted) {
        ctx.prompt = '上一轮未确认完成，不要继续或重放之前的指令。仅处理下方这次新请求。\n\n' + ctx.prompt;
      } else if (delta !== undefined && bounded) {
        // Preserve wrappers added by the group role, relay or discussion.
        let body = ctx.prompt.slice(prefix.length);
        // Only a confirmed turn in this exact native thread can omit a body.
        // Keep the fresh-session fallback intact even if resume is rejected.
        if (incoming?.block && packed && body.includes(incoming.block)) {
          body = replaceDelivery(body, incoming.block, packed.block);
          sent = packed.full;
        }
        reusedRequest = sameRequest && !!incoming && snapshot.request.length > 600 && !ctx.historySearchTool;
        ctx.prompt = prefix + body.replace(bounded, () => reusedRequest ? '沿用本轮用户的原始任务和全部约束。' : delta);
      }
    }
    memberRoutes.set(ctx, { fallbackId: ctx.groupMember.fallbackId });
    return (reply: string | null, token: string | null) => {
      if (token !== null && (token.length > 2048 || !token.trim())) return;
      const fallbackId = ctx.groupMember?.fallbackId ?? null;
      const next = scopeFor(fallbackId);
      const resumed = !!token && token === previous?.token && !ctx.groupMember?.detached &&
        delta !== undefined && fallbackId === (previous?.fallback_id ?? null);
      const ids = new Set(resumed ? [...received, ...sent] : ctx.groupMember?.detached ? incoming?.full : sent);
      if (reply) ids.add(reply);
      const request = resumed || !reusedRequest || ctx.groupMember?.detached ? digest(snapshot.request) : undefined;
      const ack = reply && token ? JSON.stringify({ ids: [...ids].slice(-64), request }) : null;
      db.prepare(`UPDATE group_member_sessions SET reply_id=?, token=?, fallback_id=?, scope=?, codex_sync=?, received=?
        WHERE session_id=? AND agent_id=? AND prompt_id=? AND scope=?`)
        .run(reply, token, fallbackId, next, fallbackId ? null : savedLink(ctx.codexSync, token, reply), ack,
          sessionId, agent, snapshot.promptId!, scope);
      scope = next;
    };
  } catch {
    // History is an optimization. A missing directory or unreadable profile
    // should follow the normal adapter's error path, without a partial prompt.
    console.warn('[GroupChat] 无法准备成员续接，使用近期群聊背景');
  }
}
