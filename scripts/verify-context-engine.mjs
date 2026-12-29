// Entirely offline. Exercise persistent state, governance, scheduling and the
// OpenAI-compatible loopback contract, using known vectors rather than weights.
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import sql, * as db from '../server/db.ts';
import { sessionTaskState } from '../server/session-task-state.ts';
import { scheduleContext } from '../server/context-scheduler.ts';
import { matchSession, routeSessionRetrieval } from '../server/context-semantic.ts';
import { questionSet } from '../server/context-records.ts';
import { assessEvidence, planRetrieval } from '../server/context-retrieval.ts';
import { handoffForTurn } from '../server/handoff-attachments.ts';
import { assembleHistory, assembleGroupTranscript } from '../server/history.ts';
import { estimateTokens } from '../server/context-tokens.ts';
import { assembleMemoryContext, readCoreMemory, writeCoreMemory } from '../server/memory.ts';
import { buildMemoryInjection } from '../server/memstore/injector.ts';
import { approveMemory, createConflict, createMemory, findSimilarActive, getMemory, invalidateMemory,
  memDb, resolveConflict } from '../server/memstore/store.ts';
import { saveRagConfig } from '../server/rag/store.ts';

const session = 'launch';
const cwd = path.join(process.env.CLAB_DATA_DIR, 'A');
const date = Date.now();
let n = 0;
db.createSession({ id: session, title: 'launch', kind: 'direct', agent_id: 'codex', model: '', cwd,
  permission_mode: 'default', created_at: new Date(date).toISOString(), updated_at: new Date(date).toISOString() });
function add(role, content, blocks) {
  const id = 's' + ++n;
  db.createMessage({ id, session_id: session, role, content, blocks: blocks ? JSON.stringify(blocks) : null,
    created_at: new Date(date + n).toISOString(), model: null, tool_calls: null, author_agent_id: role === 'user' ? null : 'codex' });
}
add('user', '目标：交付星图。禁止上传。输出格式采用 CSV。');
add('assistant', 'SA-12 待办 导出星图。');
add('user', '更正，输出格式改为 PDF。');
add('assistant', 'SA-12 已完成导出。SA-14 阻塞 外部依赖。');
add('user', '请保留这个临时选项');
add('assistant', '失败内容', [{ type:'error', text:'出错' }]);
const state = () => sessionTaskState(session, db.getMessagesBySession(session));
let facts = state();
assert.equal(facts.find(x => /CSV/.test(x.text)).supersededBy, 's3');
assert.equal(facts.find(x => x.kind === 'pending').supersededBy, 's4');
assert(!facts.some(x => x.text.includes('临时选项')));
assert(facts.some(x => x.kind === 'blocked'));
const cache = () => sql.prepare('SELECT * FROM session_task_events').all();
assert.equal(cache().length, 4);
const restart = spawnSync(process.execPath, ['--import','tsx','--input-type=module','-e', `
  import db, { getMessagesBySession } from './server/db.ts';
  import { sessionTaskState } from './server/session-task-state.ts';
  import assert from 'node:assert/strict';
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const current = sessionTaskState('launch', getMessagesBySession('launch'));
  assert(current.some(f => f.kind === 'blocked' && f.messageId === 's4'));
  assert.equal(changes(), before);
`], { env: process.env, encoding:'utf8', windowsHide:true, timeout:15000 });
assert.equal(restart.status,0,restart.stderr);
assert.doesNotMatch(JSON.stringify(cache()), /星图|PDF|CSV/);
const before = sql.prepare('SELECT total_changes() AS n').get().n;
assert.deepEqual(state(), facts);
assert.equal(sql.prepare('SELECT total_changes() AS n').get().n, before);
assert.deepEqual(sessionTaskState('unrelated', db.getMessagesBySession(session)), []);
assert.deepEqual(sessionTaskState(session, db.getMessagesBySession(session).slice(0,2)).find(x => x.kind==='pending').supersededBy, undefined);
db.updateMessage('s3', { content:'输出格式改为 SVG。' });
assert.equal(cache().length, 3);
assert.doesNotMatch(JSON.stringify(state()), /PDF/);
const ledger = state();
const req = { sessionId:session, cwd, query:'目前剩余的任务和阻塞有哪些？', budget:1600, history:true,
  facts:ledger, renderTasks:true, memory:'followup' };
const tracked = scheduleContext(req);
assert.match(tracked.state, /交付星图/);
assert.match(tracked.state, /SVG/);
assert.match(tracked.state, /SA-14/);
assert.doesNotMatch(tracked.state, /待办|CSV|PDF/);
assert(!scheduleContext({ ...req, preview:tracked.state }).state);
console.log('PASS persistent derived state, no unchanged writes, hidden/failed turns, source invalidation and status changes');

