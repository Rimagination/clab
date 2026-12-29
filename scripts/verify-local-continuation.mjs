// node --import tsx scripts/verify-local-continuation.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const root = mkdtempSync(join(tmpdir(), 'clab-continuation-'));
process.env.CLAB_DATA_DIR = root;
process.env.CHATMEM_DB_PATH = join(root, 'index.db');
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { getConversation, upsertConversation, listConversations } = await import('../server/library/store.ts');
const { prepareContinuation, previewContinuation, linkedConversationKeys } = await import('../server/library/continuation.ts');
const get = registry.get.bind(registry);
registry.get = id => {
  const info = get(id);
  return info && { ...info, status: { installed: true, availability: 'ready' } };
};

const seed = (agent, id, cwd = root, source = agent) => {
  const key = source + ':' + id;
  upsertConversation({ conv_key: key, source, source_id: id, agent, project_dir: cwd,
    title: 'same title', created_at: 1, updated_at: 2, message_count: 2 }, [
    { seq: 0, role: 'user', content: 'remember maple', ts: 1, author: null },
    { seq: 1, role: 'assistant', content: 'noted', ts: 1, author: null },
  ]);
  return key;
};
const options = plan => ({ revision: plan.revision, agentId: plan.agentId, cwd: plan.cwd, permissionMode: 'default', model: '' });
const original = randomUUID();
const key = seed('qoder', original);
const history = getConversation(key);
const before = db.getAllSessions().length;
const plan = previewContinuation(key);
assert(plan.native);
assert.equal(db.getAllSessions().length, before);
assert.throws(() => prepareContinuation(key, { ...options(plan), revision: 'stale' }));
assert.equal(db.getAllSessions().length, before);
const native = prepareContinuation(key, options(plan));
assert.equal(native.mode, 'native');
assert.equal(db.getSession(native.sessionId).sdk_session_id, original);
assert.equal(db.getSession(native.sessionId).handoff_context, null);
assert.equal(db.getMessagesBySession(native.sessionId).length, 2);
assert.equal(prepareContinuation(key, options(plan)).created, false);

const mirror = seed('qoder', 'archive', root, 'chatmem');
const index = new DatabaseSync(process.env.CHATMEM_DB_PATH);
index.exec('CREATE TABLE conversations (conversation_id TEXT, source_agent TEXT, source_conversation_id TEXT)');
index.prepare('INSERT INTO conversations VALUES (?, ?, ?)').run('archive', 'qoder', original);
index.close();
db.updateSession(native.sessionId, { agent_id: 'claude', sdk_session_id: randomUUID() });
assert.equal(previewContinuation(key).sessionId, native.sessionId);
assert.equal(previewContinuation(mirror).sessionId, native.sessionId);
const other = seed('qoder', randomUUID());
const cross = prepareContinuation(other, { ...options(previewContinuation(other)), agentId: 'claude' });
assert.equal(cross.mode, 'summary');
assert.notEqual(cross.sessionId, native.sessionId);
assert.equal(db.getSession(cross.sessionId).sdk_session_id, null);
assert.match(db.getSession(cross.sessionId).handoff_context, /remember maple/);
assert.equal(db.getSwitchesBySession(cross.sessionId).length, 1);
const preview = db.getSwitchesBySession(cross.sessionId)[0].handoffPreview;
assert.equal(preview.mode,'history');
assert.equal(preview.available,2);
assert(preview.tokens > 0 && preview.tokens <= 1600);
const broken = seed('qoder', randomUUID(), join(root, 'missing'));
const missing = previewContinuation(broken);
assert(missing.missingCwd);
assert.throws(() => prepareContinuation(broken, options(missing)));
assert.equal(prepareContinuation(broken, { ...options(missing), cwd: root }).mode, 'summary');
const legacy = seed('gemini', 'old');
assert.equal(previewContinuation(legacy).native, false);
// Current Codex stores a structured policy. An unrecognized or writable rule
// must never be assumed to be the user's requested read-only sandbox.
process.env.CODEX_SQLITE_HOME = root;
const state = new DatabaseSync(join(root, 'state_5.sqlite'));
state.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, sandbox_policy TEXT)');
const codexId = randomUUID();
const codexKey = seed('codex', codexId);
const setPolicy = (access, network = 'restricted') => state.prepare('INSERT OR REPLACE INTO threads VALUES (?, ?, ?)').run(
  codexId, process.env.CHATMEM_DB_PATH, JSON.stringify({
    type: 'managed', network, file_system: { type: 'restricted', entries: [{ access, path: { type: 'special', value: { kind: 'root' } } }] },
  }));
