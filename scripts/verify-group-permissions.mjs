// node --import tsx scripts/verify-group-permissions.mjs
import './lib/temp-data-dir.ts';
import { closeTestDatabases } from './lib/close-test-databases.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { AGENT_DEFS, RETIRED_AGENT_IDS } from '../server/agents/definitions.ts';
import { isJimeng } from '../shared/media.ts';
import { registry } from '../server/agents/registry.ts';
import { ensureAssistantSession, setAssistantSessionModel } from '../server/assistant-session.ts';
import * as db from '../server/db.ts';
import { registerChatRoutes } from '../server/routes/chat.ts';
import { registerSessionRoutes } from '../server/routes/sessions.ts';
import { registerRunCheckpointRoutes } from '../server/routes/run-checkpoints.ts';
import { setKbToolEnabled } from '../server/kb/optout.ts';
import { executeKbSearchTool } from '../server/kb/tool.ts';
import { toolApprovalMode } from '../server/agents/toolPolicy.ts';
import { createTurnRunner, explicitlyTextOnly } from '../server/turn-runner.ts';
import { canSetGroupModel } from '../server/team-blueprints.ts';
import { describeMemberContext } from '../server/group-member-sessions.ts';
import { SUMMARY_TOKEN_BUDGET } from '../server/history.ts';
import { estimateTokens } from '../server/kb/chunk.ts';
import { saveSessionPermission, trackFirstSend, waitForApprovalChange, waitForSessionPermission } from '../src/lib/session-permissions.ts';

const full = 'bypassPermissions';
assert.equal(explicitlyTextOnly('@Codex 简单回答，不调用任何工具。'), true);
assert.equal(explicitlyTextOnly('Translate this, no tools.'), true);
assert.equal(explicitlyTextOnly('请解释“不调用任何工具”是什么意思。'), false);
assert.equal(explicitlyTextOnly('上次说不要调用工具。\n这次请查一下本地文件。'), false);
const first = Promise.withResolvers();
const writes = [];
const save = (mode, action) => saveSessionPermission('first', 'default', mode, async () => {
  writes.push(mode);
  await action();
}, () => assert.fail('unexpected rollback'));
const open = save(full, () => first.promise);
let sent = false;
const ready = waitForSessionPermission('first', full).then(() => { sent = true; });
await waitForSessionPermission('other', 'default');
assert.equal(sent, false);
const close = save('plan', () => {});
await Promise.resolve();
assert.deepEqual(writes, [full]);
first.resolve();
await Promise.all([open, ready, close]);
assert.deepEqual(writes, [full, 'plan']);
let restored;
const confirmed = save('acceptEdits', () => {});
const failed = saveSessionPermission('first', 'plan', full, async () => { throw Error('fixture'); },
  mode => { restored = mode; });
await assert.rejects(waitForSessionPermission('first', full), /权限/);
await Promise.all([confirmed, failed]);
assert.equal(restored, 'acceptEdits');
console.log('PASS immediate send, ordered switches, independent sessions and failed save');
const draft = [];
const changeDraft = () => saveSessionPermission('draft', 'default', full, async () => { draft.push('saved'); },
  () => { draft.push('restored'); }, true);
await changeDraft();
assert.deepEqual(draft, []);
const created = trackFirstSend('draft');
const change = changeDraft();
const answer = waitForApprovalChange('draft').then(() => { draft.push('answered'); });
await Promise.resolve();
assert.deepEqual(draft, []);
created(true);
await Promise.all([change, answer]);
assert.deepEqual(draft, ['saved', 'answered']);
const aborted = trackFirstSend('draft');
const cancelled = changeDraft();
aborted(false);
assert.equal(await cancelled, false);
assert.deepEqual(draft, ['saved', 'answered', 'restored']);
console.log('PASS draft changes wait for the first send and a failed creation never grants access');

