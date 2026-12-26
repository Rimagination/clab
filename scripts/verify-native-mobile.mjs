// node --import tsx scripts/verify-native-mobile.mjs
// Synthetic mobile devices. Production scope checks over a private loopback HTTPS fixture.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { request as internal } from 'node:http';
import { createServer, request } from 'node:https';
import { join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { collaborationHost } from './lib/collaboration-host.mjs';

const localFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  assert.equal(new URL(url instanceof Request ? url.url : url).hostname, '127.0.0.1');
  return localFetch(url, options);
};
const { admin, directory, db, port, close } = await collaborationHost();
const { runHub } = await import('../server/run-hub.ts');
const { lanCertificate } = await import('../server/remote-lan.ts');
const root = realpathSync(directory);
const ip = '10.0.2.2';
const credentials = await lanCertificate(join(root, 'fixture'), ip);
const tls = createServer(credentials, (req, res) => {
  const pipe = internal({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, resp => {
    res.writeHead(resp.statusCode, resp.headers);
    resp.pipe(res);
  });
  pipe.on('error', () => res.destroy());
  req.pipe(pipe);
}).listen(0, '127.0.0.1');
await once(tls, 'listening');
const host = ip + ':' + tls.address().port;
const origin = 'https://' + host;
async function api(path, cookie, body, status = 200) {
  const response = await new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: tls.address().port, path: '/api/' + path,
      method: body ? 'POST' : 'GET', agent: false, ca: credentials.cert, checkServerIdentity(_, cert) {
        if (cert.fingerprint256 !== credentials.fingerprint) return new Error('unexpected fixture certificate');
        return checkServerIdentity(ip, cert);
      }, headers: { host, origin, ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) },
    }, resolve);
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  let raw = '';
  for await (const chunk of response) raw += chunk;
  assert.equal(response.statusCode, status, path);
  return { value: raw.startsWith('{') ? JSON.parse(raw) : null, headers: response.headers };
}
async function pair(sessionId) {
  const result = await admin('/pair', sessionId ? { sessionId, workspace: true } : {});
  assert.equal(result.status, 200);
  const { url } = await result.json();
  const code = new URLSearchParams(new URL(url).hash.slice(1)).get('pair');
  const data = await api('remote/pair', null, { code, name: 'fixture', client: 'mobile' });
  const set = data.headers['set-cookie'][0];
  assert.match(set, /HttpOnly/i);
  assert.match(set, /Secure/i);
  return set.split(';')[0];
}
try {
  assert.ok((await admin('', { enabled: true, origin }, 'PUT')).ok);
  for (const id of ['isolated', 'shared']) db.updateSession(id, { cwd: root });
  const project = db.getOrCreateProject(root, 'Mobile fixture');
  const task = db.createProjectTask(project.id, 'Sample deliverable');
  db.default.prepare("INSERT INTO project_task_runs(id,task_id,agent_id,session_id,workspace,run_id,status,result,started_at) VALUES('sample',?,'codex','shared',?,'report','accepted','Delivered',?)")
    .run(task.id, root, Date.now());
  db.default.prepare("INSERT INTO turn_file_reviews(session_id,round_id,root,status) VALUES ('shared','report',?,'ready')").run(root);
  const change = db.default.prepare("INSERT INTO turn_file_changes(id,session_id,round_id,path,before_text,after_text) VALUES (?,'shared','report',?,'old',?)");
  change.run('doc', 'output/report.md', 'Sample text ' + 'x'.repeat(8100));
  change.run('code', 'output/code.ts', 'const sample = true;');
  const summary = 'remote/review/summary', reports = 'remote/review/reports', detail = 'remote/review/tasks/' + task.id;
  for (const route of [summary, reports, detail]) await api(route, null, null, 401);
  const plain = await pair();
  const other = await pair('isolated');
  const granted = await pair('shared');
  const count = (await api(summary, plain)).value;
  assert.deepEqual(Object.keys(count), ['count']);
  assert.equal(count.count, (await api('remote/review', plain)).value.count);
  const catalog = (await api(reports, plain)).value.items;
  assert.equal(catalog.length, 1);
  assert.deepEqual(Object.keys(catalog[0]).sort(), ['id', 'projectName', 'status', 'title']);
  assert.equal(catalog[0].status, 'accepted');
  console.log('PASS anonymous reads denied, count-only notifications and accepted reports');
  for (const cookie of [plain, other]) {
    const result = (await api(detail, cookie)).value;
    assert.equal(result.run.result, 'Delivered');
    assert.equal(result.changes.length, 2);
    assert.ok(result.changes.every(file => file.diff === undefined && file.preview === undefined));
  }
  const files = (await api(detail, granted)).value.changes;
  const doc = files.find(file => file.path.endsWith('.md'));
  assert.ok(doc.preview.startsWith('Sample text ') && doc.preview.endsWith('…') && doc.preview.length <= 8002);
  assert.equal(files.find(file => file.path.endsWith('.ts')).preview, undefined);
  db.updateSession('shared', { cwd: join(root, 'missing') });
  assert.ok((await api(detail, granted)).value.changes.every(file => file.preview === undefined));
  console.log('PASS scoped text preview, file type and length caps, other workspace and changed root denied');
  const stopped = [];
  for (const id of ['first', 'second']) {
    runHub.create(id);
    runHub.publish({ runId: id, type: 'run_start', seq: 1, sessionId: id === 'first' ? 'shared' : 'isolated',
      agentId: 'codex', messageId: id + '-answer' });
    runHub.setAbortHandler(id, () => stopped.push(id));
  }
  await api('runs/first/stop', null, {}, 401);
  await api('runs/no-such-run/stop', plain, {}, 404);
  await api('runs/first/stop', plain, {});
  assert.deepEqual(stopped, ['first']);
  await api('remote/logout', plain, {});
  await api(summary, plain, null, 401);
  await api(summary, other);
  db.setSessionArchived('shared', true);
  assert.deepEqual((await api(reports, other)).value.items, []);
  console.log('PASS exact-run emergency stop, credential isolation, logout revocation and archived report exclusion');
} finally {
  tls.closeAllConnections();
  tls.close();
  await close();
}
