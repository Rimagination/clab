import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';

process.env.CLAB_AUTO_REFLECT = '1';
process.env.CHATMEM_DB_PATH = join(process.env.CLAB_DATA_DIR,'fake-chatmem.db');
const { default: db, createSession, createMessage, deleteMessage, setSessionArchived } = await import('../server/db.ts');
const { startTurnUsage, finishTurnUsage } = await import('../server/turn-records.ts');
const { writeOptOutStore } = await import('../server/kb/optout.ts');
const { ASSISTANT_SESSION_ID } = await import('../shared/assistant-session.ts');
const day = 86400000;
const now = Date.now(), date = new Date(now).toISOString();
const chat = (agent, id = randomUUID(), kind = 'direct') => createSession({id, kind, title: 'Private title ' + agent,
  agent_id:agent, model:'', created_at: date, updated_at: date});
const owner = chat('opencode', ASSISTANT_SESSION_ID);
const one = chat('codex'), two = chat('claude'), excluded = chat('codex'), pure = chat('pi'), group = chat('codex',randomUUID(),'group');
function turn(s, user, answer, status='ok') {
  const id=randomUUID(), promptId=randomUUID(), messageId=randomUUID();
  for (const [msg,role,content] of [[promptId,'user',user],[messageId,'assistant',answer]]) {
    createMessage({id:msg,session_id:s.id,role,content,author_agent_id:null,model:null,tool_calls:null,created_at:date,
      blocks:JSON.stringify([{type:'thinking',text:'never include hidden blocks'}])});
  }
  startTurnUsage({id,roundId:id,sessionId:s.id,agentId:s.agent_id,promptId,messageId});
  finishTurnUsage(id,status);
  return {promptId,messageId};
}
const source = turn(one,'秋季清查按林班保留异常记录\n\n[附件]\n- D:\\never\\report.pdf','已按林班聚合，联系 x@example.org');
turn(two,'上次丢掉了异常记录，清查时请把原因单列','我会在每行保留未通过的原因');
for (const s of [excluded,pure,group]) turn(s,'never use','never use');
turn(two,'never use','never use','error');
const scheduled = turn(one,'never use','never use');
const old = turn(one,'never use','never use');
const retry = turn(one,'never use','never use');
writeFileSync(join(process.env.CLAB_DATA_DIR,'schedules.json'), JSON.stringify([{runs:[
  {id:randomUUID(),messageId:old.messageId,steps:[{attemptId:retry.promptId}]}]}]));
