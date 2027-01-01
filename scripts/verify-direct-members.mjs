// node --import tsx scripts/verify-direct-members.mjs
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { registerLibraryRoutes } from '../server/routes/library.ts';
import { upsertConversation } from '../server/library/store.ts';
import { createMemory } from '../server/memstore/store.ts';
import sql, * as db from '../server/db.ts';
import { registry } from '../server/agents/registry.ts';
import { AGENT_DEFS, findDef, RETIRED_AGENT_IDS } from '../server/agents/definitions.ts';
import { saveCredential } from '../server/agent-credentials.ts';
import { branchBusy, branchNote, branchDelta, formatPairs } from '../server/agents/codex-branch.ts';
import { withoutNativeSession } from '../server/agents/types.ts';
import { registerChatRoutes } from '../server/routes/chat.ts';
import { registerSessionRoutes } from '../server/routes/sessions.ts';
import { isJimeng } from '../shared/media.ts';

process.env.CLAB_AUTO_REFLECT = '0';
const app = express();
app.use(express.json());
registerChatRoutes(app, { serverPort: null, port: 0 });
registerSessionRoutes(app);
registerLibraryRoutes(app);
const get = registry.get.bind(registry);
registry.get = id => {
  const agent = get(id);
  return agent && { ...agent, status: { ...agent.status, installed: true, availability: 'ready' } };
};
registry.needsProbe = () => false;
registry.ensureProbed = async () => {};
const calls = [];
let fail = false;
let detach = false;
let fork = false;
let busyBranch = false;
registry.stream = async function* (agent, ctx) {
  if (detach) ctx = withoutNativeSession(ctx);
  const token = fork ? randomUUID() : ctx.resumeToken || randomUUID();
  if (fork) ctx.codexSync.link = { source: ctx.resumeToken, branch: token, inbound: 'base' };
  calls.push({ ...ctx, agent, token });
  if (agent !== 'doubao') yield { type: 'init', sessionId: ctx.sessionId, resumeToken: isJimeng(agent) ? undefined : token };
  if (fork) yield { type: 'note', text: branchNote };
  if (fail) yield { type: 'error', message: busyBranch ? branchBusy : 'fixture failure' };
  else yield { type: 'text', content: 'RESULT_' + calls.length };
  yield { type: 'done' };
};
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const sessionId = randomUUID();
const base = '/api/sessions/' + sessionId;
const post = async (endpoint, body, method = 'POST') => {
  const res = await fetch(origin + endpoint, { method, headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const out = await res.text();
  assert.equal(res.status, 200, out.slice(0, 500));
  return out;
};
const change = async targetAgentId => JSON.parse(await post(base + '/handoff', { targetAgentId })).switchEvent.handoffSummary;
const ask = async (message, extra) => {
  const result = await post('/api/chat', { sessionId, message, ...extra });
  assert.ok(result.includes(fail ? '"status":"error"' : '"status":"ok"'), result.slice(-550));
  return calls.at(-1);
};
const state = agent => sql.prepare('SELECT * FROM group_member_sessions WHERE session_id=? AND agent_id=?').get(sessionId, agent);
function recordEvidence(reply, label) {
  const { round_id } = sql.prepare('SELECT round_id FROM turn_usage WHERE session_id=? AND message_id=?').get(sessionId, reply);
  sql.prepare('INSERT OR IGNORE INTO turn_file_reviews(session_id,round_id,status) VALUES(?,?,?)').run(sessionId, round_id, 'ready');
  sql.prepare('INSERT INTO turn_file_changes(id,session_id,round_id,path) VALUES(?,?,?,?)')
    .run(randomUUID(), sessionId, round_id, label + '.md');
  sql.prepare(`INSERT INTO verifications(id,session_id,message_id,command_id,command,kind,label,status,created_at)
    VALUES(?,?,?,'check','check','check',?,'pass',?)`).run(randomUUID(), sessionId, reply, label + '_TEST', new Date().toISOString());
}
try {
  const a = await ask('ORIGINAL_GOAL', { agentId: 'gemini' });
  const cli = findDef('gemini').cli;
  assert.equal(cli.extractResumeToken({ type: 'init', session_id: 'latest' }), null);
  assert.equal(cli.extractResumeToken({ type: 'init', session_id: a.token }), a.token);
  const next = await ask('SECOND_REQUEST', { model: 'gemini-pro' });
  assert.equal(next.resumeToken, a.token);
  const args = cli.buildArgs('test', next);
  assert.equal(args[args.indexOf('--resume') + 1], a.token);
  assert.throws(() => cli.buildArgs('test', { ...next, resumeToken: 'latest' }));
  assert.doesNotMatch(next.prompt, /ORIGINAL_GOAL/);
  const prior = state('gemini');
  assert.equal(prior.token, a.token);
  recordEvidence(prior.reply_id, 'A_EVIDENCE');
  // Simulate an upgrade from a version that stored only the active binding.
  sql.prepare('DELETE FROM group_member_sessions WHERE session_id=?').run(sessionId);
  assert.match(await change('claude'), /ORIGINAL_GOAL/);
  assert.equal(state('gemini').token, a.token);
  const b = await ask('B_ONLY API_KEY=sk-fake-private-123456');
  assert.equal(b.resumeToken, null);
  assert.match(b.prompt, /SECOND_REQUEST/);
  assert.match(b.prompt, /A_EVIDENCE/);
  recordEvidence(state('claude').reply_id, 'B_EVIDENCE');
  const delta = await change('gemini');
  const previewInfo = db.getSwitchesBySession(sessionId).at(-1).handoffPreview;
  assert.equal(previewInfo.mode, 'resume');
  assert.equal(previewInfo.available, 2);
  assert.equal(previewInfo.included, 2);
  assert.ok(previewInfo.tokens > 0 && previewInfo.tokens <= 1600);
  assert.match(delta, /B_EVIDENCE\.md/);
  assert.match(delta, /B_EVIDENCE_TEST/);
  assert.doesNotMatch(delta, /A_EVIDENCE/);
  assert.match(delta, /B_ONLY[\s\S]*RESULT_3/);
  assert.doesNotMatch(delta, /SECOND_REQUEST|ORIGINAL_GOAL|sk-fake|RESULT_[12]/);
  const back = await ask('A_AGAIN');
  assert.equal(back.resumeToken, a.token);
  assert.ok(back.prompt.includes(delta));
  assert.doesNotMatch(back.prompt, /ORIGINAL_GOAL|SECOND_REQUEST/);
  assert.equal(db.getSession(sessionId).handoff_context, null);
  assert.match(await change('claude'), /A_AGAIN/);
  assert.equal((await ask('B_AGAIN')).resumeToken, b.token);
  await change('gemini');
  assert.ok(!await change('claude'), 'switch without a message must not resend anything');
  assert.deepEqual(db.getSwitchesBySession(sessionId).at(-1).handoffPreview,
    { mode: 'resume', available: 0, included: 0, clipped: 0, tokens: 0 });
  assert.equal((await ask('B_NEXT')).resumeToken, b.token);
  assert.match(await change('gemini'), /B_AGAIN[\s\S]*B_NEXT/);
  assert.equal(db.getSession(sessionId).sdk_session_id, a.token);
  console.log('PASS Gemini exact UUID, model change, A/B/A/B, empty switch, bounded redacted delta');

  const before = state('gemini');
  fail = true;
  await ask('FAILED_TURN');
  assert.equal(state('gemini').reply_id, before.reply_id);
  assert.match(db.getSession(sessionId).handoff_context, /B_NEXT/);
  fail = false;
  const retry = await ask('RETRY', { resumeChoice: 'fresh' });
  assert.equal(retry.resumeToken, null);
  assert.match(retry.prompt, /ORIGINAL_GOAL/);
  assert.notEqual(retry.token, a.token);
  await change('claude');
  detach = true;
  const recovered = await ask('RECOVER');
  detach = false;
  assert.equal(recovered.resumeToken, null);
  assert.match(recovered.prompt, /ORIGINAL_GOAL/);
  assert.equal(state('claude').token, recovered.token);
  await change('gemini');
  await post(base, { permissionMode: 'plan' }, 'PATCH');
  assert.equal(state('claude'), undefined);
  const guarded = await ask('NEW_SCOPE');
  assert.equal(guarded.resumeToken, null);
  assert.match(guarded.prompt, /ORIGINAL_GOAL/);
  assert.match(await change('doubao'), /ORIGINAL_GOAL/);
  const http = await ask('HTTP_FIRST');
  assert.ok(!http.history && !http.resumeToken);
  assert.ok((await ask('HTTP_SECOND')).history.length);
  assert.match(await change('gemini'), /HTTP_FIRST/);
  const revised = db.getMessagesBySession(sessionId).find(m => m.content === 'ORIGINAL_GOAL');
  db.updateMessage(revised.id, { content: 'REVISED_GOAL' });
  const afterEdit = await ask('READ_EDIT');
  assert.equal(afterEdit.resumeToken, null);
  assert.match(afterEdit.prompt, /REVISED_GOAL/);
  assert.doesNotMatch(afterEdit.prompt, /ORIGINAL_GOAL/);
  await post(base + '/messages', {}, 'DELETE');
  assert.equal(state('gemini'), undefined);
  assert.equal(db.getSession(sessionId).sdk_session_id, null);
  const clean = await ask('CLEAN');
  assert.ok(!clean.resumeToken && !clean.prompt.includes('REVISED_GOAL'));
  console.log('PASS failure, retry, fallback, permission change, HTTP, edited history, clearing');

  await change('claude');
  await ask('NEW_ACCOUNT_CHECK');
  await change('gemini');
  saveCredential('gemini', { key: 'fixture-key-for-temporary-storage-only' });
  const newAccount = await ask('SWITCHED_ACCOUNT');
  assert.equal(newAccount.resumeToken, null);
  assert.match(newAccount.prompt, /CLEAN/);
  assert.doesNotMatch(newAccount.prompt, /fixture-key/);
  await post(base, { permissionMode: 'bypassPermissions' }, 'PATCH');
  // Jimeng keeps a media project and receives chat history without a native chat token.
  for (const id of ['jimeng-canvas', 'jimeng-drama']) {
    await change(id);
    await ask('ROUND_1_' + id);
    const next = await ask('ROUND_2_' + id);
    assert.equal(next.resumeToken, null, id);
    assert.equal(state(id), undefined, id);
    assert.equal(next.history.at(-2).content, 'ROUND_1_' + id);
    assert.equal(next.jimengInput, 'ROUND_2_' + id);
  }
  const native = AGENT_DEFS.map(d => d.descriptor)
    .filter(d => !RETIRED_AGENT_IDS.includes(d.id) && !isJimeng(d.id) && ['cli', 'sdk', 'acp'].includes(d.kind));
  const tokens = new Map();
  for (const { id } of native) {
    await change(id);
    const turn = await ask('ROUND_1_' + id);
    assert.equal(turn.resumeToken, null, id);
    assert.equal(state(id)?.token, turn.token, id);
    tokens.set(id, turn.token);
  }
  for (const { id } of native) {
    await change(id);
    const turn = await ask('ROUND_2_' + id);
    assert.equal(turn.resumeToken, tokens.get(id), id);
    assert.doesNotMatch(turn.prompt, new RegExp('ROUND_1_' + id + '(?![a-z0-9-])'), id);
  }
  assert.equal(new Set(tokens.values()).size, native.length);
  console.log('PASS account change and direct session roundtrip for ' + native.length + ' native agents');

  await change('codex');
  const source = (await ask('BEFORE_FORK')).token;
  fork = true;
  const branch = (await ask('ONLY_IN_CLAB API_KEY=sk-fake-private-123456')).token;
  fork = false;
  const sync = base + '/codex-sync';
  const pending = async () => (await fetch(origin + sync)).json();
  const preview = await pending();
  assert.equal(preview.count, 1);
  assert.match(preview.text, /ONLY_IN_CLAB/);
  assert.doesNotMatch(preview.text, /BEFORE_FORK|sk-fake|ROUND_2|创建分支/);
  assert.ok(!JSON.stringify(preview).includes(source) && !JSON.stringify(preview).includes(branch));
  const receipt = preview.receipt;
  assert.deepEqual(preview, await pending());
  await post(sync + '/ack', { receipt });
  assert.equal((await pending()).count, 0);
  await change('claude');
  await ask('OTHER_AGENT_ONLY');
  await change('codex');
  const resumed = await ask('BRANCH_DELTA');
  assert.equal(resumed.token, branch);
  assert.equal(resumed.codexSync.link.source, source);
  const nextBatch = await pending();
  assert.equal(nextBatch.count, 1);
  assert.match(nextBatch.text, /BRANCH_DELTA/);
  assert.doesNotMatch(nextBatch.text, /OTHER_AGENT_ONLY|ONLY_IN_CLAB/);
  const stale = await fetch(origin + sync + '/ack', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ receipt }) });
  assert.equal(stale.status, 409);
  fail = busyBranch = true;
  await ask('BUSY');
  fail = busyBranch = false;
  assert.equal((await pending()).count, 1);
  assert.equal((await ask('STILL_HERE')).token, branch);
  const first = resumed.codexSync.link.first;
  sql.prepare("UPDATE group_member_sessions SET codex_sync=NULL WHERE session_id=? AND agent_id='codex'").run(sessionId);
  const legacy = await ask('PRE_UPGRADE');
  assert.equal(legacy.codexSync.legacyFirst(), first);
  console.log('PASS branch persistence, manual handoff, stale receipt, agent isolation, busy retry, legacy branch');

  const pair = id => ({ id, status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'QUESTION_' + id + ' API_KEY=sk-fake-private-123456' }] },
    { type: 'reasoning', text: 'THINKING' }, { type: 'agentMessage', phase: 'commentary', text: 'HIDDEN' },
    { type: 'commandExecution', text: 'TOOL' }, { type: 'agentMessage', phase: 'final_answer', text: 'ANSWER_' + id },
  ] });
  const echoed = pair('echo');
  echoed.items[0].content[0].text = formatPairs([{ question: 'PASTED', answer: 'ECHO' }], true);
  const rpc = { async request(method, args) {
    if (method === 'thread/read') return { thread: { id: source, cwd: process.cwd() } };
    assert.equal(method, 'thread/turns/list');
    if (args.threadId === branch) return { data: [pair('local'), pair('base')] };
    assert.equal(args.threadId, source);
    return args.cursor ? { data: [pair('1'), pair('base')] } : {
      data: [{ ...pair('running'), status: 'inProgress' }, { ...pair('failed'), status: 'failed' },
        echoed, ...['7','6','5','4','3','2'].map(pair)], nextCursor: 'page2',
    };
  } };
  const stateIn = { legacyFirst: () => first };
  const read = () => branchDelta(rpc, stateIn, branch, source, process.cwd());
  const delta1 = await read();
  assert.equal(delta1.count, 6);
  assert.equal(delta1.more, true);
  assert.match(delta1.prefix, /QUESTION_1[\s\S]+ANSWER_6/);
  assert.doesNotMatch(delta1.prefix, /base|local|sk-fake|THINKING|HIDDEN|TOOL|ANSWER_7/);
  assert.equal(stateIn.link.inbound, 'base', 'reading does not acknowledge the batch');
  stateIn.link.inbound = delta1.inbound;
  const delta2 = await read();
  assert.equal(delta2.count, 1);
  assert.match(delta2.prefix, /QUESTION_7/);
  assert.doesNotMatch(delta2.prefix, /ANSWER_6|running|failed|ECHO|PASTED|echo/);
  stateIn.link.inbound = delta2.inbound;
  assert.equal((await read()).prefix, '');
  stateIn.link.inbound = 'gone';
  await assert.rejects(read, /checkpoint/);
  await assert.rejects(branchDelta(rpc, stateIn, branch, 'wrong', process.cwd()), /Parent/);
  console.log('PASS paginated native delta, clipping, filtering, echo suppression, no replay on missing anchor');

  await verifyLocalChat();
} finally {
  await new Promise(resolve => server.close(resolve));
}

