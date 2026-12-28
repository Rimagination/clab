// CLAB_WEB_DIR=<Vite output> node --import tsx scripts/verify-mobile-review.mjs
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import express from 'express';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { ConnectRoom } from '../connect/worker.mjs';
import { SDK_PERMISSION_OPTIONS } from '../shared/permissions.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'clab-mobile-')));
const web = resolve(process.env.CLAB_WEB_DIR || 'dist');
const localFetch = globalThis.fetch;
globalThis.fetch = (resource, init) => {
  const url = new URL(resource instanceof Request ? resource.url : resource);
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    return Promise.reject(new Error('Mobile test only allows loopback requests'));
  }
  return localFetch(resource, init);
};
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const remotePort = probe.address().port;
const remote = 'http://127.0.0.1:' + remotePort;
await new Promise(resolve => probe.close(resolve));
register('./lib/remote-chat-port.mjs', import.meta.url, {
  data: { url: new URL('../shared/remote-chat.ts', import.meta.url).href, port: remotePort },
});
Object.assign(process.env, { CLAB_DATA_DIR: root, CLAB_EXT_HOME: root, CLAB_HOST: '127.0.0.1',
  CLAB_LOCAL_TOKEN: 'isolated-mobile-token', PORT: '0', CLAB_AUTO_REFLECT: '0' });
const { app } = await import('../server/index.ts');
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { mobileReview } = await import('../server/mobile-review.ts');
const { createRemoteChat } = await import('../server/remote-chat.ts');
const { createHostedConnect } = await import('../server/hosted-connect.ts');
const { setAssistantControlHost } = await import('../server/assistant-control.ts');
const { connectProjectTask, connectProjectAttention } = await import('../server/project-task-runs.ts');
const { recordPendingPermissionMeta } = await import('../server/agents/permissionMeta.ts');
const { runHub } = await import('../server/run-hub.ts');
const { askCaller } = await import('../server/assistant/messaging.ts');
const { setDelegationLink } = await import('../server/assistant/session-links.ts');
const { ensureAssistantSession } = await import('../server/assistant-session.ts');
const { captureAssistantDecision, listAssistantAttention } = await import('../server/assistant-attention.ts');
const sql = db.default;
const original = ensureAssistantSession();
const seed = (id, title) => db.createSession({ ...original, id, title, kind: 'direct', cwd: root, agent_id: 'codex', model: '' });
const taskSession = seed('task-session', '执行会话');
const caller = seed('caller', '上级');
const child = seed('child', '下级');
const failed = seed('failed', '测试中断');
const retried = seed('retry', '测试重试');
const actions = [];
registry.resolvePermissionAnywhere = (id, decision) => { actions.push({ id, decision }); return 'codex'; };
const codex = registry.get('codex');
const agent = { ...codex, status: { ...codex.status, availability: 'ready' } };
registry.get = id => id === agent.id ? agent : undefined;
registry.list = () => [agent];
registry.prewarm = registry.ensureProbedInBackground = () => {};
registry.needsProbe = () => false;
const prompts = [];
registry.stream = async function* (_agent, ctx) {
  prompts.push(ctx.prompt);
  yield { type: 'text', content: '重试成功' };
  yield { type: 'done' };
};
const failure = (s, id) => {
  db.createMessage({ id: randomUUID(), session_id: s.id, role: 'user', content: '复核断言', model: null, created_at: new Date().toISOString(), tool_calls: null });
  db.markRunStarted(id, s.id, 'codex');
  db.markRunFinished(id, 'failed');
};
failure(failed, 'run-1');
failure(retried, 'run-2');
setDelegationLink(child.id, caller.id, null);
runHub.create('active');
runHub.publish({ runId: 'active', type: 'run_start', seq: 1, sessionId: caller.id, agentId: 'codex', messageId: 'answer' });
const approve = requestId => recordPendingPermissionMeta({ requestId, sessionId: caller.id, agentId: 'codex', toolName: 'Read',
  at: Date.now(), inputSummary: 'report.txt', options: SDK_PERMISSION_OPTIONS });
approve('approval-1');

