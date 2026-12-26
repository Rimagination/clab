// Loopback only. Exercise normal Connect clients and a deferred local bridge,
// without a deployed Worker, tunnel, external notification or live agent.
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createHostedConnect } from '../server/hosted-connect.ts';
import { ConnectRoom } from '../connect/worker.mjs';
import { connectRandom, connectKey, connectContext, connectSessionKey, openConnect, sealConnect } from '../shared/connect-wire.ts';

const hostKey = connectRandom(32);
const dataDirectory = mkdtempSync(join(tmpdir(), 'clab-lifecycle-'));
const file = join(dataDirectory, 'clab-connect-devices.json');
const relay = createServer();
const sockets = new WebSocketServer({ server: relay });
const connections = tag => [...sockets.clients].filter(s => !tag || s.tags?.includes(tag));
const room = new ConnectRoom({ getWebSockets: connections });
sockets.on('connection', (socket, request) => {
  const peer = request.url.split('/')[3];
  const generation = peer ? connections('host')[0].generation : connectRandom();
  socket.generation = generation;
  socket.tags = peer ? ['phone', peer] : ['host'];
  socket.deserializeAttachment = () => peer ? { peer, generation } : { host: true, generation };
  socket.on('message', data => room.webSocketMessage(socket, data.toString()));
  socket.on('close', () => room.webSocketClose(socket));
});
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
};
const origin = await listen(relay);
const local = express();
const admin = createServer(local);
const base = await listen(admin) + '/api/remote-access/hosted';
const deadline = () => ({ signal: AbortSignal.timeout(4500) });
const waitUntil = async condition => {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for the local fixture');
};
const request = async (path = '', method = 'GET') => {
  const response = await fetch(base + path, { method, ...deadline() });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
};
async function phone(host, device) {
  const id = connectRandom();
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/socket/' + host + '/' + id);
  await once(socket, 'open', deadline());
  const context = connectContext(host, id, device.id);
  const key = await connectKey(device.secret);
  const nonce = connectRandom();
  const ready = once(socket, 'message', deadline());
  socket.send(JSON.stringify({ type: 'hello', identity: device.id, box: await sealConnect(key, context + ':hello', { nonce }) }));
  const reply = JSON.parse((await ready)[0]);
  const challenge = await openConnect(key, context + ':challenge', reply.box);
  assert.ok(challenge.nonce === nonce);
  const secret = await connectSessionKey(device.secret, nonce, challenge.challenge);
  let sequence = 0;
  const frames = [];
  socket.on('message', data => frames.push(JSON.parse(data)));
  return {
    socket, frames,
    async send(input) {
      sequence++;
      const box = await sealConnect(secret, context + ':call:' + sequence, input);
      socket.send(JSON.stringify({ type: 'call', sequence, box }));
    },
    result(frame = frames.at(-1)) {
      return openConnect(secret, context + ':result:' + frame.sequence, frame.box);
    },
  };
}

