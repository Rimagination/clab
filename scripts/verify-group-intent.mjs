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
const { updateBlackboard, getTaskBlackboard, pinToBlackboard, buildBlackboardPrefix } = await import('../server/blackboard.ts');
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
let advance;
const holdStage = () => new Promise(resolve => { advance = resolve; });
registry.stream = async function* (id, ctx) {
  const routing = ctx.prompt.includes('候选成员及能力') && ctx.prompt.includes('"assignments"');
  calls.push({ id, routing, prompt: ctx.prompt, sessionId: ctx.sessionId });
  yield { type: 'init', sessionId: ctx.sessionId, receipt: { providerName: 'Fixture provider', requestedModel: 'fixture-model' } };
  await wait(100);
  if (id === 'qoder' && ctx.prompt.includes('检查运行中的状态')) {
    const released = new Promise(resolve => { releaseStreaming = resolve; });
    await holdStage();
    yield { type: 'thinking', content: '正在核对测试数据' };
    await holdStage();
    yield { type: 'tool', id: 'img', name: 'ImageGeneration', input: {} };
    await holdStage();
    yield { type: 'tool_result', toolId: 'img', content: 'ok' };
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
  const room = 'decision-fixture';
  createSession({ id: room, title: '决策判断', kind: 'group', model: '', agent_ids: JSON.stringify(agents),
    orchestration: 'discussion', created_at: at, updated_at: at });
  const pending = '请你确认是否采用「书里的街角，巷口的故事」。';
  const report = {agentId:'codex', name:'Codex', status:'ok', text: '推荐采用甲方案。' + pending + '我决定采用乙方案。'};
  appendGroupState({ sessionId: room, plan: '周末夜读会', decisions: [pending, '建议采用甲方案。'],
    openQuestions: [], notes: [], evidence: [], updatedBy: 'orchestrator' });
  assert.deepEqual(getTaskBlackboard(room).decisions, []);
  assert.deepEqual(getTaskBlackboard(room).open_questions, [pending]);
  assert.doesNotMatch(buildBlackboardPrefix(room), /已定决策/);
  const discussion = updateBlackboard(room, { userMessage: '请讨论夜读会主题。', continueTask: false, reports: [
    { ...report, phase:'debate', text:'Codex，请你确认是否采用这项假设？' },
    { ...report, phase:'converge', text:'会后调查是否有人继续交谈。你确认采用这个主题吗？' },
  ] });
  assert.deepEqual(discussion.open_questions, ['你确认采用这个主题吗？']);
  assert.deepEqual(discussion.decisions, []);
  for (const text of ['要不要采用甲方案？', '如果采用方案 A，成本如何？', '我建议采用方案 A。', '我还没决定用哪个方案。', '我不采用甲方案。']) {
    const state = updateBlackboard(room, { userMessage:text, continueTask:false, reports:[report] });
    assert.deepEqual(state.decisions, [], text);
    assert(state.open_questions.includes(pending));
  }
  for (const text of ['我选乙', '就用第二个。', '我们决定采用乙方案。', '确认采用「街角夜读」。']) {
    const state = updateBlackboard(room, { userMessage:text, continueTask:false, reports:[report] });
    assert.deepEqual(state.decisions, [text]);
  }
  pinToBlackboard(room, 'decision', '保留二十个座位。');
  assert(getTaskBlackboard(room).decisions.includes('保留二十个座位。'));
  console.log('PASS user choices, pending confirmations, manual pins and older group records');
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
  assert.deepEqual(afterProbeTimeout.filter(e => e.type === 'group_stage').map(e => e.stage), ['checking','preparing']);
  assert.ok(!afterProbeTimeout.some(e => e.type === 'group_note' && e.text.includes('正在检查成员状态')));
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
    assert.equal(await page.locator('[data-blackboard-bar],.tc-round-board').count(), 0);

    const composer = page.locator('t-chat-sender textarea').first();
    slowProbeId = 'qoder';
    registry.ensureProbed = async () => { await holdStage(); return { timedOut: [] }; };
    await composer.fill('@Qoder 请检查运行中的状态。');
    await composer.press('Enter');
    const checking = page.locator('[data-group-stage="checking"]');
    await checking.waitFor({timeout: 6000});
    slowProbeId = undefined;
    advance();
    await page.locator('[data-stream-phase="waiting"]').getByText(/等待首次响应/).waitFor();
    assert.equal(await checking.count(), 0);
    // 等待模拟服务端进入当前阶段后再释放，避免前端比模拟数据流先返回。
    for (let n = 0; n < 50 && !releaseStreaming; n++) await wait(20);
    advance();
    await page.locator('[data-stream-phase="thinking"]').getByText(/正在思考/).waitFor();
    advance();
    await page.locator('[data-stream-phase="tool"]').getByText(/正在生成图像/).waitFor();
    advance();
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
        summaries: row.querySelectorAll('[data-flow-summary]').length,
        stepsVisible: Boolean(row.querySelector('[data-flow-steps]')) };
    });
    assert.ok(geometry.lefts.every(left => typeof left === 'number'));
    assert.ok(Math.max(...geometry.lefts) - Math.min(...geometry.lefts) <= 1);
    assert.equal(geometry.summaries, 1);
    assert.equal(geometry.stepsVisible, false);
    await streaming.click();
    await page.locator('[data-stream-status] [data-flow-steps]').waitFor();
    await streaming.click();
    // 浮层可覆盖消息，但不能挤短滚动区或跟随正文滚走。
    const scroller = page.locator('[data-chat-scroll]');
    const viewport = await scroller.boundingBox();
    await scroller.evaluate(container => { container.scrollTop = 0; });
    const jump = page.locator('[data-jump-latest]');
    await jump.locator('i').first().waitFor();
    const [jumpBox, inputBox] = await Promise.all([jump.boundingBox(), page.locator('[data-chat-composer]').boundingBox()]);
    assert.deepEqual(await scroller.boundingBox(), viewport);
    assert.ok(jumpBox && inputBox && jumpBox.y + jumpBox.height <= inputBox.y);
    assert.ok(Math.abs(jumpBox.x + jumpBox.width / 2 - inputBox.x - inputBox.width / 2) <= 1);
    assert.equal(await scroller.locator('[data-jump-latest]').count(), 0);
    assert.equal(await jump.locator('i').count(), 3);
    const waitForArrow = visible => page.waitForFunction(value => {
      const arrow = document.querySelector('[data-jump-latest] svg');
      return arrow && Number(getComputedStyle(arrow).opacity) === value;
    }, Number(visible));
    await waitForArrow(false);
    await jump.hover();
    await waitForArrow(true);
    await page.mouse.move(0, 0);
    await waitForArrow(false);
    releaseStreaming();
    await streaming.waitFor({ state: 'hidden' });
    await waitForArrow(true);
    assert.equal(await jump.locator('i').count(), 0);
    await jump.click();
    await jump.waitFor({ state: 'hidden' });
    assert.ok(await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));

    assert.equal(await page.locator('[data-group-model-trigger]').count(), 0);
    await page.getByRole('button',{name:'智能体协作',exact:true}).click();
    const owner = page.locator('[data-group-reply-owner]');
    assert.match(await owner.innerText(), /Codex/);
    await owner.click();
    await page.getByRole('option', { name: '我的助理（Codex）', exact: true }).click();
    await owner.getByText(/我的助理/).waitFor();
    await page.getByRole('button',{name:'关闭智能体协作'}).click();
    assert.equal(getSession(sessionId).group_reply_owner, ASSISTANT_SESSION_ID);
    await page.locator('[data-coordinator-picker]').getByText('我的助理').waitFor();
    assert.equal(await page.locator('[data-coordinator-model]').count(), 0);
    assert.match(await page.locator('[data-group-controls]').innerText(), /gpt-5\.4/i);
    await composer.fill('@Qo');
    await page.getByRole('option',{name:'Qoder',exact:true}).click();
    assert.equal(await composer.inputValue(), '@Qoder ');
    await composer.fill('Qoder 为什么不可用');
    assert.equal(await page.locator('[data-composer-mentions]').count(), 0);
  }
  console.log('Group defaults, one-turn overrides, assistant identity and binding, local checks, usage and task blackboard passed.');
} finally {
  releaseStreaming?.();
  await browser?.close();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
