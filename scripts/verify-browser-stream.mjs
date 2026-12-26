// Isolated data, real browser, loopback only. No external routes or system SSH service.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { writeFile, readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import express from 'express';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

process.env.CLAB_WEB_DIR = resolve('dist');
const { directory, headers: localHeaders, local, remote, admin, close } = await collaborationHost();
const root = '/api/remote/workspace/preview';
let hits = 0;
const other = createServer((_, res) => { hits++; res.end('blocked'); }).listen(0, '127.0.0.1');
await once(other, 'listening');
const outside = 'http://127.0.0.1:' + other.address().port;
const site = createServer((req, res) => {
  if (req.url === '/redirect') { res.writeHead(302, { Location: outside }); return res.end(); }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<title>' + (req.url === '/next' ? 'Next' : 'First') + '</title>' +
    '<body style="background:white" onclick="this.style.background=\'blue\';document.title=\'Clicked\'">' +
    '<img src="' + outside + '/blocked"><img src="/redirect"><input autofocus>' +
    '<script>new WebSocket("' + outside.replace('http:', 'ws:') + '/socket")</script></body>');
}).listen(0, '127.0.0.1');
await once(site, 'listening');
const port = site.address().port;
let browser;
try {
  assert.equal((await admin('', { enabled: true }, 'PUT')).status, 200);
  assert.equal((await fetch(remote + root + '/stream')).status, 401);
  const invitation = async previewPort => admin('/pair', { previewOnly: true, previewPort });
  const codeOf = url => new URLSearchParams(new URL(url).hash.slice(1)).get('pair');
  const pair = (url, client) => fetch(remote + '/api/remote/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: remote }, body: JSON.stringify({ code: codeOf(url), client })
  });
  await writeFile(join(directory, 'cdp.json'), JSON.stringify({ port: 18987 }));
  for (const p of [undefined, 22, 2222, 3389, 2375, 9222, 9229, 18987, Number(new URL(local).port), Number(new URL(remote).port), 65536, 3.5, '5000']) {
    assert.equal((await invitation(p)).status, 400, 'reserved or malformed port ' + p);
  }
  assert.equal((await admin('/pair', { workspace: true, previewOnly: true, previewPort: port })).status, 400);
  const normal = await pair((await (await admin('/pair', {})).json()).url);
  const cookie = normal.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(remote + root + '/stream', { headers: { cookie } })).status, 403);
  console.log('PASS unauthenticated, chat-only, missing, SSH, Clab, active CDP and malformed ports rejected');
  // Headless Windows has no hardware encoder in the isolated runner.
  browser = await chromium.launch({ executablePath: resolveChromePath(), args: ['--disable-gpu', '--disable-accelerated-video-encode'] });
  const owner = await browser.newPage({ extraHTTPHeaders: localHeaders });
  await owner.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route => route.fulfill({ json: { models: [] } }));
  await owner.goto(local + '/settings?section=collab');
  const settings = owner.locator('[data-remote-access-settings]');
  await settings.getByRole('checkbox', { name: /仅浏览器串流/ }).check();
  const create = settings.getByRole('button', { name: '生成配对链接' });
  assert.ok(await create.isDisabled());
  await settings.getByRole('spinbutton', { name: '开发服务端口' }).fill(String(port));
  const generated = owner.waitForResponse(local + '/api/remote-access/pair');
  await create.click();
  const link = await generated;
  const scope = link.request().postDataJSON();
  assert.equal(scope.workspace, false);
  assert.equal(scope.previewOnly, true);
  assert.equal(scope.sessionId, undefined);
  assert.equal(scope.previewPort, port);
  const { url } = await link.json();
  assert.equal((await pair(url, 'mobile')).status, 403);
  console.log('PASS settings generates a browser-only invitation without workspace or chat scope');
  const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
  page.setDefaultTimeout(16000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.getByRole('button', { name: '配对并打开浏览器' }).click();
  const open = page.getByRole('button', { name: /打开原主机端口/ });
  await open.waitFor();
  await owner.close();
  assert.equal((await pair(url)).status, 401);
  const device = (await (await admin('')).json()).devices.find(d => d.previewPort === port);
  assert.equal(device.expiresAt - device.pairedAt, 3600000);
  assert.equal(device.workspace, undefined);
  const request = (route, body, origin = remote) => page.request.fetch(remote + route, {
    method: body ? 'POST' : 'GET', headers: { Origin: origin }, data: body
  });
  const action = body => request(root + '/action', body);
  for (const route of ['/api/sessions', '/api/remote/workspace/files', '/api/remote/workspace/git/status',
    '/api/remote/workspace/terminal/events', '/api/remote-access', '/api/remote/review']) {
    assert.equal((await request(route)).status(), 403, route);
  }
  assert.equal((await request('/api/remote/workspace/terminal/start', {})).status(), 403);
  assert.equal((await request(root + '/action', { action: 'open' }, outside)).status(), 403);
  assert.equal((await request(root + '/stream', undefined, outside)).status(), 403);
  console.log('PASS one-use browser link, 1-hour scope, no chat, shell, files, review, management or cross-origin controls');
  const frames = page.getByRole('button', { name: '原主机网页画面' });
  const stream = page.waitForResponse(r => r.url().endsWith('/preview/stream'));
  await open.click();
  await frames.waitFor();
  const headers = (await stream).headers();
  assert.match(headers['content-type'], /text\/event-stream/);
  assert.match(headers['cache-control'], /no-store/);
  const img = frames.locator('img');
  const before = await img.getAttribute('src');
  assert.match(before, /^data:image\/jpeg;base64,/);
  await page.locator('[data-browser-record]').click();
  await page.getByRole('button', { name: '开始录制' }).click();
  await page.waitForTimeout(1750);
  await frames.click();
  await page.waitForFunction(old => document.querySelector('[aria-label="原主机网页画面"] img')?.src !== old, before);
  await page.locator('[data-browser-tab]').filter({ hasText: 'Clicked' }).waitFor();
  await page.waitForTimeout(1750);
  const download = page.waitForEvent('download');
  await page.locator('[data-browser-new]').click();
  await page.locator('[data-browser-tab]').nth(1).waitFor();
  const bytes = await readFile(await (await download).path());
  assert.equal(bytes.subarray(0, 4).toString('hex'), '1a45dfa3');
  assert.ok(bytes.length > 1000);
  const first = await page.locator('[data-browser-tab]').first().getAttribute('data-browser-tab');
  assert.equal((await action({ action: 'text', text: 'stale', tab: first })).status(), 409);
  const path = page.getByLabel('网页路径');
  await path.fill('/next');
  await page.getByRole('button', { name: '前往', exact: true }).click();
  await page.locator('[data-browser-tab]').filter({ hasText: 'Next' }).waitFor();
  await page.getByRole('button', { name: '后退' }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="网页路径"]').value === '/');
  await page.getByRole('button', { name: '前进' }).click();
  await page.locator('[data-browser-tab]').filter({ hasText: 'Next' }).waitFor();
  await page.locator('[data-browser-close-tab]').nth(1).click();
  await page.locator('[data-browser-tab][aria-pressed=true]').filter({ hasText: 'Clicked' }).waitFor();
  await frames.waitFor();
  assert.equal(await page.locator('[data-browser-tab]').count(), 1);
  console.log('PASS real SSE JPEG changes on input, tab navigation, stale action rejected, switch saved remote WebM');
  for (const path of [outside, '//127.0.0.1:22', 'file:///', 'data:text/plain,test', 'blob:http://127.0.0.1:' + port + '/demo']) {
    assert.equal((await action({ action: 'navigate', path })).status(), 400, path);
  }
  assert.equal((await action({ action: 'click', x: -1, y: 2 })).status(), 400);
  assert.equal((await action({ action: 'key', key: 'F12' })).status(), 400);
  assert.equal(hits, 0);
  assert.equal((await admin('/devices/' + device.id, undefined, 'DELETE')).status, 200);
  await frames.waitFor({ state: 'hidden', timeout: 4500 });
  assert.equal((await action({ action: 'open' })).status(), 401);
  assert.equal((await request(root + '/stream')).status(), 401);
  assert.deepEqual(errors, []);
  console.log('PASS other origin, redirect, socket, scheme and invalid controls blocked, live stream terminated on revoke');

  // Use the actual SSH browser bridge and substitute only the transport.
  // No connection leaves loopback. The bridge must preserve SSE and expiry.
  const { registerSshHosts } = await import('../server/ssh-hosts.ts');
  const app = express();
  app.use(express.json());
  const ssh = registerSshHosts(app, join(directory, 'fixture-hosts.json'), async () => ({
    port: Number(new URL(remote).port), close() { }, onClose() { },
  }));
  const manager = app.listen(0, '127.0.0.1');
  await once(manager, 'listening');
  const connect = async (path, body) => {
    const res = await fetch('http://127.0.0.1:' + manager.address().port + '/api/remote-access/ssh-hosts' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    assert.ok(res.ok);
    return res.json();
  };
  const now = Date.now;
  try {
    const profile = await connect('', { name: 'Loopback fixture', destination: 'fixture' });
    const bridge = await connect('/' + profile.id + '/connect', {});
    assert.equal((await invitation(Number(new URL(bridge.url).port))).status, 400);
    const ticket = await (await invitation(port)).json();
    await page.goto(bridge.url + new URL(ticket.url).hash);
    await page.getByRole('button', { name: '配对并打开浏览器' }).click();
    await open.click();
    await frames.waitFor();
    assert.equal(await page.evaluate(() => fetch('/api/sessions').then(r => r.status)), 403);
    Date.now = () => now() + 3601000;
    await frames.waitFor({ state: 'hidden', timeout: 4500 });
    assert.equal(await page.evaluate(root => fetch(root + '/frame').then(r => r.status), root), 401);
    assert.equal(hits, 0);
    console.log('PASS SSH bridge forwarded real frames, denied its own port and expired in-flight authorization');
  } finally {
    Date.now = now;
    ssh.close();
    manager.closeAllConnections();
    manager.close();
  }
} finally {
  await browser?.close();
  for (const server of [site, other]) { server.closeAllConnections(); server.close(); }
  await close();
}
