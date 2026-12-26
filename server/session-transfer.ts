import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Express } from 'express';
import { splitChatAttachments } from '../shared/pasted-image.js';
import type { TransferPreview, TransferResult, TransferSelection } from '../shared/session-transfer.js';
import db, { createMessage, createSession, getSession, updateSession, withTransaction } from './db.js';
import type { FleetTransport } from './fleet-transport.js';
import { recordOperation, registerOperationRecovery } from './fleet-recovery.js';
import type { OperationStatus } from '../shared/fleet-recovery.js';
import { historySummary } from './history.js';
import { isSessionWorkActive } from './run-hub.js';
import { sessionMoving } from './workspace-activity.js';
import { linkReviewWorkspace, rememberWorktree } from './worktree-review.js';
import {
  captureWorkspace, hasOnlyFields, inspectTarget, MAX_TRANSFER, safeTransferText, validateWorkspace,
  withRestoredWorkspace, type WorkspaceDelta,
} from './transfer-workspace.js';

type TransferMessage = { role: 'user' | 'assistant'; content: string; author: string | null; createdAt: string };
type Bundle = {
  version: 1;
  title: string;
  kind: 'direct' | 'group';
  agents: string[];
  messages: TransferMessage[];
  redactions: number;
  workspace: WorkspaceDelta | null;
};
type Source = Pick<TransferSelection, 'sessionId' | 'withWorkspace'>;
type Inspection = { digest: string; directory: string; head: string | null };
type Ticket = { ticket: string; directory: string };
type Receipt = Omit<TransferResult, 'hostId'>;
const agent = (id: unknown) => typeof id === 'string' && /^[\w.:-]{1,120}$/.test(id)
  && !safeTransferText(id).redactedCount;
const digestOf = (bundle: Bundle) => createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const messageLimit = 2 * 1024 * 1024;

function validateBundle(bundle: Bundle) {
  if (!hasOnlyFields(bundle, ['version', 'kind', 'agents', 'title', 'workspace', 'messages', 'redactions'])
    || bundle.version !== 1 || !['direct', 'group'].includes(bundle.kind)
    || !Array.isArray(bundle.agents) || bundle.agents.length < 1 || bundle.agents.length > (bundle.kind === 'direct' ? 1 : 32)
    || !bundle.agents.every(agent) || typeof bundle.title !== 'string' || bundle.title.length > 1024
    || safeTransferText(bundle.title).redactedCount || !Number.isSafeInteger(bundle.redactions) || bundle.redactions < 0
    || !Array.isArray(bundle.messages)) throw new Error('会话迁移包格式或版本无效。');
  if (bundle.messages.length > 1000 || bytesOf(bundle.messages) > messageLimit || bytesOf(bundle) > MAX_TRANSFER) {
    throw new Error('迁移包上限 12 MiB，消息上限 1000 条、2 MiB。');
  }
  for (const message of bundle.messages) {
    if (!hasOnlyFields(message, ['role', 'content', 'author', 'createdAt'])
      || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string'
      || (message.author !== null && !agent(message.author)) || typeof message.createdAt !== 'string'
      || message.createdAt.length > 40 || !Number.isFinite(Date.parse(message.createdAt))
      || safeTransferText(message.content).redactedCount || splitChatAttachments(message.content)) {
      throw new Error('会话包含无法安全迁移的消息。');
    }
  }
  if (bundle.workspace !== null) validateWorkspace(bundle.workspace);
}

function ensureIdle(id: string) {
  if (sessionMoving(id) || isSessionWorkActive(id)) throw new Error('来源会话正在运行，请等任务结束后再迁移。');
}