setPolicy('read');
const readOnly = previewContinuation(codexKey);
assert(readOnly.native && readOnly.nativePermission === 'plan');
setPolicy('write');
assert(!previewContinuation(codexKey).native);
assert.throws(() => prepareContinuation(codexKey, { ...options(readOnly), permissionMode: 'plan' }));
setPolicy('read', 'enabled');
assert(!previewContinuation(codexKey).native);
state.exec('ALTER TABLE threads ADD COLUMN cwd TEXT');
const managed = (...extra) => state.prepare('UPDATE threads SET cwd=?,sandbox_policy=? WHERE id=?').run(root, JSON.stringify({
  type: 'managed', network: 'restricted', file_system: { type: 'restricted', entries: [
    { access: 'read', path: { type: 'special', value: { kind: 'root' } } }, ...extra,
  ] },
}), codexId);
managed({ access:'read', path:{ type:'special',value:{kind:'tmpdir'} } },
  { access:'read', path:{type:'path',path:root} });
assert.equal(previewContinuation(codexKey).nativePermission,'plan');
state.prepare('UPDATE threads SET cwd=?').run(tmpdir());
assert(!previewContinuation(codexKey).native);
managed({ access:'write', path:{ type:'path',path:root } });
assert(!previewContinuation(codexKey).native);
managed({ access:'read', path:{ type:'special',value:{kind:'unknown'} } });
assert(!previewContinuation(codexKey).native);
state.close();