function remember(claim, options={}) {
  return createMemory({ scope:'project',scopeKey:cwd,type:'decision',claim,author:'user',status:'active',
    evidence:[{convKey:'book',quote:claim}],...options });
}
writeCoreMemory('输出格式：PNG\n保留独立规则');
writeCoreMemory('输出格式：SVG',cwd);
assert.doesNotMatch(assembleMemoryContext({ cwd }), /PNG/);
assert.match(assembleMemoryContext({ cwd }), /保留独立规则/);
assert.match(assembleMemoryContext(), /PNG/);
const releaseProject = path.join(cwd, 'release');
const releaseNote = '## 3.2.0（2024-02-01）\n\n## 3.5.0（2024-06-01）';
const timeline = () => assembleMemoryContext({ cwd: releaseProject });
writeCoreMemory('最新进度：3.2.0（2024-02-01），首批。', releaseProject);
writeCoreMemory(releaseNote, releaseProject);
assert.match(timeline(), /首批记录的版本为 3\.2\.0/);
assert.equal(readCoreMemory(releaseProject), releaseNote);
assert.doesNotMatch(assembleMemoryContext({ cwd }), /3\.2\.0/);
writeCoreMemory(releaseNote + '\n新增进度。', releaseProject);
assert.match(timeline(), /首批记录的版本为 3\.2\.0/);
writeCoreMemory('## 3.5.0（2024-06-01）', releaseProject);
assert.doesNotMatch(timeline(), /首批|3\.2\.0/);
writeCoreMemory(releaseNote, releaseProject);
assert.doesNotMatch(timeline(), /首批/);
writeCoreMemory('> 首批：3.2.0（2024-02-01）', releaseProject);
writeCoreMemory(releaseNote, releaseProject);
assert.doesNotMatch(timeline(), /首批/);
writeCoreMemory('首批版本为 3.2.0（2024-02-01）', releaseProject);
writeCoreMemory(releaseNote + '\n更正，首批目标已撤回。', releaseProject);
writeCoreMemory(releaseNote, releaseProject);
assert.doesNotMatch(timeline(), /首批/);
const a = remember('部署渠道：stable');
const b = remember('部署渠道：next', { status:'candidate' });
assert(findSimilarActive('project', cwd, 'decision', b.claim).some(r => r.id===a.id));
const conflict = createConflict(a.id,b.id);
approveMemory(a.id,'user');
const inject = query => buildMemoryInjection({ cwd,query,intent:'recall',budgetTokens:400 })?.promptPrefix ?? '';
assert.doesNotMatch(inject('部署渠道'), /stable|next/);
assert.equal(resolveConflict(conflict.id,'b','user'),true);
assert.equal(resolveConflict(conflict.id,'a','user'),false);
assert.equal(getMemory(a.id).status, 'rejected');
assert.match(inject('部署渠道'), /next/);
assert.doesNotMatch(inject('部署渠道改为 prod'), /next/);
const c = remember('部署渠道：nightly');
const other = createConflict(b.id,c.id);
invalidateMemory(b.id,'user');
resolveConflict(other.id,'both','user');
assert.equal(getMemory(b.id).status,'expired');
assert.equal(getMemory(c.id).status,'active');
remember('星图需要加水印',{type:'fact'});
remember('星图需要加水印',{type:'fact',scope:'user',scopeKey:null});
remember('星图 private-scope',{scope:'session',scopeKey:'private'});
remember('星图 other-project',{scopeKey:path.join(cwd,'B')});
remember('星图 not-yet-valid',{recordedAt:Date.now()+86400000});
remember('星图 unapproved',{status:'candidate'});
const expired = remember('星图 expired');
memDb().prepare('UPDATE memory SET valid_to=? WHERE id=?').run(date-1,expired.id);
const rendered = inject('星图');
assert.equal(rendered.split('星图需要加水印').length, 2);
assert.doesNotMatch(rendered,/private-scope|other-project|not-yet-valid|expired|unapproved/);
assert.equal(buildMemoryInjection({cwd,budgetTokens:1}), null);
assert.equal(scheduleContext({...req,query:'How does an unrelated setting work?'}).memory,null);
console.log('PASS project override, current instructions, duplicate suppression, validity and conflict resolution');

const citations = Array.from({length:7},(_,i)=>({citationId:'ref'+i}));
const knowledge = { citations, promptPrefix:['【资料】','仅供参考', ...citations.map(c =>
  '[KB:'+c.citationId+'] '+JSON.stringify({ excerpt:'构建说明'.repeat(50) }))].join('\n') };
