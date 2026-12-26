// Real SQLite, disposable workspaces and loopback HTTP only. No SSH connection or PR fetch.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { mock } from 'node:test';
import express from 'express';

const root = mkdtempSync(join(tmpdir(), 'clab-organizer-'));
Object.assign(process.env, { CLAB_DATA_DIR: root, CLAB_EXT_HOME: root, CLAB_LOCAL_TOKEN: 'test-organizer', PORT: '0' });
const { app: production } = await import('../server/index.ts');
const { registerSessionOrganizer } = await import('../server/session-organizer.ts');
const { defaultRules } = await import('../shared/session-organizer.ts');
const { default: sql, getSession, createSession, createMessage, setSessionArchived } = await import('../server/db.ts');
const { recordPendingPermissionMeta, takePendingPermissionMeta } = await import('../server/agents/permissionMeta.ts');
const { isSessionWorkActive, runHub } = await import('../server/run-hub.ts');
const day = 86_400_000;
const now = Date.now();
const old = new Date(now - day * 45).toISOString();
const seed = (id, fields = {}) => createSession({ id, title: id, agent_id: 'codex', model: '', kind: 'direct', cwd: root,
  created_at: old, updated_at: old, ...fields });
const watch = (sessionId, state, failures = 0) => sql.prepare(`INSERT INTO pull_request_watches
  (id,session_id,workspace_id,directory,repository,number,snapshot,failures) VALUES(?,?,?,?,?,?,?,?)`)
  .run(randomUUID(), sessionId, '', root, 'scope/fixture', 1, JSON.stringify({ state }), failures);