const project = db.getOrCreateProject(root, '手机项目');
const task = db.createProjectTask(project.id, '待验收报告');
const makeRun = id => {
  sql.prepare("INSERT INTO project_task_runs(id,task_id,agent_id,session_id,workspace,run_id,status,result,started_at) VALUES (?,?,'codex',?,?,?,'review',?,?)")
    .run(id, task.id, taskSession.id, root, id, '已经验证报告', Date.now());
  sql.prepare("INSERT INTO turn_file_reviews(session_id,round_id,root,status) VALUES (?,?,?,'ready')").run(taskSession.id, id, root);
  sql.prepare("INSERT INTO turn_file_changes(id,session_id,round_id,path,before_text,after_text) VALUES (?,?,?,'src/report.txt','old','private-change')")
    .run(randomUUID(), taskSession.id, id);
};
makeRun('project-1');

const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
};
const local = express();
local.use(express.json());
const pageHtml = readFileSync(join(web, 'index.html'), 'utf8').replace('<head>', '<head><script>window.__CLAB_REMOTE_CHAT__=true</script>');
const delivered = [];
const gate = createRemoteChat({ app: local, mobileReview, configPath: join(root, 'pair.json'), remotePort,
  nativeProviders: { ios: async (target, live) => {
    assert.ok(live());
    delivered.push(target);
    return 'sent';
  } },
  getSession: db.getSession, hasActiveRun: id => runHub.activeRuns().some(run => run.sessionId === id),
  webReady: () => true, render: res => res.type('html').send(pageHtml), localToken: process.env.CLAB_LOCAL_TOKEN });

// Local-only relay uses the production message router. Pairing and encryption run unmodified.
const buildResult = await build({ entryPoints: ['connect/client.ts'], bundle: true, write: false,
  loader: { '.png': 'dataurl', '.svg': 'dataurl', '.webp': 'dataurl' }, target: 'es2022', format: 'esm' });
const assets = express();
assets.get('/client.js', (_req,res) => res.type('js').send(buildResult.outputFiles[0].text));
assets.use(express.static('connect/public'));
const relay = createServer(assets);
const origin = await listen(relay);
const sockets = new WebSocketServer({ server: relay });
sockets.on('connection', (socket, req) => {
  const peer = req.url.split('/')[3];
  socket.hostId = req.url.split('/')[2];
  socket.generation = peer
    ? [...sockets.clients].find(s => s.hostId === socket.hostId && s.key === 'host')?.generation : randomUUID();
  const room = new ConnectRoom({ getWebSockets: tag => [...sockets.clients].filter(s =>
    s.hostId === socket.hostId && (!tag || s.key === tag)) });
  socket.key = peer || 'host';
  socket.deserializeAttachment = () => peer ? { peer, generation: socket.generation } : { host: true, generation: socket.generation };
  socket.on('message', data => room.webSocketMessage(socket, data.toString()));
  socket.on('close', () => room.webSocketClose(socket));
});
const hosted = createHostedConnect({ app: local, origin, mobileReview, dataDirectory: root, hostKey: randomBytes(32).toString('hex'),
  openBridge: gate.openHostedBridge, sessions: db.getSessionsWithMessageCounts, session: db.getSession,
  messages: db.getMessagesBySession, projectTask: connectProjectTask, projectAttention: connectProjectAttention,
  isRunning: id => runHub.activeRuns().some(run => run.sessionId === id) });
const second = express();
const other = createHostedConnect({ app: second, origin, dataDirectory: mkdtempSync(join(root, 'other-')),
  hostKey: randomBytes(32).toString('hex'), openBridge: gate.openHostedBridge,
  sessions: () => [], session: () => undefined, messages: () => [] });