async function verifyLocalChat() {
  fail = detach = fork = busyBranch = false;
  const root = db.dataDirPath;
  process.env.CODEX_SQLITE_HOME = root;
  const index = new DatabaseSync(join(root, 'state_5.sqlite'));
  index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, sandbox_policy TEXT, cwd TEXT)');
  const start = async (agent, permissionMode) => {
    const id = randomUUID();
    const key = agent + ':' + id;
    if (agent === 'codex') index.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(
      id, join(root,'state_5.sqlite'), JSON.stringify({type:'read-only'}),root);
    const entries = [
      ['user', '目标：交付星图。输出格式采用 CSV。'],
      ['assistant', 'HIDDEN_TOOL HIDDEN_THOUGHT', [{kind:'reasoning',text:'HIDDEN_THOUGHT'},
        {kind:'tool',name:'test',output:'HIDDEN_TOOL'}, {kind:'text',text:'SA-12 待办 导出星图。'}]],
      ['user', '记录 ZB-714 的校验码是 BIRCH_921。'],
      ['assistant', '已记录。'],
      ['user', '更正，输出格式改为 PDF。'],
      ['assistant', 'SA-12 已完成导出。SA-14 阻塞 外部依赖。'],
    ];
    upsertConversation({conv_key:key, source:agent, source_id:id, agent, project_dir:root,
      title:'local test', created_at:1, updated_at:6, message_count:entries.length},
      entries.map(([role,content,segments],seq)=>({seq,role,content,segments,ts:seq+1,author:null})));
    const endpoint = '/api/library/conversations/' + encodeURIComponent(key) + '/continue';
    const plan = await (await fetch(origin + endpoint)).json();
    assert.equal(plan.native,true);
    const body = {revision:plan.revision,agentId:agent,cwd:root,permissionMode,model:''};
    const created = JSON.parse(await post(endpoint,body));
    assert.equal(created.mode,'native');
    assert.equal(JSON.parse(await post(endpoint,body)).sessionId,created.sessionId);
    const sid = created.sessionId;
    assert.equal(db.getSession(sid).sdk_thread_permission,permissionMode);
    assert.doesNotMatch(JSON.stringify(db.getMessagesBySession(sid)),/HIDDEN_/);
    assert(!sql.prepare('SELECT * FROM group_member_sessions WHERE session_id=?').get(sid));
    return {id, sid, send:message=>ask(message,{sessionId:sid})};
  };
  createMemory({scope:'project',scopeKey:root,type:'decision',claim:'交付项目使用 NIGHT_MAP 图例。',author:'user',
    status:'active',evidence:[{convKey:'book',quote:'交付项目使用 NIGHT_MAP 图例。'}]});
  const imported = await start('codex','plan');
  const first = await imported.send('继续');
  assert.equal(first.resumeToken,imported.id);
  assert.equal(first.permissionMode,'plan');
  assert.match(first.prompt,/NIGHT_MAP/);
  assert.match(first.prompt,/PDF/);
  assert.match(first.prompt,/SA-14/);
  assert.doesNotMatch(first.prompt,/CSV|HIDDEN_|会话交接/);
  assert.equal(sql.prepare('SELECT token FROM group_member_sessions WHERE session_id=?').get(imported.sid).token,imported.id);
  const follow = await imported.send('请回忆之前 ZB-714 的校验码是什么？');
  assert.equal(follow.resumeToken,imported.id);
  assert.match(follow.prompt,/BIRCH_921/);
  const normal = await imported.send('写一句欢迎语');
  assert.equal(normal.resumeToken,imported.id);
  assert.doesNotMatch(normal.prompt,/NIGHT_MAP|BIRCH_921|SA-14|HIDDEN_|会话交接/);
  const fallback = await start('codex','plan');
  detach = true;
  const restarted = await fallback.send('确认交付内容');
  detach = false;
  assert.equal(restarted.resumeToken,null);
  assert.match(restarted.prompt,/PDF/);
  assert.doesNotMatch(restarted.prompt,/HIDDEN_/);
  const stale = await start('codex','plan');
  sql.prepare("UPDATE local_conversation_links SET native_scope='old-account' WHERE session_id=?").run(stale.sid);
  const recovered = await stale.send('检查交付内容');
  assert.equal(recovered.resumeToken,null);
  assert.match(recovered.prompt,/PDF/);
  const qoder = await start('qoder','bypassPermissions');
  assert.equal((await qoder.send('继续')).resumeToken,qoder.id);
  index.close();
  console.log('PASS native local import, task state, project memory, targeted recall, scope fallback and no replay');
}
