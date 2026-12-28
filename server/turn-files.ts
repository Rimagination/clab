import { createHash, randomUUID } from 'node:crypto';
import fs, { promises as io } from 'node:fs';
import path from 'node:path';
import db from './db.js';
import { resolveInside } from './fs.js';
import { captureProjectMedia, deliveryMime } from './project-media.js';
import { saveTaskSources } from './task-sources.js';
import { git } from './worktree.js';
import { compareTurnFiles, textWithRevertedHunks, turnLineCounts, type TurnEditSummary } from '../shared/turn-review-diff.js';

const MAX_FILE = 512 * 1024;
const MAX_TOTAL = 24 * 1024 * 1024;
const MAX_ENTRIES = 4000;
const excluded = /(^|\/)(?:\.[^/]+|node_modules|vendor|dist(?:-electron)?|data|__pycache__|venv|target|coverage|secrets?|credentials?|private_keys?)(?:\/|$)/i;
const privateFile = /(^|\/)(?:[^/]*(?:secret|credential|token|password)[^/]*\.(?:json|ini|ya?ml|toml|txt|key)|[^/]+\.(?:pem|key|pfx|p12|db|sqlite3?))$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

db.exec(`
  CREATE TABLE IF NOT EXISTS turn_file_reviews (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    round_id TEXT NOT NULL,
    root TEXT,
    status TEXT NOT NULL,
    after_version TEXT,
    PRIMARY KEY(session_id, round_id)
  );
  CREATE TABLE IF NOT EXISTS turn_file_changes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    path TEXT NOT NULL,
    before_text TEXT,
    after_text TEXT,
    before_mode INTEGER,
    reverted_at TEXT,
    FOREIGN KEY(session_id, round_id) REFERENCES turn_file_reviews(session_id, round_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS turn_file_changes_round ON turn_file_changes(session_id, round_id);
  CREATE TABLE IF NOT EXISTS project_delivery_files (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB,
    UNIQUE(session_id, round_id, path),
    FOREIGN KEY(session_id, round_id) REFERENCES turn_file_reviews(session_id, round_id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS turn_schedule_artifacts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    modified REAL NOT NULL,
    changed REAL NOT NULL,
    FOREIGN KEY(session_id, round_id) REFERENCES turn_file_reviews(session_id, round_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS turn_schedule_artifacts_attempt ON turn_schedule_artifacts(session_id, attempt_id);
  CREATE TABLE IF NOT EXISTS turn_review_marks (
    change_id TEXT NOT NULL REFERENCES turn_file_changes(id) ON DELETE CASCADE,
    hunk_key TEXT NOT NULL,
    PRIMARY KEY (change_id, hunk_key)
  );
  CREATE TABLE IF NOT EXISTS turn_review_reverts (
    change_id TEXT NOT NULL REFERENCES turn_file_changes(id) ON DELETE CASCADE,
    hunk_key TEXT NOT NULL,
    PRIMARY KEY (change_id, hunk_key)
  );
`);
if (!db.prepare('PRAGMA table_info(turn_file_reviews)').all().some(column => column.name === 'after_version')) {
  db.exec('ALTER TABLE turn_file_reviews ADD COLUMN after_version TEXT');
}

type FileVersion = { text: string; mode: number; modified: number; changed: number };
type FileInfo = { size: number; modified: number; changed: number };
type FileScan = { files: Map<string, FileVersion | null>; outputs?: Map<string, FileInfo>; partial: boolean };
type Review = { root: string; session: string; round: string; overlap: boolean };
const active = new Set<Review>();

function overlaps(a: string, b: string) {
  const within = (base: string, other: string) => {
    const rel = path.relative(base, other);
    return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
  };
  return within(a, b) || within(b, a);
}

function allowed(rel: string) {
  return !!rel && !path.isAbsolute(rel) && !rel.includes(':') && !rel.split('/').includes('..') &&
    !excluded.test(rel) && !privateFile.test(rel);
}