const server2 = createServer(second);
const base2 = await listen(server2);
local.use(app);
const server = createServer(local);
const base = await listen(server);
setAssistantControlHost(server.address().port, '127.0.0.1');
const admin = async (path, method = 'GET', body) => {
  const r = await fetch(base + '/api/remote-access' + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok(r.ok, path + ' ' + r.status);
  return r.json();
};
let browser;
let page;
let failedRun = false;
try {
  await admin('', 'PUT', { enabled: true });
  assert.equal((await fetch(remote + '/api/remote/review')).status, 401);
  const answer = askCaller({ fromSessionId: child.id, question: '选择哪项？', waitSeconds: 45 });
  browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true, args: ['--no-proxy-server'] });
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  page = await context.newPage();
  await page.context().route(/^https?:\/\//, route => {
    const host = new URL(route.request().url()).hostname;
    return host === '127.0.0.1' || host === 'localhost' ? route.continue() : route.abort();
  });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => console.error(error.message));
  const button = name => page.getByRole('button', { name, exact: true });
  const pair = async body => {
    const invite = await admin('/pair', 'POST', body);
    await page.goto(invite.url);
    await button('配对并打开会话').click();
    await page.locator('[data-open-remote-inbox]').waitFor();
  };
  await pair({});
  const api = (path, data) => page.evaluate(async ({ path, data }) => {
    const r = await fetch(path, data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {});
    return { status: r.status, data: await r.json().catch(() => null) };
  }, { path, data });
  const endpoint = '/api/remote/review';
  const item = (await api(endpoint)).data;
  const question = item.work.find(it => it.kind === 'question');
  const ignore = { action: 'ignore-notice', sessionId: child.id, id: question.id };
  assert.equal(mobileReview.updateNotice({ ...ignore, sessionId: caller.id }), false);
  assert.equal(mobileReview.updateNotice(ignore), true);
  assert.ok(!mobileReview.work().some(row => row.id === question.id));
  const key = JSON.stringify(['question', '', child.id, question.id]);
  assert.ok(mobileReview.noticeHistory().some(row => row.key === key && row.ignored));
  assert.equal(mobileReview.updateNotice({action:'delete-notices', keys:[key, 'unseen']}), false);
  assert.equal(mobileReview.updateNotice({action:'restore-notice', keys:[key]}), true);
  assert.ok(mobileReview.work().some(row => row.id === question.id));
  assert.equal((await api(endpoint, { action: 'answer-question', sessionId: caller.id, id: question.id, text: 'wrong' })).status, 409);
  assert.equal((await api(endpoint, { action: 'answer-permission', sessionId: caller.id, requestId: 'approval-1', optionId: 'allow_always' })).status, 409);
  assert.equal((await api('/api/permission-response', { requestId: 'approval-1', behavior: 'allow', persistAgent: true })).status, 403);
  assert.equal((await api(endpoint, { action: 'proxy', path: '/api/workbench/inbox' })).status, 409);
  assert.equal((await api('/api/workbench/inbox')).status, 404);
  assert.equal((await api(endpoint, { action: 'project-task-accept', taskId: task.id, runId: 'stale' })).status, 409);
  assert.equal((await api(endpoint, { action: 'review-failure', sessionId: child.id, id: 'run-1' })).status, 409);
  const taskPath = endpoint + '/tasks/' + task.id;
  const summary = (await api(taskPath)).data;
  assert.equal(summary.changes[0].path, 'src/report.txt');
  assert.ok(!JSON.stringify(summary).includes('private-change'));
  console.log('✓ 未配对、错误问题与会话、永久授权、任意转发、过期回合均被拒，普通配对未收到文件正文');
  await page.locator('[data-open-remote-inbox]').click();
  const modal = page.locator('[data-remote-inbox]');
  await modal.getByText('选择哪项？').waitFor();
  await button('仅允许这次').click();
  await button('仅允许这次').waitFor({ state: 'hidden' });
  assert.equal(actions[0].decision.behavior, 'allow');
  await modal.getByRole('textbox', { name: '答复' }).fill('第二项');
  approve('desktop-resolved');
  await button('仅允许这次').waitFor({ timeout: 5000 });
  const answeredAt = Date.now();
  const otherDevice = await fetch(base + '/api/permission-response', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-clab-token': process.env.CLAB_LOCAL_TOKEN },
    body: JSON.stringify({ requestId: 'desktop-resolved', behavior: 'deny' }) });
  assert.equal(otherDevice.status, 200);
  await button('仅允许这次').waitFor({ state: 'hidden', timeout: 2000 });
  const syncMs = Date.now() - answeredAt;
  assert.ok(syncMs <= 2000, '手机端审批状态更新超过 2 秒');
  assert.equal(await modal.getByRole('textbox', { name: '答复' }).inputValue(), '第二项');
  console.log('✓ 桌面处理后手机前台自动移除审批，保留其他草稿，耗时', syncMs, 'ms');
  await button('答复成员').click();
  await modal.getByText('选择哪项？').waitFor({ state: 'hidden' });
  assert.match((await answer).answer, /第二项/);
  const failureCard = modal.locator('article').filter({ hasText: '测试中断' });
  await failureCard.getByText('标记已处理').click();
  await failureCard.waitFor({ state: 'hidden' });
  await button('重试本轮').click();
  await button('重试本轮').waitFor({ state: 'hidden' });
  for (let i = 0; i < 50 && !prompts.length; i++) await delay(100);
  assert.ok(prompts.some(p => p.includes('复核断言')));
  await button('查看原任务').click();
  await modal.getByText(/src\/report.txt/).waitFor();
  await button('确认验收').click();
  await modal.getByText(/已验收/).waitFor();
  assert.equal(connectProjectTask(task.id).run.status, 'accepted');
  db.updateSession(original.id, { agent_id: 'codex', model: '' });
  const decision = randomUUID();
  db.createMessage({ id: decision, session_id: original.id, role: 'assistant', content: '确认格式？',
    model: null, created_at: new Date().toISOString(), tool_calls: null });
  captureAssistantDecision(decision, '<!-- clab-attention: {"question":"确认格式？","reason":"准备输出","options":["PDF"]} -->');
  const answerDecision = { action: 'answer-attention', sessionId: original.id, decisionId: decision, text: 'PDF' };
  assert.equal((await api(endpoint, answerDecision)).status, 200);
  for (let i = 0; i < 50 && !listAssistantAttention()[0]?.decision.answer; i++) await delay(100);
  assert.equal(listAssistantAttention()[0]?.decision.answer?.text, 'PDF');
  assert.equal((await api(endpoint, answerDecision)).status, 409);
  console.log('✓ 主控决策答复已入原会话，同一决策不能重复答复');
  console.log('✓ RemoteChat 单次审批、答复成员、按轮处理失败、重试、查看变更及真实验收');

  const target = { platform: 'ios', binding: 'b'.repeat(32), token: 'a'.repeat(64) };
  assert.equal((await api(endpoint + '/push', target)).status, 403, 'browser cannot subscribe a native device');
  const invite = await admin('/pair', 'POST', {});
  const code = new URLSearchParams(new URL(invite.url).hash.slice(1)).get('pair');
  const direct = (path, body, cookie) => fetch(remote + '/api/remote/' + path, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: remote, ...(cookie && { cookie }) },
  });
  const registration = await direct('pair', { name: 'native test', code, client: 'mobile' });
  assert.equal(registration.status, 200);
  const cookie = registration.headers.get('set-cookie').split(';')[0];
  const register = body => direct('review/push', body, cookie);
  assert.equal((await register({ ...target, token: 'bad' })).status, 400);
  assert.equal((await register({ ...target, platform: 'android' })).status, 503);
  assert.equal((await register(target)).status, 200);
  assert.ok(!JSON.stringify(await admin('')).includes(target.token));
  approve('race');
  for (let i = 0; !delivered.length && i < 35; i++) await delay(100);
  assert.deepEqual(delivered, [target]);
  assert.equal((await register({ action: 'unsubscribe', binding: 'c'.repeat(32) })).status, 409);
  assert.equal((await register({ action: 'unsubscribe', binding: target.binding })).status, 200);
  const permission = (await api(endpoint)).data.permissions.find(p => p.requestId === 'race');
  const allow = permission.options.find(o => o.kind === 'allow_once');
  const desktop = () => fetch(base + '/api/permission-response', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-clab-token': process.env.CLAB_LOCAL_TOKEN },
    body: JSON.stringify({ requestId: 'race', behavior: 'allow', optionId: allow.id }) });
  const mobile = () => direct('review', { action: 'answer-permission', requestId: 'race',
    sessionId: caller.id, optionId: allow.id }, cookie);
  const responses = (await Promise.all([desktop(), mobile(), desktop()])).map(r => r.status);
  assert.equal(responses.filter(s => s === 200).length, 1, JSON.stringify(responses));
  assert.ok(responses.every(s => [200, 404, 409].includes(s)), JSON.stringify(responses));
  assert.equal(actions.filter(item => item.id === 'race').length, 1);
  const changes = await fetch(base + '/api/workbench/approval-changes', {
    headers: { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN } });
  assert.ok((await changes.json()).closed.includes('race'));
  assert.equal((await mobile()).status, 409);
  await direct('logout', {}, cookie);
  assert.equal((await register(target)).status, 401);
  console.log('✓ 原生配对专属注册、通知投递、解除绑定、跨端同时审批仅生效一次及撤销');
  await pair({ workspace: true, sessionId: caller.id });
  assert.equal((await api(taskPath)).data.changes[0].diff, undefined);
  await pair({ workspace: true, sessionId: taskSession.id });
  assert.match((await api(taskPath)).data.changes[0].diff, /private-change/);
  const device = (await admin('')).devices.at(-1);
  await admin('/devices/' + device.id, 'DELETE');
  assert.equal((await api(endpoint)).status, 401);
  console.log('✓ 工作区授权严格绑定执行会话，撤销后设备访问失效');

  makeRun('project-2');
  approve('approval-2');
  failure(failed, 'run-3');
  await hosted.start();
  for (let i = 0; !(await admin('/hosted')).online; i++) { assert.ok(i < 20); await delay(100); }
  const firstUrl = (await admin('/hosted/pair', 'POST', {})).url;
  await page.goto(firstUrl);
  await page.locator('#attention').waitFor();
  assert.equal(new URL(page.url()).hash, '');
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.locator('#host-dot.offline').waitFor({ state: 'attached' });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('#host-dot:not(.offline)').waitFor({ state: 'attached' });
  assert.equal((await admin('/hosted')).devices.length, 1);
  console.log('✓ 手机模拟断网和恢复后复用原设备，地址栏无配对密钥');
  await page.locator('#attention').click();
  await button('拒绝').click();
  await button('拒绝').waitFor({ state: 'hidden' });
  assert.equal(actions.at(-1).decision.behavior, 'deny');
  await button('标记已处理').click();
  await button('标记已处理').waitFor({ state: 'hidden' });
  await button('查看原任务').click();
  await page.getByText(/src\/report.txt/).waitFor();
  await button('确认验收').click();
  await page.getByText(/已验收/).waitFor();
  assert.equal(connectProjectTask(task.id).run.status, 'accepted');
  console.log('✓ Connect 加密配对、拒绝审批、处理新失败、查看变更和验收');
  await other.start();
  const otherAdmin = base2 + '/api/remote-access/hosted';
  for (let i = 0; !(await (await fetch(otherAdmin)).json()).online; i++) { assert.ok(i < 30); await delay(100); }
  const invite2 = (await (await fetch(otherAdmin + '/pair', { method: 'POST' })).json()).url;
  await page.goto(invite2.split('#')[0]);
  await page.locator('#welcome-copy').waitFor();
  assert.equal((await (await fetch(otherAdmin)).json()).devices.length, 0);
  await page.goto(invite2);
  await button('连接与设备').click();
  const firstId = new URL(firstUrl).searchParams.get('host');
  await button('主机 ' + firstId.slice(-8)).click();
  await page.waitForURL(origin + '/?host=' + firstId);
  await page.locator('#attention').waitFor();
  console.log('✓ 第二台主机不会继承原有授权，独立扫码后可切回第一台');
  const privateTab = await page.context().newPage();
  privateTab.setDefaultTimeout(8000);
  await privateTab.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
  });
  const privateInvite = (await (await fetch(otherAdmin + '/pair', { method: 'POST' })).json()).url;
  await privateTab.goto(privateInvite);
  await privateTab.getByRole('button', { name: '连接与设备', exact: true }).click();
  await privateTab.getByText(/关闭网页后需重新扫码/).waitFor();
  assert.equal(new URL(privateTab.url()).hash, '');
  await privateTab.close();
  console.log('✓ 存储不可用时本页仍能配对，明确提示关闭页面后需重新扫码');
} catch (error) {
  failedRun = true;
  console.error(String(error.stack ?? error).replace(/#pair=[^\s"']+|[a-f0-9]{64}/gi, '[redacted]'));
} finally {
  await browser?.close();
  hosted.stop();
  other.stop();
  gate.stop();
  server.close();
  server2.close();
  relay.close();
  await delay(200);
  process.exit(failedRun ? 1 : 0);
}
