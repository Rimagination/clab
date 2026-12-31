import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID as owner } from '../shared/assistant-session.ts';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';
import { permissionLevels } from '../shared/assistant-routing.ts';
import { retryNeedsReview } from '../shared/failed-turn.ts';
import { completedHistoryRows } from '../server/history.ts';
import { CLAB_CONTROL_BASE_PATH, CLAB_CONTROL_TOKEN_HEADER, CLAB_CONTROL_TOKEN_ENV,
  CLAB_CALLER_SESSION_HEADER } from '../shared/assistant-control.ts';

process.env.CLAB_AUTO_REFLECT='0';
process.env[CLAB_LOCAL_TOKEN_ENV]=randomUUID();
const {app}=await import('../server/index.ts');
const {runHub}=await import('../server/run-hub.ts');
const {registry}=await import('../server/agents/registry.ts');
const {quotaSource,quotaLeft,permitMember}=await import('../server/assistant/routing.ts');
const {saveProvider,bindProvider}=await import('../server/shared-providers.ts');
const {assistantUsage,recordAssistantCall}=await import('../server/assistant/policy.ts');
const {default:db,getSession,updateSession,getMessagesBySession,createMessage,markRunStarted,sweepInterruptedRuns}=await import('../server/db.ts');
const {trackContinuation,resumeInterruptedTurns}=await import('../server/turn-continuations.ts');
const {setAssistantControlHost,clabMcpServerSpec,deriveCallerToken}=await import('../server/assistant-control.ts');
const {ensureAssistantSession,setAssistantSessionModel}=await import('../server/assistant-session.ts');
const {assistantTaskIds}=await import('../server/assistant/session-links.ts');
const ids=['opencode','codex','workbuddy','qoder','antigravity'];
const originalGet=registry.get.bind(registry);
const rows=ids.map(id=>registry.get(id)).map(a=>({...a,status:{...a.status,availability:'ready',installed:true}}));
registry.list=()=>rows;
registry.get=id=>rows.find(a=>a.id===id);
registry.needsProbe=()=>false;
registry.ensureProbedInBackground=()=>{};
registry.ensureProbed=async()=>({timedOut:[]});
const calls=[];
let held;
let nativeController=false;
registry.stream=async function* (id,ctx) {
  calls.push({id,...ctx});
  if (ctx.promptSuggestion) {
    ctx.promptSuggestion.nativeMode='claude';
    ctx.promptSuggestion.publish('列出测试结果');
  }
  yield {type:'init',sessionId:ctx.sessionId,model:ctx.model,
    resumeToken:nativeController && ctx.sessionId===owner ? ctx.resumeToken || randomUUID() : undefined};
  if (held) {
    const started=held;
    held=undefined;
    ctx.steering.submit=async text=>{ ctx.steered=text; };
    yield {type:'text',content:'已保存工作进度 R72'};
    started.resolve(ctx);
    if (started.finish) {
      await started.finish.promise;
      yield {type:'done',tokens:50};
    } else if (!ctx.signal.aborted) await once(ctx.signal,'abort');
    return;
  }
  yield {type:'text',content:'完成测试 '+id};
  yield {type:'done',tokens:50};
};
let amounts={opencode:65,codex:87,workbuddy:45,qoder:43,antigravity:32};
const group=(id,n)=>({id,agentIds:[id],accountLabel:id,checkedAt:new Date().toISOString(),reading:n==null
  ? {state:'no-data'} : {state:'available',pools:[{windows:[{remainingPercent:98},{remainingPercent:n}]}]}});
