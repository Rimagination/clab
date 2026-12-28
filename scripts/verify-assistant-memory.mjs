import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { assistantMemoryScope } from '../server/assistant-memory.ts';
import { ensureAssistantSession, setAssistantSessionModel } from '../server/assistant-session.ts';
import { registry } from '../server/agents/registry.ts';
import { createSession, getMessagesBySession, getSession, updateSession } from '../server/db.ts';
import { app } from '../server/index.ts';
import { createMemory, getEvidence, getMemory, invalidateMemory } from '../server/memstore/store.ts';
import { reserveScheduleStep, setScheduleReservation } from '../server/schedule-receipts.ts';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';

process.env.CLAB_AUTO_REFLECT = '0';
const assistant = ensureAssistantSession();
// These two test agents share default mode. DeepSeek Harness cannot enforce plan mode.
updateSession(assistant.id, { permission_mode: 'default' });
setAssistantSessionModel(assistant, { agentId: 'codex', model: 'test-codex' });
const now = new Date().toISOString();
const ordinary = createSession({ id: randomUUID(), title: '普通对话', kind: 'direct', agent_id: 'deepseek-harness',
  model: 'test-deepseek', created_at: now, updated_at: now });

function save(claim, overrides = {}) {
  const row = createMemory({ ...assistantMemoryScope, type: 'preference', claim, status: 'active', author: 'user',
    evidence: [{ convKey: 'fixture:assistant-memory', quote: claim }], ...overrides });
  assert.ok(row);
  return row;
}

const relevant = save('核对论文时优先查原文。');
save('核对论文时附上候选引用。', { status: 'candidate' });
const other = save('核对论文时查看其他会话的偏好。', { scopeKey: ordinary.id });
save('绘制地图时使用等积投影。');
const old = save('核对论文时列出过期清单。');
invalidateMemory(old.id, 'user');

const calls = [];
const getAgent = registry.get.bind(registry);
registry.get = agentId => {
  const agent = getAgent(agentId);
  return agent && { ...agent, status: { ...agent.status, availability: 'ready' } };
};
registry.needsProbe = () => false;
registry.stream = async function* (agentId, { sessionId, prompt }) {
  calls.push({ agentId, sessionId, prompt });
  yield { type: 'text', content: '测试回复。' };
  yield { type: 'done' };
};

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const headers = { 'Content-Type': 'application/json' };
if (process.env[CLAB_LOCAL_TOKEN_ENV]) headers[CLAB_TOKEN_HEADER] = process.env[CLAB_LOCAL_TOKEN_ENV];
const message = '请检查这篇论文。';

async function turn(sessionId, text = message, options = {}) {
  const turnCount = calls.length;
  const response = await fetch(`${base}/api/chat`, { method: 'POST', headers,
    body: JSON.stringify({ sessionId, message: text, ...options }), signal: AbortSignal.timeout(10000) });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.match(body, /"type":"run_end"[^\r\n]+"status":"ok"/);
  assert.equal(calls.length, turnCount + 1);
  const { agentId, prompt } = calls.at(-1);
  const lines = prompt.split('\n');
  const start = lines.findIndex(line => line.startsWith('【助理私有记忆】'));
  assert.equal(getMessagesBySession(sessionId).filter(row => row.role === 'user').at(-1)?.content, text);
  return { agentId, memories: start < 0 ? [] : JSON.parse(lines[start + 2]) };
}

async function post(route, data, status = 200) {
  const response = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(data),
    signal: AbortSignal.timeout(10000) });
  const body = await response.text();
  assert.equal(response.status, status, body);
  return body;
}

