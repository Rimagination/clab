// node --import tsx scripts/verify-phone-recovery.mjs
// Isolated loopback host, real phone client and database, synthetic agent.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { WebSocketServer } from 'ws';
import { ConnectRoom } from '../connect/worker.mjs';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const localFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  assert.equal(new URL(url instanceof Request ? url.url : url).hostname, '127.0.0.1');
  return localFetch(url, options);
};
const root = await mkdtemp(join(tmpdir(), 'clab-phone-'));
const web = process.env.CLAB_WEB_DIR = join(root, 'web');
const assets = join(root, 'connect', 'dist');
await mkdir(web);
await mkdir(assets, { recursive: true });
await writeFile(join(web, 'index.html'), '<!doctype html><title>Pairing fixture</title>');
for (const file of ['index.html', 'style.css', 'manifest.webmanifest', 'clab-logo.svg']) {
  await copyFile(join('connect/public', file), join(assets, file));
}
await build({ entryPoints: ['connect/client.ts'], bundle: true, outfile: join(assets, 'client.js'),
  loader: { '.png': 'dataurl', '.svg': 'dataurl', '.webp': 'dataurl' }, target: 'es2022', format: 'esm' });

const { admin, db, calls, remote, close } = await collaborationHost();
const { createHostedConnect } = await import('../server/hosted-connect.ts');