for (const budget of [0,20,120,300,800,1900,3200,8000]) {
  const s = scheduleContext({ ...req,budget,knowledge,query:'星图剩余工作有哪些？' });
  assert.equal(Object.values(s.usage).reduce((a,b)=>a+b,0)+s.historyBudget,budget);
  assert(s.historyBudget >= 0);
  assert(!s.memory || estimateTokens(s.memory.promptPrefix) + 2 === s.usage.memory);
  const seen = [...(s.knowledge?.promptPrefix || '').matchAll(/\[KB:(\w+)\] (.*)/g)];
  assert.deepEqual(seen.map(x=>x[1]),(s.knowledge?.citations ?? []).map(x=>x.citationId));
  for (const hit of seen) JSON.parse(hit[2]);
}
console.log('PASS shared budgets, intact citations and matching reference metadata');

const compare = '对比 AlphaQueue 和 BetaPool 的默认值';
for (const title of ['查询此前的发布日志', '查询此前的发布说明']) {
  const query = title + '\n' + JSON.stringify({q01:'首次引入 AppleIndex 的版本',q02:'何时新增 OrangeStore 接口？'});
  const plan = planRetrieval(query);
  assert.equal(plan.route,'multi');
  assert.deepEqual(plan.exact,[]);
  assert(!plan.subjects.includes('q01'));
  const old = '早期版本见历史资料。';
  const rows = ['AppleIndex 首次引入版本为 8.2.1。', 'OrangeStore 接口新增于 2021-04-15。']
    .flatMap((content,i) => [{id:'u'+i,role:'user',content},{id:'a'+i,role:'assistant',content:'已记录。'}]);
  const recovered = handoffForTurn(old,rows,query,1600);
  assert.match(recovered.recall,/8\.2\.1/);
  assert.match(recovered.recall,/2021-04-15/);
}
assert.equal(planRetrieval('{"q1":"第2轮交付了什么？","q2":"第8轮改了哪些文件？"}').round,undefined);
assert.equal(questionSet('{"ITEM-4":"负责人是谁？"}'),undefined);
assert.equal(questionSet('查找 ["青花瓷","花岗岩"]'),undefined);
assert.deepEqual(questionSet('{"q01":"负责人是谁？","q02":"ITEM-4"}').keys,['ITEM-4']);
assert(planRetrieval('查找记录 ITEM-4').exact.includes('item-4'));
assert(planRetrieval('{"q01":"ITEM-4 的负责人是谁？"}').exact.includes('item-4'));
const both = planRetrieval(compare);
const alpha = 'AlphaQueue 的默认值为 16。';
const beta = 'BetaPool 的默认值为 48。';
assert.equal(assessEvidence(both, [alpha, beta]).reason, 'complete');
assert.equal(assessEvidence(both, [alpha, alpha, compare, 'BetaPool 默认值仍待确认。']).reason, 'partial');
assert.equal(assessEvidence(both, ['AlphaQueue 默认值为 16，BetaPool 尚在测试。']).reason, 'partial');
assert.equal(assessEvidence(both, [alpha, beta, 'BetaPool 的默认值为 12。']).reason, 'conflict');
assert.equal(assessEvidence(both, ['AlphaQueue 默认值是什么？BetaPool 默认值为…']).reason, 'weak');
const owners = planRetrieval('蓝鲸和海豚的负责人和截止日期分别是什么？');
const assignments = ['蓝鲸负责人是洛阳，交期为六月。', '海豚负责人是方言。'];
assert.equal(assessEvidence(owners, assignments).covered.size, 3);
assert.equal(assessEvidence(owners, [...assignments, '海豚截止日期为九月。']).reason, 'complete');
assert.equal(assessEvidence(planRetrieval('之前星图的负责人是谁？'), ['蓝鲸负责人是王五。']).reason, 'weak');
const pairs = (...texts) => texts.flatMap((content, i) => [
  { id:'user'+i, role:'user', content:'整理事项 '+i },
  { id:'reply'+i, role:'assistant', content },
]);
const crossed = pairs('蓝鲸截止日期为五月。', '海豚负责人为方言。',
  ...Array.from({length:100},(_,i) => (i%2 ? '蓝鲸负责人为小田。' : '海豚截止日期为九月。') + '复核记录 ' + i));