async function scan(root: string, recordOutputs = false, delivery = false): Promise<FileScan> {
  const files = new Map<string, FileVersion | null>();
  const outputs = recordOutputs ? new Map<string, FileInfo>() : undefined;
  const listed = await git(['ls-files', '-c', '-o', '--exclude-standard', '-z', '--', '.'], root);
  let partial = false;
  let total = 0;
  const paths: string[] = [];
  if (listed.ok) {
    for (const rel of new Set(listed.stdout.split('\0'))) {
      if (allowed(rel)) paths.push(rel);
      if (paths.length > MAX_ENTRIES) break;
    }
  } else {
    const walk = async (directory: string) => {
      for (const entry of await io.readdir(path.join(root, directory), { withFileTypes: true })) {
        const rel = directory ? directory + '/' + entry.name : entry.name;
        if (!allowed(rel)) continue;
        if (entry.isDirectory()) await walk(rel);
        else if (entry.isFile()) paths.push(rel);
        if (paths.length > MAX_ENTRIES) return;
      }
    };
    await walk('');
  }
  // Incomplete enumeration cannot establish whether a newly listed file already existed.
  if (paths.length > MAX_ENTRIES) throw new Error('scan-limit');
  // 小批量并发读取，按原路径顺序入账。先完成安全检查再读取内容，保留所有大小限制。
  async function readEntry(rel: string) {
    const absolute = path.join(root, rel);
    try {
      const stats = await io.lstat(absolute);
      if (!stats.isFile() || stats.nlink > 1 || await io.realpath(absolute) !== absolute) return null;
      outputs?.set(rel, { size: stats.size, modified: stats.mtimeMs, changed: stats.ctimeMs });
      if (stats.size > MAX_FILE || (delivery && deliveryMime(rel))) return null;
      const bytes = await io.readFile(absolute);
      total += bytes.length;
      if (total > MAX_TOTAL || bytes.length > MAX_FILE) throw new Error('scan-limit');
      if (bytes.includes(0)) return null;
      return { text: utf8.decode(bytes), mode: stats.mode & 0o777, modified: stats.mtimeMs, changed: stats.ctimeMs };
    } catch (error) {
      if ((error as Error).message === 'scan-limit') throw error;
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
    }
  }
  const batchSize = 8;
  for (let i = 0; i < paths.length; i += batchSize) {
    const batch = paths.slice(i, i + batchSize);
    const entries = await Promise.all(batch.map(readEntry));
    entries.forEach((entry, index) => {
      if (entry === undefined) return;
      if (entry === null) partial = true;
      files.set(batch[index], entry);
    });
  }
  return { files, outputs, partial };
}

function fingerprint(snapshot: FileScan) {
  if (snapshot.partial) return null;
  const content = createHash('sha256');
  const times = createHash('sha256');
  for (const relative of [...snapshot.files.keys()].sort()) {
    const file = snapshot.files.get(relative)!;
    content.update(JSON.stringify([relative, file.mode, file.text]) + '\n');
    times.update(JSON.stringify([relative, file.modified, file.changed]) + '\n');
  }
  return { version: content.digest('hex'), stamp: times.digest('hex') };
}

export async function captureTurnWorkspace(root: string, cwd = root) {
  try {
    if (await io.realpath(cwd) !== root || [...active].some(review => overlaps(review.root, root))) return null;
    const result = await scan(root);
    return [...active].some(review => overlaps(review.root, root)) ? null : fingerprint(result);
  } catch { return null; }
}

export function turnWorkspaceForMessage(session: string, message: string) {
  return db.prepare(`SELECT r.root, r.after_version AS version FROM turn_usage u JOIN turn_file_reviews r
    USING(session_id, round_id) WHERE u.session_id=? AND u.message_id=? AND r.root IS NOT NULL
    AND r.status IN ('ready', 'partial') ORDER BY u.started DESC LIMIT 1`).get(session, message) as
    { root: string; version: string | null } | undefined;
}

export function turnChangedPathsForMessage(session: string, message: string): string[] {
  const rows = db.prepare(`SELECT DISTINCT c.path FROM turn_file_changes c JOIN turn_usage u USING(session_id, round_id)
    WHERE c.session_id=? AND u.message_id=? AND c.reverted_at IS NULL ORDER BY c.path LIMIT 20`)
    .all(session, message) as Array<{ path: string }>;
  return rows.map(row => row.path);
}

