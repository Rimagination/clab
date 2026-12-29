/**
 * Clab Memory Store（memory.db）。
 *
 * 与 Conversation Ledger（library.db）分家：
 *   - 账本：append-only 的事实日志，只读证据；
 *   - 记忆：从账本提炼出的**结构化断言**，有状态、有版本、有证据、可治理。
 *
 * 本模块只负责存储与状态机，不负责抽取（见 reflector.ts）与注入（见 injector.ts）。
 *
 * 状态机（status）：
 *   candidate ──approve──▶ active ──supersede──▶ superseded
 *       │                     │
 *       ├──reject──▶ rejected └──expire──▶ expired
 *       └──（与 active 冲突）──▶ conflicted ──resolve──▶ active / rejected
 *
 * 不变式：
 *   1. 没有 evidence_link 的记忆**不允许**进入 active；
 *   2. 任何修改都写 memory_version（版本链可回放）；
 *   3. 冲突不覆盖：新旧并存，由 conflict 记录 + 人工/策略裁决。
 */

import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as pathMod from 'node:path';
import { dataDirPath } from '../paths.js';
import { assignment } from './fields.js';

export type MemoryType = 'fact' | 'preference' | 'decision' | 'gotcha' | 'procedure' | 'handoff';
export type MemoryScope = 'session' | 'workspace' | 'user' | 'project' | 'org';
export type MemoryStatus =
  | 'candidate'
  | 'active'
  | 'superseded'
  | 'conflicted'
  | 'rejected'
  | 'expired';

export interface MemoryRow {
  id: string;
  type: MemoryType;
  scope: MemoryScope;
  scope_key: string | null;
  subject: string | null;
  claim: string;
  normalized_claim: string;
  confidence: number;
  status: MemoryStatus;
  valid_from: number | null;
  valid_to: number | null;
  recorded_at: number;
  author: string;
  supersedes: string | null;
  superseded_by: string | null;
  review_by: string | null;
  review_at: number | null;
  review_policy: string | null;
  volatility: string;
  tags: string | null;
}

export interface EvidenceInput {
  /** 对话证据（与 paperId 二选一） */
  convKey?: string | null;
  msgSeq?: number | null;
  /** 论文证据（ScanSci span） */
  paperId?: string | null;
  spanId?: string | null;
  importRef?: string;
  quote: string;
}

export interface MemoryInput {
  type: MemoryType;
  scope: MemoryScope;
  scopeKey?: string | null;
  subject?: string | null;
  claim: string;
  confidence?: number;
  author: string;
  volatility?: 'stable' | 'slow' | 'fast';
  evidence: EvidenceInput[];
  tags?: string[];
  status?: MemoryStatus;
  recordedAt?: number;
}

