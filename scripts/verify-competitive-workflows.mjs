import { pickEnum } from './lib/enum-select.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import express from 'express';
import { resolveChromePath } from './lib/chrome.mjs';

const fixture = await fs.mkdtemp(path.join(tmpdir(), 'clab-workflows-'));
const workspace = path.join(fixture, 'project');
await fs.mkdir(workspace);
process.env.CLAB_DATA_DIR = path.join(fixture, 'data');
process.env.CLAB_LOCAL_TOKEN = 'workflow-verification';
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
if (process.env.CLAB_TEST_WEB_DIR) process.env.CLAB_WEB_DIR = process.env.CLAB_TEST_WEB_DIR;
const { git } = await import('../server/worktree.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startScheduler, stopScheduler } = await import('../server/scheduler.ts');
const { completeScheduleStep, reserveScheduleStep, setScheduleReservation } = await import('../server/schedule-receipts.ts');
const { nextScheduleAt, readScheduleTiming } = await import('../server/schedule-time.ts');
const { createWorkspacePullRequest, registerPullRequestReview } = await import('../server/worktree-pull-request.ts');
const { startServer } = await import('../server/index.ts');
const runGit = async (...args) => {
  const r = await git(args, workspace);
  assert.ok(r.ok, r.stderr);
  return r.stdout.trim();
};
await runGit('init', '-b', 'main');
await runGit('config', 'user.name', 'Clab test');
await runGit('config', 'user.email', 'test@example.invalid');
await fs.writeFile(path.join(workspace, 'README.md'), 'baseline\n');
const baseline = Array.from({ length: 36 }, (_, index) => 'line ' + (index + 1));
const twoHunks = 'multi [差异].txt';
await fs.writeFile(path.join(workspace, twoHunks), baseline.join('\n') + '\n');
await runGit('add', '-A');
await runGit('commit', '-m', 'fixture');
const agentGet = registry.get.bind(registry);
registry.get = id => {
  const agent = agentGet(id);
  return ['codex', 'workbuddy'].includes(id) && agent
    ? { ...agent, status: { ...agent.status, availability: 'ready' } } : agent;
};
registry.needsProbe = () => false;
registry.probeAll = async () => [];
registry.prewarm = () => {};
const executedSteps = [];
const steppedWorkspace = path.join(fixture, 'steps');
await fs.mkdir(steppedWorkspace);
// A temp directory inside an ignored parent worktree inherits that repository's exclusions.
const steppedGit = await git(['init', '-b', 'main'], steppedWorkspace);
assert.ok(steppedGit.ok, steppedGit.stderr);
registry.stream = async function* (id, { prompt, cwd, resumeToken }) {
  if (prompt.endsWith('定时回合验证')) {
    assert.match(prompt, /CLAB_SCHEDULE_BLOCKED/);
    assert.notEqual(resumeToken, 'failed-schedule-thread');
    assert.doesNotMatch(prompt, /这次必须失败/);
  }
  if (prompt.endsWith('SCHEDULE_TOOL_FAILURE')) {
    yield { type: 'tool', id: 'check', name: 'Bash', input: { command: 'fixture' } };
    yield { type: 'tool_result', toolId: 'check', isError: true,
      content: 'CLAB_SCHEDULE_BLOCKED: spawn EPERM\n{"status":"error"}' };
    yield { type: 'text', content: '未确认到账。' };
    yield { type: 'done' };
    return;
  }
  const step = [...prompt.matchAll(/本步指令：\n(STEP_FIXTURE_\d)/g)].at(-1)?.[1];
  if (step) {
    executedSteps.push(step);
    const file = path.join(cwd, 'step-one.txt');
    if (step === 'STEP_FIXTURE_1') await fs.writeFile(file, 'checkpointed output');
    if (step === 'STEP_FIXTURE_2') {
      assert.equal(await fs.readFile(file, 'utf8'), 'checkpointed output');
      if (executedSteps.filter(item => item === step).length === 1) {
        await fs.writeFile(path.join(cwd, 'step-two-partial.bin'), Buffer.from([0, 2, 4]));
        yield { type: 'text', content: 'CLAB_SCHEDULE_BLOCKED: Step two fails once' };
        yield { type: 'done', tokens: 12 };
        return;
      }
    }
    yield { type: 'text', content: 'Saved result for ' + step };
    yield { type: 'done', tokens: 12 };
    return;
  }
  if (prompt.includes('WORKTREE_FIXTURE')) {
    await fs.writeFile(path.join(cwd, id + '.txt'), 'isolated result ' + id + '\n');
    await fs.writeFile(path.join(cwd, 'README.md'), 'worktree ' + id + '\n');
    if (id === 'codex') {
      const changed = [...baseline];
      changed[1] = 'first change';
      changed[27] = 'second change';
      await fs.writeFile(path.join(cwd, twoHunks), changed.join('\n') + '\n');
    }
  }
  if (prompt.includes('这次必须失败')) {
    if (!prompt.includes('请继续上一次失败或中断的定时任务。')) {
      yield { type: 'init', resumeToken: 'failed-schedule-thread' };
      yield { type: 'error', message: '故意失败的定时任务' };
      return;
    }
  }
  if (prompt.includes('SCHEDULE_WORKTREE_FIXTURE')) {
    const partial = path.join(cwd, 'schedule-progress.txt');
    if (prompt.includes('请继续上一次失败或中断的定时任务。')) {
      assert.equal(await fs.readFile(partial, 'utf8'), id);
      await fs.writeFile(partial, 'continued ' + id);
    } else {
      await fs.writeFile(partial, id);
      yield { type: 'error', message: '并行执行失败，已保留文件' };
      return;
    }
  }
  yield { type: 'text', content: prompt.includes('CLAB_TASK_RESULT') ? '任务结果\nCLAB_TASK_RESULT: done' : '已处理测试消息' };
  yield { type: 'done', tokens: 12 };
};

const notifications = [];
const webhook = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  notifications.push(JSON.parse(raw));
  res.writeHead(200).end();
}).listen(0, '127.0.0.1');
await once(webhook, 'listening');
const server = startServer();
if (!server.listening) await once(server, 'listening');
const port = server.address().port;
const origin = 'http://127.0.0.1:' + port;
const local = { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN };
async function request(route, { body, method = body ? 'POST' : 'GET', headers = local, status = 200 } = {}) {
  const r = await fetch(origin + route, { method, headers: { 'Content-Type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(12000) });
  const text = await r.text();
  assert.equal(r.status, status, route + ' ' + text.slice(0, 900));
  return r.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text;
}
async function waitFor(test, label, { timeout = 6500, interval = 50 } = {}) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await test();
    if (value) return value;
    await delay(interval);
  }
  throw new Error('Timed out: ' + label);
}
const scheduleState = async id => (await request('/api/schedules')).tasks.find(task => task.id === id);
const history = async (id, status) => waitFor(async () => {
  const task = await scheduleState(id);
  return task.runs?.find(run => run.status === status);
}, id + ' ' + status);
const schedulesStore = path.join(process.env.CLAB_DATA_DIR, 'schedules.json');

async function openScheduleDialog(page) {
  await page.locator('[data-conversation-add]').click();
  await page.locator('[data-conversation-add-menu]').getByRole('button', { name: '定时任务' }).click();
  return page.locator('[data-schedule-dialog]');
}

async function verifyScheduleUi(page, sessionId) {
  const dialog = await openScheduleDialog(page);
  const advanced = dialog.getByRole('button', { name: '高级设置', exact: true });
  const clock = dialog.locator('[data-schedule-time]');
  const mode = dialog.locator('[data-schedule-mode]');
  const done = dialog.getByRole('button', { name: '完成', exact: true });
  assert.equal(await dialog.getByRole('button', { name: '模板', exact: true }).count(), 0);
  await dialog.locator('[data-schedule-create]').click();
  await dialog.getByRole('button', { name: '使用模板', exact: true }).click();
  assert.equal(await dialog.locator('[data-schedule-template]').count(), 6);
  await dialog.locator('[data-schedule-template="summary"]').click();
  assert.equal(await dialog.locator('[data-schedule-name]').inputValue(), '项目日报');
  assert.match(await dialog.locator('[data-schedule-prompt]').inputValue(), /过去 24 小时/);
  assert.equal(await mode.getAttribute('data-value'), 'standalone');
  await clock.click();
  await dialog.getByRole('button', { name: '每天', exact: true }).click();
  await dialog.locator('input[type="time"]').fill('14:30');
  await clock.getByText('每天 14:30').waitFor();
  await dialog.getByRole('button', { name: '自定义 Cron' }).click();
  assert.equal(await dialog.locator('[data-schedule-cron]').inputValue(), '30 14 * * *');
  await done.click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.locator('[data-schedule-create]').click();
  await advanced.click();
  await dialog.getByRole('button', { name: '添加步骤', exact: true }).click();
  await dialog.getByRole('textbox', { name: '第 2 步', exact: true }).fill('第二步的指令');
  await dialog.getByRole('button', { name: '移除第 2 步', exact: true }).click();
  await pickEnum(dialog.getByRole('combobox', { name: '目标会话' }), sessionId);
  await dialog.locator('[data-schedule-name]').fill('项目日报');
  await pickEnum(mode, 'standalone');
  await advanced.click();
  await dialog.getByLabel('仅失败时通知').check();
  await clock.click();
  await pickEnum(dialog.getByRole('combobox', { name: '定时方式' }), 'once');
  const timeZone = 'Asia/Shanghai';
  await dialog.getByLabel('时区').fill(timeZone);
  const runAt = Math.ceil((Date.now() + 25_000) / 60_000) * 60_000;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(runAt).map(({ type, value }) => [type, value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}`;
  await dialog.getByLabel('运行日期和时间').fill(date + 'T' + time);
  await dialog.locator('[data-schedule-preview]').filter({ hasText: date + ' ' + time }).waitFor();
  await done.click();
  const originalPrompt = '定时到点验证（初始指令）';
  const editedPrompt = '定时到点验证（已保存的指令）';
  await dialog.locator('[data-schedule-prompt]').fill(originalPrompt);
  const save = dialog.locator('[data-schedule-save]');
  assert.ok(await save.isEnabled(), 'The completed schedule form must be saveable');
  const [created] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/schedules') && response.request().method() === 'POST'),
    save.click(),
  ]);
  assert.equal(created.status(), 200);
  const { task } = await created.json();
  assert.equal(task.sessionId, sessionId);
  assert.equal(task.name, '项目日报');
  assert.equal(task.mode, 'standalone');
  assert.equal(task.notifyOnFailureOnly, true);
  assert.deepEqual(task.timing, { kind: 'once', runAt, timeZone });
  assert.equal(task.nextRunAt, runAt);
  assert.equal(task.enabled, true);
  const row = dialog.locator(`[data-schedule-row="${task.id}"]`);
  await row.getByTitle(originalPrompt, { exact: true }).waitFor();
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await mode.getAttribute('data-value'), 'standalone');
  assert.equal(await dialog.locator('[data-schedule-name]').inputValue(), task.name);
  await clock.click();
  assert.equal(await dialog.getByRole('combobox', { name: '定时方式' }).getAttribute('data-value'), 'once');
  assert.equal(await dialog.getByLabel('运行日期和时间').inputValue(), date + 'T' + time);
  await done.click();
  await dialog.locator('[data-schedule-prompt]').fill(editedPrompt);
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/schedules/' + task.id) && response.request().method() === 'PATCH'),
    save.click(),
  ]);
  assert.equal(saved.status(), 200);
  assert.equal((await saved.json()).task.nextRunAt, runAt);
  await row.getByTitle(editedPrompt, { exact: true }).waitFor();
  assert.equal((await scheduleState(task.id)).prompt, editedPrompt);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openScheduleDialog(page);
  await row.getByTitle(editedPrompt, { exact: true }).waitFor();
  const preRun = await scheduleState(task.id);
  assert.equal(preRun.runs?.length ?? 0, 0, 'The UI must save the schedule before its first run');
  assert.equal(preRun.nextRunAt, runAt);
  console.log(`Schedule saved and reloaded. Waiting for the timer at ${date} ${time} ${timeZone}.`);
  const triggered = await waitFor(async () => (await scheduleState(task.id)).runs?.find(run => run.status !== 'running'),
    'single run triggered by the live timer', { timeout: 110_000, interval: 300 });
  assert.equal(triggered.trigger, 'timer');
  assert.equal(triggered.status, 'ok', triggered.error);
  assert.ok(triggered.startedAt >= runAt && triggered.startedAt - runAt <= 30_000, 'Timer fired in the polling window');
  const completed = await scheduleState(task.id);
  assert.equal(completed.enabled, false, 'A single run must disable itself after firing');
  assert.equal(completed.nextRunAt, undefined);
  assert.equal(completed.runs.length, 1);
  assert.ok(triggered.sessionId && triggered.sessionId !== sessionId);
  const { messages } = await request('/api/sessions/' + triggered.sessionId);
  assert.equal(messages.length, 2);
  assert.ok(!(await request('/api/sessions/' + sessionId)).messages.some(m => m.content === editedPrompt));
  assert.ok(!notifications.some(event => event.text.includes('/remote/chat/' + triggered.sessionId)));
  assert.equal(messages.filter(message => message.role === 'user' && message.content === editedPrompt).length, 1);
  assert.ok(!messages.some(message => message.role === 'user' && message.content === originalPrompt));
  assert.ok(messages.some(message => message.id === triggered.messageId && message.role === 'assistant' && message.content === '已处理测试消息'));
  await dialog.getByRole('button', { name: '刷新定时任务' }).click();
  await row.getByText('运行记录', { exact: true }).click();
  const runRow = row.locator(`[data-schedule-run="${triggered.id}"]`);
  assert.match(await runRow.innerText(), /定时，完成/);
  await dialog.getByRole('button', { name: '最近运行' }).click();
  const recent = dialog.locator(`[data-schedule-recent] [data-schedule-run="${triggered.id}"]`);
  await recent.getByText('项目日报', { exact: true }).waitFor();
  await recent.getByRole('button', { name: '查看结果' }).click();
  await page.waitForURL(url => url.pathname === '/chat/' + triggered.sessionId && url.hash === '#msg-' + triggered.messageId);
  const result = page.locator(`[data-message-id="${triggered.messageId}"]`);
  await result.getByText('已处理测试消息', { exact: true }).waitFor();
  console.log(`PASS schedule UI: created, edited, restored after reload, fired once ${triggered.startedAt - runAt} ms after the target time, and opened the saved result`);

  const device = { id: 'test-remote', name: '项目工作站 SSH' };
  await page.route('**/api/ssh-schedules/hosts', route => route.fulfill({ json: { hosts: [device] } }));
  await page.route('**/api/ssh-schedules/hosts/test-remote**', route => route.fulfill({
    json: { tasks: [], supportsScheduleModes: true, sessions: [{ id: 'remote', title: '远程工作', kind: 'direct' }] },
  }));
  await page.locator('[data-chat-more] summary').click();
  await page.locator('[data-chat-schedule]').click();
  await dialog.locator('[data-schedule-empty]').waitFor();
  assert.equal(await dialog.locator('[data-schedule-host], [data-schedule-template]').count(), 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  await page.goto(origin + '/settings');
  const search = page.locator('.settings-find input');
  await search.fill('定时任务');
  await search.press('Enter');
  const settings = page.locator('[data-settings-panel="schedules"]');
  const savedRow = settings.locator(`[data-schedule-row="${task.id}"]`);
  await savedRow.waitFor();
  assert.equal(await dialog.count(), 0);
  const host = settings.locator('[data-schedule-host]');
  await pickEnum(host, device.id);
  await settings.locator('[data-schedule-empty]').waitFor();
  assert.equal(await savedRow.count(), 0);
  await settings.locator('[data-schedule-create]').click();
  await settings.getByText(/任务在「项目工作站 SSH」上运行/).waitFor();
  assert.equal(await host.count(), 0);
  await pickEnum(settings.locator('[data-schedule-source]'), 'remote');
  await settings.getByRole('button', { name: '取消', exact: true }).click();
  await pickEnum(host, '');
  await savedRow.waitFor();
  await settings.getByRole('button', { name: '最近运行' }).click();
  await settings.locator(`[data-schedule-run="${triggered.id}"]`).getByRole('button', { name: '查看结果' }).click();
  await page.waitForURL(url => url.pathname === '/chat/' + triggered.sessionId && url.hash === '#msg-' + triggered.messageId);
  console.log('PASS schedule settings: scoped chat, search, local/SSH isolation and result navigation');
}

let browser;
let githubFixture;
try {
  const { session: direct } = await request('/api/sessions', { body: { title: '竞品验收对话', agentId: 'codex', cwd: workspace } });
  assert.equal((await request('/api/sessions/' + direct.id + '/workspace-git/status')).branch, 'main');
  const zonedMorning = readScheduleTiming({ kind: 'cron', timeZone: 'America/New_York', cron: '30 2 * * *' });
  assert.equal(nextScheduleAt(zonedMorning, Date.parse('2026-03-08T00:00:00Z')), Date.parse('2026-03-09T06:30:00Z'));
  const repeated = readScheduleTiming({ kind: 'cron', timeZone: 'America/New_York', cron: '30 1 * * *' });
  assert.equal(nextScheduleAt(repeated, Date.parse('2026-11-01T04:00:00Z')), Date.parse('2026-11-01T05:30:00Z'));
  assert.equal(nextScheduleAt(repeated, Date.parse('2026-11-01T05:31:00Z')), Date.parse('2026-11-02T06:30:00Z'));
  const onceDraft = { kind: 'once', timeZone: 'Asia/Shanghai', localDateTime: '2090-02-10T09:15' };
  const oncePreview = await request('/api/schedules/preview', { body: { timing: onceDraft } });
  assert.deepEqual(oncePreview.runs, ['2090-02-10T01:15:00.000Z']);
  await request('/api/schedules/preview', { body: {
    timing: { kind: 'once', timeZone: 'America/New_York', localDateTime: '2026-03-08T02:30' },
  }, status: 400 });
  const { task: onceTask } = await request('/api/schedules', { body: {
    sessionId: direct.id, prompt: '单次定时任务', timing: onceDraft, catchUp: true, enabled: false,
  } });
  const every = { kind: 'interval', everyMinutes: 35 };
  const { task: intervalTask } = await request('/api/schedules', { body: {
    sessionId: direct.id, prompt: '固定间隔测试', timing: every, enabled: false,
  } });
  assert.equal(intervalTask.nextRunAt - intervalTask.createdAt, 35 * 60_000);
  const { task: editedInterval } = await request('/api/schedules/' + intervalTask.id, {
    method: 'PATCH', body: { prompt: '修改文案', timing: every },
  });
  assert.equal(editedInterval.nextRunAt, intervalTask.nextRunAt);
  const { task: timed } = await request('/api/schedules', { body: {
    sessionId: direct.id, cron: '0 9 * * *', prompt: '定时回合验证', catchUp: true,
  } });
  const { task: missed } = await request('/api/schedules', { body: {
    sessionId: direct.id, cron: '0 9 * * *', prompt: '跳过的消息',
  } });
  const { task: failing } = await request('/api/schedules', { body: {
    sessionId: direct.id, cron: '0 9 * * *', prompt: '这次必须失败', enabled: false,
  } });
  await request('/api/notify/config', { method: 'PUT', body: {
    kind: 'generic', url: 'http://127.0.0.1:' + webhook.address().port,
    workflowNotifications: true, workflowBaseUrl: 'https://clab.example.invalid',
  } });
  await request('/api/schedules/' + timed.id + '/run', { method: 'POST', status: 202 });
  const result = await history(timed.id, 'ok');
  assert.ok(result.messageId);
  assert.equal(result.trigger, 'manual');
  assert.equal(result.sessionId, direct.id);
  assert.equal((await scheduleState(timed.id)).nextRunAt, timed.nextRunAt);
  await waitFor(() => notifications.find(event => event.text.includes('/remote/chat/' + direct.id)), 'workflow IM notification');
  await request('/api/schedules/' + failing.id + '/run', { method: 'POST', status: 202 });
  const failedRun = await history(failing.id, 'error');
  assert.match(failedRun.error, /故意失败/);
  assert.ok(failedRun.messageId);
  await waitFor(async () => !(await scheduleState(failing.id)).runtime.running, 'scheduler release');
  stopScheduler();
  const schedules = JSON.parse(await fs.readFile(schedulesStore, 'utf8'));
  for (const task of schedules.filter(task => task.enabled)) task.nextRunAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
  await fs.writeFile(schedulesStore, JSON.stringify(schedules));
  startScheduler({ port });
  const catchup = await waitFor(async () => (await scheduleState(timed.id)).runs.find(run => run.trigger === 'catchup' && run.status === 'ok'), 'catch-up');
  assert.ok(catchup.messageId);
  await history(missed.id, 'missed');
  let messages = (await request('/api/sessions/' + direct.id)).messages;
  assert.equal(messages.filter(row => row.content === '定时回合验证').length, 2);
  assert.ok(!messages.some(row => row.content === '跳过的消息'));
  stopScheduler();
  const expireOnce = JSON.parse(await fs.readFile(schedulesStore, 'utf8'));
  const onceRow = expireOnce.find(row => row.id === onceTask.id);
  onceRow.enabled = true;
  onceRow.timing.runAt = onceRow.nextRunAt = Date.now() - 60_000;
  await fs.writeFile(schedulesStore, JSON.stringify(expireOnce));
  startScheduler({ port });
  assert.equal((await history(onceTask.id, 'ok')).trigger, 'catchup');
  assert.equal((await scheduleState(onceTask.id)).enabled, false);
  assert.equal((await scheduleState(onceTask.id)).nextRunAt, undefined);
  await request('/api/schedules/' + onceTask.id, { method: 'PATCH', body: { enabled: true }, status: 400 });

  await request('/api/schedules/' + failing.id, { method: 'PATCH', body: { prompt: '修改了下次的定时指令' } });
  const resumePath = '/api/schedules/' + failing.id + '/runs/' + failedRun.id + '/resume';
  await request(resumePath, { method: 'POST', status: 202 });
  const resumed = await history(failing.id, 'ok');
  assert.equal(resumed.resumedFrom, failedRun.id);
  assert.equal(resumed.trigger, 'resume');
  assert.equal((await scheduleState(failing.id)).nextRunAt, failing.nextRunAt);
  await request(resumePath, { method: 'POST', status: 409 });
  const resumptions = (await request('/api/sessions/' + direct.id)).messages
    .filter(row => row.role === 'user' && row.content.startsWith('请继续上一次失败'));
  assert.equal(resumptions.length, 1);
  assert.match(resumptions[0].content, /原任务指令：\n这次必须失败/);
  assert.doesNotMatch(resumptions[0].content, /修改了下次的定时指令/);

  await waitFor(async () => !(await scheduleState(failing.id)).runtime.running, 'schedule resume release');
  const { task: toolFailure } = await request('/api/schedules', { body: {
    sessionId: direct.id, cron: '0 9 * * *', prompt: 'SCHEDULE_TOOL_FAILURE', enabled: false,
  } });
  await request('/api/schedules/' + toolFailure.id + '/run', { method: 'POST', status: 202 });
  assert.equal((await history(toolFailure.id, 'error')).error, 'spawn EPERM');
  await waitFor(async () => !(await scheduleState(toolFailure.id)).runtime.running, 'tool failure release');
  const interruptedStore = JSON.parse(await fs.readFile(schedulesStore, 'utf8'));
  const interrupted = interruptedStore.find(row => row.id === failing.id);
  const interruptionId = '8f31a594-2c65-40b0-8ae4-eac99719c092';
  interrupted.runs.unshift({ id: interruptionId, trigger: 'timer', status: 'running', startedAt: Date.now() });
  stopScheduler();
  await fs.writeFile(schedulesStore, JSON.stringify(interruptedStore));
  startScheduler({ port });
  assert.equal((await scheduleState(failing.id)).runs.find(run => run.id === interruptionId).status, 'error');

  const { session: stepSession } = await request('/api/sessions', { body: {
    title: '步骤恢复验证', agentId: 'codex', cwd: steppedWorkspace, permissionMode: 'plan', reasoningEffort: 'high',
  } });
  const { task: stepTask } = await request('/api/schedules', { body: {
    name: '独立步骤', mode: 'standalone', notifyOnFailureOnly: true,
    sessionId: stepSession.id, prompt: 'STEP_FIXTURE_1', steps: ['STEP_FIXTURE_2', 'STEP_FIXTURE_3'], cron: '0 9 * * *',
  } });
  const stepPath = '/api/schedules/' + stepTask.id;
  await request(stepPath, { method: 'PATCH', body: { mode: 'invalid' }, status: 400 });
  await request(stepPath, { method: 'PATCH', body: { notifyOnFailureOnly: 'false' }, status: 400 });
  await request(stepPath, { method: 'PATCH', body: { steps: ['  '] }, status: 400 });
  const longStep = '内容'.repeat(2000);
  const { task: longest } = await request('/api/schedules', { body: {
    sessionId: stepSession.id, prompt: longStep, steps: Array(9).fill(longStep), cron: '0 9 * * *',
  } });
  assert.equal(longest.steps.length, 9);
  await request('/api/schedules/' + longest.id, { method: 'DELETE' });
  await request(stepPath + '/run', { method: 'POST', status: 202 });
  const partialRun = await history(stepTask.id, 'error');
  assert.ok(partialRun.sessionId && partialRun.sessionId !== stepSession.id);
  const { session: runChat } = await request('/api/sessions/' + partialRun.sessionId);
  assert.match(runChat.title, /^独立步骤/);
  assert.equal(runChat.permission_mode, 'plan');
  assert.equal(runChat.reasoning_effort, 'high');
  assert.equal(runChat.cwd, steppedWorkspace);
  await waitFor(() => notifications.some(event => event.text.includes('/remote/chat/' + partialRun.sessionId)), 'failure notification');
  assert.deepEqual(partialRun.steps.map(step => step.status), ['ok', 'error', 'pending']);
  const { items: attention } = await request('/api/schedules/attention');
  const blockedSchedule = attention.find(item => item.taskId === stepTask.id);
  assert.equal(blockedSchedule.run.error, 'Step two fails once');
  assert.deepEqual(blockedSchedule.artifacts.map(file => file.path).sort(), ['step-one.txt', 'step-two-partial.bin']);
  for (const artifact of blockedSchedule.artifacts) {
    const output = await fetch(origin + stepPath + '/runs/' + partialRun.id + '/artifacts/' + artifact.id, { headers: local });
    assert.equal(output.status, 200, artifact.path);
    assert.deepEqual(Buffer.from(await output.arrayBuffer()), await fs.readFile(path.join(steppedWorkspace, artifact.path)));
  }
  assert.equal('input' in partialRun, false);
  assert.deepEqual(executedSteps, ['STEP_FIXTURE_1', 'STEP_FIXTURE_2']);
  await request(stepPath, { method: 'PATCH', body: { steps: ['Changed future step'], mode: 'thread' } });
  await request(stepPath + '/runs/' + partialRun.id + '/resume', { method: 'POST', status: 202 });
  const recoveredSteps = await history(stepTask.id, 'ok');
  assert.equal(recoveredSteps.sessionId, partialRun.sessionId);
  assert.equal((await request('/api/sessions/' + stepSession.id)).messages.length, 0);
  assert.deepEqual(recoveredSteps.steps.map(step => step.status), ['ok', 'ok', 'ok']);
  assert.equal(recoveredSteps.steps[0].messageId, partialRun.steps[0].messageId);
  assert.deepEqual(executedSteps, ['STEP_FIXTURE_1', 'STEP_FIXTURE_2', 'STEP_FIXTURE_2', 'STEP_FIXTURE_3']);

  // The worker finished step two, but the host died before the scheduler recorded it as complete.
  await waitFor(async () => !(await scheduleState(stepTask.id)).runtime.running, 'multi-step schedule release');
  const beforeCrash = JSON.parse(await fs.readFile(schedulesStore, 'utf8'));
  const crashTask = beforeCrash.find(row => row.id === stepTask.id);
  const simulatedCrashId = '5f406b3b-2b14-48ae-becf-017d9241ef31';
  const pendingWriteId = '7c3fd45f-c88b-4314-8fde-9182c50169a6';
  const recorded = crashTask.runs.find(run => run.id === recoveredSteps.id);
  crashTask.runs.unshift({ ...recorded, id: simulatedCrashId, resumedFrom: undefined, status: 'running', startedAt: Date.now(),
    steps: [recorded.steps[0], { status: 'running', attemptId: pendingWriteId }, { status: 'pending' }] });
  reserveScheduleStep(recorded.sessionId, pendingWriteId);
  completeScheduleStep(recorded.sessionId, pendingWriteId, recorded.steps[1].messageId);
  setScheduleReservation(recorded.sessionId);
  stopScheduler();
  await fs.writeFile(schedulesStore, JSON.stringify(beforeCrash));
  startScheduler({ port });
  const recoveredAfterCrash = (await scheduleState(stepTask.id)).runs.find(run => run.id === simulatedCrashId);
  assert.deepEqual(recoveredAfterCrash.steps.map(step => step.status), ['ok', 'ok', 'pending']);
  await request(stepPath + '/runs/' + simulatedCrashId + '/resume', { method: 'POST', status: 202 });
  const afterCrash = await waitFor(async () => (await scheduleState(stepTask.id)).runs
    .find(run => run.resumedFrom === simulatedCrashId && run.status === 'ok'), 'recovery via durable step receipt');
  assert.equal(afterCrash.steps[1].messageId, recorded.steps[1].messageId);
  assert.deepEqual(executedSteps, ['STEP_FIXTURE_1', 'STEP_FIXTURE_2', 'STEP_FIXTURE_2', 'STEP_FIXTURE_3', 'STEP_FIXTURE_3']);

  const { task: fresh } = await request('/api/schedules', { body: {
    sessionId: direct.id, mode: 'standalone', name: '每日摘要', prompt: 'STANDALONE_FIXTURE',
    cron: '0 9 * * *', enabled: false, notifyOnFailureOnly: true,
  } });
  const visitedChats = new Set([direct.id]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { run } = await request('/api/schedules/' + fresh.id + '/run', { method: 'POST', status: 202 });
    assert.ok(run.sessionId && !visitedChats.has(run.sessionId));
    visitedChats.add(run.sessionId);
    await waitFor(async () => !(await scheduleState(fresh.id)).runtime.running, 'independent run release');
    const completed = (await scheduleState(fresh.id)).runs.find(record => record.id === run.id);
    assert.equal(completed.status, 'ok', completed.error);
    const output = await request('/api/sessions/' + run.sessionId);
    assert.deepEqual(output.messages.map(message => message.content), ['STANDALONE_FIXTURE', '已处理测试消息']);
    assert.equal(output.messages[1].id, completed.messageId);
  }
  await request('/api/schedules/' + fresh.id, { method: 'DELETE' });
  assert.ok(!notifications.some(event => event.text.includes('每日摘要')));

  if (process.env.CLAB_TEST_WEB_DIR) {
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    const page = await browser.newPage({ extraHTTPHeaders: local });
    await page.route('**/api/models', route => route.fulfill({ json: { models: [] } }));
    await page.route('**/api/check-login', route => route.fulfill({ json: { isLoggedIn: false, method: 'none' } }));
    await page.goto(origin + '/chat/' + direct.id);
    await verifyScheduleUi(page, direct.id);
    await page.close();
  }

  const binding = await request('/api/im/bindings', { body: { owner: 'session', id: direct.id }, status: 201 });
  const incoming = '/api/im/replies/' + binding.id;
  const bearer = { authorization: 'Bearer ' + binding.token };
  const reply = { eventId: 'conversation-event-1', text: '从 IM 补充要求' };
  await request(incoming, { body: reply, status: 401 });
  await request(incoming, { body: reply, headers: bearer, status: 202 });
  const receipt = await waitFor(async () => {
    const value = await request(incoming + '/' + reply.eventId, { headers: bearer });
    return value.status === 'ok' && value;
  }, 'IM conversation reply');
  assert.equal(receipt.sessionId, direct.id);
  assert.equal(receipt.result, '已处理测试消息');
  await request(incoming, { body: reply, headers: bearer });
  messages = (await request('/api/sessions/' + direct.id)).messages;
  assert.equal(messages.filter(row => row.content === reply.text).length, 1);
  await request('/api/im/bindings/' + binding.id, { method: 'DELETE', status: 204 });
  await request(incoming + '/' + reply.eventId, { headers: bearer, status: 401 });

  const { project } = await request('/api/projects', { body: { cwd: workspace, name: '竞品能力验收' } });
  const { task } = await request('/api/projects/' + project.id + '/tasks', { body: { title: 'IM 改派最小任务' } });
  const taskBinding = await request('/api/im/bindings', { body: { owner: 'task', id: task.id }, status: 201 });
  const taskHeaders = { authorization: 'Bearer ' + taskBinding.token };
  const taskIngress = '/api/im/replies/' + taskBinding.id;
  await request(taskIngress, { body: { eventId: 'task-assign-1', text: '补充要求', agentId: 'codex' }, headers: taskHeaders, status: 202 });
  const completedTask = await waitFor(async () => {
    const value = await request(taskIngress + '/task-assign-1', { headers: taskHeaders });
    return value.status === 'ok' && value;
  }, 'IM assigned task');
  assert.match(completedTask.result, /任务结果/);
  assert.equal(completedTask.task.desktopPath, `/projects/${project.id}?task=${task.id}`);
  assert.equal(new URL(completedTask.task.url).searchParams.get('task'), task.id);
  assert.equal(completedTask.reviewRequired, true);
  const { connectProjectAttention, connectProjectTask } = await import('../server/project-task-runs.ts');
  assert.ok(connectProjectAttention().includes(task.id));
  assert.equal(connectProjectTask(task.id).run.id, completedTask.runId);
  await waitFor(() => notifications.some(payload => JSON.stringify(payload).includes(completedTask.task.url)), 'IM original task link');
  assert.ok(completedTask.sessionId);
  const { workspaces: taskWorkspaces } = await request('/api/review-workspaces?owner=task&id=' + task.id);
  assert.equal(taskWorkspaces[0].sessionId, completedTask.sessionId);

  const members = ['codex', 'workbuddy'];
  const { session: group } = await request('/api/sessions', { body: {
    title: '并行工作树', kind: 'group', agentIds: members, cwd: workspace, orchestration: 'broadcast',
  } });
  const stream = await request('/api/group-chat', { body: {
    sessionId: group.id, message: 'WORKTREE_FIXTURE', agentIds: members, orchestration: 'broadcast',
    worktree: true, reviewWorktrees: true,
  } });
  assert.match(stream, /工作树已保留/);
  const { workspaces } = await request('/api/review-workspaces?owner=group&id=' + group.id);
  assert.equal(workspaces.length, 2);
  assert.equal(await runGit('status', '--porcelain'), '');
  const selected = workspaces.find(row => row.agentId === 'codex');
  const second = workspaces.find(row => row.agentId === 'workbuddy');
  const selectedPath = '/api/review-workspaces/' + selected.id;
  const secondPath = '/api/review-workspaces/' + second.id;
  let changes = await request(selectedPath);
  assert.deepEqual(changes.files.sort(), ['README.md', 'codex.txt', twoHunks]);
  assert.match(changes.patch, /\+isolated result codex/);
  await request(selectedPath + '/commit', { body: { revision: 'stale' }, status: 409 });
  const fileOf = (filepath) => request(selectedPath + '/file?path=' + encodeURIComponent(filepath));
  const changeIndex = (action, file, hunkId, status = 200) => request(selectedPath + '/' + action, {
    body: { path: file.path, revision: file.revision, hunkId }, status,
  });
  const file = await fileOf(twoHunks);
  assert.equal(file.unstaged.hunks.length, 2);
  await changeIndex('stage', file, file.unstaged.hunks[1].id);
  await changeIndex('stage', file, file.unstaged.hunks[0].id, 409);
  const mixed = await fileOf(twoHunks);
  assert.match(mixed.staged.patch, /second change/);
  assert.match(mixed.unstaged.patch, /first change/);
  await changeIndex('unstage', mixed, mixed.staged.hunks[0].id);
  const reverted = await fileOf(twoHunks);
  assert.equal(reverted.unstaged.hunks.length, 2);
  await changeIndex('stage', reverted, reverted.unstaged.hunks[1].id);
  await changeIndex('stage', await fileOf('codex.txt'));
  changes = await request(selectedPath);
  await request(selectedPath + '/commit', { body: {
    revision: changes.revision, commitMode: 'staged', message: 'Only staged changes',
  } });
  const storedFile = await git(['show', 'HEAD:' + twoHunks], selected.directory);
  assert.match(storedFile.stdout, /second change/);
  assert.doesNotMatch(storedFile.stdout, /first change/);
  changes = await request(selectedPath);
  assert.ok(changes.unstagedFiles.includes(twoHunks));
  const partial = await request(selectedPath + '/merge', { body: { revision: changes.revision, commitMode: 'existing' } });
  assert.equal(partial.status, 'ready');
  assert.doesNotMatch(await fs.readFile(path.join(workspace, twoHunks), 'utf8'), /first change/);
  changes = await request(selectedPath);
  await request(selectedPath + '/commit', { body: { revision: changes.revision } });
  await request(selectedPath + '/merge', { body: { revision: (await request(selectedPath)).revision } });
  assert.match(await fs.readFile(path.join(workspace, 'codex.txt'), 'utf8'), /isolated result codex/);
  const conflict = await request(secondPath + '/merge', { body: { revision: (await request(secondPath)).revision }, status: 409 });
  assert.match(conflict.error, /README.md/);
  assert.equal(await runGit('status', '--porcelain'), '');
  const continued = await request(secondPath + '/continue', { method: 'POST', status: 201 });
  assert.equal((await request('/api/sessions/' + continued.sessionId)).session.cwd, second.directory);
  await runGit('remote', 'add', 'origin', 'https://github.com/example/clab-fixture.git');
  assert.equal((await request(secondPath)).canOpenPullRequest, true);
  await runGit('remote', 'set-url', '--push', 'origin', 'https://github.com/example/another-repo.git');
  assert.equal((await request(secondPath)).canOpenPullRequest, false);
  await runGit('remote', 'set-url', '--push', 'origin', 'https://github.com/example/clab-fixture.git');
  const fakeUrl = 'https://github.com/example/clab-fixture/pull/23';
  const calls = [];
  const submitPr = async (exists) => createWorkspacePullRequest('example/clab-fixture', second.branch, second.directory,
    { base: 'main', title: 'Review patch', body: 'A detailed\nsummary', draft: true },
    async () => { calls.push('git push'); }, async (args, _cwd, body) => {
      calls.push(args.slice(0, 2).join(' '));
      if (args[1] === 'list') return JSON.stringify(exists ? [{ url: fakeUrl }] : []);
      if (args[0] === 'api') return 'main';
      assert.ok(args.includes('--draft') && args.includes('--head') && args.includes(second.branch));
      assert.equal(body, 'A detailed\nsummary');
      return fakeUrl;
    });
  assert.equal(await submitPr(false), fakeUrl);
  assert.deepEqual(calls, ['pr list', 'api repos/example/clab-fixture/branches/main', 'git push', 'pr create']);
  calls.length = 0;
  assert.equal(await submitPr(true), fakeUrl);
  assert.deepEqual(calls, ['pr list', 'git push']);

  const github = express();
  github.use(express.json());
  const originalHead = 'a'.repeat(40);
  let githubHead = originalHead;
  let checkOutcome = 'SUCCESS';
  let submitted;
  registerPullRequestReview(github, '/pull-requests', async () => ({ repository: 'example/clab-fixture', directory: workspace }),
    async (args, _dir, input) => {
      if (args[1] === 'list') return JSON.stringify([{ number: 23, title: 'Review fixture' }]);
      if (args[1] === 'view') return JSON.stringify({ number: 23, state: 'OPEN', headRefOid: githubHead, changedFiles: 1,
        statusCheckRollup: [{ name: 'CI', conclusion: checkOutcome }], latestReviews: [] });
      if (args[1] === '--method') {
        submitted = JSON.parse(input);
        return args[2] === 'PUT' ? JSON.stringify({ merged: true, sha: 'c'.repeat(40) }) : '{}';
      }
      if (args[1].includes('/issues/23/comments?')) return '[]';
      if (args[1].includes('/pulls/23/comments?')) return JSON.stringify([
        { user: { login: 'reviewer' }, path: 'README.md', position: 1, line: 2, body: 'Update the marker' },
        { path: 'old.md', position: null, body: 'Outdated' },
      ]);
      if (args[1].includes('/pulls/23/reviews?')) return JSON.stringify([
        { user: { login: 'reviewer' }, state: 'COMMENTED', body: 'Verify the marker too' },
        { state: 'PENDING', body: 'Unsubmitted draft' },
      ]);
      if (args[1].includes('/check-runs?')) return JSON.stringify({ check_runs: [{ name: 'CI', output: { summary: 'Marker check failed' } }] });
      if (args[1].includes('/files?')) return JSON.stringify([{ filename: 'README.md', additions: 1, deletions: 1, patch: '-old\n+new' }]);
      return githubHead;
    });
  githubFixture = github.listen(0, '127.0.0.1');
  await once(githubFixture, 'listening');
  const fixtureBase = 'http://127.0.0.1:' + githubFixture.address().port + '/pull-requests';
  assert.equal((await (await fetch(fixtureBase)).json())[0].number, 23);
  assert.equal((await (await fetch(fixtureBase + '/23')).json()).statusCheckRollup[0].conclusion, 'SUCCESS');
  assert.match((await (await fetch(fixtureBase + '/23/files?head=' + originalHead)).json())[0].patch, /\+new/);
  const review = () => fetch(fixtureBase + '/23/review', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repository: 'example/clab-fixture', head: originalHead, event: 'REQUEST_CHANGES', body: 'Review fixture' }) });
  const merge = () => fetch(fixtureBase + '/23/merge', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repository: 'example/clab-fixture', head: originalHead, method: 'squash' }) });
  githubHead = 'b'.repeat(40);
  assert.equal((await review()).status, 409);
  assert.equal((await merge()).status, 409);
  assert.equal(submitted, undefined);
  assert.equal((await fetch(fixtureBase + '/23/files?head=' + originalHead)).status, 409);
  githubHead = originalHead;
  assert.equal((await review()).status, 200);
  assert.deepEqual(submitted, { commit_id: originalHead, event: 'REQUEST_CHANGES', body: 'Review fixture' });
  checkOutcome = 'FAILURE';
  const feedback = await (await fetch(fixtureBase + '/23/feedback?head=' + originalHead)).json();
  assert.deepEqual(feedback.comments.map(({ body }) => body), ['Update the marker', 'Verify the marker too']);
  assert.deepEqual([feedback.comments[0].path, feedback.comments[0].line], ['README.md', 2]);
  assert.equal(feedback.checks[0].details, 'Marker check failed');
  assert.equal((await merge()).status, 409);
  checkOutcome = 'SUCCESS';
  assert.equal((await (await merge()).json()).merged, true);
  assert.deepEqual(submitted, { sha: originalHead, merge_method: 'squash' });

  const { session: scheduledGroup } = await request('/api/sessions', { body: {
    title: '定时续跑工作树', kind: 'group', agentIds: members, cwd: workspace, orchestration: 'broadcast',
  } });
  const { task: groupSchedule } = await request('/api/schedules', { body: {
    sessionId: scheduledGroup.id, cron: '0 9 * * *', prompt: 'SCHEDULE_WORKTREE_FIXTURE',
  } });
  const groupReviewPath = '/api/review-workspaces?owner=group&id=' + scheduledGroup.id;
  await request('/api/schedules/' + groupSchedule.id + '/run', { method: 'POST', status: 202 });
  const groupFailure = await history(groupSchedule.id, 'error');
  const groupAttention = (await request('/api/schedules/attention')).items.find(item => item.run.id === groupFailure.id);
  assert.equal(groupAttention.artifacts.filter(file => file.path === 'schedule-progress.txt').length, 2);
  await waitFor(async () => !(await scheduleState(groupSchedule.id)).runtime.running, 'group schedule release');
  const originalWorktrees = (await request(groupReviewPath)).workspaces;
  assert.equal(originalWorktrees.length, 2);
  await request('/api/schedules/' + groupSchedule.id + '/runs/' + groupFailure.id + '/resume', { method: 'POST', status: 202 });
  await history(groupSchedule.id, 'ok');
  assert.deepEqual((await request(groupReviewPath)).workspaces, originalWorktrees);
  for (const worktree of originalWorktrees) {
    assert.equal(await fs.readFile(path.join(worktree.directory, 'schedule-progress.txt'), 'utf8'), 'continued ' + worktree.agentId);
  }

  const { session: cleanGroup } = await request('/api/sessions', { body: {
    title: '只聊天的群', kind: 'group', agentIds: members, cwd: workspace, orchestration: 'broadcast',
  } });
  await request('/api/group-chat', { body: {
    sessionId: cleanGroup.id, message: '请各自回复一句话', agentIds: members, orchestration: 'broadcast',
    worktree: true, reviewWorktrees: true,
  } });
  assert.equal((await request('/api/review-workspaces?owner=group&id=' + cleanGroup.id)).workspaces.length, 2);
  assert.deepEqual((await request('/api/review-workspaces?owner=group&changes=1&id=' + cleanGroup.id)).workspaces, []);

  if (process.env.CLAB_TEST_WEB_DIR) {
    await fs.appendFile(path.join(second.directory, 'README.md'), '\nA change to stage in the browser\n');
    const page = await browser.newPage({ extraHTTPHeaders: local });
    await page.route('**/api/models', route => route.fulfill({ json: { models: [] } }));
    await page.route('**/api/check-login', route => route.fulfill({ json: { isLoggedIn: false, method: 'none' } }));
    await page.goto(origin + '/chat/' + direct.id);
    const dialog = await openScheduleDialog(page);
    const multiRow = dialog.locator('[data-schedule-row="' + stepTask.id + '"]');
    await multiRow.getByText('运行记录', { exact: true }).click();
    const multiRun = multiRow.locator('[data-schedule-run="' + partialRun.id + '"]');
    await multiRun.locator('[data-schedule-step="1"][data-status="ok"]').waitFor();
    await multiRun.locator('[data-schedule-step="2"][data-status="error"]').waitFor();
    await multiRun.locator('[data-schedule-step="3"][data-status="pending"]').waitFor();
    const recoveryRow = dialog.locator('[data-schedule-row="' + failing.id + '"]');
    await recoveryRow.locator('[data-assistant-handoff="schedule"]').first().waitFor();
    const [resumeResponse] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/' + interruptionId + '/resume')),
      recoveryRow.getByRole('button', { name: '从这次续跑', exact: true }).click(),
    ]);
    assert.equal(resumeResponse.status(), 202);
    const row = dialog.locator('[data-schedule-row="' + timed.id + '"]');
    await row.getByText('运行记录', { exact: true }).click();
    await row.getByRole('button', { name: '查看结果' }).first().click();
    await page.waitForURL(url => url.hash.startsWith('#msg-'));
    await page.route(/\/workspace-git\/pull-requests(?:[/?]|$)/, async route => {
      const url = new URL(route.request().url());
      const reply = await fetch(fixtureBase + url.pathname.split('/pull-requests')[1] + url.search, {
        method: route.request().method(), headers: { 'Content-Type': 'application/json' },
        body: route.request().postData() ?? undefined,
      });
      await route.fulfill({ status: reply.status, body: await reply.text(), contentType: 'application/json' });
    });
    await page.locator('[data-workspace-toggle="expand"]').click();
    await page.getByRole('tab', { name: '改动', exact: true }).click();
    await page.getByRole('button', { name: '审查 GitHub PR', exact: true }).click();
    const prReview = page.locator('[data-pr-review]');
    await pickEnum(prReview.getByRole('combobox', { name: '打开的 PR' }), '23');
    await prReview.getByText('检查结果 1', { exact: true }).click();
    await prReview.getByText('CI SUCCESS').waitFor();
    await prReview.getByText('改动文件 1', { exact: true }).click();
    await prReview.getByRole('button', { name: /^README.md/ }).click();
    await prReview.locator('pre').filter({ hasText: '+new' }).waitFor();
    await prReview.getByText('提交审查', { exact: true }).click();
    await prReview.getByRole('textbox', { name: '审查说明' }).fill('Review through desktop UI');
    await prReview.getByRole('button', { name: '检查并提交' }).click();
    await page.getByRole('button', { name: '提交到 GitHub', exact: true }).click();
    await prReview.getByText('已提交到 GitHub', { exact: true }).waitFor();
    assert.equal(submitted.body, 'Review through desktop UI');
    await Promise.all([
      page.waitForResponse(response => response.url().includes('/api/review-workspaces?') &&
        new URL(response.url()).searchParams.get('id') === cleanGroup.id && response.ok()),
      page.goto(origin + '/chat/' + cleanGroup.id),
    ]);
    assert.equal(await page.locator('[data-worktree-review="group"]').count(), 0);
    await page.goto(origin + '/chat/' + group.id);
    await page.getByRole('button', { name: '群聊设置', exact: true }).click();
    const settings = page.locator('[data-group-settings]');
    assert.equal(await settings.getByRole('button', { name: /^审查代码改动/ }).count(), 0);
    await settings.locator('[data-group-members]').waitFor();
    assert.equal(await settings.locator('[data-group-announcement]').count(), 0);
    const moreTools = settings.getByRole('button', { name: '更多工具' });
    await moreTools.click();
    await settings.getByRole('button', { name: '本群定时任务' }).click();
    await dialog.getByRole('button', { name: '本群任务', pressed: true }).waitFor();
    assert.equal(await dialog.locator('[data-schedule-row="' + timed.id + '"]').count(), 0);
    await dialog.getByRole('button', { name: '全部任务' }).click();
    await dialog.locator('[data-schedule-row="' + timed.id + '"]').waitFor();
    await dialog.getByRole('button', { name: '本群任务' }).click();
    await dialog.locator('[data-schedule-row="' + timed.id + '"]').waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    console.log('PASS schedule recovery UI: step history, retry, and group task scope');
    await page.getByRole('button', { name: '群聊设置', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    const review = page.locator('[data-worktree-review="group"]');
    const worktreeEntry = review.getByRole('button', { name: /^审查代码改动/ });
    await worktreeEntry.waitFor();
    assert.equal(await worktreeEntry.count(), 1);
    await worktreeEntry.click();
    await review.getByRole('button', { name: /可审查/ }).filter({ hasText: second.branch }).click();
    await review.getByRole('button', { name: '在工作树中继续' }).waitFor();
    await review.getByRole('button', { name: 'README.md', exact: true }).click();
    const stagingButton = review.getByRole('button', { name: '暂存块 1', exact: true });
    await stagingButton.click();
    await review.getByRole('button', { name: '取消暂存块 1', exact: true }).click();
    await stagingButton.waitFor();
    assert.equal(await review.getByRole('button', { name: '提交暂存区', exact: true }).count(), 0);
    assert.equal(await worktreeEntry.count(), 1);
    await review.getByRole('button', { name: '创建 GitHub PR', exact: true }).click();
    const prDialog = page.getByRole('dialog', { name: '创建 GitHub PR' });
    assert.equal(await prDialog.getByLabel('目标分支').inputValue(), 'main');
    assert.ok(await prDialog.getByLabel('创建草稿 PR').isChecked());
    await page.keyboard.press('Escape');
    await prDialog.waitFor({ state: 'hidden' });
    await worktreeEntry.click();
    await page.getByRole('button', { name: '群聊设置', exact: true }).click();
    await moreTools.click();
    const assistantBinding = settings.getByRole('button', { name: '接入群聊助理' });
    await assistantBinding.click();
    await page.getByRole('button', { name: '生成接入', exact: true }).click();
    await page.getByRole('button', { name: '复制一次性显示的接入密钥' }).waitFor();
    await assistantBinding.click();
    await page.getByRole('button', { name: '智能体协作', exact: true }).click();
    const collaboration = page.getByRole('dialog', { name: '智能体协作', exact: true });
    await collaboration.getByRole('button', { name: '高级设置', exact: true }).click();
    await collaboration.getByRole('button', { name: '用脚本编排 Agent' }).click();
    const editor = page.getByRole('dialog', { name: '用脚本编排 Agent' });
    assert.match(await editor.getByRole('textbox', { name: 'TypeScript 脚本' }).inputValue(), /ctx\.members\(\)/);
    await page.keyboard.press('Escape');
    await editor.waitFor({ state: 'hidden' });
    await collaboration.getByRole('button', { name: '关闭智能体协作' }).click();
    let scanned = false;
    await page.route('**/api/im/wechat/login/browser-pairing', route => route.fulfill({ json: scanned
      ? { id: 'browser-pairing', state: 'connected' }
      : { id: 'browser-pairing', state: 'waiting', qr: 'https://weixin.qq.com/clab-test-qr' } }));
    await page.route('**/api/im/wechat/login', route => route.fulfill({ status: 202,
      json: { id: 'browser-pairing', state: 'waiting', qr: 'https://weixin.qq.com/clab-test-qr' } }));
    await page.route('**/api/im/wechat', route => route.fulfill({ json: scanned
      ? { state: 'connected', target: 'assistant' } : { state: 'disconnected' } }));
    await page.goto(origin + '/settings?section=collab');
    await page.getByText('连接设置', { exact: true }).click();
    await page.getByRole('button', { name: '使用 SSH 转发', exact: true }).waitFor();
    await page.locator('[data-settings-section="channels"]').click();
    const wechat = page.locator('[data-wechat-binding]');
    await wechat.getByRole('button', { name: '连接微信', exact: true }).click();
    await wechat.getByRole('img', { name: '微信授权二维码' }).waitFor();
    scanned = true;
    await wechat.getByRole('button', { name: '解绑', exact: true }).waitFor();
    await page.goto(origin + '/settings?section=permission');
    const notifySettings = page.locator('[data-remote-approval]');
    const workflowSetting = notifySettings.getByRole('checkbox', { name: '发送定时任务和项目任务进度更新' });
    await notifySettings.getByRole('textbox', { name: '手机续聊站点地址' }).waitFor();
    await workflowSetting.uncheck();
    const saved = page.waitForResponse(response => response.url().endsWith('/api/notify/config') && response.request().method() === 'PUT');
    await notifySettings.getByRole('button', { name: '保存通知设置' }).click();
    assert.equal((await saved).status(), 200);
    assert.equal((await request('/api/notify/config')).workflowNotifications, false);

    await page.goto(origin + '/settings?section=collab');
    await page.locator('[data-ssh-hosts-summary]').click();
    await page.getByRole('button', { name: '添加 SSH 主机', exact: true }).click();
    await page.getByLabel('名称', { exact: true }).fill('甲号主机');
    await page.getByLabel('SSH 地址或别名').fill('dev@host-alpha');
    await page.getByLabel('端口（可选）').fill('2222');
    await page.getByRole('button', { name: '保存主机', exact: true }).click();
    await page.getByText('甲号主机', { exact: true }).waitFor();
    await page.getByRole('button', { name: '添加 SSH 主机', exact: true }).click();
    await page.getByLabel('名称', { exact: true }).fill('乙号主机');
    await page.getByLabel('SSH 地址或别名').fill('host-beta');
    await page.getByRole('button', { name: '保存主机', exact: true }).click();
    await page.getByText('乙号主机', { exact: true }).waitFor();
    assert.equal((await request('/api/remote-access/ssh-hosts')).hosts.length, 2);
  }
  console.log('PASS: schedule timing, failed-step and restart recovery, IM handoff, Git worktrees and PR review');
} finally {
  await browser?.close();
  githubFixture?.close();
  stopScheduler();
  const closing = once(server, 'close');
  server.closeAllConnections();
  server.close();
  webhook.close();
  await closing;
}
// Stop background service workers after all assertions and shutdown finish.
process.exit(0);