async function exportSession({ sessionId, withWorkspace }: Source): Promise<Bundle> {
  if (typeof sessionId !== 'string' || !sessionId || typeof withWorkspace !== 'boolean') throw new Error('无效的来源会话。');
  const session = getSession(sessionId);
  if (!session) throw new Error('找不到来源会话。');
  ensureIdle(sessionId);
  if (withWorkspace && !session.cwd) throw new Error('请先为来源会话指定 Git 工作目录，或仅迁移会话。');
  const workspace = withWorkspace ? await captureWorkspace(session.cwd!) : null;
  ensureIdle(sessionId);
  const current = getSession(sessionId);
  if (!current || current.cwd !== session.cwd || current.updated_at !== session.updated_at
    || current.title !== session.title || current.agent_id !== session.agent_id || current.agent_ids !== session.agent_ids) {
    throw new Error('来源会话已变化，请重新预览。');
  }
  const totals = db.prepare('SELECT COUNT(*) AS count, SUM(length(CAST(content AS BLOB))) AS bytes FROM messages WHERE session_id=?')
    .get(sessionId) as { count: number; bytes: number };
  if (totals.count > 1000 || totals.bytes > messageLimit) throw new Error('消息上限 1000 条、2 MiB。');
  const rows = db.prepare('SELECT role,content,author_agent_id AS author,created_at AS createdAt FROM messages WHERE session_id=? ORDER BY created_at,rowid')
    .all(sessionId) as TransferMessage[];
  const title = safeTransferText(session.title);
  let redactions = title.redactedCount;
  const messages = rows.map(row => {
    const attachment = splitChatAttachments(row.content);
    const result = safeTransferText(attachment?.text ?? row.content);
    redactions += result.redactedCount + (attachment?.files.length ?? 0);
    return { ...row, content: result.text || '[内容已省略]' };
  });
  const group = session.kind === 'group';
  const bundle: Bundle = {
    version: 1, title: title.text || '迁移的会话', kind: group ? 'group' : 'direct',
    agents: group ? JSON.parse(session.agent_ids || '[]') : [session.agent_id || 'codex'],
    messages, redactions, workspace,
  };
  validateBundle(bundle);
  return bundle;
}

const importing = new Set<string>();

function importStatus(ticket: string): OperationStatus {
  const row = db.prepare('SELECT sessionId,cwd,branch,complete FROM session_imports WHERE ticket=?').get(ticket);
  if (!row) return { state: 'missing' };
  const sessionId = String(row.sessionId);
  const cwd = typeof row.cwd === 'string' ? row.cwd : null;
  const branch = typeof row.branch === 'string' ? row.branch : null;
  if (row.complete) return getSession(sessionId)
    ? { state: 'complete', sessionId, cwd, branch } : { state: 'deleted' };
  if (importing.has(ticket)) return { state: 'pending' };
  return { state: 'interrupted', cwd: cwd && existsSync(cwd) ? cwd : null, branch };
}

async function importSession(bundle: Bundle, target: Inspection, ticket: string): Promise<Receipt> {
  validateBundle(bundle);
  if (target.digest !== digestOf(bundle) || target.head !== (bundle.workspace?.head ?? null)) {
    throw new Error('迁移包与预览不一致。');
  }
  const id = randomUUID();
  db.prepare('INSERT INTO session_imports(ticket,sessionId) VALUES(?,?)').run(ticket, id);
  importing.add(ticket);
  const planned = (cwd: string, branch: string) => {
    db.prepare('UPDATE session_imports SET cwd=?,branch=? WHERE ticket=?').run(cwd, branch, ticket);
  };
  const save = (cwd: string | null, branch: string | null) => withTransaction(() => {
    const group = bundle.kind === 'group';
    const now = new Date().toISOString();
    createSession({
      id, title: bundle.title, model: '', agent_id: group ? null : bundle.agents[0],
      sdk_session_id: null, kind: bundle.kind, agent_ids: group ? JSON.stringify(bundle.agents) : null,
      orchestration: group ? 'dispatch' : null, cwd, reasoning_effort: null, scenario_id: null,
      system_prompt: null, permission_mode: 'default', created_at: now, updated_at: now,
    });
    const messages = bundle.messages.map(m => createMessage({
      id: randomUUID(), session_id: id, role: m.role, content: m.content, model: null,
      author_agent_id: m.author, created_at: m.createdAt, tool_calls: null,
    }));
    const handoff = historySummary(messages, { paths: bundle.workspace?.files.map(f => f.path) });
    if (handoff) updateSession(id, { handoff_context: handoff });
    if (cwd && branch && bundle.workspace) {
      rememberWorktree('session', id, { baseDir: target.directory }, {
        agentId: bundle.agents[0], dir: cwd, branch, baseCommit: bundle.workspace.head,
      });
      linkReviewWorkspace(cwd, id);
    }
    db.prepare('UPDATE session_imports SET complete=1 WHERE ticket=?').run(ticket);
    return { sessionId: id, cwd, branch };
  });
  try {
    return bundle.workspace ? await withRestoredWorkspace(target.directory, bundle.workspace, id, save, planned) : save(null, null);
  } finally { importing.delete(ticket); }
}

// No stored payloads. Both the controller and the receiving host bind a short-lived
// one-use handle to the preview. Confirmation re-exports the source to detect drift.
function tickets<T>() {
  const entries = new Map<string, { expires: number; value: T }>();
  return {
    issue(value: T) {
      const id = randomUUID();
      if (entries.size >= 64) entries.delete(entries.keys().next().value!);
      entries.set(id, { expires: Date.now() + 300_000, value });
      return id;
    },
    take(id: string) {
      const entry = entries.get(id);
      entries.delete(id);
      if (!entry || Date.now() > entry.expires) throw new Error('迁移预览已过期或已使用，请重新预览。');
      return entry.value;
    },
  };
}