process.env.PI_CODING_AGENT_DIR = root;
const piId = randomUUID();
const piKey = seed('pi', piId);
assert(!previewContinuation(piKey).native);
const piFolder = join(root, 'sessions', '--' + root.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--');
mkdirSync(piFolder, { recursive: true });
writeFileSync(join(piFolder, 'sample_' + piId + '.jsonl'), JSON.stringify({ type: 'session', cwd: root, id: piId }));
assert(previewContinuation(piKey).native);

process.env.XDG_DATA_HOME = root;
mkdirSync(join(root, 'opencode'));
const { findDanglingTurn } = await import('../server/dangling.ts');
const oc = new DatabaseSync(join(root, 'opencode', 'opencode.db'));
oc.exec(`CREATE TABLE session_message(id, session_id, seq, type, data);
  CREATE TABLE session_part(message_id, session_id, ordinal, type, data);`);
const reply = (seq, finish) => oc.prepare("INSERT INTO session_message VALUES (?, 's', ?, 'assistant', ?)").run(
  'm' + seq, seq, JSON.stringify({ finish, content: [] }));
const part = (seq, type, data) => oc.prepare("INSERT INTO session_part VALUES (?, 's', 0, ?, ?)").run(
  'm' + seq, type, JSON.stringify({ type, ...data }));
const pending = () => findDanglingTurn('opencode', 's', []);
reply(1, 'stop');
assert(pending());
part(1, 'text', { text: 'OK' });
assert.equal(pending(), null);
reply(2, 'error');
assert(pending());
part(2, 'text', { text: 'partial' });
assert(pending());
reply(3, 'stop');
part(3, 'reasoning', { text: 'unfinished' });
assert(pending());
part(3, 'tool', { tool: 'question', state: { status: 'error' } });
assert.equal(pending()?.askTool, 'question');
oc.close();
// Genuine ACP file formats, isolated from the user's home.
const { importAcpHistories } = await import('../server/library/agent-history.ts');
process.env.HOME = process.env.USERPROFILE = root;
const { acpHistoryAvailable, antigravityStore } = await import('../server/library/acp-history.ts');
const dsh = 'session-' + randomUUID();
const folder = join(root,'.dsh','sessions','project',dsh);
mkdirSync(folder, { recursive:true });
const transcript = join(folder,'session.v4.jsonl.zstd');
const frames = [
  { type:'session', id:dsh, version:4, cwd:root, delegationDepth:0 },
  { type:'user/message', data:{source:{kind:'runtime-context'},content:'hidden'} },
  { type:'user/message', data:{source:{kind:'user'},content:[{type:'text',text:'question'}]} },
  { type:'assistant/message', data:{message:{content:[{type:'reasoning',text:'hidden'},{type:'text',text:'answer'}]}} },
].map((row,seq) => zstdCompressSync(Buffer.from(JSON.stringify({ ...row,seq,time:1000+seq }) + '\n')));
writeFileSync(transcript,Buffer.concat(frames));
const agy = randomUUID();
for (const name of ['antigravity-cli','antigravity']) {
  const dir = join(root,'.gemini',name);
  const logs = join(dir,'brain',agy,'.system_generated','logs');
  mkdirSync(logs,{recursive:true});
  mkdirSync(join(dir,'conversations'));
  writeFileSync(join(dir,'conversations',agy+'.db'),'');
  const summaries = new DatabaseSync(join(dir,'conversation_summaries.db'));
  summaries.exec('CREATE TABLE conversation_summaries(conversation_id,title,step_count,workspace_uris)');
  summaries.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?)').run(agy,'Test',2,JSON.stringify([pathToFileURL(root).href]));
  summaries.close();
  writeFileSync(join(logs,'transcript_full.jsonl'),[
    { type:'USER_INPUT', source:'USER_EXPLICIT', step_index:0, content:'<USER_REQUEST>question</USER_REQUEST><ADDITIONAL_METADATA>hidden' },
    { type:'PLANNER_RESPONSE', source:'MODEL', step_index:1, content:'answer' },
  ].map(row=>JSON.stringify(row)).join('\n'));
}
assert.deepEqual((await importAcpHistories(root)).map(r=>r.imported),[1,1]);
for(const [agent,id] of [['antigravity',agy],['deepseek-harness',dsh]]) {
  assert(acpHistoryAvailable(agent,id,root,root));
  assert(!acpHistoryAvailable(agent,id,join(root,'elsewhere'),root));
  assert.deepEqual(getConversation(agent+':'+id).messages.map(m=>m.content),['question','answer']);
}
assert.deepEqual((await importAcpHistories(root)).map(r=>r.imported),[0,0]);
assert.equal(antigravityStore(agy, root), 'antigravity-cli');
const desktop = join(root, '.gemini', 'antigravity');
const summaries = new DatabaseSync(join(desktop, 'conversation_summaries.db'));
const desktopIds = [randomUUID(), randomUUID(), randomUUID()];
for (const [i, id] of desktopIds.entries()) {
  const logs = join(desktop, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  copyFileSync(join(desktop, 'brain', agy, '.system_generated', 'logs', 'transcript_full.jsonl'), join(logs, 'transcript_full.jsonl'));
  writeFileSync(join(desktop, 'conversations', id + '.db'), '');
  summaries.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?)').run(id, 'Test', 2,
    [JSON.stringify([pathToFileURL(root).href]), '', '["ssh://remote/project"]'][i]);
}
summaries.close();
assert.equal((await importAcpHistories(root))[0].imported, 3);
assert.equal((await importAcpHistories(root))[0].imported, 0);
for (const id of desktopIds.slice(0, 2)) {
  const desktopKey = 'antigravity:' + id;
  const preview = previewContinuation(desktopKey);
  assert(preview.native && preview.antigravityDesktop);
  const result = prepareContinuation(desktopKey, options(preview));
  assert.equal(result.mode, 'native');
  assert.equal(db.getSession(result.sessionId).sdk_session_id, id);
  assert(db.isAntigravityDesktopThread(result.sessionId, id));
  assert(!db.isAntigravityDesktopThread(result.sessionId, agy));
  assert.equal(prepareContinuation(desktopKey, options(preview)).sessionId, result.sessionId);
  assert.equal(db.getMessagesBySession(result.sessionId).length, 2);
}
assert(!previewContinuation('antigravity:' + desktopIds[2]).native);
const { reserveDesktopThread } = await import('../server/agents/antigravity-desktop-thread.ts');
const guard = new DatabaseSync(join(root, '.gemini', 'clab-antigravity-lock.db'));
guard.exec('BEGIN IMMEDIATE');
try { await assert.rejects(reserveDesktopThread(desktopIds[0], root), /正在使用/); }
finally { guard.close(); }
writeFileSync(transcript,Buffer.concat(frames.slice(0,3)));
await importAcpHistories(root);
assert.equal(getConversation('deepseek-harness:'+dsh).messages.length,2);
const previousId = randomUUID();
const existing = seed('workbuddy', previousId);
const now = new Date().toISOString();
const saved = db.createSession({ id: randomUUID(), title: 'existing conversation', created_at: now, updated_at: now,
  model: '', kind: 'direct', agent_id: 'workbuddy', sdk_session_id: previousId });