let starts = 0;
let writes = 0;
let paused;
const revoked = new Set();
const bridge = {
  async request(device, path, body, method, signal) {
    assert.deepEqual(Object.keys(device).sort(), ['expiresAt', 'id', 'name', 'pairedAt']);
    if (body || method) writes++;
    if (path === '/api/research/group') {
      await new Promise(resolve => { paused = { signal, resolve }; });
      // Even a slow operation ignoring cancellation must not cause a follow-up write.
      return Response.json({ active: true });
    }
    return Response.json({ runs: [] });
  },
  revoke(id) { revoked.add(id); },
  close() {},
};
const options = {
  app: local, origin, hostKey, dataDirectory, sessions: () => [], messages: () => [],
  session: () => ({ id: 'group', kind: 'group', orchestration: 'research' }),
  openBridge: async () => { starts++; return bridge; },
};
const hosted = createHostedConnect(options);
const send = { action: 'send', sessionId: 'group', text: 'fixture', mode: 'auto' };
let restarted;
try {
  const forwarded = [];
  const replacement = { readyState: 1, deserializeAttachment: () => ({ host: true, generation: 'current' }),
    send: data => forwarded.push(data) };
  const recentRoom = new ConnectRoom({ getWebSockets: tag => tag === 'host' ? [replacement] : [] });
  recentRoom.webSocketClose({ deserializeAttachment: () => ({ peer: connectRandom(), generation: 'previous' }) });
  assert.equal(forwarded.length, 0, 'A late close from an older relay connection must not reach the new host');
  await Promise.all([hosted.start(), hosted.start()]);
  assert.equal(starts, 1);
  await waitUntil(async () => (await request()).online);
  const invite = await request('/pair', 'POST');
  const url = new URL(invite.url);
  const host = url.searchParams.get('host');
  const key = { id: invite.id, secret: new URLSearchParams(url.hash.slice(1)).get('key') };
  const scanners = await Promise.all([phone(host, key), phone(host, key)]);
  await Promise.all(scanners.map(scanner => scanner.send({ action: 'pair' })));
  await waitUntil(() => scanners.some(scanner => scanner.frames.length));
  const winner = scanners.find(s => s.frames.length);
  const { device } = await winner.result();
  const status = await request();
  assert.equal(status.devices.length, 1);
  assert.equal(status.devices[0].id, device.id);
  assert.ok(device.expiresAt > Date.now());
  assert.ok(!JSON.stringify(status).includes(device.secret));
  assert.ok(!readdirSync(dataDirectory).some(file => file.endsWith('.tmp')));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
  console.log('✓ Concurrent startup and two scans consume a single invitation, with public-only status fields');

  await winner.send(send);
  await waitUntil(() => !!paused);
  winner.socket.close();
  await waitUntil(() => paused.signal.aborted);
  const fresh = await phone(host, device);
  await fresh.send({ action: 'overview' });
  await waitUntil(() => fresh.frames.length);
  assert.deepEqual((await fresh.result()).sessions, []);
  paused.resolve();
  paused = undefined;
  await fresh.send(send);
  await waitUntil(() => !!paused);
  await fresh.send({ action: 'overview' });
  await request('/devices/' + device.id, 'DELETE');
  assert.ok(paused.signal.aborted && revoked.has(device.id));
  paused.resolve();
  paused = undefined;
  await delay(60);
  assert.equal(writes, 0);
  assert.equal(fresh.frames.length, 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).devices.length, 0);
  console.log('✓ Disconnect, reconnect and revoke cancel pending and queued work with no later response or write');
  hosted.stop();
  await waitUntil(() => connections('host').length === 0);

  const now = Date.now();
  const record = { ...device, name: 'fixture', pairedAt: now - 5000, expiresAt: now + 1800, workspace: { root: 'private' } };
  writeFileSync(file, JSON.stringify({ hostId: host, devices: [record,
    { ...record, id: connectRandom(), expiresAt: now - 50 }, { ...record, id: connectRandom(), expiresAt: 'invalid' }] }));
  const boot = express();
  restarted = createHostedConnect({ ...options, app: boot });
  await restarted.start();
  await waitUntil(() => connections('host').length === 1);
  const expiring = await phone(host, device);
  await expiring.send(send);
  await waitUntil(() => !!paused);
  await waitUntil(() => paused.signal.aborted);
  paused.resolve();
  await delay(60);
  assert.equal(expiring.frames.length, 0);
  assert.equal(writes, 0);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).devices.length, 0);
  restarted.stop();
  let finish;
  let closed = false;
  const slow = createHostedConnect({ ...options, app: express(),
    openBridge: () => new Promise(resolve => { finish = resolve; }) });
  const opening = slow.start();
  slow.stop();
  finish({ ...bridge, close() { closed = true; } });
  await opening;
  assert.ok(closed);
  console.log('✓ Expiry during work and stop during startup discard old state');
} finally {
  paused?.resolve();
  hosted.stop();
  restarted?.stop();
  for (const socket of sockets.clients) socket.terminate();
  sockets.close();
  relay.close();
  admin.close();
  admin.closeAllConnections();
}
