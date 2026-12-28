// Run with a built web app. Only local, isolated sessions and fake agents are used.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const dir = await mkdtemp(join(tmpdir(), 'clab-workbench-'));
const cwd = join(dir, 'repo');
await mkdir(join(cwd, 'app'), { recursive: true });
await mkdir(join(dir, 'private'));
await writeFile(join(cwd, 'app', 'proof-marker.txt'), 'Fixture file preview');
await writeFile(join(dir, 'private', 'external-marker.txt'), 'not part of this project');
await symlink(join(dir, 'private'), join(cwd, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
Object.assign(process.env, { CLAB_DATA_DIR: join(dir, 'data'), CLAB_HOST: '127.0.0.1', PORT: '0',
  CLAB_LOCAL_TOKEN: 'workbench-test', CLAB_WEB_DIR: resolve(process.env.CLAB_TEST_WEB_DIR || 'dist') });
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
const { runHub } = await import('../server/run-hub.ts');
const { recordPendingPermissionMeta } = await import('../server/agents/permissionMeta.ts');
const { setDelegationLink } = await import('../server/assistant/session-links.ts');
const { askCaller } = await import('../server/assistant/messaging.ts');
const { stopScheduler } = await import('../server/scheduler.ts');
const agents = registry.list().filter(a => ['codex', 'antigravity'].includes(a.id)).map(a =>
  ({ ...a, status: { ...a.status, availability: 'ready', installed: true } }));
registry.list = () => agents;
registry.needsProbe = () => false;
registry.probeAll = async () => agents;
registry.prewarm = () => {};
let sends = 0;
registry.stream = async function* (_id, { sessionId }) {
  sends++;
  yield { type: 'text', content: 'Independent version ' + sessionId };
  yield { type: 'done' };
};
const now = new Date().toISOString();
const seed = (id, title) => db.createSession({ id, title, agent_id: 'codex', model: '', kind: 'direct', cwd,
  agent_ids: null, sdk_session_id: null, orchestration: null, reasoning_effort: null, scenario_id: null,
  system_prompt: null, created_at: now, updated_at: now });
seed('recipient', '收件人');
seed('source', '历史样本');
seed('child', '检查账户同步');
seed('failed', '生成月度用量报告');
seed('archive', '归档样本');
const message = (id, session_id, role, content, blocks = null) => db.createMessage({
  id, session_id, role, content, blocks, model: null, created_at: now, tool_calls: null, author_agent_id: null,
});
message('ready', 'recipient', 'assistant', 'Ready for workbench');
message('goal', 'source', 'user', '初始目标是检查账户同步。');
message('evidence', 'source', 'assistant', '可见证据 Unicorn_%', JSON.stringify([
  { type: 'thinking', text: 'Do not leak scratchpad' }, { type: 'text', text: '可见证据 Unicorn_%' },
  { type: 'tool_result', output: 'Do not leak raw results' },
]));
message('latest', 'source', 'user', '这条是会话预览。');
message('old', 'archive', 'user', '归档正文专用测试');
db.setSessionArchived('archive', true);
const server = startServer();
if (!server.listening) await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const headers = { 'x-clab-token': 'workbench-test' };
const get = async name => {
  const response = await fetch(base + '/api/workbench/' + name, { headers });
  assert.equal(response.status, 200);
  return response.json();
};
let browser;
let failed = false;
try {
  db.markRunStarted('previous', 'recipient', 'codex');
  db.markRunFinished('previous', 'failed');
  db.markRunStarted('next', 'recipient', 'codex');
  db.markRunFinished('next', 'finished');
  db.markRunStarted('pending', 'failed', 'codex');
  db.markRunFinished('pending', 'failed');
  const results = await get('messages?q=' + encodeURIComponent('unicorn_%'));
  assert.deepEqual(results.hits.map(h => h.id), ['evidence']);
  assert.equal((await get('messages?q=UnicornX')).hits.length, 0);
  assert.equal((await get('messages?q=Unicorn&exclude=source')).hits.length, 0);
  assert.equal((await get('messages?q=' + encodeURIComponent('归档正文专用测试'))).hits[0].archived, true);
  const summary = await get('summary/source');
  assert.match(summary.text, /初始目标/);
  assert.doesNotMatch(JSON.stringify([results, summary]), /Do not leak/);
  assert.deepEqual((await get('files?sessionId=recipient&q=marker')).files.map(item => item.path), ['app/proof-marker.txt']);
  assert.deepEqual((await get('inbox')).items.map(item => item.id), ['pending']);
  console.log('PASS literal full-text search, archived hits, summary, hidden blocks, directory boundaries, latest failure');

  browser = await chromium.launch({ executablePath: resolveChromePath() });
  const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1360, height: 860 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route => route.fulfill({ json: { models: [] } }));
  const open = async () => {
    await page.goto(base + '/chat/recipient');
    await page.locator('#msg-ready').waitFor();
  };
  await open();
  const composer = page.locator('t-chat-sender textarea');
  const dialog = page.locator('[data-workbench-palette]');
  const input = dialog.getByRole('combobox');
  const option = text => dialog.getByRole('option').filter({ hasText: text }).first();
  const palette = async () => {
    await page.keyboard.press('Control+k');
    await input.waitFor();
  };
  const button = name => page.getByRole('button', { name, exact: true });
  await composer.fill('保留原草稿');
  await palette();
  await input.fill('整理会话');
  await option('整理会话').click();
  const organizer = page.locator('[data-organizer]');
  await organizer.locator('[data-organizer-id="recipient"][aria-checked="true"]').waitFor();
  await page.keyboard.press('Escape');
  await organizer.waitFor({ state: 'hidden' });
  assert.equal(await composer.inputValue(), '保留原草稿');
  console.log('PASS organizer command selects the active chat and leaves the existing draft intact');
  await palette();
  await input.fill('Unicorn');
  await option('可见证据').waitFor();
  await input.press('Enter');
  await page.waitForURL(/\/chat\/source#msg-evidence/);
  await page.locator('#msg-evidence').waitFor();
  await open();
  await palette();
  await dialog.getByRole('button', { name: '引用会话' }).click();
  await option('历史样本').click();
  await option('可见证据').click();
  await button('加入草稿').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.match(await composer.inputValue(), /保留原草稿[\s\S]*历史样本[\s\S]*可见证据/);
  assert.doesNotMatch(await composer.inputValue(), /初始目标|Do not leak/);
  await palette();
  await dialog.getByRole('button', { name: '引用会话' }).click();
  await option('历史样本').click();
  await option('引用会话摘要').click();
  await button('加入草稿').click();
  assert.match(await composer.inputValue(), /初始目标/);
  assert.equal(db.getMessagesBySession('recipient').length, 1);
  await palette();
  await input.fill('proof-marker');
  await option('proof-marker.txt').click();
  await page.locator('[data-workspace-mode]').getByText('Fixture file preview', { exact: true }).waitFor();
  console.log('PASS Ctrl+K, exact jump, quote message and summary, preserve draft, open file preview');

  await page.setViewportSize({ width: 390, height: 740 });
  await open();
  await palette();
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 2));
  await input.fill('待办');
  await option('需要我').click();
  await page.waitForURL(/\/attention/);
  const failure = page.locator('[data-inbox-kind="failed"]');
  await failure.getByText('生成月度用量报告').waitFor();
  await failure.locator('[data-inbox-toggle]').click();
  assert.ok(await failure.locator('[data-assistant-handoff="inbox"]').isVisible());
  await failure.getByRole('button', { name: '标为已处理' }).click();
  await failure.waitFor({ state: 'hidden' });
  assert.equal((await get('inbox')).items[0].resolved, true);
  await page.reload();
  await page.locator('[data-attention-inbox]').waitFor();
  assert.equal(await failure.count(), 0);
  console.log('PASS narrow palette, open inbox, mark reviewed, persist across reload');

  const runId = randomUUID(), requestId = randomUUID();
  const start = (id, sessionId) => {
    runHub.create(id);
    runHub.publish({ type: 'run_start', runId: id, seq: 1, sessionId, agentId: 'codex' });
  };
  start(runId, 'child');
  start('caller-running', 'recipient');
  const toolName = 'Read';
  const decisionLog = [];
  registry.resolvePermissionAnywhere = (id, decision) => { decisionLog.push({ id, decision }); return 'codex'; };
  recordPendingPermissionMeta({ sessionId: 'child', requestId, agentId: 'codex', toolName, at: Date.now() });
  runHub.publish({ type: 'permission_request', runId, seq: 2, toolName, requestId, toolUseId: 'read-1',
    input: { path: 'app/proof-marker.txt' } });
  assert.equal((await get('inbox')).approvals.length, 1);
  await page.reload();
  const permission = page.locator('[data-inbox-kind="approval"]');
  const inbox = page.locator('[data-attention-inbox]');
  const tab = name => inbox.getByRole('button', { name, exact: true });
  const toggle = row => row.locator('[data-inbox-toggle]').click();
  const ignore = async row => {
    await row.hover();
    await row.getByRole('button', { name: '忽略', exact: true }).click();
    await row.waitFor({ state: 'hidden' });
  };
  await ignore(permission);
  assert.equal(decisionLog.length, 0);
  assert.equal((await get('inbox')).approvals.length, 1);
  await page.reload();
  await tab('历史').click();
  await toggle(permission);
  await tab('移回待关注').click();
  await permission.waitFor({ state: 'hidden' });
  await tab('待关注').click();
  await toggle(permission);
  await permission.getByRole('button', { name: /拒绝/ }).first().click();
  await permission.waitFor({ state: 'hidden' });
  assert.equal(decisionLog.length, 1);
  assert.equal(decisionLog[0].id, requestId);
  assert.equal(decisionLog[0].decision.behavior, 'deny');
  assert.equal((await get('inbox')).approvals.length, 0);
  const otherId = randomUUID();
  recordPendingPermissionMeta({ sessionId: 'child', requestId: otherId, agentId: 'codex', toolName, at: Date.now() });
  runHub.publish({ type: 'permission_request', runId, seq: 3, toolName, requestId: otherId, toolUseId: 'read-2',
    input: { path: 'app/remote-marker.txt' } });
  await permission.waitFor({ timeout: 5000 });
  const answeredAt = Date.now();
  const externalReply = await fetch(base + '/api/permission-response', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: otherId, behavior: 'deny' }),
  });
  assert.equal(externalReply.status, 200);
  await permission.waitFor({ state: 'hidden', timeout: 2000 });
  const syncMs = Date.now() - answeredAt;
  assert.ok(syncMs <= 2000, 'Desktop approval remained stale beyond 2 seconds');
  assert.deepEqual(decisionLog.map(reply => reply.id), [requestId, otherId]);
  console.log('PASS desktop inbox picked up external approval receipt in', syncMs, 'ms');
  setDelegationLink('child', 'recipient', null);
  const asking = askCaller({ fromSessionId: 'child', question: '继续哪个版本？', waitSeconds: 20 });
  const question = (await get('inbox')).items.find(item => item.kind === 'question');
  assert.ok(question);
  const reply = sessionId => fetch(base + '/api/workbench/questions/' + question.id, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, text: 'stale' }),
  });
  assert.equal((await reply('source')).status, 409);
  await page.evaluate(() => window.dispatchEvent(new Event('clab:attention-changed')));
  const card = page.locator('[data-inbox-kind="question"]');
  await toggle(card);
  await card.locator('textarea').fill('选择乙版');
  await card.getByRole('button', { name: '回复成员' }).click();
  const result = await asking;
  assert.ok(result.answered);
  assert.match(result.answer, /选择乙版/);
  assert.equal((await reply('child')).status, 409);
  await card.waitFor({ state: 'hidden' });
  assert.equal(sends, 0);
  assert.deepEqual(errors, []);
  console.log('PASS reload live approval, reject once, reply to exact child question, stale and duplicate protection, zero unsolicited turns');

  runHub.publish({ type: 'run_end', runId, seq: 4 });
  runHub.publish({ type: 'run_end', runId: 'caller-running', seq: 2 });
  let marked = false, resumed = false;
  await page.route('**/api/pull-request-watches', route => route.fulfill({ json: { items: marked ? [] : [
    { id: 'watch-1', sessionId: 'recipient', repository: 'example/workbench', number: 12, changes: ['reviews'],
      active: true, notificationId: 'event-1' },
  ] } }));
  await page.route('**/api/pull-request-watches/watch-1/read', route => {
    marked = route.request().postDataJSON().notificationId === 'event-1';
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/schedules/attention', route => route.fulfill({ json: { items: resumed ? [] : [{
    taskId: 'task-1', sessionTitle: '测试定时任务', title: '本机失败定时任务', artifacts: [],
    run: { id: 'local-run-1', status: 'error', startedAt: Date.now(), error: 'Schedule fixture failed' },
  }] } }));
  await page.route('**/api/schedules/task-1/runs/local-run-1/resume', route => {
    resumed = route.request().method() === 'POST';
    return route.fulfill({ json: { ok: true } });
  });
  await page.reload();
  const review = page.locator('[data-inbox-kind="pr"]');
  await toggle(review);
  await review.getByRole('button', { name: '已读' }).click();
  await review.waitFor({ state: 'hidden' });
  const schedule = page.locator('[data-remote-schedule-run="local-run-1"]');
  await toggle(schedule);
  await schedule.locator('[data-schedule-resume]').click();
  await schedule.waitFor({ state: 'hidden' });
  assert.ok(marked && resumed);
  assert.equal(sends, 0);
  console.log('PASS unified PR and local schedule reminders route actions to their own source');
  const nowMs = Date.now();
  const runs = ['WorkBuddy 每日积分', '自动整理下载目录', '同步文献库', '回顾本周项目进展'].map((title, i) => ({
    taskId: 'task-' + i, sessionTitle: title, title, artifacts: [],
    run: { id: 'fixture-' + i, status: i < 2 ? 'error' : 'ok', startedAt: nowMs - (i + 1) * 3600000,
      steps: [{ status: i < 2 ? 'error' : 'ok' }], error: i < 2 ? '上一轮指令未完成' : undefined },
  }));
  const long = 'path-without-any-whitespace'.repeat(42);
  runs.push({ taskId: 'long', title: long, sessionTitle: long, artifacts: [{ id: 'file', step: 1, path: long }],
    run: { id: 'long', status: 'error', startedAt: nowMs - 50000000, error: long, steps: [{ status: 'error' }] } });
  await page.route('**/api/schedules/attention', route => route.fulfill({ json: { items: runs } }));
  const run = id => inbox.locator('[data-remote-schedule-run="' + id + '"]');
  const refresh = async () => { await tab('刷新提醒').click(); };
  const checkFit = async () => {
    const overflowing = await inbox.evaluate(root => [root, ...root.querySelectorAll('li, .inbox-row, .inbox-detail, button, .inbox-detail *')]
      .filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).textOverflow !== 'ellipsis')
      .map(el => [el.className, el.clientWidth, el.scrollWidth]));
    assert.deepEqual(overflowing, []);
  };
  const shot = async name => {
    if (process.env.CLAB_INBOX_SHOTS) {
      await page.mouse.move(2, 2);
      await page.screenshot({ path: join(process.env.CLAB_INBOX_SHOTS, name + '.png'), animations: 'disabled' });
    }
  };
  await refresh();
  await toggle(run('long'));
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 750 });
    await checkFit();
    assert.equal(await run('long').getByRole('heading', { level: 2 }).textContent(), long);
  }
  await toggle(run('long'));
  runs.pop();
  await refresh();
  await run('long').waitFor({ state: 'hidden' });
  await tab('搜索当前列表').click();
  const filter = inbox.locator('input[type="search"]');
  await filter.fill('每日积分');
  assert.equal(await inbox.locator('[data-inbox-kind]').count(), 1);
  await filter.press('Escape');
  await toggle(run('fixture-0'));
  assert.equal(await run('fixture-0').getByText('WorkBuddy 每日积分', { exact: true }).count(), 1);
  await shot('pending');
  await page.setViewportSize({ width: 390, height: 740 });
  await shot('narrow');
  await ignore(run('fixture-0'));
  await page.reload();
  await run('fixture-1').waitFor();
  assert.equal(await run('fixture-0').count(), 0);
  await tab('历史').click();
  await run('fixture-0').getByText('已忽略').waitFor();
  await permission.getByText('审批已处理').waitFor();
  await card.getByText('已答复').waitFor();
  await review.getByText('已读', { exact: true }).waitFor();
  await checkFit();
  await tab('清空历史').click();
  const popup = page.locator('.t-popconfirm:visible');
  await popup.waitFor();
  const rect = await popup.boundingBox();
  assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= 391, JSON.stringify(rect));
  await popup.getByRole('button', { name: '取消', exact: true }).click();
  await popup.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1280, height: 750 });
  await shot('history');
  const confirm = name => page.locator('.t-popconfirm:visible').getByRole('button', { name, exact: true }).click();
  await run('fixture-2').hover();
  await run('fixture-2').getByRole('button', { name: '删除' }).click();
  await confirm('删除');
  await run('fixture-2').waitFor({ state: 'hidden' });
  await run('fixture-3').waitFor();
  await tab('清空历史').click();
  await confirm('清空历史');
  await inbox.getByText('暂无历史记录').waitFor();
  assert.ok((await get('inbox')).history.every(entry => entry.state === 'deleted' && !entry.title));
  runs.unshift({ ...runs[0], run: { ...runs[0].run, id: 'next-run', startedAt: Date.now() } });
  await page.reload();
  await run('next-run').waitFor();
  await run('fixture-1').waitFor();
  assert.equal(await run('fixture-0').count(), 0);
  await tab('历史').click();
  await inbox.getByText('暂无历史记录').waitFor();
  assert.equal(await inbox.locator('[data-inbox-kind]').count(), 0);
  assert.equal(sends, 0);
  console.log('PASS long text, dismiss, restore, delete, clear, reload and new run isolation');
  await page.setViewportSize({ width: 1360, height: 860 });
  await open();
  await composer.fill('Original draft preserved');
  await palette();
  await input.fill('多方案对比');
  await option('多方案对比').click();
  const compare = page.locator('[data-solution-comparison]');
  await compare.locator('textarea').fill('Make two independent suggestions');
  await compare.getByRole('button', { name: '并行执行' }).click();
  await compare.getByRole('button', { name: '采纳方案 B' }).click({ timeout: 30000 });
  await compare.getByText('已采纳', { exact: true }).waitFor();
  const records = await (await fetch(base + '/api/sessions/recipient/solutions', { headers })).json();
  const batch = await (await fetch(base + '/api/sessions/recipient/solutions/' + records.history[0].id, { headers })).json();
  assert.equal(sends, 2);
  assert.equal(batch.adoptedId, batch.variants[1].id);
  assert.notEqual(db.getSession(batch.variants[0].sessionId).cwd, db.getSession(batch.variants[1].sessionId).cwd);
  await compare.getByRole('button', { name: '返回会话' }).click();
  assert.equal(await composer.inputValue(), 'Original draft preserved\n\n' + batch.variants[1].answer);
  assert.equal(db.getMessagesBySession('recipient').length, 1);
  assert.deepEqual(errors, []);
  console.log('PASS comparison from command palette to parallel runs, adopt B, parent draft intact');
  await palette();
  await input.fill('助理任务树');
  await option('我的助理任务树').click();
  await page.locator('[data-assistant-tree-dialog]').waitFor();
  assert.equal(sends, 2);
  assert.deepEqual(errors, []);
  console.log('PASS open assistant tasks from global commands without dispatching a new turn');

  // Exercise actual navigation and queue consumption. No external calls or retries.
  const submitted = [];
  await page.route('**/api/chat', async route => {
    submitted.push(route.request().postDataJSON());
    await route.fulfill({ status: 500, json: { error: 'fixture' } });
  });
  async function handoff(kind) {
    const response = page.waitForResponse(r => r.url().endsWith('/api/chat') && r.request().method() === 'POST');
    await page.locator('[data-assistant-handoff="' + kind + '"]').click();
    await page.waitForURL('**/chat/clab-personal-assistant');
    const body = (await response).request().postDataJSON();
    assert.equal(body.sessionId, 'clab-personal-assistant');
    assert.equal(body.assistantHandoff, true);
    return body.message;
  }
  await page.goto(base + '/chat/source');
  await page.locator('#msg-evidence').click({ button: 'right' });
  await page.getByText('交给助理处理', { exact: true }).click();
  const preview = page.locator('[data-message-handoff]');
  assert.match(await preview.locator('textarea').inputValue(), /Unicorn/);
  assert.equal(submitted.length, 0);
  await preview.locator('input').fill('核对证据来源');
  const messagePrompt = await handoff('message');
  assert.match(messagePrompt, /核对证据来源/);
  assert.match(messagePrompt, /Unicorn/);
  assert.doesNotMatch(messagePrompt, /scratchpad|raw results|初始目标|会话预览/);
  await page.route('**/api/workbench/inbox', route => route.fulfill({ json: { approvals: [], items: [
    { id: 'one', sessionId: 'source', kind: 'failed', title: '同步失败', detail: 'token=not-for-model' },
    { id: 'two', sessionId: 'failed', kind: 'interrupted', title: '任务中断' },
    { id: 'three', sessionId: 'recipient', kind: 'failed', title: '取消的事项' },
    { id: 'four', sessionId: 'child', kind: 'question', title: '等待用户答复' },
    { id: 'self', sessionId: 'clab-personal-assistant', kind: 'failed', title: '助理自身失败' },
  ] } }));
  await page.route('**/api/schedules/attention', route => route.fulfill({ json: { items: [] } }));
  await page.goto(base + '/attention');
  await page.locator('[data-inbox-batch]').click();
  assert.equal(await page.locator('[data-inbox-pick]').count(), 3);
  await page.locator('[data-attention-inbox]').getByRole('button', { name: '全选', exact: true }).click();
  await page.getByLabel('选择取消的事项').uncheck();
  const batchPrompt = await handoff('inbox');
  assert.match(batchPrompt, /同步失败/);
  assert.match(batchPrompt, /任务中断/);
  assert.doesNotMatch(batchPrompt, /取消的事项|等待用户答复|助理自身失败|not-for-model/);
  const self = 'clab-personal-assistant';
  const reason = '额度已达保留线，请在「用量与授权」中检查设置。';
  message('followup', self, 'user', '你不记得了？');
  message('reserve', self, 'assistant', reason, JSON.stringify([
    { id: 'reserve-error', type: 'error', message: reason, errorKind: 'quota', retryable: false },
  ]));
  await page.reload({ waitUntil: 'networkidle' });
  const reserveCard = page.locator('#msg-reserve [data-chat-failure]');
  await reserveCard.getByText('这条消息没有发给模型').waitFor();
  assert.match(await reserveCard.innerText(), /额度已达保留线/);
  assert.doesNotMatch(await reserveCard.innerText(), /仍在处理|核对后重试|切换模型/);
  assert.equal(await page.locator('.assistant-inbox, [data-assistant-pending]').count(), 0);
  await reserveCard.getByRole('button', { name: '用量与授权' }).click();
  await page.locator('[data-assistant-routing]').waitFor();
  await page.goto(base + '/chat/source');
  await page.locator('[data-assistant-pending="1"]').waitFor();
  console.log('PASS inline quota recovery without a self-loop, retaining the notice elsewhere');
  assert.equal(submitted.length, 2);
  assert.deepEqual(errors, []);
  console.log('PASS scoped message and selected inbox handoffs, redaction and one request per click');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser?.close();
  stopScheduler();
  server.closeAllConnections();
  server.close();
}
process.exit(failed ? 1 : 0);
