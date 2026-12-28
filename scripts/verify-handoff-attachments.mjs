import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';
import { CHAT_ATTACHMENT_SEPARATOR } from '../shared/pasted-image.ts';
import { registry } from '../server/agents/registry.ts';
import { app } from '../server/index.ts';
import { createMessage, createSession, getSession } from '../server/db.ts';
import { SUMMARY_TOKEN_BUDGET, HISTORY_TOKEN_BUDGET } from '../server/history.ts';
import { estimateTokens } from '../server/kb/chunk.ts';

process.env.CLAB_AUTO_REFLECT = '0';
const dir = process.env.CLAB_DATA_DIR;
const cwd = path.join(dir, 'work');
const outside = path.join(dir, 'private-area');
mkdirSync(path.join(cwd, 'input'), { recursive: true });
mkdirSync(outside);
const first = path.join(cwd, 'input', 'numbers.csv');
writeFileSync(first, 'original values');
writeFileSync(path.join(outside, 'external.csv'), 'outside values');
symlinkSync(outside, path.join(cwd, 'indirect'), 'junction');
const sessionId = 'switch-files';
const now = new Date().toISOString();
createSession({ id: sessionId, title: '换人处理附件', kind: 'direct', agent_id: 'antigravity',
  model: '', cwd, permission_mode: 'default', created_at: now, updated_at: now });
let index = 0;
function seed(role, content, blocks) {
  createMessage({ id: 'item-' + index, role, content, blocks, session_id: sessionId, model: null,
    created_at: new Date(Date.now() - 60000 + index++).toISOString(), tool_calls: null, author_agent_id: null });
}
seed('user', '计算平均值，不要改原文件。' + CHAT_ATTACHMENT_SEPARATOR + [
  first, first, path.join(cwd, 'missing.pdf'), path.join(outside, 'external.csv'),
  path.join(cwd, 'indirect', 'external.csv'), path.join(cwd, '.env'),
].map(file => '- ' + file).join('\n'));
seed('assistant', '收到');
seed('user', '必须保留三位小数。');
seed('assistant', '已确认', JSON.stringify([{ type: 'tool', output: 'raw'.repeat(100000) }, { type: 'text', text: '已确认' }]));
for (let i = 0; i < 24; i++) { seed('user', '检查第 ' + i + ' 行'); seed('assistant', '已检查'); }

const getAgent = registry.get.bind(registry);
registry.get = id => {
  const agent = getAgent(id);
  return agent && { ...agent, status: { ...agent.status, availability: 'ready' } };
};
registry.needsProbe = () => false;
const calls = [];
registry.stream = async function* (id, context) {
  calls.push(context);
  yield { type: 'text', content: '本地测试回复。' };
  yield { type: 'done' };
};
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const headers = { 'Content-Type': 'application/json' };
if (process.env[CLAB_LOCAL_TOKEN_ENV]) headers[CLAB_TOKEN_HEADER] = process.env[CLAB_LOCAL_TOKEN_ENV];
async function post(endpoint, payload, expected = 200) {
  const res = await fetch('http://127.0.0.1:' + server.address().port + endpoint,
    { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
  const body = await res.text();
  assert.equal(res.status, expected, body.slice(0, 200));
  return body;
}
const change = async targetAgentId => JSON.parse(await post('/api/sessions/' + sessionId + '/handoff',
  { targetAgentId })).switchEvent.handoffSummary;
async function ask(extra) {
  const response = await post('/api/chat', { sessionId, message: '继续', ...extra });
  assert.match(response, /"type":"run_end"[^\r\n]+"status":"ok"/);
  const { prompt, history } = calls.at(-1);
  assert.doesNotMatch(JSON.stringify([prompt, history]), /private-area|clab-verify-|rawraw|outside values|original values|\.env|indirect/);
  return prompt;
}
try {
  const snapshot = await change('codex');
  assert.ok(estimateTokens(snapshot) <= SUMMARY_TOKEN_BUDGET);
  assert.match(snapshot, /不要改原文件/);
  assert.match(snapshot, /必须保留三位小数/);
  assert.match(snapshot, /未交接 "missing.pdf"/);
  assert.equal(snapshot.match(/工作区外/g)?.length, 2);
  const prompt = await ask();
  assert.ok(prompt.includes(snapshot));
  assert.equal(prompt.match(/numbers\.csv/g)?.length, 1);
  const file = JSON.parse(prompt.match(/^可引用 (".+")$/m)[1]);
  assert.equal(path.resolve(cwd, file), first);
  assert.equal(readFileSync(path.join(cwd, file), 'utf8'), 'original values');
  assert.equal(getSession(sessionId).handoff_context, null);
  const http = await change('doubao');
  assert.ok(estimateTokens(http) <= HISTORY_TOKEN_BUDGET);
  assert.match(http, /未交接 "numbers.csv"，目标模型不能直接读取/);
  assert.ok((await ask()).includes(http));
  await ask({ message: '接着说明计算过程。' });
  assert.ok(calls.at(-1).history?.length);
  assert.match(await change('codex'), /可引用 "input\/numbers.csv"/);
  await post('/api/chat', { sessionId, message: '继续', cwd: outside }, 409);
  renameSync(first, path.join(cwd, 'moved.csv'));
  const changed = await ask();
  assert.match(changed, /工作区或文件已变化/);
  assert.doesNotMatch(changed, /可引用 "input/);
  console.log('Verified workspace attachment references, constraints, missing and external files, changed roots and HTTP history.');
} finally {
  await new Promise(resolve => server.close(resolve));
}