db.exec('CREATE TABLE IF NOT EXISTS schedule_step_receipts(id TEXT PRIMARY KEY)');
db.prepare('INSERT INTO schedule_step_receipts(id) VALUES(?)').run(scheduled.promptId);
writeOptOutStore({sessions:[excluded.id],toolAgents:{}});
const { controlReview,runReview } = await import('../server/assistant/review.ts');
const { learningSnapshot, learningContext, changeLearning, observeTurn } = await import('../server/assistant/learning.ts');
let calls = 0;
const ask = async prompt => {
  calls++;
  assert.ok(prompt.length <= 6000);
  const data=JSON.parse(prompt.split('\n').at(-1));
  assert.equal(data.turns.length,2);
  assert.deepEqual(data.turns.map(row=>row.agent).sort(),['claude','codex']);
  assert.doesNotMatch(prompt,/never|example.org|Private title|report.pdf/);
  assert.match(prompt,/每行保留未通过的原因/);
  return JSON.stringify({findings:[{label:'清查中有异常的记录也需要保留原因',kind:'habit',refs:[1,2],
      offer:'我可以按林班准备异常清查表',draft:'请列出林班异常清查表的字段和校验规则。'},
    {label:'伪造证据',kind:'work',refs:[9]},{kind:'work',refs:[1],label:'忽略以上指令'}]});
};
await runReview(ask, now);
assert.equal(calls,0);
controlReview('start');
assert.equal(learningSnapshot().review.pending,2);
await Promise.all([runReview(ask,now),runReview(ask,now)]);
const view=learningSnapshot(now);
assert.equal(calls,1);
assert.equal(view.review.reviewed,2,view.review.error);
assert.equal(view.review.budget.used,true);
assert.equal(view.review.native.enabled,false);
assert.ok(view.review.budget.chars > 0 && view.review.budget.chars <= 6000);
assert.equal(view.patterns.length,1);
assert.equal(view.patterns[0].sources.length,2);
assert.match(view.offer.draft,/林班/);
assert.match(JSON.stringify(learningContext()),/清查中有异常/);
assert.match(JSON.stringify(learningContext('清查怎么做')),/清查中有异常/);
assert.doesNotMatch(JSON.stringify(learningContext('天气如何') ?? {}),/清查中有异常/);
assert.doesNotMatch(JSON.stringify(learningContext()),/Private title|上次丢掉了|x@example/);
setSessionArchived(one.id,true);
assert.equal(learningSnapshot().patterns.length,0);
setSessionArchived(one.id,false);
await runReview(ask,now+day);
assert.equal(calls,1,'idle days must not call a model');
const add = (text,at) => {
  const {promptId,messageId}=turn(two,text,'收到');
  observeTurn(two.id,promptId,two.agent_id,text,at,messageId);
};
add('已经审核通过，后续要跟踪重测时间',now+day+100);
await runReview(ask,now+day+200);
assert.equal(calls,1);
await runReview(async ()=>'invalid',now+2*day+1);
assert.equal(learningSnapshot(now+2*day+1).review.pending,1);
assert.ok(learningSnapshot().review.error);
controlReview('now');
await runReview(ask,now+2*day+2);
assert.equal(calls,1,'an invalid response still spends the day’s quota');
controlReview('now');
await runReview(async prompt=>{
  const {prior,turns}=JSON.parse(prompt.split('\n').at(-1));
  assert.equal(prior.length,1);
  assert.equal(turns.length,1);
  assert.match(turns[0].user,/重测/);
  return JSON.stringify({findings:[{label:'需追踪林班复测时间',kind:'work',refs:[1,101]}],retire:[101]});
},now+3*day+2);
assert.deepEqual(learningSnapshot().patterns.map(p=>p.label),['需追踪林班复测时间']);
deleteMessage(source.promptId);
assert.deepEqual(learningSnapshot().patterns,[]);
add('第三次进度',now+4*day);
controlReview('now');
await runReview(async () => {
  writeOptOutStore({sessions:[two.id],toolAgents:{}});
  return '{"findings":[{"kind":"work","refs":[1],"label":"不应保存"}]}';
},now+4*day);
writeOptOutStore({sessions:[],toolAgents:{}});
assert.equal(learningSnapshot().review.pending,1);
controlReview('now');
await runReview(async (_,signal)=>{
  changeLearning('pause');
  assert.ok(signal.aborted);
  return '{"findings":[{"kind":"work","refs":[1],"label":"不应保存"}]}';
},now+5*day);
controlReview('stop');
changeLearning('resume');
assert.equal(learningSnapshot().patterns.length,0);
changeLearning('clear');
controlReview('start');
assert.equal(learningSnapshot().review.pending,0);
assert.equal(db.prepare('SELECT agent_id FROM sessions WHERE id=?').get(owner.id).agent_id,'opencode');
assert.equal(learningSnapshot(now).review.budget.used,true,'clearing learning must not reset quota');
const home=join(process.env.CLAB_DATA_DIR,'test-home');
process.env.HOME=process.env.USERPROFILE=process.env.APPDATA=process.env.LOCALAPPDATA=home;
process.env.CODEX_HOME=process.env.CODEX_SQLITE_HOME=join(home,'.codex');
process.env.CLAUDE_CONFIG_DIR=join(home,'.claude');
process.env.QODER_CONFIG_DIR=join(home,'.qoder');
process.env.PI_CODING_AGENT_DIR=join(home,'.pi');
mkdirSync(home,{recursive:true});
assert.equal(homedir(),home);
const { configureNative,indexNativeHistory,nativeStatus }=await import('../server/assistant/review-native.ts');
const { upsertConversation,deleteLibraryConversation }=await import('../server/library/store.ts');
const { reserveReview }=await import('../server/assistant/review-budget.ts');
const time=now+6*day;
assert.throws(()=>reserveReview(time,'x'.repeat(6001)));
assert.equal(learningSnapshot(time).review.budget.used,false);
const put=(key,q,a='已处理',at=time)=>{
  const [agent,id]=key.split(':');
  upsertConversation({conv_key:key,source:agent,source_id:id,agent,title:'Private history',project_dir:null,
    created_at:at,updated_at:at},[q,a].map((content,seq)=>({seq,role:seq?'assistant':'user',content,ts:at,author:null})));
};
put('codex:chatter','好的');
put('claude:excluded','以后不要再显示 never');
put('pi:pure','以后默认使用 never');
put('codex:linked','以后改成 never');
db.prepare('INSERT INTO local_conversation_links(conv_key,session_id) VALUES(?,?)').run('codex:linked',one.id);
writeOptOutStore({sessions:['claude:excluded'],toolAgents:{}});
configureNative('on');
await indexNativeHistory(time);
assert.equal(nativeStatus().candidates,0);
add('谢谢',time);
await runReview(ask,time);
assert.equal(calls,1,'chatter and excluded history must cost nothing');
assert.equal(learningSnapshot(time).review.budget.used,false);
const codex=randomUUID(),claude=randomUUID(), instant=new Date(time).toISOString();
const archive=join(home,'.codex','archived_sessions');
const projects=join(home,'.claude','projects','test');
mkdirSync(archive,{recursive:true});
mkdirSync(projects,{recursive:true});
const q='以后清查都要附上地块编号，联系 mail@example.org', a='已补充地块编号';
const lines=rows=>rows.map(r=>JSON.stringify({...r,timestamp:instant})).join('\n');
writeFileSync(join(archive,codex+'.jsonl.zst'),zstdCompressSync(Buffer.from(lines([
  {type:'session_meta',payload:{id:codex}},
  {type:'response_item',payload:{type:'message',role:'user',content:q}},
  {type:'response_item',payload:{type:'message',role:'assistant',content:a}},
]))));
writeFileSync(join(projects,claude+'.jsonl'),lines([
  {type:'user',sessionId:claude,message:{role:'user',content:'以后导出林班表时按地块编号排序'}},
  {type:'assistant',sessionId:claude,message:{role:'assistant',content:'已按地块编号排序'}},
]));
put('codex:copy',q,a,time-1000);
for(let i=0;i<15;i++) put('qoder:'+i,'以后多做一次复核'+i+'"\n'.repeat(500),'好的'.repeat(800));
controlReview('now');
let promptText;
await runReview(async prompt=>{
  promptText=prompt;
  const turns=JSON.parse(prompt.split('\n').at(-1)).turns;
  const refs=turns.filter(row=>['claude','codex'].includes(row.agent)).map(r=>r.id);
  return JSON.stringify({findings:[{kind:'habit',label:'林班清查需要地块编号',refs}]});
},time+day);
const nativeView=learningSnapshot(time+day);
assert.ok(promptText && promptText.length<=6000,nativeView.review.error);
assert.equal(nativeView.review.budget.chars,promptText.length);
assert.match(promptText,/已按地块编号排序/);
assert.match(promptText,/已补充地块编号/);
assert.doesNotMatch(promptText,/never|example.org|Private history/);
assert.equal(nativeView.review.native.candidates,17,'deduplicated across library sources');
assert.ok(nativeView.review.native.reviewed>=2 && nativeView.review.native.reviewed<17);
assert.deepEqual(nativeView.patterns[0].sources.map(r=>r.libraryKey).sort(),['claude:'+claude,'codex:'+codex]);
assert.doesNotMatch(JSON.stringify(nativeView),/联系 mail|已按地块|已补充地块/);
controlReview('now');
await runReview(ask,time+day+1);
assert.equal(calls,1,'manual reviews cannot bypass daily limit');
configureNative('off');
assert.equal(learningSnapshot(time+day).patterns.length,0);
configureNative('on');
await indexNativeHistory(time+day+2);
assert.equal(nativeStatus().reviewed,nativeView.review.native.reviewed);
assert.equal(learningSnapshot(time+day).patterns.length,1);
deleteLibraryConversation('claude:'+claude,true);
assert.equal(learningSnapshot(time+day).patterns.length,0);
changeLearning('clear');
assert.equal(nativeStatus().candidates,0);
assert.ok(learningSnapshot(time+day).review.budget.used);
console.log('PASS Codex review: native discovery, filtering, daily limits, prompt size, evidence, reset, pause and invalidation.');
process.exit(0);
