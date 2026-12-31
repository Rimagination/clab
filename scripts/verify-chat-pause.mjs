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
const { ensureAssistantSession } = await import('../server/assistant-session.ts');
const assistantId = ensureAssistantSession().id;
db.updateSession(assistantId, {agent_id:'codex', model:'gpt-5.4', permission_mode:'plan'});
const assistantTurns = [];
const appendix = Promise.withResolvers();
const id = 'pause-fixture';
const acpId = 'pause-acp-fixture';
const acceptanceId = 'file-acceptance-fixture';
const refusalId = 'opencode-refusal';
const filePrompts = [];
let deliveryCount = 0;
const queueId = 'followups-fixture';
const watchId = 'watch-fixture';
const renderId = 'render-progress-fixture';
const renderFinished = Promise.withResolvers();
const renderChecked = Promise.withResolvers();
const releaseWatch = Promise.withResolvers();
let watchCalls = 0;
const groupId = 'group-followups-fixture';
const cwd = join(process.env.CLAB_DATA_DIR, 'project');
await mkdir(cwd);
const date = new Date().toISOString();
for (const sessionId of [id, acpId, queueId, watchId, renderId, acceptanceId]) {
  db.createSession({ id: sessionId, title: `暂停联测 ${sessionId}`, agent_id: 'antigravity', model: 'gemini-4-neon',
    sdk_session_id: null, kind: 'direct', agent_ids: null, orchestration: null, cwd,
    reasoning_effort: null, scenario_id: null, system_prompt: null, created_at: date, updated_at: date });
  db.createMessage({ id: `${sessionId}-previous-reply`, session_id: sessionId, role: 'assistant', content: '可以开始准备动画。',
    model: 'gemini-4-neon', author_agent_id: 'antigravity', created_at: date, tool_calls: null });
}

db.createSession({ id: groupId, kind: 'group', title: 'Antigravity CLI、Codex',
  agent_ids: JSON.stringify(['antigravity', 'codex']), orchestration: 'dispatch', group_reply_owner: 'antigravity',
  model: '', permission_mode: 'default', cwd, created_at: date, updated_at: date });
const groupCalls = [];
let releaseGroup;
const calls = [];
const queueCalls = [];
let releaseQueue;
const partials = ['已保存动画脚本的第一段。', '已在原目录里完成分镜。'];
const guidance = '结尾增加可编辑的字幕轨。';
const task = '完成动画并保留可编辑源文件。';
const models = { antigravity: ['gemini-4-neon'], codex: ['gpt-5.4', 'gpt-5.3-codex'], opencode: ['opencode/example'] };
const agents = registry.list().filter(agent => agent.id in models)
  .map(agent => ({ ...agent, status: { ...agent.status, availability: 'ready' } }));
