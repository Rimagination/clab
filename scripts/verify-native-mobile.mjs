import { reportPdf } from './lib/report-pdf.mjs';
// node --import tsx scripts/verify-native-mobile.mjs
// Synthetic mobile devices. Production scope checks over a private loopback HTTPS fixture.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { link, mkdir, rename, writeFile } from 'node:fs/promises';
import { request as internal } from 'node:http';
import { createServer, request } from 'node:https';
import { join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { extractText } from 'unpdf';
import { deliveryPreviewUrl } from '../shared/delivery-preview.ts';
import { collaborationHost } from './lib/collaboration-host.mjs';

const localFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  assert.equal(new URL(url instanceof Request ? url.url : url).hostname, '127.0.0.1');
  return localFetch(url, options);
};
const { admin, directory, db, port, close, headers, local } = await collaborationHost();
const { beginTurnFiles } = await import('../server/turn-files.ts');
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

async function pair(sessionId, client = 'mobile') {
  const result = await admin('/pair', sessionId ? { sessionId, workspace: true } : {});
  assert.equal(result.status, 200);
  const { url } = await result.json();
  const code = new URLSearchParams(new URL(url).hash.slice(1)).get('pair');
  const data = await api('remote/pair', null, { code, name: 'fixture', client });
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
  const workspace = join(root, 'delivery');
  await mkdir(workspace);
  db.updateSession('shared', { cwd: workspace });
  const allowed = await pair('shared');
  const browser = await pair('shared', 'browser');
  const ordinary = await pair(undefined, 'browser');
  const report = db.createProjectTask(project.id, 'Delivery versions');
  const path = 'remote/review/tasks/' + report.id;
  const board = local + '/api/task-board/' + report.id + '/versions/';
  const revision = async (id, number, status, note) => {
    const finish = await beginTurnFiles('shared', id, workspace, undefined, true);
    await writeFile(join(workspace, 'report.pdf'), reportPdf(number));
    await writeFile(join(workspace, 'report.html'), '<script>bad()</script>\n<h1>' + number + '</h1>');
    if (id !== 'one') await writeFile(join(workspace, 'summary.htm'), '<!--' + 'x'.repeat(9000) + '--><b>' + number + '</b>');
    if (id === 'one') {
      const img = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await writeFile(join(workspace, 'chart.png'), img);
      await writeFile(join(workspace, 'big.png'), Buffer.concat([img, Buffer.alloc(4 * 1024 * 1024)]));
      await writeFile(join(workspace, 'bad.png'), '<html>Not an image</html>');
      await writeFile(join(workspace, '.hidden.png'), img);
      await writeFile(join(root, 'outside.png'), img);
      await link(join(root, 'outside.png'), join(workspace, 'linked.png'));
    }
    await finish();
    db.default.prepare("INSERT INTO project_task_runs(id,task_id,agent_id,session_id,workspace,run_id,status,result,note,started_at) VALUES(?,?,'codex','shared',?,?,?,?,?,?)")
      .run(id, report.id, workspace, id, status, 'Result ' + number, note, Date.now());
  };
  await revision('one', 15, 'review', null);
  const v1 = (await api(path, allowed)).value;
  const pdf = v1.changes.find(c => c.path === 'report.pdf');
  const png = v1.changes.find(c => c.path === 'chart.png');
  assert.equal(pdf.mime, 'application/pdf');
  assert.equal(v1.changes.length, 5);
  assert.equal(v1.run.fileCount, 5);
  assert.equal(v1.changes.filter(c => c.limited && !c.fileId).length, 2);
  const first = path + '/runs/one/files/';
  const chart = await api(first + png.fileId, allowed);
  assert.equal(chart.headers['cache-control'], 'no-store');
  assert.equal(chart.value.mime, 'image/png');
  assert.equal(Buffer.from(chart.value.data, 'base64').length, png.size);
  const url = deliveryPreviewUrl(png, chart.value);
  URL.revokeObjectURL(url);
  assert.throws(() => deliveryPreviewUrl(png, { ...chart.value, mime: 'text/html' }));
  assert.throws(() => deliveryPreviewUrl(png, { ...chart.value, data: chart.value.data.slice(4) }));
  for (const device of [other, plain, granted]) {
    const denied = (await api(path, device)).value;
    assert.equal(denied.versions, undefined);
    assert.ok(denied.changes.every(c => !c.fileId && !c.diff && !c.preview));
    await api(first + pdf.fileId, device, null, 404);
    await api(path + '?runId=one', device, null, 404);
  }
  await api(first + pdf.fileId, null, null, 401);
  await api(first + '..%2Foutside.png', allowed, null, 404);
  await api(detail + '/runs/one/files/' + pdf.fileId, allowed, null, 404);
  await api(path + '?runId=sample', allowed, null, 404);
  await api(path + '?runId=one&runId=two', allowed, null, 400);
  await revision('two', 234, 'failed', 'Please use 234');
  await revision('three', 5678, 'review', 'Please use 5678');
  const current = (await api(path, allowed)).value;
  assert.equal(current.previousRunId, 'two');
  assert.equal(current.note, 'Please use 5678');
  assert.deepEqual(current.versions.map(v => v.number), [3,2,1]);
  const html = current.changes.find(c => c.path.endsWith('html'));
  assert.equal(html.preview, '<script>bad()</script>\n<h1>5678</h1>');
  assert.match(html.diff, /- <h1>234<\/h1>\n\+ <h1>5678/);
  const minified = current.changes.find(c => c.path === 'summary.htm');
  assert.ok(minified.limited && minified.diff.length <= 3500);
  assert.match(minified.diff, /- .*<b>234<\/b>\n\+ .*<b>5678<\/b>/);
  const old = (await api(path + '?runId=two', allowed)).value;
  assert.equal(old.run.status, 'failed');
  assert.equal(old.note, 'Please use 234');
  assert.equal(old.previousRunId, 'one');
  await api('remote/review', allowed, { action:'project-task-accept', taskId: report.id, runId:'one' }, 409);
  await api('remote/review', allowed, { action:'project-task-continue', taskId: report.id, runId:'two', note:'stale' }, 409);
  await api(path + '/runs/three/files/' + pdf.fileId, allowed, null, 404);
  await writeFile(join(workspace, 'report.pdf'), 'REPLACED');
  const archived = (await api(first + pdf.fileId, allowed)).value;
  for (const [version, numeric] of [[v1, '15'], [old, '234'], [current, '5678']]) {
    const pdfId = version.changes.find(c => c.mime === 'application/pdf').fileId;
    const snapshot = (await api(path + '/runs/' + version.run.id + '/files/' + pdfId, allowed)).value;
    const decoded = Uint8Array.from(Buffer.from(snapshot.data, 'base64'));
    const { text } = await extractText(decoded, { mergePages: true });
    assert.equal(text.trim(), numeric);
    assert.equal(version.changes.find(c => c.path.endsWith('.html')).preview.split('\n').pop(), '<h1>' + numeric + '</h1>');
  }
  const fileRequest = { action: 'project-file', taskId: report.id, runId: 'one', fileId: pdf.fileId };
  const versionRequest = { action: 'project-task', taskId: report.id, runId: 'two' };
  assert.deepEqual((await api('remote/phone', browser, fileRequest)).value, archived);
  assert.deepEqual((await api('remote/phone', browser, versionRequest)).value, old);
  assert.ok((await api('remote/phone', ordinary, fileRequest)).value.error);
  assert.ok((await api('remote/phone', ordinary, versionRequest)).value.error);
  assert.ok((await api('remote/phone', browser, { ...fileRequest, runId: 'three' })).value.error);
  await api('remote/phone', allowed, fileRequest, 403);
  const desktop = await fetch(board + 'one/files/' + pdf.fileId, { headers });
  assert.equal(desktop.status, 200);
  assert.deepEqual(await desktop.json(), archived);
  await rename(workspace, workspace + '-old');
  await mkdir(workspace);
  await api(first + pdf.fileId, allowed, null, 404);
  await api(path + '?runId=one', allowed, null, 404);
  assert.ok((await api('remote/phone', browser, fileRequest)).value.error);
  await api('remote/logout', allowed, {});
  await api(first + pdf.fileId, allowed, null, 401);
  console.log('PASS immutable task media, size and path limits, version history, stale actions, workspace replacement and revocation');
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
  await api(first + pdf.fileId, browser, null, 404);
  const now = Date.now;
  try {
    Date.now = () => now() + 31 * 24 * 60 * 60_000;
    await api(first + pdf.fileId, browser, null, 401);
    await api('remote/phone', browser, fileRequest, 401);
  } finally { Date.now = now; }
  console.log('PASS exact-run emergency stop, credential isolation, logout revocation and archived report exclusion');
} finally {
  tls.closeAllConnections();
  tls.close();
  await close();
}