assert.equal(previewContinuation(existing).sessionId, saved.id);
db.updateSession(saved.id, { agent_id: 'qoder', sdk_session_id: null });
assert.equal(previewContinuation(existing).sessionId, saved.id);
const linkedKeys = linkedConversationKeys(db.getAllSessions());
assert(!listConversations({ linkedKeys }).some(c => c.conv_key === key));
assert(listConversations({}).some(c => c.conv_key === key));
db.deleteSession(native.sessionId);
assert.equal(previewContinuation(key).sessionId, undefined);
assert.deepEqual(getConversation(key), history);
console.log('PASS local preview, native, duplicate, alias, stale request, handoff, missing directory, source retention');

// Imported answers and Clab turns share a dashboard, never the run ledger.
const { computeWorkActivity, computeAgentCardStats, computeMetrics } = await import('../server/metrics.ts');
const { LocalReceipts } = await import('../server/library/local-usage.ts');
const { readUsageDashboard } = await import('../server/usage-dashboard.ts');
const { deleteLibraryConversation } = await import('../server/library/store.ts');
const historical = randomUUID();
const localKey = 'antigravity:' + historical;
const time = Date.now();
const localMessages = ['user', 'assistant', 'assistant', 'user'].map((role, seq) =>
  ({ role, seq, content: 'private-local-' + seq, ts: time, author: null }));
const sync = rows => upsertConversation({ source: 'antigravity', agent: 'antigravity', source_id: historical,
  conv_key: localKey, created_at: time, updated_at: time, message_count: rows.length, project_dir: root, title: 'private' }, rows);
