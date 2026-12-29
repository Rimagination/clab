import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { chromium } from 'playwright-core';
import { createRemoteChat } from '../server/remote-chat.ts';
import { createHostedConnect } from '../server/hosted-connect.ts';
import { resolveChromePath } from './lib/chrome.mjs';
import { connectRandom } from '../shared/connect-wire.ts';
import { recordPendingPermissionMeta, takePendingPermissionMeta } from '../server/agents/permissionMeta.ts';
import { SDK_PERMISSION_OPTIONS } from '../shared/permissions.ts';
import { chatLocalFile } from '../shared/chat-media.ts';

const worker = process.env.CLAB_CONNECT_TEST_ORIGIN ?? 'http://127.0.0.1:8789';
const hostKey = 'ab'.repeat(32);
const dataDirectory = mkdtempSync(join(tmpdir(), 'clab-connect-verify-'));
const app = express();
app.use(express.json());
const title = 'Research fixture';
const body = 'Research report ciphertext fixture';
const updated_at = new Date().toISOString();
const session = { id: 'research-fixture', title, kind: 'group', orchestration: 'research', updated_at, agent_ids: '["codex","gemini"]', cwd: join(dataDirectory, 'Research') };
const idle = { id: 'idle-fixture', title: 'Check citations', kind: 'direct', agent_id: 'codex', updated_at };
const png = readFileSync(new URL('../build/icon-512.png', import.meta.url));
const profileFile = 'c'.repeat(40) + '.png';
const initialNickname = '资料同步测试用户';
const nextNickname = '已更新的昵称';
let userProfile = { nickname: initialNickname, avatar: 'panda', avatarImage: '/api/avatars/' + profileFile };
const avatarDirectory = join(dataDirectory, 'avatars');
mkdirSync(avatarDirectory);
writeFileSync(join(avatarDirectory, profileFile), png);
const video = readFileSync(new URL('../website/assets/product-team.mp4', import.meta.url));
const report = 'Attached report bytes from the original host.\n'.repeat(4600);
const hiddenName = '.unshared.png';
mkdirSync(session.cwd, { recursive: true });
writeFileSync(join(session.cwd, 'crab.png'), png);
writeFileSync(join(session.cwd, 'report.txt'), report);
writeFileSync(join(session.cwd, 'demo.mp4'), video);
writeFileSync(join(session.cwd, hiddenName), png);
writeFileSync(join(dataDirectory, 'outside.png'), png);
const audio = Buffer.alloc(44 + 8000);
audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28);
audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(8000, 40);
writeFileSync(join(session.cwd, 'voice.wav'), audio);
const imageSource = chatLocalFile(join(session.cwd, 'crab.png'));
const messages = [{ id: 'user-1', role: 'user', content: '请检查引用、样本和原始数据。', created_at: updated_at },
  { id: 'msg-1', session_id: session.id, role: 'assistant', author_agent_id: 'codex', created_at: updated_at, duration_ms: 1500, tokens: 127,
    blocks: JSON.stringify([{ type: 'artifact', uri: 'voice.wav' }, { type: 'artifact', uri: 'demo.mp4' }]),
    content: body + '\n\n**已核对原文**，复核时可用 `source.txt`。\n\n| 来源 | 结果 | 期效 | 备注 |\n| --- | --- | --- | --- |\n| Sources | 一致 | 30 天 | 已复核 |\n\n<script type="text/plain">fixture-hidden</script>' +
      '\n\n[打开画好的螃蟹](<' + imageSource + '>) · [查看报告](report.txt)\n\n' +
      '[越界](../outside.png) · [隐藏文件](' + hiddenName + ')' }];
const history = Array.from({ length: 24 }, (_, i) => ({
  id: 'history-' + i, role: 'user', content: '历史消息 ' + i, created_at: updated_at,
}));
const followUps = [];
const sent = [];
const createdChats = new Map();
const newChatRequests = [];
const changes = [{ label: '找图', before: 'Gemini', after: 'Codex' }];
let proposal = { id: 'assignment-a', changes };
const decisions = [];
let active = true;
let startsBeforeSend = false;
const projectTask = { id: 'project-fixture-task', title: '审查项目交付', projectId: 'lab', projectName: '文献复核',
  run: { id: 'project-execution', status: 'failed', progress: null, agentId: 'codex', sessionId: idle.id, fileCount: 1, result: null, error: '第一次执行失败' } };
