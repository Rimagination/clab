// node --import tsx scripts/verify-archived-worktrees.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const parent = fs.realpathSync.native(os.tmpdir());
const root = fs.mkdtempSync(path.join(parent, 'clab-archived-'));
const base = path.join(root, 'repo');
const data = path.join(root, 'data');
fs.mkdirSync(base);
for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];
Object.assign(process.env, {
  CLAB_DATA_DIR: data, CLAB_EXT_HOME: root, CLAB_AUTO_REFLECT: '0', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(root, 'no-global-config'), GIT_TERMINAL_PROMPT: '0',
});
// Exercise the same reference checks as a running desktop, with every table present.
await import('../server/index.ts');
const { registerSessionOrganizer } = await import('../server/session-organizer.ts');
const { defaultRules } = await import('../shared/session-organizer.ts');
const organizer = registerSessionOrganizer(express(), { hosts: () => [] });
const { tidyArchivedWorktrees } = await import('../server/archived-worktrees.ts');
const { createWorktrees } = await import('../server/worktree.ts');
const { rememberWorktree, linkReviewWorkspace, managedWorkspace } = await import('../server/worktree-review.ts');
const { occupyWorkspace, reserveGitWrite, reserveSessionMove } = await import('../server/workspace-activity.ts');
const db = await import('../server/db.ts');
const sql = db.default;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }).trim();
const old = new Date(Date.now() - 45 * 86_400_000).toISOString();
const now = new Date().toISOString();
const protectedIds = new Set();
const run = preview => tidyArchivedWorktrees(30, preview, protectedIds);
let project;
const session = (id, cwd, archive = old) => db.createSession({
  id, title: 'test', model: '', agent_id: 'codex', kind: 'direct', agent_ids: null, orchestration: null,
  system_prompt: null, sdk_session_id: 'old-thread', sdk_thread_permission: 'default', project_id: project.id,
  reasoning_effort: null, scenario_id: null, cwd, archived_at: archive, created_at: old, updated_at: old,
});
async function checkout(archive = old) {
  const id = randomUUID();
  const batch = await createWorktrees(base, ['codex'], id);
  const slot = batch.slots.get('codex');
  assert.ok(slot?.baseCommit, JSON.stringify(batch.failures));
  session(id, slot.dir, archive);
  rememberWorktree('session', id, batch, slot);
  linkReviewWorkspace(slot.dir, id);
  return { id, ...slot, workspaceId: managedWorkspace(slot.dir).id };
}
const intact = item => {
  assert.ok(fs.existsSync(path.join(item.dir, '.git')));
  assert.equal(db.getSession(item.id).cwd, item.dir);
  assert.equal(managedWorkspace(item.dir).id, item.workspaceId);
};
const key = item => git(item.dir, 'rev-parse', '--absolute-git-dir');
try {
  git(base, 'init', '-q');
  git(base, 'config', 'user.name', 'Test');
  git(base, 'config', 'user.email', 'test@example.invalid');
  git(base, 'config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(base, 'file.txt'), 'tracked\r\n');
  fs.writeFileSync(path.join(base, '.gitignore'), 'ignored.txt\n');
  git(base, 'add', '--all');
  git(base, 'commit', '-qm', 'base');
  project = db.getOrCreateProject(base);
  const clean = await checkout();
  db.createMessage({ id: randomUUID(), session_id: clean.id, role: 'user', content: 'history', created_at: old });
  sql.prepare("UPDATE sessions SET updated_at=?,sdk_thread_permission='default' WHERE id=?").run(old, clean.id);
  const index = path.join(key(clean), 'index');
  const indexTime = fs.statSync(index).mtimeMs;
  const writes = () => sql.prepare('SELECT total_changes() AS n').get().n;
  const start = writes();
  await assert.rejects(tidyArchivedWorktrees(0, false, protectedIds));
  await assert.rejects(tidyArchivedWorktrees(1.5, false, protectedIds));
  assert.deepEqual(await run(true), { eligible: 1, cleaned: 0, kept: 0 });
  assert.equal(writes(), start);
  assert.equal(fs.statSync(index).mtimeMs, indexTime);
  intact(clean);
  for (const lock of [
    () => occupyWorkspace(clean.dir, 'busy'), () => reserveGitWrite(base), () => reserveSessionMove(clean.id),
  ]) {
    const release = lock();
    try { assert.equal((await run(false)).cleaned, 0); }
    finally { release(); }
    intact(clean);
  }
  protectedIds.add(clean.id);
  assert.equal((await run(false)).cleaned, 0);
  protectedIds.clear();
  const scheduleFile = path.join(data, 'schedules.json');
  for (const schedule of ['{', JSON.stringify([{ sessionId: clean.id }]),
    JSON.stringify([{ sessionId: 'different', runs: [{ input: { cwd: clean.dir } }] }])]) {
    fs.writeFileSync(scheduleFile, schedule);
    assert.equal((await run(false)).cleaned, 0);
    intact(clean);
  }
  fs.writeFileSync(scheduleFile, '[]');
  const shared = randomUUID();
  session(shared, path.join(clean.dir, 'subdirectory'), null);
  assert.equal((await run(false)).cleaned, 0);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(clean.dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  sql.prepare('UPDATE sessions SET cwd=? WHERE id=?').run(alias, shared);
  assert.equal((await run(false)).cleaned, 0);
  fs.unlinkSync(alias);
  sql.prepare('DELETE FROM sessions WHERE id=?').run(shared);
  sql.prepare("INSERT INTO project_tasks(id,project_id,title,created_at,updated_at) VALUES('task',?,'fixture',?,?)")
    .run(project.id, old, old);
  sql.prepare(`INSERT INTO project_task_runs(id,task_id,agent_id,workspace,status,started_at)
    VALUES('run','task','codex',?,'finished',1)`).run(clean.dir);
  assert.equal((await run(false)).cleaned, 0);
  sql.prepare('DELETE FROM project_tasks WHERE id=?').run('task');
  sql.prepare('INSERT INTO review_schedule_workspaces VALUES(?,?)').run(clean.workspaceId, 'schedule');
  assert.equal((await run(false)).cleaned, 0);
  sql.exec('DELETE FROM review_schedule_workspaces');
  intact(clean);
  console.log('PASS read-only preview, age settings, workspace locks, protected sessions, aliases, tasks and schedule references');

  // Simulate an external process locking exactly after the safe fallback is
  // persisted. Plain "git worktree remove" must fail and restore the pointers.
  const admin = key(clean);
  sql.function('lock_fixture', () => { fs.writeFileSync(path.join(admin, 'locked'), 'test lock'); return 1; });
  sql.exec('CREATE TEMP TRIGGER lock_before_removal AFTER DELETE ON review_workspaces BEGIN SELECT lock_fixture(); END');
  const failure = await run(false);
  assert.deepEqual(failure, { eligible: 1, cleaned: 0, kept: 1 });
  sql.exec('DROP TRIGGER lock_before_removal');
  intact(clean);
  assert.equal(db.getSession(clean.id).sdk_session_id, 'old-thread');
  git(base, 'worktree', 'unlock', clean.dir);
  sql.exec("CREATE TEMP TRIGGER fail_detach BEFORE DELETE ON review_workspaces BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.equal((await run(false)).cleaned, 0);
  sql.exec('DROP TRIGGER fail_detach');
  intact(clean);
  assert.equal(db.getSession(clean.id).sdk_session_id, 'old-thread');
  sql.function('write_ignored', () => { fs.writeFileSync(path.join(clean.dir, 'ignored.txt'), 'late change'); return 1; });
  sql.exec('CREATE TEMP TRIGGER external_write AFTER DELETE ON review_workspaces BEGIN SELECT write_ignored(); END');
  assert.equal((await run(false)).cleaned, 0);
  sql.exec('DROP TRIGGER external_write');
  intact(clean);
  assert.equal(fs.readFileSync(path.join(clean.dir, 'ignored.txt'), 'utf8'), 'late change');
  fs.unlinkSync(path.join(clean.dir, 'ignored.txt'));
  const merged = await checkout();
  fs.writeFileSync(path.join(merged.dir, 'merged.txt'), 'verified');
  git(merged.dir, 'add', 'merged.txt');
  git(merged.dir, 'commit', '-qm', 'merged change');
  git(base, 'merge', '--no-ff', '--no-edit', merged.branch);
  sql.prepare('UPDATE review_workspaces SET merged=1 WHERE id=?').run(merged.workspaceId);
  const original = git(base, 'rev-parse', 'HEAD');
  const rules = { ...defaultRules, cleanupDays: 30 };
  assert.deepEqual((await organizer.scan(true, rules)).worktrees, { eligible: 2, cleaned: 0, kept: 0 });
  const cleanup = (await organizer.scan(false, rules)).worktrees;
  assert.deepEqual(cleanup, { eligible: 2, cleaned: 2, kept: 0 });
  for (const item of [clean, merged]) {
    assert.equal(fs.existsSync(item.dir), false);
    assert.ok(git(base, 'rev-parse', '--verify', 'refs/heads/' + item.branch));
    assert.equal(managedWorkspace(item.dir), undefined);
    const restored = db.setSessionArchived(item.id, false);
    assert.equal(restored.cwd, base);
    assert.equal(restored.project_id, project.id);
    assert.equal(restored.sdk_session_id, null);
    assert.equal(restored.sdk_thread_permission, null);
  }
  assert.equal(git(base, 'rev-parse', 'HEAD'), original);
  assert.equal(db.getMessagesBySession(clean.id)[0].content, 'history');
  assert.equal(db.getProject(project.id).id, project.id);
  console.log('PASS failure rollback, original directory and project restored, branches, commits and chat history retained');

  const keep = [await checkout(now), await checkout(null)];
  const protect = async mutate => {
    const item = await checkout();
    mutate(item);
    keep.push(item);
  };
  await protect(item => sql.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now, item.id));
  await protect(item => sql.prepare("UPDATE sessions SET paused_message_id='pending' WHERE id=?").run(item.id));
  await protect(item => sql.prepare("UPDATE review_workspaces SET owner_type='task' WHERE id=?").run(item.workspaceId));
  await protect(item => fs.writeFileSync(path.join(item.dir, 'ignored.txt'), 'ignored content'));
  await protect(item => fs.writeFileSync(path.join(item.dir, 'untracked.txt'), 'new content'));
  await protect(item => fs.writeFileSync(path.join(item.dir, 'file.txt'), 'changed'));
  await protect(item => { git(item.dir, 'update-index', '--assume-unchanged', 'file.txt');
    fs.writeFileSync(path.join(item.dir, 'file.txt'), 'hidden change'); });
  await protect(item => { fs.writeFileSync(path.join(item.dir, 'file.txt'), 'staged'); git(item.dir, 'add', 'file.txt'); });
  await protect(item => { git(item.dir, 'commit', '--allow-empty', '-qm', 'independent');
    sql.prepare('UPDATE review_workspaces SET merged=1 WHERE id=?').run(item.workspaceId); });
  await protect(item => git(base, 'worktree', 'lock', item.dir));
  await protect(item => fs.writeFileSync(path.join(key(item), 'user-note'), 'preserve'));
  await protect(item => git(item.dir, 'checkout', '--detach', '-q'));
  await protect(item => sql.prepare("UPDATE review_workspaces SET base_dir=directory WHERE id=?").run(item.workspaceId));
  const fake = await checkout();
  const elsewhere = path.join(root, 'elsewhere');
  git(base, 'worktree', 'move', fake.dir, elsewhere);
  sql.prepare('UPDATE review_workspaces SET directory=? WHERE id=?').run(elsewhere, fake.workspaceId);
  sql.prepare('UPDATE sessions SET cwd=? WHERE id=?').run(elsewhere, fake.id);
  keep.push({ ...fake, dir: elsewhere });
  assert.equal((await run(false)).cleaned, 0);
  for (const item of keep) intact(item);
  assert.equal(git(base, 'rev-parse', 'HEAD'), original);
  console.log('PASS active and recent sessions, paused tasks, hidden/staged/untracked edits, locks, independent commits and mismatched paths preserved');
} finally {
  // The desktop initializes all three SQLite stores. Windows keeps open database files locked.
  if (fs.existsSync(path.join(data, 'memory.db'))) (await import('../server/memstore/store.ts')).memDb().close();
  if (fs.existsSync(path.join(data, 'library.db'))) (await import('../server/library/store.ts')).libraryDb().close();
  db.default.close();
  const fixture = fs.realpathSync.native(root);
  assert.equal(path.dirname(fixture), parent);
  assert.match(path.basename(fixture), /^clab-archived-[A-Za-z0-9]+$/);
  // The async Windows removal path also handles read-only Git objects.
  await fs.promises.rm(fixture, { recursive: true, maxRetries: 2 });
}
