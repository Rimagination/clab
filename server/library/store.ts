/**
 * Clab 统一会话库存储。
 *
 * 目标：把「本应用自己的会话」「ZCode CLI 的历史会话」「ChatMem 已索引的
 * 外部历史」收进同一张表，供会话库页面浏览与全文检索。
 *
 * 设计取舍：
 *   - 独立 `library.db`，不碰主 `chat.db`：导入历史是写多读多、可随时重建的
 *     派生数据，重建成本为零；与业务库隔离后，删库/重建不影响会话与消息。
 *   - 中文检索用 FTS5 `trigram` 分词（unicode61 会把整句中文当一个 token）。
 *   - 导入采用「整会话替换」：同一 conv_key 先删旧消息再写新消息，避免增量
 *     对账的复杂度（单会话几百条消息，代价可接受）。
 */

import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dataDirPath } from '../paths.js';
import { CONVERSATION_AGENT_ALIASES, conversationAgent, conversationProjectKey, UNASSIGNED_CONVERSATION_PROJECT } from '../../shared/conversation-agent.js';
import { conversationExcerpt, isContextTitle } from '../../shared/conversation-preview.js';
import { CHAT_ATTACHMENT_ONLY_PROMPT } from '../../shared/pasted-image.js';

export interface LibraryConversation {
  conv_key: string;
  preview?: string | null;
  source: string;
  source_id: string;
  title: string | null;
  project_dir: string | null;
  agent: string | null;
  message_count: number;
  created_at: number | null;
  updated_at: number | null;
  archived?: number;
  pinned?: number;
}

export interface LibraryMessage {
  seq: number;
  role: string;
  author: string | null;
  content: string;
  ts: number | null;
  /**
   * 结构化段落（可选）：让历史会话能像聊天一样渲染 —— 正文用富文本，
   * 思考/工具调用默认折叠。ZCode 来自 part 表，本应用来自 messages.blocks；
   * ChatMem 只有纯文本，保持 null。
   */
  segments?: LibrarySegment[] | null;
}

/** 历史会话里的一条「过程」或正文段落。刻意保持扁平，避免历史视图依赖运行时的块模型。 */
export type LibrarySegment =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | {
      kind: 'tool';
      name: string;
      input?: unknown;
      output?: string;
      status?: string;
      title?: string;
    }
  | { kind: 'error'; text: string };

export interface LibrarySearchHit {
  conv_key: string;
  title: string | null;
  source: string;
  project_dir: string | null;
  agent: string | null;
  updated_at: number | null;
  snippet: string;
}

