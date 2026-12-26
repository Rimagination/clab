// Isolated direct-pairing and bridge policy checks. No real device, shell,
// Agent, host credentials, project or external relay is used.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'clab-remote-boundary-')));
process.env.CLAB_DATA_DIR = root;
delete process.env.CLAB_RELAY_ORIGIN;
delete process.env.CLAB_RELAY_TOKEN;
const project = join(root, 'demo');
mkdirSync(project);
writeFileSync(join(project, 'notes.txt'), 'fixture');
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
register('./lib/remote-chat-port.mjs', import.meta.url, {
  data: { url: new URL('../shared/remote-chat.ts', import.meta.url).href, port },
});
const { createRemoteChat } = await import('../server/remote-chat.ts');
const { terminalEnvironment } = await import('../server/remote-workspace.ts');
const { TerminalSession } = await import('../electron/terminal.ts');
const origin = 'http://127.0.0.1:' + port;
const configPath = join(root, 'remote.json');
const app = express();
app.use(express.json());
const active = { id: 'one', title: 'Fixture', cwd: project, kind: 'direct', agent_id: 'codex',
  sdk_session_id: 'private-1', handoff_context: 'private-2', system_prompt: 'private-3', paused_guidance: 'private-4' };
const archived = { ...active, id: 'archived', archived_at: '2026-01-01' };
const sessions = [active, archived, { ...active, id: 'two' }];
const getSession = id => sessions.find(s => s.id === id);
const initial = randomBytes(32).toString('base64url');
const now = Date.now();
writeFileSync(configPath, JSON.stringify({ enabled: true, origin, devices: [{
  id: randomUUID(), name: 'expiry fixture', pairedAt: now, expiresAt: now + 1400,
  workspace: { sessionId: 'one', root: project },
  hash: createHash('sha256').update(initial).digest('hex'),
}] }));
const remote = createRemoteChat({ app, remotePort: port, configPath, getSession, hasActiveRun: () => false,
  mobileReview: { task: (id, grant) => id === 'fixture' && grant?.sessionId === active.id && grant.root === project
    ? { diff: 'fixture diff' } : undefined },
  webReady: () => true, render: res => res.send('test') });
app.get('/api/sessions', (_req, res) => res.json({ sessions }));
app.get('/api/sessions/:id', (req, res) => res.json({ session: getSession(req.params.id),
  messages: [{ id: 'm', content: 'public', blocks: [{ type: 'thinking', text: 'private-5' }] }],
  switches: [{ id: 'r', handoffSummary: 'private-6' }] }));
