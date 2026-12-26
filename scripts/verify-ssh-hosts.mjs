import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import express from 'express';
import { REMOTE_CHAT_LOCAL_ORIGIN } from '../shared/remote-chat.ts';
import { localBindAddress, localManagement } from '../server/local-access.ts';
import { registerSshScheduleRoutes } from '../server/routes/ssh-schedules.ts';
import { registerSshHosts, workspaceProof, sshForwardArgs, sshBootstrapArgs, checkSshForward, isSshAccessPort } from '../server/ssh-hosts.ts';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

const directory = await mkdtemp(join(tmpdir(), 'clab-ssh-fixture-'));
const file = join(directory, 'hosts.json');
const peers = [];
for (const [name, secret] of [['alpha', 'a'.repeat(43)], ['beta', 'b'.repeat(43)]]) {
  const server = createServer((req, res) => {
    assert.equal(req.headers.host, new URL(REMOTE_CHAT_LOCAL_ORIGIN).host);
    if (req.url === '/api/remote/pair' && req.method === 'POST') {
      assert.equal(req.headers.origin, REMOTE_CHAT_LOCAL_ORIGIN);
      res.setHeader('Set-Cookie', ['clab_remote=' + secret + '; Path=/; HttpOnly; SameSite=Strict', 'ignore=outside']);
      res.writeHead(200).end();
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ name, cookie: req.headers.cookie }));
    }
  });
  peers.push({ name, secret, port: await listen(server), server });
}

