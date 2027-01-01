import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';
import { CHAT_ATTACHMENT_SEPARATOR } from '../shared/pasted-image.ts';
import { registry } from '../server/agents/registry.ts';
import { createMemory, invalidateMemory } from '../server/memstore/store.ts';
import { app } from '../server/index.ts';
import { createMessage, createSession, getSession, updateSession } from '../server/db.ts';
import { completedHistoryRows, SUMMARY_TOKEN_BUDGET, HISTORY_TOKEN_BUDGET } from '../server/history.ts';
import { agentHandoffSummary } from '../server/handoff-attachments.ts';
import { FORMULA_REVIEW_PROMPT } from '../shared/formula-review.ts';
import { FILE_WORK_PROMPT } from '../server/file-acceptance.ts';
import { estimateTokens } from '../server/context-tokens.ts';

process.env.CLAB_AUTO_REFLECT = '0';
const dir = process.env.CLAB_DATA_DIR;
const cwd = path.join(dir, 'work');
const outside = path.join(dir, 'private-area');
mkdirSync(path.join(cwd, 'input'), { recursive: true });
mkdirSync(outside);
const first = path.join(cwd, 'input', 'numbers.csv');
writeFileSync(first, 'original values');
writeFileSync(path.join(outside, 'external.csv'), 'outside values');
const guided = completedHistoryRows([
  {id:'prompt',role:'user',content:'检查表格'+CHAT_ATTACHMENT_SEPARATOR+'- '+first},
  {id:'answer',role:'assistant',content:'已核对'},
  {id:'extra',role:'user',steered_run_id:'run',content:'附加要求'+CHAT_ATTACHMENT_SEPARATOR+'- '+path.join(outside,'external.csv')},
]);
const handoff = agentHandoffSummary(guided,cwd,true,{});
assert.ok(handoff.includes('附加要求') && handoff.includes('input/numbers.csv') && handoff.includes('工作区外'));
assert.ok(!handoff.includes(cwd) && !handoff.includes('private-area'));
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
  seed('user', '制作清单，导出格式为 CSV，必须保留空值。');
  seed('assistant', '清单的内部代号是“水杉”，编号 TASK_3091。');
  seed('user', '更正，导出格式改为 XLSX。');
  seed('assistant', '已记录。');
  for (let i = 0; i < 150; i++) {
    seed('user', '检查清单第 ' + i + ' 行。');
    seed('assistant', '该行的字段名称及类型均已核对。'.repeat(3));
  }
  const bounded = await change('doubao');
  assert.match(bounded, /XLSX/);
  assert.match(bounded, /保留空值/);
  assert.match(bounded, /TASK_3091/);
  const lookup = '回忆之前“水杉”的编号。';
  const firstHttp = await ask({ message: lookup });
  assert.match(firstHttp, /TASK_3091/);
  assert.equal(firstHttp.split('TASK_3091').length, 2);
  assert.match(firstHttp, /XLSX/);
  assert.equal(calls.at(-1).history, undefined);
  await ask({ message: '继续核对。' });
  assert.match(JSON.stringify(calls.at(-1).history), /XLSX/);
  assert.match(await change('codex'), /XLSX/);
  assert.match(await ask({ message: '继续核对。' }), /XLSX/);
  await change('doubao');
  // Existing clients can have a full-budget saved snapshot from before this upgrade.
  updateSession(sessionId, { handoff_context: '用户：输出格式改为 XLSX。\n助手：' + '背景信息'.repeat(730) });
  const legacy = await ask({ message: lookup });
  assert.match(legacy, /TASK_3091/);
  assert.match(legacy, /XLSX/);
  assert.equal(legacy.split(lookup).length, 2, 'do not recall the old question as evidence');
  assert.ok(legacy.startsWith(FILE_WORK_PROMPT + '\n\n【本会话相关摘录】') && legacy.endsWith(lookup));
  const background = legacy.slice(FILE_WORK_PROMPT.length, -lookup.length).replace(FORMULA_REVIEW_PROMPT, '').trim();
  assert.ok(estimateTokens(background) <= HISTORY_TOKEN_BUDGET);
  seed('user', '表格批次 MAP-614，请保留数据。');
  seed('assistant', '编号,列名,读数\n' + Array.from({length: 240}, (_, i) =>
    (20000 + i) + ',入库,' + (i * 17)).join('\n'));
  const compact = await change('codex');
  assert.doesNotMatch(compact, /20133,入库/);
  const row = await ask({message: '查询表格中 20133 的第三列。'});
  assert.match(row, /编号,列名,读数\n20133,入库,2261/);
  assert.equal(row.split('20133,入库').length, 2);
  assert.doesNotMatch(row, /20132,入库|20134,入库/);
  seed('user', '## 4.3.6 (2025-05-15)\nDefault RiverLimit to 53 units.');
  seed('assistant', '收到');
  await change('doubao');
  updateSession(sessionId, { handoff_context: '用户：继续对照更新说明。' });
  const recovered = await ask({ message: 'RiverLimit 的默认值对应哪个版本？' });
  assert.match(recovered, /本会话相关摘录/);
  assert.match(recovered, /4\.3\.6 2025-05-15 Default RiverLimit to 53 units/);

  seed('user', '记录两个系统的参数。');
  seed('assistant', 'BetaPool 的默认值为 48。');
  for (let i = 0; i < 6; i++) {
    seed('user', '检查配置第 ' + i + ' 项。');
    seed('assistant', 'AlphaQueue 的默认值为 16。');
  }
  await change('codex');
  updateSession(sessionId, { handoff_context: '用户：继续核对系统参数。' });
  const compared = await ask({ message: '请对比 AlphaQueue 和 BetaPool 的默认值。' });
  assert.equal(compared.split('AlphaQueue 的默认值为 16').length, 2);
  assert.equal(compared.split('BetaPool 的默认值为 48').length, 2);
  await change('doubao');
  await ask({ message: '继续。' });

  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/memory';
  const read = async () => (await fetch(endpoint + '?cwd=' + encodeURIComponent(cwd), { headers })).json();
  const save = (core, expectedRevision) => fetch(endpoint, {
    method: 'PUT', headers, body: JSON.stringify({ scope: 'project', cwd, core, expectedRevision }),
  });
  const initial = await read();
  assert.notEqual(initial.revision, initial.project.revision);
  const saved = await save('release-79', initial.project.revision);
  assert.equal(saved.status, 200);
  const revision = (await saved.json()).core.revision;
  assert.notEqual(revision, initial.project.revision);
  const conflict = await save('outdated', initial.project.revision);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'MEMORY_CONFLICT');
  const current = await read();
  assert.equal(current.project.core, 'release-79');
  assert.equal(current.project.revision, revision);
  assert.equal(current.core, initial.core);
  const entry = createMemory({ scope: 'project', scopeKey: cwd, type: 'fact', claim: '雾灯代号：MIST-796',
    status: 'active', author: 'user', evidence: [{ convKey: 'manual', quote: 'MIST-796' }] });
  const factPrompt = await ask({ message: '雾灯的代号是什么？' });
  assert.match(factPrompt, /MIST-796/);
  invalidateMemory(entry.id, 'user');
  assert.doesNotMatch(await ask({ message: '雾灯的代号是什么？' }), /MIST-796/);
  await ask({ message: '导出格式改为 ODS。禁止上传。' });
  const detail = await fetch('http://127.0.0.1:' + server.address().port +
    '/api/sessions/' + sessionId + '/task-highlights', { headers });
  const { state } = await detail.json();
  assert(state.some(item => item.kind === 'correction' && item.text.includes('ODS')));
  assert(!state.some(item => item.kind === 'correction' && item.text.includes('XLSX')));
  assert.doesNotMatch(JSON.stringify(state), /private-area|rawraw|outside values|original values/);
  console.log('Verified proactive recall, governed facts, live task state and HTTP memory conflicts.');
  console.log('Verified workspace attachment references, constraints, missing and external files, changed roots and HTTP history.');
} finally {
  await new Promise(resolve => server.close(resolve));
}
