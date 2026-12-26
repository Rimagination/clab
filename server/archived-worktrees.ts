import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { promises as io } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import db, { getSession, withTransaction, type DbSession } from './db.js';
import { dataDirPath } from './paths.js';
import { isSessionWorkActive } from './run-hub.js';
import { gitWriting, reserveGitWrite, reserveSessionMove, sessionMoving, workspaceRunning } from './workspace-activity.js';
import { worktreeRootOf } from './worktree.js';

type Workspace = {
  id: string; owner_id: string; session_id: string; agent_id: string; directory: string;
  base_dir: string; branch: string; base_commit: string; merged: number;
};

const execute = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const same = (a: string, b: string) => !path.relative(a, b);
const inside = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);

// No inherited repository/index overrides, maintenance, optional index writes,
// hooks or lazy network fetches when checking an archived checkout.
async function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_/i.test(key) || /^GIT_CONFIG_(GLOBAL|NOSYSTEM)$/i.test(key)));
  const result = await execute('git', ['--no-optional-locks', '--no-replace-objects',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  if (result.stderr || result.stdout.includes('\ufffd')) throw new Error('Git 状态无法确认');
  return result.stdout;
}

function canonicalDirectory(dir: string) {
  return path.isAbsolute(dir) && !/^[/\\]{2}/.test(dir) && path.resolve(dir) === dir
    && fs.lstatSync(dir).isDirectory() && same(fs.realpathSync.native(dir), dir);
}

function managed(row: Workspace) {
  const { directory, base_dir: base, owner_id: owner } = row;
  if (!owner || !/[a-z0-9]/i.test(owner) || row.session_id !== owner || !row.agent_id
    || ![0, 1].includes(row.merged) || !oid.test(row.base_commit)) return false;
  const key = path.basename(directory);
  const root = worktreeRootOf(owner);
  const agent = row.agent_id.replace(/[^a-zA-Z0-9-]/g, '');
  return !!agent && key.slice(0, -7) === agent && /-[0-9a-f]{6}$/.test(key)
    && row.branch === 'clab/wt/' + key && directory === path.join(root, key)
    && !overlaps(directory, base) && !inside(directory, process.cwd()) && !inside(path.join(dataDirPath, 'worktrees'), base)
    && [base, path.join(base, '.git'), path.dirname(root), root, directory].every(canonicalDirectory)
    && fs.lstatSync(path.join(directory, '.git')).isFile();
}

// A session may point to a subdirectory or a symlink alias of the checkout.
// Resolve up to the closest existing ancestor if its leaf is already missing.
function shares(directory: string, other: unknown) {
  if (other == null || other === '') return false;
  if (typeof other !== 'string' || !path.isAbsolute(other) || /^[/\\]{2}/.test(other)) return true;
  if (overlaps(directory, other)) return true;
  let cursor = path.resolve(other);
  for (;;) {
    try {
      const real = fs.realpathSync.native(cursor);
      return overlaps(directory, path.join(real, path.relative(cursor, other)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(cursor) === cursor) return true;
      cursor = path.dirname(cursor);
    }
  }
}

function scheduled(row: Workspace) {
  let text: string;
  try { text = fs.readFileSync(path.join(dataDirPath, 'schedules.json'), 'utf8'); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  const tasks = JSON.parse(text);
  if (!Array.isArray(tasks)) return true;
  for (const task of tasks) {
    if (typeof task?.sessionId !== 'string' || task.sessionId === row.session_id
      || (task.runs !== undefined && !Array.isArray(task.runs))) return true;
    for (const run of task.runs ?? []) {
      if (!run || run.sessionId === row.session_id || shares(row.directory, run.input?.cwd)) return true;
    }
  }
  return false;
}

function exclusive(row: Workspace, session: DbSession) {
  const id = session.id;
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name));
  const referenced = (table: string, where: string, ...values: string[]) => tables.has(table)
    && db.prepare('SELECT 1 FROM ' + table + ' WHERE ' + where + ' LIMIT 1').get(...values);
  const sharedPath = (table: string, column: string, where = '1', ...values: string[]) => tables.has(table)
    && db.prepare('SELECT DISTINCT ' + column + ' AS root FROM ' + table + ' WHERE ' + where)
      .all(...values).some(item => shares(row.directory, item.root));
  if (session.project_id) {
    const project = db.prepare('SELECT path FROM projects WHERE id=?').get(session.project_id);
    if (!project || !same(String(project.path), row.base_dir)) return false;
  }
  return !(scheduled(row)
    || referenced('review_workspaces', 'id<>? AND (session_id=? OR owner_id=?)', row.id, id, id)
    || referenced('review_workspace_prs', 'workspace_id=?', row.id)
    || referenced('review_schedule_workspaces', 'workspace_id=?', row.id)
    || referenced('pull_request_watches', 'session_id=? OR workspace_id=?', id, row.id)
    || referenced('chat_followups', "session_id=? AND state<>'sent'", id)
    || referenced('conversation_forwards', 'source_session_id=? OR target_session_id=?', id, id)
    || referenced('session_organization', "id=? AND (exempt=1 OR stage='later')", id)
    || referenced('solution_variants', 'session_id=?', id)
    || referenced('solution_batches', 'source=?', id)
    || referenced('project_task_runs', 'session_id=?', id)
    || referenced('schedule_step_receipts', 'session_id=?', id)
    || referenced('turn_schedule_artifacts', 'session_id=?', id)
    || referenced('research_tasks', 'session_id=?', id)
    || referenced('research_queue', 'session_id=?', id)
    || referenced('turn_file_reviews', "session_id=? AND status<>'ready'", id)
    || referenced('turn_file_changes', 'session_id=?', id)
    || referenced('session_imports', 'sessionId=?', id)
    || sharedPath('sessions', 'cwd', 'id<>?', id)
    || sharedPath('projects', 'path')
    || sharedPath('review_workspaces', 'directory', 'id<>?', row.id)
    || sharedPath('review_workspaces', 'base_dir')
    || sharedPath('pull_request_watches', 'directory')
    || sharedPath('project_task_runs', 'workspace')
    || sharedPath('session_imports', 'cwd')
    || sharedPath('turn_file_reviews', 'root', 'session_id<>?', id));
}

function candidate(row: Workspace, before: number, protectedIds: ReadonlySet<string>) {
  const session = getSession(row.owner_id);
  const old = (time: unknown) => typeof time === 'string' && Date.parse(time) < before
    && new Date(time).toISOString() === time;
  if (!session || !old(session.archived_at) || !old(session.updated_at) || session.kind !== 'direct'
    || session.cwd !== row.directory || session.agent_id !== row.agent_id || session.paused_message_id
    || session.pinned || session.paused_reply_id || session.paused_guidance || session.handoff_context || isSessionWorkActive(session.id)
    || [session.id, row.id, row.directory, row.base_dir].some(id => protectedIds.has(id))
    || !managed(row) || !exclusive(row, session)) return;
  const last = db.prepare('SELECT MAX(created_at) AS at FROM messages WHERE session_id=?').get(session.id);
  if (last?.at != null && !old(last.at)) return;
  const runs = db.prepare('SELECT status,finished_at FROM runs WHERE session_id=? ORDER BY started_at DESC').all(session.id);
  if (runs.some(run => !old(run.finished_at)) || (runs.length && runs[0].status !== 'finished')) return;
  return session;
}

// Independently account for every entry, including empty directories and files
// hidden from status by local ignore rules, flags or content filters.
async function onlyTrackedFiles(directory: string) {
  const listing = await git(directory, 'ls-files', '-v', '--stage', '-z');
  const files = new Map<string, string>();
  const folders = new Set<string>();
  for (const entry of listing.split('\0')) {
    if (!entry) continue;
    const match = /^H 100(?:644|755) ([a-f0-9]+) 0\t(.+)$/.exec(entry);
    if (!match || !oid.test(match[1]) || files.size >= 20000) return false;
    const file = path.join(directory, match[2]);
    if (same(directory, file) || !inside(directory, file) || files.has(file)) return false;
    files.set(file, match[1]);
    for (let dir = path.dirname(file); dir !== directory; dir = path.dirname(dir)) folders.add(dir);
  }
  const queue = [directory];
  let total = 0;
  while (queue.length) {
    const current = queue.pop()!;
    for (const entry of await io.readdir(current, { withFileTypes: true })) {
      if (current === directory && entry.name === '.git' && entry.isFile()) continue;
      const file = path.join(current, entry.name);
      if (entry.isDirectory() && folders.delete(file)) { queue.push(file); continue; }
      const sha = files.get(file);
      if (!entry.isFile() || !sha) return false;
      const stat = await io.lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024
        || (total += stat.size) > 256 * 1024 * 1024) return false;
      const bytes = await io.readFile(file);
      const blob = (data: Buffer) => createHash(sha.length === 40 ? 'sha1' : 'sha256')
        .update('blob ' + data.length + '\0').update(data).digest('hex');
      if (blob(bytes) !== sha && (bytes.includes(0)
        || blob(Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')) !== sha)) return false;
      files.delete(file);
    }
  }
  return files.size === 0 && folders.size === 0;
}

// Git removes the private administrative directory too. An extra file, local
// ref, operation in progress or custom checkout config must survive cleanup.
async function standardAdminDirectory(admin: string, dir: string) {
  for (const entry of await io.readdir(admin, { withFileTypes: true })) {
    if (entry.isFile() && ['HEAD', 'index', 'gitdir', 'commondir'].includes(entry.name)) continue;
    if (entry.isFile() && entry.name === 'ORIG_HEAD') {
      await git(dir, 'merge-base', '--is-ancestor', 'ORIG_HEAD', 'HEAD');
      continue;
    }
    if (entry.isFile() && entry.name === 'COMMIT_EDITMSG') {
      const draft = await io.readFile(path.join(admin, entry.name), 'utf8');
      const message = await git(dir, 'log', '-1', '--no-show-signature', '--format=%B', 'HEAD');
      if (draft.trimEnd() !== message.trimEnd()) return false;
      continue;
    }
    if (!entry.isDirectory() || !['logs', 'refs'].includes(entry.name)) return false;
    const contents = await io.readdir(path.join(admin, entry.name), { withFileTypes: true });
    if (contents.some(file => entry.name !== 'logs' || !file.isFile() || file.name !== 'HEAD')) return false;
  }
  return true;
}

async function verified(row: Workspace) {
  const { base_dir: base, directory: dir, branch } = row;
  const entries = (await git(base, 'worktree', 'list', '--porcelain', '-z')).split('\0\0')
    .filter(Boolean).map(block => block.split('\0'));
  const match = entries.filter(entry => same(entry[0].slice(9), dir));
  if (!entries[0]?.[0]?.startsWith('worktree ') || !same(entries[0][0].slice(9), base)
    || !entries[0][2]?.startsWith('branch refs/heads/') || match.length !== 1
    || match[0].length !== 3 || match[0][2] !== 'branch refs/heads/' + branch) return false;
  const head = match[0][1]?.slice(5);
  if (!oid.test(head) || (head !== row.base_commit && !row.merged)) return false;
  const admin = (await git(dir, 'rev-parse', '--absolute-git-dir')).trim();
  if (!same(path.dirname(admin), path.join(base, '.git', 'worktrees')) || !canonicalDirectory(path.normalize(admin))
    || !same((await git(dir, 'rev-parse', '--show-toplevel')).trim(), dir)
    || !same((await git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim(), path.join(base, '.git'))
    || (await git(dir, 'symbolic-ref', 'HEAD')).trim() !== 'refs/heads/' + branch
    || (await git(dir, 'rev-parse', 'HEAD')).trim() !== head) return false;
  const inProgress = /(?:\.lock$|^(?:MERGE_HEAD|REBASE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|rebase-apply|rebase-merge|sequencer|locked|config\.worktree)$)/;
  if (!await standardAdminDirectory(admin, dir)
    || (await io.readdir(path.join(base, '.git'))).some(item => inProgress.test(item))) return false;
  await git(base, 'merge-base', '--is-ancestor', row.base_commit, head);
  await git(base, 'merge-base', '--is-ancestor', head, 'HEAD');
  return await onlyTrackedFiles(dir) && await cleanHead(row, head) && head;
}

async function cleanHead(row: Workspace, head: string) {
  const status = await git(row.directory, 'status', '--porcelain=v2', '--branch', '-z',
    '--ignored=matching', '--untracked-files=all', '--ignore-submodules=none');
  const [commit, branch, ...changes] = status.split('\0');
  return commit === '# branch.oid ' + head && branch === '# branch.head ' + row.branch
    && changes.every(line => !line || line.startsWith('# branch.upstream ') || line.startsWith('# branch.ab '));
}

const select = 'SELECT w.id,w.owner_id,w.session_id,w.agent_id,w.directory,w.base_dir,w.branch,w.base_commit,w.merged ' +
  "FROM review_workspaces w JOIN sessions s ON s.id=w.owner_id WHERE w.owner_type='session' AND s.archived_at IS NOT NULL";

async function remove(row: Workspace, session: DbSession, head: string, protectedIds: ReadonlySet<string>) {
  // Commit the safe fallback first. Even a process exit inside Git will leave
  // the archived conversation attached to its original, verified checkout.
  withTransaction(() => {
    const updated = db.prepare('UPDATE sessions SET cwd=?,sdk_session_id=NULL,sdk_thread_permission=NULL ' +
      'WHERE id=? AND cwd=? AND archived_at=? AND updated_at=?')
      .run(row.base_dir, session.id, row.directory, session.archived_at!, session.updated_at);
    const deleted = db.prepare('DELETE FROM review_workspaces WHERE id=? AND session_id=?').run(row.id, session.id);
    if (updated.changes !== 1 || deleted.changes !== 1) throw new Error('工作树状态已变化');
  });
  try {
    // A long file scan or an external editor can race the first inspection.
    // Check again after the database transition, before the sole Git write.
    await git(row.base_dir, 'merge-base', '--is-ancestor', head, 'HEAD');
    const clean = await cleanHead(row, head);
    const current = getSession(session.id);
    if (!clean || !current || current.cwd !== row.base_dir || current.archived_at !== session.archived_at
      || current.updated_at !== session.updated_at || current.pinned || protectedIds.has(session.id)
      || isSessionWorkActive(session.id) || !managed(row) || !exclusive(row, current)) throw new Error('工作现场已变化');
    await git(row.base_dir, 'worktree', 'remove', '--', row.directory);
  } catch (error) {
    // A failed removal may have removed some files. Only reattach a checkout
    // that Git still recognises under the exact original path and branch.
    if (managed(row) && (await git(row.directory, 'symbolic-ref', 'HEAD')).trim() === 'refs/heads/' + row.branch) {
      withTransaction(() => {
        const restored = db.prepare('UPDATE sessions SET cwd=?,sdk_session_id=?,sdk_thread_permission=? ' +
          'WHERE id=? AND cwd=? AND archived_at=? AND updated_at=? AND sdk_session_id IS NULL')
          .run(row.directory, session.sdk_session_id, session.sdk_thread_permission ?? null,
            session.id, row.base_dir, session.archived_at!, session.updated_at);
        if (restored.changes !== 1) throw new Error('会话已变化');
        db.prepare('INSERT INTO review_workspaces(id,owner_type,owner_id,agent_id,directory,base_dir,branch,base_commit,session_id,merged) ' +
          "VALUES(?,'session',?,?,?,?,?,?,?,?)").run(row.id, row.owner_id, row.agent_id, row.directory,
          row.base_dir, row.branch, row.base_commit, session.id, row.merged);
      });
    }
    throw error;
  }
}

export async function tidyArchivedWorktrees(days: number, preview: boolean, protectedIds: ReadonlySet<string>)
  : Promise<{ eligible: number; cleaned: number; kept: number }> {
  if (!Number.isSafeInteger(days) || days <= 0 || typeof preview !== 'boolean') throw new Error('请指定正整数天数和整理方式。');
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_workspaces'").get())
    return { eligible: 0, cleaned: 0, kept: 0 };
  const before = Date.now() - days * 86_400_000;
  const rows = db.prepare(select).all() as unknown as Workspace[];
  let eligible = 0, cleaned = 0;
  for (const row of rows) {
    let releaseMove: (() => void) | undefined, releaseGit: (() => void) | undefined;
    try {
      if (sessionMoving(row.owner_id) || !candidate(row, before, protectedIds)
        || [row.directory, row.base_dir].some(dir => gitWriting(dir) || workspaceRunning(dir))) continue;
      if (!preview) {
        releaseMove = reserveSessionMove(row.owner_id);
        releaseGit = reserveGitWrite(row.directory, row.base_dir);
      }
      const head = await verified(row);
      if (!head) continue;
      const session = candidate(row, before, protectedIds);
      if (!session || JSON.stringify(db.prepare(select + ' AND w.id=?').get(row.id)) !== JSON.stringify(row)) continue;
      eligible++;
      if (preview) continue;
      await remove(row, session, head, protectedIds);
      cleaned++;
    } catch { /* An unreadable or changing checkout must never trigger a forced removal. */ }
    finally { releaseGit?.(); releaseMove?.(); }
  }
  return { eligible, cleaned, kept: rows.length - (preview ? eligible : cleaned) };
}