const closed = [];
const listeners = new Map();
async function connectFixture(profile) {
  const peer = peers.find(entry => entry.name === profile.name);
  return {
    port: peer.port,
    close: () => closed.push(profile.name),
    onClose: callback => listeners.set(profile.id, callback),
  };
}
async function startManager(workspace) {
  const app = express();
  app.use(localManagement);
  app.use(express.json());
  const manager = registerSshHosts(app, file, connectFixture, workspace);
  registerSshScheduleRoutes(app, manager);
  const admin = createServer(app);
  const port = await listen(admin);
  return {
    manager, endpoint: 'http://127.0.0.1:' + port + '/api/remote-access/ssh-hosts',
    close() { manager.close(); admin.close(); admin.closeAllConnections(); },
  };
}
let hostManager = await startManager();
async function call(path, method = 'GET', body, status = 200) {
  const reply = await fetch(hostManager.endpoint + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
  assert.equal(reply.status, status, path + ' ' + (reply.status === status ? '' : await reply.text()));
  if (status !== 204) return reply.json();
}

try {
  assert.equal(localBindAddress('localhost'), '127.0.0.1');
  for (const host of ['0.0.0.0', '::', 'example.invalid', '192.0.2.2']) assert.throws(() => localBindAddress(host));
  for (const headers of [{ Origin: 'https://example.invalid' }, { Origin: 'null' }, { Origin: 'http://127.0.0.1:45001' },
    { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    assert.equal((await fetch(hostManager.endpoint, { headers, method: 'POST' })).status, 403);
  }
  await new Promise((resolve, reject) => {
    const req = request(hostManager.endpoint, { headers: { host: 'example.invalid' } }, response => {
      response.resume();
      assert.equal(response.statusCode, 403);
      resolve();
    });
    req.on('error', reject); req.end();
  });
  console.log('PASS local-only management, Host and Origin isolation');
  const sshConfig = join(directory, 'ssh-config');
  await writeFile(sshConfig, '');
  const native = execFileSync('ssh', ['-G', '-F', sshConfig, ...sshForwardArgs({ destination: 'user@alpha', port: 2234 }, 30023)],
    { encoding: 'utf8', windowsHide: true });
  assert.match(native, /^port 2234$/m);
  assert.match(native, /^batchmode yes$/m);
  assert.match(native, /localforward .*30023.*43112/);
  assert.match(native, /stricthostkeychecking (?:yes|true)/);
  const args = ['-F', sshConfig, ...sshForwardArgs({ destination: 'user@alpha' }, 30023)];
  await checkSshForward(args, 30023, 43112);
  await writeFile(sshConfig, 'Host alpha\n  PasswordAuthentication yes\n  KbdInteractiveAuthentication yes\n' +
    '  GatewayPorts yes\n  ForwardAgent yes\n  RemoteForward 127.0.0.1:9998 127.0.0.1:9999\n');
  for (const launch of [args, ['-F', sshConfig, ...sshBootstrapArgs({ destination: 'user@alpha' })]]) {
    const effective = execFileSync('ssh', ['-G', ...launch], { encoding: 'utf8', windowsHide: true });
    for (const key of ['passwordauthentication', 'kbdinteractiveauthentication', 'gatewayports', 'forwardagent', 'forwardx11']) {
      assert.match(effective, new RegExp('^' + key + ' no$', 'm'));
    }
    assert.match(effective, /^preferredauthentications publickey$/m);
    assert.match(effective, /^pubkeyauthentication (yes|true)$/m);
    if (!launch.includes('-N')) assert.match(effective, /^clearallforwardings yes$/m);
  }
  await assert.rejects(checkSshForward(args, 30023, 43112), /额外转发/);
  await writeFile(sshConfig, 'Host alpha\n  DynamicForward 127.0.0.1:9998\n');
  await assert.rejects(checkSshForward(args, 30023, 43112), /额外转发/);
  await writeFile(sshConfig, 'Host alpha\n  Tunnel yes\n  ControlMaster auto\n  ForwardAgent yes\n' +
    'Match user user\n  PasswordAuthentication yes\n  KbdInteractiveAuthentication yes\n  StrictHostKeyChecking no\n');
  await checkSshForward(args, 30023, 43112);
  await writeFile(sshConfig, 'Match user user\n  LocalForward 127.0.0.1:2222 127.0.0.1:2223\n');
  await assert.rejects(checkSshForward(args, 30023, 43112), /额外转发/);
  console.log('PASS OpenSSH -G Host and Match overrides, extra local, remote and dynamic forwards refused');
  await call('', 'POST', { name: 'Invalid', destination: '-bad-option' }, 400);
  const first = await call('', 'POST', { name: 'alpha', destination: 'dev@alpha', port: 2234 }, 201);
  const futureProfile = { id: 'a-new-schema', method: 'future', destination: 'future-peer' };
  const savedFirst = { id: first.id, name: 'alpha', destination: 'dev@alpha', port: 2234, futureOption: true };
  await writeFile(file, JSON.stringify([savedFirst, futureProfile]));
  const second = await call('', 'POST', { name: 'beta', destination: 'beta' }, 201);
  const [a, b] = await Promise.all([first, second].map(host => call('/' + host.id + '/connect', 'POST')));
  assert.notEqual(a.url, b.url);
  assert.ok(isSshAccessPort(Number(new URL(a.url).port)));
  assert.ok(isSshAccessPort(Number(new URL(b.url).port)));
  assert.notEqual(new URL(a.url).hostname, new URL(b.url).hostname);
  await call('/' + a.id + '/connect', 'POST', { mode: 'workspace' }, 409);
  await call('/' + a.id + '/connect', 'POST', { mode: 'other' }, 400);
  await call('/' + a.id + '/open', 'POST', { url: a.url }, 409);
  const remote = (host, path, options = {}) => new Promise((resolve, reject) => {
    const link = new URL(host.url);
    const req = request({ hostname: '127.0.0.1', port: link.port, path, method: options.method,
      headers: { host: link.host, ...options.headers } }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, json: () => JSON.parse(body),
        headers: { getSetCookie: () => response.headers['set-cookie'] } }));
    });
    req.on('error', reject); req.end();
  });
  const pair = async host => {
    const reply = await remote(host, '/api/remote/pair', { method: 'POST', headers: { Origin: new URL(host.url).origin } });
    assert.equal(reply.status, 200);
    const cookies = reply.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    assert.match(cookies[0], /^clab_ssh_[a-f0-9]{32}=/);
    return cookies[0].split(';')[0];
  };
  assert.equal((await remote(a, '/api/remote/pair', { method: 'POST', headers: { Origin: new URL(b.url).origin } })).status, 403);
  const navigation = { headers: { 'Sec-Fetch-Site': 'cross-site' } };
  assert.equal((await remote(a, '/remote/chat/original', navigation)).status, 200);
  assert.equal((await remote(a, '/api/remote/session', navigation)).status, 403);
  const cookies = [await pair(a), await pair(b)].join('; ') + '; clab_remote=' + 'z'.repeat(43);
  assert.deepEqual(await (await remote(a, '/api/remote/session', { headers: { Cookie: cookies } })).json(),
    { name: 'alpha', cookie: 'clab_remote=' + peers[0].secret });
  assert.deepEqual(await (await remote(b, '/api/remote/session', { headers: { Cookie: cookies } })).json(),
    { name: 'beta', cookie: 'clab_remote=' + peers[1].secret });
  assert.equal((await call('')).hosts.filter(host => host.url).length, 2);
  await call('/' + first.id + '/disconnect', 'POST', undefined, 204);
  assert.equal((await remote(b, '/api/remote/session')).status, 200);
  assert.deepEqual(closed, ['alpha']);
  const reconnected = await call('/' + first.id + '/connect', 'POST');
  const resumed = await (await remote(reconnected, '/api/remote/session', { headers: { Cookie: cookies } })).json();
  assert.equal(resumed.cookie, 'clab_remote=' + peers[0].secret);
  listeners.get(second.id)();
  assert.equal((await call('')).hosts.find(host => host.id === second.id).url, undefined);
  await call('/' + second.id, 'DELETE', undefined, 204);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(stored, [savedFirst, futureProfile]);
  assert.equal(a.futureOption, undefined);

  const beforeRestart = await readFile(file, 'utf8');
  hostManager.close();
  hostManager = await startManager();
  const { hosts: [restored] } = await call('');
  assert.equal(restored.id, first.id);
  assert.equal(restored.port, 2234);
  assert.equal(restored.url, undefined);
  assert.equal(await readFile(file, 'utf8'), beforeRestart);
  const afterRestart = await call('/' + restored.id + '/connect', 'POST');
  const remembered = await (await remote(afterRestart, '/api/remote/session', { headers: { Cookie: cookies } })).json();
  assert.equal(remembered.cookie, 'clab_remote=' + peers[0].secret);
  await call('/' + restored.id, 'DELETE', undefined, 204);
  hostManager.close();
  hostManager = await startManager();
  assert.deepEqual((await call('')).hosts, []);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [futureProfile]);

  const generated = await call('', 'POST', { name: 'alpha', destination: 'alpha' }, 201);
  const id = generated.id;
  const control = '/' + id;
  hostManager.close();
  let finish, connecting;
  const started = new Promise(resolve => { connecting = resolve; });
  let releases = 0;
  hostManager = await startManager((_profile, signal) => new Promise(resolve => {
    connecting(signal);
    finish = () => resolve({ managed: { token: 'fixture' }, close() { releases++; } });
  }));
  const pending = call(control + '/connect', 'POST', { mode: 'workspace' }, 409);
  const signal = await started;
  await call(control + '/connect', 'POST', { mode: 'workspace' }, 409);
  await call(control + '/disconnect', 'POST', {}, 204);
  assert.equal(signal.aborted, true);
  finish();
  await pending;
  assert.equal(releases, 1);
  assert.deepEqual(hostManager.manager.fleet.hosts(), []);
  hostManager.close();
  hostManager = await startManager(async () => { throw new Error('PRIVATE-STDERR'); });
  assert.ok(!JSON.stringify(await call(control + '/connect', 'POST', { mode: 'workspace' }, 409)).includes('PRIVATE-STDERR'));
  hostManager.close();
  console.log('PASS duplicate, cancel during startup, late forward cleanup and error redaction');

  let attempts = 0;
  let rejected = true;
  let pendingRequest;
  const received = new Promise(resolve => { pendingRequest = resolve; });
  const workspace = createServer((req, res) => {
    assert.equal(req.headers['x-clab-token'], 'test-only');
    if (req.url.endsWith('/snapshot')) { pendingRequest(); return; }
    res.writeHead(rejected ? 400 : 200, { 'Content-Type': 'application/json' }).end('{"items":[]}');
  });
  const socket = await listen(workspace);
  peers.push({ server: workspace });
  const scheduleConnector = async (_host, signal) => {
    attempts++;
    return { port: socket, managed: { port: socket, token: 'test-only' }, close() {}, onClose() {} };
  };
  hostManager = await startManager(scheduleConnector);
  const schedule = (route, method = 'GET') => fetch(new URL('/api/ssh-schedules/' + route, hostManager.endpoint),
    { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
  assert.equal((await schedule('hosts/' + id, 'POST')).status, 400);
  assert.equal(hostManager.manager.scheduleHosts()[0].scheduleHost, false);
  rejected = false;
  assert.equal((await schedule('hosts/' + id, 'POST')).status, 200);
  assert.equal(hostManager.manager.scheduleHosts()[0].scheduleHost, true);
  assert.equal((await call('')).hosts[0].background, true);
  assert.deepEqual(hostManager.manager.fleet.hosts(), []);
  await call(control + '/disconnect', 'POST', {}, 204);
  assert.equal((await (await schedule('inbox')).json()).hosts.length, 0);
  hostManager.close();
  hostManager = await startManager(scheduleConnector);
  assert.equal((await (await schedule('inbox')).json()).hosts.length, 0);
  assert.equal((await schedule('hosts/' + id)).status, 409);
  assert.equal((await schedule('hosts/' + id + '/targets')).status, 409);
  assert.equal(attempts, 1);
  const active = await call(control + '/connect', 'POST', { mode: 'workspace' });
  assert.equal((await (await schedule('inbox')).json()).hosts.length, 1);
  assert.equal(attempts, 2);
  const inFlight = assert.rejects(hostManager.manager.fleet.request(id, '/api/fleet/peer/snapshot'), { name: 'AbortError' });
  await received;
  await call(control + '/disconnect', 'POST', {}, 204);
  await inFlight;
  await assert.rejects(remote(active, '/clab-ssh/open'));
  assert.equal((await (await schedule('inbox')).json()).hosts.length, 0);
  await call(control, 'DELETE', undefined, 204);
  console.log('PASS failed schedule creation, persistent pause, explicit resume, cancellation of in-flight traffic');

  // Run the actual bootstrap only against a disposable home with a pre-existing loopback responder.
  const root = join(directory, '.clab-ssh');
  await mkdir(root);
  let verified = false;
  let probes = 0;
  const token = 'b'.repeat(64);
  const service = createServer((req, res) => {
    assert.equal(req.headers['x-clab-token'], undefined);
    const nonce = req.url.split('/').at(-1);
    assert.match(nonce, /^[a-f0-9]{48}$/);
    probes++;
    res.end(JSON.stringify({ proof: verified ? workspaceProof(token, nonce) : 'wrong' }));
  });
  peers.push({ server: service });
  const stateFile = join(root, 'host.json');
  const expected = JSON.stringify({ port: await listen(service), token });
  await writeFile(stateFile, expected);
  const bootstrap = () => {
    const execute = promisify(execFile)(process.execPath, ['scripts/ssh-workspace-bootstrap.cjs'], {
      env: { ...process.env, HOME: directory, USERPROFILE: directory }, windowsHide: true, timeout: 10000,
    });
    execute.child.stdin.end();
    return execute;
  };
  await assert.rejects(bootstrap(), error => error.stdout.includes('workspace-unverified') && !error.stdout.includes(token));
  verified = true;
  const proof = await bootstrap();
  assert.ok(proof.stdout.includes('CLAB_SSH_WORKSPACE ' + expected));
  assert.equal(probes, 2);
  await writeFile(stateFile, '{');
  await assert.rejects(bootstrap(), error => error.stdout.includes('workspace-unverified'));
  assert.equal(await readFile(stateFile, 'utf8'), '{');
  console.log('PASS remote startup identity, stale port rejection without bearer disclosure, damaged state preserved');

  const malformed = '[{"id":';
  await writeFile(file, malformed);
  await call('', 'GET', undefined, 503);
  await call('', 'POST', { name: 'alpha', destination: 'dev@alpha', port: 2234 }, 503);
  assert.equal(await readFile(file, 'utf8'), malformed);
  console.log('PASS: SSH host and pairing reuse after restart, explicit removal, and preservation of unknown or damaged records');
} finally {
  hostManager.close();
  for (const { server } of peers) { server.close(); server.closeAllConnections(); }
}
