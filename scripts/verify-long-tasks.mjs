// node --import tsx scripts/verify-long-tasks.mjs
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import * as db from '../server/db.ts';
import { registerChatRoutes } from '../server/routes/chat.ts';
import { registry } from '../server/agents/registry.ts';
import { hasActiveWork, runHub } from '../server/run-hub.ts';
import { resumeInterruptedTurns, trackContinuation } from '../server/turn-continuations.ts';
import { ActiveWork } from '../server/agents/active-work.ts';
import { savePrefs } from '../server/preferences.ts';
import { HttpAdapter } from '../server/agents/adapters/http.ts';

const calls = [];
let attempts = 0;
const host = '127.0.0.1';
const app = express();
app.use(express.json());
const deps = { port: 0, serverPort: null };
registerChatRoutes(app, deps);
app.post('/temporary/:kind', (req, res) => {
  attempts++;
  if (req.params.kind === 'quota') return res.status(429).send('insufficient_quota');
  if (attempts === 1) return res.status(429).set('Retry-After', '0').send('rate limited');
  res.json({ choices: [{ message: { content: 'success' } }] });
});
const server = app.listen(0, host);
await once(server, 'listening');
const port = deps.serverPort = server.address().port;
const origin = 'http://' + host + ':' + port;
function post(endpoint, body) {
  return fetch(origin + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
const agentId = 'pi';
registry.stream = async function* (agent, ctx) {
  calls.push(ctx);
  yield { type: 'init', sessionId: ctx.sessionId, resumeToken: ctx.resumeToken || randomUUID() };
  yield { type: 'thinking', content: '', redacted: true };
  if (ctx.prompt.includes('wait-in-fixture')) {
    await delay(22000, undefined, { signal: ctx.signal }).catch(() => {});
  }
  if (!ctx.signal.aborted) yield { type: 'text', content: 'test complete' };
  yield { type: 'done' };
};
async function waitFor(predicate, ms = 3000) {
  for (let start = Date.now(); !predicate(); ) {
    if (Date.now() - start > ms) throw Error('timeout ' + predicate);
    await delay(25);
  }
}

function checkpoint() {
  const sessionId = randomUUID(), messageId = randomUUID(), runId = randomUUID();
  const now = new Date().toISOString();
  db.createSession({ id: sessionId, title: 'fixture', agent_id: agentId, model: '', kind: 'direct',
    sdk_session_id: randomUUID(), created_at: now, updated_at: now });
  db.createMessage({ id: messageId, session_id: sessionId, role: 'user', content: 'NEVER-REPEAT', created_at: now });
  db.markRunStarted(runId, sessionId, agentId);
  const controller = new AbortController();
  const track = trackContinuation(runId, db.getSession(sessionId), messageId, controller.signal);
  track.accept({ type: 'thinking', content: 'activity' });
  return { sessionId, track, controller };
}

try {
  const open = new ActiveWork();
  open.accept({ type: 'tool', id: 'parent' });
  open.accept({ type: 'tool', id: 'child', parentToolId: 'parent' });
  open.accept({ type: 'tool_result', toolId: 'child' });
  assert(open.pending);
  open.accept({ type: 'tool_result', toolId: 'parent' });
  assert(!open.pending);
  const safe = checkpoint();
  const initial = randomUUID();
  safe.track.accept({type:'init',resumeToken:initial});
  db.updateSession(safe.sessionId,{sdk_session_id:initial,sdk_thread_permission:'default'});
  safe.track.accept({type:'text',content:'first reply'});
  checkpoint().controller.abort();
  checkpoint().track.accept({ type: 'tool', id: 'pending', name: 'Shell' });
  checkpoint().track.accept({ type: 'done' });
  db.updateSession(checkpoint().sessionId, { permission_mode: 'plan' });
  db.updateSession(checkpoint().sessionId, { sdk_session_id: randomUUID() });
  checkpoint().track.accept({ type: 'init', nativeResumeSupported: false });
  db.sweepInterruptedRuns();
  await resumeInterruptedTurns({ port, host });
  await resumeInterruptedTurns({ port, host });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, safe.sessionId);
  assert.equal(calls[0].resumeToken,initial);
  assert.equal(calls[0].requireNativeResume, true);
  assert.equal(calls[0].resumeToken, db.getSession(safe.sessionId).sdk_session_id);
  assert(!calls[0].prompt.includes('NEVER-REPEAT'));
  assert.deepEqual(db.getMessagesBySession(safe.sessionId).map(m => m.role), ['user', 'assistant']);
  checkpoint();
  savePrefs({ resumeInterruptedRuns: false });
  db.sweepInterruptedRuns();
  await resumeInterruptedTurns({ port, host });
  savePrefs({ resumeInterruptedRuns: true });
  await resumeInterruptedTurns({ port, host });
  assert.equal(calls.length, 1);
  console.log('PASS eligible native continuation once, no replay or changed context');

  const controlId = randomUUID();
  const stop = await post('/api/chat', { sessionId: randomUUID(), controlId, agentId, message: 'wait-in-fixture' });
  assert(stop.ok);
  await waitFor(() => calls.length === 2);
  assert(hasActiveWork());
  assert((await post('/api/runs/' + controlId + '/stop', {})).ok);
  await stop.text();
  assert(calls[1].signal.aborted);
  console.log('PASS explicit stop before client receives run ID');

  const sessionId = randomUUID();
  const stream = await post('/api/chat', { sessionId, agentId, message: 'wait-in-fixture' });
  assert(stream.ok);
  await waitFor(() => calls.length === 3);
  const run = runHub.activeRuns().find(r => r.sessionId === sessionId);
  assert(run);
  await stream.body.cancel();
  const power = async () => (await (await fetch(origin + '/api/runs/active?power=1')).json()).awake;
  assert(await power());
  savePrefs({ keepAwakeWhileWorking: false });
  assert.equal(await power(), false);
  savePrefs({ keepAwakeWhileWorking: true });

  process.env.CLAB_TEMP_HTTP_KEY = 'test-only';
  for (const kind of ['rate', 'quota', 'abort']) {
    attempts = 0;
    const adapter = new HttpAdapter({
      descriptor: { id: 'http-test', name: 'Test', kind: 'http', capabilities: ['chat'] },
      http: { dialect: 'openai', host: host + ':' + port, url: origin + '/temporary/' + kind, defaultModel: 'fixture' },
      authEnvs: ['CLAB_TEMP_HTTP_KEY'],
    });
    const result = Array.fromAsync(adapter.send({ sessionId: kind, prompt: 'test' }));
    if (kind === 'abort') {
      await waitFor(() => attempts === 1);
      adapter.abort(kind);
    }
    const events = await result;
    assert.equal(attempts, kind === 'rate' ? 2 : 1);
    assert.equal(events.some(e => e.type === 'text'), kind === 'rate');
  }
  console.log('PASS transient retry, permanent quota and cancelled backoff');
  await waitFor(() => db.getLatestSessionRun(sessionId)?.status === 'finished', 25000);
  assert(!calls[2].signal.aborted);
  const replay = await fetch(origin + '/api/runs/' + run.runId + '/stream?after=0');
  assert.match(await replay.text(), /test complete/);
  assert.equal(db.getMessagesBySession(sessionId).at(-1).content, 'test complete');
  assert.equal(await power(), false);
  console.log('PASS lost connection >20 seconds, persisted answer, replay and awake release');
} finally {
  server.closeAllConnections();
  server.close();
}