let db: DatabaseSync | null = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conv (
  conv_key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT,
  project_dir TEXT,
  agent TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_conv_updated ON conv(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conv_source ON conv(source);
CREATE INDEX IF NOT EXISTS idx_conv_project ON conv(project_dir);
CREATE TABLE IF NOT EXISTS msg (
  conv_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  author TEXT,
  content TEXT NOT NULL,
  ts INTEGER,
  PRIMARY KEY (conv_key, seq)
);
CREATE INDEX IF NOT EXISTS idx_msg_conv ON msg(conv_key);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS local_usage (
  conv_key TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  receipts TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS purge_local_usage AFTER DELETE ON conv
BEGIN DELETE FROM local_usage WHERE conv_key=OLD.conv_key; END;
-- A transcript's path is never taken from a request or from message text.
CREATE TABLE IF NOT EXISTS acp_history_pending (
  conv_key TEXT PRIMARY KEY, scope TEXT NOT NULL, updated INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS purge_acp_history AFTER DELETE ON conv
BEGIN DELETE FROM acp_history_pending WHERE conv_key=OLD.conv_key; END;
CREATE TABLE IF NOT EXISTS native_transcript (
  native_key TEXT PRIMARY KEY, conv_key TEXT NOT NULL, filename TEXT NOT NULL,
  version TEXT NOT NULL, last_role TEXT, pending INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS transcript_conv ON native_transcript(conv_key);
CREATE TRIGGER IF NOT EXISTS purge_native_transcript AFTER DELETE ON conv
BEGIN DELETE FROM native_transcript WHERE conv_key=OLD.conv_key; END;
CREATE TABLE IF NOT EXISTS deleted_conversation (
  conv_key TEXT PRIMARY KEY
);
`;

/**
 * S7：论文与句子级证据（来自 ScanSci 的 evidence.libraries）。
 *
 * 与 conv/msg 分表：论文不是「对话」，是**外部证据源**；句子级 span 是
 * 引用与核验的最小单位。FTS 用 trigram，中英文句子都能按子串召回。
 */
const PAPER_SCHEMA = `
CREATE TABLE IF NOT EXISTS paper (
  paper_id    TEXT PRIMARY KEY,
  title       TEXT,
  doi         TEXT,
  year        INTEGER,
  source_path TEXT,
  summary     TEXT,
  keywords    TEXT,
  span_count  INTEGER NOT NULL DEFAULT 0,
  source_version TEXT,
  content_hash   TEXT,
  source_kind    TEXT,
  license        TEXT,
  reference_count INTEGER NOT NULL DEFAULT 0,
  citation_count  INTEGER NOT NULL DEFAULT 0,
  added_at    INTEGER,
  updated_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_paper_year ON paper(year);
CREATE INDEX IF NOT EXISTS idx_paper_doi ON paper(doi);
CREATE TABLE IF NOT EXISTS paper_span (
  span_id        TEXT PRIMARY KEY,
  paper_id       TEXT NOT NULL,
  section        TEXT,
  section_kind   TEXT,
  section_path   TEXT,
  anchor         TEXT,
  sentence_index INTEGER,
  char_start     INTEGER,
  char_end       INTEGER,
  source_locator TEXT,
  block_id       TEXT,
  block_type     TEXT,
  metadata_json  TEXT,
  text           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_span_paper ON paper_span(paper_id);
CREATE INDEX IF NOT EXISTS idx_span_block ON paper_span(paper_id, block_id);
-- 文末条目与正文引文：论文版本内的局部关系。跨论文身份不在这里强绑，
-- 只记 matched_paper_id；没有本地全文时仍保留 raw 与原文位置。
CREATE TABLE IF NOT EXISTS paper_reference (
  paper_id        TEXT NOT NULL,
  ref_key         TEXT NOT NULL,
  ordinal         INTEGER NOT NULL,
  raw             TEXT NOT NULL,
  authors         TEXT,
  title           TEXT,
  year            INTEGER,
  doi             TEXT,
  url             TEXT,
  source_anchor   TEXT,
  match_status    TEXT NOT NULL DEFAULT 'unmatched',
  matched_paper_id TEXT,
  metadata_json   TEXT,
  PRIMARY KEY (paper_id, ref_key)
);
CREATE INDEX IF NOT EXISTS idx_ref_paper ON paper_reference(paper_id);
CREATE INDEX IF NOT EXISTS idx_ref_doi ON paper_reference(doi);
CREATE INDEX IF NOT EXISTS idx_ref_matched ON paper_reference(matched_paper_id);
CREATE TABLE IF NOT EXISTS paper_citation (
  citation_id    TEXT PRIMARY KEY,
  paper_id       TEXT NOT NULL,
  span_id        TEXT NOT NULL,
  block_id       TEXT,
  section        TEXT,
  marker         TEXT NOT NULL,
  char_start     INTEGER,
  char_end       INTEGER,
  ref_keys_json  TEXT NOT NULL,
  context        TEXT
);
CREATE INDEX IF NOT EXISTS idx_citation_paper ON paper_citation(paper_id);
CREATE INDEX IF NOT EXISTS idx_citation_span ON paper_citation(span_id);
CREATE INDEX IF NOT EXISTS idx_citation_block ON paper_citation(paper_id, block_id);
-- 证据检索的向量层（与 kb_vectors 同一套本地 n-gram provider）。
-- 单独存表而不是加列：换 provider 时旧向量自然失效，回填后灰度切换。
CREATE TABLE IF NOT EXISTS paper_span_vec (
  span_id    TEXT NOT NULL,
  provider   TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vec        BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (span_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_span_vec_provider ON paper_span_vec(provider);
`;

function ensureColumn(d: DatabaseSync, table: string, column: string, ddl: string): void {
  try {
    const cols = (d.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      r => r.name
    );
    if (!cols.includes(column)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  } catch {
    /* 老库迁移失败时保持旧行为（无富文本，纯文本仍可读） */
  }
}

function migratePaperVecComposite(d: DatabaseSync): void {
  try {
    const row = d
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='paper_span_vec'")
      .get() as { sql?: string } | undefined;
    const sql = row?.sql ?? '';
    if (!sql) return;
    // 新表是复合主键 (span_id, provider)；老表只有 span_id PRIMARY KEY，
    // 不迁移的话「本地 n-gram 向量」和「远程神经向量」会互相覆盖。
    if (/PRIMARY\s+KEY\s*\(\s*span_id\s*,\s*provider\s*\)/i.test(sql)) return;
    d.exec('BEGIN');
    try {
      d.exec('ALTER TABLE paper_span_vec RENAME TO paper_span_vec_legacy');
      d.exec(`
        CREATE TABLE paper_span_vec (
          span_id    TEXT NOT NULL,
          provider   TEXT NOT NULL,
          dim        INTEGER NOT NULL,
          vec        BLOB NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (span_id, provider)
        );
        CREATE INDEX IF NOT EXISTS idx_span_vec_provider ON paper_span_vec(provider);
        INSERT OR IGNORE INTO paper_span_vec(span_id, provider, dim, vec, updated_at)
          SELECT span_id, provider, dim, vec, updated_at FROM paper_span_vec_legacy;
        DROP TABLE paper_span_vec_legacy;
      `);
      d.exec('COMMIT');
    } catch (err) {
      try {
        d.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  } catch (err) {
    console.warn('[library] paper_span_vec 复合主键迁移失败（已跳过）:', (err as Error).message);
  }
}

function open(): DatabaseSync {
  if (db) return db;
  try {
    fs.mkdirSync(dataDirPath, { recursive: true });
  } catch {
    /* ignore */
  }
  db = new DatabaseSync(path.join(dataDirPath, 'library.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  } catch {
    /* ignore */
  }
  db.exec(SCHEMA);
  db.exec(PAPER_SCHEMA);
  migratePaperVecComposite(db);
  ensureColumn(db, 'msg', 'segments', 'segments TEXT');
  ensureColumn(db, 'conv', 'archived', 'archived INTEGER NOT NULL DEFAULT 1');
  // Older imports and manual archives both used archived=1. NULL preserves both
  // entry points for those rows until the user explicitly changes their status.
  ensureColumn(db, 'conv', 'local_only', 'local_only INTEGER');
  // Keep the listing's account stamp after replay, including resume-only hosts.
  ensureColumn(db, 'native_transcript', 'verified', 'verified INTEGER');
  ensureColumn(db, 'acp_history_pending', 'replay', 'replay INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'acp_history_pending', 'origin', "origin TEXT NOT NULL DEFAULT 'provider'");
  ensureColumn(db, 'conv', 'pinned', 'pinned INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'conv', 'user_title', 'user_title TEXT');
  // 2026-11-27：引文/参考文献与版本元数据（老库原地升级，不重建论文）。
  ensureColumn(db, 'paper', 'source_version', 'source_version TEXT');
  ensureColumn(db, 'paper', 'content_hash', 'content_hash TEXT');
  ensureColumn(db, 'paper', 'source_kind', 'source_kind TEXT');
  ensureColumn(db, 'paper', 'license', 'license TEXT');
  ensureColumn(db, 'paper', 'reference_count', 'reference_count INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'paper', 'citation_count', 'citation_count INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'paper_span', 'block_id', 'block_id TEXT');
  ensureColumn(db, 'paper_span', 'block_type', 'block_type TEXT');
  ensureColumn(db, 'paper_span', 'metadata_json', 'metadata_json TEXT');
  // 老库升级：已有论文但没有 revision，视为已经发布过第 1 版。
  try {
    const row = db
      .prepare("SELECT v FROM meta WHERE k = 'paper_revision'")
      .get() as { v?: string } | undefined;
    if (!row) {
      const n = (db.prepare('SELECT COUNT(*) AS n FROM paper').get() as { n: number }).n;
      if (n > 0) {
        db.prepare("INSERT INTO meta(k, v) VALUES('paper_revision', '1')").run();
      }
    }
  } catch {
    /* ignore */
  }
  try {
    // 论文句子检索（中文子串；英文同样可用）
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS paper_span_fts USING fts5(text, tokenize='trigram');");
  } catch {
    try {
      db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS paper_span_fts USING fts5(text);');
    } catch {
      /* 没有 FTS 时退化为 LIKE */
    }
  }
  try {
    // 中文子串检索；trigram 需要 ≥3 字符的 MATCH, 更短的走 LIKE 兜底
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(content, tokenize='trigram');");
  } catch {
    try {
      db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(content);');
    } catch {
      /* 极端情况下没有 FTS：搜索退化为 LIKE */
    }
  }
  return db;
}

export function libraryDb(): DatabaseSync {
  return open();
}

const CONVERSATION_COLUMNS = 'conv_key, source, source_id, COALESCE(user_title, title) AS title, project_dir, agent, message_count, created_at, updated_at, archived, pinned';

export function getConversationMeta(key: string): LibraryConversation | undefined {
  return open().prepare(`SELECT ${CONVERSATION_COLUMNS} FROM conv WHERE conv_key = ?`).get(key) as unknown as LibraryConversation | undefined;
}

export function getConversationPreview(key: string) {
  return open().prepare(`SELECT substr(content, 1, 1024) AS text, ts AS at FROM msg
    WHERE conv_key = ? AND role IN ('user','assistant') AND content <> '' ORDER BY seq DESC LIMIT 1`).get(key);
}

export function updateLibraryConversation(key: string, patch: { title?: string; archived?: boolean; pinned?: boolean }): LibraryConversation | undefined {
  const d = open();
  const archived = patch.archived === undefined ? null : Number(patch.archived);
  d.prepare(`UPDATE conv SET user_title = COALESCE(?, user_title), archived = COALESCE(?, archived),
    local_only = COALESCE(local_only, CASE ? WHEN 1 THEN archived WHEN 0 THEN 0 END),
    pinned = COALESCE(?, pinned) WHERE conv_key = ?`).run(
    patch.title ?? null, archived, archived,
    patch.pinned === undefined ? null : Number(patch.pinned), key,
  );
  return getConversationMeta(key);
}

export function isDeletedLibraryConversation(key: string): boolean {
  return !!open().prepare('SELECT 1 FROM deleted_conversation WHERE conv_key = ?').get(key);
}

function removeLibraryMessages(d: DatabaseSync, key: string): void {
  if (d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'msg_fts'").get()) {
    // The index stores message contents without conversation IDs. Keep entries shared by surviving conversations.
    d.prepare(`WITH removed AS (SELECT DISTINCT content FROM msg WHERE conv_key = ?)
      DELETE FROM msg_fts WHERE content IN (
        SELECT content FROM removed
        EXCEPT SELECT content FROM msg WHERE conv_key <> ? AND content IN (SELECT content FROM removed)
      )`).run(key, key);
  }
  d.prepare('DELETE FROM local_usage WHERE conv_key = ?').run(key);
  d.prepare('DELETE FROM msg WHERE conv_key = ?').run(key);
}

export function deleteLibraryConversation(key: string, preventImport = false): boolean {
  const d = open();
  d.exec('BEGIN IMMEDIATE');
  try {
    if (!d.prepare('SELECT 1 FROM conv WHERE conv_key = ?').get(key)) {
      if (preventImport) d.prepare('INSERT OR IGNORE INTO deleted_conversation(conv_key) VALUES (?)').run(key);
      d.exec('COMMIT');
      return false;
    }
    d.prepare('INSERT OR IGNORE INTO deleted_conversation(conv_key) VALUES (?)').run(key);
    removeLibraryMessages(d, key);
    d.prepare('DELETE FROM conv WHERE conv_key = ?').run(key);
    d.exec('COMMIT');
    return true;
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

/** 整会话写入（先删后插）。msg 列表按 seq 排序。 */
export function upsertConversation(conv: LibraryConversation, messages: LibraryMessage[]): void {
  const d = open();
  d.exec('SAVEPOINT library_conversation');
  try {
    if (isDeletedLibraryConversation(conv.conv_key)) {
      d.exec('RELEASE library_conversation');
      return;
    }
    d.prepare(
      `INSERT INTO conv(conv_key, source, source_id, title, project_dir, agent, message_count, created_at, updated_at, archived, local_only)
       VALUES(?,?,?,?,?,?,?,?,?,0,1)
       ON CONFLICT(conv_key) DO UPDATE SET
         source=excluded.source, source_id=excluded.source_id, title=excluded.title,
         project_dir=excluded.project_dir, agent=excluded.agent, message_count=excluded.message_count,
         created_at=excluded.created_at, updated_at=excluded.updated_at`
    ).run(
      conv.conv_key,
      conv.source,
      conv.source_id,
      conv.title,
      conv.project_dir,
      conv.agent,
      messages.length,
      conv.created_at,
      conv.updated_at
    );
    if (d.prepare('SELECT 1 FROM msg WHERE conv_key = ? LIMIT 1').get(conv.conv_key)) removeLibraryMessages(d, conv.conv_key);
    const ins = d.prepare(
      'INSERT INTO msg(conv_key, seq, role, author, content, ts, segments) VALUES(?,?,?,?,?,?,?)'
    );
    let ftsOk = true;
    const insFts = (() => {
      try {
        return d.prepare('INSERT INTO msg_fts(content) VALUES(?)');
      } catch {
        ftsOk = false;
        return null;
      }
    })();
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      ins.run(
        conv.conv_key,
        i,
        m.role,
        m.author,
        m.content,
        m.ts,
        m.segments && m.segments.length ? JSON.stringify(m.segments) : null
      );
      if (ftsOk && insFts) {
        try {
          insFts.run(m.content);
        } catch {
          /* ignore individual failures */
        }
      }
    }
    d.exec('RELEASE library_conversation');
  } catch (error) {
    d.exec('ROLLBACK TO library_conversation; RELEASE library_conversation');
    throw error;
  }
}

/**
 * 删除某个来源里「本轮没有导入」的会话。
 *
 * 只用于派生库：源会话被删除、或过滤后已没有可读内容时，旧副本不应继续
 * 出现在会话列表里。调用方必须传入完整扫描结果；扫描失败时不要调用。
 */
export function pruneConversations(source: string, keepSourceIds: string[]): number {
  const d = open();
  const keep = new Set(keepSourceIds);
  const rows = d
    .prepare('SELECT conv_key, source_id FROM conv WHERE source = ?')
    .all(source) as unknown as Array<{ conv_key: string; source_id: string }>;
  let removed = 0;
  for (const row of rows) {
    if (keep.has(row.source_id)) continue;
    try {
      const contents = d
        .prepare('SELECT content FROM msg WHERE conv_key = ?')
        .all(row.conv_key) as Array<{ content: string }>;
      d.prepare('DELETE FROM msg WHERE conv_key = ?').run(row.conv_key);
      for (const c of contents) {
        try {
          d.prepare('DELETE FROM msg_fts WHERE content = ?').run(c.content);
        } catch {
          /* FTS 可能不存在 */
        }
      }
      d.prepare('DELETE FROM conv WHERE conv_key = ?').run(row.conv_key);
      removed += 1;
    } catch {
      /* 单条失败不影响其它会话 */
    }
  }
  return removed;
}

const projectPathExpression = "rtrim(replace(trim(project_dir), char(92), '/'), '/')";
const projectGroupKey = `CASE WHEN ${projectPathExpression} GLOB '[A-Za-z]:*' OR ${projectPathExpression} LIKE '//%'
  THEN lower(${projectPathExpression}) ELSE ${projectPathExpression} END`;

const rawAgent = "lower(trim(coalesce(nullif(trim(agent), ''), source, '')))";
const agentGroupKey = `CASE ${rawAgent} ${Object.entries(CONVERSATION_AGENT_ALIASES).map(([raw, canonical]) => `WHEN '${raw}' THEN '${canonical}'`).join(' ')} WHEN 'chatmem' THEN 'unknown' WHEN 'own' THEN 'unknown' WHEN 'app' THEN 'unknown' WHEN '' THEN 'unknown' ELSE ${rawAgent} END`;

interface ConversationFilters {
  source?: string;
  agent?: string;
  external?: boolean;
  project?: string;
  liveSessionIds?: readonly string[];
  linkedKeys?: readonly string[];
  archived?: boolean;
  localHistory?: boolean;
}

function conversationFilters(opts: ConversationFilters) {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (opts.source) { where.push('source = ?'); args.push(opts.source); }
  if (opts.agent) { where.push(`${agentGroupKey} = ?`); args.push(conversationAgent(opts.agent)); }
  if (opts.external) where.push("source <> 'own'");
  if (opts.localHistory) {
    where.push('(archived = 0 OR local_only IS NULL)');
  } else if (opts.archived !== undefined) {
    where.push('archived = ?');
    args.push(Number(opts.archived));
    if (!opts.archived) where.push('COALESCE(local_only, 0) = 0');
  }
  if (opts.linkedKeys?.length) {
    const unlinked = 'conv_key NOT IN (SELECT value FROM json_each(?))';
    where.push(opts.archived ? `(local_only IS NOT NULL OR ${unlinked})` : unlinked);
    args.push(JSON.stringify(opts.linkedKeys));
  }
  if (opts.liveSessionIds?.length) {
    where.push("NOT (source = 'own' AND source_id IN (SELECT value FROM json_each(?)))");
    args.push(JSON.stringify(opts.liveSessionIds));
  }
  if (opts.project === UNASSIGNED_CONVERSATION_PROJECT) where.push("coalesce(trim(project_dir), '') = ''");
  else if (opts.project) {
    where.push(`${projectGroupKey} = ?`);
    args.push(conversationProjectKey(opts.project));
  }
  return { where, args };
}

export function listConversationProjects(liveSessionIds?: readonly string[], archived?: boolean, localHistory = false): Array<{
  project_dir: string; count: number; last_active_at: number | null; agents: string[];
}> {
  const { where, args } = conversationFilters({ liveSessionIds, archived, localHistory });
  where.push("coalesce(trim(project_dir), '') <> ''");
  const rows = open().prepare(
    `SELECT min(trim(project_dir)) AS project_dir, COUNT(*) AS count, MAX(updated_at) AS last_active_at,
       json_group_array(DISTINCT ${agentGroupKey}) AS agent_keys
     FROM conv WHERE ${where.join(' AND ')}
     GROUP BY ${projectGroupKey} ORDER BY count DESC, project_dir`
  ).all(...args) as unknown as Array<{
    project_dir: string; count: number; last_active_at: number | null; agent_keys: string;
  }>;
  return rows.map(({ agent_keys, ...project }) => ({ ...project, agents: JSON.parse(agent_keys) as string[] }));
}

export function listConversations(opts: ConversationFilters & {
  q?: string;
  includePreview?: boolean;
  searchMessages?: boolean;
  limit?: number;
  offset?: number;
}): LibraryConversation[] {
  const d = open();
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const { where, args } = conversationFilters(opts);
  if (opts.q && opts.q.trim()) {
    const query = opts.q.trim();
    const like = `%${query}%`;
    const messageMatch = opts.searchMessages
      ? ' OR EXISTS (SELECT 1 FROM msg WHERE msg.conv_key = conv.conv_key AND instr(lower(content), lower(?)) > 0)'
      : '';
    where.push(`(COALESCE(user_title, title) LIKE ? OR project_dir LIKE ?${messageMatch})`);
    args.push(like, like);
    if (opts.searchMessages) args.push(query);
  }
  const priority = opts.archived === true ? 'local_only IS NOT NULL DESC, ' : opts.archived === false ? 'pinned DESC, ' : '';
  const preview = opts.includePreview ? `, (SELECT substr(content, 1, 4096) FROM msg
    WHERE msg.conv_key = conv.conv_key AND role IN ('user','assistant') AND content <> ''
    ORDER BY seq DESC LIMIT 1) AS preview` : '';
  const sql = `SELECT ${CONVERSATION_COLUMNS}${preview}
               FROM conv ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY ${priority}COALESCE(updated_at, 0) DESC, conv_key LIMIT ? OFFSET ?`;
  args.push(limit, offset);
  const rows = d.prepare(sql).all(...args) as unknown as LibraryConversation[];
  // In the local list a legacy import can be archived explicitly, just like a new import.
  if (opts.localHistory) for (const row of rows) row.archived = 0;
  if (opts.includePreview) {
    for (const row of rows) {
      row.preview = conversationExcerpt(row.preview);
      recoverPromptTitle(row);
    }
  }
  return rows;
}

// Recover truncated import headers only. Keep renamed conversations and the source record intact.
function recoverPromptTitle(row: LibraryConversation) {
  if (row.title && !isContextTitle(row.title)) return;
  const first = open().prepare(`SELECT substr(content, 1, 4096) AS question FROM msg
    JOIN conv USING (conv_key) WHERE conv_key = ? AND user_title IS NULL AND role = 'user'
    ORDER BY seq LIMIT 1`).get(row.conv_key) as { question: string } | undefined;
  const question = conversationExcerpt(first?.question);
  if (question && question !== CHAT_ATTACHMENT_ONLY_PROMPT && !isContextTitle(question)) row.title = question.slice(0, 150);
}

type ConversationPageRequest = { limit: number; before?: number; from?: number; includeTurns?: boolean };
type ConversationTurn = { seq: number; question: string; answer: string };

export function getConversation(convKey: string, request?: ConversationPageRequest): {
  conv: LibraryConversation | null;
  messages: LibraryMessage[];
  page?: { olderBefore: number | null; newerFrom: number | null; turns?: ConversationTurn[] };
} {
  const d = open();
  const conv = getConversationMeta(convKey) ?? null;
  if (!conv) return { conv: null, messages: [] };
  recoverPromptTitle(conv);
  const selection = 'SELECT seq, role, author, content, ts, segments FROM msg WHERE conv_key = ?';
  let sql = selection + ' ORDER BY seq ASC';
  const args: Array<string | number> = [convKey];
  if (request) {
    if (request.from !== undefined) {
      sql = selection + ' AND seq >= ? ORDER BY seq ASC LIMIT ?';
      args.push(request.from, request.limit);
    } else if (request.before !== undefined) {
      sql = selection + ' AND seq < ? ORDER BY seq DESC LIMIT ?';
      args.push(request.before, request.limit);
    } else {
      sql = selection + ' ORDER BY seq DESC LIMIT ?';
      args.push(request.limit);
    }
  }
  const rows = d.prepare(sql).all(...args) as unknown as Array<{
    seq: number;
    role: string;
    author: string | null;
    content: string;
    ts: number | null;
    segments: string | null;
  }>;
  if (request && request.from === undefined) rows.reverse();
  const messages: LibraryMessage[] = rows.map(r => {
    let segments: LibrarySegment[] | null = null;
    if (r.segments) {
      try {
        const parsed = JSON.parse(r.segments);
        if (Array.isArray(parsed)) segments = parsed as LibrarySegment[];
      } catch {
        /* 坏 JSON 退回纯文本 */
      }
    }
    return { seq: r.seq, role: r.role, author: r.author, content: r.content, ts: r.ts, segments };
  });
  if (!request) return { conv, messages };

  const first = messages[0]?.seq;
  const last = messages.at(-1)?.seq;
  const page: NonNullable<ReturnType<typeof getConversation>['page']> = {
    olderBefore: first !== undefined && d.prepare('SELECT 1 FROM msg WHERE conv_key = ? AND seq < ? LIMIT 1').get(convKey, first)
      ? first : null,
    newerFrom: last !== undefined && d.prepare('SELECT 1 FROM msg WHERE conv_key = ? AND seq > ? LIMIT 1').get(convKey, last)
      ? last + 1 : null,
  };
  if (request.includeTurns) {
    const previews = d.prepare(
      "SELECT seq, role, substr(content, 1, 480) AS preview FROM msg WHERE conv_key = ? AND role IN ('user', 'assistant') ORDER BY seq ASC"
    ).all(convKey) as unknown as Array<{ seq: number; role: string; preview: string }>;
    const turns: ConversationTurn[] = [];
    for (const row of previews) {
      if (row.role === 'user') {
        turns.push({ seq: row.seq, question: row.preview, answer: '' });
      } else {
        const turn = turns.at(-1);
        if (turn && !turn.answer && row.preview.trim()) turn.answer = row.preview;
      }
    }
    page.turns = turns;
  }
  return { conv, messages, page };
}

export function searchLibrary(q: string, limit = 30, filters: ConversationFilters = {}): LibrarySearchHit[] {
  const d = open();
  const query = String(q ?? '').trim();
  if (!query) return [];
  const cap = Math.min(Math.max(limit, 1), 100);
  const { where: dimensions, args: dimensionArgs } = conversationFilters(filters);
  const scopeSql = dimensions.length ? ` AND ${dimensions.join(' AND ')}` : '';

  const likeSearch = (needle: string): LibrarySearchHit[] =>
    d
      .prepare(
        `SELECT c.conv_key, COALESCE(c.user_title, c.title) AS title, c.source, c.project_dir, c.agent, c.updated_at,
                substr(m.content, max(1, instr(m.content, ?) - 40), 200) AS snippet
         FROM msg m JOIN conv c ON c.conv_key = m.conv_key
         WHERE m.content LIKE '%' || ? || '%'${scopeSql}
         ORDER BY COALESCE(c.updated_at,0) DESC LIMIT ?`
      )
      .all(needle, needle, ...dimensionArgs, cap) as unknown as LibrarySearchHit[];

  const dedupe = (rows: LibrarySearchHit[]): LibrarySearchHit[] => {
    const seen = new Set<string>();
    const out: LibrarySearchHit[] = [];
    for (const r of rows) {
      if (seen.has(r.conv_key)) continue;
      seen.add(r.conv_key);
      out.push(r);
      if (out.length >= cap) break;
    }
    return out;
  };

  // 1) trigram 短语匹配（≥3 字符时）
  if (Array.from(query).length >= 3) {
    try {
      const rows = d
        .prepare(
          `SELECT c.conv_key, COALESCE(c.user_title, c.title) AS title, c.source, c.project_dir, c.agent, c.updated_at,
                  snippet(msg_fts, 0, '[', ']', '…', 16) AS snippet
           FROM msg_fts
           JOIN msg m ON m.content = msg_fts.content
           JOIN conv c ON c.conv_key = m.conv_key
           WHERE msg_fts MATCH ?${scopeSql}
           GROUP BY c.conv_key
           ORDER BY COALESCE(c.updated_at,0) DESC LIMIT ?`
        )
        .all(query, ...dimensionArgs, cap) as unknown as LibrarySearchHit[];
      if (rows.length) return rows;
    } catch {
      /* fallthrough */
    }
  }

  // 2) 整串 LIKE（中文子串的兜底）
  const whole = likeSearch(query);
  if (whole.length) return dedupe(whole);

  // 3) 分词后逐词 AND：先按空白/标点切，再对长中文词取双字滑窗
  const words = query
    .split(/[\s,，。.!！?？;；:：、/\\|()（）[\]【】"'“”]+/)
    .map(t => t.trim())
    .filter(t => Array.from(t).length >= 2);
  if (words.length >= 2) {
    let sql = `SELECT c.conv_key, COALESCE(c.user_title, c.title) AS title, c.source, c.project_dir, c.agent, c.updated_at,
                      substr(m.content, 1, 200) AS snippet
               FROM msg m JOIN conv c ON c.conv_key = m.conv_key WHERE `;
    const where: string[] = [];
    const args: string[] = [];
    for (const w of words) {
      where.push("m.content LIKE '%' || ? || '%'");
      args.push(w);
    }
    try {
      const rows = d
        .prepare(`${sql + where.join(' AND ')}${scopeSql} ORDER BY COALESCE(c.updated_at,0) DESC LIMIT ?`)
        .all(...args, ...dimensionArgs, cap) as unknown as LibrarySearchHit[];
      if (rows.length) return dedupe(rows);
    } catch {
      /* ignore */
    }
  }

  // 4) 单个长中文词：双字滑窗 AND（最多取 4 个 gram，避免全句都是约束）
  if (words.length === 1 && Array.from(words[0]!).length >= 4) {
    const chars = Array.from(words[0]!);
    const grams: string[] = [];
    for (let i = 0; i + 2 <= chars.length; i += 1) grams.push(chars.slice(i, i + 2).join(''));
    const picked = grams.filter((_, i) => i % Math.ceil(grams.length / 4) === 0).slice(0, 4);
    if (picked.length) {
      try {
        const where = picked.map(() => "m.content LIKE '%' || ? || '%'").join(' AND ');
        const rows = d
          .prepare(
            `SELECT c.conv_key, COALESCE(c.user_title, c.title) AS title, c.source, c.project_dir, c.agent, c.updated_at,
                    substr(m.content, 1, 200) AS snippet
             FROM msg m JOIN conv c ON c.conv_key = m.conv_key WHERE ${where}${scopeSql}
             ORDER BY COALESCE(c.updated_at,0) DESC LIMIT ?`
          )
          .all(...picked, ...dimensionArgs, cap) as unknown as LibrarySearchHit[];
        if (rows.length) return dedupe(rows);
      } catch {
        /* ignore */
      }
    }
  }

  return [];
}

export function libraryStats(archived?: boolean, localHistory = false): {
  total: number;
  bySource: Array<{ source: string; count: number }>;
  byAgent: Array<{ agent: string; count: number }>;
  projects: Array<{ project_dir: string; count: number }>;
  papers: number;
  spans: number;
  references: number;
  citations: number;
} {
  const d = open();
  const { where, args } = conversationFilters({ archived, localHistory });
  const scope = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (d.prepare(`SELECT COUNT(*) AS n FROM conv ${scope}`).get(...args) as { n: number }).n;
  const bySource = d
    .prepare(`SELECT source, COUNT(*) AS count FROM conv ${scope} GROUP BY source ORDER BY count DESC`)
    .all(...args) as unknown as Array<{ source: string; count: number }>;
  const byAgent = d.prepare(`SELECT ${agentGroupKey} AS agent, COUNT(*) AS count FROM conv ${scope} GROUP BY 1 ORDER BY count DESC`)
    .all(...args) as unknown as Array<{ agent: string; count: number }>;
  const projects = listConversationProjects(undefined, archived, localHistory).map(({ project_dir, count }) => ({ project_dir, count }));
  let papers = 0;
  let spans = 0;
  let references = 0;
  let citations = 0;
  try {
    papers = (d.prepare('SELECT COUNT(*) AS n FROM paper').get() as { n: number }).n;
    spans = (d.prepare('SELECT COUNT(*) AS n FROM paper_span').get() as { n: number }).n;
  } catch {
    papers = 0;
    spans = 0;
  }
  try {
    references = (d.prepare('SELECT COUNT(*) AS n FROM paper_reference').get() as { n: number }).n;
    citations = (d.prepare('SELECT COUNT(*) AS n FROM paper_citation').get() as { n: number }).n;
  } catch {
    references = 0;
    citations = 0;
  }
  return { total, bySource, byAgent, projects, papers, spans, references, citations };
}

export function getMeta(key: string): string | null {
  const d = open();
  const row = d.prepare('SELECT v FROM meta WHERE k = ?').get(key) as { v: string } | undefined;
  return row?.v ?? null;
}

export function setMeta(key: string, value: string): void {
  open()
    .prepare(
      'INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
    )
    .run(key, value);
}

export function clearSource(source: string): void {
  const d = open();
  try {
    d.prepare(
      "DELETE FROM msg_fts WHERE content IN (SELECT content FROM msg m JOIN conv c ON c.conv_key = m.conv_key WHERE c.source = ?)"
    ).run(source);
  } catch {
    /* ignore */
  }
  d.prepare('DELETE FROM msg WHERE conv_key IN (SELECT conv_key FROM conv WHERE source = ?)').run(source);
  d.prepare('DELETE FROM conv WHERE source = ?').run(source);
}

// ============= S7：论文与句子级证据 =============

export interface PaperRow {
  paper_id: string;
  title: string | null;
  doi: string | null;
  year: number | null;
  source_path: string | null;
  summary: string | null;
  keywords: string | null;
  span_count: number;
  source_version?: string | null;
  content_hash?: string | null;
  source_kind?: string | null;
  license?: string | null;
  reference_count?: number;
  citation_count?: number;
  added_at: number | null;
  updated_at: number | null;
}

export interface PaperSpanRow {
  span_id: string;
  paper_id: string;
  section: string | null;
  section_kind: string | null;
  section_path: string | null;
  anchor: string | null;
  sentence_index: number | null;
  char_start: number | null;
  char_end: number | null;
  source_locator: string | null;
  /** 原始文档里的块标识；引文回链以它为主键，而不是句子序号。 */
  block_id?: string | null;
  block_type?: string | null;
  /** 表格单元格/表头/单位等结构化信息的 JSON；普通段落为空。 */
  metadata_json?: string | null;
  text: string;
}

/**
 * 文末参考文献条目（论文版本内）。
 *
 * match_status 只表达「本地论文库里是否找到了同一作品」，不是对条目本身
 * 质量的判断：confirmed = DOI/标题精确命中；ambiguous = 标题部分命中/同姓
 * 同年；unmatched = 没有本地全文，但仍可展示与回跳原文条目。
 */
export interface PaperReferenceRow {
  paper_id: string;
  ref_key: string;
  ordinal: number;
  raw: string;
  authors: string | null;
  title: string | null;
  year: number | null;
  doi: string | null;
  url: string | null;
  source_anchor: string | null;
  match_status: 'confirmed' | 'ambiguous' | 'unmatched';
  matched_paper_id: string | null;
  metadata_json: string | null;
}

/** 正文引文：一个 span 里的一处标记，指向一个或多个文末条目。 */
export interface PaperCitationRow {
  citation_id: string;
  paper_id: string;
  span_id: string;
  block_id: string | null;
  section: string | null;
  marker: string;
  char_start: number | null;
  char_end: number | null;
  /** JSON array of ref_key；范围引文会展开成多个 key。 */
  ref_keys_json: string;
  context: string | null;
}

export interface PaperUpsertInput {
  paperId: string;
  title?: string | null;
  doi?: string | null;
  year?: number | null;
  sourcePath?: string | null;
  summary?: string | null;
  keywords?: string | null;
  spanCount?: number;
  /** 来源版本 / 内容指纹，用于区分同一作品的不同抓取版本。 */
  sourceVersion?: string | null;
  contentHash?: string | null;
  /** 来源类型：pdf / html / markdown / unknown。 */
  sourceKind?: string | null;
  /** 许可标识；未知时为空，不伪造。 */
  license?: string | null;
  referenceCount?: number;
  citationCount?: number;
}

function upsertPaperRow(d: DatabaseSync, p: PaperUpsertInput): void {
  const now = Date.now();
  d.prepare(
    `INSERT INTO paper(
       paper_id, title, doi, year, source_path, summary, keywords, span_count,
       source_version, content_hash, source_kind, license, reference_count, citation_count,
       added_at, updated_at
     )
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(paper_id) DO UPDATE SET
       title=excluded.title, doi=excluded.doi, year=excluded.year,
       source_path=excluded.source_path, summary=excluded.summary,
       keywords=excluded.keywords, span_count=excluded.span_count,
       source_version=excluded.source_version, content_hash=excluded.content_hash,
       source_kind=excluded.source_kind, license=excluded.license,
       reference_count=excluded.reference_count, citation_count=excluded.citation_count,
       updated_at=excluded.updated_at`
  ).run(
    p.paperId,
    p.title ?? null,
    p.doi ?? null,
    p.year ?? null,
    p.sourcePath ?? null,
    p.summary ?? null,
    p.keywords ?? null,
    p.spanCount ?? 0,
    p.sourceVersion ?? null,
    p.contentHash ?? null,
    p.sourceKind ?? null,
    p.license ?? null,
    p.referenceCount ?? 0,
    p.citationCount ?? 0,
    now,
    now
  );
}

export function upsertPaper(p: PaperUpsertInput): void {
  upsertPaperRow(open(), p);
}

/** 事务内插入 span + FTS；调用方负责清理旧行。 */
function insertPaperSpansTx(d: DatabaseSync, paperId: string, spans: PaperSpanRow[]): void {
  const ins = d.prepare(
    `INSERT OR REPLACE INTO paper_span
     (span_id, paper_id, section, section_kind, section_path, anchor, sentence_index, char_start, char_end, source_locator, block_id, block_type, metadata_json, text)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  let insFts: ReturnType<typeof d.prepare> | null = null;
  try {
    insFts = d.prepare('INSERT INTO paper_span_fts(text) VALUES (?)');
  } catch {
    insFts = null;
  }
  for (const sp of spans) {
    ins.run(
      sp.span_id,
      paperId,
      sp.section ?? null,
      sp.section_kind ?? null,
      sp.section_path ?? null,
      sp.anchor ?? null,
      sp.sentence_index ?? null,
      sp.char_start ?? null,
      sp.char_end ?? null,
      sp.source_locator ?? null,
      sp.block_id ?? null,
      sp.block_type ?? null,
      sp.metadata_json ?? null,
      sp.text
    );
    if (insFts) {
      try {
        insFts.run(sp.text);
      } catch {
        /* 单条 FTS 失败忽略 */
      }
    }
  }
}

/** 事务内版本的整篇 span 替换：调用方已经 BEGIN。 */
function replacePaperSpansTx(d: DatabaseSync, paperId: string, spans: PaperSpanRow[]): void {
  const texts = d
    .prepare('SELECT text FROM paper_span WHERE paper_id = ?')
    .all(paperId) as Array<{ text: string }>;
  if (texts.length) {
    const delFts = d.prepare('DELETE FROM paper_span_fts WHERE text = ?');
    for (const t of texts) {
      try {
        delFts.run(t.text);
      } catch {
        /* ignore */
      }
    }
    try {
      d.prepare(
        'DELETE FROM paper_span_vec WHERE span_id IN (SELECT span_id FROM paper_span WHERE paper_id = ?)'
      ).run(paperId);
    } catch {
      /* 向量表可能尚未创建 */
    }
    // span 被替换后，旧引文指向的句子已经不存在；文末条目可保留，等发布层
    // 重新绑定。这里只清 citation，避免留下悬空 span_id。
    try {
      d.prepare('DELETE FROM paper_citation WHERE paper_id = ?').run(paperId);
    } catch {
      /* 老库尚未建表 */
    }
    d.prepare('DELETE FROM paper_span WHERE paper_id = ?').run(paperId);
  }
  insertPaperSpansTx(d, paperId, spans);
}

/** 整篇替换 span（先删后插；FTS 同步）。删除与插入在同一个事务里，查询永远看到一整篇。 */
export function replacePaperSpans(paperId: string, spans: PaperSpanRow[]): void {
  const d = open();
  d.exec('BEGIN');
  try {
    replacePaperSpansTx(d, paperId, spans);
    d.exec('COMMIT');
  } catch (err) {
    try {
      d.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw new Error(`replacePaperSpans failed: ${paperId}`, { cause: err });
  }
}

export interface PaperPublishItem {
  paper: PaperUpsertInput;
  spans: PaperSpanRow[];
  references?: PaperReferenceRow[];
  citations?: PaperCitationRow[];
}

function replacePaperCitationsTx(
  d: DatabaseSync,
  paperId: string,
  references: PaperReferenceRow[],
  citations: PaperCitationRow[]
): void {
  d.prepare('DELETE FROM paper_reference WHERE paper_id = ?').run(paperId);
  d.prepare('DELETE FROM paper_citation WHERE paper_id = ?').run(paperId);
  const insRef = d.prepare(
    `INSERT OR REPLACE INTO paper_reference(
       paper_id, ref_key, ordinal, raw, authors, title, year, doi, url,
       source_anchor, match_status, matched_paper_id, metadata_json
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  for (const r of references) {
    insRef.run(
      paperId,
      r.ref_key,
      r.ordinal,
      r.raw,
      r.authors ?? null,
      r.title ?? null,
      r.year ?? null,
      r.doi ?? null,
      r.url ?? null,
      r.source_anchor ?? null,
      r.match_status,
      r.matched_paper_id ?? null,
      r.metadata_json ?? null
    );
  }
  const insCit = d.prepare(
    `INSERT OR REPLACE INTO paper_citation(
       citation_id, paper_id, span_id, block_id, section, marker,
       char_start, char_end, ref_keys_json, context
     ) VALUES(?,?,?,?,?,?,?,?,?,?)`
  );
  for (const c of citations) {
    insCit.run(
      c.citation_id,
      paperId,
      c.span_id,
      c.block_id ?? null,
      c.section ?? null,
      c.marker,
      c.char_start ?? null,
      c.char_end ?? null,
      c.ref_keys_json,
      c.context ?? null
    );
  }
}

/**
 * 论文库的「发布」：整批论文 + span 在**一个事务**里替换，成功后 revision + 1。
 *
 * 查询使用 WAL 快照：导入期间读者继续看到旧 revision，提交后原子切到新
 * revision，不会看到「删了旧 span、还没插新 span」的半篇论文。
 */
export function publishPaperLibrary(
  items: PaperPublishItem[],
  opts: { replaceAll?: boolean } = {}
): {
  revision: number;
  papers: number;
  spans: number;
} {
  const d = open();
  d.exec('BEGIN IMMEDIATE');
  try {
    let spanCount = 0;
    if (opts.replaceAll) {
      // 全量发布：整表清空后重建，避免逐篇按 text 删 FTS（29k 行会非常慢）
      try {
        d.exec('DELETE FROM paper_span_fts');
      } catch {
        /* FTS 可能不存在 */
      }
      try {
        d.exec('DELETE FROM paper_span_vec');
      } catch {
        /* 向量表可能尚未创建 */
      }
      d.exec('DELETE FROM paper_span');
      try {
        d.exec('DELETE FROM paper_reference');
        d.exec('DELETE FROM paper_citation');
      } catch {
        /* 老库尚未跑过建表时忽略 */
      }
      d.exec('DELETE FROM paper');
    }
    for (const item of items) {
      const references = item.references ?? [];
      const citations = item.citations ?? [];
      upsertPaperRow(d, {
        ...item.paper,
        referenceCount: references.length,
        citationCount: citations.length,
      });
      if (opts.replaceAll) {
        insertPaperSpansTx(d, item.paper.paperId, item.spans);
      } else {
        replacePaperSpansTx(d, item.paper.paperId, item.spans);
      }
      // 即使本次没有解析到引文，也要清掉旧行，避免论文更新后残留旧关系。
      replacePaperCitationsTx(d, item.paper.paperId, references, citations);
      spanCount += item.spans.length;
    }
    const current = Number(
      (
        d.prepare("SELECT v FROM meta WHERE k = 'paper_revision'").get() as
          | { v?: string }
          | undefined
      )?.v ?? '0'
    );
    const revision = (Number.isFinite(current) ? current : 0) + 1;
    d.prepare(
      "INSERT INTO meta(k, v) VALUES('paper_revision', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"
    ).run(String(revision));
    d.exec('COMMIT');
    return { revision, papers: items.length, spans: spanCount };
  } catch (err) {
    try {
      d.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw new Error('publishPaperLibrary failed', { cause: err });
  }
}

/** 当前已发布的论文库 revision；0 = 还没有发布过（老库首次同步前）。 */
export function getPaperRevision(): number {
  try {
    const row = open()
      .prepare("SELECT v FROM meta WHERE k = 'paper_revision'")
      .get() as { v?: string } | undefined;
    const n = Number(row?.v ?? '0');
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

export function countPapers(): number {
  return (open().prepare('SELECT COUNT(*) AS n FROM paper').get() as { n: number }).n;
}

export interface PaperSearchHit extends PaperRow {
  snippet: string;
}

/** 论文列表/检索：有 q 走 FTS(≥3 字符)，否则 LIKE；无 q 按更新时间倒序。 */
export function listPapers(opts: { q?: string; limit?: number; offset?: number }): PaperSearchHit[] {
  const d = open();
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const q = String(opts.q ?? '').trim();

  if (q && Array.from(q).length >= 3) {
    try {
      const rows = d
        .prepare(
          `SELECT p.*, substr(sp.text, max(1, instr(sp.text, ?) - 40), 220) AS snippet
           FROM paper_span_fts f
           JOIN paper_span sp ON sp.text = f.text
           JOIN paper p ON p.paper_id = sp.paper_id
           WHERE paper_span_fts MATCH ?
           GROUP BY p.paper_id
           ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`
        )
        .all(q, q, limit, offset) as unknown as PaperSearchHit[];
      if (rows.length) return rows;
    } catch {
      /* fall through */
    }
  }

  if (q) {
    const like = `%${q}%`;
    return d
      .prepare(
        `SELECT p.*, substr(sp.text, max(1, instr(sp.text, ?) - 40), 220) AS snippet
         FROM paper p
         LEFT JOIN paper_span sp ON sp.paper_id = p.paper_id AND sp.text LIKE ?
         WHERE p.title LIKE ? OR sp.text LIKE ?
         GROUP BY p.paper_id
         ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`
      )
      .all(q, like, like, like, limit, offset) as unknown as PaperSearchHit[];
  }

  return d
    .prepare(
      `SELECT p.*, coalesce(p.summary, '') AS snippet FROM paper p
       ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as unknown as PaperSearchHit[];
}

export function getPaper(paperId: string): {
  paper: PaperRow | null;
  spans: PaperSpanRow[];
  references: PaperReferenceRow[];
  citations: PaperCitationRow[];
} {
  const d = open();
  const paper =
    (d.prepare('SELECT * FROM paper WHERE paper_id = ?').get(paperId) as unknown as PaperRow | undefined) ??
    null;
  if (!paper) return { paper: null, spans: [], references: [], citations: [] };
  const spans = d
    .prepare(
      'SELECT * FROM paper_span WHERE paper_id = ? ORDER BY coalesce(sentence_index, 0), char_start LIMIT 500'
    )
    .all(paperId) as unknown as PaperSpanRow[];
  const references = d
    .prepare('SELECT * FROM paper_reference WHERE paper_id = ? ORDER BY ordinal, ref_key')
    .all(paperId) as unknown as PaperReferenceRow[];
  const citations = d
    .prepare('SELECT * FROM paper_citation WHERE paper_id = ? ORDER BY block_id, char_start')
    .all(paperId) as unknown as PaperCitationRow[];
  return { paper, spans, references, citations };
}

/** 某段证据上的正文引文（含文末条目）。用于检索结果与 MCP 工具。 */
export function getCitationsForSpans(spanIds: string[]): Array<{
  citation: PaperCitationRow;
  references: PaperReferenceRow[];
}> {
  if (spanIds.length === 0) return [];
  const d = open();
  const placeholders = spanIds.map(() => '?').join(',');
  const rows = d
    .prepare(
      `SELECT * FROM paper_citation WHERE span_id IN (${placeholders}) ORDER BY char_start`
    )
    .all(...spanIds) as unknown as PaperCitationRow[];
  if (rows.length === 0) return [];
  const paperIds = [...new Set(rows.map(r => r.paper_id))];
  const refs = d
    .prepare(
      `SELECT * FROM paper_reference WHERE paper_id IN (${paperIds.map(() => '?').join(',')})`
    )
    .all(...paperIds) as unknown as PaperReferenceRow[];
  const refMap = new Map<string, PaperReferenceRow>();
  for (const r of refs) refMap.set(`${r.paper_id}::${r.ref_key}`, r);
  return rows.map(citation => {
    let keys: string[] = [];
    try {
      const parsed = JSON.parse(citation.ref_keys_json);
      if (Array.isArray(parsed)) keys = parsed.filter((k): k is string => typeof k === 'string');
    } catch {
      /* 坏 JSON 时只保留 citation 本身 */
    }
    return {
      citation,
      references: keys
        .map(k => refMap.get(`${citation.paper_id}::${k}`))
        .filter((r): r is PaperReferenceRow => !!r),
    };
  });
}

export function getSpan(spanId: string): PaperSpanRow | null {
  const row = open().prepare('SELECT * FROM paper_span WHERE span_id = ?').get(spanId) as unknown as
    | PaperSpanRow
    | undefined;
  return row ?? null;
}

export function searchPaperSpans(q: string, limit = 20): Array<PaperSpanRow & { snippet: string }> {
  const d = open();
  const query = String(q ?? '').trim();
  if (!query) return [];
  const cap = Math.min(Math.max(limit, 1), 100);
  if (Array.from(query).length >= 3) {
    try {
      return d
        .prepare(
          `SELECT sp.*, snippet(paper_span_fts, 0, '[', ']', '…', 16) AS snippet
           FROM paper_span_fts f JOIN paper_span sp ON sp.text = f.text
           WHERE paper_span_fts MATCH ? LIMIT ?`
        )
        .all(query, cap) as unknown as Array<PaperSpanRow & { snippet: string }>;
    } catch {
      /* fall through */
    }
  }
  const like = `%${query}%`;
  return d
    .prepare(
      `SELECT sp.*, substr(sp.text, max(1, instr(sp.text, ?) - 40), 220) AS snippet
       FROM paper_span sp WHERE sp.text LIKE ? LIMIT ?`
    )
    .all(query, like, cap) as unknown as Array<PaperSpanRow & { snippet: string }>;
}

// ============= S8：知识图谱（ScanSci KG） =============

export interface KgNodeRow {
  node_id: string;
  node_type: string;
  label: string | null;
  paper_id: string | null;
  meta: string | null;
}

export interface KgEdgeRow {
  edge_id: string;
  source_node_id: string;
  target_node_id: string;
  edge_type: string;
  weight: number;
  paper_id: string | null;
  anchors: string | null;
  meta: string | null;
}

/** S8：知识图谱表（节点/边；与 paper 通过 paper_id 关联）。 */
const KG_SCHEMA = `
CREATE TABLE IF NOT EXISTS kg_node (
  node_id   TEXT PRIMARY KEY,
  node_type TEXT NOT NULL,
  label     TEXT,
  paper_id  TEXT,
  meta      TEXT
);
CREATE INDEX IF NOT EXISTS idx_kg_node_type ON kg_node(node_type);
CREATE INDEX IF NOT EXISTS idx_kg_node_paper ON kg_node(paper_id);
CREATE INDEX IF NOT EXISTS idx_kg_node_label ON kg_node(label);
CREATE TABLE IF NOT EXISTS kg_edge (
  edge_id        TEXT PRIMARY KEY,
  source_node_id TEXT NOT NULL,
  target_node_id TEXT NOT NULL,
  edge_type      TEXT NOT NULL,
  weight         REAL NOT NULL DEFAULT 1.0,
  paper_id       TEXT,
  anchors        TEXT,
  meta           TEXT
);
CREATE INDEX IF NOT EXISTS idx_kg_edge_src ON kg_edge(source_node_id);
CREATE INDEX IF NOT EXISTS idx_kg_edge_dst ON kg_edge(target_node_id);
CREATE INDEX IF NOT EXISTS idx_kg_edge_type ON kg_edge(edge_type);
`;

export function ensureKgSchema(): void {
  open().exec(KG_SCHEMA);
}

export function upsertKgNode(n: KgNodeRow): void {
  ensureKgSchema();
  open()
    .prepare(
      `INSERT INTO kg_node(node_id, node_type, label, paper_id, meta) VALUES(?,?,?,?,?)
       ON CONFLICT(node_id) DO UPDATE SET node_type=excluded.node_type, label=excluded.label,
         paper_id=excluded.paper_id, meta=excluded.meta`
    )
    .run(n.node_id, n.node_type, n.label, n.paper_id, n.meta);
}

export function upsertKgEdge(e: KgEdgeRow): void {
  ensureKgSchema();
  open()
    .prepare(
      `INSERT INTO kg_edge(edge_id, source_node_id, target_node_id, edge_type, weight, paper_id, anchors, meta)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(edge_id) DO UPDATE SET source_node_id=excluded.source_node_id,
         target_node_id=excluded.target_node_id, edge_type=excluded.edge_type,
         weight=excluded.weight, paper_id=excluded.paper_id, anchors=excluded.anchors, meta=excluded.meta`
    )
    .run(
      e.edge_id,
      e.source_node_id,
      e.target_node_id,
      e.edge_type,
      e.weight,
      e.paper_id,
      e.anchors,
      e.meta
    );
}

export function kgStats(): { nodes: number; edges: number; byType: Record<string, number> } {
  ensureKgSchema();
  const d = open();
  const nodes = (d.prepare('SELECT COUNT(*) AS n FROM kg_node').get() as { n: number }).n;
  const edges = (d.prepare('SELECT COUNT(*) AS n FROM kg_edge').get() as { n: number }).n;
  const byType: Record<string, number> = {};
  for (const r of d.prepare('SELECT node_type, COUNT(*) AS n FROM kg_node GROUP BY node_type').all() as Array<{
    node_type: string;
    n: number;
  }>) {
    byType[r.node_type] = r.n;
  }
  return { nodes, edges, byType };
}

export function searchKgNodes(q: string, limit = 30): Array<KgNodeRow & { paper_title: string | null }> {
  ensureKgSchema();
  const query = String(q ?? '').trim();
  if (!query) return [];
  const cap = Math.min(Math.max(limit, 1), 100);
  return open()
    .prepare(
      `SELECT n.*, p.title AS paper_title FROM kg_node n
       LEFT JOIN paper p ON p.paper_id = n.paper_id
       WHERE n.label LIKE ? AND n.node_type != 'section'
       ORDER BY CASE n.node_type WHEN 'concept' THEN 0 WHEN 'document' THEN 1 ELSE 2 END
       LIMIT ?`
    )
    .all(`%${query}%`, cap) as unknown as Array<KgNodeRow & { paper_title: string | null }>;
}

/** 某篇论文在图谱里的邻居（concept / section 节点 + 边）。 */
export function kgPaperNeighbors(paperId: string): {
  node: KgNodeRow | null;
  concepts: Array<KgNodeRow & { doc_count: number | null }>;
  sections: KgNodeRow[];
  edges: KgEdgeRow[];
} {
  ensureKgSchema();
  const d = open();
  const node =
    (d
      .prepare("SELECT * FROM kg_node WHERE paper_id = ? AND node_type = 'document' LIMIT 1")
      .get(paperId) as unknown as KgNodeRow | undefined) ?? null;
  const edges = d
    .prepare('SELECT * FROM kg_edge WHERE paper_id = ?')
    .all(paperId) as unknown as KgEdgeRow[];
  const conceptIds = edges
    .filter(e => e.edge_type === 'mentions')
    .map(e => e.target_node_id);
  const concepts: Array<KgNodeRow & { doc_count: number | null }> = [];
  for (const id of conceptIds) {
    const c = d.prepare('SELECT * FROM kg_node WHERE node_id = ?').get(id) as unknown as
      | KgNodeRow
      | undefined;
    if (!c) continue;
    let docCount: number | null = null;
    try {
      const meta = c.meta ? (JSON.parse(c.meta) as { document_count?: number }) : {};
      docCount = meta.document_count ?? null;
    } catch {
      docCount = null;
    }
    concepts.push({ ...c, doc_count: docCount });
  }
  const sectionIds = edges
    .filter(e => e.edge_type === 'contains')
    .map(e => e.target_node_id);
  const sections: KgNodeRow[] = [];
  for (const id of sectionIds.slice(0, 50)) {
    const s = d.prepare('SELECT * FROM kg_node WHERE node_id = ?').get(id) as unknown as
      | KgNodeRow
      | undefined;
    if (s) sections.push(s);
  }
  return { node, concepts, sections, edges };
}

/** 概念 → 论文（多跳检索的第 1 跳）。 */
export function kgConceptPapers(conceptNodeId: string, limit = 20): Array<{
  paper_id: string;
  title: string | null;
  year: number | null;
  anchors: string | null;
}> {
  ensureKgSchema();
  return open()
    .prepare(
      `SELECT e.paper_id, p.title, p.year, e.anchors FROM kg_edge e
       LEFT JOIN paper p ON p.paper_id = e.paper_id
       WHERE e.edge_type = 'mentions' AND e.target_node_id = ? AND e.paper_id IS NOT NULL
       LIMIT ?`
    )
    .all(conceptNodeId, Math.min(Math.max(limit, 1), 100)) as unknown as Array<{
    paper_id: string;
    title: string | null;
    year: number | null;
    anchors: string | null;
  }>;
}
