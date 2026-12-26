// Two independent workspaces behind simulated SSH forwards, plus the local desktop.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { verifyOrganizer } from './lib/organizer-ui.mjs';

const parent = realpathSync(tmpdir());
const peer = ['alpha', 'beta'].includes(process.argv[2]) ? process.argv[2] : undefined;
const root = peer ? process.argv[3] : mkdtempSync(join(parent, 'clab-fleet-'));
const name = peer || 'desktop';
const cwd = join(root, name);
mkdirSync(cwd);
const token = randomUUID();
Object.assign(process.env, { CLAB_DATA_DIR: join(cwd, 'data'), CLAB_EXT_HOME: cwd,
  CLAB_HOST: '127.0.0.1', CLAB_LOCAL_TOKEN: token, CLAB_AUTO_REFLECT: '0',
  CLAB_WEB_DIR: resolve(process.env.CLAB_TEST_WEB_DIR || 'dist') });

const { app } = await import('../server/index.ts');
const db = await import('../server/db.ts');
const { memDb } = await import('../server/memstore/store.ts');
const { libraryDb } = await import('../server/library/store.ts');
const { setAssistantControlHost } = await import('../server/assistant-control.ts');
const { registry } = await import('../server/agents/registry.ts');
const { registerSshHosts } = await import('../server/ssh-hosts.ts');
const { registerFleetRoutes } = await import('../server/fleet.ts');
const { registerSessionOrganizer } = await import('../server/session-organizer.ts');
const { registerSessionTransferRoutes } = await import('../server/session-transfer.ts');
const { runHub } = await import('../server/run-hub.ts');
const { recordPendingPermissionMeta } = await import('../server/agents/permissionMeta.ts');
const { setDelegationLink } = await import('../server/assistant/session-links.ts');
const { askCaller } = await import('../server/assistant/messaging.ts');

const available = registry.list().filter(agent => agent.id === 'codex')
  .map(a => ({ ...a, status: { ...a.status, availability: 'ready', installed: true } }));
assert.equal(available.length, 1);
registry.list = () => available;
registry.get = id => available.find(a => a.id === id);
registry.needsProbe = () => false;
registry.probeAll = async () => available;
registry.prewarm = registry.ensureProbedInBackground = () => {};
const calls = [];
registry.stream = async function* (id, options) {
  calls.push({ id, cwd: options.cwd, message: options.prompt, sessionId: options.sessionId });
  yield { type: 'text', content: name + ' acknowledged task' };
  yield { type: 'done' };
};
const now = new Date().toISOString();
for (const id of ['same', 'member', 'caller', 'archive', 'collection']) {
  db.createSession({ id, title: name + ' ' + id, agent_id: 'codex', kind: 'direct', cwd, model: '',
    sdk_session_id: 'private-session-' + name, system_prompt: 'do-not-copy', created_at: now, updated_at: now });
}
db.createMessage({ id: 'proof', session_id: 'same', role: 'user', content: name + ' history', created_at: now });
db.setSessionArchived('archive', true);
db.markRunStarted('shared-run', 'same', 'codex');
db.markRunFinished('shared-run', 'failed');

