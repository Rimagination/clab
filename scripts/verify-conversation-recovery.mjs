import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const dist = resolve(process.env.CLAB_TEST_DIST ?? 'dist');
const index = await readFile(join(dist, 'index.html'));
const contentTypes = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const extension = extname(path);
  if (!extension) return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(index);
  try {
    const file = await readFile(join(dist, path));
    response.writeHead(200, { 'Content-Type': contentTypes[extension] ?? 'application/octet-stream' }).end(file);
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

const now = new Date().toISOString();
const agents = [
  { id: 'workbuddy', kind: 'sdk', name: 'WorkBuddy', capabilities: ['chat'], status: { availability: 'ready' } },
  { id: 'claude', kind: 'cli', name: 'Claude Code', capabilities: ['chat'], status: { availability: 'ready' } },
];
const session = (id, title, agent_id, extra = {}) => ({
  id, title, agent_id, model: 'fixture', kind: 'direct', created_at: now, updated_at: now, ...extra,
});
const sessions = [
  session('a', '原会话 A', 'workbuddy'),
  session('b', '原会话 B', 'claude'),
  session('g', '原群聊', undefined, { kind: 'group', agent_ids: '["workbuddy","claude"]', orchestration: 'dispatch' }),
  session('g2', '另一个群聊', undefined, { kind: 'group', agent_ids: '["workbuddy","claude"]', orchestration: 'dispatch' }),
];
const message = (id, content) => ({ id, content, role: 'user', created_at: now });
const history = new Map(sessions.map(({ id }) => [id, [message('history-' + id, '历史消息 ' + id)]]));
const requests = new Map();
const sends = [];
const mock = { history: '', list: 'ok', activity: 'idle', send: 'ok' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function installFixtures(context) {
  await context.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (value, status = 200) => route.fulfill({ json: value, status });
    if (path === '/api/remote/session') return json({ paired: true });
    if (path === '/api/sessions') return mock.list === 'failed' ? json({ error: 'offline' }, 503) : json({ sessions });
    if (path.endsWith('/forwards')) return json({ forwards: [] });
    if (/^\/api\/sessions\/(a|b|g2?)$/.test(path)) {
      const id = path.split('/').at(-1);
      requests.set(id, (requests.get(id) ?? 0) + 1);
      if (mock.history === id) return json({ error: 'offline' }, 503);
      return json({ session: sessions.find(row => row.id === id), messages: history.get(id) });
    }
    if (path === '/api/agents' || path === '/api/agents/probe') return json({ agents });
    if (path.includes('/models')) return json({ models: [{ modelId: 'fixture', name: 'Fixture model' }], selectable: true });
    if (path === '/api/runs/active') {
      if (mock.activity === 'failed') return json({ error: 'offline' }, 503);
      return json({
        runs: mock.activity === 'running' ? [{ runId: 'active', sessionId: 'a', startedAt: Date.now() - 60_000 }] : [],
        researchSessionIds: [],
      });
    }
    if (path === '/api/chat' || path === '/api/group-chat') {
      const body = request.postDataJSON();
      const type = mock.send;
      sends.push(body);
      if (type === 'failed') return json({ error: 'gateway unavailable' }, 503);
      if (type === 'busy') return json({ error: 'busy' }, 409);
      const { sessionId, clientMessageId, message: text } = body;
      history.get(sessionId).push(message(clientMessageId, text));
      if (type === 'disconnected') return route.abort('connectionreset');
      await pause(550);
      const frames = path === '/api/group-chat'
        ? [{ type: 'group_init', sessionId, userMessageId: clientMessageId, orchestration: 'dispatch', members: ['workbuddy', 'claude'] }, { type: 'done' }]
        : [{ type: 'run_start', sessionId, runId: 'reply-' + clientMessageId, messageId: 'reply-' + clientMessageId, seq: 1 },
          { type: 'run_end', runId: 'reply-' + clientMessageId, status: 'ok', durationMs: 10, seq: 2 }];
      return route.fulfill({ contentType: 'text/event-stream', body: frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') });
    }
    if (path === '/api/attention') return json({ items: [] });
    if (path === '/api/verify/results') return json({ results: [] });
    if (path === '/api/review-workspaces') return json({ workspaces: [] });
    return json({});
  });
}

let browser;
try {
  browser = await chromium.launch({ executablePath: resolveChromePath() });
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installFixtures(desktop);
  const page = await desktop.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  const open = id => page.locator('[data-conversation-item="' + id + '"] [role=button]').first().click();
  const historyError = page.locator('[data-session-history-error]');
  const input = page.locator('t-chat-sender textarea');
  const history = page.locator('[data-msg-list]');
  const desktopSend = page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last();

  mock.history = 'a';
  await page.goto(base + '/chat/a');
  await historyError.waitFor();
  assert.equal(await page.locator('.chat-row h1').innerText(), '原会话 A');
  assert.equal(await page.getByText('想从什么开始？', { exact: true }).count(), 0);
  await input.fill('等历史恢复再发送');
  assert.equal(await desktopSend.isEnabled(), false);
  const firstRead = requests.get('a');
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/a'),
    historyError.getByRole('button', { name: '重试' }).click(),
  ]);
  await historyError.getByRole('button', { name: '重试' }).waitFor();
  assert.equal(requests.get('a'), firstRead + 1);
  mock.history = '';
  await historyError.getByRole('button', { name: '重试' }).click();
  await history.getByText('历史消息 a', { exact: true }).waitFor();
  await historyError.waitFor({ state: 'hidden' });
  await page.locator('[data-send-ready]').waitFor();
  assert.equal(await desktopSend.isEnabled(), true);
  assert.equal(sends.length, 0);
  assert.equal(await input.inputValue(), '等历史恢复再发送');

  mock.history = 'a';
  await page.reload();
  await historyError.waitFor();
  mock.history = '';
  await open('b');
  await history.getByText('历史消息 b', { exact: true }).waitFor();
  await open('a');
  await history.getByText('历史消息 a', { exact: true }).waitFor();
  console.log('✓ 桌面历史 503 保留会话标题，手动重试和重新进入都能恢复');

  await input.fill('只属于 A 的草稿');
  await page.waitForFunction(() => localStorage.getItem('clab.conversationDraft.a') === '只属于 A 的草稿');
  const attachmentInput = page.locator('input[type=file]:not([webkitdirectory])').first();
  await attachmentInput.setInputFiles({ name: 'only-a.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
  await page.locator('[data-attachments]').getByText('only-a.txt').waitFor();
  await open('b');
  await history.getByText('历史消息 b', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('[data-attachments]').count(), 0);
  await input.fill('只属于 B 的草稿');
  await open('a');
  await page.locator('[data-attachments]').getByText('only-a.txt').waitFor();
  await page.waitForFunction(() => {
    const sender = document.querySelector('t-chat-sender');
    return sender?.shadowRoot?.querySelector('t-textarea')?.shadowRoot?.querySelector('textarea')?.value === '只属于 A 的草稿';
  });
  assert.equal(await input.inputValue(), '只属于 A 的草稿');
  await open('b');
  assert.equal(await input.inputValue(), '只属于 B 的草稿');

  await open('g');
  const target = page.locator('[data-group-model-trigger]');
  await target.click();
  const picker = page.getByRole('dialog', { name: '指定回复成员和模型' });
  await picker.getByRole('button', { name: '选择 WorkBuddy 的模型' }).click();
  await picker.getByRole('button', { name: '默认模型' }).click();
  await target.getByText('WorkBuddy', { exact: true }).waitFor();
  await open('g2');
  await target.getByText('智能协作', { exact: true }).waitFor();
  await open('g');
  await target.getByText('WorkBuddy', { exact: true }).waitFor();
  console.log('✓ 桌面会话往返时文字、附件和指定回复成员分别归到原会话');
  await desktop.close();

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await mobile.addInitScript(() => { window.__CLAB_REMOTE_CHAT__ = true; });
  await installFixtures(mobile);
  const phone = await mobile.newPage();
  phone.on('pageerror', error => errors.push(error.message));
  phone.setDefaultTimeout(8000);
  const compose = phone.getByRole('textbox', { name: '续聊消息' });
  const transcript = text => phone.locator('[data-msg-list]').getByText(text, { exact: true });
  const send = phone.getByRole('button', { name: '发送', exact: true });
  const check = phone.getByRole('button', { name: '检查送达', exact: true });
  const activityError = phone.locator('[data-remote-activity-error]');
  const refreshActivity = () => phone.evaluate(() => window.dispatchEvent(new Event('clab:runs-changed')));

  mock.activity = 'running';
  await phone.goto(base + '/remote/chat/a');
  await phone.getByText('运行中', { exact: true }).waitFor();
  await compose.fill('等原主机结束');
  assert.equal(await send.isEnabled(), false);
  mock.activity = 'failed';
  await refreshActivity();
  await activityError.waitFor();
  assert.equal(await phone.getByText('运行中', { exact: true }).count(), 1);
  assert.equal(await send.isEnabled(), false);
  assert.equal(await compose.inputValue(), '等原主机结束');
  mock.activity = 'running';
  await activityError.getByRole('button', { name: '重试' }).click();
  await activityError.waitFor({ state: 'hidden' });
  assert.equal(await send.isEnabled(), false);
  mock.activity = 'idle';
  await refreshActivity();
  await send.waitFor();
  await phone.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
  console.log('✓ 手机轮询 503 保留运行状态，恢复后按主机实际状态开放发送');

  mock.send = 'failed';
  await phone.goto(base + '/remote/chat/g');
  const groupText = '失败后继续发送的群聊草稿';
  await compose.fill(groupText);
  await send.click();
  await check.waitFor();
  assert.equal(await compose.inputValue(), groupText);
  assert.equal(await transcript(groupText).count(), 0);
  assert.equal(await send.isEnabled(), false);
  await phone.reload();
  await check.waitFor();
  assert.equal(await compose.inputValue(), groupText);
  mock.history = 'g';
  await check.click();
  await phone.locator('[data-session-history-error]').waitFor();
  assert.equal(await send.isEnabled(), false);
  assert.equal(await compose.inputValue(), groupText);
  mock.history = '';
  await check.click();
  await phone.locator('[data-remote-delivery=rejected]').waitFor();
  mock.send = 'ok';
  await send.click();
  await phone.locator('[data-remote-delivery=pending]').waitFor();
  assert.equal(await compose.inputValue(), groupText);
  assert.equal(await transcript(groupText).count(), 0);
  await transcript(groupText).waitFor();
  assert.equal(await compose.inputValue(), '');
  assert.equal(await transcript(groupText).count(), 1);
  console.log('✓ 手机群聊 503 保留草稿，历史恢复后可重试，等主机确认才显示已发送消息');

  mock.send = 'disconnected';
  await phone.goto(base + '/remote/chat/a');
  assert.equal(await compose.inputValue(), '等原主机结束');
  const directText = '原主机收到但连接已断开的消息';
  await compose.fill(directText);
  await send.click();
  await check.waitFor();
  assert.equal(await compose.inputValue(), directText);
  const beforeCheck = sends.length;
  await check.click();
  await transcript(directText).waitFor();
  assert.equal(await compose.inputValue(), '');
  assert.equal(sends.length, beforeCheck);
  console.log('✓ 手机单聊连接断开后通过原消息 ID 核对送达，没有重复发出请求');

  mock.send = 'busy';
  await compose.fill('主机忙时保留这条');
  await send.click();
  await phone.locator('[data-remote-delivery=rejected]').waitFor();
  assert.equal(await compose.inputValue(), '主机忙时保留这条');
  assert.equal(await transcript('主机忙时保留这条').count(), 0);
  console.log('✓ 手机主机明确拒绝时保留草稿，聊天记录无临时消息');

  mock.list = 'failed';
  await phone.goto(base + '/remote');
  await phone.getByText('暂时无法读取会话列表，请刷新重试。').waitFor();
  mock.list = 'ok';
  await phone.getByRole('button', { name: '刷新会话' }).click();
  await phone.getByRole('button', { name: '原群聊' }).waitFor();
  console.log('✓ 手机会话列表失败提示和刷新恢复');
  assert.deepEqual(errors, []);
  await mobile.close();
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