const crossedQuery = '蓝鲸和海豚的负责人和截止日期分别是什么？';
const crossedRecall = handoffForTurn('', crossed, crossedQuery, 520).recall;
for (const value of ['五月', '方言', '小田', '九月']) assert(crossedRecall.includes(value), crossedRecall);
assert(estimateTokens(crossedRecall) <= 520);
const repeated = pairs(beta, ...Array(44).fill(alpha), compare + '？');
const packet = handoffForTurn('', repeated, compare, 420);
assert.match(packet.recall, /BetaPool 的默认值为 48/);
assert.equal(packet.recall.split(alpha).length, 2);
assert.doesNotMatch(packet.recall, /对比/);
assert(estimateTokens(packet.recall) <= 420);
const paired = assembleHistory(repeated, { tokenBudget: 320, query: compare });
assert(paired.messages.some(m=>m.content===alpha) && paired.messages.some(m=>m.content===beta));
assert.equal(paired.messages.length % 2, 0);
assert.match(assembleGroupTranscript(repeated, ()=>'A', {tokenBudget:480,query:compare}), /BetaPool 的默认值为 48/);
const text = pairs('背景。'.repeat(600) + alpha + '杂项。'.repeat(700) + beta + '尾注。'.repeat(500));
for (const rendered of [handoffForTurn('', text, compare, 460).recall,
  assembleHistory(text, {tokenBudget:550,query:compare}).messages.map(m=>m.content).join('\n')]) {
  assert(rendered.includes(alpha) && rendered.includes(beta));
  assert(estimateTokens(rendered) <= 550);
}
const mixed = pairs('## v3.2.1 (2023-05-12)\nDefault AlphaQueue to 16.', beta);
const mixedRecall = handoffForTurn('', mixed, compare, 520).recall;
assert.match(mixedRecall, /v3.2.1 2023-05-12 Default AlphaQueue to 16/);
assert(mixedRecall.includes(beta));
const corrections = [
  { id:'old', role:'user', content:'导出格式为 XLSX。' }, { id:'ack', role:'assistant', content:'已登记。' },
  { id:'new', role:'user', content:'更正，导出格式改为 CSV。' }, { id:'ok', role:'assistant', content:'已更新。' },
];
const latest = handoffForTurn('', corrections, '之前确定的导出格式是什么？', 420).recall;
assert.match(latest, /CSV/);
assert.doesNotMatch(latest, /XLSX/);
assert.match(handoffForTurn('', corrections, '第一轮导出格式是什么？', 420).recall, /XLSX/);
const miss = pairs('工单 ITEM-42 的负责人是沈遥。', 'v1.20 负责人为方言。');
for (const query of ['之前 ITEM-4 的负责人是谁？','v1.2 的负责人是谁？']) {
  assert.equal(handoffForTurn('', miss, query, 550).recall, '');
}
const alias = handoffForTurn('', pairs('截止日期是九月十七日。'), '交期是什么？', 540);
assert.match(alias.recall, /九月十七日/);
console.log('PASS exact boundaries, aliases, field coverage, duplicates, conflict and three delivery paths');

const q = 'When is the final deadline?';
const history = [
  { id:'a',role:'user',content:'蓝鲸交割定在九月十七日。' },
  { id:'b',role:'assistant',content:'ok',blocks:JSON.stringify([{type:'thinking',text:'private-internal'},{type:'text',text:'已登记在案。'}]) },
  { id:'c',role:'user',content:'当前处于装箱阶段。' },
  { id:'d',role:'assistant',content:'收到装箱计划。' },
];
for (let i=0;i<7;i++) history.push({id:'u'+i,role:'user',content:'填充信息'.repeat(50)},
  {id:'r'+i,role:'assistant',content:'收到更新。'});
