import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

process.env.CLAB_AUTO_REFLECT = '0';
const { registry } = await import('../server/agents/registry.ts');
const { default: db, appendGroupState, createSession, getMessagesBySession, getSession, updateSession } = await import('../server/db.ts');
const { ASSISTANT_SESSION_ID } = await import('../shared/assistant-session.ts');
const { app } = await import('../server/index.ts');
const { startTurnUsage, finishTurnUsage } = await import('../server/turn-records.ts');
const agents = ['codex', 'qoder'];
const sessionId = 'group-intent-fixture';
const at = new Date().toISOString();
createSession({ id: sessionId, title: '回复与任务验证', model: '', kind: 'group', agent_ids: JSON.stringify(agents),
  orchestration: 'dispatch', created_at: at, updated_at: at });
createSession({ id: ASSISTANT_SESSION_ID, title: '我的助理', model: 'gpt-5.4', kind: 'direct', agent_id: 'codex',
  pinned: 1, created_at: at, updated_at: at });
appendGroupState({ sessionId, plan: '你们好', decisions: [], openQuestions: [], notes: ['Codex 回复了问候'], evidence: [], updatedBy: 'orchestrator' });
startTurnUsage({ id: 'last-qoder', roundId: 'past', sessionId, agentId: 'qoder', phase: 'work' });
finishTurnUsage('last-qoder', 'error', undefined, { failure: { kind: 'authentication' } });