try {
  const style = '以后回答先列三条结论';
  const corrected = '先列两条风险';
  for (const text of [style, '我的偏好']) {
    assert.match(await post('/api/chat', { sessionId: assistant.id, message: text }), new RegExp(style));
  }
  assert.equal(calls.length, 0);
  const list = await (await fetch(base + '/api/memstore?status=active&scope=session&scopeKey=' +
    encodeURIComponent(assistant.id), { headers })).json();
  const preference = list.memories.find(row => row.claim === style);
  assert.equal(preference.subject, 'personal:style');
  assert.deepEqual(await turn(assistant.id), { agentId: 'codex', memories: [relevant.claim] });
  assert.ok(calls.at(-1).prompt.includes(style));
  const switched = await fetch(`${base}/api/assistant/session/model`, { method: 'PUT', headers,
    body: JSON.stringify({ agentId: 'deepseek-harness', model: 'test-deepseek', expectedAgentId: 'codex', expectedModel: 'test-codex' }) });
  assert.equal(switched.status, 200, await switched.text());
  assert.deepEqual(await turn(assistant.id), { agentId: 'deepseek-harness', memories: [relevant.claim] });
  assert.ok(calls.at(-1).prompt.includes(style));
  updateSession(assistant.id, { sdk_session_id: 'earlier-preference' });
  const { created } = JSON.parse(await post('/api/memstore/' + preference.id + '/supersede', { claim: corrected }));
  assert.equal(getSession(assistant.id).sdk_session_id, null);
  await turn(assistant.id, '检查这份材料。');
  assert.ok(calls.at(-1).prompt.includes(corrected) && !calls.at(-1).prompt.includes(style));
  assert.deepEqual((await turn(assistant.id, message, { backgroundTurn: true })).memories, [relevant.claim]);
  assert.deepEqual((await turn(assistant.id, '你好。')).memories, []);
  assert.deepEqual((await turn(ordinary.id, message, { agentId: 'deepseek-harness' })).memories, []);
  assert.ok(!calls.at(-1).prompt.includes(corrected));
  const members = ['codex', 'deepseek-harness'];
  const group = createSession({ id: randomUUID(), title: '无关团队', kind: 'group', agent_ids: JSON.stringify(members),
    orchestration: 'broadcast', model: '', created_at: now, updated_at: now });
  const before = calls.length;
  await post('/api/group-chat', { sessionId: group.id, agentIds: members, message, orchestration: 'broadcast' });
  const team = calls.slice(before);
  assert.deepEqual(team.map(call => call.agentId).sort(), members);
  assert.ok(team.every(call => !call.prompt.includes(corrected) && !call.prompt.includes(relevant.claim)));
  await post('/api/memstore/' + other.id + '/delete-preference', {}, 409);
  assert.equal(getMemory(other.id).claim, other.claim);
  await post('/api/memstore/' + created.id + '/delete-preference', {});
  for (const id of [preference.id, created.id]) {
    assert.equal(getMemory(id), null);
    assert.deepEqual(getEvidence(id), []);
  }
  setAssistantSessionModel(getSession(assistant.id), { agentId: 'codex', model: 'test-codex' });
  await turn(assistant.id);
  assert.ok(!calls.at(-1).prompt.includes(style) && !calls.at(-1).prompt.includes(corrected));
  assert.ok(getMessagesBySession(assistant.id).some(row => row.content === style));
  await post('/api/chat', { sessionId: assistant.id, message: '记住，以后叫我小何。' });
  await turn(assistant.id, '今天好。');
  assert.match(calls.at(-1).prompt, /"style":\["以后叫我小何"\]/);

  const compound = '以后回答先给结论，用中文回答';
  const newer = '以后回答先讲依据';
  const onceOnly = '记住，这次请用英文回答，先给结论，核对论文。';
  const preview = async request => JSON.parse(await post('/api/memstore/assistant/preview', { request })).memories;
  for (const text of [compound, newer]) {
    assert.match(await post('/api/chat', { sessionId: assistant.id, message: text }), /已更新助理私有记忆/);
  }
  const savedCount = getMessagesBySession(assistant.id).length;
  const called = calls.length;
  const legacy = save('仅本轮用英文回答');
  const defaults = await preview(message);
  const oldChoice = defaults.find(row => row.claim === compound);
  assert.deepEqual(oldChoice.preview, { effective: '用中文回答', reason: '较新的偏好优先' });
  assert.equal(defaults.find(row => row.claim === newer).preview.effective, newer);
  const temporary = await preview(onceOnly);
  assert.deepEqual(temporary.find(row => row.id === legacy.id).preview, { effective: '', reason: '仅当时有效' });
  assert.equal(calls.length, called);
  assert.equal(getMessagesBySession(assistant.id).length, savedCount);
  for (const text of [compound, newer]) {
    assert.deepEqual(temporary.find(row => row.claim === text).preview, { effective: '', reason: '本次要求优先' });
  }
  const result = await turn(assistant.id, onceOnly);
  const actualStyle = () => JSON.parse(calls.at(-1).prompt.split('\n').find(line => line.startsWith('{"style":'))).style;
  assert.deepEqual(actualStyle(), ['以后叫我小何']);
  assert.deepEqual(result.memories, [relevant.claim]);
  assert.deepEqual((await preview(message)).map(row => row.id), defaults.map(row => row.id));
  await post('/api/memstore/' + oldChoice.id + '/supersede', { claim: '仅本轮用英文回答' }, 400);
  assert.equal(getMemory(oldChoice.id).claim, compound);
  await turn(assistant.id, message);
  assert.deepEqual(actualStyle(), [newer, '用中文回答', '以后叫我小何']);
  assert.deepEqual((await preview(message)).map(row => row.preview.effective).filter(Boolean).sort(),
    [...actualStyle(), relevant.claim].sort());
  assert.match(await post('/api/chat', { sessionId: assistant.id, message: '以后请用英文回答' }), /已更新助理私有记忆/);
  await turn(assistant.id, '请说明这个结果。');
  assert.ok(actualStyle().includes('以后请用英文回答'));
  assert.ok(!actualStyle().some(text => /先给结论|用中文回答/.test(text)));

  for (const text of ['以后写报告都用表格', '以后写报告都用自然段', '以后做预算都用表格']) {
    assert.match(await post('/api/chat', { sessionId: assistant.id, message: text }), /已更新助理私有记忆/);
  }
  assert.deepEqual((await turn(assistant.id, '写报告。')).memories, ['以后写报告都用自然段']);
  assert.deepEqual((await turn(assistant.id, '做预算。')).memories, ['以后做预算都用表格']);
  assert.deepEqual((await turn(assistant.id, '请解释自然段的含义。')).memories, []);
  assert.deepEqual((await turn(assistant.id, '这次用表格，写报告。')).memories, []);

  const scheduled = randomUUID();
  reserveScheduleStep(assistant.id, scheduled);
  assert.deepEqual((await turn(assistant.id, message, { backgroundTurn: true, clientMessageId: scheduled })).memories, []);
  setScheduleReservation(assistant.id);
  invalidateMemory(relevant.id, 'user');
  assert.deepEqual((await turn(assistant.id)).memories, []);
  console.log('Assistant memory verified across Codex, DeepSeek Harness, private background turns and session boundaries.');
} finally {
  await new Promise(resolve => server.close(resolve));
}
