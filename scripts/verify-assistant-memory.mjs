import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { assistantMemoryScope } from '../server/assistant-memory.ts';
import { ensureAssistantSession, setAssistantSessionModel } from '../server/assistant-session.ts';
import { registry } from '../server/agents/registry.ts';
import { createSession, getMessagesBySession, updateSession } from '../server/db.ts';
import { app } from '../server/index.ts';
import { createMemory, invalidateMemory } from '../server/memstore/store.ts';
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
save('核对论文时查看其他会话的偏好。', { scopeKey: ordinary.id });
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

try {
  assert.deepEqual(await turn(assistant.id), { agentId: 'codex', memories: [relevant.claim] });
  const switched = await fetch(`${base}/api/assistant/session/model`, { method: 'PUT', headers,
    body: JSON.stringify({ agentId: 'deepseek-harness', model: 'test-deepseek', expectedAgentId: 'codex', expectedModel: 'test-codex' }) });
  assert.equal(switched.status, 200, await switched.text());
  assert.deepEqual(await turn(assistant.id), { agentId: 'deepseek-harness', memories: [relevant.claim] });
  assert.deepEqual((await turn(assistant.id, message, { backgroundTurn: true })).memories, [relevant.claim]);
  assert.deepEqual((await turn(assistant.id, '你好。')).memories, []);
  assert.deepEqual((await turn(ordinary.id, message, { agentId: 'deepseek-harness' })).memories, []);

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