let calls=0,reranks=0,escaped=0,mode='ok';
const server=http.createServer(async(req,res)=>{
  let raw='';
  for await(const part of req) raw+=part;
  if(req.url==='/unexpected'){escaped++;res.end();return}
  const payload=JSON.parse(raw);
  assert(!raw.includes('private-internal'));
  if(req.url==='/v1/rerank'){
    reranks++;
    res.end(JSON.stringify({results:payload.documents.map((s,index)=>({index,relevance_score:s.includes('蓝鲸')?1:0}))}));
    return;
  }
  calls++;
  if(mode==='stalled')return;
  if(mode==='redirect'){res.writeHead(307,{location:'/unexpected'});res.end();return}
  if(mode==='malformed'){res.end('{"data":[]}');return}
  const data=payload.input.map((s,index)=>({index,embedding:s===q||s.includes('装箱')?[1,0]:s.includes('蓝鲸')?[.9,.1]:[0,1]}));
  res.end(JSON.stringify({data:data.reverse()}));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  saveRagConfig({ embedding:{enabled:true,baseUrl,model:'contract',batchSize:3},
    rerank:{enabled:true,baseUrl,model:'contract'} });
  assert.equal(await matchSession(session,history,q,undefined,10000),undefined);
  assert.equal(calls,0);
  const local = async (query, evidence, opts = {}) => {
    let reads = 0;
    const outcome = await routeSessionRetrieval({
      sessionId: session, query, budget: 600, rows: () => {reads++; return history},
      prepare: () => ({ value: 'local', evidence }), ...opts,
    });
    assert.equal(reads, 0, query);
    assert.equal(outcome.value, 'local');
    assert.equal(calls, 0);
    return outcome;
  };
  assert.equal((await local(q, ['截止日期为九月十七日。'])).reason, 'complete');
  assert.equal((await local('现在任务进度怎么样？', ['进度：已完成打包。'])).route, 'task');
  await local('任务进度怎么样？', [], {
    stateFacts: ['进度：已完成打包。'],
    prepare: (_, covered) => { assert.equal(covered, true); return { value: 'local', evidence: ['进度：已完成打包。'] }; },
  });
  assert.equal((await local('第二轮说了什么？', [])).route, 'round');
  assert.equal((await local('查询表格中 20133 的第三列。', [])).route, 'records');
  assert.equal((await local(compare, [alpha])).reason, 'partial');
  assert.equal((await local('之前 ITEM-4 的负责人是谁？', [])).route, 'literal');
  await local(q, [], { budget: 48 });
  await local('继续', []);
  await local(q, [], { rows: undefined });
  const routed = await routeSessionRetrieval({
    sessionId: session, query: q, budget: 540, rows: () => history,
    prepare: semantic => {
      const packet = handoffForTurn('', history, q, 540, { semantic });
      return { value: packet, evidence: [packet.recall] };
    },
  });
  assert.equal(routed.semantic,true);
  assert.match(routed.value.recall,/九月十七日/);
  assert(calls > 0);
  console.log('PASS no semantic requests for supplied evidence, tasks, exact lookups, low budget or denied history');
  const semantic=await matchSession(session,history,q);
  assert.equal(semantic.get('a').rank,1);
  assert(reranks>0);
  const count=calls;
  await matchSession(session,history,q);
  assert.equal(calls,count);
  const hints={semantic};
  const handoff=handoffForTurn('用户：简短交接',history,q,760,hints);
  assert.match(handoff.recall,/九月十七日/);
  assert.match(assembleGroupTranscript(history,()=> 'A',{semantic,tokenBudget:500,query:q}),/九月十七日/);
  const result=assembleHistory(history,{semantic,tokenBudget:450,query:q});
  assert.equal(result.messages.length%2,0);
  assert.match(JSON.stringify(result.messages),/九月十七日/);
  const guarded = await routeSessionRetrieval({
    sessionId: session, query: '蓝鲸的负责人和截止日期是什么？', budget: 320, rows: () => history,
    prepare: match => match ? { value: 'lost', evidence: ['蓝鲸交期为九月。'] }
      : { value: 'preserved', evidence: ['蓝鲸负责人为沈遥。'] },
  });
  assert.equal(guarded.value, 'preserved');
  assert.equal(guarded.reason, 'partial');
  const changed = await matchSession(session,history.slice(2),q);
  assert(!changed?.has('a'));
  mode='redirect';
  assert.equal(await matchSession('redirect',history,q),undefined);
  assert.equal(escaped,0);
  mode='malformed';
  assert.equal(await matchSession('bad',history,q),undefined);
  mode='stalled';
  const started=Date.now();
  assert.equal(await matchSession('timeout',history,q),undefined);
  assert(Date.now()-started < 5000);
  saveRagConfig({embedding:{baseUrl:'https://example.invalid/v1'}});
  assert.equal(await matchSession('external',history,q),undefined);
  saveRagConfig({embedding:{baseUrl,enabled:false}});
  assert.equal(await matchSession('off',history,q),undefined);
  let reads = 0;
  const off = await routeSessionRetrieval({
    sessionId: session, query: q, budget: 400, rows: () => { reads++; return history; },
    prepare: () => ({ value:'fallback', evidence:[] }),
  });
  assert.equal(reads, 0);
  assert.equal(off.value, 'fallback');
  const ctrl=new AbortController();ctrl.abort();
  assert.equal(await matchSession(session,history,q,ctrl.signal),undefined);
} finally { server.closeAllConnections();server.close(); }
db.deleteMessagesBySession(session);
assert.equal(cache().length,0);
console.log('PASS loopback vector retrieval, reranking, cache, deletion, redirect and error fallback');
