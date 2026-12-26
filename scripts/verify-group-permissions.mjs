// node --import tsx scripts/verify-group-permissions.mjs
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { AGENT_DEFS, RETIRED_AGENT_IDS } from '../server/agents/definitions.ts';
import { registry } from '../server/agents/registry.ts';
import * as db from '../server/db.ts';
import { registerChatRoutes } from '../server/routes/chat.ts';
import { createTurnRunner } from '../server/turn-runner.ts';
import { saveSessionPermission, waitForSessionPermission } from '../src/lib/session-permissions.ts';

const full = 'bypassPermissions';
const first = Promise.withResolvers();
const writes = [];
const save = (mode, action) => saveSessionPermission('first', 'default', mode, async () => {
  writes.push(mode);
  await action();
}, () => assert.fail('unexpected rollback'));
const open = save(full, () => first.promise);
let sent = false;
const ready = waitForSessionPermission('first', full).then(() => { sent = true; });
await waitForSessionPermission('other', 'default');
assert.equal(sent, false);
const close = save('plan', () => {});
await Promise.resolve();
assert.deepEqual(writes, [full]);
first.resolve();
await Promise.all([open, ready, close]);
assert.deepEqual(writes, [full, 'plan']);
let restored;
const confirmed = save('acceptEdits', () => {});
const failed = saveSessionPermission('first', 'plan', full, async () => { throw Error('fixture'); },
  mode => { restored = mode; });
await assert.rejects(waitForSessionPermission('first', full), /权限/);
await Promise.all([confirmed, failed]);
assert.equal(restored, 'acceptEdits');
console.log('PASS immediate send, ordered switches, independent sessions and failed save');

const app = express();
app.use(express.json());
registerChatRoutes(app, { serverPort: null, port: 0 });
const original = registry.get.bind(registry);
registry.get = id => {
  const agent = original(id);
  return agent && { ...agent, status: { ...agent.status, availability: 'ready' } };
};
registry.needsProbe = () => false;
registry.ensureProbed = async () => {};
const calls = [];
registry.stream = async function* (id, ctx) {
  calls.push([id, ctx.permissionMode]);
  yield { type: 'text', content: 'fixture result' };
  yield { type: 'done' };
};
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const group = '/api/group-chat';
const workflow = '/api/workflow/run';
async function run(fields, status = 200, path = group) {
  calls.length = 0;
  const res = await fetch(origin + path, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      clientMessageId: randomUUID(), controlId: randomUUID(), message: 'fixture',
      orchestration: 'dispatch', worktree: false, ...fields,
    }),
  });
  const text = await res.text();
  assert.equal(res.status, status, text.slice(-300));
  if (status !== 200) assert.deepEqual(calls, []);
  return calls.slice().sort();
}
try {
  const agents = AGENT_DEFS.map(d => d.descriptor.id).filter(id => !RETIRED_AGENT_IDS.includes(id));
  for (const agentId of agents) {
    const sessionId = randomUUID();
    const req = { sessionId, agentIds: [agentId, agentId === 'codex' ? 'pi' : 'codex'], replyTarget: { agentId } };
    assert.deepEqual(await run({ ...req, permissionMode: full }), [[agentId, full]], agentId);
    assert.equal(db.getSession(sessionId).permission_mode, full);
    assert.deepEqual(await run({ ...req, requireExistingSession: true }), [[agentId, full]], agentId);
    db.updateSession(sessionId, { permission_mode: 'default' });
    assert.deepEqual(await run({ ...req, requireExistingSession: true, permissionMode: 'default' }),
      [[agentId, 'default']], agentId);
  }
  console.log('PASS all ' + agents.length + ' active Agent definitions, creation, saved permissions and switch back');
  const sessionId = randomUUID();
  const req = { sessionId, agentIds: ['codex', 'pi'], permissionMode: full };
  const pair = [['codex', full], ['pi', full]];
  assert.deepEqual(await run({ ...req, message: '@Codex @Pi fixture' }), pair);
  req.requireExistingSession = true;
  assert.deepEqual(await run({ ...req, orchestration: 'broadcast', message: '请每人独立给出一份发布检查清单' }), pair);
  const script = { ...req, source: 'export default async ctx => ctx.assign("pi","fixture")' };
  assert.deepEqual(await run(script, 200, workflow), [['pi', full]]);
  const runner = createTurnRunner({ session: db.getSession(sessionId), permissionMode: full,
    signal: new AbortController().signal, emitBlocks() {}, teamRound: true });
  calls.length = 0;
  for (const phase of ['cross-plan', 'work', 'team-review', 'cross-review']) {
    await runner.runAgent('codex', 'fixture', phase);
  }
  assert.deepEqual(calls.map(([,mode]) => mode), ['plan', full, 'plan', 'plan']);
  db.updateSession(sessionId, { permission_mode: 'plan' });
  for (const path of [group, workflow]) {
    const body = path === group ? req : script;
    await run(body, 409, path);
    for (const permissionMode of ['allow', ['bypassPermissions'], '__proto__']) {
      await run({ ...body, permissionMode }, 400, path);
    }
  }
  assert.deepEqual(await run({ ...req, permissionMode: 'plan', replyTarget: { agentId: 'codex' } }), [['codex', 'plan']]);
  assert.deepEqual(await run({ ...script, permissionMode: 'plan' }, 200, workflow), [['pi', 'plan']]);
  console.log('PASS multi-mention, broadcast, workflow, read-only phases and stale or invalid settings');
} finally {
  server.close();
}