export async function beginTurnFiles(session: string, round: string, cwd: string | undefined, scheduleAttempt?: string, delivery = false) {
  const save = (root: string | null, status: string, version: string | null = null) => {
    db.prepare(`INSERT INTO turn_file_reviews (session_id, round_id, root, status, after_version) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, round_id) DO UPDATE SET status=excluded.status, after_version=excluded.after_version`)
      .run(session, round, root, status, version);
  };
  if (!cwd || !path.isAbsolute(cwd)) return async () => { save(null, 'no-workspace'); };
  let root: string;
  try { root = await io.realpath(cwd); } catch { return async () => save(null, 'unavailable'); }
  const review: Review = { root, session, round, overlap: false };
  for (const other of active) {
    if (overlaps(other.root, root)) review.overlap = other.overlap = true;
  }
  active.add(review);
  let before: FileScan | undefined;
  try { before = await scan(root, !!scheduleAttempt || delivery, delivery); } catch { /* A run must still proceed without file review. */ }
  return async (reply?: string) => {
    try {
      if (!before) return save(root, 'unavailable');
      const after = await scan(root, !!scheduleAttempt || delivery, delivery);
      const media = delivery && !review.overlap ? await captureProjectMedia(root, before, after) : [];
      // When two Clab rounds overlap on one worktree, their edits have no reliable owner.
      if (review.overlap) return save(root, 'overlap');
      db.exec('BEGIN IMMEDIATE');
      try {
        save(root, before.partial || after.partial ? 'partial' : 'ready', fingerprint(after)?.version ?? null);
        if (delivery && reply) saveTaskSources(session, round, reply, before.files);
        const insert = db.prepare(`INSERT INTO turn_file_changes
          (id, session_id, round_id, path, before_text, after_text, before_mode) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const rel of new Set([...before.files.keys(), ...after.files.keys()])) {
          const previous = before.files.get(rel);
          const next = after.files.get(rel);
          if (previous === null || next === null || previous?.text === next?.text) continue;
          insert.run(randomUUID(), session, round, rel, previous?.text ?? null, next?.text ?? null, previous?.mode ?? null);
        }
        if (media.length) {
          const addFile = db.prepare(`INSERT INTO project_delivery_files
            (id, session_id, round_id, path, kind, size, data) VALUES (?, ?, ?, ?, ?, ?, ?)`);
          for (const file of media) {
            addFile.run(randomUUID(), session, round, file.path, file.kind, file.size, file.bytes ?? null);
          }
        }
        if (scheduleAttempt && after.outputs) {
          const insertOutput = db.prepare(`INSERT INTO turn_schedule_artifacts
            (id, session_id, round_id, attempt_id, path, size, modified, changed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
          for (const [rel, file] of after.outputs) {
            const old = before.outputs?.get(rel);
            if (old && old.size === file.size && old.modified === file.modified && old.changed === file.changed &&
              before.files.get(rel)?.text === after.files.get(rel)?.text) continue;
            insertOutput.run(randomUUID(), session, round, scheduleAttempt, rel, file.size, file.modified, file.changed);
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch {
      try { save(root, 'unavailable'); } catch { /* Preserve the chat when its review cannot be saved. */ }
    } finally { active.delete(review); }
  };
}

export function scheduleArtifactsForAttempt(session: string, attempt: string) {
  return db.prepare(`SELECT output.id, output.path, output.size, review.root FROM turn_schedule_artifacts output
    JOIN turn_file_reviews review USING(session_id, round_id) WHERE output.session_id=? AND output.attempt_id=? ORDER BY output.path`)
    .all(session, attempt) as { id: string; path: string; size: number; root: string }[];
}

export async function readScheduleArtifact(session: string, id: string) {
  const row = db.prepare(`SELECT outputs.path, outputs.size, outputs.modified, outputs.changed, review.root
    FROM turn_schedule_artifacts outputs JOIN turn_file_reviews review USING (session_id, round_id)
    WHERE outputs.session_id=? AND outputs.id=?`).get(session, id) as (FileInfo & { path: string; root: string }) | undefined;
  if (!row || !allowed(row.path) || row.size > 64 * 1024 * 1024) return;
  const resolved = resolveInside(row.root, row.path);
  if ('error' in resolved || resolved.abs !== path.join(row.root, row.path)) return;
  let file: Awaited<ReturnType<typeof io.open>> | undefined;
  try {
    const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW);
    file = await io.open(resolved.abs, flags);
    const stat = await file.stat();
    if (stat.isFile() && stat.nlink === 1 && stat.size === row.size && stat.mtimeMs === row.modified && stat.ctimeMs === row.changed) {
      const stream = file.createReadStream();
      file = undefined;
      return { path: row.path, size: row.size, stream };
    }
  } catch { /* An artifact can be moved between the run and the download. */ }
  finally { await file?.close().catch(() => {}); }
}

export function turnFiles(session: string, round: string) {
  const review = db.prepare('SELECT status, root FROM turn_file_reviews WHERE session_id=? AND round_id=?')
    .get(session, round) as { status: string; root: string | null } | undefined;
  const changes = db.prepare(`SELECT id, path, reverted_at AS revertedAt,
    CASE WHEN before_text IS NULL THEN 'added' WHEN after_text IS NULL THEN 'deleted' ELSE 'edited' END AS kind
    FROM turn_file_changes WHERE session_id=? AND round_id=? ORDER BY path`).all(session, round) as
    Array<{ id: string; path: string; revertedAt: string | null; kind: 'added' | 'edited' | 'deleted' }>;
  const decisions = new Map(changes.map(change => [change.id, { reviewed: [] as string[], revertedHunks: [] as string[] }]));
  const rows = db.prepare(`SELECT change_id, hunk_key, 0 AS reverted FROM turn_review_marks JOIN turn_file_changes
    ON id=change_id WHERE session_id=? AND round_id=?
    UNION ALL SELECT change_id, hunk_key, 1 FROM turn_review_reverts JOIN turn_file_changes
    ON id=change_id WHERE session_id=? AND round_id=?`).all(session, round, session, round) as
    Array<{ change_id: string; hunk_key: string; reverted: number }>;
  for (const row of rows) decisions.get(row.change_id)?.[row.reverted ? 'revertedHunks' : 'reviewed'].push(row.hunk_key);
  const pending = !review && [...active].some(item => item.session === session && item.round === round);
  return { status: review?.status ?? (pending ? 'pending' : 'history'), root: review?.root,
    changes: changes.map(change => ({ ...change, ...decisions.get(change.id)! })) };
}

function changeOf(session: string, id: string) {
  return db.prepare(`SELECT c.*, r.root FROM turn_file_changes c JOIN turn_file_reviews r
    USING(session_id, round_id) WHERE c.session_id=? AND c.id=?`).get(session, id) as {
    id: string; path: string; root: string; before_text: string | null; after_text: string | null;
    before_mode: number | null; reverted_at: string | null;
  } | undefined;
}

export function readTurnChange(session: string, id: string) {
  const change = changeOf(session, id);
  return change && { path: change.path, before: change.before_text, after: change.after_text, revertedAt: change.reverted_at };
}

export function setTurnReviewMark(session: string, id: string, key: string, reviewed: boolean) {
  const change = changeOf(session, id);
  if (!change || !compareTurnFiles(change.before_text, change.after_text).hunks.some(hunk => hunk.key === key)) return false;
  if (change.reverted_at || (reviewed && db.prepare('SELECT 1 FROM turn_review_reverts WHERE change_id=? AND hunk_key=?').get(id, key))) return false;
  if (reviewed) db.prepare('INSERT OR IGNORE INTO turn_review_marks (change_id, hunk_key) VALUES (?, ?)').run(id, key);
  else db.prepare('DELETE FROM turn_review_marks WHERE change_id=? AND hunk_key=?').run(id, key);
  return true;
}

export function turnChangeEditorTarget(session: string, id: string, side: 'before' | 'after', line: number) {
  const change = changeOf(session, id);
  if (!change?.root || !allowed(change.path)) return null;
  const location = resolveInside(change.root, change.path);
  if ('error' in location || location.rootReal !== change.root || location.abs !== path.join(change.root, change.path)) return null;
  try {
    const stat = fs.lstatSync(location.abs);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_FILE) return null;
    const snapshot = side === 'before' ? change.before_text : change.after_text;
    const exact = snapshot !== null && line <= snapshot.split(/\r\n|\n|\r/).length &&
      fs.readFileSync(location.abs).equals(Buffer.from(snapshot));
    return { path: location.abs, line: exact ? line : undefined };
  } catch { return null; }
}

/** A chat preview never needs the workspace root, file bodies or tool logs. */
export function turnEditSummary(session: string, round: string): TurnEditSummary {
  const { status, changes } = turnFiles(session, round);
  const deadline = performance.now() + 160;
  const files = changes.map(change => {
    const snapshot = performance.now() < deadline && readTurnChange(session, change.id);
    const counts = snapshot ? turnLineCounts(snapshot.before, snapshot.after) : { added: null, removed: null };
    return { id: change.id, path: change.path, ...counts, reverted: !!change.revertedAt,
      partiallyReverted: !change.revertedAt && change.revertedHunks.length > 0 };
  });
  return { partial: status === 'partial', files };
}

/** Check the entire selection before writing, then recheck each file immediately before replacing it. */
export function revertTurnEdits(session: string, round: string, confirmed: string[]) {
  const { status, changes } = turnFiles(session, round);
  const remaining = changes.filter(change => !change.revertedAt);
  if (!['ready', 'partial'].includes(status) || !remaining.length || remaining.length !== confirmed.length ||
      remaining.some((change, index) => change.id !== confirmed[index])) {
    throw new Error('改动清单已更新，请重新核对。');
  }
  for (const change of remaining) revertTurnChange(session, change.id, undefined, true);
  for (const change of remaining) revertTurnChange(session, change.id);
}

export function revertTurnChange(session: string, id: string, key?: string, checkOnly = false) {
  const change = changeOf(session, id);
  if (!change) throw new Error('找不到这次改动。');
  if (change.reverted_at) {
    if (key === undefined) return;
    throw new Error('这份文件的改动已经撤回。');
  }
  const { root, path: relative, before_text: before, after_text: after } = change;
  if (!allowed(relative) || fs.realpathSync(root) !== root) throw new Error('原工作文件夹已变更。');
  if ([...active].some(review => overlaps(review.root, root))) throw new Error('这处工作文件夹还在运行任务，请稍后再撤销。');
  const parentPath = path.posix.dirname(relative);
  const parent = resolveInside(root, parentPath === '.' ? '' : parentPath);
  if ('error' in parent || parent.abs !== path.dirname(path.join(root, relative))) throw new Error('文件目录已变更。');
  const file = path.join(root, relative);
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stats && (!stats.isFile() || stats.nlink > 1 || stats.size > MAX_FILE || fs.realpathSync(file) !== file)) {
    throw new Error('文件类型已变更，无法安全撤销。');
  }
  const reverted = new Set((db.prepare('SELECT hunk_key FROM turn_review_reverts WHERE change_id=?').all(id) as
    Array<{ hunk_key: string }>).map(row => row.hunk_key));
  if (key !== undefined && reverted.has(key)) return;
  const comparison = key !== undefined || reverted.size ? compareTurnFiles(before, after) : undefined;
  if (key !== undefined && (!comparison?.aligned || !comparison.hunks.some(hunk => hunk.key === key))) {
    throw new Error('无法定位这段改动，请重新打开审阅。');
  }
  const expected = comparison ? textWithRevertedHunks(before, after, comparison, reverted) : after;
  if (key !== undefined) reverted.add(key);
  const replacement = key !== undefined && comparison ? textWithRevertedHunks(before, after, comparison, reverted) : before;
  const current = stats ? fs.readFileSync(file) : null;
  const matches = (snapshot: string | null) => current === null ? snapshot === null : snapshot !== null && current.equals(Buffer.from(snapshot));
  // Also allow a block retry when the file was written but saving the decision failed.
  if (!matches(expected) && (key === undefined || !matches(replacement))) {
    throw new Error('文件在这轮之后又有改动，请重新核对。');
  }
  if (checkOnly) return;
  if (!matches(replacement) && replacement === null) fs.unlinkSync(file);
  if (!matches(replacement) && replacement !== null) {
    const temp = path.join(parent.abs, '.' + randomUUID() + '.clab-revert');
    try {
      const mode = key === undefined ? change.before_mode : stats?.mode ?? change.before_mode;
      fs.writeFileSync(temp, replacement, { flag: 'wx', mode: mode == null ? 0o600 : mode & 0o777 });
      if (!stats) fs.linkSync(temp, file);
      else fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  if (key === undefined) {
    db.prepare('UPDATE turn_file_changes SET reverted_at=? WHERE session_id=? AND id=?').run(new Date().toISOString(), session, id);
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO turn_review_reverts (change_id, hunk_key) VALUES (?, ?)').run(id, key);
    db.prepare('DELETE FROM turn_review_marks WHERE change_id=? AND hunk_key=?').run(id, key);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