const make = () => {
  const app = express();
  app.use(express.json());
  const manager = registerSessionOrganizer(app, { hosts: () => [{ id: 'host-a' }, { id: 'host-b' }] });
  const server = app.listen(0, '127.0.0.1');
  return { manager, server };
};
let { server, manager } = make();
await once(server, 'listening');
const close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
async function call(route, body, status = 200) {
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/session-organizer/' + route, {
    method: !body ? 'GET' : route === 'rules' ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, status, route + ' ' + (data.error ?? ''));
  return data;
}
const ref = (id, host = 'local') => ({ id, host });
const sync = (ids = []) => call('sync', { client: 'window-test', ids });
const act = (action, refs, args = {}, code) => call('action', { action, refs, ...args }, code);
const meta = async id => (await sync()).items.find(s => s.id === id);
const stage = async id => (await meta(id))?.stage;
try {
  for (const id of ['same','other','idle','draft','protected','scheduled','queued','approval','merged','closed','open','error',
    'running','clab-personal-assistant','clab-ai-cross','clab-discussion']) if (!getSession(id)) seed(id);
  seed('pinned', { pinned: 1 });
  seed('recent', { updated_at: new Date().toISOString() });
  watch('merged', 'MERGED'); watch('closed', 'CLOSED'); watch('open', 'OPEN'); watch('error', 'MERGED', 2);
  writeFileSync(join(root, 'schedules.json'), JSON.stringify([{ sessionId: 'scheduled' }]));
  sql.prepare("INSERT INTO chat_followups(id,session_id,message,scope,state) VALUES('queue','queued','pending','{}','ready')").run();
  await act('exempt', [ref('protected')]);
  await sync(['draft']);
  assert.deepEqual(await call('rules'), defaultRules);
  assert.equal((await manager.scan()).idle, 0);
  await call('rules', { ...defaultRules, cleanupDays: -1 }, 409);
  await call('rules', { ...defaultRules, archiveDays: '7' }, 409);
  assert.deepEqual(await call('rules'), defaultRules);
  console.log('PASS disabled defaults, invalid settings rejected without partial changes');

  const same = [ref('same'), ref('same','host-a'), ref('same','host-b')];
  await act('move', same, { section: '  Review  ' });
  assert.equal(getSession('same').sidebar_section, 'Review');
  assert.equal(getSession('same').updated_at, old);
  await act('move', [ref('other'), ref('same','offline')], { section: 'Failed' }, 409);
  assert.equal(getSession('other').sidebar_section, null);
  await act('move', [ref('same')], { section: 'x'.repeat(41) }, 409);
  await act('archive', same, {}, 409);
  assert.equal(getSession('same').archived_at, null);
  await close();
  ({ server, manager } = make());
  await once(server, 'listening');
  assert.equal((await sync(['draft'])).remote.length, 2);
  await act('rename', undefined, { from: 'Review', section: 'Release' });
  await act('move', [ref('same','host-b')], { section: '' });
  const groups = (await sync(['draft'])).remote;
  assert.deepEqual(groups, [{ host: 'host-a', id: 'same', section: 'Release' }]);
  assert.equal(getSession('same').sidebar_section, 'Release');
  await act('dissolve', undefined, { from: 'Release' });
  assert.equal((await sync()).remote.length, 0);
  assert.equal(getSession('same').sidebar_section, null);
  console.log('PASS host/session identity, grouping, persistence, atomic rollback, rename, removal and dissolve');

  const later = { due: now + day };
  await act('later', [ref('same')], { due: now - 100 }, 409);
  await act('later', [ref('same')], later);
  assert.equal(await stage('same'), 'later');
  await manager.scan(false, defaultRules, now + day);
  assert.equal(await stage('same'), undefined);
  await act('done', [ref('other')]);
  assert.equal(await stage('other'), 'done');
  createMessage({ id: 'm1', session_id: 'other', role: 'user', content: 'wake me', created_at: new Date().toISOString() });
  assert.equal(await stage('other'), undefined);
  await act('later', [ref('approval')], later);
  recordPendingPermissionMeta({ requestId: 'ask', sessionId: 'approval', agentId: 'codex', at: Date.now(), toolName: 'Read' });
  assert.equal(await stage('approval'), undefined);
  await act('done', [ref('idle'), ref('approval')], {}, 409);
  assert.equal(await stage('idle'), undefined);
  await act('archive', [ref('scheduled')], {}, 409);
  await act('archive', [ref('queued')], {}, 409);
  console.log('PASS snooze until deadline, early wake on new message and approval, scheduled and queued task protection');

  await sync(['draft']);
  runHub.create('fixture-run');
  runHub.publish({ type: 'run_start', runId: 'fixture-run', sessionId: 'running', agentId: 'codex', seq: 1 });
  assert.equal(isSessionWorkActive('running'), true);
  const prefs = { ...defaultRules, idleDays: 7, pr: 'merged', archiveDays: 14 };
  const preview = await call('preview', prefs);
  assert.equal(preview.pr, 1);
  assert.equal(preview.idle, 1);
  assert.equal(await stage('merged'), undefined);
  await sync(['draft']);
  await call('rules', prefs);
  const executed = await call('run', {});
  assert.deepEqual(executed, preview);
  assert.equal((await meta('idle')).reason, 'idle');
  assert.equal((await meta('merged')).reason, 'merged');
  for (const id of ['closed','open','error','pinned','running','draft','recent','scheduled','approval','protected','queued',
    'clab-personal-assistant','clab-ai-cross','clab-discussion']) assert.ok(!await stage(id), id);
  await act('wake', [ref('merged')]);
  await manager.scan(false, { ...prefs, pr: 'closed' });
  assert.equal(await stage('merged'), undefined);
  assert.equal((await meta('closed')).reason, 'closed');
  assert.equal(getSession('idle').archived_at, null);
  await manager.scan(false, prefs, now + 16 * day);
  assert.ok(getSession('idle').archived_at);
  await act('restore', [ref('idle')]);
  assert.equal(getSession('idle').archived_at, null);
  await manager.scan(false, prefs);
  assert.equal(await stage('idle'), undefined);
  await act('archive', [ref('other'), ref('idle')]);
  await act('restore', [ref('other'), ref('idle')]);
  assert.equal(sql.prepare('SELECT content FROM messages WHERE id=?').get('m1').content, 'wake me');
  console.log('PASS idle and watched PR rules, exemptions, running work, grace period, restoring and history preservation');

  // Simulate the production watch changing state, followed by acknowledgement
  // before the next organizer pass. Fresh work must supersede that notification.
  for (const id of ['read-first','new-work','archived-then-restored']) {
    seed(id, { updated_at: new Date().toISOString() });
    watch(id, 'OPEN');
    sql.prepare('UPDATE pull_request_watches SET snapshot=? WHERE session_id=?').run('{"state":"MERGED"}', id);
    sql.prepare('DELETE FROM pull_request_watches WHERE session_id=?').run(id);
  }
  createMessage({ id: 'm2', session_id: 'new-work', role: 'user', content: 'another task', created_at: new Date().toISOString() });
  setSessionArchived('archived-then-restored', true);
  setSessionArchived('archived-then-restored', false);
  await manager.scan(false, prefs);
  assert.equal((await meta('read-first')).reason, 'merged');
  for (const id of ['new-work','archived-then-restored']) assert.equal(await stage(id), undefined);
  await act('wake', [ref('read-first')]);
  await manager.scan(false, prefs);
  assert.equal(await stage('read-first'), undefined);
  console.log('PASS PR read before scan, superseded by a new task or restore, no repeated completion');

  seed('startup');
  seed('schedule-history');
  writeFileSync(join(root, 'schedules.json'), JSON.stringify([{ sessionId: 'scheduled', runs: [{ sessionId: 'schedule-history' }] }]));
  const storedStage = id => sql.prepare('SELECT stage FROM session_organization WHERE id=?').get(id)?.stage;
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const stop = manager.start();
    mock.timers.tick(59_999);
    assert.ok(!storedStage('startup'));
    mock.timers.tick(1);
    assert.equal(storedStage('startup'), 'done');
    assert.ok(!storedStage('schedule-history'));
    seed('next-pass');
    mock.timers.tick(14 * 60_000);
    assert.equal(storedStage('next-pass'), 'done');
    stop();
    seed('after-close');
    mock.timers.tick(15 * 60_000);
    assert.ok(!storedStage('after-close'));
  } finally { mock.timers.reset(); }
  console.log('PASS startup grace, periodic automatic passes, linked schedule runs and shutdown');

  takePendingPermissionMeta('ask');
  // Reopen as a fresh service to exercise the damaged schedule check on its own.
  await close();
  ({ server, manager } = make());
  await once(server, 'listening');
  writeFileSync(join(root, 'schedules.json'), '{');
  await call('run', {}, 503);
  assert.equal(getSession('scheduled').archived_at, null);
  await close();
  server = production.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/session-organizer/rules';
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { 'x-clab-token': 'test-organizer', Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(url, { headers: { 'x-clab-token': 'test-organizer' } })).status, 200);
  console.log('PASS unreadable schedules fail closed, remote and unauthenticated management rejected');
} finally {
  await close();
  sql.close();
}

