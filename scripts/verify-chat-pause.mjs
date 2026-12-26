import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

// Real app, chat routes and storage, with scripted Agent streams and model lists.
process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-chat-pause-'));
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
const id = 'pause-fixture';
const acpId = 'pause-acp-fixture';
const queueId = 'followups-fixture';
const cwd = join(process.env.CLAB_DATA_DIR, 'project');
await mkdir(cwd);
const date = new Date().toISOString();
for (const sessionId of [id, acpId, queueId]) {
  db.createSession({ id: sessionId, title: `暂停联测 ${sessionId}`, agent_id: 'antigravity', model: 'gemini-4-neon',
    sdk_session_id: null, kind: 'direct', agent_ids: null, orchestration: null, cwd,
    reasoning_effort: null, scenario_id: null, system_prompt: null, created_at: date, updated_at: date });
  db.createMessage({ id: `${sessionId}-previous-reply`, session_id: sessionId, role: 'assistant', content: '可以开始准备动画。',
    model: 'gemini-4-neon', author_agent_id: 'antigravity', created_at: date, tool_calls: null });
}

const calls = [];
const queueCalls = [];
let releaseQueue;
const partials = ['已保存动画脚本的第一段。', '已在原目录里完成分镜。'];
const guidance = '结尾增加可编辑的字幕轨。';
const task = '完成动画并保留可编辑源文件。';
const models = { antigravity: ['gemini-4-neon'], codex: ['gpt-5.4', 'gpt-5.3-codex'] };
const agents = registry.list().filter(agent => agent.id in models)
  .map(agent => ({ ...agent, status: { ...agent.status, availability: 'ready' } }));
registry.list = () => agents;
registry.prewarm = () => {};
registry.probeAll = async () => agents;
registry.needsProbe = () => false;
registry.stream = async function* (agentId, context) {
  if (context.sessionId === queueId) {
    const turn = queueCalls.push(context.prompt);
    yield { type: 'init', resumeToken: `queue-${turn}` };
    if (turn === 1 || turn === 2 || turn === 4) {
      const wait = new Promise(resolve => { releaseQueue = resolve; });
      yield { type: 'text', content: `队列联测第${turn}轮。` };
      await wait;
    } else if (turn === 3) {
      yield { type: 'text', content: '快速回合已完成。' };
    } else if (turn === 5) {
      yield { type: 'error', message: '队列联测失败。' };
      return;
    } else yield { type: 'text', content: '队列已全部执行。' };
    yield { type: 'done' };
    return;
  }
  const index = calls.length;
  const call = { agentId, model: context.model, permission: context.permissionMode,
    prompt: context.prompt, token: context.resumeToken, cwd: context.cwd, aborted: false };
  calls.push(call);
  yield { type: 'init', resumeToken: `fixture-token-${index}` };
  if (context.sessionId === acpId) {
    const attempt = calls.filter(entry => entry.agentId === 'antigravity').length;
    if (attempt === 2) yield { type: 'text', content: 'ACP 已保存场景草稿。' };
    if (attempt < 4) {
      if (!context.signal.aborted) await once(context.signal, 'abort');
      call.aborted = context.signal.aborted;
    } else {
      yield { type: 'text', content: 'ACP 场景已接续完成。' };
      yield { type: 'done' };
    }
    return;
  }
  if (index < 2) {
    await writeFile(join(context.cwd, 'progress.txt'), partials[index]);
    yield { type: 'text', content: partials[index] };
    if (!context.signal.aborted) await once(context.signal, 'abort');
    call.aborted = context.signal.aborted;
  } else if (index === 2) {
    yield { type: 'error', message: '联测：Agent 暂时不可用' };
  } else if (index === 3) {
    yield { type: 'text', content: '正在制作可编辑字幕。' };
    if (!context.signal.aborted) await once(context.signal, 'abort');
    call.aborted = context.signal.aborted;
  } else {
    yield { type: 'text', content: '动画与可编辑字幕已完成。' };
    yield { type: 'done' };
  }
};