registry.list = () => agents;
const getAgent = registry.get.bind(registry);
registry.get = id => agents.find(a => a.id === id) ?? getAgent(id);
registry.prewarm = () => {};
registry.probeAll = async () => agents;
registry.needsProbe = () => false;
registry.stream = async function* (agentId, context) {
  if (context.sessionId === refusalId) {
    if (context.prompt.includes('保留已有结果')) yield { type: 'text', content: '已完成第一步。' };
    yield { type: 'error', providerCode: 'provider.free-limit', httpStatus: 429, message: 'Usage limit reached.' };
    yield { type: 'done', durationMs: 4200 };
    return;
  }
  if (context.sessionId === acceptanceId) {
    filePrompts.push(context.prompt);
    deliveryCount++;
    if (deliveryCount === 2) await writeFile(join(cwd, 'wrong.txt'), 'confirmed');
    if (deliveryCount === 3) await writeFile(join(cwd, 'receipt.txt'), 'confirmed');
    yield { type: 'text', content: '文件已改好。' };
    yield { type: 'done' };
    return;
  }
  if (context.sessionId === assistantId) {
    const turn = assistantTurns.push(context);
    yield { type: 'init', resumeToken: context.resumeToken || 'assistant-' + turn };
    context.steering.submit = async text => { context.steered = text; };
    if (turn === 1) {
      yield { type: 'text', content: '助理已整理开头。' };
      if (!context.signal.aborted) await once(context.signal, 'abort');
      return;
    }
    if (turn === 3) {
      yield { type: 'text', content: '正在整理第一份附录。' };
      await appendix.promise;
    }
    yield { type: 'text', content: ['助理已继续完成。', '第一份已交付。', '第二份已交付。'][turn - 2] };
    yield { type: 'done' };
    return;
  }
  if (context.sessionId === renderId) {
    yield { type: 'init', resumeToken: 'render-token' };
    yield { type: 'tool', id: 'render', name: 'Bash', input: { command: 'python render.py' } };
    yield { type: 'text', content: '已提交预览任务。' };
    await renderFinished.promise;
    yield { type: 'tool_result', toolId: 'render', content: '28 frames' };
    await renderChecked.promise;
    yield { type: 'text', content: '预览检查通过。' };
    yield { type: 'done' };
    return;
  }
  if (context.sessionId === watchId) {
    watchCalls++;
    yield { type: 'init', resumeToken: 'watch-token' };
    for (const toolId of ['one', 'two', 'three']) {
      yield { type: 'tool', id: toolId, name: 'Read', input: { file_path: toolId + '.md' } };
      yield { type: 'permission_request', toolUseId: toolId, requestId: 'watch-' + toolId, toolName: 'Read', input: {} };
    }
    await releaseWatch.promise;
    yield { type: 'done' };
    return;
  }
  if (context.chatKind === 'group') {
    // Automatic routing may consult a planner before a visible reply.
    if (context.prompt.includes('仅判断本轮请求的语义')) {
      yield { type: 'text', content: '{"mode":"solo"}' };
      yield { type: 'done', tokens: 4 };
      return;
    }
    const turn = groupCalls.push({ agentId, ...context });
    const wait = new Promise(resolve => { releaseGroup = resolve; });
    if (turn <= 2) context.steering.submit = async text => {
      if (text === '再帮我检查脚注') return 'unavailable';
      groupCalls[turn - 1].steered = text;
      if (turn === 2) releaseGroup();
    };
    yield { type: 'init', resumeToken: 'group-' + turn };
    yield { type: 'text', content: '群聊第' + turn + '步。' };
    if (turn === 1 || turn === 2 || turn === 4) await Promise.race([wait, once(context.signal, 'abort')]);
    if (turn === 2 && !context.signal.aborted) {
      yield { type: 'text', content: '已纳入其他错误。' };
      await Promise.race([new Promise(resolve => { releaseGroup = resolve; }), once(context.signal, 'abort')]);
    }
    if (!context.signal.aborted) yield { type: 'done', tokens: 4 };
    return;
  }
  if (context.sessionId === queueId) {
    const turn = queueCalls.push(context.prompt);
    if (turn === 1) context.steering.submit = async () => 'unavailable';
    // A resumed provider reports the same thread, including on a failed turn.
    yield { type: 'init', resumeToken: context.resumeToken || `queue-${turn}` };
    if (turn === 7) {
      yield { type: 'error', message: 'model_not_found' };
      return;
    }
    if (turn === 8) {
      yield { type: 'text', content: '更正后的结果。' };
      yield { type: 'done' };
      return;
    }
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
  if (index === 1) context.steering.submit = async text => { call.steered = text; };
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
    yield { type: 'tool', id: 'read', name: 'Bash', input: { command: 'type progress.txt' } };
    yield { type: 'tool_result', toolId: 'read', isError: true, content: 'registered Core process has no package identity' };
    yield { type: 'text', content: '未能读取进度文件。' };
    yield { type: 'done' };
  } else if (index === 4) {
    yield { type: 'text', content: '任务未完成。还缺字幕原稿。' };
    yield { type: 'done' };
  } else if (index === 5) {
    yield { type: 'text', content: '正在制作可编辑字幕。' };
    if (!context.signal.aborted) await once(context.signal, 'abort');
    call.aborted = context.signal.aborted;
  } else {
    yield { type: 'tool', id: 'first', name: 'Read', input: {} };
    yield { type: 'tool_result', toolId: 'first', isError: true, content: 'temporary failure' };
    yield { type: 'tool', id: 'retry', name: 'Read', input: {} };
    yield { type: 'tool_result', toolId: 'retry', content: 'ok' };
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, deviceScaleFactor: process.env.CLAB_COMPOSER_SHOTS ? 2 : 1 });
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
  const more = queued.getByRole('button', { name: '更多待发送操作' });
  const queueAction = async (name, entry = queued) => {
    await entry.getByRole('button', { name: '更多待发送操作' }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  const enter = async text => {
    await textarea.fill(text);
    await textarea.press('Enter');
  };

  const composer = page.locator('.tc-chat-composer .tc-chat-column').filter({ has: textarea });
  const capture = async name => {
    if (!process.env.CLAB_COMPOSER_SHOTS) return;
    await mkdir(process.env.CLAB_COMPOSER_SHOTS, { recursive: true });
    await page.mouse.move(0, 0);
    await page.waitForTimeout(260);
    const { x, y, width, height } = await composer.boundingBox();
    await page.screenshot({ clip: { x: x - 12, y: y - 15, width: width + 24, height: height + 27 },
      path: join(process.env.CLAB_COMPOSER_SHOTS, name + '.png') });
  };
  const stopGroup = composerActions.getByRole('button', { name: '停止本轮', exact: true });
  const guide = queued.getByRole('button', { name: '引导', exact: true });
  const queuedNotice = page.getByText('当前任务暂不支持运行中引导，结束后会按顺序自动发送', { exact: true });
  await page.goto(`${base}/chat/${groupId}`);
  await enter('不用分工，帮我检查一下文稿');
  await replies.getByText('群聊第1步。').waitFor();
  await page.locator('[data-attach-input="image"]').setInputFiles('src/assets/app-logo-ocean.png');
  await page.locator('t-chat-sender [data-attachments] img').waitFor();
  await textarea.fill('如果有图就是这样');
  assert.equal(await composerActions.getByRole('button').count(), 1);
  await stopGroup.waitFor();
  await textarea.press('Enter');
  await guide.waitFor();
  await queued.locator('img').waitFor();
  const path = await queued.locator('[data-attachment]').getAttribute('data-attachment');
  assert.ok(path);
  await queued.evaluate(node => Promise.all(node.getAnimations({subtree:true})
    .filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {}))));
  await capture('group-guide');
  const centers = await queued.evaluate(node => ['img', '.tc-queue-message', '.tc-queue-guide', '[aria-haspopup="menu"]'].map(selector => {
    const rect = node.querySelector(selector).getBoundingClientRect();
    return rect.y + rect.height / 2;
  }));
  assert.ok(Math.max(...centers) - Math.min(...centers) < 1, JSON.stringify(centers));
  await more.click();
  await page.getByRole('menuitem', { name: '编辑待发送消息' }).waitFor();
  await page.keyboard.press('Escape');
  await more.waitFor();
  await guide.click();
  await queued.waitFor({ state: 'hidden' });
  const userBubble = replies.filter({hasText:'如果有图就是这样'});
  await userBubble.locator('img').first().waitFor();
  assert.equal(await userBubble.count(), 1);
  assert.equal(await userBubble.evaluate(el => getComputedStyle(el).flexDirection), 'row-reverse');
  assert.doesNotMatch(await userBubble.innerText(), /本轮补充要求/);
  const guideId = await userBubble.getAttribute('data-message-id');
  assert.equal(db.getMessage(guideId).role, 'user');
  assert.ok(db.getMessage(guideId).content.includes(path));
  if (process.env.CLAB_COMPOSER_SHOTS) {
    await page.mouse.move(0, 0);
    await page.waitForTimeout(280);
    const bubble = await userBubble.boundingBox();
    await page.screenshot({ clip: { x: bubble.x - 12, y: bubble.y - 10, width: bubble.width + 24, height: bubble.height + 20 },
      path: join(process.env.CLAB_COMPOSER_SHOTS, 'group-guided-chat.png') });
  }
  assert.equal(groupCalls.length, 1);
  assert.equal(groupCalls[0].signal.aborted, false);
  assert.match(groupCalls[0].steered, /如果有图就是这样/);
  assert.ok(groupCalls[0].steered.includes(path));
  await enter('@Codex 帮我校对附录');
  await queued.getByText(/帮我校对附录/).waitFor();
  await guide.click();
  await page.getByText(/这条消息需要单独发送/).waitFor();
  assert.equal(groupCalls.length, 1);
  await page.reload();
  await stopGroup.waitFor();
  await queued.getByText(/帮我校对附录/).waitFor();
  await replies.getByText('群聊第1步。').waitFor();
  await userBubble.waitFor();
  assert.equal(await userBubble.count(), 1);
  assert.ok((await replies.filter({hasText:'群聊第1步。'}).boundingBox()).y < (await userBubble.boundingBox()).y);
  releaseGroup();
  await replies.getByText('群聊第2步。').waitFor();
  assert.deepEqual(groupCalls.map(c => c.agentId), ['antigravity', 'codex']);
  assert.match(groupCalls[1].prompt, /帮我校对附录/);
  const history = db.getMessagesBySession(groupId);
  assert.ok(history.findIndex(m => m.content === '群聊第1步。') < history.findIndex(m => m.id === guideId));
  assert.ok(history.findIndex(m => m.id === guideId) < history.findIndex(m => m.content.includes('帮我校对附录') && m.role === 'user'));
  const stacked = ['再帮我检查脚注', '包括其他错误', '最后核对目录页码'];
  for (const item of stacked) {
    await enter(item);
    await queued.getByText(item, { exact: true }).waitFor();
  }
  const stackText = queued.locator('.tc-queue-message');
  assert.deepEqual(await stackText.allTextContents(), stacked);
  assert.equal(await guide.count(), 3);
  await capture('group-stack');
  await guide.first().click();
  await queuedNotice.waitFor();
  assert.deepEqual(await stackText.allTextContents(), stacked);
  assert.equal(await queued.getByText('队列已暂停').count(), 0);
  await guide.nth(1).click();
  await queued.getByText(stacked[1]).waitFor({ state: 'hidden' });
  assert.deepEqual(await stackText.allTextContents(), [stacked[0], stacked[2]]);
  await replies.getByText('包括其他错误', { exact: true }).waitFor();
  await replies.getByText(/已纳入其他错误/).waitFor();
  assert.equal(groupCalls[1].steered, '包括其他错误');
  assert.equal(groupCalls[1].signal.aborted, false);
  assert.equal(groupCalls.length, 2);
  releaseGroup();
  await replies.getByText('群聊第4步。').waitFor();
  await queued.waitFor({state:'hidden'});
  assert.match(groupCalls[2].prompt, /再帮我检查脚注/);
  assert.match(groupCalls[3].prompt, /最后核对目录页码/);
  assert.deepEqual(db.getMessagesBySession(groupId).filter(m => m.role === 'user').slice(-3).map(m => m.content),
    [stacked[1], stacked[0], stacked[2]]);
  await enter('稍后再看摘要');
  await queued.getByText('稍后再看摘要').waitFor();
  await guide.waitFor();
  await capture('group-guide-text');
  await guide.click();
  await queuedNotice.first().waitFor();
  assert.equal(await stackText.innerText(), '稍后再看摘要');
  await stopGroup.click();
  await queued.getByRole('button', { name: '继续队列' }).waitFor();
  assert.equal(groupCalls[3].signal.aborted, true);
  assert.equal(groupCalls.length, 4);
  console.log('Group guidance, uninterrupted continuation, directed queue, reload and explicit stop passed');

  await page.goto(`${base}/chat/${id}`);
  await replies.getByText('可以开始准备动画。', { exact: true }).waitFor();
  await enter(task);
  await replies.getByText(partials[0], { exact: true }).waitFor();
  assert.equal(await page.locator('.animate-cursor-blink, [data-stream-placeholder]').count(), 0);
  await enter('这条补充说明稍后移除。');
  await queued.getByText('这条补充说明稍后移除。').waitFor();
  await guide.click();
  await queuedNotice.waitFor();
  if (process.env.CLAB_COMPOSER_SHOTS) {
    await page.mouse.move(0, 0);
    await page.waitForTimeout(280);
    const { x, y, width, height } = await queuedNotice.boundingBox();
    await page.screenshot({ clip: { x: x - 65, y: Math.max(0, y - 31), width: width + 112, height: height + 66 },
      path: join(process.env.CLAB_COMPOSER_SHOTS, 'steer-queued.png') });
  }
  await queuedNotice.waitFor({ state: 'hidden' });
  await queued.getByText('这条补充说明稍后移除。').waitFor();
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
  for (const value of [task, partials[0], 'progress.txt']) assert.ok(calls[1].prompt.includes(value), 'Missing resume context: ' + value);
  console.log('Same-chat resume received the new Agent, model, permission, and original workspace');

  await textarea.fill(guidance);
  assert.equal(await composerActions.getByRole('button').count(), 1);
  await textarea.press('Enter');
  await queued.getByText(guidance, { exact: true }).waitFor();
  assert.equal(calls[1].aborted, false);
  await queued.getByRole('button', { name: '引导', exact: true }).click();
  await queued.waitFor({ state: 'hidden' });
  await replies.getByText(guidance, { exact: true }).waitFor();
  assert.equal(calls[1].steered, guidance);
  assert.equal(calls[1].aborted, false);
  assert.equal(calls.length, 2);
  await pause.click();
  await resume.click();
  const resumeFailure = page.locator('[data-chat-failure]').last();
  await resumeFailure.getByTitle('错误详情', {exact:true}).click();
  await resumeFailure.getByText('联测：Agent 暂时不可用', { exact: true }).waitFor();
  await queued.waitFor({ state: 'hidden' });
  await resume.waitFor();
  assert.equal(calls[1].aborted, true);
  assert.equal(calls[2].token, null);
  for (const value of [task, partials[1], guidance]) assert.ok(calls[2].prompt.includes(value));
  const checkpoint = db.getSession(id);
  for (const report of ['未能读取进度文件。', '任务未完成。还缺字幕原稿。']) {
    await resume.click();
    await replies.getByText(report, { exact: true }).waitFor();
    await resume.waitFor();
    assert.equal(db.getLatestSessionRun(id).status, 'failed');
    assert.equal(db.getSession(id).paused_message_id, checkpoint.paused_message_id);
    assert.equal(db.getSession(id).paused_reply_id, checkpoint.paused_reply_id);
    for (const value of [task, partials[1], guidance, 'progress.txt']) assert.ok(calls.at(-1).prompt.includes(value));
  }
  await page.reload();
  await resume.waitFor();
  await resume.click();
  await replies.getByText('正在制作可编辑字幕。', { exact: true }).waitFor();
  assert.ok(calls.at(-1).prompt.includes(guidance));
  console.log('Live steering without interrupting or resubmitting, retained across manual pause and failed resume');

  await pause.click();
  await resume.waitFor();
  await page.locator('[data-permission-mode-select] .t-select__wrap').click();
  await page.locator('.permission-select-popup').getByText('默认模式', { exact: true }).click();
  await resume.click();
  await replies.getByText('动画与可编辑字幕已完成。', { exact: true }).waitFor();
  await pause.waitFor({ state: 'hidden' });
  const recovered = calls.at(-1);
  assert.deepEqual([recovered.agentId, recovered.model, recovered.permission, recovered.token],
    ['codex', 'gpt-5.3-codex', 'default', null]);
  assert.ok(recovered.prompt.includes(guidance));
  assert.equal(db.getLatestSessionRun(id).status, 'finished');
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
  assert.equal(calls.at(-1).token, null);
  assert.ok(calls.at(-1).prompt.includes('ACP 已保存场景草稿。'));
  await enter('继续');
  await replies.getByText('ACP 场景已接续完成。', { exact: true }).waitFor();
  await pause.waitFor({ state: 'hidden' });
  assert.ok(calls.at(-1).prompt.includes('继续整理原始场景。'));
  assert.equal(db.getSession(acpId).paused_message_id, null);
  console.log('Antigravity resumed in place, including a pause before output arrived');

  await page.goto(`${base}/chat/${queueId}`);
  await replies.getByText('可以开始准备动画。', { exact: true }).waitFor();
  await enter('队列起点');
  await replies.getByText('队列联测第1轮。').waitFor();
  const strip = page.locator('t-chat-sender [data-attachments]');
  const addImage = page.locator('[data-attach-input="image"]');
  const preview = page.locator('.t-image-viewer__modal-pic');
  const messageTitle = '对比两个图标，整理设计说明';
  const firstImage = 'src/assets/app-logo-ocean.png';
  const secondImage = 'src/assets/app-logo-claude.png';
  await addImage.setInputFiles([firstImage, secondImage]);
  await strip.locator('img').nth(1).waitFor();
  await strip.locator('img').first().click();
  await preview.waitFor();
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  await textarea.fill(messageTitle);
  const drag = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['# Palette'], '设计说明.md', { type: 'text/markdown' }));
    return transfer;
  });
  const sender = page.locator('t-chat-sender');
  await sender.dispatchEvent('dragenter', { dataTransfer: drag });
  await page.getByText('松开以添加附件').waitFor();
  await capture('drop');
  await sender.dispatchEvent('drop', { dataTransfer: drag });
  await drag.dispose();
  await strip.getByText('设计说明.md').waitFor();
  await capture('draft');
  assert.equal(await strip.locator('[data-attachment]').count(), 3);
  assert.equal(await textarea.inputValue(), messageTitle);
  await textarea.press('Enter');
  await queued.getByText(messageTitle, { exact: true }).waitFor();
  await strip.waitFor({ state: 'hidden' });
  await queued.locator('img').nth(1).waitFor();
  await queued.getByRole('button', { name: /待发送 1/ }).click();
  assert.equal(await queued.locator('[data-queue-id]').isVisible(), false);
  await queued.getByRole('button', { name: /待发送 1/ }).click();
  await queueAction('暂停队列');
  await queued.getByText('队列已暂停').waitFor();
  await page.reload();
  await queued.getByRole('button', { name: '继续队列' }).click();
  await more.waitFor();
  await queued.locator('img').nth(1).waitFor();
  assert.doesNotMatch(await queued.innerText(), /\[附件\]|chat-attachments/);
  await queued.locator('img').first().click();
  await preview.waitFor();
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  await queueAction('编辑待发送消息');
  assert.equal(await queued.getByRole('textbox').inputValue(), messageTitle);
  await queued.locator('.tc-attachment-remove').first().click();
  await queued.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await queued.locator('[data-attachment]').count(), 3);
  await queueAction('编辑待发送消息');
  await queued.locator('.tc-attachment-remove').first().click();
  await queued.getByRole('textbox').fill('按图标配色更新设计说明');
  await queued.getByRole('button', { name: '保存', exact: true }).click();
  await queued.getByText('按图标配色更新设计说明', { exact: true }).waitFor();
  await queued.locator('img').waitFor();
  const stored = await page.evaluate(async id => (await (await fetch('/api/sessions/' + id + '/followups')).json()).items[0].message, queueId);
  assert.equal(stored.split('\n- ').length, 3);
  assert.match(stored, /^按图标配色更新设计说明\n\n\[附件\]\n- .*\.png\n- .*设计说明\.md$/);
  await addImage.setInputFiles(firstImage);
  await strip.locator('img').waitFor();
  await enter('同时导出一份蓝色版本');
  await queued.getByText('同时导出一份蓝色版本').waitFor();
  await page.locator('[data-attach-input="file"]').setInputFiles('CHANGELOG.md');
  await strip.getByText('CHANGELOG.md').waitFor();
  await textarea.fill('把今天的改动整理到更新日志里');
  await capture('queue');
  await page.setViewportSize({ width: 860, height: 800 });
  await composer.evaluate(el => el.style.maxWidth = '370px');
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await capture('queue-dark');
  assert.equal(await queued.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  assert.equal(await composer.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await composer.evaluate(el => el.style.removeProperty('max-width'));
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize({ width: 1280, height: 850 });
  await strip.locator('[data-attach-clear]').click();
  await textarea.fill('');
  for (const item of ['按图标配色更新设计说明', '同时导出一份蓝色版本']) {
    const entry = queued.locator('[data-queue-id]').filter({ hasText: item });
    await entry.getByRole('button', { name: '移除待发送的补充说明' }).click();
    await entry.waitFor({ state: 'hidden' });
  }
  assert.equal(queueCalls.length, 1);
  console.log('PASS attachment previews, drop, queue, reload, cancel/edit with files and removal');
  for (const item of ['补充第一条', '待移除', '快速消息', '慢速消息', '补充第二条', '补充第三条']) {
    await enter(item);
    await queued.getByText(item, { exact: true }).waitFor();
  }
  const row = text => queued.locator('[data-queue-id]').filter({ hasText: text });
  const unavailable = page.waitForResponse(response => response.url().endsWith('/followups/steer'));
  await row('慢速消息').getByRole('button', { name: '引导', exact: true }).click();
  assert.equal((await unavailable).status(), 202);
  await queuedNotice.waitFor();
  assert.equal(await row('慢速消息').count(), 1);
  await row('待移除').getByRole('button', { name: '移除待发送的补充说明' }).click();
  await row('待移除').waitFor({ state: 'hidden' });
  await queueAction('编辑待发送消息', row('补充第一条'));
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
  assert.ok(queueCalls[2].includes('快速消息') && queueCalls[3].includes('慢速消息'));
  releaseQueue();
  await queued.getByText(/上次执行失败/).waitFor();
  await replies.getByText('快速回合已完成。').waitFor();
  assert.equal(queueCalls.length, 5);
  await page.reload();
  await row('补充第三条').waitFor();
  await queued.getByRole('button', { name: '继续队列' }).click();
  await page.locator('[data-resume-notice]').getByRole('button', { name: '查看处理' }).click();
  await page.locator('[data-resume-dialog]').getByRole('button', { name: /只发送本次内容/ }).click();
  await replies.getByText('队列已全部执行。').waitFor();
  await queued.waitFor({ state: 'hidden' });
  assert.equal(queueCalls.length, 6);
  assert.deepEqual(db.getMessagesBySession(queueId).filter(m => m.role === 'user').map(m => m.content),
    ['队列起点', '修改第一条', '快速消息', '慢速消息', '补充第二条', '补充第三条']);
  console.log('Queue edit, remove, reattach, fast turns, automatic FIFO, failure pause and manual resume passed');

  // The last text delta can arrive before the server commits the reply.
  await pause.waitFor({ state: 'hidden' });
  const previous = db.getMessagesBySession(queueId);
  assert.equal(previous.at(-1).content, '队列已全部执行。');
  await enter('需要改正的指令');
  const editing = page.locator('[data-turn-edit]');
  await editing.waitFor();
  assert.equal(await textarea.inputValue(), '需要改正的指令');
  const failedTurn = db.getMessagesBySession(queueId).slice(previous.length);
  assert.equal(failedTurn.length, 2);
  await editing.locator('[data-cancel-edit]').click();
  assert.equal(await textarea.inputValue(), '');
  assert.equal(queueCalls.length, 7);
  await page.locator('[data-chat-failure-edit]').click();
  await textarea.fill('保留我的新草稿');
  await page.locator('[data-skip-failure]').click();
  await editing.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), '保留我的新草稿');
  const restore = page.locator('button[data-skipped-failure]');
  await restore.focus();
  await restore.press('Enter');
  await textarea.fill('');
  await page.locator('[data-chat-failure-edit]').click();
  await editing.waitFor();
  await enter('只执行更正后的指令');
  await replies.getByText('更正后的结果。', { exact: true }).waitFor();
  await editing.waitFor({ state: 'hidden' });
  await pause.waitFor({ state: 'hidden' });
  await page.reload();
  await replies.getByText('更正后的结果。', { exact: true }).waitFor();
  const updated = db.getMessagesBySession(queueId);
  assert.deepEqual(updated.slice(0, previous.length), previous);
  assert.equal(updated.length, previous.length + 2);
  assert.equal(updated.at(-2).id, failedTurn[0].id);
  assert.equal(updated.at(-2).content, '只执行更正后的指令');
  assert.equal(updated.at(-1).content, '更正后的结果。');
  assert.ok(!queueCalls.at(-1).includes('需要改正的指令'));
  assert.equal(queueCalls.length, 8);
  console.log('Failed turn restored, cancelled, edited and replaced without duplicate dispatch or stale prompt');
  await page.goto(base + '/chat/' + watchId);
  await enter('长任务进度联测');
  const status = page.locator('[data-session-status]');
  const approvals = status.locator('[data-run-watch=approval]').getByText('3 项操作等待授权');
  await approvals.waitFor();
  await page.reload();
  await approvals.waitFor();
  await page.locator('[data-flow-state=running]').waitFor();
  await page.locator('[data-run-watch] button').click();
  await page.locator('[data-permission-card]').waitFor();
  const duplicate = await fetch(base + '/api/chat', { method: 'POST', headers: { origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: watchId, agentId: 'antigravity', message: '查询进度' }) });
  assert.equal(duplicate.status, 409);
  assert.equal(watchCalls, 1);
  releaseWatch.resolve();
  await page.locator('[data-chat-failure] strong').filter({ hasText: '有 3 项操作没有返回结果' }).waitFor();
  await page.locator('[data-run-watch]').waitFor({ state: 'hidden' });
  assert.equal(db.getLatestSessionRun(watchId).status, 'failed');
  assert.equal(watchCalls, 1);
  await page.locator('[data-skip-failure]').click();
  await page.locator('[data-skipped-failure]').waitFor();
  assert.equal(await textarea.inputValue(), '');
  assert.equal(watchCalls, 1);
  console.log('PASS reload without a queue, pending approvals, overlapping send and missing results');
  // An interim message must not hide an active render or imply an answer is still streaming indefinitely.
  await page.route('**/api/runs/active*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const run of json.runs) {
      if (run.sessionId !== renderId) continue;
      if (run.completed) run.lastProgressAt = Date.now() - 65_000;
      else run.liveTps = 42;
    }
    await route.fulfill({ response, json });
  });
  await page.route('**/api/metrics/quotas*', route => route.fulfill({ json: { groups: [{
    id: 'fixture', accountLabel: 'Gemini', agentIds: ['antigravity'], checkedAt: new Date().toISOString(),
    reading: { state: 'available', pools: [{ id: 'regular', windows: [{ remainingPercent: 80, durationMinutes: 300,
      resetsAt: new Date(Date.now() + 7200000).toISOString() }] }] },
  }] } }));
  await page.goto(base + '/chat/' + renderId);
  await enter('渲染进度联测');
  const live = page.locator('[data-stream-status] [data-flow-summary]');
  await live.filter({ hasText: 'python render.py' }).waitFor();
  await page.getByText('已提交预览任务。', { exact: true }).first().waitFor();
  assert.equal(await page.locator('.pf-caret, .clab-caret, .animate-cursor-blink').count(), 0);
  await enter('保留可编辑的动画源文件');
  await guide.waitFor();
  await page.locator('[data-panel-header-actions] [data-live-tps]').waitFor();
  await page.locator('[data-quota-sidebar]').getByText('80%', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-chat-composer] :is([data-run-watch],[data-live-tps],[data-quota-hint])').count(), 0);
  for (const width of [1280, 820, 460]) {
    await page.setViewportSize({ width, height: 720 });
    await guide.click({ trial: true });
    assert.equal(await status.boundingBox(), null, 'Healthy quota must not reserve a row above messages');
    assert.equal(await status.locator('[data-run-watch]').count(), 0);
    assert.doesNotMatch(await status.innerText(), /工具进度|查看过程|等待 \d+ 项结果/);
    assert.equal(await status.locator('[data-quota-hint]').count(), 0);
    assert.ok(await page.locator('[data-panel-header-actions] [data-live-tps]').isVisible());
    await live.click();
    await page.locator('[data-stream-status] [data-flow-steps]').filter({ hasText: 'python render.py' }).waitFor();
    await live.click();
    assert.equal(await live.getAttribute('aria-expanded'), 'false');
    if (process.env.CLAB_COMPOSER_SHOTS) {
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(process.env.CLAB_COMPOSER_SHOTS, 'guidance-' + width + '.png') });
    }
  }
  await queued.getByRole('button', { name: '移除待发送的补充说明' }).click();
  await queued.waitFor({ state: 'hidden' });
  renderFinished.resolve();
  await live.filter({ hasText: '等待下一步' }).waitFor();
  assert.equal(await status.locator('[data-run-watch]').count(), 0);
  assert.equal(await live.locator('[data-phase-moving]').count(), 0);
  renderChecked.resolve();
  await page.getByText(/预览检查通过/).first().waitFor();
  await page.locator('[data-run-watch]').waitFor({ state: 'hidden' });
  console.log('PASS render progress note, quiet summary and final result');

  // Legacy transcripts contain the CLI help as prose and a misclassified recovery hint.
  await page.setViewportSize({ width: 1180, height: 680 });
  const legacyId = 'opencode-usage';
  db.createSession({ id: legacyId, title: '检查项目设置', agent_id: 'opencode', model: 'opencode/example',
    kind: 'direct', cwd, created_at: date, updated_at: date });
  const usage = 'opencode run [message..]\nOptions:\n--model model to use\n--format default or json\n--thinking show thinking blocks';
  const error = 'OpenCode 退出码 1：\nCLI 未在 stderr 输出原因。\n怎么恢复：免费模型额度用尽时等待重置或换模型';
  db.createMessage({ id: 'legacy-user', session_id: legacyId, role: 'user', content: '帮我检查项目设置。', created_at: date });
  db.createMessage({ id: 'legacy-usage', session_id: legacyId, role: 'assistant', content: usage,
    author_agent_id:'opencode', created_at: new Date(Date.now() + 10).toISOString(), blocks: JSON.stringify([
      { type: 'text', id: 'help', text: usage, state: 'done' },
      { type: 'error', id: 'exit', message: error, errorKind: 'quota' },
    ]) });
  const count = calls.length;
  await page.goto(base + '/chat/' + legacyId);
  const legacyRow = page.locator('#msg-legacy-usage');
  const failure = legacyRow.locator('[data-chat-failure="cli-usage"]');
  await failure.waitFor();
  assert.doesNotMatch(await legacyRow.innerText(), /--thinking|额度|仍在处理|切换模型/);
  assert.equal(await failure.locator('[data-chat-failure-switch]').count(), 0);
  const reason = failure.locator('[aria-expanded]');
  const shots = process.env.CLAB_COMPOSER_SHOTS;
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await failure.innerText(), 'OpenCode 只返回了命令帮助');
  assert.equal(await legacyRow.locator('.tc-actions-assistant .tc-act-btn').count(), 0);
  assert.equal(await failure.locator('.tc-chat-failure-tools').evaluate(el => getComputedStyle(el).opacity), '0');
  if (shots) await page.screenshot({path:join(shots, 'status.png'), animations:'disabled'});
  for (const width of [1180, 390]) {
    await page.setViewportSize({width, height: 680});
    await reason.hover();
    const layout = await failure.evaluate(el => {
      const centers = [...el.querySelectorAll('strong, svg')].map(node => {
        const box = node.getBoundingClientRect();
        return box.top + box.height / 2;
      });
      return { delta: Math.max(...centers) - Math.min(...centers), overflow: el.scrollWidth - el.clientWidth,
        opacity: getComputedStyle(el.querySelector('.tc-chat-failure-tools')).opacity };
    });
    assert(layout.delta <= 1 && layout.overflow <= 1 && layout.opacity === '1', JSON.stringify({width, layout}));
    if (shots) await page.locator('[data-chat-scroll]').screenshot({path:join(shots, 'hover-' + width + '.png'), animations:'disabled'});
  }
  await page.setViewportSize({width:1180, height:680});
  await reason.focus();
  await reason.press('Enter');
  assert.match(await legacyRow.innerText(), /--thinking/);
  await reason.press('Enter');
  await failure.locator('[data-chat-failure-retry]').click();
  await failure.getByRole('alert').waitFor();
  await failure.getByRole('button', {name:'取消',exact:true}).click();
  await failure.locator('[data-skip-failure]').click();
  const restoreOnPrompt = page.locator('#msg-legacy-user [data-user-actions] [data-skipped-failure]');
  await restoreOnPrompt.waitFor();
  await page.reload();
  await restoreOnPrompt.waitFor();
  assert.equal(await legacyRow.count(), 0, 'No empty assistant row after dismissing an error');
  const sidebar = page.locator('[data-conversation-item="opencode-usage"]');
  await sidebar.getByText('帮我检查项目设置。').waitFor();
  assert.doesNotMatch(await sidebar.innerText(), /已跳过这轮|重试|额度|--thinking/);
  if (shots) await page.screenshot({path:join(shots, 'skipped.png'), animations:'disabled'});
  assert.equal(db.getMessagesBySession(legacyId).at(-1).content, usage);
  assert.equal(calls.length, count);
  console.log('PASS OpenCode usage, skip, drafts, reload and history');

  // The old desktop client saved an exit summary, log location and unrelated advice.
  db.createSession({ id: refusalId, title: '查看可用资源', agent_id: 'opencode', model: 'opencode/example',
    kind: 'direct', cwd, created_at: date, updated_at: date });
  const legacyError = 'OpenCode 退出码 1：\nCLI 未在 stderr 输出原因，最后一次结构化错误：\n' +
    'This model is not available in your country\n可查看该 CLI 自己的日志：\nprivate-log-path\n怎么恢复：登录或等待免费额度重置。';
  db.createMessage({ id: 'region-user', session_id: refusalId, role: 'user', content: '查看可用资源。', created_at: date });
  db.createMessage({ id: 'region-error', session_id: refusalId, role: 'assistant', author_agent_id: 'opencode',
    content: legacyError, created_at: date, blocks: JSON.stringify([{ id: 'exit', type: 'error', message: legacyError, errorKind: 'auth' }]) });
  await page.goto(base + '/chat/' + refusalId);
  const refusalRow = page.locator('[data-conversation-item="' + refusalId + '"]');
  const region = '该模型在你所在的国家或地区不可用。';
  const limit = '你已用完今天的免费消息。';
  await refusalRow.getByText(region).waitFor();
  await page.locator('[data-chat-failure="region"]').getByText(region).waitFor();
  assert.equal(await refusalRow.locator('[data-status-dot], .activity-marker').count(), 0);
  assert.equal(await page.locator('[data-chat-status], [data-chat-failure] button').count(), 0);
  const submitRefusal = async text => {
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat'), enter(text),
    ]);
    await response.finished();
    await refusalRow.getByText(limit).waitFor();
    assert.equal(db.getLatestSessionRun(refusalId).status, 'failed');
    const inbox = await (await page.request.get(base + '/api/workbench/inbox')).json();
    return inbox.items.some(row => row.sessionId === refusalId && row.kind === 'failed');
  };
  assert.equal(await submitRefusal('查看其他可用资源。'), false);
  assert.equal(await textarea.inputValue(), '');
  await page.goto(base + '/chat/' + legacyId);
  await refusalRow.getByText(limit).waitFor();
  assert.equal(await refusalRow.locator('[data-status-dot], .activity-marker').count(), 0);
  await refusalRow.locator('[role="button"]').first().click();
  await page.locator('[data-chat-failure="free-limit"]').waitFor();
  for (const width of [1180, 390]) {
    await page.setViewportSize({width, height: 680});
    await page.reload();
    const result = page.locator('[data-chat-failure="free-limit"]');
    await result.getByText(limit).waitFor();
    await result.hover();
    assert.equal(await page.locator('[data-chat-status], [data-chat-failure] button, [data-chat-failure] pre').count(), 0);
    assert.doesNotMatch(await page.locator('[data-chat-scroll]').innerText(), /private-log-path|登录|切换模型|未能完成回复|调用失败|退出码|请求受限|stderr/);
    assert.equal(await result.evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    if (shots) await page.screenshot({path:join(shots, 'opencode-' + width + '.png'), animations:'disabled'});
  }
  await page.setViewportSize({width:1180, height:680});
  assert.equal(await submitRefusal('保留已有结果。'), true);
  await replies.getByText('已完成第一步。').waitFor();
  console.log('PASS OpenCode native refusals, narrow window, reload and partial work');

  await page.goto(`${base}/chat/${assistantId}`);
  await enter('整理助理测试稿');
  await replies.getByText('助理已整理开头。').waitFor();
  await enter('保留脚注');
  await guide.click();
  await replies.getByText('保留脚注', { exact: true }).waitFor();
  assert.equal(assistantTurns[0].steered, '保留脚注');
  await enter('撰写第一份附录');
  await row('撰写第一份附录').waitFor();
  await enter('撰写第二份附录');
  await row('撰写第二份附录').waitFor();
  await page.reload();
  await row('撰写第一份附录').waitFor();
  await pause.click();
  await resume.waitFor();
  assert.equal(assistantTurns.length, 1);
  await page.reload();
  await row('撰写第二份附录').waitFor();
  await resume.click();
  await replies.getByText('助理已继续完成。').waitFor();
  await pause.waitFor({ state: 'hidden' });
  for (const text of ['整理助理测试稿', '保留脚注', '助理已整理开头。']) assert.ok(assistantTurns[1].prompt.includes(text));
  assert.equal(db.getSession(assistantId).paused_message_id, null);
  await queued.getByRole('button', { name: '继续队列' }).click();
  await replies.getByText('正在整理第一份附录。').waitFor();
  await enter('补全页码');
  await row('补全页码').getByRole('button', { name: '引导', exact: true }).click();
  await replies.getByText('补全页码', { exact: true }).waitFor();
  assert.equal(assistantTurns[2].steered, '补全页码');
  appendix.resolve();
  await replies.getByText('第二份已交付。').waitFor();
  await queued.waitFor({ state: 'hidden' });
  assert.deepEqual(db.getMessagesBySession(assistantId).filter(m => m.role === 'user').map(m => m.content),
    ['整理助理测试稿', '保留脚注', '继续任务', '撰写第一份附录', '补全页码', '撰写第二份附录']);
  assert.equal(assistantTurns.length, 4);
  console.log('PASS assistant steering, reconnect, paused task after reload and explicit FIFO resume');

  await page.goto(base + '/chat/' + acceptanceId);
  await replies.getByText('可以开始准备动画。', { exact: true }).waitFor();
  await writeFile(join(cwd, 'receipt.txt'), 'pending');
  await enter('把 receipt.txt 的内容改为「confirmed」');
  await resume.waitFor();
  const originalTask = db.getSession(acceptanceId).paused_message_id;
  assert.ok(originalTask);
  assert.match(filePrompts[0], /check the saved result against the request yourself/);
  const fileIssue = page.locator('p[data-chat-failure=file]').last();
  await fileIssue.waitFor();
  assert.match(await fileIssue.innerText(), /没有检测到「receipt.txt」的改动/);
  assert.doesNotMatch(await fileIssue.innerText(), /未能完成回复|请核对|本轮/);
  const followup = page.locator('[data-prompt-suggestion]');
  await followup.waitFor();
  assert.equal(await textarea.inputValue(), '');
  await textarea.press('Tab');
  const guidanceText = await textarea.inputValue();
  assert.match(guidanceText, /先检查 receipt\.txt 的现状，按原要求补齐遗漏/);
  for (const attempt of [1, 2]) {
    assert.equal(deliveryCount, attempt);
    assert.equal(db.getSession(acceptanceId).paused_message_id, originalTask);
    assert.equal(db.getLatestSessionRun(acceptanceId).status, 'failed');
    const blocks = JSON.parse(db.getMessagesBySession(acceptanceId).at(-1).blocks);
    assert.ok(blocks.some(b => b.type === 'error' && /文件核验未通过.*receipt\.txt/.test(b.message)));
    assert.equal(await readFile(join(cwd, 'receipt.txt'), 'utf8'), 'pending');
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat'),
      attempt === 1 ? textarea.press('Enter') : resume.click(),
    ]);
    await response.finished();
    if (attempt === 1) {
      assert.equal(response.request().postDataJSON().resumePausedMessageId, originalTask);
      assert.ok(filePrompts[1].includes(guidanceText));
      assert.ok(filePrompts[1].includes('把 receipt.txt 的内容改为「confirmed」'));
      await resume.waitFor();
      await page.reload();
      await resume.waitFor();
      assert.equal(await followup.count(), 0, 'History must not repeat a live suggestion');
    }
  }
  await resume.waitFor({ state: 'hidden' });
  assert.equal(db.getSession(acceptanceId).paused_message_id, null);
  assert.equal(db.getLatestSessionRun(acceptanceId).status, 'finished');
  assert.equal(await readFile(join(cwd, 'receipt.txt'), 'utf8'), 'confirmed');
  console.log('PASS file acceptance rejects false reports, retains the task after reload and accepts a real edit');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
process.exit(failed ? 1 : 0);
