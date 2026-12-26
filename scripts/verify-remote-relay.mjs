import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request as requestHttps } from 'node:https';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';

async function verify(root) {
  const { createClabRelay } = await import('../server/remote-relay.ts');
  const { createRemoteChat } = await import('../server/remote-chat.ts');
  async function listen(server, port = 0) {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }
  async function availablePort() {
    const server = createServer();
    const port = await listen(server);
    await new Promise(resolve => server.close(resolve));
    return port;
  }
  const relayPort = await availablePort();
  let remotePort = await availablePort();
  while (remotePort === relayPort) remotePort = await availablePort();
  const origin = `https://127.0.0.1:${relayPort}`;
  const token = randomBytes(32).toString('base64url');
  process.env.CLAB_RELAY_ORIGIN = origin;
  process.env.CLAB_RELAY_TOKEN = token;
  const tls = { cert: await readFile(join(root, 'cert.pem')), key: await readFile(join(root, 'key.pem')) };
  const relay = createClabRelay({ origin, token }, tls);
  const app = express();
  app.use(express.json());
  const finishStream = Promise.withResolvers();
  const projectFile = join(root, 'fixture.txt');
  await writeFile(projectFile, 'Original host text\n');
  const session = { id: 'original-research', kind: 'group', cwd: root, agent_ids: '["codex"]', orchestration: 'research' };
  const remote = createRemoteChat({
    app, remotePort, configPath: join(root, 'remote-chat.json'), webReady: () => true,
    render: res => res.send('Clab on the original host'), getSession: id => id === session.id ? session : undefined,
    hasActiveRun: () => false,
  });
  app.get('/api/sessions', (_req, res) => res.json({ sessions: [{ id: session.id }] }));
  app.post('/api/group-chat', async (req, res) => {
    assert.equal(req.body.cwd, root);
    assert.equal(req.body.message, 'continue on the original host');
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: first\n\n');
    await finishStream.promise;
    res.end('data: second\n\n');
  });
  const admin = createServer(app);
  try {
    await listen(relay.server, relayPort);
    const localOrigin = `http://127.0.0.1:${await listen(admin)}`;
    const http = (url, opts = {}) => fetch(url, { signal: AbortSignal.timeout(7000), ...opts });
    const json = (method, payload, headers = {}) => ({ method,
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
    assert.equal((await http(origin + '/remote')).status, 503);
    assert.equal((await http(origin + '/_clab-relay/control')).status, 404);
    assert.equal((await http(localOrigin + '/api/remote-access', json('PUT', { origin, enabled: true }))).status, 200);
    const deadline = Date.now() + 4000;
    for (;;) {
      const status = await (await http(localOrigin + '/api/remote-access')).json();
      if (status.relay?.online) break;
      assert(Date.now() < deadline, 'host should establish an outgoing connection');
      await wait(30);
    }
    assert.equal((await http(origin + '/api/sessions')).status, 401);
    const cancelled = await (await http(localOrigin + '/api/remote-access/pair', json('POST', { sessionId: session.id, workspace: true }))).json();
    assert.equal((await http(localOrigin + '/api/remote-access/pair/' + cancelled.id, { method: 'DELETE' })).status, 200);
    const cancelledCode = new URLSearchParams(new URL(cancelled.url).hash.slice(1)).get('pair');
    assert.equal((await http(origin + '/api/remote/pair', json('POST', { code: cancelledCode }, { Origin: origin }))).status, 401);
    const issued = await http(localOrigin + '/api/remote-access/pair', json('POST', { sessionId: session.id, workspace: true }));
    assert.equal(issued.status, 200);
    const invite = await issued.json();
    const url = new URL(invite.url);
    assert.equal(url.origin, origin);
    assert.equal(await (await http(url.href)).text(), 'Clab on the original host');
    const code = new URLSearchParams(url.hash.slice(1)).get('pair');
    const payload = { code, name: 'Second browser' };
    assert.equal((await http(origin + '/api/remote/pair', json('POST', payload, { Origin: 'https://example.invalid' }))).status, 403);
    const paired = await http(origin + '/api/remote/pair', json('POST', payload, { Origin: origin }));
    assert.equal(paired.status, 200);
    const statusAfterPair = await (await http(localOrigin + '/api/remote-access')).json();
    assert.deepEqual(statusAfterPair.lastPairing, { id: invite.id, deviceName: payload.name });
    const setCookie = paired.headers.get('set-cookie');
    assert.match(setCookie, /^__Host-clab_remote=.+;.*HttpOnly; Secure; SameSite=Strict/i);
    const cookie = setCookie.split(';', 1)[0];
    assert.equal((await http(origin + '/api/remote/pair', json('POST', payload, { Origin: origin }))).status, 401);
    const auth = { Cookie: cookie, Origin: origin };
    const requests = await Promise.all([
      http(origin + '/api/sessions', { headers: auth }),
      http(origin + '/api/remote/workspace/file?path=fixture.txt', { headers: auth }),
      http(origin + '/api/group-chat', json('POST', { sessionId: session.id, message: 'continue on the original host' }, auth)),
    ]);
    const [sessions, file, stream] = requests;
    assert.deepEqual((await sessions.json()).sessions, [{ id: session.id }]);
    const current = await file.json();
    assert.equal(current.content, 'Original host text\n');
    const reader = stream.body.getReader();
    const first = await reader.read();
    assert.equal(Buffer.from(first.value).toString(), 'data: first\n\n');
    const update = await http(origin + '/api/remote/workspace/file?path=fixture.txt', json('PUT', {
      content: 'Saved from remote browser\n', revision: current.revision,
    }, auth));
    assert.equal(update.status, 200);
    assert.equal(await readFile(projectFile, 'utf8'), 'Saved from remote browser\n');
    finishStream.resolve();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: second\n\n');
    assert((await reader.read()).done);
    assert.equal((await http(origin + '/api/remote-access', { headers: auth })).status, 404);
    const devices = (await (await http(localOrigin + '/api/remote-access')).json()).devices;
    await http(localOrigin + `/api/remote-access/devices/${devices[0].id}`, { method: 'DELETE' });
    assert.equal((await http(origin + '/api/sessions', { headers: auth })).status, 401);
    await http(localOrigin + '/api/remote-access', json('PUT', { enabled: false }));
    const offlineDeadline = Date.now() + 2000;
    while ((await http(origin + '/remote')).status !== 503) {
      assert(Date.now() < offlineDeadline, 'relay did not go offline');
      await wait(25);
    }
    console.log('Clab relay verified: TLS, pairing, SSE, workspace write, revocation and host disconnect.');

    const statusPath = localOrigin + '/api/remote-access';
    if (process.argv.includes('--loopback-only')) {
      console.log('PASS loopback-only mode, external interface binding skipped.');
      return;
    }
    const initial = await (await http(statusPath)).json();
    assert.equal((await http(statusPath, json('PUT', { enabled: true, lanAddress: '203.0.113.17' }))).status, 400);
    const privateInterface = initial.lan.interfaces.find(item => /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(item.address));
    if (!privateInterface) {
      console.log('Clab LAN skipped: no private IPv4 interface on the test host.');
      return;
    }
    const address = privateInterface.address;
    const enabled = await http(statusPath, json('PUT', { enabled: true, lanAddress: address }));
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const lan = await enabled.json();
    assert.equal(lan.origin, `https://${address}:${remotePort}`);
    assert.equal(lan.lan.address, address);
    const { cert } = JSON.parse(await readFile(join(root, `remote-chat.json.lan-${address}.json`), 'utf8'));
    function requestLan(path, options = {}) {
      return new Promise((resolve, reject) => {
        const req = requestHttps(lan.origin + path, { method: options.method, headers: options.headers, ca: cert }, async res => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString(), cookie: res.headers['set-cookie'] });
        });
        req.on('socket', socket => socket.once('secureConnect', () => {
          if (socket.getPeerCertificate().fingerprint256 !== lan.lan.fingerprint) req.destroy(new Error('TLS fingerprint mismatch'));
        }));
        req.on('error', reject);
        req.setTimeout(4000, () => req.destroy(new Error('LAN request timed out')));
        req.end(options.body);
      });
    }
    assert.equal((await requestLan('/api/sessions')).status, 401);
    const lanIssued = await http(statusPath + '/pair', json('POST', { sessionId: session.id, workspace: true }));
    assert.equal(lanIssued.status, 200);
    const lanUrl = new URL((await lanIssued.json()).url);
    assert.equal(lanUrl.origin, lan.origin);
    assert.equal(new URLSearchParams(lanUrl.hash.slice(1)).get('sha256'), lan.lan.fingerprint.replaceAll(':', ''));
    assert.equal((await requestLan(lanUrl.pathname)).text, 'Clab on the original host');
    const lanCode = new URLSearchParams(lanUrl.hash.slice(1)).get('pair');
    const direct = await requestLan('/api/remote/pair', json('POST', { code: lanCode, name: 'LAN browser' }, { Origin: lan.origin }));
    assert.equal(direct.status, 200);
    const lanCookie = direct.cookie[0].split(';', 1)[0];
    const fileRoute = '/api/remote/workspace/file?path=fixture.txt';
    const lanFile = await requestLan(fileRoute, { headers: { Cookie: lanCookie } });
    assert.equal(lanFile.status, 200);
    const directFile = JSON.parse(lanFile.text);
    assert.equal(directFile.content, 'Saved from remote browser\n');
    const lanUpdate = await requestLan(fileRoute, json('PUT', { content: 'Saved over LAN\n', revision: directFile.revision }, {
      Cookie: lanCookie, Origin: lan.origin,
    }));
    assert.equal(lanUpdate.status, 200);
    assert.equal(await readFile(projectFile, 'utf8'), 'Saved over LAN\n');
    console.log('Clab LAN verified: app-generated TLS identity, direct pairing and workspace read/write.');
  } finally {
    finishStream.resolve();
    remote.stop();
    relay.close();
    admin.closeAllConnections();
    admin.close();
  }
}

if (process.argv[2] === '--child') {
  await verify(process.env.CLAB_RELAY_TEST_ROOT);
} else {
  const root = await mkdtemp(join(tmpdir(), 'clab-relay-test-'));
  try {
    const { lanCertificate } = await import('../server/remote-lan.ts');
    const identity = await lanCertificate(join(root, 'relay-fixture'), '127.0.0.1');
    const cert = join(root, 'cert.pem');
    await Promise.all([writeFile(cert, identity.cert), writeFile(join(root, 'key.pem'), identity.key, { mode: 0o600 })]);
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--child', ...process.argv.slice(2)], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, CLAB_RELAY_TEST_ROOT: root, CLAB_DATA_DIR: root }, stdio: 'inherit', timeout: 30_000,
    });
    assert.equal(child.status, 0, child.error?.message);
  } finally {
    await Promise.all((await readdir(root)).map(name => unlink(join(root, name)).catch(() => {})));
    await rmdir(root).catch(() => {});
  }
}
