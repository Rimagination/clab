// node --import tsx scripts/verify-fleet-queue.mjs
// Disposable controller and peer databases; loopback only, no SSH or agent process.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';

const [, , mode, rootArg] = process.argv;
const dir = path.resolve('.tmp/fleet-tests');
const request = async (url, body) => {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//);
  return fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
};
if (mode) {
  assert.equal(path.dirname(rootArg), dir);
  assert.ok(['peer', 'other', 'controller'].includes(mode));
  const home = path.join(rootArg, mode);
  Object.assign(process.env, { CLAB_DATA_DIR: home, CLAB_EXT_HOME: home, CLAB_AUTO_REFLECT: '0' });
  const db = await import('../server/db.ts');
  const { registerFleetRoutes } = await import('../server/fleet.ts');
  const { registry } = await import('../server/agents/registry.ts');
  const { runHub } = await import('../server/run-hub.ts');
  const { setAssistantControlHost } = await import('../server/assistant-control.ts');
  const available = registry.list().filter(a => a.id === 'codex').map(a => ({ ...a, status: { availability: 'ready' } }));
  registry.list = () => available;
  registry.get = id => available.find(a => a.id === id);
  registry.ensureProbedInBackground = () => {};
  db.sweepInterruptedRuns();
  const app = express();
  app.use('/api/fleet', (await import('../server/local-access.ts')).localManagement);
  app.use(express.json());
  (await import('../server/workbench.ts')).registerWorkbenchRoutes(app);
  let endpoint, fault, busy = false;
  const writes = [];
  const virtual = new Map();
  const fleet = {
    hosts: () => [...virtual.keys()].map(id => ({ id, name: id })).concat(
      endpoint ? [{ id: 'remote', name: 'Peer', url: endpoint }] : []),
    async request(id, route, body) {
      const mock = virtual.get(id);
      if (mock) {
        if (route.endsWith('/snapshot')) return Response.json({ dispatchPeer: mock.peer, sessions: [],
          agents: [{ id: 'codex', name: 'Codex' }], directories: [rootArg], notices: [], approvals: [] });
        if (route.endsWith('/dispatch-inspect')) return Response.json({ peer: mock.peer,
          ...(mock.receipts.get(body.id) || { state: 'missing', busy: false }) });
        assert.equal(route, '/api/fleet/peer/dispatch');
        assert.equal(body.expectedPeer, mock.peer);
        const run = { state: 'running', sessionId: randomUUID(), runId: randomUUID() };
        mock.receipts.set(body.id, run);
        return Response.json({ sessionId: run.sessionId, started: true });
      }
      assert.equal(id, 'remote');
      assert.ok(endpoint);
      const dispatch = route.endsWith('/dispatch');
      if (dispatch) {
        writes.push(body.id);
        if (fault === 'before') throw new Error('connection reset before delivery');
      }
      const response = await request(endpoint + route, body);
      if (dispatch && fault === 'after') {
        await response.text();
        endpoint = null; // Stay offline through the controller restart.
        throw new Error('lost acknowledgement');
      }
      return response;
    },
  };
  const scheduler = registerFleetRoutes(app, fleet);
  runHub.activeRuns = () => busy ? [{ sessionId: 'a' }, { sessionId: 'b' }] : [];
  runHub.stop = id => { db.markRunFinished(id, 'stopped'); return true; };
  app.post('/api/chat', (req, res) => {
    const { clientMessageId, sessionId, message } = req.body;
    db.createMessage({ id: clientMessageId, session_id: sessionId, role: 'user', content: message,
      created_at: new Date().toISOString(), model: null, tool_calls: null, author_agent_id: null });
    const id = randomUUID();
    db.markRunStarted(id, sessionId, 'codex');
    if (message.startsWith('finish')) db.markRunFinished(id, 'finished');
    res.type('text/event-stream').end('data: {"type":"run_end","status":"ok"}\n\n');
  });
  app.post('/test', (req, res) => {
    if ('endpoint' in req.body) endpoint = req.body.endpoint;
    if ('fault' in req.body) fault = req.body.fault;
    if ('busy' in req.body) busy = req.body.busy;
    if (req.body.virtual) for (let i = 1; i <= 4; i++) {
      virtual.set('virtual-' + i, { peer: randomUUID(), receipts: new Map() });
    }
    if (req.body.tick) scheduler.tick();
    res.json({ writes, runs: db.default.prepare('SELECT id,status FROM runs ORDER BY rowid').all(),
      retained: db.default.prepare('SELECT id FROM fleet_jobs WHERE message IS NOT NULL').all() });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  setAssistantControlHost(server.address().port, '127.0.0.1');
  process.send('http://127.0.0.1:' + server.address().port);
  process.on('disconnect', () => {
    scheduler.close();
    server.closeAllConnections();
    server.close(() => db.default.close());
  });
} else {
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.mkdtempSync(path.join(dir, 'dispatch-'));
  const children = new Map();
  const close = async name => {
    const child = children.get(name);
    if (child?.connected) { const done = once(child, 'exit'); child.disconnect(); assert.equal((await done)[0], 0); }
  };
  const start = async name => {
    await close(name);
    const child = fork(fileURLToPath(import.meta.url), [name, root], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.set(name, child);
    const [url] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error('Startup failed'); })]);
    return url;
  };
  try {
    let [controller, peer] = await Promise.all([start('controller'), start('peer')]);
    const api = async (route, data, expected = 200) => {
      const res = await request(controller + '/api/fleet/' + route, data);
      const result = await res.json();
      assert.equal(res.status, expected, JSON.stringify(result).slice(0, 200));
      return result;
    };
    const control = (url, changes = {}) => request(url + '/test', changes).then(r => r.json());
    const queue = (action, data = {}, status) => api('queue', { action, ...data }, status);
    const wait = async (id, field, expected) => {
      for (let n = 0; n < 80; n++) {
        const row = (await queue('list')).find(item => item.id === id);
        if (row?.[field] === expected) return row;
        await control(controller, { tick: true });
        await delay(50);
      }
      assert.fail(JSON.stringify(await queue('list')));
    };
    await control(controller, { endpoint: peer });
    const forbidden = await fetch(controller + '/api/fleet/queue', {
      method: 'POST', headers: { origin: 'http://127.0.0.1:9', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'list' }), redirect: 'error',
    });
    assert.equal(forbidden.status, 403);
    const { dispatchPeer } = await api('hosts/remote');
    assert.ok(dispatchPeer);
    const task = message => ({ hostId: 'remote', agentId: 'codex', peer: dispatchPeer, cwd: root, message, id: randomUUID() });
    const first = task('run a');
    const second = task('run b');
    const third = task('cancel c');
    await control(controller, { endpoint: null });
    await queue('add', { ...first, peer: randomUUID() }, 409);
    await queue('add', first);
    await queue('add', first);
    await queue('add', { ...first, id: randomUUID() }, 409);
    await api('dispatch', first, 409);
    await api('hosts/remote/dispatch', first, 409);
    await api('hosts/remote/dispatch', { ...first, id: randomUUID() }, 409);
    await api('receipts', { action: 'dismiss', id: first.id }, 409);
    assert.deepEqual(await api('receipts', { action: 'list' }), []);
    await queue('add', second);
    await queue('add', third);
    const cancelled = await queue('cancel', third);
    assert.equal(cancelled.length, 3);
    assert.equal(cancelled.find(row => row.id === third.id).state, 'cancelled');
    assert.ok(cancelled.every(row => !('message' in row) && !('digest' in row)));
    assert.equal((await control(controller)).writes.length, 0);
    controller = await start('controller');
    assert.equal((await queue('list')).length, 3);
    const other = await start('other');
    await control(controller, { endpoint: other });
    await wait(first.id, 'reason', 'identity');
    assert.equal((await control(other)).runs.length, 0);
    await control(peer, { busy: true });
    await control(controller, { endpoint: peer, fault: 'after' });
    await wait(first.id, 'reason', 'busy');
    assert.equal((await control(controller)).writes.length, 0);
    console.log('PASS offline enqueue, duplicate guards, cancellation, controller restart, wrong peer and busy destination');
    await control(peer, { busy: false });
    await wait(first.id, 'reason', 'offline');
    controller = await start('controller');
    await control(controller, { endpoint: peer });
    const active = await wait(first.id, 'state', 'running');
    assert.equal((await control(peer)).runs.length, 1);
    assert.equal((await queue('list')).find(r => r.id === second.id).state, 'queued');
    assert.deepEqual((await control(controller)).writes, []);
    await queue('stop', { id: first.id, runId: randomUUID() }, 409);
    await queue('stop', { id: first.id, runId: active.runId });
    await wait(first.id, 'state', 'stopped');
    await wait(second.id, 'state', 'running');
    assert.deepEqual((await control(controller)).writes, [second.id]);
    await control(controller, { endpoint: null });
    peer = await start('peer');
    await control(controller, { endpoint: peer });
    await wait(second.id, 'state', 'interrupted');
    assert.equal((await control(peer)).runs.length, 2);
    console.log('PASS lost acknowledgement across restart, FIFO, exact run stop, target restart and no duplicate execution');
    await api('hosts/remote');
    await control(controller, { fault: 'before' });
    const lost = task('finish after explicit retry');
    await queue('add', lost);
    await wait(lost.id, 'state', 'missing');
    await control(controller, { fault: null });
    await queue('check', lost);
    await delay(150);
    assert.equal((await control(peer)).runs.length, 2);
    await queue('retry', lost);
    await wait(lost.id, 'state', 'finished');
    assert.equal((await control(peer)).runs.length, 3);
    assert.deepEqual((await control(controller)).writes, [second.id, lost.id, lost.id]);
    assert.deepEqual((await control(controller)).retained, []);
    await queue('retry', lost, 409);
    console.log('PASS read-only missing receipt, explicit same-ID retry, completion and queued payload disposal');
    const local = { ...task('finish locally'), hostId: 'local', peer: (await api('targets')).dispatchPeer };
    await queue('add', local);
    await wait(local.id, 'state', 'finished');
    assert.equal((await control(controller)).runs.length, 1);
    await control(controller, { virtual: true });
    const submitted = [];
    for (let i = 1; i <= 4; i++) {
      const hostId = 'virtual-' + i;
      const item = { ...task('resource ' + i), hostId, peer: (await api('hosts/' + hostId)).dispatchPeer };
      await queue('add', item);
      if (i <= 3) await wait(item.id, 'state', 'running');
      submitted.push(item);
    }
    const summary = await queue('list');
    assert.equal(summary.filter(item => item.state === 'running').length, 3);
    assert.equal(summary.find(item => item.id === submitted[3].id).state, 'queued');
    for (let n = 2; n <= 17; n++) {
      await queue('add', { ...submitted[3], message: 'limit ' + n, id: randomUUID() }, n === 17 ? 409 : 200);
    }
    assert.equal((await queue('list')).filter(item => item.state === 'queued').length, 16);
    console.log('PASS local scheduling, global three-slot limit and per-workspace queue cap');
  } finally {
    for (const name of children.keys()) await close(name);
    const folder = fs.realpathSync(root);
    assert.equal(path.dirname(folder), fs.realpathSync(dir));
    assert.match(path.basename(folder), /^dispatch-[A-Za-z0-9]+$/);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
