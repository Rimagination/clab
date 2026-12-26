import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

// Seed via the real enqueue endpoint in another process. The first host exits while
// a turn is still active. The next host must not replay the pending instructions.
const seed = process.argv[2] === '--seed';
const sessionId = 'followups-restart';
const directory = seed ? process.argv[3] : mkdtempSync(join(tmpdir(), 'clab-queue-'));
if (!directory) throw new Error('Missing test database');
process.env.CLAB_DATA_DIR = directory;
if (!seed) execFileSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--seed', directory],
  { windowsHide: true, stdio: 'pipe' });
const db = await import('../server/db.ts');
const { registerChatFollowups } = await import('../server/chat-followups.ts');
const { runHub } = await import('../server/run-hub.ts');
const app = express();
app.use(express.json());
const posted = [];
app.post('/api/chat', (req, res) => { posted.push(req.body.message); res.sendStatus(409); });
const queue = registerChatFollowups(app, () => ({ port: server.address().port, host: '127.0.0.1' }));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = `http://127.0.0.1:${server.address().port}/api/sessions/${sessionId}/followups`;
const get = () => fetch(endpoint).then(response => response.json());
const post = data => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const start = () => {
  runHub.create('fixture');
  runHub.publish({ type: 'run_start', seq: 1, runId: 'fixture', sessionId, agentId: 'codex' });
};
try {
  if (seed) {
    const now = new Date().toISOString();
    db.createSession({ id: sessionId, title: '队列重启', model: 'm', kind: 'direct', agent_id: 'codex',
      created_at: now, updated_at: now });
    start();
    for (const message of ['one', 'two']) {
      assert.equal((await post({ action: 'add', id: randomUUID(), message })).status, 200);
    }
    assert.equal((await get()).paused, undefined);
  } else {
    const saved = await get();
    assert.equal(saved.paused, 'restart');
    assert.deepEqual(saved.items.map(item => item.message), ['one', 'two']);
    queue.finish(sessionId, 'ok');
    await new Promise(setImmediate);
    assert.equal((await get()).dispatching, undefined);
    assert.equal((await post({ action: 'edit', id: saved.items[0].id, version: 99, message: 'stale' })).status, 409);
    assert.equal((await post({ action: 'add', id: saved.items[1].id, message: 'two' })).status, 200);
    assert.deepEqual((await get()).items, saved.items);
    start();
    assert.equal((await post({ action: 'resume' })).status, 200);
    queue.finish(sessionId, 'aborted');
    assert.equal((await get()).paused, 'stopped');
    await post({ action: 'resume' });
    db.updateSession(sessionId, { cwd: directory });
    runHub.publish({ type: 'run_end', seq: 2, runId: 'fixture', sessionId, status: 'ok' });
    queue.finish(sessionId, 'ok');
    await new Promise(setImmediate);
    assert.equal((await get()).paused, 'changed');
    assert.deepEqual(posted, []);
    db.deleteMessagesBySession(sessionId);
    assert.equal((await get()).items.length, 0);
    console.log('PASS queue persistence across processes, no automatic restart, conflict detection, stop, checkout change and clear history');
  }
} finally {
  server.close();
  db.default.close();
}
