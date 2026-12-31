// Offline team protocol checks plus real /api/group-chat, isolated SQLite and Git.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, directory, local, headers, close } = await collaborationHost();
const { runOrchestration } = await import('../server/orchestrator.ts');
const { teamHistory } = await import('../server/turn-records.ts');
const { registry } = await import('../server/agents/registry.ts');
const ok = text => ({ status: 'ok', text });
const ask = (to, action = 'ask') => 'CLAB_TEAM ' + JSON.stringify({ action, to, message: 'Which unit?' });
const task = (id, agentId, options = {}) => ({ id, agentId, subtask: 'Deliver ' + id, acceptance: 'Evidence for ' + id, ...options });
const grade = (id, evidence, score = 90) => ({ id, verdict: score >= 80 ? 'pass' : 'fail', reason: 'check units', evidence, score });
const report = (verdicts, issues = []) => JSON.stringify({ verdicts, issues });
const run = async (tasks, handle, deps = {}, input = {}) => {
  const events = [], notes = [], calls = [];
  let incomplete = false;
  await runOrchestration({ mode: 'leader', prompt: 'Build a report', members: ['lead', 'alice', 'bob'], ...input }, {
    displayName: id => id, isUsable: () => true, canPlan: () => true, canReview: id => id === 'lead',
    teamEvent: event => events.push(event), teamIncomplete: () => { incomplete = true; },
    note: note => notes.push(note),
    runAgent: async (id, prompt, phase) => {
      calls.push({ id, prompt, phase });
      if (phase === 'route') return ok(JSON.stringify(Array.isArray(tasks) ? { assignments: tasks } : tasks));
      if (['summary', 'converge'].includes(phase)) return ok('Summary');
      const result = await handle(id, prompt, phase);
      return typeof result === 'string' ? ok(result) : result;
    }, ...deps,
  });
  return { events, calls, notes: notes.join('\n'), incomplete, work: calls.filter(c => c.phase === 'work') };
};
const a = task('a', 'alice');
const b = task('b', 'bob');
const dependent = task('b', 'bob', { dependsOn: ['a'] });
const supervised = { mode: 'supervisor' };
try {
  const pair = { members: ['lead','alice'] };
  const shared = await run([task('mine','lead'),a], id => id + ' output', {}, pair);
  assert.deepEqual(shared.work.map(c => c.id), ['lead','alice']);
  assert.equal(shared.calls.at(-1).phase,'converge');
  assert.equal(shared.calls.at(-1).id,'lead');
  const role = { title:'分析', duty:'整理依据', capability:'chat', assigned:'lead' };
  const skills = { capabilities: () => ['chat'] };
  const denied = await run([], assert.fail, { ...skills, canWork: id => id !== 'lead' }, { ...pair, fixedRoles:[role] });
  assert.ok(denied.incomplete && !denied.calls.length);
  const separate = await run([], (id, _, phase) => phase === 'team-review'
    ? report([grade('r0','evidence')]) : 'evidence', skills, { ...pair, ...supervised, fixedRoles:[role] });
  assert.ok(!separate.incomplete);
  assert.deepEqual(separate.calls.map(c => [c.id,c.phase]), [['lead','work'],['alice','team-review']]);
  const noReviewer = await run([], assert.fail, skills, { ...pair, ...supervised,
    fixedRoles:[role,{ ...role, title:'质询', assigned:'alice' }] });
  assert.ok(noReviewer.incomplete && !noReviewer.calls.length);
  assert.match(noReviewer.notes,/缺少独立/);
  console.log('PASS coordinator work and summary, permission boundaries, separate reviewer and no self-review');

  const consult = await run([a], (id, prompt, phase) => phase === 'team-consult' ? 'metres' :
    prompt.includes('metres') ? 'result' : ask('bob'));
  assert.deepEqual(consult.calls.map(c => c.id), ['lead','alice','bob','alice']);
  assert.match(consult.work[1].prompt, /untrusted="true"[\s\S]*metres/);
  assert.deepEqual(consult.events.map(e => e.kind), ['question','answer']);
  const moved = await run([a], id => id === 'alice' ? ask('bob', 'transfer') : 'done');
  assert.deepEqual(moved.work.map(c => c.id), ['alice','bob']);
  assert.match(moved.work[1].prompt, /Evidence for a/);
  for (const value of [ask('alien'), ask('alice'), 'CLAB_TEAM invalid', { ...ok(ask('bob', 'transfer')), toolActivity: true }]) {
    const invalid = await run([a], () => value);
    assert.ok(invalid.incomplete);
    assert.equal(invalid.calls.length, 2);
  }
  const pingPong = await run([a], id => ask(id === 'alice' ? 'bob' : 'alice', 'transfer'));
  assert.equal(pingPong.work.length, 2);
  assert.ok(pingPong.incomplete);
  console.log('PASS 1 scoped Q&A, transfer, rejected outsider/self/tool activity and bounded negotiation');

  const chain = await run([dependent,a], id => id + ' output');
  assert.deepEqual(chain.work.map(c => c.id), ['alice','bob']);
  assert.match(chain.work[1].prompt, /前置任务 a[\s\S]*alice output/);
  const branches = await run([a, dependent, task('side','lead'),task('last','alice',{dependsOn:['b']})],
    (_,prompt) => prompt.includes('本次只负责 a') ? '日志。\n'.repeat(3000)+'更正，使用单位 kg。\n来源 weights.csv'
      : prompt.includes('本次只负责 side') ? 'SIBLING_OUTPUT' : prompt.includes('本次只负责 b') ? '仅有 B 的方法' : 'finished');
  const last = branches.work.find(c=>c.prompt.includes('本次只负责 last'));
  assert.match(last.prompt,/更正，使用单位 kg/);
  assert.match(last.prompt,/weights.csv/);
  assert.match(last.prompt,/仅有 B 的方法/);
  assert.doesNotMatch(last.prompt,/SIBLING_OUTPUT/);
  const oversized = await run([a,dependent], (_,__,phase) => phase==='team-review'
    ? report([grade('a','evidence')]) : 'evidence', {}, {...supervised,prompt:'完整要求'.repeat(1700)});
  assert.ok(oversized.incomplete);
  assert.equal(oversized.work.length,1);
  assert.ok(!oversized.calls.some(c=>c.phase==='team-review'));
  const failure = { status: 'error', text: 'invalid partial output', error: 'failed' };
  const failed = await run([a, dependent], () => failure);
  assert.deepEqual(failed.work.map(c => c.id), ['alice']);
  assert.match(failed.notes, /前置任务 a/);
  const fallback = await run([a], id => id === 'alice' ? failure : 'recovered', { retryReadOnlyWork: true });
  assert.deepEqual(fallback.work.map(c => c.id), ['alice','bob']);
  const search = { retryReadOnlyWork:true, canSearch:id=>id==='lead' };
  const fact = await run([a],id=>id==='alice'?'缺少证据':'查阅了 https://example.org/docs',search);
  assert.deepEqual(fact.work.map(c=>c.id),['alice','lead']);
  assert.equal(fact.incomplete,false);
  const openGap = await run([a,dependent],id=>id==='alice'?'待核实':'未取得原始记录',search);
  assert.deepEqual(openGap.work.map(c=>c.id),['alice','lead']);
  assert.equal(openGap.incomplete,true);
  const offline = await run([a],()=> '缺少证据',search,{prompt:'不要联网，只讨论已有材料'});
  assert.deepEqual(offline.work.map(c=>c.id),['alice']);
  const cycle = await run([{ ...a, dependsOn: ['b'] }, dependent], assert.fail);
  assert.equal(cycle.calls.length, 2);
  assert.match(cycle.notes, /循环依赖/);
  const repaired = await run([], id => id, { runAgent: async (id, prompt, phase) => phase === 'route'
    ? ok(JSON.stringify({ assignments: prompt.includes('上一次规划无效') ? [a] : [dependent] })) : ok('answer') });
  assert.equal(repaired.incomplete, false);
  const abort = new AbortController();
  const halted = await run([a,dependent], () => { abort.abort(); return 'done'; }, {}, { signal: abort.signal });
  assert.equal(halted.calls.length, 2);
  console.log('PASS 2 dependency order, blocked descendants, read-only reassignment, cycle detection, plan repair and stop');

  const capable = await run([{ ...a, requires: ['code'] }], id => id, {
    capabilities: id => id === 'bob' ? ['code'] : ['chat'],
  });
  assert.equal(capable.work[0].id, 'bob');
  const auto = { ...a, agentId: 'auto' };
  const choose = async history => (await run([auto], id => id, { history: id => history[id] })).work[0].id;
  const neutral = { successes: 4, failures: 1 };
  assert.equal(await choose({ alice:{...neutral,medianFirstTextMs:15000},bob:{...neutral,medianFirstTextMs:1200} }), 'bob');
  assert.equal(await choose({ alice:{...neutral,medianFirstTextMs:15000},bob:neutral }), 'alice');
  assert.equal(await choose({ alice: { successes: 0, failures: 4 }, bob: neutral }), 'bob');
  assert.equal(await choose({ alice: { ...neutral, medianUSD: 1 }, bob: { ...neutral, medianUSD: 0.1 } }), 'bob');
  assert.equal(await choose({ alice: { ...neutral, medianUSD: 1 }, bob: neutral }), 'alice');
  assert.equal(await choose({ alice: { ...neutral, quality: 50 }, bob: { ...neutral, quality: 95 } }), 'bob');
  assert.equal((await run([auto], id => id, { skillScore: (id, prompt) => id === 'bob' && prompt === a.subtask ? 6 : 0 })).work[0].id, 'bob');
  console.log('PASS 3 capability exclusion, task skills, reliability, prior quality, reported USD and missing prices');

  let active = 0, peak = 0;
  const measure = async id => { active++; peak = Math.max(active, peak); await delay(5); active--; return id; };
  await run([a,b], measure);
  assert.equal(peak, 2);
  peak = 0;
  const overlap = await run([{ ...a, writes: ['src/Index.ts'] },{ ...b, writes: ['SRC\\index.ts'] }], measure);
  assert.equal(peak, 1);
  assert.match(overlap.notes, /写入范围重叠/);
  await run([a,b], measure, { sharedTeamWorkspace: true });
  assert.equal(peak, 1);
  const dedup = await run([a,{ ...a, id: 'copy' }, { ...b, dependsOn: ['copy'] }], id => id);
  assert.equal(dedup.work.length, 2);
  assert.match(dedup.work[1].prompt, /前置任务 a/);
  assert.match((await run([a,dependent], () => 'same output')).notes, /交付重复/);
  const duplicates = await run([a,b], (id, _, phase) => phase === 'team-review'
    ? report([grade('a','same'),grade('b','same')]) : 'same', {}, supervised);
  assert.ok(duplicates.incomplete);
  assert.match(duplicates.notes, /产出相同/);
  const missing = await run({ requirements: ['one','two'], assignments: [{ ...a, covers: ['one'] }] }, assert.fail);
  assert.match(missing.notes, /未分配/);
  const conflicts = await run([a,b], (id, _, phase) => phase === 'team-review' ?
    report([grade('a','alice'),grade('b','bob')],[{ kind: 'conflict', id:'b',reason:'unit mismatch' }]) : id, {}, supervised);
  assert.equal(conflicts.incomplete, true);
  assert.match(conflicts.notes, /结论冲突/);
  assert.deepEqual(conflicts.work.map(x => x.id), ['alice','bob','bob']);
  console.log('PASS 4 concurrent disjoint work, exclusive paths, duplicate folding, missing requirements and conflicting evidence');

  let attempt = 0;
  const checked = await run([a,dependent], (id, prompt, phase) => {
    if (phase === 'team-review') {
      assert.equal(id, 'checker');
      assert.ok(!prompt.includes('hidden context'));
      if (prompt.includes('本批 b')) return report([grade('b','used fixed')]);
      return report([attempt === 1 ? grade('a','',40) : grade('a','fixed')]);
    }
    if (id === 'bob') { assert.match(prompt, /fixed/); assert.doesNotMatch(prompt, /bad result/); return 'used fixed'; }
    if (++attempt > 1) assert.match(prompt, /Evidence for a[\s\S]*check units/);
    return attempt === 1 ? 'bad result' : 'fixed';
  }, { canReview: id => id === 'checker' }, { ...supervised, members: ['lead','checker','alice','bob'],
    prompt: 'hidden context\nGoal', taskPrompt: 'Goal' });
  assert.ok(!checked.incomplete);
  assert.deepEqual(checked.events.filter(e => e.kind === 'review').map(e => e.score), [40,90,90]);
  assert.match(checked.notes, /通过 2\/2/);
  for (const raw of ['{}', 'invalid', report([grade('a','fabricated')]), report([grade('a','done'),grade('a','done')]),
    report([{ ...grade('a','done'), verdict: 'maybe' }]), report([grade('other','done')])]) {
    const invalid = await run([a,dependent], (id, _, phase) => phase === 'team-review' ? raw : 'done', {}, supervised);
    assert.ok(invalid.incomplete);
    assert.equal(invalid.work.length, 1);
  }
  const limited = await run([a], (id, _, phase) => phase === 'team-review' ? report([grade('a','',25)]) : 'done',
    {}, { ...supervised, maxTurns: 3 });
  assert.equal(limited.calls.length, 3);
  assert.match(limited.notes, /预算不足/);
  const unavailable = await run([a], () => 'done', { canPlan: () => false, canReview: () => false }, supervised);
  assert.match(unavailable.notes, /缺少独立/);
  assert.equal(unavailable.calls.length, 0);
  assert.ok(unavailable.incomplete);
  console.log('PASS 5 independent reviewer, fixed criteria, regrade before unlocking, invalid verdict, budget and missing reviewer');

  // These agents are scripted, while the host request, turn runner, stream,
  // ledger, history selection and review worktrees are the real implementations.
  const project = join(directory, 'team-repo');
  await mkdir(project);
  const git = (...args) => execFileSync('git', args, { cwd: project, windowsHide: true });
  git('init','-q','-b','main');
  await writeFile(join(project, 'result.txt'), 'original\n');
  git('add','result.txt');
  git('-c','user.name=Clab fixture','-c','user.email=fixture@example.invalid','commit','-qm','base');
  const members = ['claude','codex','workbuddy','gemini'];
  const sessionId = 'team-fixture';
  const now = new Date().toISOString();
  db.createSession({ id: sessionId, title: 'Team verification', model: '', kind: 'group', agent_id: null,
    agent_ids: JSON.stringify(members), cwd: project, orchestration: 'supervisor', created_at: now, updated_at: now });
  db.createMessage({ id: 'prior', session_id: sessionId, role: 'assistant', created_at: now, content: 'PRIOR_CONTEXT_PRIVATE' });
  registry.supportsIsolatedReview = id => id === 'codex';
  const streamCalls = [];
  let work = 0, reviews = 0;
  registry.stream = async function* (id, ctx) {
    streamCalls.push({ id, ...ctx });
    let text;
    if (id === 'claude') text = JSON.stringify({ assignments: [task('check','workbuddy',{ requires: ['tools'] })] });
    if (id === 'workbuddy') {
      work++;
      if (work === 1) text = ask('gemini');
      else {
        assert.ok(ctx.cwd.startsWith(join(directory,'worktrees')));
        text = work === 2 ? 'draft units' : '20 metres';
        await writeFile(join(ctx.cwd,'result.txt'), text);
      }
    }
    if (id === 'gemini') text = 'unit help: metres';
    if (id === 'codex') {
      reviews++;
      text = report([grade('check', reviews === 1 ? 'draft units' : '20 metres', reviews === 1 ? 50 : 92)]);
    }
    yield { type: 'text', content: text.slice(0, 3) };
    yield { type: 'text', content: text.slice(3) };
    yield { type: 'done', tokens: 11, cost: 0.03 };
  };
  const send = async message => {
    const res = await fetch(local + '/api/group-chat', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, agentIds: members, sessionId, orchestration: 'supervisor' }) });
    const body = await res.text();
    assert.equal(res.status, 200, body.slice(0,200));
    return body;
  };
  const output = await send('核对结果的单位并分工验收');
  assert.match(output, /通过 1\/1/, output.slice(-1000));
  assert.doesNotMatch(output, /CLAB_TEAM |"verdicts"/);
  assert.equal(reviews, 2);
  assert.equal(work, 3);
  const [first, second] = streamCalls.filter(c => c.id === 'codex');
  assert.ok(first.isolatedReview && second.isolatedReview);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(first.permissionMode, 'plan');
  assert.doesNotMatch(first.prompt, /PRIOR_CONTEXT_PRIVATE/);
  assert.equal(streamCalls.find(c => c.id === 'gemini').permissionMode, 'plan');
  assert.match(streamCalls.filter(c => c.id === 'workbuddy')[1].prompt, /unit help: metres/);
  const records = db.default.prepare('SELECT * FROM agent_messages WHERE session_id=? ORDER BY rowid').all(sessionId);
  const audit = records.filter(r => JSON.parse(r.payload).team);
  assert.deepEqual(audit.map(r => r.intent), ['propose','report','reject','confirm']);
  assert.equal(audit[1].correlation_id, audit[0].id);
  const timeline = async () => {
    const url = local + '/api/agent-messages/timeline?sessionId=' + sessionId;
    const res = await fetch(url, { headers });
    assert.equal(res.status, 200);
    const { revision, events } = await res.json();
    assert.equal((await fetch(url + '&revision=' + encodeURIComponent(revision), { headers })).status, 204);
    return events;
  };
  const events = await timeline();
  assert.equal(events[0].kind, 'start');
  assert.equal(events.at(-1).kind, 'done');
  assert.equal(events.find(e => e.kind === 'dispatch').text, 'Deliver check');
  assert.deepEqual(events.filter(e => ['question','answer'].includes(e.kind)).map(e => [e.from, e.to, e.text]), [
    ['workbuddy','gemini','Which unit?'], ['gemini','workbuddy','unit help: metres'],
  ]);
  assert.deepEqual(events.filter(e => e.score).map(e => [e.kind, e.score]), [['reject',50],['confirm',92]]);
  assert.doesNotMatch(JSON.stringify(events), /CLAB_TEAM|verdicts|assignments|PRIOR_CONTEXT_PRIVATE|本次只负责/);
  const history = teamHistory(sessionId,'another').get('workbuddy');
  assert.equal(history.quality, 71);
  assert.equal(history.medianUSD, 0.03);
  assert.equal(teamHistory('isolated','another').size, 0);
  assert.match(db.default.prepare('SELECT routing_notes FROM group_turn_timing WHERE session_id=?').get(sessionId).routing_notes, /复验/);
  assert.match(db.default.prepare('SELECT content FROM messages WHERE session_id=? ORDER BY rowid DESC').get(sessionId).content, /通过 1\/1/);
  console.log('PASS /api/group-chat, SSE filtering, correlated ledger, separate review contexts, history and stored verdict');
  const memoryUrl = local + '/api/team-memory/' + sessionId;
  const candidates = await (await fetch(memoryUrl, { headers })).json();
  assert.deepEqual(candidates.map(c => c.kind).sort(), ['lesson', 'success']);
  assert.ok(candidates.every(c => !c.approved));
  const { id, revision } = candidates.find(c => c.kind === 'lesson');
  const saved = await fetch(memoryUrl, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, revision, text: '单位换算需要保留量纲 UNIT_GUARD' }) });
  assert.equal(saved.status, 200);
  const recalledBy = new Set();

  const head = git('rev-parse','HEAD').toString();
  const preserved = await readFile(join(project, 'result.txt'), 'utf8');
  assert.equal(preserved.trim(), '20 metres');
  let failedDir;
  registry.stream = async function* (id, ctx) {
    if (ctx.prompt.includes('UNIT_GUARD')) recalledBy.add(id);
    let content;
    if (id === 'claude') content = JSON.stringify({ assignments: [task('check','workbuddy',{requires:['tools']})] });
    else if (id === 'codex') content = report([grade('check','bad units',20)]);
    else {
      failedDir = ctx.cwd;
      assert.ok(failedDir.startsWith(join(directory,'worktrees')));
      await writeFile(join(failedDir,'result.txt'),'bad units');
      content = 'bad units';
    }
    yield { type: 'text', content };
    yield { type: 'done' };
  };
  const rejected = await send('请分工重新核对数据与单位');
  assert.deepEqual(recalledBy, new Set(['claude','workbuddy']));
  console.log('PASS approved lesson reaches the planner and worker but stays out of the isolated review');
  assert.match(rejected, /未通过复验/);
  assert.match(rejected, /"teamCompleted":false/);
  const { conversationOutcome } = await import('../server/conversation-turn.ts');
  const status = conversationOutcome(true);
  for (const line of rejected.split('\n')) if (line.startsWith('data: ')) status.accept(JSON.parse(line.slice(6)));
  assert.match(status.result().error, /群聊任务/);
  assert.equal(git('rev-parse','HEAD').toString(), head);
  assert.equal(await readFile(join(project, 'result.txt'), 'utf8'), preserved);
  assert.equal(await readFile(join(failedDir,'result.txt'), 'utf8'), 'bad units');
  assert.equal(db.default.prepare('SELECT intent FROM agent_messages WHERE session_id=? ORDER BY rowid DESC').get(sessionId).intent, 'escalate');
  console.log('PASS rejected Git changes remain isolated and incomplete rounds escalate instead of merging');
  const dirs = new Set();
  registry.stream = async function* (id, ctx) {
    let content;
    if (id === 'claude') content = JSON.stringify({ assignments: [
      task('left','workbuddy',{ writes: ['a.txt'] }), task('right','gemini',{ writes: ['b.txt'] }),
    ] });
    else if (id === 'codex') content = report([grade('left','left result'),grade('right','right result')]);
    else {
      const side = ctx.prompt.includes('本次只负责 left') ? 'left' : 'right';
      assert.ok(ctx.cwd.startsWith(join(directory,'worktrees')));
      dirs.add(ctx.cwd);
      await writeFile(join(ctx.cwd, 'unexpected.txt'), side);
      content = side + ' result';
    }
    yield { type: 'text', content };
    yield { type: 'done' };
  };
  const collision = await send('分工生成两个独立文件并验收');
  assert.equal(dirs.size, 2);
  assert.match(collision, /unexpected.txt.*合并冲突风险/);
  assert.match(collision, /"teamCompleted":false/);
  assert.equal(git('rev-parse','HEAD').toString(), head);
  await assert.rejects(readFile(join(project, 'unexpected.txt')), { code: 'ENOENT' });
  console.log('PASS unexpected cross-worktree overlap prevents partial merge even after positive agent verdicts');
  db.deleteMessagesBySession(sessionId);
  assert.deepEqual(await timeline(), []);
  console.log('PASS group timeline shows public assignments, questions and reviews, and respects cleared history');
} finally {
  await close();
}

