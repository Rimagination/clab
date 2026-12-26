/**
 * node --import tsx scripts/verify-workflow-recovery.mjs
 * Temporary databases only. A child exits between dispatch and response.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';

const crash = process.argv[2] === '--fixture-interrupt';
const root = crash ? process.argv[3] : mkdtempSync(join(tmpdir(), 'clab-workflow-'));
process.env.CLAB_DATA_DIR = root;
const { WorkflowRuns } = await import('../server/workflow-runs.ts');
const fixture = () => {
  const db = new DatabaseSync(join(root, 'fixture.sqlite'));
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY); INSERT OR IGNORE INTO sessions VALUES ('g'),('other')");
  return db;
};
const binding = { members: ['a', 'b'], cwd: root, permissionMode: 'default' };
const base = { sessionId: 'g', binding };
const signal = new AbortController().signal;
const ok = text => ({ text, status: 'ok' });
const recovery = (run, confirmRetry = true) => ({ ...base, recovery: { runId: run.id, attempt: run.attempt, confirmRetry } });

if (crash) {
  const db = fixture();
  const attempt = new WorkflowRuns(db).start({ ...base, source: [
    'export default async ctx => {',
    '  const result = await ctx.relay(ctx.memorySearch("test")[0].title);',
    '  return result.map(item => item.text);',
    '}',
  ].join('\n') });
  await attempt.execute({ members: binding.members, memorySearch: () => [{ title: 'initial' }],
    runAgent: async member => {
      if (member === 'a') return ok('first result');
      process.exit(73);
    },
  }, signal);
  throw new Error('Child must terminate inside the second member call');
}

async function checkpoints() {
  const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--fixture-interrupt', root],
    { timeout: 30000, encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr || child.error?.message);
  const db = fixture();
  try {
    const records = new WorkflowRuns(db);
    const [run] = records.list('g');
    assert.equal(run.state, 'interrupted');
    assert.equal(run.completed, 2);
    assert.equal(run.pending, 1);
    assert.equal(records.detail('other', run.id), undefined);
    assert.throws(() => records.start({ ...recovery(run), sessionId: 'other' }));
    assert.throws(() => records.start({ ...recovery(run), binding: { ...binding, cwd: root + '-moved' } }));
    assert.throws(() => records.start({ ...recovery(run), binding: { ...binding, permissionMode: 'plan' } }));
    assert.throws(() => records.start(recovery(run, false)), /确认/);
    assert.equal(records.list('g')[0].attempt, 1);
    const retry = records.start({ ...recovery(run), source: 'throw new Error("must not use edited source")' });
    assert.equal(retry.id, run.id);
    assert.throws(() => records.start(recovery(run)), /正在运行/);
    const calls = [];
    const deps = { members: binding.members, memorySearch: () => assert.fail('replayed memory read'), runAgent: async (id, prompt) => {
      calls.push(id);
      return ok(prompt);
    } };
    const result = await retry.execute(deps, signal);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(calls, ['b']);
    assert.match(result.output[1], /first result/);
    assert.equal(records.detail('g', run.id).completed, 3);
    assert.throws(() => records.start(recovery(run)));
    assert.throws(() => records.start(recovery(retry)));
    console.log('PASS process restart, frozen source, memory and relay reuse, explicit retry, stale and concurrent claims');

    const parallel = records.start({ ...base, source: 'export default async ctx => ctx.broadcast("parallel")' });
    const denied = await parallel.execute({ ...deps, runAgent: async id => id === 'a' ? ok('A') :
      { text: '', status: 'aborted', error: 'budget limit', skipped: true } }, signal);
    assert.equal(denied.ok, false);
    assert.match(denied.error, /budget limit/);
    assert.equal(records.detail('g', parallel.id).completed, 1);
    calls.length = 0;
    const again = await records.start(recovery(parallel)).execute(deps, signal);
    assert.equal(again.ok, true, again.error);
    assert.deepEqual(calls, ['b']);
    assert.equal(again.output[0].text, 'A');
    console.log('PASS budget refusal is a failure, broadcast resumes only the failed member');

    const guarded = records.start({ ...base, source: 'export default async ctx => { try { await ctx.assign("a","x") } catch {} }' });
    const refused = await guarded.execute({ ...deps, runAgent: async () => ({ text: '', status: 'error', error: 'rejected' }) }, signal);
    assert.equal(refused.ok, false, 'a caught Agent failure must not be reported as success');
    const drift = records.start({ ...base, source: 'export default async ctx => ctx.assign("a","initial")' });
    await drift.execute({ ...deps, runAgent: async () => { throw new Error('unknown'); } }, signal);
    db.prepare("UPDATE workflow_steps SET signature='changed' WHERE run_id=?").run(drift.id);
    calls.length = 0;
    const mismatch = await records.start(recovery(drift)).execute(deps, signal);
    assert.equal(mismatch.ok, false);
    assert.deepEqual(calls, []);
    console.log('PASS caught errors and divergent replay cannot dispatch further work');

    const slow = records.start({ ...base, source: 'export default async ctx => ctx.assign("a","slow")' });
    let complete;
    const timeout = await slow.execute({ ...deps, runAgent: () => new Promise(resolve => { complete = resolve; }) }, signal, 300);
    assert.equal(timeout.ok, false);
    assert.throws(() => records.start(recovery(slow, false)), /确认/);
    const resumed = records.start(recovery(slow));
    assert.equal((await resumed.execute(deps, signal)).ok, true);
    complete(ok('late'));
    await new Promise(resolve => setImmediate(resolve));
    const saved = db.prepare('SELECT result FROM workflow_steps WHERE run_id=?').get(slow.id);
    assert.equal(JSON.parse(saved.result).text, 'slow');
    const detached = records.start({ ...base, source: 'export default async ctx => { void ctx.assign("a","detached") }' });
    const early = await detached.execute({ ...deps, runAgent: () => new Promise(resolve => { complete = resolve; }) }, signal);
    assert.equal(early.ok, false);
    complete(ok('detached'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(records.detail('g', detached.id).pending, 1);
    db.prepare('DELETE FROM sessions WHERE id=?').run('g');
    assert.equal(records.list('g').length, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM workflow_steps').get().n, 0);
    console.log('PASS timeout, stale completion isolation, and cascading deletion');
  } finally { db.close(); }
}

async function routes() {
  const express = (await import('express')).default;
  const { registerChatRoutes } = await import('../server/routes/chat.ts');
  const { registry } = await import('../server/agents/registry.ts');
  const { default: db } = await import('../server/db.ts');
  registry.needsProbe = () => false;
  registry.ensureProbed = async () => { throw new Error('Unexpected probe'); };
  const app = express();
  app.use(express.json());
  registerChatRoutes(app, { serverPort: null, port: 0 });
  db.prepare('INSERT INTO sessions (id,title,model,kind,agent_ids,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('fixture', 'workflow', '', 'group', '["a"]', '', '');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = (path, body, from = origin) => fetch(origin + '/api/workflow/' + path, {
    method: body ? 'POST' : 'GET', headers: { origin: from, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  try {
    const path = 'runs?sessionId=fixture';
    const body = { sessionId: 'fixture', agentIds: ['a'], source: 'export default async () => 42' };
    assert.equal((await request(path, undefined, 'https://other.invalid')).status, 403);
    assert.equal((await request('run', body, 'https://other.invalid')).status, 403);
    assert.equal((await request('run', { ...body, agentIds: ['unknown'] })).status, 409);
    assert.equal((await request(path)).headers.get('cache-control'), 'no-store');
    let releaseProbe;
    const probe = new Promise(resolve => { releaseProbe = resolve; });
    registry.needsProbe = () => true;
    registry.ensureProbed = () => probe;
    const stream = await request('run', body);
    assert.equal(stream.status, 200);
    try {
      const overlap = await fetch(origin + '/api/group-chat', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'fixture', agentIds: ['a'], message: 'another task', orchestration: 'leader' }),
      });
      assert.equal(overlap.status, 409);
      assert.match(await overlap.text(), /该群正在处理任务/);
      assert.equal((await request('run', body)).status, 409);
    } finally {
      registry.needsProbe = () => false;
      releaseProbe();
    }
    assert.match(await stream.text(), /工作流完成/);
    console.log('PASS workflow locks out group and workflow requests before the first call');
    const [done] = (await (await request(path)).json()).runs;
    assert.equal(done.state, 'complete');
    assert.equal(done.source, undefined);
    assert.equal((await (await request(path + '&runId=' + done.id)).json()).source, body.source);
    const errorRun = await request('run', { ...body, source: 'export default async () => { throw new Error("fixture") }' });
    assert.match(await errorRun.text(), /fixture/);
    const failed = (await (await request(path)).json()).runs.find(row => row.state === 'failed');
    const repeat = await request('run', { ...body, recovery: recovery(failed, false).recovery });
    assert.match(await repeat.text(), /fixture/);
    const repeated = (await (await request(path + '&runId=' + failed.id)).json());
    assert.equal(repeated.attempt, 2);
    assert.equal(repeated.state, 'failed');
    assert.equal(db.prepare('SELECT count(*) AS n FROM group_turn_timing WHERE id=?').get(failed.id).n, 1);
    console.log('PASS actual loopback API, origin guard, membership restriction, source snapshot, SSE, round ID');
  } finally {
    server.closeAllConnections();
    server.close();
    db.close();
  }
}

try {
  await checkpoints();
  await routes();
} finally {
  rmSync(root, { recursive: true, force: true });
}
