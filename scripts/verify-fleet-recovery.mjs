// node --import tsx scripts/verify-fleet-recovery.mjs
// Crash a disposable peer before/after turn persistence and after worktree
// creation. Each restart reopens the same private SQLite database on loopback.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const parent = path.resolve('.tmp/migrate');
fs.mkdirSync(parent, { recursive: true });
const [, , mode, childRoot] = process.argv;
const root = mode ? childRoot : fs.mkdtempSync(path.join(parent, 'fleet-recovery-'));
const home = path.join(root, mode ? 'peer' : 'controller');
Object.assign(process.env, { CLAB_DATA_DIR: home, CLAB_EXT_HOME: home, CLAB_AUTO_REFLECT: '0' });
const db = await import('../server/db.ts');
const { registerFleetRoutes } = await import('../server/fleet.ts');
const { registerSessionTransferRoutes } = await import('../server/session-transfer.ts');
const { setAssistantControlHost } = await import('../server/assistant-control.ts');
const { registry } = await import('../server/agents/registry.ts');
const available = registry.list().filter(a => a.id === 'codex')
  .map(a => ({ ...a, status: { ...a.status, availability: 'ready' } }));
registry.list = () => available;
registry.get = id => available.find(a => a.id === id);
registry.ensureProbedInBackground = () => {};
const source = path.join(root, 'source');
const target = path.join(root, 'target');
const app = express();
app.use(express.json({ limit: '20mb' }));
let peerUrl, offline = false, drop = false;
const calls = [];
const post = (url, body) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  signal: AbortSignal.timeout(30_000),
});
const fleet = {
  hosts: () => mode || offline ? [] : [{ id: 'peer', name: 'Test' }],
  async request(id, route, body) {
    assert.equal(id, 'peer');
    if (offline) throw new Error('offline');
    calls.push(route);
    const res = await post(peerUrl + route, body);
    if (drop && res.ok && /\/(?:dispatch|import)$/.test(route)) {
      await res.text();
      throw new Error('simulated lost acknowledgement');
    }
    return res;
  },
};
registerFleetRoutes(app, fleet);
registerSessionTransferRoutes(app, fleet);
if (mode) {
  app.post('/api/chat', (req, res) => {
    const { clientMessageId, sessionId, message } = req.body;
    if (mode === 'before') process.exit(0);
    db.createMessage({ id: clientMessageId, session_id: sessionId, role: 'user', content: message,
      created_at: new Date().toISOString(), model: null, tool_calls: null, author_agent_id: null });
    const runId = randomUUID();
    db.markRunStarted(runId, sessionId, 'codex');
    db.markRunFinished(runId, 'finished');
    if (mode === 'after') process.exit(0);
    res.type('text/event-stream').end('data: {"type":"run_end","status":"ok"}\n\n');
  });
  if (mode === 'worktree') {
    db.default.function('stop_test', () => process.exit(0));
    db.default.exec('CREATE TEMP TRIGGER stop_import BEFORE INSERT ON sessions BEGIN SELECT stop_test(); END');
  }
  if (mode === 'external') {
    db.default.function('external_edit', directory => {
      assert.ok(directory.startsWith(path.join(home, 'worktrees') + path.sep));
      fs.writeFileSync(path.join(directory, 'ignored.txt'), 'external editing session');
      return 1;
    });
    db.default.exec("CREATE TEMP TRIGGER refuse_import BEFORE INSERT ON sessions BEGIN " +
      "SELECT external_edit(NEW.cwd); SELECT RAISE(ABORT,'simulated failure'); END");
  }
  app.post('/inspect', (req, res) => {
    if (req.body.remove) db.default.prepare('DELETE FROM sessions WHERE id=?').run(req.body.remove);
    res.json({
      sessions: db.default.prepare('SELECT id FROM sessions').all(),
      queue: db.default.prepare('SELECT state,message,session_id FROM chat_followups').all(),
      runs: db.default.prepare('SELECT session_id FROM runs').all(),
      pending: db.default.prepare('SELECT id FROM fleet_dispatch_payloads').all(),
    });
  });
}
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
setAssistantControlHost(server.address().port, '127.0.0.1');
const url = 'http://127.0.0.1:' + server.address().port;
if (mode) {
  process.send(url);
  process.on('disconnect', () => process.exit(0));
} else {
  let child;
  const close = async () => {
    if (!child || child.exitCode !== null) return;
    const done = once(child, 'exit');
    if (child.connected) child.disconnect();
    await done;
  };
  const restart = async (phase = 'normal') => {
    await close();
    child = fork(fileURLToPath(import.meta.url), [phase, root], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    [peerUrl] = await Promise.race([
      once(child, 'message'), once(child, 'exit').then(() => { throw new Error('startup failed'); }),
    ]);
  };
  const api = async (route, input, status = 200) => {
    const response = await post(url + '/api/' + route, input);
    const data = await response.json();
    assert.equal(response.status, status, route + ' ' + JSON.stringify(data).slice(0, 180));
    return data;
  };
  const audit = (input = {}) => post(peerUrl + '/inspect', input).then(r => r.json());
  const task = { hostId: 'peer', agentId: 'codex', cwd: root, message: 'queued, never automatically sent', id: randomUUID() };
  const check = (id, status = 200) => api('fleet/receipts', { action: 'check', id }, status);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }).trim();
  try {
    await restart('before');
    await api('fleet/dispatch', task, 502);
    offline = true;
    await check(task.id, 502);
    assert.equal((await api('fleet/receipts', { action: 'list' }))[0].id, task.id);
    assert.ok(!JSON.stringify(db.default.prepare('SELECT * FROM fleet_unconfirmed').all()).includes(task.message));
    await restart('after');
    offline = false;
    const paused = await check(task.id);
    assert.equal(paused.state, 'paused');
    assert.deepEqual((await audit()).queue, [{ session_id: paused.sessionId, message: task.message, state: 'restart' }]);
    await api('fleet/dispatch', { ...task, id: randomUUID() }, 409);
    assert.equal(calls.filter(route => route.endsWith('/dispatch')).length, 1);
    const sent = { ...task, id: randomUUID(), message: 'already delivered' };
    await api('fleet/dispatch', sent, 502);
    await restart();
    const complete = await check(sent.id);
    assert.equal(complete.state, 'complete');
    assert.deepEqual((await audit()).runs, [{ session_id: complete.sessionId }]);
    assert.equal((await audit()).pending.length, 0);
    assert.equal((await audit()).queue.length, 1);
    assert.equal((await api('fleet/hosts/peer/dispatch', sent)).sessionId, complete.sessionId);
    await audit({ remove: complete.sessionId });
    assert.equal((await check(sent.id)).state, 'deleted');
    await api('fleet/hosts/peer/dispatch', sent, 409);
    assert.equal((await audit()).runs.length, 1);
    drop = true;
    const lost = { ...task, id: randomUUID(), message: 'response dropped' };
    await api('fleet/dispatch', lost, 502);
    drop = false;
    assert.equal((await check(lost.id)).state, 'complete');
    await api('fleet/receipts', { action: 'dismiss', id: lost.id });
    assert.equal((await api('fleet/dispatch', lost)).started, true);
    assert.equal((await audit()).runs.length, 2);
    console.log('PASS dispatch crash before/after acceptance, paused recovery, lost response, deduplication and deleted sessions');

    fs.mkdirSync(source);
    git(source, 'init', '-q');
    fs.writeFileSync(path.join(source, 'a.txt'), 'original');
    fs.writeFileSync(path.join(source, '.gitignore'), 'ignored.txt\n');
    git(source, 'add', 'a.txt', '.gitignore');
    git(source, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
    git(root, 'clone', '--local', '-q', source, target);
    fs.writeFileSync(path.join(source, 'a.txt'), 'preserve interrupted change');
    const now = new Date().toISOString();
    db.createSession({ id: 'source', title: 'Source', agent_id: 'codex', cwd: source, kind: 'direct', model: '',
      created_at: now, updated_at: now });
    const selection = { sourceHostId: 'local', targetHostId: 'peer', sessionId: 'source', withWorkspace: true, targetDirectory: target };
    const inspect = id => api('session-transfer/receipts', { action: 'check', id });
    await restart('worktree');
    const preview = await api('session-transfer/preview', selection);
    await api('session-transfer/confirm', { token: preview.token }, 409);
    await restart();
    const interrupted = await inspect(preview.token);
    assert.equal(interrupted.state, 'interrupted');
    assert.equal(fs.readFileSync(path.join(interrupted.cwd, 'a.txt'), 'utf8'), 'preserve interrupted change');
    assert.equal(fs.readFileSync(path.join(target, 'a.txt'), 'utf8'), 'original');
    const before = (await audit()).sessions.length;
    const again = await api('session-transfer/preview', selection);
    assert.match((await api('session-transfer/confirm', { token: again.token }, 409)).error, /回执/);
    await api('session-transfer/receipts', { action: 'dismiss', id: preview.token });
    const retry = await api('session-transfer/preview', selection);
    drop = true;
    await api('session-transfer/confirm', { token: retry.token }, 409);
    drop = false;
    await restart();
    const receipt = await inspect(retry.token);
    assert.equal(receipt.state, 'complete');
    assert.equal((await audit()).sessions.length, before + 1);
    assert.equal((await inspect(retry.token)).sessionId, receipt.sessionId);
    assert.notEqual(receipt.cwd, interrupted.cwd);
    assert.equal(fs.readFileSync(path.join(interrupted.cwd, 'a.txt'), 'utf8'), 'preserve interrupted change');
    assert.equal(calls.filter(route => route.endsWith('/import')).length, 2);
    console.log('PASS interrupted worktree preserved, explicit re-confirmation, durable transfer receipt without duplicate import');
    await api('session-transfer/receipts', { action: 'dismiss', id: retry.token });
    await restart('external');
    const external = await api('session-transfer/preview', selection);
    assert.match((await api('session-transfer/confirm', { token: external.token }, 409)).error, /simulated failure/);
    const kept = await inspect(external.token);
    assert.equal(kept.state, 'interrupted');
    assert.equal(fs.readFileSync(path.join(kept.cwd, 'ignored.txt'), 'utf8'), 'external editing session');
    assert.equal((await audit()).sessions.length, before + 1);
    console.log('PASS worktree rollback preserves unexpected ignored files');
  } finally {
    await close();
    await new Promise(resolve => server.close(resolve));
    db.default.close();
    const fixture = fs.realpathSync(root);
    assert.equal(path.dirname(fixture), fs.realpathSync(parent));
    assert.match(path.basename(fixture), /^fleet-recovery-[A-Za-z0-9]+$/);
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
}