app.get('/api/agents', (_req, res) => res.json({ agents: [{ id: 'codex', env: { key: 'private-7' } }] }));
let forwarded;
const streams = new Map();
app.post('/api/chat', (req, res) => {
  forwarded = { device: res.locals.device, authorization: req.get('authorization'), cookie: req.get('cookie'), body: req.body };
  streams.set(req.body.sessionId, res);
  res.once('close', () => streams.delete(req.body.sessionId));
  res.type('text/event-stream').write('data: accepted\n\n');
});
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const adminBase = 'http://127.0.0.1:' + server.address().port + '/api/remote-access';
const admin = (path, method = 'GET', body) => fetch(adminBase + path, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const request = (path, cookie, body, site = origin, method = body ? 'POST' : 'GET') => fetch(origin + path, {
  method, headers: { Origin: site, 'Content-Type': 'application/json',
    ...(cookie && { Cookie: cookie }), Authorization: 'Bearer ignored' },
  body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
});
const pair = async (client = 'web') => {
  const result = await (await admin('/pair', 'POST', { sessionId: active.id, workspace: true })).json();
  const code = new URL(result.url).hash.slice(6);
  const answer = await request('/api/remote/pair', '', { code, client });
  assert.equal(answer.status, 200);
  const cookie = answer.headers.get('set-cookie').split(';')[0];
  return { cookie, id: (await (await admin('')).json()).devices.at(-1).id };
};
const closed = async id => {
  for (let i = 0; i < 60 && streams.has(id); i++) await delay(50);
  assert.equal(streams.has(id), false, 'detached stream ' + id);
};
const message = { sessionId: active.id, message: 'fixture', agentId: 'other', cwd: 'other', permissionMode: 'other' };
const bridge = await remote.openHostedBridge();
// Observe cleanup without ever starting an interactive process.
const fakeShells = new Set();
const { start, kill } = TerminalSession.prototype;
TerminalSession.prototype.start = function () { fakeShells.add(this); return { ok: true }; };
TerminalSession.prototype.kill = function () { fakeShells.delete(this); };
const startTerminal = async cookie => {
  assert.equal((await request('/api/remote/workspace/terminal/start', cookie, {})).status, 200);
  assert.equal(fakeShells.size, 1);
};
try {
  await Promise.all([remote.startIfEnabled(), remote.startIfEnabled()]);
  const phone = await pair('mobile');
  assert.equal((await (await request('/api/remote/session', phone.cookie)).json()).workspace, undefined);
  assert.deepEqual(await (await request('/api/remote/review/tasks/fixture', phone.cookie)).json(), { diff: 'fixture diff' });
  assert.equal((await request('/api/remote/workspace/terminal/start', phone.cookie, {})).status, 403);
  assert.equal((await request('/api/remote/workspace/file?path=notes.txt', phone.cookie)).status, 403);
  assert.equal((await request('/api/remote/workspace/file?path=notes.txt', phone.cookie, { content: 'change' }, origin, 'PUT')).status, 403);
  assert.equal(fakeShells.size, 0);
  await admin('/devices/' + phone.id, 'DELETE');
  console.log('PASS native review grant receives scoped diff without shell, file browsing or file writes');
  await startTerminal('clab_remote=' + initial);
  const expiry = await request('/api/chat', 'clab_remote=' + initial, message);
  assert.equal(expiry.status, 200);
  await closed(active.id);
  assert.equal(fakeShells.size, 0);
  assert.equal((await request('/api/sessions', 'clab_remote=' + initial)).status, 401);
  console.log('✓ 设备到期时主动断开在途流，后续访问须重新配对');

  assert.equal((await fetch(adminBase, { headers: { Origin: 'https://example.invalid' } })).status, 403);
  const { cookie, id } = await pair();
  await startTerminal(cookie);
  assert.equal((await request('/api/sessions', cookie, undefined, 'https://example.invalid')).status, 403);
  const list = await (await request('/api/sessions?includeArchived=1', cookie)).json();
  assert.deepEqual(list.sessions.map(s => s.id), ['one', 'two']);
  for (const path of ['/api/sessions/one', '/api/sessions', '/api/agents']) {
    const data = await (await request(path, cookie)).text();
    assert.ok(!data.includes('private-'), path);
  }
  assert.equal((await request('/api/sessions/archived', cookie)).status, 404);
  assert.equal((await request('/api/child-chats', cookie)).status, 404);
  assert.equal((await request('/api/child-chats/one/adopt', cookie, {})).status, 404);
  assert.equal((await request('/api/group-chat', cookie, { ...message, childRevision: { id: 'one' } })).status, 403);
  assert.equal((await request('/api/chat', cookie, { ...message, sessionId: archived.id })).status, 404);
  assert.equal((await request('/api/chat', cookie, message)).status, 200);
  assert.equal(forwarded.authorization, undefined);
  assert.equal(forwarded.cookie, undefined);
  assert.ok(!('hash' in forwarded.device));
  assert.equal(forwarded.body.agentId, active.agent_id);
  assert.equal(forwarded.body.cwd, active.cwd);
  assert.equal(forwarded.body.permissionMode, undefined);
  await admin('/devices/' + id, 'DELETE');
  await closed(active.id);
  assert.equal(fakeShells.size, 0);
  console.log('✓ 限定请求来源和未归档会话，宿主字段及凭据不转发，撤销即时断流');

  const grant = await pair();
  await startTerminal(grant.cookie);
  const file = '/api/remote/workspace/file?path=notes.txt';
  assert.equal((await request(file, grant.cookie)).status, 200);
  active.cwd = root;
  assert.equal((await request(file, grant.cookie)).status, 403);
  assert.equal(fakeShells.size, 0);
  active.cwd = project;
  assert.equal((await request(file, grant.cookie)).status, 403);
  assert.equal((await request('/api/sessions', grant.cookie)).status, 200);
  assert.deepEqual(terminalEnvironment({ PATH: 'toolchain', USERPROFILE: 'fixture', CLAB_LOCAL_TOKEN: 'x',
    NODE_OPTIONS: 'x', CLAB_RELAY_TOKEN: 'x', TEST_API_KEY: 'x' }), { PATH: 'toolchain', USERPROFILE: 'fixture' });
  console.log('✓ 会话移出目录后开发权限失效且不会自动恢复，终端只继承运行所需环境');

  const device = { id: 'hosted', name: 'bridge', pairedAt: now, expiresAt: now + 60000, secret: 'private',
    workspace: { root: project, sessionId: active.id } };
  assert.equal((await bridge.request(device, file)).status, 403);
  const controller = new AbortController();
  const result = await bridge.request(device, '/api/chat', message, undefined, controller.signal);
  assert.equal(result.status, 200);
  assert.equal(forwarded.device.workspace, undefined);
  assert.equal(forwarded.device.secret, undefined);
  controller.abort();
  await delay(50);
  assert.ok(streams.has(active.id), 'accepted streaming turn survives phone disconnect');
  bridge.revoke(device.id);
  await closed(active.id);
  console.log('✓ 托管桥接与开发授权隔离，已接单后短暂断连不打断执行，设备撤销可结束转发');
} finally {
  bridge.close();
  remote.stop();
  Object.assign(TerminalSession.prototype, { start, kill });
  server.close();
  server.closeAllConnections();
  const { default: db } = await import('../server/db.ts');
  db.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