let db: DatabaseSync | null = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_key TEXT,
  subject TEXT,
  claim TEXT NOT NULL,
  normalized_claim TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  status TEXT NOT NULL DEFAULT 'candidate',
  valid_from INTEGER,
  valid_to INTEGER,
  recorded_at INTEGER NOT NULL,
  author TEXT NOT NULL,
  supersedes TEXT,
  superseded_by TEXT,
  review_by TEXT,
  review_at INTEGER,
  review_policy TEXT,
  volatility TEXT NOT NULL DEFAULT 'slow',
  tags TEXT
);
CREATE INDEX IF NOT EXISTS idx_mem_status ON memory(status);
CREATE INDEX IF NOT EXISTS idx_mem_scope ON memory(scope, scope_key);
CREATE INDEX IF NOT EXISTS idx_mem_type ON memory(type);
CREATE INDEX IF NOT EXISTS idx_mem_norm ON memory(normalized_claim);
CREATE TABLE IF NOT EXISTS memory_version (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  claim TEXT NOT NULL,
  status TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  changed_by TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_memver ON memory_version(memory_id);
CREATE TABLE IF NOT EXISTS evidence_link (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  conv_key TEXT NOT NULL,
  msg_seq INTEGER,
  quote TEXT NOT NULL,
  hash TEXT,
  paper_id TEXT,
  span_id TEXT,
  source_kind TEXT DEFAULT 'conversation',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ev_memory ON evidence_link(memory_id);
CREATE INDEX IF NOT EXISTS idx_ev_conv ON evidence_link(conv_key);
CREATE TABLE IF NOT EXISTS conflict (
  id TEXT PRIMARY KEY,
  memory_id_a TEXT NOT NULL,
  memory_id_b TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS idx_conflict_status ON conflict(status);
CREATE TABLE IF NOT EXISTS context_manifest (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  intent TEXT NOT NULL,
  items_json TEXT NOT NULL,
  tokens INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_manifest_session ON context_manifest(session_id);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`;

export function memDb(): DatabaseSync {
  if (db) return db;
  try {
    fs.mkdirSync(dataDirPath, { recursive: true });
  } catch {
    /* ignore */
  }
  db = new DatabaseSync(path.join(dataDirPath, 'memory.db'));
  try {
    db.exec('PRAGMA journal_mode = WAL;');
  } catch {
    /* ignore */
  }
  db.exec(SCHEMA);
  // 老库补列：论文级证据（S7）
  try {
    db.exec("ALTER TABLE evidence_link ADD COLUMN paper_id TEXT");
  } catch {
    /* 已存在 */
  }
  try {
    db.exec("ALTER TABLE evidence_link ADD COLUMN span_id TEXT");
  } catch {
    /* 已存在 */
  }
  try {
    db.exec("ALTER TABLE evidence_link ADD COLUMN source_kind TEXT DEFAULT 'conversation'");
  } catch {
    /* 已存在 */
  }
  return db;
}

/** project/workspace 作用域的键统一成绝对路径（Windows 分隔符/大小写差异会导致匹配失败）。 */
export function normalizeScopeKey(scope: MemoryScope, key?: string | null): string | null {
  if (!key) return null;
  if (scope === 'project' || scope === 'workspace') {
    try {
      return pathMod.resolve(key);
    } catch {
      return key;
    }
  }
  return key;
}

export function normalizeClaim(claim: string): string {
  return String(claim ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：,.!?;:'"“”‘’（）()【】\[\]—\-_]/g, '')
    .slice(0, 300);
}

function addVersion(memoryId: string, claim: string, status: string, by: string, note?: string): void {
  memDb()
    .prepare(
      'INSERT INTO memory_version(id, memory_id, claim, status, changed_at, changed_by, note) VALUES(?,?,?,?,?,?,?)'
    )
    .run(randomUUID(), memoryId, claim, status, Date.now(), by, note ?? null);
}

function addEvidence(memoryId: string, ev: EvidenceInput): void {
  const isPaper = !!ev.paperId;
  const convKey = ev.convKey || (isPaper ? `paper:${ev.paperId}` : ev.importRef ? `import:${ev.importRef}` : '');
  if (!convKey) return;
  memDb()
    .prepare(
      'INSERT INTO evidence_link(id, memory_id, conv_key, msg_seq, quote, hash, paper_id, span_id, source_kind, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
    )
    .run(
      randomUUID(),
      memoryId,
      convKey,
      ev.msgSeq ?? null,
      ev.quote.slice(0, 500),
      null,
      ev.paperId ?? null,
      ev.spanId ?? null,
      isPaper ? 'paper' : ev.convKey ? 'conversation' : 'import',
      Date.now()
    );
}

export function createMemory(input: MemoryInput): MemoryRow | null {
  const dbh = memDb();
  const claim = String(input.claim ?? '').trim();
  if (!claim) return null;
  const normalized = normalizeClaim(claim);
  if (!normalized) return null;
  if (!input.evidence?.length) return null; // 不变式 1
  const scopeKey = normalizeScopeKey(input.scope, input.scopeKey);
  // 完全重复（同 scope+type+normalized）直接跳过
  const dup = dbh
    .prepare(
      'SELECT id FROM memory WHERE normalized_claim = ? AND scope = ? AND scope_key IS ? COLLATE NOCASE AND type = ? AND status IN (?,?) LIMIT 1'
    )
    .get(normalized, input.scope, scopeKey, input.type, 'active', 'candidate') as { id?: string } | undefined;
  if (dup?.id) return null;

  const id = randomUUID();
  const now = input.recordedAt ?? Date.now();
  dbh
    .prepare(
      `INSERT INTO memory(id, type, scope, scope_key, subject, claim, normalized_claim, confidence, status,
                          valid_from, valid_to, recorded_at, author, volatility, tags)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      id,
      input.type,
      input.scope,
      scopeKey,
      input.subject ?? null,
      claim,
      normalized,
      input.confidence ?? 0.5,
      input.status ?? 'candidate',
      now,
      null,
      now,
      input.author,
      input.volatility ?? 'slow',
      input.tags ? JSON.stringify(input.tags) : null
    );
  for (const ev of input.evidence) addEvidence(id, ev);
  addVersion(id, claim, input.status ?? 'candidate', input.author, 'created');
  return getMemory(id);
}

export function getMemory(id: string): MemoryRow | null {
  const row = memDb().prepare('SELECT * FROM memory WHERE id = ?').get(id) as unknown as MemoryRow | undefined;
  return row ?? null;
}

export function getEvidence(memoryId: string): Array<{
  conv_key: string;
  msg_seq: number | null;
  quote: string;
  paper_id: string | null;
  span_id: string | null;
  source_kind: string | null;
}> {
  return memDb()
    .prepare(
      'SELECT conv_key, msg_seq, quote, paper_id, span_id, source_kind FROM evidence_link WHERE memory_id = ? ORDER BY created_at ASC'
    )
    .all(memoryId) as unknown as Array<{
    conv_key: string;
    msg_seq: number | null;
    quote: string;
    paper_id: string | null;
    span_id: string | null;
    source_kind: string | null;
  }>;
}

// Older imports treated dated skill-install logs and raw handoff packets as memory entries.
// Keep their records available as references and respect any subsequent manual review.
const IMPORTED_REFERENCE = `author = 'local-migration'
  AND (review_by IS NULL OR review_by = 'chatmem-legacy-approval') AND (
    (status IN ('candidate', 'active') AND type = 'fact'
      AND lower(coalesce(subject, '')) LIKE '% skill%'
      AND (lower(subject) LIKE 'installed %' OR lower(subject) LIKE 'updated %')
      AND lower(claim) GLOB 'on [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9],*')
    OR (status = 'candidate' AND type = 'handoff' AND EXISTS (
      SELECT 1 FROM meta WHERE k GLOB 'memory-import:chatmem:handoff:*' AND v = memory.id
    ))
  )`;
const VISIBLE_MEMORY = `NOT (${IMPORTED_REFERENCE})`;

export function listMemories(opts: {
  status?: MemoryStatus | 'all';
  scope?: MemoryScope;
  scopeKey?: string;
  type?: MemoryType;
  q?: string;
  limit?: number;
  referencesOnly?: boolean;
  eligibleAt?: number;
}): MemoryRow[] {
  const dbh = memDb();
  const where = [opts.referencesOnly ? `(${IMPORTED_REFERENCE})` : VISIBLE_MEMORY];
  const args: Array<string | number> = [];
  if (opts.eligibleAt !== undefined) {
    where.push("status='active' AND superseded_by IS NULL AND (valid_from IS NULL OR valid_from<=?) AND (valid_to IS NULL OR valid_to>?)");
    where.push("NOT EXISTS (SELECT 1 FROM conflict c WHERE c.status='open' AND (c.memory_id_a=memory.id OR c.memory_id_b=memory.id))");
    args.push(opts.eligibleAt, opts.eligibleAt);
  }
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  }
  if (opts.scope) {
    where.push('scope = ?');
    args.push(opts.scope);
  }
  if (opts.scopeKey) {
    where.push('scope_key = ? COLLATE NOCASE');
    args.push(normalizeScopeKey(opts.scope ?? 'project', opts.scopeKey) ?? opts.scopeKey);
  }
  if (opts.type) {
    where.push('type = ?');
    args.push(opts.type);
  }
  if (opts.q?.trim()) {
    where.push('claim LIKE ?');
    args.push(`%${opts.q.trim()}%`);
  }
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  args.push(limit);
  const sql = `SELECT * FROM memory WHERE ${where.join(' AND ')}
               ORDER BY
                 CASE status WHEN 'conflicted' THEN 0 WHEN 'candidate' THEN 1 WHEN 'active' THEN 2 ELSE 3 END,
                 recorded_at DESC, rowid DESC
               LIMIT ?`;
  return dbh.prepare(sql).all(...args) as unknown as MemoryRow[];
}

export function approveMemory(id: string, by: string): MemoryRow | null {
  const m = getMemory(id);
  if (!m) return null;
  if (!getEvidence(id).length) return null; // 不变式 1
  if (m.status === 'conflicted' && memDb().prepare(
    "SELECT 1 FROM conflict WHERE status='open' AND (memory_id_a=? OR memory_id_b=?)"
  ).get(id, id)) return m;
  if (m.status !== 'candidate' && m.status !== 'conflicted') return m;
  memDb()
    .prepare("UPDATE memory SET status = 'active', review_by = ?, review_at = ?, review_policy = ? WHERE id = ?")
    .run(by, Date.now(), 'manual', id);
  addVersion(id, m.claim, 'active', by, 'approved');
  return getMemory(id);
}

export function rejectMemory(id: string, by: string, note?: string): MemoryRow | null {
  const m = getMemory(id);
  if (!m) return null;
  memDb().prepare("UPDATE memory SET status = 'rejected', review_by = ?, review_at = ? WHERE id = ?").run(
    by,
    Date.now(),
    id
  );
  addVersion(id, m.claim, 'rejected', by, note ?? 'rejected');
  return getMemory(id);
}

/**
 * 让一条记忆失效（双时间轴）：valid_to=now，status=expired。
 *
 * 与 reject 的区别：reject 是「从没成立过」（候选被否决）；invalidate 是
 * 「曾经成立、现在不再成立」（世界变了）。历史查询仍能看到它曾经有效。
 */
export function invalidateMemory(id: string, by: string, note?: string): MemoryRow | null {
  const m = getMemory(id);
  if (!m) return null;
  if (m.status === 'expired') return m;
  memDb()
    .prepare("UPDATE memory SET status = 'expired', valid_to = ? WHERE id = ?")
    .run(Date.now(), id);
  addVersion(id, m.claim, 'expired', by, note ?? 'invalidated');
  return getMemory(id);
}

/** 用一条新记忆取代旧记忆：旧记忆 valid_to=now、status=superseded。 */
export function supersedeMemory(
  oldId: string,
  input: MemoryInput,
  by: string
): { old: MemoryRow | null; created: MemoryRow | null } {
  const old = getMemory(oldId);
  if (!old) return { old: null, created: null };
  const dbh = memDb();
  dbh.exec('SAVEPOINT supersede_memory');
  try {
    const created = createMemory(input);
    if (created) {
      dbh.prepare("UPDATE memory SET status = 'superseded', valid_to = ?, superseded_by = ? WHERE id = ? AND status != 'superseded'")
        .run(Date.now(), created.id, oldId);
      dbh.prepare('UPDATE memory SET supersedes = ? WHERE id = ?').run(oldId, created.id);
      addVersion(oldId, old.claim, 'superseded', by, `superseded by ${created.id}`);
    }
    dbh.exec('RELEASE supersede_memory');
    return { old: created ? getMemory(oldId) : old, created };
  } catch (error) {
    dbh.exec('ROLLBACK TO supersede_memory; RELEASE supersede_memory');
    throw error;
  }
}

export interface ConflictRow {
  id: string;
  memory_id_a: string;
  memory_id_b: string;
  kind: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
  resolution: string | null;
}

export function createConflict(aId: string, bId: string, kind = 'claim'): ConflictRow {
  const id = randomUUID();
  memDb()
    .prepare(
      'INSERT INTO conflict(id, memory_id_a, memory_id_b, kind, status, created_at) VALUES(?,?,?,?,?,?)'
    )
    .run(id, aId, bId, kind, 'open', Date.now());
  memDb().prepare("UPDATE memory SET status = 'conflicted' WHERE id IN (?,?)").run(aId, bId);
  return memDb().prepare('SELECT * FROM conflict WHERE id = ?').get(id) as unknown as ConflictRow;
}

export function listConflicts(onlyOpen = true): Array<ConflictRow & { a?: MemoryRow; b?: MemoryRow }> {
  const rows = memDb()
    .prepare(`SELECT * FROM conflict ${onlyOpen ? "WHERE status = 'open'" : ''} ORDER BY created_at DESC`)
    .all() as unknown as ConflictRow[];
  return rows.map(r => ({ ...r, a: getMemory(r.memory_id_a) ?? undefined, b: getMemory(r.memory_id_b) ?? undefined }));
}

/** 解决冲突：keep='a' | 'b' | 'both'（both = 都保留为 active，视为范围不同）。 */
export function resolveConflict(
  conflictId: string,
  keep: 'a' | 'b' | 'both',
  by: string
): boolean {
  const c = memDb().prepare('SELECT * FROM conflict WHERE id = ?').get(conflictId) as unknown as
    | ConflictRow
    | undefined;
  if (!c || c.status !== 'open') return false;
  const dbh = memDb();
  const now = Date.now();
  dbh.exec('SAVEPOINT resolve_memory_conflict');
  try {
    const changed = dbh.prepare("UPDATE conflict SET status='resolved', resolved_at=?, resolution=? WHERE id=? AND status='open'")
      .run(now, keep, conflictId);
    if (!changed.changes) {
      dbh.exec('RELEASE resolve_memory_conflict');
      return false;
    }
    for (const side of ['a', 'b'] as const) {
      const id = side === 'a' ? c.memory_id_a : c.memory_id_b;
      const row = getMemory(id);
      // A conflict dialog may have remained open while the user expired,
      // replaced or deleted an entry. Resolving it cannot undo that action.
      if (!row || row.superseded_by || row.valid_to !== null ||
          (row.status !== 'conflicted' && row.status !== 'active')) continue;
      const pending = dbh.prepare("SELECT 1 FROM conflict WHERE status='open' AND (memory_id_a=? OR memory_id_b=?)").get(id, id);
      const status = keep !== 'both' && keep !== side ? 'rejected' : pending ? 'conflicted' : 'active';
      dbh.prepare("UPDATE memory SET status=?, valid_to=?, review_by=?, review_at=? WHERE id=?")
        .run(status, status === 'rejected' ? now : null, by, now, id);
      addVersion(id, row.claim, status, by, 'resolved conflict ' + conflictId);
    }
    dbh.exec('RELEASE resolve_memory_conflict');
    return true;
  } catch (error) {
    dbh.exec('ROLLBACK TO resolve_memory_conflict; RELEASE resolve_memory_conflict');
    throw error;
  }
}

export function memorySummary(): {
  total: number;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
  byScope: Record<string, number>;
  pendingEvidence: number;
  lastReflect: string | null;
} {
  const dbh = memDb();
  const total = (dbh.prepare(`SELECT COUNT(*) AS n FROM memory WHERE ${VISIBLE_MEMORY}`).get() as { n: number }).n;
  const byStatus: Record<string, number> = {};
  for (const r of dbh.prepare(`SELECT status, COUNT(*) AS n FROM memory WHERE ${VISIBLE_MEMORY} GROUP BY status`).all() as Array<{
    status: string;
    n: number;
  }>)
    byStatus[r.status] = r.n;
  const byType: Record<string, number> = {};
  for (const r of dbh.prepare(`SELECT type, COUNT(*) AS n FROM memory WHERE ${VISIBLE_MEMORY} GROUP BY type`).all() as Array<{
    type: string;
    n: number;
  }>)
    byType[r.type] = r.n;
  const byScope: Record<string, number> = {};
  for (const r of dbh.prepare(`SELECT scope, COUNT(*) AS n FROM memory WHERE ${VISIBLE_MEMORY} GROUP BY scope`).all() as Array<{
    scope: string;
    n: number;
  }>)
    byScope[r.scope] = r.n;
  const pendingEvidence = (
    dbh
      .prepare(
        `SELECT COUNT(*) AS n FROM memory WHERE status IN ('active','candidate') AND ${VISIBLE_MEMORY}
         AND NOT EXISTS (SELECT 1 FROM evidence_link e WHERE e.memory_id = memory.id)`
      )
      .get() as { n: number }
  ).n;
  const lastReflect = getMeta('lastReflect');
  return { total, byStatus, byType, byScope, pendingEvidence, lastReflect };
}

export function getMeta(key: string): string | null {
  const row = memDb().prepare('SELECT v FROM meta WHERE k = ?').get(key) as { v?: string } | undefined;
  return row?.v ?? null;
}

export function setMeta(key: string, value: string): void {
  memDb()
    .prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(key, value);
}

export function writeContextManifest(input: {
  sessionId?: string | null;
  intent: string;
  items: unknown[];
  tokens: number;
}): void {
  try {
    memDb()
      .prepare(
        'INSERT INTO context_manifest(id, session_id, intent, items_json, tokens, created_at) VALUES(?,?,?,?,?,?)'
      )
      .run(
        randomUUID(),
        input.sessionId ?? null,
        input.intent,
        JSON.stringify(input.items).slice(0, 20000),
        input.tokens,
        Date.now()
      );
  } catch {
    /* manifest 失败不影响对话 */
  }
}

/** 找出疑似冲突：同 scope+type、normalized 不同、但字符 bigram 相似度高。 */
export function findSimilarActive(
  scope: MemoryScope,
  scopeKey: string | null,
  type: MemoryType,
  claim: string
): MemoryRow[] {
  const normalized = normalizeClaim(claim);
  const rows = memDb()
    .prepare(
      `SELECT * FROM memory WHERE status = 'active' AND scope = ? AND type = ?
       AND (scope_key IS ? OR scope_key = ?) AND ${VISIBLE_MEMORY} LIMIT 200`
    )
    .all(scope, type, normalizeScopeKey(scope, scopeKey), normalizeScopeKey(scope, scopeKey)) as unknown as MemoryRow[];
  const bigrams = (s: string): Set<string> => {
    const chars = Array.from(s);
    const set = new Set<string>();
    for (let i = 0; i + 2 <= chars.length; i += 1) set.add(chars.slice(i, i + 2).join(''));
    return set;
  };
  const field = assignment(claim);
  const target = bigrams(normalized);
  if (target.size === 0) return [];
  return rows.filter(r => {
    if (r.normalized_claim === normalized || r.superseded_by ||
        r.valid_from !== null && r.valid_from > Date.now() || r.valid_to !== null && r.valid_to <= Date.now()) return false;
    if (field && assignment(r.claim) === field) return true;
    const other = bigrams(r.normalized_claim);
    if (other.size === 0) return false;
    let inter = 0;
    for (const g of target) if (other.has(g)) inter += 1;
    const jaccard = inter / (target.size + other.size - inter);
    // 中文短句的 bigram 相似度天然偏高：0.72 + 长度比例约束才算真冲突
    const lenRatio = Math.max(target.size, other.size) / Math.min(target.size, other.size);
    return jaccard >= 0.72 && lenRatio <= 1.8;
  });
}