const registered = registry.get.bind(registry);
registry.get = id => {
  const agent = registered(id);
  return agent && agents.includes(id) ? { ...agent, diagnostic: undefined, status: { ...agent.status, availability: 'ready', installed: true } } : agent;
};
let slowProbeId;
let timedOutId;
registry.needsProbe = ids => !!slowProbeId && ids.includes(slowProbeId);
registry.ensureProbed = async () => {
  timedOutId = slowProbeId;
  return { timedOut: slowProbeId ? [slowProbeId] : [] };
};
registry.prewarm = () => {};
registry.ensureProbedInBackground = () => {};
registry.probeAll = async () => [];
let probes = 0;
let forcedProbes = 0;
let offline;
const mockGet = registry.get;
registry.get = id => {
  const agent = mockGet(id);
  if (!agent) return;
  if (offline === id) return { ...agent, status: { ...agent.status, availability: 'unreachable', statusSummary: '连接不可用' } };
  if (timedOutId === id) return { ...agent, status: { ...agent.status, availability: 'unknown', probeState: 'timeout' } };
  return agent;
};
registry.probeSingle = async id => { probes++; return registry.get(id); };
registry.probeOne = async (id, force) => { if (force) forcedProbes++; return registry.get(id); };
const calls = [];
let releaseStreaming;
registry.stream = async function* (id, ctx) {
  const routing = ctx.prompt.includes('候选成员及能力') && ctx.prompt.includes('"assignments"');
  calls.push({ id, routing, prompt: ctx.prompt, sessionId: ctx.sessionId });
  yield { type: 'init', sessionId: ctx.sessionId, receipt: { providerName: 'Fixture provider', requestedModel: 'fixture-model' } };
  await wait(100);
  if (id === 'qoder' && ctx.prompt.includes('检查运行中的状态')) {
    const released = new Promise(resolve => { releaseStreaming = resolve; });
    yield { type: 'thinking', content: '正在核对测试数据' };
    yield { type: 'text', content: '我正在整理结果。' };
    await released;
  }
  yield { type: 'text', content: routing ? '{"assignments":[{"agentId":"qoder","subtask":"核对清单并给出结论"}]}' : `${id} 已给出完整答复。` };
  yield { type: 'done', tokens: routing ? 27271 : 40 };
};

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
const blackboard = '/api/blackboard?sessionId=' + sessionId;
async function request(path, body, status = 200, method = 'POST') {
  const response = await fetch(base + path, body === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(response.status, status);
  return response;
}
const send = async (message, options = {}) => (await (await request('/api/group-chat', {
  sessionId, agentIds: agents, orchestration: 'dispatch', message, worktree: false, ...options,
})).text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
const readBoard = async () => (await (await request(blackboard)).json()).state;

try {
  assert.equal(await readBoard(), null);
  await send('你们好');
  assert.deepEqual(calls.map(item => item.id), ['codex']);
  assert.equal(await readBoard(), null);

  const diagnostic = await send('为啥qoder不可用');
  const note = diagnostic.find(event => event.diagnosticAgentId === 'qoder');
  assert.ok(note?.messageId);
  assert.equal(JSON.parse(getMessagesBySession(sessionId).find(message => message.id === note.messageId).blocks)[0].diagnosticAgentId, 'qoder');
  assert.equal(calls.length, 1);
  const snapshot = await (await request('/api/agents/qoder?lastCall=1')).json();
  assert.equal(snapshot.agent.status.availability, 'ready');
  assert.equal(snapshot.lastCall.status, 'error');
  assert.equal(snapshot.lastCall.failure, 'authentication');
  await request('/api/agents/qoder/probe', {});
  assert.equal(probes, 1);
  assert.equal(calls.length, 1);
  await send('@Qoder 帮我看一下');
  assert.deepEqual(calls.map(item => item.id), ['codex', 'qoder']);
  assert.equal(await readBoard(), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM group_state WHERE session_id=?').get(sessionId).n, 1);

  const task = '请分工核对发布清单';
  timedOutId = 'codex';
  const round = await send(task);
  timedOutId = undefined;
  assert.deepEqual(calls.slice(2).map(item => [item.id, item.routing]), [['codex', true], ['qoder', false]]);
  assert.equal(round.filter(event => event.type === 'group_note').length, 0);
  const result = await (await request(`/api/sessions/${sessionId}/turn-records/usage`)).json();
  const details = result.rounds[0];
  assert.deepEqual(details.calls.map(call => [call.agentId, call.phase, call.tokens]), [['codex', 'route', 27271], ['qoder', 'work', 40]]);
  assert.equal(details.calls[1].providerReceipt.providerName, 'Fixture provider');
  assert.ok(details.routingNotes.some(note => note.includes('核对清单')));
  let board = await readBoard();
  assert.equal(board.plan, task);
  assert.equal(board.resolved_at, null);
  assert.equal(board.progress[0].status, 'done');
  const previousCalls = calls.length;
  await send('@Qoder 继续检查这条建议');
  await send('@Codex @Qoder 请分工检查另一个方案');
  assert.deepEqual(calls.slice(previousCalls).map(item => [item.id, item.routing]),
    [['qoder', false], ['codex', false], ['qoder', false]]);
  assert.deepEqual(await readBoard(), board, '临时点名不改写团队任务或进度');
  await send('继续核对遗漏的项目');
  assert.equal((await readBoard()).plan, task);
  await send('请分工审阅新说明');
  board = await readBoard();
  assert.equal(board.plan, '请分工审阅新说明');
  await request('/api/blackboard/resolve', { sessionId, version: board.version - 1 }, 409);
  await request('/api/blackboard/resolve', { sessionId, version: board.version });
  assert.ok((await readBoard()).resolved_at);

  const sessionPath = `/api/sessions/${sessionId}`;
  const setOwner = (groupReplyOwner, status = 200) => request(sessionPath, { groupReplyOwner }, status, 'PATCH');
  await setOwner('missing-agent', 400);
  await setOwner('qoder');
  const count = calls.length;
  await request('/api/group-chat', {
    sessionId, agentIds: agents, orchestration: 'dispatch', message: '你是谁', expectedReplyOwner: 'codex',
  }, 409);
  assert.equal(calls.length, count);
  await send('你是谁', { expectedReplyOwner: 'qoder', agentIds: ['codex'] });
  assert.equal(calls.at(-1).id, 'qoder');
  assert.deepEqual(JSON.parse(getSession(sessionId).agent_ids), agents);
  offline = 'qoder';
  const unavailable = await send('今天安排什么', { expectedReplyOwner: 'qoder' });
  assert.equal(calls.length, count + 1);
  assert.equal(unavailable.find(event => event.diagnosticAgentId)?.diagnosticAgentId, 'qoder');
  offline = undefined;

  slowProbeId = 'qoder';
  const afterProbeTimeout = await send('@Qoder 回报身份');
  assert.equal(afterProbeTimeout.find(event => event.type === 'run_start')?.agentId, 'qoder');
  assert.equal(calls.length, count + 2);
  assert.equal(calls.at(-1).id, 'qoder');
  slowProbeId = undefined;
  await send('回报身份', { expectedReplyOwner: 'qoder' });
  assert.equal(calls.length, count + 3);
  assert.equal(calls.at(-1).id, 'qoder');
  assert.equal(forcedProbes, 0);
  timedOutId = undefined;

  await setOwner(ASSISTANT_SESSION_ID);
  const personal = await send('你是谁', { expectedReplyOwner: ASSISTANT_SESSION_ID });
  const started = personal.find(event => event.type === 'run_start');
  assert.equal(started.assistantName, '我的助理');
  assert.equal(started.agentId, 'codex');
  assert.equal(getMessagesBySession(sessionId).find(message => message.id === started.messageId).assistant_name, '我的助理');
  assert.match(calls.at(-1).prompt, /显示名为 "我的助理"/);
  assert.notEqual(calls.at(-1).sessionId, sessionId);
  assert.notEqual(calls.at(-1).sessionId, ASSISTANT_SESSION_ID);
  const addressed = await send('@Codex 你是谁', { expectedReplyOwner: ASSISTANT_SESSION_ID });
  assert.equal(addressed.find(event => event.type === 'run_start').assistantName, undefined);
  assert.equal(calls.at(-1).sessionId, sessionId);
  assert.doesNotMatch(calls.at(-1).prompt, /显示名为 "我的助理"/);
  updateSession(ASSISTANT_SESSION_ID, { agent_id: 'qoder', model: 'auto' });
  const following = await send('再介绍一下', { expectedReplyOwner: ASSISTANT_SESSION_ID });
  assert.equal(following.find(event => event.type === 'run_start').assistantName, '我的助理');
  assert.equal(calls.at(-1).id, 'qoder');
  updateSession(ASSISTANT_SESSION_ID, { agent_id: 'codex', model: 'gpt-5.4' });
  await setOwner('codex');

  if (process.env.CLAB_WEB_DIR) {
    const { chromium } = await import('playwright-core');
    const { resolveChromePath } = await import('./lib/chrome.mjs');
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    const page = await browser.newPage({ viewport: { width: 1180, height: 800 }, locale: 'zh-CN' });
    await page.goto(`${base}/chat/${sessionId}`);
    const card = page.locator('[data-group-agent-check="qoder"]');
    const originalCheck = card.first();
    await originalCheck.getByRole('button', { name: '重新检测 Qoder', exact: true }).waitFor();
    const systemCard = originalCheck.locator('xpath=ancestor::*[@data-clab-connection-check][1]');
    assert.match(await systemCard.innerText(), /Clab 连接检查/);
    assert.equal(await systemCard.locator('[data-agent-avatar]').count(), 0);
    await originalCheck.getByText('成功', { exact: true }).waitFor();
    assert.match(await originalCheck.locator('[data-group-check-last]').innerText(), /成功/);
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/agents/qoder/probe') && response.ok()),
      originalCheck.getByRole('button', { name: '重新检测 Qoder', exact: true }).click(),
    ]);
    assert.equal(probes, 2);
    assert.equal(await page.locator('[data-group-turn-usage]').count(), 0);
    assert.equal(await page.getByText('本轮详情', { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-provider-receipt]').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /27,271/);
    assert.match(await page.locator('[data-blackboard-bar] summary').innerText(), /任务已解决/);

    const composer = page.locator('t-chat-sender textarea').first();
    await composer.fill('@Qoder 请检查运行中的状态。');
    await composer.press('Enter');
    const streaming = page.getByText('Qoder 正在回复', { exact: true });
    await streaming.waitFor();
    await streaming.locator('xpath=ancestor::*[@data-message-id][1]').locator('[data-flow-answer]').waitFor();
    assert.equal(await page.locator('[data-stream-status]').count(), 1);
    const geometry = await streaming.evaluate(label => {
      const status = label.closest('[data-stream-status]');
      const row = status.closest('[data-message-id]');
      const avatar = row.querySelector('[data-agent-avatar]');
      const answer = row.querySelector('[data-flow-answer]');
      return { lefts: [avatar, answer, status].map(item => item?.getBoundingClientRect().left),
        processVisible: Boolean(row.querySelector('[data-flow-summary]')) };
    });
    assert.ok(geometry.lefts.every(left => typeof left === 'number'));
    assert.ok(Math.max(...geometry.lefts) - Math.min(...geometry.lefts) <= 1);
    assert.equal(geometry.processVisible, false);
    releaseStreaming();
    await streaming.waitFor({ state: 'hidden' });

    const scroller = page.locator('[data-chat-scroll]');
    await scroller.evaluate(container => { container.scrollTop = 0; });
    const jump = page.locator('[data-jump-latest]');
    await jump.waitFor();
    const [jumpBox, scrollBox] = await Promise.all([jump.boundingBox(), scroller.boundingBox()]);
    assert.ok(jumpBox && scrollBox && jumpBox.y >= scrollBox.y + scrollBox.height - 1);
    await jump.click();
    await jump.waitFor({ state: 'hidden' });

    const replyChip = page.locator('[data-group-model-trigger]');
    assert.equal((await replyChip.innerText()).trim(), '智能协作');
    await replyChip.click();
    await page.locator('[data-group-model-menu]').getByText('协调人 Codex').waitFor();
    await page.keyboard.press('Escape');
    const settings = page.locator('[data-titlebar] [data-right-panel-toggle]');
    await settings.click();
    await page.locator('[data-group-reply-owner]').click();
    await page.getByRole('option', { name: '我的助理（Codex）', exact: true }).click();
    await replyChip.click();
    await page.locator('[data-group-model-menu]').getByText('协调人 我的助理').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(getSession(sessionId).group_reply_owner, ASSISTANT_SESSION_ID);
    await settings.click();
    await composer.fill('@Qoder hi');
    assert.equal((await replyChip.innerText()).trim(), 'Qoder');
    await composer.fill('Qoder 为什么不可用');
    assert.match(await replyChip.innerText(), /Clab 连接检查/);
  }
  console.log('Group defaults, one-turn overrides, assistant identity and binding, local checks, usage and task blackboard passed.');
} finally {
  releaseStreaming?.();
  await browser?.close();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