const app = express();
app.use(express.json());
const host = { serverPort: null, port: 0 };
registerChatRoutes(app, host);
registerSessionRoutes(app);
registerRunCheckpointRoutes(app);
const original = registry.get.bind(registry);
const realStream = registry.stream.bind(registry);
let piVersion;
registry.get = id => {
  const agent = original(id);
  return agent && { ...agent, status: { ...agent.status, availability: 'ready', nativeAutoApproval: id === 'deveco' || id === 'opencode',
    ...(id === 'pi' ? {version: piVersion} : {}) } };
};
registry.needsProbe = () => false;
registry.ensureProbed = async () => {};
const calls = [];
const efforts = new Map();
let onTurn;
registry.stream = async function* (id, ctx) {
  efforts.set(id, ctx.reasoningEffort);
  calls.push([id, ctx.permissionMode]);
  if (onTurn) await onTurn(ctx);
  yield { type: 'text', content: 'fixture result' };
  yield { type: 'done' };
};
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
host.port = server.address().port;
const origin = 'http://127.0.0.1:' + server.address().port;
const group = '/api/group-chat';
const workflow = '/api/workflow/run';
async function run(fields, status = 200, path = group) {
  calls.length = 0;
  const res = await fetch(origin + path, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      clientMessageId: randomUUID(), controlId: randomUUID(), message: 'fixture',
      orchestration: 'dispatch', worktree: false, ...fields,
    }),
  });
  const text = await res.text();
  assert.equal(res.status, status, text.slice(-300));
  if (status !== 200) assert.deepEqual(calls, []);
  return calls.slice().sort();
}
try {
  const direct = { sessionId: randomUUID(), agentId: 'antigravity' };
  assert.deepEqual(await run({ ...direct, permissionMode: full }, 200, '/api/chat'), [['antigravity', full]]);
  direct.requireExistingSession = true;
  await run({ ...direct, permissionMode: 'default' }, 409, '/api/chat');
  assert.deepEqual(await run(direct, 200, '/api/chat'), [['antigravity', full]]);
  db.updateSession(direct.sessionId, { permission_mode: 'default' });
  await run({ ...direct, permissionMode: full }, 409, '/api/chat');
  assert.equal(db.getSession(direct.sessionId).permission_mode, 'default');
  console.log('PASS Antigravity saved access and stale single-chat permissions in both directions');
  const patch = async (id, permissionMode) => {
    const res = await fetch(origin + '/api/sessions/' + id, {
      method: 'PATCH', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ permissionMode }),
    });
    await res.text();
    return res.status;
  };
  const other = { sessionId: randomUUID(), agentId: 'antigravity' };
  await run(other, 200, '/api/chat');
  const switches = [];
  let finished;
  onTurn = async ctx => {
    finished = ctx;
    for (const [id, mode] of [[other.sessionId, full], [direct.sessionId, 'invalid'],
      [direct.sessionId, full], [direct.sessionId, 'acceptEdits'], [direct.sessionId, 'default']]) {
      switches.push([await patch(id, mode), toolApprovalMode(ctx), ctx.permissionMode]);
    }
  };
  assert.deepEqual(await run(direct, 200, '/api/chat'), [['antigravity', 'default']]);
  onTurn = undefined;
  assert.deepEqual(switches, [[200, 'default', 'default'], [400, 'default', 'default'], [200, full, 'default'],
    [200, 'acceptEdits', 'default'], [200, 'default', 'default']]);
  assert.equal(await patch(direct.sessionId, full), 200);
  assert.equal(toolApprovalMode(finished), 'default');
  console.log('PASS live approval updates only the active session after a valid PATCH and preserves native launch mode');
  const agents = AGENT_DEFS.map(d => d.descriptor.id).filter(id => !RETIRED_AGENT_IDS.includes(id));
  for (const agentId of agents) {
    const sessionId = randomUUID();
    const req = { sessionId, agentIds: [agentId, agentId === 'codex' ? 'pi' : 'codex'], replyTarget: { agentId } };
    const fullCalls = agentId === 'mimo-desktop' ? [] : [[agentId, full]];
    assert.deepEqual(await run({ ...req, permissionMode: full }), fullCalls, agentId);
    assert.equal(db.getSession(sessionId).permission_mode, full);
    assert.deepEqual(await run({ ...req, requireExistingSession: true }), fullCalls, agentId);
    db.updateSession(sessionId, { permission_mode: 'default' });
    assert.deepEqual(await run({ ...req, requireExistingSession: true, permissionMode: 'default' }),
      agentId === 'kimicli' ? [] : [[agentId, 'default']], agentId);
  }
  console.log('PASS all ' + agents.length + ' active Agent definitions, creation, saved permissions and switch back');
  const sessionId = randomUUID();
  const req = { sessionId, agentIds: ['codex', 'pi'], permissionMode: full };
  const pair = [['codex', full], ['pi', full]];
  assert.deepEqual(await run({ ...req, message: '@Codex @Pi fixture' }), pair);
  req.requireExistingSession = true;
  assert.deepEqual(await run({ ...req, message: '@Codex @Pi fixture', replyEfforts: { codex: 'xhigh', pi: 'low' } }), pair);
  assert.deepEqual([efforts.get('codex'), efforts.get('pi')], ['xhigh', 'low']);
  await run({ ...req, message: '@Codex fixture', replyEfforts: { pi: 'high' } }, 400);
  assert.deepEqual(await run({ ...req, message: '@Codex @Pi fixture' }), pair);
  assert.deepEqual([efforts.get('codex'), efforts.get('pi')], [undefined, undefined]);
  console.log('PASS per-recipient effort, rejection of unaddressed overrides and next-turn reset');
  assert.deepEqual(await run({ ...req, orchestration: 'broadcast', message: '请每人独立给出一份发布检查清单' }), pair);
  const script = { ...req, source: 'export default async ctx => ctx.assign("pi","fixture")' };
  assert.deepEqual(await run(script, 200, workflow), [['pi', full]]);
  const changes = [];
  onTurn = async ctx => {
    for (const mode of ['default', full]) {
      changes.push([await patch(sessionId, mode), toolApprovalMode(ctx)]);
    }
  };
  await run({ ...req, replyTarget: { agentId: 'pi' } });
  await run(script, 200, workflow);
  assert.deepEqual(changes, [[200, 'default'], [200, full], [200, 'default'], [200, full]]);
  const reviewEvents = [];
  const approvals = [];
  onTurn = ctx => { approvals.push(toolApprovalMode(ctx)); };
  const runner = createTurnRunner({ session: db.getSession(sessionId), permissionMode: full,
    liveApproval: { mode: 'acceptEdits' },
    signal: new AbortController().signal, emitBlocks() {}, teamRound: true,
    emitFrame(frame) { if (frame.type === 'group_review') reviewEvents.push(frame); } });
  calls.length = 0;
  for (const phase of ['cross-plan', 'work', 'team-review', 'cross-review']) {
    await runner.runAgent('codex', 'fixture', phase);
  }
  assert.deepEqual(calls.map(([,mode]) => mode), ['plan', full, 'plan', 'plan']);
  assert.deepEqual(approvals, ['plan', 'acceptEdits', 'plan', 'plan']);
  onTurn = undefined;
  assert.deepEqual(reviewEvents, [{ type: 'group_review', agentId: 'codex' }]);
  db.updateSession(sessionId, { permission_mode: 'plan' });
  for (const path of [group, workflow]) {
    const body = path === group ? req : script;
    await run(body, 409, path);
    for (const permissionMode of ['allow', ['bypassPermissions'], '__proto__']) {
      await run({ ...body, permissionMode }, 400, path);
    }
  }
  assert.deepEqual(await run({ ...req, permissionMode: 'plan', replyTarget: { agentId: 'codex' } }), [['codex', 'plan']]);
  assert.deepEqual(await run({ ...script, permissionMode: 'plan' }, 200, workflow), [['pi', 'plan']]);
  console.log('PASS multi-mention, broadcast, workflow, read-only phases and stale or invalid settings');

  const contexts = new Map();
  let tick = 0;
  let fail = '';
  registry.stream = async function* (id, ctx) {
    calls.push([id, ctx.permissionMode]);
    contexts.set(id, ctx);
    yield { type: 'init', sessionId: ctx.sessionId, resumeToken: ctx.resumeToken || id + '-' + (++tick) };
    if (fail === id) yield { type: 'error', message: 'fixture failure' };
    else yield { type: 'text', content: id + '-answer-' + tick };
    yield { type: 'done' };
  };
  const team = { sessionId: randomUUID(), agentIds: ['codex', 'pi'], permissionMode: full };
  const ask = (message, agentId = 'codex') => run({ ...team, message, replyTarget: { agentId } });
  await ask('opening');
  team.requireExistingSession = true;
  assert.ok(contexts.get('codex').groupMember);
  await ask('next');
  assert.equal(contexts.get('codex').resumeToken, 'codex-1');
  assert.doesNotMatch(contexts.get('codex').prompt, /recent-group-history|opening/);
  await ask('question-for-pi', 'pi');
  assert.match(contexts.get('pi').prompt, /opening/);
  await ask('back-again');
  assert.match(contexts.get('codex').prompt, /question-for-pi[\s\S]*pi-answer-2/);
  assert.doesNotMatch(contexts.get('codex').prompt, /opening|codex-answer/);
  await run({ ...team, message: '@Codex @Pi shared-request' });
  assert.equal(contexts.get('pi').resumeToken, 'pi-2');
  assert.match(contexts.get('pi').prompt, /back-again/);
  assert.doesNotMatch(contexts.get('codex').prompt, /pi-answer/);
  await ask('after-parallel', 'pi');
  assert.match(contexts.get('pi').prompt, /codex-answer-2/);
  assert.doesNotMatch(contexts.get('pi').prompt, /shared-request|pi-answer/);
  fail = 'codex';
  await ask('failed');
  fail = '';
  await ask('retry');
  assert.equal(contexts.get('codex').resumeToken, 'codex-1');
  assert.match(contexts.get('codex').prompt, /after-parallel/);
  assert.match(contexts.get('codex').prompt, /不.*重放/);
  await ask('other-member', 'pi');
  assert.equal(contexts.get('pi').resumeToken, 'pi-2');
  db.updateSession(team.sessionId, { permission_mode: 'plan' });
  team.permissionMode = 'plan';
  await ask('read-only');
  assert.equal(contexts.get('codex').resumeToken, null);
  await ask('read-only-again');
  assert.ok(contexts.get('codex').resumeToken);
  db.default.prepare("DELETE FROM messages WHERE session_id=? AND content='opening'").run(team.sessionId);
  await ask('after-removal');
  assert.equal(contexts.get('codex').resumeToken, null);
  assert.doesNotMatch(contexts.get('codex').prompt, /opening/);
  db.updateSession(team.sessionId, { group_reply_owner: 'codex' });
  assert.deepEqual(await run({ ...team, message: '你好' }), [['codex', 'plan']]);
  assert.ok(contexts.get('codex').resumeToken);
  assert.doesNotMatch(contexts.get('codex').prompt, /recent-group-history/);
  db.default.prepare("UPDATE messages SET content='edited' WHERE session_id=? AND content='after-removal'").run(team.sessionId);
  await ask('after-edit');
  assert.equal(contexts.get('codex').resumeToken, null);
  assert.match(contexts.get('codex').prompt, /edited/);
  const checkpoint = () => db.default.prepare('SELECT token FROM group_member_sessions WHERE session_id=? AND agent_id=?')
    .get(team.sessionId, 'codex')?.token;
  const bound = checkpoint();
  assert.ok(bound);
  db.updateSession(team.sessionId, { agent_ids: JSON.stringify(['pi', 'codex', 'claude']) });
  assert.equal(checkpoint(), bound);
  db.updateSession(team.sessionId, { agent_ids: JSON.stringify(team.agentIds) });
  assert.equal(checkpoint(), bound);
  await run({ ...team, sessionId: randomUUID(), requireExistingSession: false, message: '@Codex another group' });
  assert.equal(contexts.get('codex').resumeToken, null);
  assert.doesNotMatch(contexts.get('codex').prompt, /edited/);
  await run({ ...team, orchestration: 'broadcast', message: '请每人独立给出一份发布检查清单' });
  assert.equal(contexts.get('codex').resumeToken, bound);
  assert.ok(contexts.get('pi').groupMember);
  await ask('back-from-broadcast');
  assert.equal(contexts.get('codex').resumeToken, bound);
  assert.match(contexts.get('codex').prompt, /pi-answer/);
  assert.doesNotMatch(contexts.get('codex').prompt, /codex-answer/);
  db.updateSession(team.sessionId, { agent_ids: JSON.stringify(['pi', 'claude']) });
  assert.equal(checkpoint(), undefined);
  db.deleteSession(team.sessionId);
  assert.equal(db.default.prepare('SELECT count(*) AS n FROM group_member_sessions WHERE session_id=?').get(team.sessionId).n, 0);
  console.log('PASS member checkpoints, parallel deltas, failure isolation, permission changes and deleted history');

  const discussionCalls = [];
  const originalStream = registry.stream;
  registry.stream = async function* (id, ctx) {
    discussionCalls.push({id,ctx});
    yield* originalStream(id,ctx);
  };
  for (const mode of ['discussion','dispatch']) {
    const room = {sessionId:randomUUID(), agentIds:['codex','claude','pi'], permissionMode:full, orchestration:mode};
    const askRoom = async message => {
      discussionCalls.length = 0;
      await run({...room,message});
      room.requireExistingSession = true;
      return discussionCalls.map(c=>c.ctx);
    };
    const voices = await askRoom('大家怎么看这个方案？请相互质询');
    assert.equal(voices.length,6);
    assert.ok(voices.every(c=>c.groupMember && !c.isolatedReview && c.permissionMode===full));
    assert.ok(voices.every(c=>!c.prompt.includes('不要执行命令') && c.prompt.includes('使用检索工具')));
    const lead = discussionCalls.find(c=>c.id==='codex' && c.ctx.resumeToken);
    assert.ok(lead);
    const capability = await askRoom('你们可以去调查吗');
    assert.equal(capability.length,1);
    assert.match(capability[0].prompt,/不要开始执行/);
    assert.equal(capability[0].resumeToken,lead.ctx.resumeToken);
    assert.doesNotMatch(capability[0].prompt,/大家怎么看这个方案/);
    const check = await askRoom('那就去调查吧');
    assert.equal(check.length,1);
    assert.match(check[0].prompt,/实际查证/);
    assert.equal(check[0].liveWebSearch,false);
    assert.equal(check[0].permissionMode,full);
    assert.equal(db.getSession(room.sessionId).orchestration,mode);
    db.updateSession(room.sessionId,{permission_mode:'plan'});
    room.permissionMode = 'plan';
    const limited = await askRoom('请联网核实上面的出处');
    assert.equal(limited.length,1);
    assert.equal(limited[0].permissionMode,'plan');
    assert.equal(limited[0].liveWebSearch,true);
    const more = await askRoom('大家怎么看？请相互质询');
    assert.equal(more.length,5);
    assert.ok(discussionCalls.every(c=>c.id!=='pi'),'Pi cannot guarantee read-only operation');
    assert.ok(more.every(c=>c.permissionMode==='plan' && !c.isolatedReview));
    assert.ok(more.slice(2).every(c=>!c.prompt.includes('recent-group-history')));
    await askRoom('@Codex @Pi 你们可以去调查吗');
    assert.deepEqual(discussionCalls.map(c=>c.id), ['codex'], '点名也不能越过只读要求');
    piVersion = '1.11.0';
    assert.equal((await askRoom('@Codex @Pi 你们可以去调查吗')).length,2);
    assert.ok(discussionCalls.every(c=>c.ctx.permissionMode==='plan'), '支持只读的 Pi 和 Codex 按同一档位执行');
    piVersion = undefined;
  }
  registry.stream = originalStream;
  console.log('PASS discussion and dispatch: 6 full / 5 plan calls, single capability/lookup, native resume and mentions');

  const relay = {sessionId:randomUUID(), agentIds:['pi','claude','codex'],permissionMode:full, orchestration:'relay'};
  setKbToolEnabled('claude',true);
  const relayCalls = [];
  let lookupArgs, fetched, outsider;
  setKbToolEnabled('codex',true);
  const second = 'B_FIXED_488 已核实第二棒结果。' + '附加数据应保留。'.repeat(20);
  registry.stream = async function* (id, ctx) {
    relayCalls.push([id,ctx]);
    yield { type:'init', sessionId:ctx.sessionId, resumeToken:ctx.resumeToken || randomUUID() };
    if (id === 'claude') {
      const source = ctx.prompt.match(/编号 ([0-9a-f-]{36})/)?.[1];
      lookupArgs = { scope:'session', query:'handoff:' + source + ' 独特原句' };
      try { fetched = executeKbSearchTool(lookupArgs,ctx.sessionId,id).citations[0]?.snippet; }
      catch(e) { fetched = e.message; }
      try { executeKbSearchTool(lookupArgs,ctx.sessionId,'codex'); }
      catch(e) { outsider = e.message; }
    }
    yield { type:'text', content:id === 'pi' ? '首棒。'+'普通记录。'.repeat(2200)+'独特原句 PASS_XX。' +
      Array.from({length:500}, (_,i)=>'检查步骤 '+i+' 已完成。').join('')+'更正样本数 77。' : id === 'claude' ? second : 'C_DONE_83' };
    yield { type:'done' };
  };
  await run({...relay,message:'查历史会话 样本依据，按顺序接力'});
  assert.deepEqual(relayCalls.map(([id])=>id),relay.agentIds);
  assert.doesNotMatch(relayCalls[1][1].prompt,/PASS_XX/);
  assert.match(relayCalls[1][1].prompt,/更正样本数 77/);
  assert.match(fetched,/独特原句 PASS_XX/);
  assert.match(outsider,/无此可用原文/);
  assert.throws(()=>executeKbSearchTool(lookupArgs, relay.sessionId,'claude'),/无此可用原文/);
  const ledger = db.listAgentMessages(relay.sessionId);
  const lastDelivery = ledger.find(m=>m.recipients[0]==='codex' && m.intent==='handoff');
  assert.equal(lastDelivery.refs.artifacts.length,2);
  assert.equal(lastDelivery.dependsOn.length,2);
  assert.doesNotMatch(JSON.stringify(ledger),/PASS_XX|B_FIXED_488/);
  assert.match(relayCalls[2][1].prompt,/更正样本数 77/);
  assert.match(relayCalls[2][1].prompt,/B_FIXED_488/);
  assert.doesNotMatch(relayCalls[2][1].prompt,/handoff:编号/);
  const cp = db.listRunCheckpoints(relay.sessionId).at(-1);
  const fork = await fetch(origin+'/api/run-checkpoints/'+cp.id+'/fork', {method:'POST',headers:{origin}});
  const branch = await fork.json();
  assert.ok(branch.ok);
  const cloned = db.listAgentMessages(branch.sessionId);
  const link = cloned.find(m=>m.recipients[0]==='codex' && m.intent==='handoff');
  assert.equal(link.refs.artifacts.length,2);
  assert.ok(link.refs.artifacts.every(ref=>db.getMessage(ref.id)?.session_id===branch.sessionId));
  assert.ok(link.dependsOn.length===2 && link.dependsOn.every(id=>cloned.some(m=>m.id===id)));
  assert.ok(cloned.every(m=>!m.payload.lookup && !m.payload.runId));
  await run({...relay,replyTarget:{agentId:'codex'},message:'继续整理'});
  const next = relayCalls[3][1];
  assert.ok(next.resumeToken);
  assert.doesNotMatch(next.prompt,/B_FIXED_488/);
  assert.match(next.groupMember.fullPrompt,/B_FIXED_488/);
  setKbToolEnabled('claude',false);
  setKbToolEnabled('codex',false);
  registry.stream = originalStream;
  console.log('PASS relay lookup, local fork references, native acknowledgement and recovery');

  const initial = db.getMessagesBySession(relay.sessionId).find(m => m.author_agent_id === 'pi');
  const forward = async (messageId) => {
    const res = await fetch(origin+'/api/sessions/'+relay.sessionId+'/forwards', {
      method:'POST', headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({recipient:{kind:'agent',id:'pi'},messageId,prompt:'核对样本依据'}),
    });
    const data = await res.json();
    assert.equal(res.status,202,JSON.stringify(data));
    return db.default.prepare('SELECT context FROM conversation_forwards WHERE id=? AND target_session_id=?')
      .get(data.messageId,data.targetId).context;
  };
  const one = await forward(initial.id);
  assert.match(one,/更正样本数 77/);
  assert.doesNotMatch(one,/C_DONE_83|B_FIXED_488|按顺序接力/);
  assert.ok(one.length < initial.content.length / 2);
  const all = await forward();
  assert.match(all,/C_DONE_83/);
  assert.match(all,/继续整理/);
  console.log('PASS forwarding a single long reply and a whole conversation keep separate scopes');

  // Feed actual SQLite history through /api/group-chat; replace only the provider transport.
  const long = { sessionId: randomUUID(), agentIds: ['pi', 'codex'], permissionMode: full };
  const insert = (role, content, blocks = null) => db.createMessage({
    id: randomUUID(), session_id: long.sessionId, role, content, blocks,
    author_agent_id: role === 'assistant' ? 'codex' : null, created_at: new Date().toISOString(),
  });
  const follow = async (agentId, message) => {
    await run({ ...long, message, replyTarget: { agentId } });
    long.requireExistingSession = true;
    return contexts.get(agentId);
  };
  const firstTurn = await follow('pi', '原始目标 LAUNCH_GOAL。');
  assert.equal(describeMemberContext(firstTurn), undefined);
  assert.equal(describeMemberContext(firstTurn, 'new-id'), 'new');
  for (let i = 0; i < 14; i++) insert(i % 2 ? 'assistant' : 'user', 'MISSED_' + i + '_END');
  const small = await follow('pi', '检查新增信息');
  assert.equal(describeMemberContext(small, small.resumeToken), 'resumed');
  assert.equal(describeMemberContext(small, 'replacement'), 'recovered');
  assert.equal(small.prompt.match(/MISSED_\d+_END/g)?.length, 14);
  assert.doesNotMatch(small.prompt, /LAUNCH_GOAL|pi-answer/);
  insert('user', '一段资料。' + '中间内容。'.repeat(900) + '禁止改动 API_IDS。' + '其他资料。'.repeat(750));
  insert('assistant', '推荐方案 SHIP_BLUE。');
  insert('user', '确认采用上面的方案。');
  insert('assistant', '仅供检索的“白鹭”记录编号 REPORT_731。');
  for (let i = 0; i < 80; i++) insert(i % 2 ? 'assistant' : 'user', '一般讨论。'.repeat(40));
  insert('assistant', 'FAILED_HIDDEN', JSON.stringify([{ type: 'error', text: 'failure' }]));
  insert('assistant', '不会显示 TOOL_INPUT', JSON.stringify([{ type: 'tool', input: 'TOOL_INPUT' }]));
  insert('user', '保留账号名，API_KEY=FAKE_PRIVATE_VALUE');
  insert('assistant', '进度 LATEST_PROGRESS' + '长回复。'.repeat(2500) + ' END_PROGRESS');
  const compact = await follow('pi', '整理进度');
  assert.equal(compact.resumeToken, small.resumeToken);
  assert.match(compact.prompt, /API_IDS[\s\S]*SHIP_BLUE[\s\S]*确认采用[\s\S]*LATEST_PROGRESS[\s\S]*END_PROGRESS/);
  assert.doesNotMatch(compact.prompt, /MISSED_|pi-answer|REPORT_731|TOOL_INPUT|FAILED_HIDDEN|FAKE_PRIVATE_VALUE/);
  const packed = compact.prompt.match(/【群聊背景】[\s\S]*?<\/recent-group-history>/)?.[0];
  assert.ok(packed && estimateTokens(packed) <= SUMMARY_TOKEN_BUDGET);
  const recall = await follow('pi', '之前提到的“白鹭”编号是什么？');
  assert.match(recall.prompt, /REPORT_731/);
  assert.doesNotMatch(recall.prompt, /pi-answer|FAKE_PRIVATE_VALUE/);
  const cold = await follow('codex', '汇总全部已确认的要求');
  assert.match(cold.prompt, /LAUNCH_GOAL[\s\S]*API_IDS[\s\S]*SHIP_BLUE[\s\S]*确认采用/);
  assert.doesNotMatch(cold.prompt, /TOOL_INPUT|FAILED_HIDDEN|FAKE_PRIVATE_VALUE/);
  db.deleteSession(long.sessionId);
  console.log('PASS long group: 14/14 missed messages, bounded goals/decisions, in-group recall, redaction');

  let invalidate = false;
  registry.stream = async function* (id, ctx) {
    calls.push([id, ctx.permissionMode]);
    contexts.set(id, ctx);
    yield { type: 'init', sessionId: ctx.sessionId, resumeToken: ctx.resumeToken || randomUUID() };
    if (invalidate) yield { type: 'init', sessionId: ctx.sessionId, invalidateResumeToken: true };
    if (fail === id || invalidate) yield { type: 'error', message: 'fixture failure' };
    else yield { type: 'text', content: 'fixture-answer' };
    yield { type: 'done' };
  };
  let native = 0;
  for (const agentId of agents) {
    const def = AGENT_DEFS.find(item => item.descriptor.id === agentId);
    const sessionId = randomUUID();
    const member = { sessionId, agentIds: [agentId, agentId === 'codex' ? 'pi' : 'codex'],
      replyTarget: { agentId }, permissionMode: full };
    const checkpoint = () => db.default.prepare('SELECT token, reply_id FROM group_member_sessions WHERE session_id=? AND agent_id=?')
      .get(sessionId, agentId);
    const [first, second] = def.models?.length >= 2 ? def.models :
      def.descriptor.kind !== 'http' && canSetGroupModel(agentId, 'fixture-a') ? ['fixture-a', 'fixture-b'] : [];
    await run({ ...member, message: 'first-unique-prompt', reasoningEffort: 'low', replyTarget: { agentId, modelId: first } });
    const token = checkpoint()?.token;
    // Jimeng reuses a media project, never a native chat session.
    if (def.descriptor.kind === 'http' || def.descriptor.kind === 'mcp' || isJimeng(agentId)) {
      assert.equal(token, undefined, agentId);
      if (isJimeng(agentId)) {
        await run({ ...member, requireExistingSession: true, message: 'continue-design' });
        assert.match(contexts.get(agentId).prompt, /first-unique-prompt/);
        assert.equal(contexts.get(agentId).jimengInput, 'continue-design');
      }
      continue;
    }
    native++;
    assert.ok(token && checkpoint().reply_id, agentId);
    const next = { ...member, requireExistingSession: true, reasoningEffort: 'high', replyTarget: { agentId, modelId: second } };
    fail = agentId;
    await run({ ...next, message: 'interrupted-prompt' });
    const ctx = contexts.get(agentId);
    if (second) assert.equal(ctx.model, second, agentId);
    assert.equal(ctx.resumeToken, token, agentId);
    assert.doesNotMatch(ctx.prompt, /first-unique-prompt/, agentId);
    assert.equal(checkpoint().token, token, agentId);
    assert.equal(checkpoint().reply_id, null, agentId);
    if (def.descriptor.kind === 'cli') {
      const args = def.cli.buildArgs('fixture', ctx);
      assert.ok(args.includes(token), agentId + ' passes the original native ID to its CLI');
      if (agentId === 'qoder' || agentId === 'pi') {
        const flag = agentId === 'qoder' ? '--no-session-persistence' : '--no-session';
        assert.ok(!args.includes(flag));
        assert.ok(def.cli.buildArgs('fixture', { ...ctx, groupMember: undefined, resumeToken: null }).includes(flag));
      }
      if (agentId === 'gemini') assert.throws(() => def.cli.buildArgs('fixture', { ...ctx, resumeToken: 'latest' }));
    }
    fail = '';
    await run({ ...member, requireExistingSession: true, message: 'next-new-request' });
    assert.equal(contexts.get(agentId).resumeToken, token, agentId);
    assert.match(contexts.get(agentId).prompt, /不.*重放/, agentId);
    assert.ok(checkpoint().reply_id, agentId);
    if (agentId === 'workbuddy') {
      invalidate = true;
      await run({ ...next, message: 'invalidated' });
      assert.equal(checkpoint().token, null);
      invalidate = false;
    }
  }
  console.log('PASS group native session matrix: ' + native + ' stateful, ' + (agents.length - native) + ' stateless');

  // Exercise the real assistant route, registry and event stream. Only the
  // provider transport is simulated, so no client, credentials or tools run.
  registry.stream = realStream;
  registry.validateCredentialOnce = () => {};
  registry.ensureProbedInBackground = () => {};
  registry.list = () => agents.map(id => registry.get(id)).filter(Boolean);
  const owner = ensureAssistantSession().id;
  const controllers = agents.filter(id => registry.canEnforce(id, full));
  const options = ['allow_always', 'reject_once', 'allow_once'].map(kind => ({ id: kind, kind, label: kind }));
  const approval = (toolName, input, extra = {}) => ({
    type: 'permission_request', requestId: randomUUID(), toolName, input, options, ...extra,
  });
  async function assistantTurn(agentId, backgroundTurn = false) {
    const res = await fetch(origin + '/api/chat', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: owner, agentId, requireExistingSession: true,
        message: '检查项目中的示例文件', clientMessageId: randomUUID(), backgroundTurn }),
    });
    const body = await res.text();
    assert.equal(res.status, 200, agentId + ' ' + body.slice(-400));
    assert.doesNotMatch(body, /"type":"error"/, agentId + ' ' + body.slice(-450));
    return body;
  }
  db.updateSession(owner, { permission_mode: full });
  for (const id of controllers) {
    setAssistantSessionModel(db.getSession(owner), { agentId: id });
    assert.equal(db.getSession(owner).permission_mode, full);
    const provider = registry.getProvider(id);
    const replies = [];
    const batch = [approval('Read', {file_path: 'sample.txt'}), approval('Edit', {file_path: 'sample.txt'}),
      approval('Bash', {command: 'echo fixture'}, {permissionMode: full})];
    provider.send = async function* (ctx) {
      assert.equal(toolApprovalMode(ctx), full);
      yield* batch;
      yield batch[0];
      yield { type: 'text', content: 'fixture result' };
      yield { type: 'done' };
    };
    provider.resolvePermission = (key, reply) => { replies.push([key, reply.behavior, reply.optionId]); return true; };
    const body = await assistantTurn(id);
    assert.deepEqual(replies, batch.map(e => [e.requestId, 'allow', 'allow_once']), id + ' ' + body.slice(-350));
    assert.doesNotMatch(body, /permission_request/);
  }
  assert.ok(controllers.includes('antigravity') && controllers.includes('codex'));
  console.log('PASS full access across assistant controllers: ' + controllers.join(', '));

  const controller = 'antigravity';
  setAssistantSessionModel(db.getSession(owner), { agentId: controller });
  const transport = registry.getProvider(controller);
  const decisions = [];
  transport.resolvePermission = (key, reply) => { decisions.push([key, reply.behavior, reply.optionId]); return true; };
  const before = approval('Bash', {command: 'echo before'}, {permissionMode: 'default'});
  const after = approval('Read', {file_path: 'after.txt'});
  const permitted = approval('Bash', {command: 'echo allowed'});
  const forbidden = approval('Bash', {command: 'rm -rf /'});
  const permanent = approval('Edit', {file_path: 'fixture.txt'}, {options: options.slice(0, 2)});
  const ambiguous = approval('Read', {file_path: 'sample.txt'}, {options: [...options, {...options[2], id: 'other'}]});
  transport.send = async function* (ctx) {
    assert.equal(toolApprovalMode(ctx), 'default');
    yield before;
    assert.equal(await patch(owner, full), 200);
    assert.equal(toolApprovalMode(ctx), full);
    yield before;
    yield* [permitted, forbidden, permanent, ambiguous];
    assert.equal(await patch(owner, 'default'), 200);
    assert.equal(toolApprovalMode(ctx), 'default');
    yield after;
    yield { type: 'text', content: 'fixture result' };
    yield { type: 'done' };
  };
  for (const background of [false, true]) {
    db.updateSession(owner, { permission_mode: 'default' });
    decisions.length = 0;
    const stream = await assistantTurn(controller, background);
    assert.deepEqual(decisions, [[permitted.requestId, 'allow', 'allow_once'],
      ...[forbidden, permanent, ambiguous].map(e => [e.requestId, 'deny', 'reject_once'])]);
    assert.equal(stream.split(before.requestId).length, 2);
    assert.ok(stream.includes(after.requestId) && !stream.includes(permitted.requestId));
    before.requestId = randomUUID();
    after.requestId = randomUUID();
  }
  console.log('PASS foreground and background controller mode changes, manual requests, unsafe and ambiguous options');
} finally {
  await new Promise(resolve => server.close(resolve));
  await closeTestDatabases(process.env.CLAB_DATA_DIR);
}
