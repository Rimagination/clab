// node --import tsx scripts/verify-session-transfer.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

fs.mkdirSync('.tmp/migrate', { recursive: true });
const parent = fs.realpathSync('.tmp/migrate');
const root = fs.mkdtempSync(path.join(parent, 'transfer-'));
process.env.CLAB_DATA_DIR = path.join(root, 'data');
process.env.CLAB_EXT_HOME = root;
process.env.CLAB_AUTO_REFLECT = '0';
const { registerSessionTransferRoutes } = await import('../server/session-transfer.ts');
const { reserveSessionMove, reserveGitWrite } = await import('../server/workspace-activity.ts');
const db = await import('../server/db.ts');
const source = path.join(root, 'source');
const target = path.join(root, 'target');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
const write = (dir, name, contents) => fs.writeFileSync(path.join(dir, name), contents);
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const count = () => db.default.prepare('SELECT COUNT(*) AS total FROM sessions').get().total;
const calls = [];
const urls = {};
const servers = [];
const post = (id, route, body) => fetch(urls[id] + route, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const transport = {
  hosts: () => [{ id: 'alpha', name: 'A' }, { id: 'beta', name: 'B' }],
  request(id, route, body) {
    assert.match(route, /^\/api\/session-transfer\/peer\/(export|inspect|import)$/);
    calls.push({ id, route, body });
    return post(id, route, body);
  },
};
const request = async (route, body, status = 200) => {
  const response = await post('local', '/api/session-transfer/' + route, body);
  const data = await response.json();
  assert.equal(response.status, status, route + ' ' + JSON.stringify(data).slice(0, 320));
  return data;
};
const create = (id, group = false) => {
  const now = new Date().toISOString();
  db.createSession({
    id, title: '迁移测试', model: 'model', agent_id: group ? null : 'codex',
    agent_ids: group ? '["codex","gemini"]' : null, kind: group ? 'group' : 'direct', orchestration: null,
    sdk_session_id: 'source-sdk', system_prompt: 'PRIVATE PROMPT', cwd: source,
    reasoning_effort: null, scenario_id: null, permission_mode: 'bypassPermissions', created_at: now, updated_at: now,
  });
  const message = (role, content) => db.createMessage({
    id: randomUUID(), session_id: id, role, content, model: null, author_agent_id: role === 'assistant' ? 'codex' : null,
    tool_calls: 'PRIVATE TOOL', created_at: now,
  });
  message('user', 'Build a clock\nTOKEN=abc-do-not-transfer\n\n[附件]\n- /private/attachment.txt');
  message('assistant', 'First revision ready\n{"clientSecret":"PRIVATE JSON","sdkSessionId":"PRIVATE THREAD"}');
};

try {
  // Separate loopback HTTP peers with independent preview tickets, sharing a
  // disposable SQLite store so the assertions can inspect resulting sessions.
  for (const id of ['local', 'alpha', 'beta']) {
    const app = express();
    app.use(express.json({ limit: '20mb' }));
    registerSessionTransferRoutes(app, transport);
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    urls[id] = 'http://127.0.0.1:' + server.address().port;
  }
  fs.mkdirSync(source);
  git(source, 'init', '-q');
  git(source, 'config', 'core.autocrlf', 'true');
  write(source, '.gitignore', 'ignored.txt\n');
  for (const name of ['both.txt', 'delete.txt', 'removed.txt', 'keep.txt']) write(source, name, 'base\r\n');
  git(source, 'add', '--all');
  git(source, '-c', 'user.name=Clab Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  git(root, 'clone', '--local', '--quiet', source, target);
  git(target, 'config', 'core.autocrlf', 'true');
  write(target, 'keep.txt', 'target dirty\r\n');
  git(target, 'add', 'keep.txt');
  write(source, 'both.txt', 'staged\r\n');
  write(source, 'added.txt', 'added\r\n');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5t8AAAAASUVORK5CYII=', 'base64');
  write(source, 'test.png', png);
  git(source, 'add', 'both.txt', 'added.txt', 'test.png');
  git(source, 'rm', '-q', 'removed.txt');
  fs.unlinkSync(path.join(source, 'delete.txt'));
  write(source, 'both.txt', 'unstaged\r\n');
  write(source, '新 文件.txt', 'new\r\n');
  write(source, '.env', 'PRIVATE FILE');
  write(source, 'ignored.txt', 'PRIVATE FILE');
  write(source, 'keys.json', '{"token":"PRIVATE FILE"}');
  write(source, 'unsupported.bin', Buffer.from([0, 1, 255]));
  fs.mkdirSync(path.join(source, '.ssh'));
  write(source, '.ssh/id_ed25519', 'PRIVATE FILE');
  create('test');
  create('group', true);
  const selection = { sourceHostId: 'local', targetHostId: 'alpha', sessionId: 'test', withWorkspace: true, targetDirectory: target };
  const initial = count();
  const release = reserveSessionMove('test');
  await request('preview', selection, 409);
  release();
  await request('preview', { ...selection, targetHostId: 'offline' }, 409);
  await request('preview', { ...selection, targetHostId: 'local' }, 409);
  const preview = await request('preview', selection);
  assert.equal(preview.workspace.files.length, 6);
  assert.equal(preview.workspace.omitted, 4);
  assert.deepEqual(preview.workspace.skipped, ['keys.json', 'unsupported.bin']);
  assert.equal(preview.messageCount, 2);
  assert.ok(preview.redactions >= 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['digest', 'directory', 'head']);
  assert.equal(count(), initial);
  const confirmations = await Promise.all([1, 2].map(() => post('local', '/api/session-transfer/confirm', { token: preview.token })));
  assert.deepEqual(confirmations.map(response => response.status).sort(), [200, 409]);
  const result = await confirmations.find(response => response.ok).json();
  assert.equal(result.hostId, 'alpha');
  assert.notEqual(result.sessionId, 'test');
  assert.ok(result.cwd.startsWith(path.join(root, 'data', 'worktrees') + path.sep));
  const imported = db.getSession(result.sessionId);
  assert.equal(imported.cwd, result.cwd);
  assert.match(imported.handoff_context, /Build a clock/);
  assert.equal(imported.sdk_session_id, null);
  assert.equal(imported.system_prompt, null);
  assert.equal(imported.permission_mode, 'default');
  assert.equal(db.getSession('test').sdk_session_id, 'source-sdk');
  assert.equal(db.getMessagesBySession(result.sessionId).length, 2);
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE|source-sdk|abc-do-not-transfer|attachment\.txt|id_ed25519|\.env/);
  assert.equal(git(result.cwd, 'show', ':both.txt'), 'staged');
  assert.equal(read(result.cwd, 'both.txt'), 'unstaged\r\n');
  assert.equal(read(result.cwd, '新 文件.txt'), 'new\r\n');
  assert.deepEqual(fs.readFileSync(path.join(result.cwd, 'test.png')), png);
  assert.equal(git(result.cwd, 'diff', '--cached', '--name-status', '--no-renames'), git(source, 'diff', '--cached', '--name-status', '--no-renames'));
  assert.equal(git(result.cwd, 'diff', '--name-status', '--no-renames'), git(source, 'diff', '--name-status', '--no-renames'));
  assert.equal(git(target, 'show', ':keep.txt'), 'target dirty');
  assert.equal(read(source, 'both.txt'), 'unstaged\r\n');
  assert.equal(db.default.prepare('SELECT session_id FROM review_workspaces WHERE directory=?').get(result.cwd).session_id, result.sessionId);
  await request('confirm', { token: preview.token }, 409);
  assert.equal(count(), initial + 1);
  console.log('PASS Git worktree, staged/unstaged/new/deleted, PNG, CRLF, redaction, original preserved, one-shot confirmation');
  const remote = { ...selection, sourceHostId: 'alpha', sessionId: 'group', withWorkspace: false };
  for (const targetHostId of ['local', 'beta']) {
    const plan = await request('preview', { ...remote, targetHostId });
    assert.equal(plan.workspace, null);
    const copy = await request('confirm', { token: plan.token });
    assert.equal(copy.hostId, targetHostId);
    assert.equal(copy.cwd, null);
    assert.equal(db.getSession(copy.sessionId).agent_ids, '["codex","gemini"]');
    assert.equal(db.getSession(copy.sessionId).kind, 'group');
  }
  const changed = await request('preview', selection);
  write(source, 'both.txt', 'changed after preview\r\n');
  assert.match((await request('confirm', { token: changed.token }, 409)).error, /来源内容已变化/);
  const pack = await request('peer/export', { sessionId: 'test', withWorkspace: true });
  const before = git(target, 'worktree', 'list', '--porcelain');
  const branches = git(target, 'branch', '--list');
  const importBundle = async bundle => {
    const digest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
    const { ticket } = await request('peer/inspect', { digest, directory: target, head: pack.workspace.head });
    return request('peer/import', { ticket, bundle }, 409);
  };
  for (const change of [
    { ...pack, version: 2 },
    { ...pack, sdk_session_id: 'private' },
    { ...pack, messages: Array(1001).fill(pack.messages[0]) },
    { ...pack, messages: [{ ...pack.messages[0], content: '{"accessToken":"do-not-send"}' }] },
    { ...pack, workspace: { ...pack.workspace, files: [{ path: '.git/config', working: null }] } },
    { ...pack, workspace: { ...pack.workspace, files: [{ path: '../escape', working: { mode: '100644', text: 'no' } }] } },
    { ...pack, workspace: { ...pack.workspace, files: [{ path: 'absent.txt', working: null }] } },
  ]) await importBundle(change);
  const unlock = reserveGitWrite(target);
  try { assert.match((await importBundle(pack)).error, /工作区/); }
  finally { unlock(); }
  db.default.exec("CREATE TEMP TRIGGER fail_import BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'test database failure'); END");
  try { assert.match((await importBundle(pack)).error, /test database failure/); }
  finally { db.default.exec('DROP TRIGGER fail_import'); }
  assert.equal(git(target, 'worktree', 'list', '--porcelain'), before);
  assert.equal(git(target, 'branch', '--list'), branches);
  const stale = await request('preview', selection);
  git(target, '-c', 'user.name=Clab Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'advance');
  assert.match((await request('confirm', { token: stale.token }, 409)).error, /HEAD/);
  await request('preview', selection, 409);
  assert.equal(count(), initial + 3);
  console.log('PASS remote-to-local and remote-to-remote, groups, stale source/HEAD, version, traversal and rollback');
} finally {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  db.default.close();
  const temp = fs.realpathSync(root);
  assert.equal(path.dirname(temp), parent);
  assert.match(path.basename(temp), /^transfer-[A-Za-z0-9]+$/);
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