let projectFollowUp;
const questionReplies = [];
const questions = [
  { sessionId: session.id, sessionTitle: title, taskId: 'task-a', decision: { id: 'choice-a', question: '保留哪个来源？',
    reason: '两份资料有冲突。', options: ['保留原文'], requestedAt: updated_at } },
  { sessionId: session.id, sessionTitle: title, taskId: 'chapter-4', chapterId: 'chapter-4',
    decision: { id: 'choice-b', question: '采用哪版图？', reason: '需要你挑一张。', options: ['采用新版'], requestedAt: updated_at } },
];
recordPendingPermissionMeta({
  requestId: 'permission-mobile', sessionId: session.id, agentId: 'codex', toolName: 'Read', at: Date.now(),
  inputSummary: 'draft.md', options: SDK_PERMISSION_OPTIONS,
});
const getSession = id => createdChats.get(id)?.session ?? [session, idle].find(item => item.id === id);
const remote = createRemoteChat({
  app, webReady: () => true, render: response => response.send('unused'),
  getSession, hasActiveRun: id => id === session.id && active, configPath: join(dataDirectory, 'loopback.json'),
});
const hosted = createHostedConnect({
  app, origin: worker, hostKey, dataDirectory,
  openBridge: remote.openHostedBridge, sessions: () => [session, idle, ...[...createdChats.values()].map(chat => chat.session)].filter(row => !row.archived_at),
  session: getSession,
  messages: id => createdChats.get(id)?.messages ?? (id === session.id ? messages : history),
  chatAgents: () => [{ id: 'codex', name: 'Codex' }, { id: 'workbuddy', name: 'WorkBuddy' }],
  project: () => ({ id: 'lab', name: '文献复核' }),
  attention: () => questions,
  projectTask: id => id === projectTask.id ? projectTask : undefined,
  projectAttention: () => projectTask.run.status === 'accepted' ? [] : [projectTask.id],
});
app.post('/api/tasks/:id/run', (req, res) => {
  assert.equal(req.params.id, projectTask.id);
  assert.equal(req.body.expectedRunId, projectTask.run.id);
  projectFollowUp = req.body.note;
  projectTask.run = { ...projectTask.run, id: 'project-retry', status: 'review', result: '修订内容已提交', error: null };
  res.status(202).json({});
});
app.post('/api/tasks/:id/runs/:runId/accept', (req, res) => {
  assert.equal(req.params.id, projectTask.id);
  assert.equal(req.params.runId, 'project-retry');
  projectTask.run.status = 'accepted';
  res.json({});
});
app.get('/api/runs/active', (_req, res) => res.json({ researchSessionIds: active ? [session.id] : [] }));
app.get('/api/user-profile', (_req, res) => res.json(userProfile));
app.patch('/api/sessions/:id', (req, res) => {
  const row = getSession(req.params.id);
  if (!row) return res.sendStatus(404);
  const { title: revisedTitle, pinned } = req.body;
  if (typeof revisedTitle === 'string') row.title = revisedTitle;
  if (typeof pinned === 'boolean') row.pinned = Number(pinned);
  res.json({ success: true });
});
app.patch('/api/sessions/:id/archive', (req, res) => {
  const row = getSession(req.params.id);
  if (!row) return res.sendStatus(404);
  assert.deepEqual(req.body, { archived: true });
  row.archived_at = new Date().toISOString();
  res.json({ archivedAt: row.archived_at });
});
app.delete('/api/sessions/:id', (req, res) => {
  res.json({ success: createdChats.delete(req.params.id) });
});
app.get('/api/research/:id', (_req, res) => res.json({ active, task: { goal: 'Check fixture results' }, items: active ? followUps : [], proposal }));
app.post('/api/research/:id/assignments/:proposalId/:decision', (req, res) => {
  if (req.params.id !== session.id || req.params.proposalId !== proposal?.id) return res.sendStatus(409);
  decisions.push(req.params.decision);
  proposal = null;
  res.json({ proposal });
});
app.post('/api/research/:id/follow-up', (req, res) => { followUps.push(req.body); res.status(201).json({}); });
app.post(['/api/research/:id/task/:taskId/decision/:decisionId', '/api/research/:id/book/:taskId/decision/:decisionId'], (req, res) => {
  const item = questions.find(item => item.sessionId === req.params.id && item.decision.id === req.params.decisionId);
  if (!item || item.decision.answer || item.taskId !== req.params.taskId) return res.sendStatus(409);
  questionReplies.push(req.body.text);
  item.decision.answer = { text: req.body.text, at: updated_at };
  res.status(202).json({});
});
app.post('/api/permission-response', (req, res) => {
  assert.equal(req.body.requestId, 'permission-mobile');
  assert.equal(req.body.behavior, 'allow');
  assert.equal(req.body.optionId, 'allow_once');
  takePendingPermissionMeta(req.body.requestId);
  res.json({ success: true });
});
app.post('/api/group-chat', (req, res) => {
  if (startsBeforeSend) {
    startsBeforeSend = false;
    active = true;
    return res.status(409).json({ error: '该群正在处理任务，请稍候再发。' });
  }
  sent.push(req.body);
  res.type('text/event-stream').send('data: {}\n\n');
});
app.post('/api/chat', (req, res) => {
  const { sessionId, agentId, message } = req.body;
  assert.deepEqual(req.body, { sessionId, agentId, message, clientMessageId: sessionId });
  newChatRequests.push(req.body);
  if (newChatRequests.length === 1) return res.status(503).json({ error: '主机忙，请重试。' });
  createdChats.set(sessionId, {
    session: { id: sessionId, title: message, kind: 'direct', agent_id: agentId, updated_at },
    messages: [{ id: sessionId, role: 'user', content: message, created_at: updated_at }],
  });
  // The first message can be persisted even if the response is lost.
  res.status(503).json({ error: '送达回执中断。' });
});