export function registerSessionTransferRoutes(app: Express, transport: FleetTransport) {
  db.exec('CREATE TABLE IF NOT EXISTS session_imports (' +
    'ticket TEXT PRIMARY KEY,sessionId TEXT NOT NULL UNIQUE,cwd TEXT,branch TEXT,complete INTEGER NOT NULL DEFAULT 0)');
  registerOperationRecovery(app, 'transfer', transport, importStatus);
  const inspections = tickets<Inspection>();
  const confirmations = tickets<{ selection: TransferSelection; ticket: string; digest: string }>();
  const peer = {
    export: exportSession,
    async inspect({ directory, head, digest }: Inspection): Promise<Ticket> {
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('迁移校验值无效。');
      const root = head === null ? '' : await inspectTarget(directory, head);
      return { ticket: inspections.issue({ directory: root, head, digest }), directory: root };
    },
    async import({ ticket, bundle }: { ticket: string; bundle: Bundle }) {
      return importSession(bundle, inspections.take(ticket), ticket);
    },
  };
  const connected = (id: string) => id === 'local' || transport.hosts().some(host => host.id === id);
  async function call<K extends keyof typeof peer>(host: string, action: K, input: Parameters<typeof peer[K]>[0])
    : Promise<Awaited<ReturnType<typeof peer[K]>>> {
    if (!connected(host)) throw new Error('工作区已断开，请重新连接。');
    if (host === 'local') return await peer[action](input as never) as Awaited<ReturnType<typeof peer[K]>>;
    const response = await transport.request(host, '/api/session-transfer/peer/' + action, input);
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error((result as { error?: string })?.error || '工作区不支持迁移，请检查连接和版本。');
    return result as Awaited<ReturnType<typeof peer[K]>>;
  }
  async function read(selection: TransferSelection) {
    const { sourceHostId, sessionId, withWorkspace } = selection;
    const bundle = await call(sourceHostId, 'export', { sessionId, withWorkspace });
    if (sourceHostId !== 'local') validateBundle(bundle);
    if (!!bundle.workspace !== withWorkspace) throw new Error('迁移内容与选择不一致。');
    return bundle;
  }
  async function preview(selection: TransferSelection): Promise<TransferPreview> {
    if (typeof selection.sessionId !== 'string' || typeof selection.withWorkspace !== 'boolean'
      || !connected(selection.targetHostId) || selection.sourceHostId === selection.targetHostId) {
      throw new Error('请选择另一台已连接的目标机器。');
    }
    const bundle = await read(selection);
    const digest = digestOf(bundle);
    const workspace = bundle.workspace;
    // Before confirmation the destination sees the expected commit and digest only.
    const { ticket, directory } = await call(selection.targetHostId, 'inspect', {
      directory: workspace ? selection.targetDirectory?.trim() || '' : '', head: workspace?.head ?? null, digest,
    });
    if (!ticket || typeof ticket !== 'string' || typeof directory !== 'string') throw new Error('目标机器预览失败。');
    return {
      token: confirmations.issue({ selection, ticket, digest }), title: bundle.title, agents: bundle.agents,
      messageCount: bundle.messages.length, bytes: bytesOf(bundle), redactions: bundle.redactions,
      workspace: workspace && {
        head: workspace.head, directory, omitted: workspace.omitted, skipped: workspace.skipped,
        files: workspace.files.map(file => ({
          path: file.path,
          index: file.staged === null ? 'D' : file.added ? 'A' : file.staged ? 'M' : '',
          working: file.untracked ? '?' : file.working === null ? 'D' : file.working ? 'M' : '',
        })),
      },
    };
  }
  async function confirm({ token }: { token: string }): Promise<TransferResult> {
    const { selection, ticket, digest } = confirmations.take(token);
    const bundle = await read(selection);
    if (digestOf(bundle) !== digest) throw new Error('来源内容已变化，请重新预览。');
    recordOperation('transfer', token, selection.targetHostId, ticket, digest, selection);
    const receipt = await call(selection.targetHostId, 'import', { ticket, bundle });
    if (!receipt.sessionId || typeof receipt.sessionId !== 'string') throw new Error('请在目标机器检查迁移结果。');
    return { ...receipt, hostId: selection.targetHostId };
  }
  for (const [path, action] of Object.entries({
    'peer/export': peer.export, 'peer/inspect': peer.inspect, 'peer/import': peer.import, preview, confirm,
  })) {
    app.post('/api/session-transfer/' + path, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      try { res.json(await action(req.body)); }
      catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : '迁移失败。' }); }
    });
  }
}