async function start(router) {
  const server = router.listen(0, '127.0.0.1');
  await once(server, 'listening');
  setAssistantControlHost(server.address().port, '127.0.0.1');
  return server;
}
if (peer) {
  const decisions = [];
  let reply;
  registry.resolvePermissionAnywhere = (id, decision) => { decisions.push({ id, decision }); return 'codex'; };
  for (const id of ['member', 'caller']) {
    runHub.create(id);
    runHub.publish({ type: 'run_start', runId: id, seq: 1, sessionId: id, agentId: 'codex' });
  }
  const approval = { requestId: 'same-permission', toolName: 'Read',
    options: [{ id: 'once', kind: 'allow_once', label: '允许' }, { id: 'forever', kind: 'allow_always', label: '永久允许' }] };
  recordPendingPermissionMeta({ ...approval, sessionId: 'member', agentId: 'codex', at: Date.now() });
  runHub.publish({ ...approval, type: 'permission_request', runId: 'member', seq: 2, input: { path: 'permit-' + peer } });
  setDelegationLink('member', 'caller', null);
  void askCaller({ fromSessionId: 'member', question: '选择分支 ' + peer, waitSeconds: 180 }).then(result => { reply = result.answer; });
  const router = express();
  router.get('/audit', (_req, res) => res.json({ decisions, reply, calls }));
  router.use(app);
  const server = await start(router);
  process.send({ port: server.address().port, token });
  process.on('disconnect', () => { server.close(); process.exit(0); });
} else {
  const links = {};
  const children = [];
  let server, browser, manager;
  try {
    for (const name of ['alpha', 'beta']) {
      const child = fork(fileURLToPath(import.meta.url), [name, root], { windowsHide: true });
      children.push(child);
      const [link] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error('Peer exited'); })]);
      links[name] = link;
    }
    const router = express();
    router.use(express.json());
    router.use('/api', (req, res, next) => req.header('x-clab-token') === token ? next() : res.sendStatus(401));
    let started;
    const pending = new Promise(resolve => { started = resolve; });
    const tunnel = managed => async (profile, signal) => {
      if (profile.name === 'pending-fixture') {
        started(signal);
        await once(signal, 'abort', { signal: AbortSignal.timeout(10000) });
        throw new Error('Cancelled');
      }
      const link = links[profile.name];
      return { port: link.port, close() {}, onClose() {}, managed: managed ? link : undefined };
    };
    manager = registerSshHosts(router, join(cwd, 'hosts.json'), tunnel(false), tunnel(true));
    registerFleetRoutes(router, manager.fleet);
    registerSessionOrganizer(router, manager.fleet);
    registerSessionTransferRoutes(router, manager.fleet);
    router.use(app);
    server = await start(router);
    const base = 'http://127.0.0.1:' + server.address().port;
    const headers = { 'x-clab-token': token, 'Content-Type': 'application/json' };
    const call = async (route, body, status = 200) => {
      const response = await fetch(base + '/api/' + route, { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) });
      const output = await response.text();
      assert.equal(response.status, status, route + ' ' + output.slice(0, 320));
      return response.headers.get('content-type')?.includes('application/json') ? JSON.parse(output) : output;
    };
    const audit = name => fetch('http://127.0.0.1:' + links[name].port + '/audit').then(r => r.json());
    const ssh = 'remote-access/ssh-hosts';
    const connect = async (name, mode) => {
      const { id } = await call(ssh, { name, destination: name }, 201);
      return call(ssh + '/' + id + '/connect', { mode });
    };
    const chat = await connect('alpha', 'chat');
    assert.deepEqual((await call('fleet/hosts')).hosts, []);
    await call('fleet/hosts/' + chat.id, undefined, 502);
    await call(ssh + '/' + chat.id + '/disconnect', {}, 204);
    const a = await call(ssh + '/' + chat.id + '/connect', { mode: 'workspace' });
    const b = await connect('beta', 'workspace');
    const alpha = 'fleet/hosts/' + a.id;
    const beta = 'fleet/hosts/' + b.id;
    const roster = await call('fleet/hosts');
    assert.equal(roster.hosts.length, 2);
    assert.ok(!JSON.stringify(roster).includes(links.alpha.token));
    const snapshot = await call(alpha);
    assert.equal(snapshot.sessions.find(s => s.id === 'same').title, 'alpha same');
    assert.equal((await call(beta)).sessions.find(s => s.id === 'same').title, 'beta same');
    assert.doesNotMatch(JSON.stringify(snapshot), /do-not-copy|private-session|alpha history/);
    assert.deepEqual(snapshot.agents.map(a => a.id), ['codex']);
    assert.equal((await fetch('http://127.0.0.1:' + links.alpha.port + '/api/fleet/peer/snapshot')).status, 401);
    await assert.rejects(manager.fleet.request(a.id, '/api/agents'));
    await call(alpha + '/questions', { id: '../agents' }, 404);
    const issue = async (target, status = 200) => call(ssh + '/' + a.id + '/open', { url: a.url, ...target }, status);
    const viaBridge = (address, path, options = {}) => new Promise((resolve, reject) => {
      const link = new URL(address);
      const req = request({ hostname: '127.0.0.1', port: link.port, path, method: options.method || 'GET',
        headers: { host: link.host, origin: link.origin, ...options.headers } }, res => {
        let body = '';
        res.on('data', data => { body += data; });
        res.on('end', () => resolve({ body, status: res.statusCode, headers: res.headers }));
      });
      req.on('error', reject); req.end();
    });
    const redeem = (url, destination = a, origin = new URL(destination.url).origin) =>
      viaBridge(destination.url, '/clab-ssh/redeem', { method: 'POST', headers: { origin, 'x-clab-ticket': new URL(url).hash.slice(1) } });
    assert.match(a.url, /^http:\/\/clab-[a-f0-9]{24}\.localhost:\d+\/clab-ssh\/open$/);
    await issue({ url: b.url }, 409);
    await issue({ sessionId: '../other' }, 400);
    await issue({ sessionId: '..' }, 400);
    await issue({ sessionId: 'same', agentId: 'codex' }, 400);
    const { url: ticket } = await issue({ sessionId: 'same' });
    assert.equal((await viaBridge(a.url, '/projects')).status, 403);
    const landing = await viaBridge(a.url, '/clab-ssh/open');
    assert.equal(landing.headers['cache-control'], 'no-store');
    assert.equal(landing.headers['set-cookie'], undefined);
    assert.ok(!JSON.stringify(await call('fleet/hosts')).includes(new URL(ticket).hash.slice(1)));
    assert.equal((await redeem(ticket, b)).status, 403);
    assert.equal((await redeem(ticket, a, 'https://example.invalid')).status, 403);
    const pair = await Promise.all([redeem(ticket), redeem(ticket)]);
    assert.deepEqual(pair.map(x => x.status).sort(), [200, 403]);
    const valid = pair.find(r => r.status === 200);
    assert.equal(JSON.parse(valid.body).target, '/chat/same');
    assert.match(valid.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
    const cookie = valid.headers['set-cookie'][0].split(';')[0];
    assert.equal((await viaBridge(a.url, '/api/fleet/peer/snapshot', { headers: { cookie } })).status, 200);
    assert.equal((await viaBridge(b.url, '/api/fleet/peer/snapshot', { headers: { cookie } })).status, 403);
    assert.equal((await redeem(ticket)).status, 403);
    assert.equal(JSON.parse((await redeem((await issue({ agentId: 'codex' })).url)).body).target, '/contacts?agent=codex');
    const expired = await issue({});
    const now = Date.now;
    try {
      Date.now = () => now() + 31000;
      assert.equal((await redeem(expired.url)).status, 403);
    } finally { Date.now = now; }
    console.log('PASS single-use tickets, expiry, redaction, host, origin and cookie isolation');
    console.log('PASS independent authenticated peers, collisions, chat-only exclusion, restricted transport and deep links');

    const task = { id: randomUUID(), agentId: 'codex', cwd: join(root, 'alpha'), message: 'alpha-only job' };
    await call(alpha + '/dispatch', { ...task, agentId: 'fake' }, 409);
    await call(alpha + '/dispatch', { ...task, cwd: 'relative' }, 400);
    const receipt = await call(alpha + '/dispatch', task);
    assert.equal(receipt.started, true, JSON.stringify(receipt));
    assert.equal((await call(alpha + '/dispatch', task)).sessionId, receipt.sessionId);
    await call(alpha + '/dispatch', { ...task, message: 'changed' }, 409);
    for (let n = 0; n < 50 && !(await audit('alpha')).calls.length; n++) await wait(40);
    const sent = (await audit('alpha')).calls;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].cwd, task.cwd);
    assert.equal(sent[0].sessionId, receipt.sessionId);
    assert.match(sent[0].message, /alpha-only job/);
    assert.equal((await audit('beta')).calls.length + calls.length, 0);
    const permission = snapshot.approvals[0];
    assert.equal(permission.options.length, 1);
    const answer = { sessionId: 'member', requestId: permission.requestId, timestamp: permission.timestamp,
      optionId: 'once', kind: 'allow_once' };
    await call(alpha + '/approve', { ...answer, sessionId: 'caller' }, 409);
    await call(alpha + '/approve', { ...answer, optionId: 'forever', kind: 'allow_always' }, 409);
    await call(alpha + '/approve', { ...answer, timestamp: 1 }, 409);
    await call(alpha + '/approve', answer);
    await call(alpha + '/approve', answer, 409);
    assert.equal((await audit('alpha')).decisions[0].decision.behavior, 'allow');
    assert.equal((await audit('beta')).decisions.length, 0);
    console.log('PASS dispatch, duplicate delivery, destination directory and one-time approval validation');

    const preview = await call('session-transfer/preview', { sourceHostId: a.id, targetHostId: b.id,
      sessionId: 'same', withWorkspace: false });
    const moved = await call('session-transfer/confirm', { token: preview.token });
    assert.equal(moved.hostId, b.id);
    assert.ok((await call(beta)).sessions.some(s => s.id === moved.sessionId && s.title.includes('alpha')));
    assert.ok((await call(alpha)).sessions.some(s => s.id === 'same'));
    console.log('PASS conversation transfer through two forwards, destination receipt and source retained');
    if (!process.argv.includes('--api-only') && !process.env.CLAB_FLEET_API_ONLY) {
      browser = await chromium.launch({ executablePath: resolveChromePath() });
      const page = await browser.newPage({ extraHTTPHeaders: { 'x-clab-token': token }, viewport: { width: 1280, height: 780 } });
      const errors = [];
      page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
      page.setDefaultTimeout(10000);
      await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route => route.fulfill({ json: { models: [] } }));
      await page.goto(base + '/chat/same');
      await page.locator('[data-conversation-item="same"]').waitFor();
      const remoteSession = page.locator('[data-fleet-host="' + b.id + '"] [data-fleet-session="same"]');
      await remoteSession.waitFor();
      await verifyOrganizer(page, base, a.id, b.id, call);
      await remoteSession.waitFor();
      const [remotePage] = await Promise.all([page.context().waitForEvent('page', { timeout: 10000 }),
        remoteSession.getByRole('button', { name: /beta same/ }).click()]);
      await remotePage.waitForURL(new URL('/chat/same', b.url).href, { timeout: 10000 });
      assert.equal(await remotePage.evaluate(() => document.cookie), '');
      await remotePage.close();
      console.log('PASS browser opened the selected remote conversation without retaining a ticket in its URL');
      assert.equal(await page.locator('[data-chat-more-menu]').getByText('迁移会话').count(), 0);
      await page.locator('t-chat-sender textarea').fill('/transfer');
      await page.locator('[data-composer-actions]').getByRole('option').filter({ hasText: '/transfer' }).click();
      const transfer = page.locator('[data-session-transfer]');
      const destination = transfer.getByRole('combobox', { name: '目标机器' });
      await destination.click();
      await page.getByRole('option', { name: 'alpha', exact: true }).click();
      await transfer.getByRole('button', { name: '预览迁移' }).click();
      await transfer.getByRole('button', { name: '确认迁移' }).click();
      await transfer.getByRole('button', { name: '打开新会话' }).waitFor();
      assert.ok((await call(alpha)).sessions.some(s => s.id !== 'same' && s.title.includes('desktop same')));
      await page.keyboard.press('Escape');
      await transfer.waitFor({ state: 'hidden' });
      await remoteSession.getByRole('button', { name: '迁移' }).click();
      assert.equal(await destination.getAttribute('data-value'), 'local');
      await transfer.getByRole('button', { name: '预览迁移' }).click();
      await transfer.getByRole('button', { name: '确认迁移' }).click();
      await transfer.getByRole('button', { name: '打开新会话' }).click();
      await page.waitForURL(url => url.pathname.startsWith('/chat/') && url.pathname !== '/chat/same');
      const copy = db.getSession(page.url().split('/').at(-1));
      assert.equal(copy.sdk_session_id, null);
      assert.equal(db.getMessagesBySession(copy.id)[0].content, 'beta history');
      assert.equal(db.getMessagesBySession('same')[0].content, 'desktop history');
      console.log('PASS browser transfer preview, confirmation, new local chat and separate histories');
      const filter = page.locator('[data-fleet-filter] [role=combobox]');
      await filter.click();
      await page.getByRole('option', { name: 'beta', exact: true }).click();
      await page.locator('[data-fleet-host="' + b.id + '"] [data-fleet-session="same"]').waitFor();
      assert.equal(await page.locator('[data-conversation-item="same"]').count(), 0);
      assert.equal(await page.locator('[data-fleet-host="' + a.id + '"]').count(), 0);
      const search = page.locator('[data-conversation-panel] header input').first();
      await search.fill('no matches possible');
      await page.locator('[data-fleet-session="same"]').waitFor({ state: 'hidden' });
      await page.goto(base + '/contacts');
      await page.locator('[data-fleet-contacts="' + b.id + '"]').getByRole('button', { name: '派发任务' }).first().click();
      const modal = page.locator('[data-fleet-dispatch]');
      await page.setViewportSize({ width: 430, height: 650 });
      const machine = modal.locator('[role=combobox]').first();
      assert.equal(await machine.getAttribute('data-value'), b.id);
      await machine.click();
      const option = page.getByRole('option', { name: 'alpha', exact: true });
      const box = await option.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 431 && box.y > 0 && box.y + box.height <= 650);
      await page.keyboard.press('Escape');
      await modal.locator('input').fill(join(root, 'beta'));
      await modal.locator('textarea').fill('beta-only job');
      await modal.getByRole('button', { name: '加入队列', exact: true }).waitFor();
      await modal.getByRole('button', { name: '派发队列', exact: true }).click();
      await modal.locator('[data-fleet-queue]').waitFor();
      await modal.getByRole('button', { name: '返回', exact: true }).click();
      assert.equal(await modal.locator('textarea').inputValue(), 'beta-only job');
      // Lose the response after delivery. A receipt lookup must be read-only,
      // and even an explicit retry of this intent must reuse the original chat.
      await page.route('**/api/fleet/dispatch', async route => {
        await route.fetch();
        await route.abort('failed');
      }, { times: 1 });
      await modal.getByRole('button', { name: '确认派发' }).click();
      const recovery = modal.locator('[data-fleet-recovery]');
      await recovery.getByRole('button', { name: '核对回执' }).click();
      await recovery.getByRole('button', { name: '打开目标会话' }).waitFor();
      await recovery.getByRole('button', { name: '移除提醒', exact: true }).click();
      await recovery.getByRole('button', { name: '确认移除提醒' }).click();
      await recovery.waitFor({ state: 'hidden' });
      await modal.getByRole('button', { name: '确认派发' }).click();
      await modal.getByRole('button', { name: '打开会话' }).waitFor();
      for (let n = 0; n < 50 && !(await audit('beta')).calls.length; n++) await wait(40);
      assert.equal((await audit('beta')).calls.length, 1);
      await page.goto(base + '/attention');
      const row = (host, kind) => page.locator('[data-inbox-host="' + host.id + '"][data-inbox-kind="' + kind + '"]');
      await row(b, 'approval').locator('[data-inbox-toggle]').click();
      await row(b, 'approval').locator('[data-permission-option="once"]').click();
      await row(b, 'approval').waitFor({ state: 'hidden' });
      await row(b, 'question').locator('[data-inbox-toggle]').click();
      await row(b, 'question').locator('textarea').fill('beta confirmation');
      await row(b, 'question').getByRole('button', { name: '回复成员' }).click();
      await row(b, 'question').waitFor({ state: 'hidden' });
      await row(a, 'question').waitFor();
      assert.equal((await audit('beta')).reply, '【用户在 Clab 待办中的答复】\nbeta confirmation');
      assert.equal((await audit('alpha')).reply, undefined);
      await row(b, 'failed').locator('[data-inbox-toggle]').click();
      await row(b, 'failed').getByRole('button', { name: '标为已处理' }).click();
      await row(b, 'failed').waitFor({ state: 'hidden' });
      await row(a, 'failed').waitFor();
      assert.equal((await call('workbench/inbox')).items[0].resolved, false);
      assert.deepEqual(errors, []);
      console.log('PASS browser list, filtering, contacts, narrow menu, dispatch, approval, reply and failure isolation');
      await call(ssh, { name: 'pending-fixture', destination: 'fixture.invalid' }, 201);
      await page.setViewportSize({ width: 1130, height: 800 });
      // The adjacent A2A history tab would open its own process-lifetime SQLite file on Windows.
      await page.route(/\/api\/a2a\/(tasks|outgoing)\?/, route => route.fulfill({ json: { tasks: [] } }));
      await page.goto(base + '/settings?section=collab');
      await page.locator('[data-ssh-hosts-summary]').click();
      const rowPending = page.locator('li').filter({ hasText: 'pending-fixture' }).last();
      const connectButton = rowPending.getByRole('button', { name: '连接', exact: true });
      await connectButton.click();
      const abort = await Promise.race([pending, wait(8000).then(() => { throw new Error('Connect did not start'); })]);
      await rowPending.getByRole('button', { name: '取消连接' }).click();
      await connectButton.waitFor();
      assert.equal(abort.aborted, true);
      assert.equal((await call(ssh)).hosts.find(h => h.name === 'pending-fixture').connecting, false);
      assert.equal((await call('fleet/hosts')).hosts.length, 2);
      assert.deepEqual(errors, []);
      console.log('PASS cancelling a pending SSH connection in Settings leaves existing workspaces online');
    }
    await call(ssh + '/' + a.id + '/disconnect', {}, 204);
    await call(alpha + '/dispatch', { ...task, id: randomUUID() }, 502);
    assert.equal((await call(beta)).sessions.some(s => s.id === 'same'), true);
    assert.equal(calls.length, 0);
    console.log('PASS disconnected workspace never falls back to another machine');
  } catch (error) {
    console.error(error);
    const page = browser?.contexts()[0]?.pages()[0];
    if (page && !page.isClosed() && process.env.CLAB_ORGANIZER_SHOTS)
      await page.screenshot({ path: join(process.env.CLAB_ORGANIZER_SHOTS, 'failure.png') }).catch(() => {});
    if (page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(0, 800));
    throw error;
  } finally {
    await browser?.close();
    manager?.close();
    server?.closeAllConnections(); server?.close();
    for (const child of children) if (child.connected) {
      const done = once(child, 'exit');
      child.disconnect();
      await done;
    }
    libraryDb().close(); memDb().close(); db.default.close();
    if (dirname(root) === parent && root.startsWith(join(parent, 'clab-fleet-'))) {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  process.exit(0);
}

