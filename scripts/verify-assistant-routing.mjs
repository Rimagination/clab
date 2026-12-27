import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID as owner } from '../shared/assistant-session.ts';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';
import { permissionLevels } from '../shared/assistant-routing.ts';
import { retryNeedsReview } from '../shared/failed-turn.ts';
import { CLAB_CONTROL_BASE_PATH, CLAB_CONTROL_TOKEN_HEADER, CLAB_CONTROL_TOKEN_ENV,
  CLAB_CALLER_SESSION_HEADER } from '../shared/assistant-control.ts';

process.env.CLAB_AUTO_REFLECT='0';
process.env[CLAB_LOCAL_TOKEN_ENV]=randomUUID();
const {app}=await import('../server/index.ts');
const {registry}=await import('../server/agents/registry.ts');
const {quotaSource,quotaLeft}=await import('../server/assistant/routing.ts');
const {assistantUsage,admitCall}=await import('../server/assistant/policy.ts');
const {getSession,updateSession,getMessagesBySession}=await import('../server/db.ts');
const {setAssistantControlHost,clabMcpServerSpec,deriveCallerToken}=await import('../server/assistant-control.ts');
const {ensureAssistantSession,setAssistantSessionModel}=await import('../server/assistant-session.ts');
const {assistantTaskIds}=await import('../server/assistant/session-links.ts');
const ids=['opencode','codex','workbuddy','qoder','antigravity'];
const rows=ids.map(id=>registry.get(id)).map(a=>({...a,status:{...a.status,availability:'ready',installed:true}}));
registry.list=()=>rows;
registry.get=id=>rows.find(a=>a.id===id);
registry.needsProbe=()=>false;
registry.ensureProbedInBackground=()=>{};
registry.ensureProbed=async()=>({timedOut:[]});
const calls=[];
registry.stream=async function* (id,ctx) {
  calls.push({id,...ctx});
  yield {type:'init',sessionId:ctx.sessionId,model:ctx.model};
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
  } else assert.match(out,/权限|额度|未授权|上限|已关闭助理委派|次数已用完/);
}
async function createTask(agentId,parent,expected=200) {
  const control=parent ? {[CLAB_CALLER_SESSION_HEADER]:parent,[CLAB_CONTROL_TOKEN_HEADER]:deriveCallerToken(parent)}
    : {[CLAB_CONTROL_TOKEN_HEADER]:clabMcpServerSpec().secretEnv[CLAB_CONTROL_TOKEN_ENV]};
  const r=await fetch(base+CLAB_CONTROL_BASE_PATH+'/sessions',{method:'POST',headers:{...headers,...control},
    body:JSON.stringify({agentId,title:'测试分派',permissionMode:'bypassPermissions'})});
  const result=await r.json();
  assert.equal(r.status,expected,result.error);
  return expected===200 ? getSession(result.session.id) : undefined;
}
try {
  const initial=await request(settings);
  assert.equal('permission' in initial.policy,false);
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
  await request(settings,{...policy,agents:['opencode','workbuddy'],limits:{opencode:1}});
  await turn('@opencode 测试','default',null);
  await request(settings,{...policy,daily:assistantUsage().total+1});
  await turn('你好','default','opencode');
  await turn('你好','default',null);
  assert.throws(()=>admitCall(randomUUID(),'workbuddy','review'),/用完/);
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
  console.log('PASS controller identity, four modes, child permissions, quota routing, daily limits, private context and local commands');
} finally {server.close();server.closeAllConnections();}
process.exit(0);