quotaSource.read=async (agents,_,publish)=>{
  const groups=agents.map(a=>group(a.id,amounts[a.id])); groups.forEach(publish); return groups;
};
assert.equal(quotaLeft(group('one',32)),32);
assert.equal(quotaLeft(group('missing')),null);
assert.equal(quotaLeft(group('old',32),Date.now()+200000),null);
ensureAssistantSession();
updateSession(owner,{agent_id:'opencode',model:'fixture/model',permission_mode:'default'});
const server=app.listen(0,'127.0.0.1');
await once(server,'listening');
setAssistantControlHost(server.address().port,'127.0.0.1');
const base='http://127.0.0.1:'+server.address().port;
const headers={'Content-Type':'application/json',[CLAB_TOKEN_HEADER]:process.env[CLAB_LOCAL_TOKEN_ENV]};
const settings='/api/assistant/routing';
async function request(path,data,expected=200){
  const result=await fetch(base+path,{headers,method:data?(path===settings?'PUT':'POST'):'GET',
    body:data&&JSON.stringify(data),signal:AbortSignal.timeout(15000)});
  const raw=await result.text();
  assert.equal(result.status,expected,raw.slice(-450));
  return path===settings?JSON.parse(raw):raw;
}
async function turn(message,permissionMode,expected){
  const count=calls.length;
  const out=await request('/api/chat',{sessionId:owner,agentId:'opencode',message,permissionMode});
  assert.equal(calls.length,count+(expected?1:0),out.slice(-650));
  if (expected) {
    const last=calls.at(-1);
    assert.equal(last.id,expected);
    assert.equal(last.permissionMode,permissionMode);
    assert.equal(last.noProviderFallback,true);
    assert.equal(last.sessionId===owner,expected==='opencode');
    if (last.sessionId!==owner) {
      assert.ok(assistantTaskIds().includes(last.sessionId));
      assert.doesNotMatch(last.prompt,/助理私有记忆|主控助理/);
    }
    assert.match(out,/"type":"run_end"[^\r\n]+"status":"ok"/);
    assert.equal(getSession(owner).agent_id,'opencode');
    assert.equal(getSession(owner).model,'fixture/model');
  } else assert.match(out,/权限|额度|未授权|已关闭助理委派/);
}
async function submitTask(agentId,parent,title,message) {
  const control=parent ? {[CLAB_CALLER_SESSION_HEADER]:parent,[CLAB_CONTROL_TOKEN_HEADER]:deriveCallerToken(parent)}
    : {[CLAB_CONTROL_TOKEN_HEADER]:clabMcpServerSpec().secretEnv[CLAB_CONTROL_TOKEN_ENV]};
  const r=await fetch(base+CLAB_CONTROL_BASE_PATH+'/sessions',{method:'POST',headers:{...headers,...control},
    body:JSON.stringify({agentId,title,message,permissionMode:'bypassPermissions'})});
  return {status:r.status,result:await r.json()};
}
const countSessions=()=>db.prepare('SELECT count(*) n FROM sessions').get().n;
async function createTask(agentId,parent,expected=200,title='测试分派') {
  const {status,result}=await submitTask(agentId,parent,title);
  assert.equal(status,expected,result.error);
  return expected===200 ? getSession(result.session.id) : result.error;
}
try {
  const initial=await request(settings);
  assert.equal('permission' in initial.policy,false);
  assert.ok(!('daily' in initial.policy) && !('limits' in initial.policy));
  await turn('检查文件','plan',null);
  assert.equal((await createTask('codex')).permission_mode,'plan','unconfigured assistant inherits the composer');
  const policy={...initial.policy,auto:true,delegate:true,allowApi:false,agents:ids};
  await request(settings,{...policy,agents:['nonexistent']},400);
  const saved=await request(settings,{...policy,permission:'plan'});
  assert.equal('permission' in saved.policy,false,'old clients cannot set a separate limit');
  for (const level of permissionLevels) await turn('@codex 检查这段代码',level,'codex');
  assert.equal(assistantUsage().total,4,'a relayed result must not be charged twice');
  await turn('你好','default','opencode');
  await turn('整理这篇论文的摘要','default','workbuddy');
  await turn('帮我读代码','plan','codex');
  await turn('@opencode 读代码','plan',null);
  await turn('@missing 读代码','plan',null);
  await createTask('qoder',undefined,403);
  const child=await createTask('codex');
  assert.equal(child.permission_mode,'plan');
  updateSession(owner,{permission_mode:'bypassPermissions'});
  const grandchild=await createTask('workbuddy',child.id);
  assert.equal(grandchild.permission_mode,'bypassPermissions','new delegations follow the composer');
  await request(settings,{...policy,agents:['opencode','codex','workbuddy']});
  // Levels, not agents, limit a chain. A member may use its own agent or its controller's again.
  const branch=await createTask('auto',child.id);
  assert.equal(branch.agent_id,'codex','automatic routing ranks the caller and its controller like anyone else');
  assert.equal((await createTask('auto',child.id,200,'@opencode 核对结论')).agent_id,'opencode');
  const third=await createTask('auto',branch.id);
  assert.equal(third.agent_id,'codex','the third level is still allowed');
  const tasksBeforeLoop=assistantTaskIds(), usageBeforeLoop=assistantUsage(), sessionsBeforeLoop=countSessions();
  for (const target of ['auto','workbuddy']) assert.match(await createTask(target,third.id,409),/最多派 3 层.*未新建会话/);
  assert.deepEqual(assistantTaskIds(),tasksBeforeLoop);
  assert.deepEqual(assistantUsage(),usageBeforeLoop);
  assert.equal(countSessions(),sessionsBeforeLoop,'a refused delegation leaves no session behind');
  // The limit covers new tasks only. Members at the last level still talk to their caller.
  const peer=await fetch(base+CLAB_CONTROL_BASE_PATH+'/sessions/'+branch.id+'/messages',{method:'POST',
    headers:{...headers,[CLAB_CALLER_SESSION_HEADER]:third.id,[CLAB_CONTROL_TOKEN_HEADER]:deriveCallerToken(third.id)},
    body:JSON.stringify({message:'第三层汇报进展'})});
  assert.equal(peer.status,200,await peer.text());
  for (let i=0; i<100 && !calls.some(c=>c.sessionId===branch.id && c.prompt.includes('第三层汇报进展')); i++) await new Promise(r=>setTimeout(r,50));
  assert.ok(calls.some(c=>c.sessionId===branch.id && c.prompt.includes('第三层汇报进展')),'messages are not limited by level');
  const beginRun=()=>{
    const runId=randomUUID();
    runHub.create(runId,'bypassPermissions');
    runHub.publish({type:'run_start',runId,seq:1,sessionId:child.id,agentId:'codex'});
    return ()=>runHub.publish({type:'run_end',runId,seq:2,status:'ok'});
  };
  const finish=beginRun();
  const repeat=title=>submitTask('auto',child.id,title,'检查摘要');
  const concurrent=await Promise.all([repeat('任务一'),repeat('重复任务')]);
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
  assert.match(concurrent.find(r=>r.status===409).result.error,/已自动分派相同任务/);
  assert.equal(assistantTaskIds().length,tasksBeforeLoop.length+1);
  assert.equal((await createTask('auto',child.id,200,'独立任务')).agent_id,'codex');
  finish();
  const finishNext=beginRun();
  assert.equal((await repeat('新一轮')).status,200);
  finishNext();
  await request(settings,policy);
  // The user's default wins over quota, including when it is the controller's own agent.
  await request(settings,{...policy,agents:['codex'],preferred:'qoder'},400);
  updateSession(owner,{permission_mode:'default'});
  assert.equal((await createTask('auto',owner,200,'修复代码')).agent_id,'codex','without a default, ranking is unchanged');
  assert.equal((await request(settings,{...policy,preferred:'workbuddy'})).policy.preferred,'workbuddy');
  assert.equal((await createTask('auto',owner,200,'修复代码')).agent_id,'workbuddy');
  await turn('修复这个 bug','default','workbuddy');
  await turn('你好','default','opencode');
  await turn('@codex 检查这段代码','default','codex');
  await request(settings,{...policy,preferred:'opencode'});
  const own=await createTask('auto',owner,200,'修复代码');
  assert.equal(own.agent_id,'opencode','the controller may use a fresh session of its own agent');
  assert.notEqual(own.id,owner);
  assert.equal((await createTask('auto',own.id,200,'修复代码')).agent_id,'opencode','the default also applies one level down');
  amounts.opencode=5;
  assert.equal((await createTask('auto',owner,200,'修复代码')).agent_id,'codex','an exhausted default falls back');
  amounts.opencode=99;
  await request(settings,policy);
  assert.equal((await createTask('auto',owner,200,'整理一份说明')).agent_id,'opencode','without a default the controller agent competes on quota');
  amounts.opencode=65;
  assert.equal((await createTask('auto',owner,200,'随便聊聊')).agent_id,'codex','a delegated task has no reason to prefer the controller');
  updateSession(owner,{permission_mode:'bypassPermissions'});
  assert.equal('preferred' in (await request(settings,policy)).policy,false);
  console.log('PASS default member first, controller own agent, fallback and mentions');
  console.log('PASS three-level limit, same-agent delegation, concurrent duplicates stopped, separate tasks and later turns unaffected');
  await request('/api/chat',{sessionId:child.id,backgroundTurn:true,message:'重新执行',permissionMode:'plan'});
  assert.equal(calls.at(-1).permissionMode,'bypassPermissions');
  assert.equal(getSession(child.id).permission_mode,'bypassPermissions');
  updateSession(child.id,{sdk_session_id:'test-thread',sdk_thread_permission:'bypassPermissions'});
  updateSession(owner,{permission_mode:'plan'});
  await request('/api/chat',{sessionId:child.id,backgroundTurn:true,message:'检查一次',permissionMode:'bypassPermissions'});
  assert.equal(calls.at(-1).permissionMode,'plan','an older task cannot keep full access or override the composer');
  assert.equal(getSession(child.id).permission_mode,'plan');
  assert.ok(!calls.at(-1).resumeToken && !getSession(child.id).sdk_session_id,'a full-access thread must not resume under read-only');
  rows.find(a=>a.id==='opencode').status.version='2.6.7';
  for (const level of permissionLevels) {
    await turn('@opencode 你好',level,'opencode');
    assert.equal((await createTask('codex')).permission_mode,level);
  }
  rows.find(a=>a.id==='opencode').status.version=undefined;
  await request(settings,{...policy,permission:'default'});
  await turn('@qoder 写一篇周报','bypassPermissions','qoder');
  await turn('@qoder 写一篇周报','plan',null);
  rows.find(a=>a.id==='qoder').status.version='1.2.6';
  await turn('@qoder 写一篇周报','plan','qoder');
  rows.find(a=>a.id==='qoder').status.version=undefined;
  amounts.codex=0;
  await turn('修复这个 bug','plan','workbuddy');
  amounts.workbuddy=null;
  await request(settings,{...policy,allowUnknown:false});
  await turn('修复这个 bug','plan',null);
  await request(settings,{...policy,delegate:false});
  await turn('@codex 写代码','default',null);
  const prior=assistantUsage();
  const legacy={...policy,agents:['opencode','workbuddy'],daily:1,limits:{opencode:1,workbuddy:1,retired:1}};
  const clean=await request(settings,legacy);
  assert.ok(!('daily' in clean.policy) && !('limits' in clean.policy));
  db.prepare('UPDATE assistant_routing SET config=? WHERE id=1').run(JSON.stringify(legacy));
  await import('../server/assistant/policy.ts?upgrade');
  assert.deepEqual((await request(settings)).policy,clean.policy,'upgrading old settings only removes obsolete fields');
  assert.deepEqual(assistantUsage(),prior,'upgrading preserves call history');
  await turn('@opencode 测试','default','opencode');
  await turn('你好','default','opencode');
  await turn('@workbuddy 撰写摘要','default','workbuddy');
  recordAssistantCall(randomUUID(),'workbuddy','review');
  const stats=JSON.parse(await request(settings+'?refresh=1'));
  assert.equal(stats.used,prior.total+4);
  for (const id of legacy.agents) {
    const row=stats.agents.find(a=>a.id===id);
    assert.equal(row.used,prior.byAgent.get(id)+2);
    assert.equal(row.remaining,amounts[id],'quota comes from the provider, independently of usage');
  }
  console.log('PASS old call caps removed, usage retained and counted, missing quota stays unknown');
  const before=assistantUsage().total;
  await request('/api/chat',{sessionId:owner,message:'我的跟进',permissionMode:'default'});
  assert.equal(assistantUsage().total,before);
  assert.equal((await request(settings)).used,before);
  updateSession(owner,{permission_mode:'bypassPermissions'});
  setAssistantSessionModel(getSession(owner),{agentId:'codex'});
  assert.equal(getSession(owner).permission_mode,'bypassPermissions','switching the controller preserves the selected mode');
  // Replay a contextual handoff with a more abundant, but stateless, alternative.
  await request(settings,{...policy,agents:['opencode','codex'],reserve:10});
  amounts.codex=11;
  amounts.opencode=97;
  const send=(message,options={})=>request('/api/chat',{sessionId:owner,agentId:'codex',permissionMode:'bypassPermissions',message,...options});
  const sql='请修复报错的 SQL：SELECT missing FROM iris_demo。正确字段为 total。\n错误现场提到「生成图片」，仅供排查。';
  await send(sql,{assistantHandoff:true});
  assert.equal(calls.at(-1).sessionId,owner);
  assert.ok(calls.at(-1).prompt.includes(sql));
  await send('帮我处理');
  assert.equal(calls.at(-1).id,'codex');
  assert.ok(calls.at(-1).prompt.includes('iris_demo'));
  await send('@opencode 只解释 SELECT COUNT(*) FROM fern_demo');
  assert.equal(calls.at(-1).id,'opencode');
  assert.doesNotMatch(calls.at(-1).prompt,/iris_demo/);
  await send('你不记得了？');
  assert.equal(calls.at(-1).sessionId,owner);
  assert.match(calls.at(-1).prompt,/fern_demo/);
  assert.match(calls.at(-1).prompt,/完成测试 opencode/);
  nativeController=true;
  await send('按第1轮的要求继续修复代码');
  assert.equal(calls.at(-1).sessionId,owner);
  const controllerToken=getSession(owner).sdk_session_id;
  assert.ok(controllerToken);
  await send('＠opencode 校验独立样例 PINE_517');
  assert.notEqual(calls.at(-1).sessionId,owner);
  assert.ok(!calls.at(-1).resumeToken);
  assert.doesNotMatch(calls.at(-1).prompt,/iris_demo|fern_demo/);
  await send('接着做');
  assert.equal(calls.at(-1).resumeToken,controllerToken);
  assert.match(calls.at(-1).prompt,/上次答复后的新增记录[\s\S]*PINE_517[\s\S]*完成测试 opencode/);
  assert.doesNotMatch(calls.at(-1).prompt,/iris_demo|fern_demo/);
  await send('好的');
  assert.doesNotMatch(calls.at(-1).prompt,/PINE_517/);
  const queue='/api/sessions/'+owner+'/followups';
  for (const [task, delegated] of [['接着整理测试稿', false], ['@opencode 校验独立样例 BIRCH_92', true]]) {
    const tokenBeforeTask=getSession(owner).sdk_session_id;
    const start=held=Promise.withResolvers();
    const turn=send(task);
    const ctx=await Promise.race([start.promise,turn.then(raw=>assert.fail(raw.slice(-500)))]);
    assert.equal(ctx.sessionId!==owner,delegated);
    if (!delegated) {
      assert.ok(ctx.codexSync, 'controller can track native Codex branches');
      assert.ok(db.prepare('SELECT run_id FROM turn_continuations WHERE session_id=?').get(owner));
    } else assert.equal(db.prepare('SELECT run_id FROM turn_continuations WHERE session_id=?').get(owner),undefined);
    const add=async message=>JSON.parse(await request(queue,{action:'add',id:randomUUID(),message}));
    const state=await add('@codex 另查一份材料');
    assert.equal(state.items[0].directed,true);
    const control={...state.items[0],runId:state.active.runId};
    await request(queue+'/steer',control,202);
    assert.equal(ctx.steered,undefined);
    const instruction='本轮补充 '+randomUUID();
    const next=await add(instruction);
    assert.equal(next.items[0].id,control.id);
    await request(queue+'/steer',{...next.items[1],runId:state.active.runId});
    assert.equal(ctx.steered,instruction);
    await request('/api/runs/'+state.active.runId+'/pause',{},202);
    assert.match(await turn,/"status":"aborted"/);
    const paused=getSession(owner);
    assert.ok(paused.paused_message_id);
    assert.equal(db.prepare('SELECT run_id FROM turn_continuations WHERE session_id=?').get(owner),undefined);
    if (delegated) assert.equal(paused.paused_dispatch_id,getSession(ctx.sessionId).paused_message_id);
    assert.equal(JSON.parse(await request(queue)).paused,'stopped');
    const count=assistantTaskIds().length;
    await request('/api/chat',{sessionId:owner,message:control.message,clientMessageId:control.id,queueItemId:control.id,
      resumePausedMessageId:paused.paused_message_id},409);
    if (delegated) {
      const current=(await request(settings)).policy;
      await request(settings,{...current,delegate:false});
      await request('/api/chat',{sessionId:owner,message:'继续',resumePausedMessageId:paused.paused_message_id},409);
      await request(settings,current);
    }
    await send('继续任务',{resumePausedMessageId:paused.paused_message_id});
    const result=calls.at(-1);
    assert.equal(result.sessionId,ctx.sessionId);
    for (const text of [task,instruction,'已保存工作进度 R72']) assert.ok(result.prompt.includes(text),text);
    assert.equal(assistantTaskIds().length,count);
    assert.equal(getSession(owner).paused_message_id,null);
    assert.equal(getSession(ctx.sessionId).paused_message_id,null);
    if (delegated) {
      assert.doesNotMatch(result.prompt,/iris_demo|fern_demo|主控助理|助理私有记忆/);
      assert.equal(getSession(owner).sdk_session_id,tokenBeforeTask);
    }
    await request(queue,{...control,action:'remove'});
  }
  const resumedElsewhere=held=Promise.withResolvers();
  const pending=send('@opencode 交给成员单独继续');
  const member=await Promise.race([resumedElsewhere.promise,pending.then(raw=>assert.fail(raw.slice(-500)))]);
  const active=JSON.parse(await request(queue)).active;
  await request('/api/runs/'+active.runId+'/pause',{},202);
  await pending;
  const pausedId=getSession(owner).paused_message_id;
  assert.ok(pausedId);
  await request('/api/chat',{sessionId:member.sessionId,message:'继续',resumePausedMessageId:getSession(member.sessionId).paused_message_id});
  assert.equal(getSession(owner).paused_message_id,null);
  await request('/api/chat',{sessionId:owner,message:'继续',resumePausedMessageId:pausedId},409);
  console.log('PASS assistant and routed member steer and resume in place without re-dispatch or forwarding history');
  const guided=held={...Promise.withResolvers(),finish:Promise.withResolvers()};
  const checking=send('接着核对刚才的测试结果',{promptSuggestions:true});
  await guided.promise;
  const extra='加入对照组 '+randomUUID();
  const next=JSON.parse(await request(queue,{action:'add',id:randomUUID(),message:extra}));
  await request(queue+'/steer',{...next.items[0],runId:next.active.runId});
  guided.finish.resolve();
  await checking;
  assert.ok(calls.at(-1).promptSuggestion);
  const run=db.prepare("SELECT id FROM runs WHERE session_id=? ORDER BY rowid DESC LIMIT 1").get(owner).id;
  const suggestion='/api/sessions/'+owner+'/prompt-suggestion/'+run;
  assert.equal(JSON.parse(await request(suggestion,{})).text,'列出测试结果');
  assert.equal(JSON.parse(await request(suggestion,{})).text,null);
  const transcript=getMessagesBySession(owner);
  assert.equal(transcript.at(-1).steered_run_id,run);
  const context=completedHistoryRows(transcript).at(-2).content;
  assert.ok(context.includes(extra)&&context.includes('接着核对刚才的测试结果'));
  const fork=JSON.parse(await request('/api/sessions/'+owner+'/branch',{messageId:transcript.at(-1).id}));
  assert.equal(completedHistoryRows(getMessagesBySession(fork.sessionId)).at(-2).content,context);
  assert.equal(getSession(fork.sessionId).sdk_session_id,null);
  const guidedToken=getSession(owner).sdk_session_id;
  assert.ok(guidedToken);
  setAssistantSessionModel(getSession(owner),{agentId:'opencode'});
  setAssistantSessionModel(getSession(owner),{agentId:'codex'});
  assert.equal(getSession(owner).sdk_session_id,guidedToken);
  await send('继续');
  assert.equal(calls.at(-1).resumeToken,guidedToken);
  assert.ok(!calls.at(-1).prompt.includes(extra));
  console.log('PASS completed guidance survives handoff without being resent or losing the native thread');
  const binding=getSession(owner);
  const model=calls.at(-1).model;
  const simulateExit=()=>{
    const prompt=randomUUID(), interrupted=randomUUID();
    createMessage({id:prompt,session_id:owner,role:'user',content:'UNFINISHED_PRIVATE_REQUEST',created_at:new Date().toISOString()});
    markRunStarted(interrupted,owner,binding.agent_id);
    db.prepare("INSERT INTO turn_usage (id,session_id,round_id,agent_id,model,status,started) VALUES (?,?,?,?,?,'running',?)")
      .run(interrupted,owner,interrupted,binding.agent_id,model,Date.now());
    const checkpoint=trackContinuation(interrupted,getSession(owner),prompt,new AbortController().signal);
    checkpoint.accept({type:'thinking',content:'progress'});
    sweepInterruptedRuns();
  };
  const restart=()=>resumeInterruptedTurns({port:server.address().port,host:'127.0.0.1'});
  const beforeRestart=calls.length;
  const originalPolicy=(await request(settings)).policy;
  simulateExit();
  await request(settings,{...originalPolicy,delegate:false});
  await restart();
  assert.equal(calls.length,beforeRestart);
  await request(settings,originalPolicy);
  simulateExit();
  await restart();
  await restart();
  assert.equal(calls.length,beforeRestart+1);
  assert.equal(calls.at(-1).sessionId,owner);
  assert.equal(calls.at(-1).requireNativeResume,true);
  assert.equal(calls.at(-1).resumeToken,binding.sdk_session_id);
  assert.doesNotMatch(calls.at(-1).prompt,/UNFINISHED_PRIVATE_REQUEST/);
  console.log('PASS controller-only suggestions and one-shot restart with unchanged authorization');
  nativeController=false;
  amounts.codex=8;
  const sent=calls.length, children=assistantTaskIds().length, used=assistantUsage().total;
  for(const text of ['帮我处理','你不记得了？','接着修复刚才的 SQL 报错']) {
    const out=await send(text);
    assert.match(out,/本轮未发送。.*8%.*10% 保留线/);
    assert.equal(calls.length,sent);
    assert.equal(assistantTaskIds().length,children);
    assert.equal(assistantUsage().total,used);
    const reply=getMessagesBySession(owner).at(-1);
    assert.equal(retryNeedsReview(reply.blocks,reply.tool_calls),false);
    assert.equal(retryNeedsReview(reply.blocks,[{name:'write'}]),true);
  }
  console.log('PASS contextual SQL, explicit delegate isolation, controller history and reserve rejection before dispatch');
  const makeProvider=name=>saveProvider({name,protocol:'anthropic-messages',model:'fixture/model',
    baseUrl:'https://fixture.example',key:'private-routing-fixture'});
  const service=makeProvider('shared fixture');
  for (const id of ['zcode','claude']) {
    const agent=originalGet(id);
    rows.push({...agent,status:{...agent.status,availability:'ready',installed:true}});
    bindProvider(id,service.id,'fixture/model');
  }
  setAssistantSessionModel(getSession(owner),{agentId:'zcode',model:'fixture/model'});
  const restricted={...policy,agents:['codex','claude']};
  const view=await request(settings,restricted);
  assert.doesNotMatch(JSON.stringify(view),/private-routing-fixture/);
  const route=view.agents.find(a=>a.id==='zcode').apiRoute;
  assert.equal(route,'shared:'+service.id);
  const prompt='帮我处理';
  const start=assistantUsage().total;
  const beforeZCode=calls.length;
  const ask=(options={})=>request('/api/chat',{sessionId:owner,agentId:'zcode',message:prompt,
    permissionMode:'bypassPermissions',...options});
  assert.match(await ask(),/ZCode 尚未获准使用共享 API，请勾选该成员并保存/);
  const failed=getMessagesBySession(owner).at(-1);
  assert.equal(retryNeedsReview(failed.blocks,failed.tool_calls),false);
  assert.equal(calls.length,beforeZCode);
  assert.equal(assistantUsage().total,start);
  const scoped={...restricted,agents:['zcode','claude'],apiGrants:{zcode:route}};
  await request(settings,{...scoped,apiGrants:{zcode:'direct'}},400);
  await request(settings,{...restricted,apiGrants:scoped.apiGrants},400);
  await request(settings,{...scoped,allowUnknown:false});
  assert.match(permitMember('zcode','default'),/额度未知/);
  await request(settings,scoped);
  assert.equal((await request(settings)).policy.allowApi,false);
  assert.match(permitMember('claude','default',true),/共享 API/);
  assert.equal(permitMember('zcode','default',true),undefined);
  await ask({regenerate:true,replaceMessageId:failed.id});
  assert.equal(calls.length,beforeZCode+1);
  assert.equal(calls.at(-1).id,'zcode');
  assert.equal(calls.at(-1).model,'fixture/model');
  assert.equal(assistantUsage().total,start+1);
  await request(settings,{...scoped,auto:false,daily:1,limits:{zcode:1}});
  assert.equal(permitMember('zcode','default'),undefined);
  bindProvider('zcode',makeProvider('replacement').id,'fixture/model');
  assert.match(permitMember('zcode','default'),/共享 API/);
  await request(settings,scoped,400);
  await request(settings,{...restricted,allowApi:true});
  assert.match(permitMember('zcode','default'),/未授权，请勾选/);
  assert.equal(permitMember('claude','default',true),undefined);
  console.log('PASS ZCode shared API consent, scoped retry, quota checks, rebinding and legacy API settings');
  console.log('PASS controller identity, four modes, child permissions, quota routing, private context and local commands');
} finally {server.close();server.closeAllConnections();}
process.exit(0);
