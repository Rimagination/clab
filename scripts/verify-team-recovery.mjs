// node --import tsx scripts/verify-team-recovery.mjs
// Run the real group endpoint twice with separate processes and one temporary SQLite database.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';

const stage = process.argv[2];
if (!stage) {
  const dir = mkdtempSync(join(tmpdir(), 'clab-resume-team-'));
  const project = join(dir, 'project');
  mkdirSync(project);
  const git = (...args) => execFileSync('git', args, { cwd:project, windowsHide:true });
  git('init','-q','-b','main');
  writeFileSync(join(project,'base.txt'),'original');
  git('add','base.txt');
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','base');
  for (const step of ['interrupt','resume']) {
    const child = spawnSync(process.execPath,['--import','tsx',process.argv[1],step], {
      env:{ ...process.env, CLAB_DATA_DIR:dir, CLAB_EXT_HOME:dir, CLAB_AUTO_REFLECT:'0', CLAB_LOCAL_TOKEN:'', CLAB_GROUP_MAX_TURNS:'10' },
      windowsHide:true, timeout:60_000, stdio:'inherit',
    });
    assert.equal(child.status,step === 'interrupt' ? 89 : 0,child.error?.message);
  }
  process.exit(0);
}
const dir = process.env.CLAB_DATA_DIR;
assert.ok(dir.startsWith(join(tmpdir(),'clab-resume-team-')));
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { registerChatRoutes } = await import('../server/routes/chat.ts');
const { saveGroupModel } = await import('../server/team-blueprints.ts');
const { reconcileTurnUsage } = await import('../server/turn-records.ts');
reconcileTurnUsage();
const app = express();
app.use(express.json());
registerChatRoutes(app,{serverPort:null,port:0});
const original = registry.get.bind(registry);
registry.get = id => {
  const agent = original(id);
  // The worker in this scenario must support acceptEdits.
  return agent && { ...agent, status:{ ...agent.status, availability:'ready', ...(id === 'pi' ? {version:'1.11.0'} : {}) } };
};
registry.needsProbe = () => false;
registry.supportsIsolatedReview = id => id === 'codex';
const server = app.listen(0,'127.0.0.1');
await once(server,'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const sessionId = 'resume-fixture';
const members = ['claude','codex','pi'];
const request = {sessionId, agentIds:members, orchestration:'leader', permissionMode:'acceptEdits', cwd:join(dir,'project'),
  message:'Prepare two separate deliverables with evidence', worktree:true, reviewWorktrees:true};
const post = async (body, status=200) => {
  const response = await fetch(origin+'/api/group-chat',{ method:'POST', headers:{origin,'Content-Type':'application/json'},
    body:JSON.stringify({controlId:randomUUID(),clientMessageId:randomUUID(),...body}) });
  const text = await response.text();
  assert.equal(response.status,status,text.slice(-400));
  return text;
};
const get = async (id=sessionId) => (await fetch(origin+'/api/group-chat/recovery?sessionId='+id,{headers:{origin}})).json();
const calls = [];
const task = (id,agentId,dependsOn=[]) => ({id,agentId,dependsOn,subtask:'Prepare '+id,acceptance:'Check '+id});
registry.stream = async function* (agent, ctx) {
  const id = ctx.prompt.match(/本次只负责 (\w+)/)?.[1];
  calls.push(id || 'summary');
  let content;
  if (ctx.prompt.includes('只负责规划')) content = JSON.stringify({assignments:[task('source','pi'),task('audit','codex',['source'])]});
  else if (id === 'source') {
    assert.equal(stage,'interrupt');
    writeFileSync(join(ctx.cwd,'evidence.txt'),'produced once');
    content = 'ORIGINAL_EVIDENCE';
  } else if (id === 'audit') {
    if (stage === 'interrupt') {
      writeFileSync(join(dir,'expected-directory'),ctx.cwd);
      // No cleanup handlers or final SSE frame, just like a host failure.
      process.exit(89);
    }
    assert.equal(ctx.cwd,readFileSync(join(dir,'expected-directory'),'utf8'));
    assert.equal(ctx.permissionMode,'acceptEdits');
    assert.match(ctx.prompt,/ORIGINAL_EVIDENCE/);
    assert.doesNotMatch(ctx.prompt,/INJECTED_REPLACEMENT/);
    content = 'AUDIT_FINISHED';
  } else content = 'RESULT_SUMMARY';
  yield {type:'text',content};
  yield {type:'done',tokens:9};
};
try {
  if (stage === 'interrupt') {
    const stream = await post(request);
    assert.fail('No interruption: '+stream.slice(-500));
  }
  const saved = await get();
  assert.equal(saved.completed,1);
  assert.equal(saved.total,2);
  assert.equal(saved.uncertain.length,1);
  const retry = { sessionId, teamRecovery:{ticket:saved.ticket,confirm:true}, message:'INJECTED_REPLACEMENT', permissionMode:'bypassPermissions' };
  await post({...retry,teamRecovery:{ticket:saved.ticket}},409);
  db.updateSession(sessionId,{permission_mode:'plan'});
  await post(retry,409);
  db.updateSession(sessionId,{permission_mode:'acceptEdits'});
  saveGroupModel(sessionId,'codex','','high');
  await post(retry,409);
  saveGroupModel(sessionId,'codex','','');
  assert.equal(calls.length,0);
  const stream = await post(retry);
  assert.match(stream,/"teamCompleted":true/,stream.slice(-680));
  assert.deepEqual(calls,['audit','summary']);
  assert.equal(await get(),null);
  await post(retry,409);
  const savedMessages = db.getMessagesBySession(sessionId);
  assert.equal(savedMessages.filter(m=>m.role==='user').length,1);
  assert.equal(savedMessages.filter(m=>m.content==='ORIGINAL_EVIDENCE').length,1);
  assert.equal(db.default.prepare('SELECT count(DISTINCT round_id) AS n FROM turn_usage WHERE session_id=?').get(sessionId).n,1);
  assert.equal(db.default.prepare('SELECT status FROM group_turn_timing WHERE session_id=?').get(sessionId).status,'complete');
  console.log('PASS host restart, preserved Git worktree, same budget, no repeated task, no reused ticket or changed permissions');
  const review = 'interrupted-review';
  let reviewing = 0, writes = 0;
  registry.stream = async function* (agent, ctx) {
    if (ctx.prompt.includes('只负责规划')) yield {type:'text',content:JSON.stringify({assignments:[task('delivery','pi')]})};
    else if (agent === 'codex') {
      if (!reviewing++) yield {type:'error',message:'review failed'};
      else yield {type:'text',content:JSON.stringify({verdicts:[{id:'delivery',verdict:'pass',reason:'complete',evidence:'results checked',score:96}],issues:[]})};
    } else { writes++; yield {type:'text',content:'results checked'}; }
    yield {type:'done',tokens:4};
  };
  await post({...request,sessionId:review,orchestration:'supervisor',worktree:false});
  const pending = await get(review);
  assert.equal(pending.awaitingReview,1);
  assert.equal(pending.uncertain.length,0);
  const rechecked = await post({sessionId:review,teamRecovery:{ticket:pending.ticket}});
  assert.match(rechecked,/"teamCompleted":true/,rechecked.slice(-680));
  assert.equal(writes,1);
  assert.equal(reviewing,2);
  console.log('PASS failed review resumes at review without rerunning completed work');
} finally {
  server.closeAllConnections();
  server.close();
  db.default.close();
}