const usage = scope => readUsageDashboard(7, undefined, undefined, time + 1000, 'agent', undefined, scope);
const day = () => computeWorkActivity().at(-1);
const baseline = day();
const prior = computeMetrics();
const agentBefore = computeAgentCardStats('antigravity');
sync(localMessages);
const receipts = new LocalReceipts();
receipts.user(0);
receipts.assistant('antigravity', { model: 'served-model', input_tokens: 5, cache_read_tokens: 90, output_tokens: 3 });
receipts.assistant('antigravity', { model: 'served-model', input_tokens: 6, cache_read_tokens: 10, output_tokens: 4 });
receipts.save(localKey, localMessages, 'fixture');
const local = usage('local');
assert.equal(local.imported, 1);
assert.equal(local.total, 1);
assert.equal(local.requests[0].model, 'served-model');
assert.equal(local.requests[0].tokens, 118);
assert.equal(local.requests[0].durationMs, null);
assert.equal(local.requests[0].costUsd, null);
assert.equal(local.analysis.summary.cacheHitRate.value, 100 / 111);
assert.equal(usage('clab').imported, 0);
assert.equal(usage('all').total, usage('clab').total + 1);
assert(!JSON.stringify(local).includes('private-local'));
assert.equal(day().activeSessions, baseline.activeSessions + 1);
assert.equal(day().userMessages, baseline.userMessages + 2);
assert.equal(day().completedRuns, baseline.completedRuns + 1);
assert.equal(computeAgentCardStats('antigravity').turns, agentBefore.turns + 1);
assert.equal(computeMetrics().sessions.total, prior.sessions.total + 1);
assert.deepEqual(computeMetrics().tasks, prior.tasks);
const continuationPlan = previewContinuation(localKey);
const continued = prepareContinuation(localKey, options(continuationPlan));
assert.equal(continued.mode, 'summary');
assert.equal(computeMetrics().sessions.total, prior.sessions.total + 1);
assert.equal(day().userMessages, baseline.userMessages + 2);
assert.equal(day().completedRuns, baseline.completedRuns + 1);
// The post-link reply appears in the next sync. It belongs to Clab now.
sync([...localMessages, { seq: 4, role: 'assistant', content: 'after handoff', ts: time, author: null }]);
assert.equal(usage('local').total, 1);
assert.equal(day().completedRuns, baseline.completedRuns + 1);
deleteLibraryConversation(localKey);
assert.equal(usage('local').total, 0);
assert.equal(day().userMessages, baseline.userMessages + 2);
console.log('PASS imported activity, cards, source filters, cache totals, privacy and post-link sync');
// All native sources below are synthetic. Usage-only refresh must never
// create or replace a conversation, including when a compressed file exists.
{
  const { importAgentHistories } = await import('../server/library/agent-history.ts');
  const { libraryDb } = await import('../server/library/store.ts');
  process.env.CODEX_HOME = process.env.CODEX_SQLITE_HOME = join(root, '.codex');
  process.env.APPDATA = root;
  process.env.PI_CODING_AGENT_DIR = join(root, '.pi');
  const library = libraryDb();
  const sql = (file, ddl) => {
    const db = new DatabaseSync(file);
    db.exec(ddl);
    db.close();
  };
  const seedHistory = (agent, events, roles, compressed = false) => {
    const id = randomUUID();
    const dir = join(root, '.' + agent, agent === 'codex' ? 'sessions' : 'projects');
    mkdirSync(dir, { recursive: true });
    const rows = events.map((r, i) => JSON.stringify({ sessionId: id, timestamp: time - 500 + i,
      ...r, ...(r.type === 'session_meta' ? { payload: { id } } : {}) })).join('\n');
    writeFileSync(join(dir, id + '.jsonl' + (compressed ? '.zst' : '')), compressed ? zstdCompressSync(rows) : rows);
    const key = agent + ':' + id;
    upsertConversation({ conv_key: key, source: agent, source_id: id, agent, project_dir: root,
      title: 'unchanged', created_at: 1, updated_at: time, message_count: roles.length },
      roles.map(([i, role], seq) => ({ seq, role, author: null, content: 'original', ts: time - 500 + i })));
    return id;
  };
  const question = { type: 'user', message: { role: 'user', content: 'prompt' } };
  const answer = (id, usage) => ({ type: 'assistant', message: { role: 'assistant', id, usage, content: 'response' } });
  const qCharge = { request_id: 'req', credits: 2, input_tokens: 0, output_tokens: 0 };
  const q = seedHistory('qoder', [
    { ...question, requestSetId: 'set' }, answer('one', qCharge), question, answer('two', qCharge),
    { ...question, requestSetId: 'other' }, answer('three', { request_id: 'other-req', credits: 1 }),
  ], [[0,'user'],[1,'assistant'],[2,'user'],[3,'assistant'],[4,'user'],[5,'assistant']]);
  const app = join(root, 'com.qoder.app.stable');
  mkdirSync(app, { recursive: true });
  sql(join(app, 'main.sqlite'), `CREATE TABLE chat_session_messages(session_id,role,turn_id,updated_at,status,
      payload_json,turn_credits_request_set_id,turn_total_tokens,turn_credits);
    INSERT INTO chat_session_messages VALUES('${q}','assistant','a',1,'completed','{"durationMs":420}','set',70,3);
    INSERT INTO chat_session_messages SELECT * FROM chat_session_messages;`);
  const provider = { conversationRequestId: 'run', messageId: 'step', rawUsage: { credit: 2, prompt_tokens: 10, completion_tokens: 2 } };
  const wb = seedHistory('workbuddy', [
    { type: 'message', role: 'user', content: 'question' },
    { type: 'function_call', providerData: provider }, { type: 'function_call', providerData: provider },
    { type: 'message', role: 'assistant', status: 'completed', content: 'done',
      providerData: { ...provider, messageId: 'last', rawUsage: { credit: 1, prompt_tokens: 15, completion_tokens: 5 } } },
  ], [[0,'user'],[3,'assistant']]);
  sql(join(root,'.workbuddy','workbuddy.db'), `CREATE TABLE session_usage(session_id,updated_at,credit_json);
    INSERT INTO session_usage VALUES('${wb}',1,'{"run":3}');`);
  const cost = { type: 'cost-state', startTime: time - 1000, totalCostUSD: .25, totalAPIDuration: 230 };
  seedHistory('claude', [
    question, answer('stream', { input_tokens: 5, output_tokens: 1 }), answer('stream', { input_tokens: 5, output_tokens: 3 }),
    cost, cost, question, answer('final', { input_tokens: 2, output_tokens: 6 }),
    { ...cost, totalCostUSD: .375, totalAPIDuration: 400, hasUnknownModelCost: true },
  ], [[0,'user'],[1,'assistant'],[2,'assistant'],[5,'user'],[6,'assistant']]);
  const codexMessage = role => ({ type: 'response_item', payload: { type: 'message', role, content: 'content' } });
  seedHistory('codex', [
    { type: 'session_meta' }, { type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } }, codexMessage('user'),
    { type: 'token_usage_record', payload: { turn_id: 't', turn_token_usage: { total_tokens: 11 } } },
    codexMessage('assistant'), codexMessage('user'),
    { type: 'token_usage_record', payload: { turn_id: 't', turn_token_usage: { total_tokens: 25 } } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 25 }, last_token_usage: { total_tokens: 14 } } } },
    codexMessage('assistant'), { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', duration_ms: 50 } },
  ], [[2,'user'],[4,'assistant'],[5,'user'],[8,'assistant']], true);
  const archived = randomUUID();
  const archiveKey = 'codex:' + archived;
  upsertConversation({ conv_key: archiveKey, source: 'codex', source_id: archived, agent: 'codex', project_dir: root,
    title: 'archived', created_at: 1, updated_at: time, message_count: 2 }, [
    { seq: 0, role: 'user', author: null, content: 'original', ts: time - 1000 },
    { seq: 1, role: 'assistant', author: null, content: 'original', ts: time - 900 },
  ]);
  sql(join(process.env.CODEX_HOME,'thread_history_1.sqlite'), `
    CREATE TABLE thread_turns(thread_id,turn_id,first_user_item_id,status,duration_ms);
    CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,created_at_ms);
    INSERT INTO thread_turns VALUES('${archived}','t','u','completed',100);
    INSERT INTO thread_items VALUES('${archived}','t','u','userMessage',${time - 1000});`);
  sql(join(process.env.CODEX_HOME,'state_5.sqlite'), `
    CREATE TABLE threads(id,source,tokens_used);
    CREATE TABLE thread_spawn_edges(child_thread_id);
    INSERT INTO threads VALUES('${archived}','cli',50);`);
  const messages = () => library.prepare('SELECT * FROM msg ORDER BY conv_key,seq').all();
  const before = messages();
  const refresh = async () => {
    const results = await importAgentHistories(true);
    assert(results.every(r => r.imported === 0 && !r.error));
    assert.deepEqual(messages(), before);
    return usage('local');
  };
  const report = await refresh();
  assert.deepEqual(await refresh(), report);
  const rows = id => report.requests.filter(r => r.agentId === id);
  assert.deepEqual(rows('codex').map(r => [r.tokens, r.durationMs]), [[null, null], [25, 50], [50, 100]]);
  assert.deepEqual(rows('claude').map(r => [r.tokens, r.costUsd, r.estimatedCostUsd, r.durationMs]),
    [[8, null, .125, 170], [8, .25, null, 230]]);
  assert.equal(report.analysis.summary.credits, 4);
  assert.equal(report.analysis.summary.workbuddyCredits, 3);
  assert.deepEqual(rows('workbuddy').map(r => [r.tokens, r.durationMs]), [[32, 3]]);
  assert.equal(rows('qoder').find(r => r.tokens === 70)?.durationMs, 420);
  assert.equal(report.analysis.summary.metrics.cost.value, .25);
  // Simulate a library from before local_usage existed. Background
  // enrichment must not discover an extra conversation or change a message.
  library.exec('DELETE FROM local_usage');
  const newId = randomUUID();
  writeFileSync(join(root,'.claude','projects',newId+'.jsonl'),
    [question,answer('other',{ input_tokens: 2, output_tokens: 3 })]
      .map((row,i) => JSON.stringify({ ...row, sessionId: newId, timestamp: time + i })).join('\n'));
  const { startUsageBackfill, beginUsageImport, waitForUsageImport, usageState } = await import('../server/library/usage-bootstrap.ts');
  const stop = startUsageBackfill(1);
  await new Promise(resolve => setTimeout(resolve, 10));
  await waitForUsageImport();
  stop();
  assert.equal(usageState(), 'ready');
  assert.deepEqual(usage('local'), report);
  assert.deepEqual(messages(), before);
  assert.equal(beginUsageImport(true), 'backfilling');
  const same = waitForUsageImport();
  beginUsageImport(true);
  assert.equal(waitForUsageImport(), same);
  await same;
  assert.deepEqual(messages(), before);
  console.log('PASS startup backfill, single job, no new chats');
  console.log('PASS native usage receipts, compressed rollouts, tool calls, snapshots, separate currencies and idempotence');
}
{
  const { libraryDb, updateLibraryConversation, libraryStats } = await import('../server/library/store.ts');
  const id = randomUUID();
  const localKey = seed('codex', id);
  const contains = opts => listConversations({ ...opts, limit: 200, project: root }).some(c => c.conv_key === localKey);
  const chats = { archived: false };
  const local = { archived: false, localHistory: true };
  const archive = { archived: true };
  const count = libraryStats(false, true).total;
  assert(contains(local) && !contains(chats) && !contains(archive));
  updateLibraryConversation(localKey, { archived: true });
  seed('codex', id);
  assert(!contains(local) && !contains(chats) && contains({ ...archive, linkedKeys: [localKey] }));
  assert.equal(libraryStats(false, true).total, count - 1);
  updateLibraryConversation(localKey, { archived: false });
  assert(contains(local) && !contains(chats) && !contains(archive));

  // Old imports and explicitly archived rows shared one flag. Keep both entry
  // points until the next user choice, even across rename and re-import.
  libraryDb().prepare('UPDATE conv SET archived = 1, local_only = NULL WHERE conv_key = ?').run(localKey);
  updateLibraryConversation(localKey, { title: 'Legacy import' });
  seed('codex', id);
  assert(contains(local) && contains(archive) && !contains(chats));
  assert(!contains({ ...archive, linkedKeys: [localKey] }));
  updateLibraryConversation(localKey, { archived: true });
  assert(!contains(local) && contains(archive));
  updateLibraryConversation(localKey, { archived: false });
  assert(contains(local) && !contains(archive) && !contains(chats));
  console.log('PASS local imports, reimport, archive, restore and legacy library visibility');
}
process.exit(0);