async function hostedRecovery(page) {
  const servers = [], hosts = [];
  const listen = async app => {
    const server = createServer(app).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  };
  const origin = await listen(express().use(express.static(assets)));
  const sockets = new WebSocketServer({ server: servers[0] });
  sockets.on('connection', (socket, req) => {
    const [, , host, peer] = req.url.split('/');
    const connections = tag => [...sockets.clients].filter(s => s.host === host && (!tag || s.key === tag));
    const room = new ConnectRoom({ getWebSockets: connections });
    const generation = peer ? connections('host')[0]?.generation : randomUUID();
    Object.assign(socket, { host, generation, key: peer || 'host' });
    socket.deserializeAttachment = () => peer ? { peer, generation } : { host: true, generation };
    socket.on('message', data => room.webSocketMessage(socket, data.toString()));
    socket.on('close', () => room.webSocketClose(socket));
  });
  async function invite(title) {
    const app = express(), dataDirectory = join(root, title);
    await mkdir(dataDirectory);
    const session = { id: 'same-id', title, kind: 'direct', agent_id: 'codex', updated_at: new Date().toISOString() };
    const hosted = createHostedConnect({ app, origin, dataDirectory, hostKey: randomBytes(32).toString('hex'),
      sessions: () => [session], session: id => id === session.id ? session : undefined, messages: () => [],
      chatAgents: () => [{ id: 'codex', name: 'Codex' }],
      projectTask: id => ({ id, title: 'Report', projectName: title, run: { id: 'same-run', agentId: 'codex', status: 'review' } }),
      openBridge: async () => ({ request: async () => Response.json({ runs: [] }), close() {} }) });
    hosts.push(hosted);
    const endpoint = (await listen(app)) + '/api/remote-access/hosted';
    await hosted.start();
    for (let i = 0; !(await (await fetch(endpoint)).json()).online; ++i) { assert.ok(i < 50); await delay(50); }
    return new URL((await (await fetch(endpoint + '/pair', { method: 'POST' })).json()).url);
  }
  try {
    const first = await invite('Alpha'), second = await invite('Beta');
    const alpha = first.origin + first.search;
    await page.goto(first.href);
    await page.getByRole('button', { name: /Alpha/ }).click();
    await page.locator('#text').fill('host A');
    await page.reload();
    await page.locator('#text').waitFor();
    assert.equal(await page.locator('#text').inputValue(), 'host A');
    await page.locator('#back').click();
    await page.locator('#new-chat').click();
    await page.getByLabel('第一条消息').fill('new chat on Alpha');
    await page.reload();
    await page.locator('#new-chat').click();
    assert.equal(await page.getByLabel('第一条消息').inputValue(), 'new chat on Alpha');
    await page.locator('#close-sheet').click();
    await page.getByRole('button', { name: /Alpha/ }).click();
    await page.goto(second.href);
    await page.locator('#new-chat').click();
    assert.equal(await page.getByLabel('第一条消息').inputValue(), '');
    await page.locator('#close-sheet').click();
    await page.getByRole('button', { name: /Beta/ }).click();
    assert.equal(await page.locator('#text').inputValue(), '');
    await page.locator('#text').fill('host B');
    await page.goto(alpha);
    await page.locator('#text').waitFor();
    assert.equal(await page.locator('#text').inputValue(), 'host A');
    await page.goto(alpha + '&task=project');
    const accept = page.getByRole('button', { name: '确认验收' });
    const revise = page.getByRole('button', { name: '交回 Agent 处理' });
    assert.ok(await accept.isEnabled() && await revise.isDisabled());
    await page.getByLabel('补充要求').fill('redo figure 3');
    assert.ok(await accept.isDisabled() && await revise.isEnabled());
    await page.getByRole('button', { name: '刷新任务' }).click();
    await page.getByLabel('补充要求').waitFor();
    assert.equal(await page.getByLabel('补充要求').inputValue(), 'redo figure 3');
    await page.reload();
    await page.getByLabel('补充要求').waitFor();
    assert.equal(await page.getByLabel('补充要求').inputValue(), 'redo figure 3');
    assert.ok(await accept.isDisabled() && await revise.isEnabled());
    await page.getByLabel('补充要求').fill('');
    assert.ok(await accept.isEnabled() && await revise.isDisabled());
    await page.getByLabel('补充要求').fill('redo figure 3');
    await page.goto(second.origin + second.search + '&task=project');
    await page.getByLabel('补充要求').waitFor();
    assert.equal(await page.getByLabel('补充要求').inputValue(), '');
    console.log('PASS encrypted local Connect recovers original host, session and task note without crossing hosts');
  } finally {
    for (const host of hosts) host.stop();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
  }
}
let browser;
try {
  assert.ok((await admin('', { enabled: true }, 'PUT')).ok);
  browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true, args: ['--no-proxy-server'] });
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await context.route(/^https?:\/\//, route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  async function pair() {
    const { url } = await (await admin('/pair', {})).json();
    const code = new URLSearchParams(new URL(url).hash.substring(1)).get('pair');
    await page.goto(remote + '/remote');
    const ok = await page.evaluate(async code => (await fetch('/api/remote/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
    })).ok, code);
    assert.ok(ok);
    await page.goto(remote + '/remote?phone=1');
    await page.getByRole('button', { name: /Review sample/ }).click();
    await page.locator('#messages').getByText(/Before sharing/).waitFor();
  }
  const call = input => page.evaluate(async input => (await fetch('/api/remote/phone', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  })).json(), input);
  await pair();
  const text = page.locator('#text');
  const send = page.locator('#send');
  await text.fill('draft for this host');
  await page.locator('#back').click();
  await page.getByRole('button', { name: /Private project/ }).click();
  assert.equal(await text.inputValue(), '');
  await text.fill('other session');
  await page.locator('#back').click();
  await page.getByRole('button', { name: /Review sample/ }).click();
  assert.equal(await text.inputValue(), 'draft for this host');
  await page.locator('#upload').setInputFiles({ name: 'private.txt', mimeType: 'text/plain', buffer: Buffer.from('unique bytes') });
  await page.locator('#queued-files').getByText(/private.txt/).waitFor();
  await page.reload();
  await page.locator('#discard-files').waitFor();
  assert.equal(await text.inputValue(), 'draft for this host');
  assert.ok(await send.isDisabled());
  assert.ok(!await page.evaluate(() => /private\.txt|unique bytes/.test(JSON.stringify(sessionStorage))));
  await page.locator('#discard-files').click();
  console.log('PASS direct tab reload restores exact draft, isolates chats, blocks silent loss of attachments');

  const value = 'only execute once';
  let request;
  await page.route('**/api/remote/phone', async route => {
    const body = route.request().postDataJSON();
    if (request || body.action !== 'send') return route.continue();
    request = body;
    const response = await route.fetch();
    assert.ok(response.ok());
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await route.abort('failed');
  });
  await text.fill(value);
  await send.click();
  await page.locator('#receipt-check').waitFor();
  await page.locator('#host-dot.offline').waitFor({ state: 'attached' });
  assert.ok(await send.isDisabled());
  assert.equal(await text.inputValue(), value);
  await page.reload();
  await page.locator('#feedback').getByText('原主机已接收。').waitFor();
  assert.equal(await text.inputValue(), '');
  assert.equal(db.getMessage(request.messageId)?.content, value);
  assert.equal(calls.length, 1);
  assert.ok((await call(request)).accepted);
  assert.ok((await call({ ...request, text: 'different text' })).error);
  const receipt = { action: 'message-receipt', sessionId: request.sessionId, messageId: request.messageId };
  assert.equal((await call(receipt)).status, 'accepted');
  assert.ok((await call({ ...receipt, sessionId: 'isolated' })).error);
  assert.equal(calls.length, 1);
  console.log('PASS lost acknowledgement, read-only recovery, duplicate suppression and wrong-session rejection');

  await text.fill('old pairing only');
  await pair();
  assert.equal(await text.inputValue(), '');
  assert.ok(!await page.evaluate(() => JSON.stringify(sessionStorage).includes('old pairing only')));
  assert.ok((await call(request)).error);
  assert.ok((await call(receipt)).error);
  assert.equal(calls.length, 1);
  assert.deepEqual(errors, []);
  console.log('PASS replaced pairing cannot recover the previous draft or resubmit its message');
  const attempts = [];
  await page.route('**/api/remote/phone', async route => {
    const body = route.request().postDataJSON();
    if (body.action === 'send') {
      attempts.push(body.messageId);
      if (attempts.length === 1) return route.abort('failed');
    }
    return route.continue();
  });
  await text.fill('manual retry only');
  await send.click();
  await page.locator('#feedback').getByText(/尚未确认是否送达/).waitFor();
  assert.ok(await send.isDisabled());
  await page.locator('#receipt-check').click();
  await page.getByRole('button', { name: '我已核对，保留草稿' }).click();
  assert.equal(calls.length, 1);
  assert.equal(await text.inputValue(), 'manual retry only');
  await send.click();
  await page.locator('#feedback').getByText('原主机已接收。').waitFor();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0]);
  assert.equal(db.getMessage(attempts[0])?.content, 'manual retry only');
  console.log('PASS missing receipt requires explicit confirmation, preserves text and retries with original message ID');
  await hostedRecovery(page);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await close();
  await rm(root, { recursive: true, force: true });
}