const server = startServer();
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath() });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  page.setDefaultTimeout(12_000);
  await page.route('**/api/agents/*/models', route => {
    const agent = new URL(route.request().url()).pathname.split('/')[3];
    const ids = models[agent] ?? [];
    return route.fulfill({ json: { models: ids.map(modelId => ({ modelId, name: modelId })), defaultModel: ids[0] } });
  });
  const textarea = page.locator('t-chat-sender textarea');
  const replies = page.locator('[data-message-id]');
  const composerActions = page.locator('t-chat-sender [slot="actions"]');
  const pause = composerActions.getByRole('button', { name: '暂停任务', exact: true });
  const resume = composerActions.getByRole('button', { name: '继续任务', exact: true });
  const queued = page.locator('[data-queued-guidance]');
  const enter = async text => {
    await textarea.fill(text);
    await textarea.press('Enter');
  };

  await page.goto(`${base}/chat/${id}`);
  await replies.getByText('可以开始准备动画。', { exact: true }).waitFor();
  await enter(task);
  await replies.getByText(partials[0], { exact: true }).waitFor();
  await enter('这条补充说明稍后移除。');
  await queued.getByRole('button', { name: '引导', exact: true }).waitFor();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aborted, false);
  await queued.getByRole('button', { name: '移除待发送的补充说明' }).click();
  await queued.waitFor({ state: 'hidden' });

  await page.route('**/api/runs/*/pause', route => route.fulfill({ status: 503, json: { error: 'fixture' } }), { times: 1 });
  await pause.click();
  await page.getByText('未能确认任务已暂停，请重试。', { exact: true }).waitFor();
  assert.equal(calls[0].aborted, false);
  await pause.click();
  await resume.waitFor();
  assert.equal(await resume.getAttribute('title'), '任务已暂停，继续任务');
  assert.equal(await page.getByText('任务已暂停', { exact: true }).count(), 0);
  await textarea.fill('未发送的草稿');
  await page.locator('[data-send-ready] t-chat-sender').waitFor();
  await resume.waitFor({ state: 'hidden' });
  await textarea.fill('');
  await resume.waitFor();
  assert.equal(calls[0].aborted, true);
  assert.equal(db.getMessage(db.getSession(id).paused_message_id).content, task);
  assert.equal(await readFile(join(cwd, 'progress.txt'), 'utf8'), partials[0]);
  await page.reload();
  await resume.waitFor();
  await replies.getByText(partials[0], { exact: true }).waitFor();
  console.log('Pause failure and retry, saved output, and reload passed');

  await page.locator('[data-chat-agent-switch]').click();
  await page.locator('button[data-agent="codex"]').click();
  await page.locator('[data-chat-agent-switch]').filter({ hasText: 'Codex' }).waitFor();
  await page.locator('[data-model-trigger]').click();
  await page.locator('[data-model-id="gpt-5.3-codex"]').click();
  await page.locator('[data-permission-mode-select] .t-select__wrap').click();
  await page.locator('.permission-select-popup').getByText('只读', { exact: true }).click();
  await resume.click();
  await replies.getByText(partials[1], { exact: true }).waitFor();
  assert.deepEqual([calls[1].agentId, calls[1].model, calls[1].permission, calls[1].token, calls[1].cwd],
    ['codex', 'gpt-5.3-codex', 'plan', null, cwd]);
  for (const value of [task, partials[0], 'progress.txt']) assert.ok(calls[1].prompt.includes(value));
  console.log('Same-chat resume received the new Agent, model, permission, and original workspace');

  await textarea.fill(guidance);
  await page.getByRole('button', { name: '加入待发送' }).click();
  await queued.getByText(guidance, { exact: true }).waitFor();
  assert.equal(calls[1].aborted, false);
  await queued.getByRole('button', { name: '引导', exact: true }).click();
  await page.getByText('联测：Agent 暂时不可用', { exact: true }).first().waitFor({ state: 'attached' });
  await queued.waitFor({ state: 'hidden' });
  await resume.waitFor();
  assert.equal(calls[1].aborted, true);
  assert.equal(calls[2].token, 'fixture-token-1');
  for (const value of [task, partials[1], guidance]) assert.ok(calls[2].prompt.includes(value));
  await resume.click();
  await replies.getByText('正在制作可编辑字幕。', { exact: true }).waitFor();
  assert.ok(calls[3].prompt.includes(guidance));
  console.log('Guidance only interrupted on demand and was retained through a failed resume');

  await pause.click();
  await resume.waitFor();
  await page.locator('[data-permission-mode-select] .t-select__wrap').click();
  await page.locator('.permission-select-popup').getByText('默认模式', { exact: true }).click();
  await resume.click();
  await replies.getByText('动画与可编辑字幕已完成。', { exact: true }).waitFor();
  await pause.waitFor({ state: 'hidden' });
  assert.deepEqual([calls[4].agentId, calls[4].model, calls[4].permission, calls[4].token],
    ['codex', 'gpt-5.3-codex', 'default', null]);
  assert.ok(calls[4].prompt.includes(guidance));
  assert.equal(db.getSession(id).paused_message_id, null);
  console.log('Changing only permission discarded the old native thread and preserved the task');

  await page.goto(`${base}/chat/${acpId}`);
  await replies.getByText('可以开始准备动画。', { exact: true }).waitFor();
  await enter('继续整理原始场景。');
  await replies.getByText('ACP 已保存场景草稿。', { exact: true }).waitFor();
  await pause.click();
  await resume.waitFor();
  const [resumedAcp] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat'), resume.click(),
  ]);
  assert.equal(resumedAcp.status(), 200);
  await pause.click(); // No assistant output for this attempt.
  await resume.waitFor();
  assert.equal(calls[6].token, null);
  assert.ok(calls[6].prompt.includes('ACP 已保存场景草稿。'));
  await enter('继续');
  await replies.getByText('ACP 场景已接续完成。', { exact: true }).waitFor();
  await pause.waitFor({ state: 'hidden' });
  assert.ok(calls[7].prompt.includes('继续整理原始场景。'));
  assert.equal(db.getSession(acpId).paused_message_id, null);
  console.log('Antigravity resumed in place, including a pause before output arrived');

  await page.goto(`${base}/chat/${queueId}`);
  await replies.getByText('可以开始准备动画。', { exact: true }).waitFor();
  await enter('队列起点');
  await replies.getByText('队列联测第1轮。').waitFor();
  for (const item of ['补充第一条', '待移除', '快速消息', '慢速消息', '补充第二条', '补充第三条']) {
    await enter(item);
    await queued.getByText(item, { exact: true }).waitFor();
  }
  const row = text => queued.locator('[data-queue-id]').filter({ hasText: text });
  await row('待移除').getByRole('button', { name: '移除待发送的补充说明' }).click();
  await row('待移除').waitFor({ state: 'hidden' });
  await row('补充第一条').getByRole('button', { name: '编辑待发送消息' }).click();
  await queued.getByRole('textbox').fill('修改第一条');
  await queued.getByRole('button', { name: '保存', exact: true }).click();
  await row('修改第一条').waitFor();
  assert.equal(queueCalls.length, 1);
  await page.reload();
  await row('修改第一条').waitFor();
  await replies.getByText('队列联测第1轮。').waitFor();
  releaseQueue();
  await replies.getByText('队列联测第2轮。').waitFor();
  assert.ok(queueCalls[1].includes('修改第一条'));
  assert.equal(queueCalls.length, 2);
  releaseQueue();
  await replies.getByText('队列联测第4轮。').waitFor();
  assert.equal(queueCalls.length, 4);
  releaseQueue();
  await queued.getByText(/上次执行失败/).waitFor();
  await replies.getByText('快速回合已完成。').waitFor();
  assert.equal(queueCalls.length, 5);
  await page.reload();
  await row('补充第三条').waitFor();
  await queued.getByRole('button', { name: '继续队列' }).click();
  await page.locator('[data-resume-notice]').getByRole('button', { name: '查看处理' }).click();
  await page.locator('[data-resume-dialog]').getByRole('button', { name: /新建会话/ }).click();
  await replies.getByText('队列已全部执行。').waitFor();
  await queued.waitFor({ state: 'hidden' });
  assert.equal(queueCalls.length, 6);
  assert.deepEqual(db.getMessagesBySession(queueId).filter(m => m.role === 'user').map(m => m.content),
    ['队列起点', '修改第一条', '快速消息', '慢速消息', '补充第二条', '补充第三条']);
  console.log('Queue edit, remove, reattach, fast turns, automatic FIFO, failure pause and manual resume passed');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
process.exit(failed ? 1 : 0);