const server = await new Promise(resolve => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/remote-access/hosted';
const request = async (path, options) => {
  const response = await fetch(endpoint + path, options);
  assert.equal(response.status, 200);
  return response.json();
};

let browser;
try {
  assert.equal((await fetch(worker + '/health')).status, 200);
  const bridge = await remote.openHostedBridge();
  try {
    const fixtureDevice = { id: 'menu-verifier' };
    const sessionPath = '/api/sessions/' + session.id;
    assert.equal((await bridge.request(fixtureDevice, sessionPath, { model: 'not-a-menu-field' }, 'PATCH')).status, 400);
    assert.equal((await bridge.request(fixtureDevice, sessionPath, undefined, 'DELETE')).status, 409);
  } finally {
    bridge.close();
  }
  await hosted.start();
  for (let attempt = 0; !(await request('')).online; attempt++) {
    assert.ok(attempt < 40, 'host should connect');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal((await fetch(endpoint, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const invite = await request('/pair', { method: 'POST' });
  const invitationSecret = new URLSearchParams(new URL(invite.url).hash.slice(1)).get('key');
  const frames = [];
  browser = await chromium.launch({ executablePath: resolveChromePath(), args: ['--no-proxy-server'] });
  const blocked = await browser.newPage();
  await blocked.addInitScript(() => {
    window.WebSocket = class { constructor() { throw new DOMException('Blocked by browser', 'SecurityError'); } };
  });
  await blocked.goto(invite.url);
  await blocked.locator('#welcome-copy').filter({ hasText: '当前浏览器阻止了配对连接，请用系统浏览器打开配对链接。' }).waitFor();
  await blocked.getByRole('button', { name: '重试连接' }).waitFor();
  await blocked.close();

  const stalled = await browser.newPage();
  await stalled.addInitScript(() => {
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback, ms, ...args) => schedule(callback, ms === 18_000 ? 100 : ms, ...args);
    window.WebSocket = class extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      close() { this.dispatchEvent(new Event('close')); }
    };
    Object.defineProperty(crypto.subtle, 'importKey', { value: () => new Promise(() => {}) });
  });
  await stalled.goto(invite.url);
  await stalled.locator('#welcome-copy').filter({ hasText: '配对未完成。请在电脑上的 Clab 生成新二维码后再扫码。' }).waitFor();
  await stalled.getByRole('button', { name: '重试连接' }).waitFor();
  await stalled.close();

  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  page.on('websocket', socket => {
    socket.on('framesent', frame => frames.push(String(frame.payload)));
    socket.on('framereceived', frame => frames.push(String(frame.payload)));
  });
  page.setDefaultTimeout(9000);
  await page.goto(invite.url);
  await page.getByRole('heading', { name: '正在执行' }).waitFor({ timeout: 12000 });
  await page.getByRole('heading', { name: '文献复核' }).waitFor();
  const screenshot = process.env.CLAB_CONNECT_SCREENSHOTS;
  if (screenshot) {
    mkdirSync(screenshot, { recursive: true });
    await page.screenshot({ path: join(screenshot, 'sessions.png') });
  }
  await page.getByRole('button', { name: '会话分组方式' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '按日期' }).click();
  await page.getByRole('heading', { name: '今天' }).waitFor();
  await page.getByRole('button', { name: '搜索会话' }).click();
  await page.getByRole('searchbox').fill('check citations');
  await page.getByRole('button', { name: /Check citations/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: new RegExp(title) }).count(), 0);
  await page.getByRole('button', { name: '搜索会话' }).click();
  assert.equal(new URL(page.url()).hash, '');
  const paired = await request('');
  assert.equal(paired.lastPairing.id, invite.id);
  assert.equal(paired.devices.length, 1);
  assert.ok(!JSON.stringify(paired).includes('secret'));
  const nav = page.getByRole('navigation', { name: '手机工作区' });
  await nav.getByRole('button',{name:'任务'}).click();
  await page.locator('#desk').getByText('报告与交付物').waitFor();
  await nav.getByRole('button',{name:'我的'}).click();
  await page.getByText('查看或切换主机').waitFor();
  await nav.getByRole('button',{name:'需要我'}).click();
  await page.locator('#desk').getByRole('button',{ name:'查看原任务' }).click();
  const taskSheet = page.getByRole('dialog', { name: '项目任务' });
  await taskSheet.getByText('第一次执行失败').waitFor();
  await taskSheet.getByRole('textbox', { name: '补充要求' }).fill('补充验收材料');
  await taskSheet.getByRole('button', { name: '接着执行' }).click();
  await taskSheet.getByText('修订内容已提交').waitFor();
  assert.equal(projectFollowUp, '补充验收材料');
  const deepLink = new URL(page.url());
  deepLink.searchParams.set('task', projectTask.id);
  await page.goto(deepLink.href);
  await taskSheet.getByText('修订内容已提交').waitFor();
  await taskSheet.getByRole('button', { name: '确认验收' }).click();
  await taskSheet.getByText(/已验收/).waitFor();
  await taskSheet.getByRole('button', { name: '关闭', exact: true }).click();
  await nav.getByRole('button',{name:'需要我'}).click();
  const inbox = page.locator('#desk');
  await inbox.getByText('保留哪个来源？').waitFor();
  await inbox.getByText('采用哪版图？').waitFor();
  assert.ok(!await inbox.getByText(/研究问答|书稿决策|始终允许/).count());
  await inbox.getByRole('button', { name: '仅允许这次' }).click();
  await inbox.getByRole('button', { name: '仅允许这次' }).waitFor({ state: 'hidden' });
  for (const [question, answer] of [['保留哪个来源？', '保留原文'], ['采用哪版图？', '采用新版']]) {
    const card = inbox.locator('article').filter({ hasText: question });
    await card.getByRole('button', { name: answer }).click();
    await card.getByRole('button', { name: '答复并继续' }).click();
    await card.waitFor({ state: 'hidden' });
  }
  assert.deepEqual(questionReplies, ['保留原文', '采用新版']);
  await inbox.getByText('没有待处理事项。').waitFor();
  await nav.getByRole('button',{name:'会话'}).click();
  assert.equal((await fetch(worker + '/sw.js')).status, 200);
  assert.equal((await (await fetch(worker + '/manifest.webmanifest')).json()).display, 'standalone');
  await page.getByRole('button', { name: new RegExp(title) }).click();
  await page.getByText(body).waitFor();
  await page.locator('#text').fill('尚未发送的研究要求');
  await page.getByRole('button',{name:'返回会话'}).click();
  await page.getByRole('button',{name:new RegExp(title)}).click();
  await page.getByText(body).waitFor();
  assert.equal(await page.locator('#text').inputValue(),'尚未发送的研究要求');
  await page.locator('#text').fill('');
  const threadToolbar = page.locator('#thread-bar');
  const threadTools = page.getByRole('button', { name: '会话功能', exact: true });
  const threadMenu = page.getByRole('group', { name: '会话功能', exact: true });
  const slimToolbar = await threadToolbar.boundingBox();
  // The 44px touch target has 8px padding above and below.
  assert.equal(slimToolbar.height, 60);
  assert.ok((await threadTools.boundingBox()).height >= 44);
  await threadTools.click();
  assert.equal(await threadMenu.getByRole('button', { name: '删除', exact: true }).isDisabled(), true);
  assert.equal(await threadMenu.getByRole('button', { name: '归档', exact: true }).isDisabled(), true);
  assert.equal(await threadMenu.getByRole('link', { name: '问题反馈', exact: true }).getAttribute('href'), 'https://github.com/Rimagination/clab/issues');
  await page.keyboard.press('Escape');
  await threadMenu.waitFor({ state: 'hidden' });
  assert.equal(await threadTools.getAttribute('aria-expanded'), 'false');
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '需要我', exact: true }).click();
  await page.getByRole('dialog', { name: '需要我' }).getByRole('button', { name: '关闭', exact: true }).click();
  const sender = page.locator('[data-message-id="user-1"]');
  await sender.getByText(initialNickname, { exact: true }).waitFor();
  const uploadedAvatar = sender.locator('[data-user-avatar-image]');
  await uploadedAvatar.waitFor();
  await uploadedAvatar.evaluate(image => image.decode());
  assert.ok(await uploadedAvatar.evaluate(image => image.src.startsWith('blob:') && image.naturalWidth > 0));
  userProfile = { nickname: nextNickname, avatar: 'panda', avatarImage: '' };
  await sender.getByText(nextNickname, { exact: true }).waitFor();
  await uploadedAvatar.waitFor({ state: 'detached' });
  const presetAvatar = sender.locator('.message-user-avatar img');
  await presetAvatar.evaluate(image => image.decode());
  const panda = readFileSync(new URL('../src/assets/user-avatars/panda.webp', import.meta.url));
  assert.equal(await presetAvatar.getAttribute('src'), 'data:image/webp;base64,' + panda.toString('base64'));
  await page.getByRole('button', { name: '查看会话位置' }).click();
  await page.getByRole('dialog').getByText(session.cwd, { exact: true }).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
  assert.equal(await page.locator('.message-body strong').textContent(), '已核对原文');
  assert.equal(await page.locator('.message-body pre, .message-body code').count(), 1);
  assert.equal(await page.locator('.table-scroll table').count(), 1);
  assert.equal(await page.locator('.message-body script').count(), 0);
  const inlineCrab = page.getByRole('button', { name: '打开 crab.png', exact: true });
  await inlineCrab.locator('img').waitFor();
  await page.waitForFunction(() => document.querySelector('.chat-attachment img')?.naturalWidth > 0);
  assert.equal(await page.getByRole('button', { name: /outside\.png|\.unshared\.png/ }).count(), 0);
  await page.getByRole('button', { name: '打开画好的螃蟹', exact: true }).click();
  const mediaSheet = page.getByRole('dialog');
  await mediaSheet.getByRole('img', { name: 'crab.png' }).waitFor();
  const [imageDownload] = await Promise.all([
    page.waitForEvent('download'), mediaSheet.getByRole('link', { name: '下载', exact: true }).click(),
  ]);
  assert.equal(imageDownload.suggestedFilename(), 'crab.png');
  assert.deepEqual(readFileSync(await imageDownload.path()), png);
  await mediaSheet.getByRole('button', { name: '关闭', exact: true }).click();
  await mediaSheet.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '查看报告', exact: true }).click();
  await mediaSheet.locator('pre').waitFor();
  assert.equal(await mediaSheet.locator('pre').textContent(), report);
  await mediaSheet.getByRole('button', { name: '关闭', exact: true }).click();
  await mediaSheet.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '打开 voice.wav', exact: true }).click();
  await mediaSheet.locator('audio[controls]').waitFor();
  await page.waitForFunction(() => document.querySelector('audio')?.duration === 0.5);
  const [audioDownload] = await Promise.all([
    page.waitForEvent('download'), mediaSheet.getByRole('link', { name: '下载', exact: true }).click(),
  ]);
  assert.deepEqual(readFileSync(await audioDownload.path()), audio);
  await mediaSheet.getByRole('button', { name: '关闭', exact: true }).click();
  await mediaSheet.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '打开 demo.mp4', exact: true }).click();
  await mediaSheet.locator('video[controls][playsinline]').waitFor();
  await page.waitForFunction(() => (document.querySelector('video')?.duration ?? 0) > 0);
  await mediaSheet.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByText('1.5 秒，127 Token', { exact: false }).waitFor();
  if (screenshot) await page.screenshot({ path: join(screenshot, 'conversation.png') });
  const preview = page.getByRole('region', { name: '待确认的分工' });
  await preview.getByText('Gemini → Codex').waitFor();
  await preview.getByRole('button', { name: '设为本群默认' }).click();
  await preview.waitFor({ state: 'hidden' });
  proposal = { id: 'assignment-b', changes };
  await preview.getByRole('button', { name: '取消变更' }).click();
  await preview.waitFor({ state: 'hidden' });
  assert.deepEqual(decisions, ['accept', 'dismiss']);
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '研究详情' }).click();
  await page.getByRole('dialog').getByText('Check fixture results').waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
  await page.getByRole('textbox').fill('Queue another check');
  assert.equal(await page.locator('#choose-mode').count(), 0);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByText('已加入研究队列。').waitFor();
  assert.equal(sent.length, 0);
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '研究详情' }).click();
  await page.getByRole('dialog', { name: '研究详情' }).getByRole('button', { name: '纠正方向' }).click();
  const correction = page.getByRole('dialog', { name: '纠正方向' });
  await correction.getByRole('textbox', { name: '新的研究方向' }).fill('Correct the scope');
  await correction.getByRole('button', { name: '提交纠正方向' }).click();
  await page.getByText('已提交方向修正。').waitFor();
  assert.deepEqual(followUps.map(item => item.mode), ['queue', 'steer']);
  active = false;
  await page.locator('#queue-status').waitFor({ state: 'hidden', timeout: 7500 });
  await page.getByRole('textbox').fill('Continue this conversation');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByText('原主机已接收。').waitFor();
  assert.equal(sent[0].sessionId, session.id);
  assert.equal(sent[0].message, 'Continue this conversation');
  startsBeforeSend = true;
  await page.getByRole('textbox').fill('Queue if the host starts work first');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByText('已加入研究队列。').waitFor();
  assert.equal(sent.length, 1);
  assert.deepEqual(followUps[2], { mode: 'queue', text: 'Queue if the host starts work first' });
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const composer = await page.locator('#composer-dock').boundingBox();
  assert.ok(composer && composer.y + composer.height <= 641);
  await page.getByRole('button', { name: '返回会话' }).click();
  await page.getByRole('button', { name: /Check citations/ }).click();
  await page.getByText('历史消息 23', { exact: true }).waitFor();
  assert.equal(await page.getByText('历史消息 0', { exact: true }).count(), 0);
  await page.locator('#scroll').evaluate(node => { node.scrollTop = 0; });
  await page.getByText('历史消息 0', { exact: true }).waitFor();
  assert.ok(await page.locator('#scroll').evaluate(node => node.scrollTop > 60), 'loading history keeps the visible message anchored');
  await threadTools.click();
  assert.ok(await threadMenu.evaluate(menu => menu.getBoundingClientRect().right <= innerWidth));
  await threadMenu.getByRole('button', { name: '重命名', exact: true }).click();
  const rename = page.getByRole('dialog', { name: '重命名会话' });
  await rename.getByRole('textbox', { name: '会话名称' }).fill('移动会话改名');
  await rename.getByRole('button', { name: '保存名称' }).click();
  await threadToolbar.getByRole('heading', { name: '移动会话改名' }).waitFor();
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '置顶', exact: true }).click();
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '取消置顶', exact: true }).waitFor();
  assert.equal(idle.pinned, 1);
  await page.getByRole('button', { name: '返回会话' }).click();
  await page.getByRole('heading', { name: '置顶', exact: true }).waitFor();
  await page.getByRole('button', { name: /移动会话改名/ }).click();
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '归档', exact: true }).click();
  await page.getByRole('region', { name: '会话', exact: true }).waitFor();
  assert.ok(idle.archived_at);
  assert.equal(await page.getByRole('button', { name: /移动会话改名/ }).count(), 0);
  await page.evaluate(() => {
    const url = new URL(location.href);
    url.searchParams.delete('task');
    window.history.replaceState(null, '', url);
  });
  await page.reload();
  await page.getByRole('button', { name: new RegExp(title) }).waitFor();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const newChat = page.getByRole('dialog', { name: '新建会话' });
  const firstMessage = '手机新建的会话';
  await newChat.getByLabel('Agent', { exact: true }).selectOption('workbuddy');
  await newChat.getByLabel('第一条消息').fill(firstMessage);
  await newChat.getByRole('button', { name: '发送', exact: true }).click();
  // The host deliberately masks 5xx details, including the fixture's raw error.
  await newChat.getByText('原主机暂时无法执行这项操作。').waitFor();
  assert.equal(newChatRequests.length, 1);
  assert.equal(await newChat.getByLabel('第一条消息').inputValue(), firstMessage);
  await newChat.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByRole('heading', { name: firstMessage, exact: true }).waitFor();
  await page.locator('#messages').getByText(firstMessage, { exact: true }).waitFor();
  assert.equal(createdChats.size, 1);
  assert.equal(newChatRequests[0].sessionId, newChatRequests[1].sessionId);
  assert.equal(newChatRequests[1].agentId, 'workbuddy');
  await page.getByRole('button', { name: '返回会话' }).click();
  await page.getByRole('button', { name: new RegExp(firstMessage) }).click();
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '删除', exact: true }).click();
  const deleting = page.getByRole('dialog', { name: '删除会话' });
  await deleting.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(createdChats.size, 1);
  await threadTools.click();
  await threadMenu.getByRole('button', { name: '删除', exact: true }).click();
  await deleting.getByRole('button', { name: '删除会话', exact: true }).click();
  await page.getByRole('region', { name: '会话', exact: true }).waitFor();
  assert.equal(createdChats.size, 0);
  assert.ok(frames.length > 10);
  assert.ok(frames.every(frame => !frame.includes(invitationSecret) && !frame.includes(body) && !frame.includes(title) &&
    !frame.includes(initialNickname) && !frame.includes(nextNickname) && !frame.includes(profileFile) &&
    !frame.includes(dataDirectory) && !frame.includes('crab.png') && !frame.includes(png.subarray(0, 96).toString('base64'))));
  const hostId = createHash('sha256').update(hostKey).digest('hex').slice(0, 32);
  const replayUrl = new URL(`/socket/${hostId}/${connectRandom()}`, worker);
  replayUrl.protocol = replayUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  const replayed = await page.evaluate(async ({ url, hello }) => {
    return new Promise(resolve => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => { socket.close(); resolve(false); }, 800);
      socket.onopen = () => socket.send(hello);
      socket.onmessage = () => { clearTimeout(timer); socket.close(); resolve(true); };
    });
  }, { url: replayUrl.href, hello: frames.find(frame => JSON.parse(frame).type === 'hello') });
  assert.equal(replayed, false, 'a captured hello cannot be replayed through another socket');
  const revoked = await request('/devices/' + paired.devices[0].id, { method: 'DELETE' });
  assert.equal(revoked.devices.length, 0);
  console.log('Clab Connect verified: compact conversation menu, session management, encrypted pairing, profile sync, attachments, project tasks, chat, and revoke.');
} finally {
  await browser?.close();
  hosted.stop();
  remote.stop();
  server.closeAllConnections();
  server.close();
  rmSync(join(dataDirectory, 'clab-connect-devices.json'), { force: true });
  rmSync(join(dataDirectory, 'clab-connect-vapid.json'), { force: true });
  rmSync(join(dataDirectory, 'outside.png'), { force: true });
  rmSync(join(avatarDirectory, profileFile), { force: true });
  rmdirSync(avatarDirectory);
  for (const file of ['crab.png', 'report.txt', 'voice.wav', 'demo.mp4', hiddenName]) rmSync(join(session.cwd, file), { force: true });
  rmdirSync(session.cwd);
  rmdirSync(dataDirectory);
}
