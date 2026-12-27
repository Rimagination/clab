// Full group route with a temporary host, scripted model responses and no external calls.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { decideGroup, discussionFollowUp, requestedGroupMethod } from '../shared/smart-group.ts';

const { db, headers, local, close } = await collaborationHost();
const {registry}=await import('../server/agents/registry.ts');
const agents=['qoder','pi','opencode'];
const piModel='deepseek-v4-flash', openCodeModel='minimax-cn-coding-plan/MiniMax-M3.1-Flash';
const calls=[];
let sequence=0, semantic='{"mode":"discussion"}';
const make=(ids=agents)=>{
  const id='smart-'+(++sequence), now=new Date().toISOString();
  db.createSession({id,title:'Smart group',kind:'group',model:'',agent_id:null,agent_ids:JSON.stringify(ids),
    orchestration:'dispatch',created_at:now,updated_at:now});
  return id;
};
const post=async (path,body)=>{
  const r=await fetch(local+'/api/'+path,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await r.text();
  assert.equal(r.status,200,data.slice(-380));
  return data;
};
const send=async (message,id=make(),options={})=>{
  calls.length=0;
  const data=await post('group-chat',{sessionId:id,agentIds:JSON.parse(db.getSession(id).agent_ids),message,orchestration:'dispatch',worktree:false,...options});
  const events=data.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));
  const progress=events.filter(e=>e.type==='group_progress');
  assert.ok(!JSON.stringify(progress).includes('assignments'), 'internal plan leaked');
  assert.ok(events.some(e=>e.type==='done'),data.slice(-350));
  return {progress,events,data,agents:calls.map(c=>c.agent),done:events.find(e=>e.type==='done')};
};
registry.stream=async function*(agent,ctx) {
  calls.push({agent,...ctx});
  const plan={assignments:[{id:'a',agentId:'pi',subtask:'实现功能'},{id:'b',agentId:'opencode',subtask:'测试方案'}]};
  const text=ctx.prompt.includes('仅判断本轮请求的语义') ? semantic : ctx.prompt.includes('只负责规划') ? JSON.stringify(plan) :
    (agent==='pi'?'反对':'支持')+'，来自 '+agent+' 的具体依据 '+calls.length;
  yield {type:'init',sessionId:ctx.sessionId,model:ctx.model};
  yield {type:'text',content:text};
  yield {type:'done',tokens:12,cost:0.001};
};
try {
  for (const message of ['你好','什么是分工？','这次不用分工，简单说一下','不用你们讨论，只要解释一下','“请分工写一篇综述”这句话什么意思？','do not delegate, write a research paper']) {
    const r=await send(message);
    assert.deepEqual(r.agents,['qoder'],message);
  }
  for (const message of ['这次只让 Pi 回答','@Pi 大家怎么看？','只由 Pi 写一篇综述']) {
    assert.deepEqual((await send(message)).agents,['pi'],message);
  }
  assert.deepEqual((await send('请分工调查',make(),{replyTarget:{agentId:'opencode'}})).agents,['opencode']);
  console.log('PASS greetings, negation, quoted instructions, named single member and explicit override');

  const legacy={orchestration:'mention'};
  const {session:upgraded}=JSON.parse(await post('sessions',{kind:'group',agentIds:agents,groupReplyOwner:'pi',...legacy}));
  assert.equal(upgraded.orchestration,'dispatch');
  db.updateSession(upgraded.id,{orchestration:'leader'});
  const patched=await fetch(local+'/api/sessions/'+upgraded.id,{method:'PATCH',
    headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(legacy)});
  assert.equal(patched.status,200,await patched.text());
  assert.equal(db.getSession(upgraded.id).orchestration,'dispatch');
  assert.deepEqual((await send('你好',upgraded.id,legacy)).agents,['pi']);
  assert.deepEqual((await send('@OpenCode 大家怎么看这个方案？',upgraded.id,legacy)).agents,['opencode']);
  const autoDiscussion=await send('大家怎么看这个方案？',upgraded.id,legacy);
  assert.ok(autoDiscussion.progress.some(p=>p.mode==='自由讨论'));
  assert.equal(db.getSession(upgraded.id).orchestration,'dispatch');
  assert.equal(db.getSession(upgraded.id).group_reply_owner,'pi');
  console.log('PASS legacy create, edit and send use smart collaboration, retain the owner and honor @mentions');

  assert.deepEqual((await send('@Pi @OpenCode 请分工写一篇综述')).agents,['pi','opencode']);
  const modelsUsed=()=>Object.fromEntries(calls.map(c=>[c.agent,c.model]));
  const defaults=modelsUsed(), paired=make();
  const home = process.env.USERPROFILE;
  try {
    process.env.USERPROFILE = process.env.CLAB_DATA_DIR;
    const fixture = JSON.parse(await readFile(new URL('./fixtures/a151-zcode-home.json', import.meta.url), 'utf8'));
    for (const file of fixture.files) {
      const path = join(process.env.CLAB_DATA_DIR, file.path);
      await mkdir(dirname(path), {recursive: true});
      await writeFile(path, file.text ?? JSON.stringify(file.json));
    }
    const catalog = await (await fetch(local + '/api/agents/zcode/models', {headers})).json();
    assert.ok(catalog.selectable && catalog.models.length > 1);
    const zcode = catalog.models[1].modelId;
    const id = make(['zcode','codex','gemini']);
    await send('@ZCode @Codex @Gemini 请各自回复', id, {replyModels:{zcode, codex:'gpt-5.4', gemini:'gemini-test'}});
    assert.deepEqual(modelsUsed(),{zcode, codex:'gpt-5.4', gemini:'gemini-test'});
    const bad = await fetch(local + '/api/team-blueprints/' + id + '/models', {method:'POST',
      headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({agent:'zcode',model:'missing-route',expected:''})});
    assert.equal(bad.status,400);
  } finally {
    if (home === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = home;
  }
  console.log('PASS ZCode configured route, Codex and Gemini per-turn selections and invalid route rejection');
  await send('@Pi @OpenCode 请分别回答',paired,{replyModels:{pi:piModel}});
  assert.deepEqual(modelsUsed(),{...defaults,pi:piModel});
  await send('@Pi @OpenCode 请再回答',paired);
  assert.deepEqual(modelsUsed(),defaults);
  calls.length=0;
  for(const replyModels of [{pi:piModel,qoder:'auto'},{pi:piModel,opencode:'unavailable-model'},{pi:42}]) {
    const r=await fetch(local+'/api/group-chat',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({sessionId:paired,agentIds:agents,message:'@Pi @OpenCode 请分别回答',replyModels})});
    assert.equal(r.status,400,await r.text());
    assert.equal(calls.length,0);
  }
  console.log('PASS mixed default and explicit models, next-turn reset and invalid overrides rejected before any call');

  const modelPath = 'team-blueprints/'+paired+'/models';
  const assign = async (agent, model, expected = '') => JSON.parse(await post(modelPath, {agent,model,expected})).defaults;
  assert.deepEqual(await assign('opencode',openCodeModel),{opencode:openCodeModel});
  await send('@Pi @OpenCode 请分别回答',paired,{replyModels:{pi:piModel}});
  assert.deepEqual(modelsUsed(),{...defaults,pi:piModel,opencode:openCodeModel});
  await send('@Pi @OpenCode 请分别回答',paired);
  assert.deepEqual(modelsUsed(),{...defaults,opencode:openCodeModel});
  await send('@Pi @OpenCode 请分别回答',make());
  assert.deepEqual(modelsUsed(),defaults);
  for (const [agent,model,status] of [['codex','unknown',400],['opencode','',409]]) {
    const res=await fetch(local+'/api/'+modelPath,{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({agent,model,expected:''})});
    assert.equal(res.status,status);
  }
  assert.deepEqual(await assign('opencode','',openCodeModel),{});
  console.log('PASS member defaults, per-turn overrides, group isolation, stale writes and reset');
  const {session:levels} = JSON.parse(await post('sessions',{kind:'group',agentIds:agents,groupReplyOwner:'pi',
    groupModels:{pi:{model:'',reasoningEffort:'medium'},opencode:{model:openCodeModel,reasoningEffort:'high'}}}));
  const usedEfforts = () => Object.fromEntries(calls.map(c=>[c.agent,c.reasoningEffort]));
  await send('你好',levels.id);
  assert.deepEqual(usedEfforts(),{pi:'medium'});
  await send('@Pi @OpenCode 请分别回答',levels.id,{replyEfforts:{pi:'low',opencode:''}});
  assert.deepEqual(usedEfforts(),{pi:'low',opencode:undefined});
  await send('@Pi @OpenCode 请分别回答',levels.id,{replyModels:{pi:piModel}});
  assert.deepEqual(usedEfforts(),{pi:undefined,opencode:'high'});
  await send('@Pi @OpenCode 请分别回答',levels.id);
  assert.deepEqual(usedEfforts(),{pi:'medium',opencode:'high'});
  assert.deepEqual(modelsUsed(),{...defaults,opencode:openCodeModel});
  const levelsPath = 'team-blueprints/'+levels.id+'/models';
  const reset = {agent:'pi',model:'',expected:'',reasoningEffort:'',expectedEffort:'medium'};
  for (const [patch,status] of [[{expectedEffort:'low'},409],[{reasoningEffort:'bad level'},400]]) {
    const res=await fetch(local+'/api/'+levelsPath,{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({...reset,...patch})});
    assert.equal(res.status,status);
  }
  assert.deepEqual(JSON.parse(await post(levelsPath,reset)).efforts,{opencode:'high'});
  console.log('PASS group and coordinator effort, follow agent, one-turn override/reset and stale writes');
  const groupModels={pi:piModel,opencode:openCodeModel};
  const initial=JSON.parse(await post('sessions',{kind:'group',agentIds:agents,groupModels})).session;
  await send('@Pi @OpenCode 请分别回答',initial.id);
  assert.deepEqual(modelsUsed(),{...defaults,...groupModels});
  for (const invalid of [{groupModels:{pi:{model:'',reasoningEffort:42}}},
      {groupModels:{pi:piModel, codex:'gpt-5.4'}},{groupModels:{pi:piModel,opencode:' bad '}},
    {kind:'direct'},{orchestration:'review'},{orchestration:'research'},{orchestration:'ai-cross'}]) {
    const id=crypto.randomUUID();
    const res=await fetch(local+'/api/sessions',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({id,kind:'group',agentIds:agents,groupModels,...invalid})});
    assert.equal(res.status,400);
    assert.ok(!db.getSession(id));
  }
  console.log('PASS first turn uses both chosen models and invalid defaults do not create a group');
  assert.equal(decideGroup('RAG 是不是已经过时了？').mode,'discussion');
  assert.equal(decideGroup('简单说一下 RAG 是不是已经过时了？').mode,'solo');
  assert.equal(decideGroup('如何写一篇综述，需要检索和整理哪些资料？').mode,'solo');
  assert.equal(decideGroup('写研究型论文').writing,'paper');
  assert.equal(decideGroup('写综述').writing,'review-writing');
  const discussion=await send('RAG 是不是已经过时了？大家怎么看？');
  assert.deepEqual(new Set(discussion.agents),new Set(agents));
  assert.ok(calls.length>=6 && calls.length<=8);
  assert.ok(discussion.progress.every(p=>p.mode==='自由讨论'));
  assert.ok(discussion.progress.some(p=>p.detail?.includes('具体依据')));
  assert.ok(calls.slice(3).some(c=>c.prompt.includes('具体依据')));
  for (const text of ['你们可以去调查吗','能不能联网？','Can you investigate?'])
    assert.equal(discussionFollowUp(text)?.followUp,'capability',text);
  for (const text of ['那就去调查吧','现在帮我查一下来源','请联网核实原文','请去查吧','你们可以帮我调查一下来源吗'])
    assert.equal(discussionFollowUp(text)?.followUp,'lookup',text);
  assert.equal(discussionFollowUp('帮我查一下无法联网的原因')?.lookupOnline,false);
  assert.equal(discussionFollowUp('请联网核实原文')?.lookupOnline,true);
  for (const text of ['大家怎么看？','“请去调查”','不要查，只讨论','> 去调查吧','调查报告是什么？','调查结果如何？','请互相质询'])
    assert.equal(discussionFollowUp(text),undefined,text);
  const room = make();
  db.updateSession(room,{orchestration:'discussion'});
  const split=await send('请你们分头调查两个来源',room,{orchestration:'discussion'});
  assert.ok(split.progress.some(p=>p.mode==='分工完成'));
  assert.equal(db.getSession(room).orchestration,'discussion');
  assert.equal((await send('进展如何？',room,{orchestration:'discussion'})).agents.length,1);
  console.log('PASS single follow-ups, quoted instructions, explicit lookup and one-off division of work');
  assert.ok(!calls.some(c=>c.prompt.includes('明确采纳哪一方')));
  const preference=make();
  for(const [text,method,label] of [['本轮用顺序接力：整理这份材料','relay','顺序接力'],
    ['请进行正反辩论：新方案是否值得采用','debate','正反辩论'],['独立作答：各写一份提纲','broadcast','独立作答']]) {
    assert.equal(requestedGroupMethod(text),method);
    assert.ok((await send(text,preference)).progress.some(step=>step.mode===label));
    assert.equal(db.getSession(preference).orchestration,'dispatch');
  }
  assert.equal(requestedGroupMethod('请用跨厂商复核：查验结论'),'ai-cross');
  for (const s of ['不要用顺序接力','“正反辩论”是什么意思','> 独立作答','跨厂商复核怎么用']) assert.equal(requestedGroupMethod(s),undefined);
  const created=JSON.parse(await post('sessions',{kind:'group',title:'独立验收',agentIds:agents,orchestration:'dispatch',groupAutoReview:true})).session;
  assert.equal(db.getSession(created.id).group_auto_review,1);
  assert.equal((await send('进展如何？',created.id)).agents.length,1);
  const verifiedTeam=await send('请分工核对材料',created.id);
  assert.ok(verifiedTeam.progress.some(p=>p.mode==='分工与验收'));
  assert.equal(verifiedTeam.done.teamCompleted,false);
  const toggle=async groupAutoReview=>(await fetch(local+'/api/sessions/'+created.id,{method:'PATCH',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({groupAutoReview})})).status;
  assert.equal(await toggle('false'),400);
  assert.equal(await toggle(false),200);
  assert.equal(db.getSession(created.id).group_auto_review,0);
  assert.ok((await send('请分工核对材料',created.id)).progress.some(p=>p.mode==='分工完成'));
  console.log('PASS one-turn methods and independent verification without forcing simple replies into a team plan');
  for (const mode of ['relay','debate','leader','broadcast','supervisor']) {
    const room = make();
    db.updateSession(room,{orchestration:mode});
    assert.equal((await send('进展如何？',room,{orchestration:mode})).agents.length,1,mode);
    assert.equal(db.getSession(room).orchestration,mode);
  }
  const originalStream = registry.stream;
  const {teamScheduler}=await import('../server/team-scheduler.ts');
  for (const action of ['steer','stop']) {
    const room=make();
    db.updateSession(room,{orchestration:'leader'});
    let roundId, interrupted;
    const statuses=[];
    const acquire=teamScheduler.acquire;
    // Make the second worker wait in the real scheduler while we steer.
    teamScheduler.acquire=function(input) {
      return acquire.call(this,input.session===room && action==='steer' ? {...input,maxConcurrent:1} : input);
    };
    const change=async body=>{
      const res=await fetch(local+'/api/group-chat/adjust',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
        body:JSON.stringify({sessionId:room,roundId,action,...body})});
      await res.text();
      return res.status;
    };
    registry.stream=async function*(agent,ctx) {
      calls.push({agent,...ctx});
      yield {type:'init',sessionId:ctx.sessionId,model:ctx.model};
      let content='已整理现有材料';
      if (ctx.prompt.includes('只负责规划')) {
        const assignments=[{id:'a',agentId:'pi',subtask:'查原始材料'},
          {id:'b',agentId:'opencode',subtask:'校对论文',dependsOn:['a']}];
        assignments.push({id:'x',agentId:'opencode',subtask:'检查排版'});
        content=JSON.stringify({assignments:ctx.prompt.includes('用户已调整方向')
          ? [{id:'c',agentId:'opencode',subtask:'核对编辑规范'}] : assignments});
      } else if(ctx.prompt.includes('本次只负责 a\n')) {
        roundId=db.default.prepare('SELECT round_id FROM turn_usage WHERE session_id=? ORDER BY rowid DESC LIMIT 1').get(room).round_id;
        const request=action==='steer'?{queueItemId:crypto.randomUUID()}:{taskId:'work-a'};
        if (action==='steer') {
          const queue=JSON.parse(await post('sessions/'+room+'/followups',{
            action:'add',id:request.queueItemId,message:'先只核对编辑规范',
          }));
          request.version=queue.items[0].version;
          assert.equal(await change({...request,version:request.version+1}),409);
        }
        statuses.push(await change({...request,roundId:'stale'}),await change({...request,sessionId:room+'-wrong'}),
          await change({action:'stop',taskId:'work-not-found'}),await change(request));
        if (action==='steer') assert.equal(await change(request),409);
        interrupted=ctx.signal.aborted;
        content='已找到原始记录 https://example.org/original';
      } else if(ctx.prompt.includes('本次只负责 x')) content='已检查排版';
      else if(ctx.prompt.includes('本次只负责 adjust-')) content='已核对编辑规范';
      yield {type:'text',content};
      yield {type:'done',tokens:12,cost:0.001};
    };
    const run=await send('请分工核对材料和格式',room,{orchestration:'leader'});
    teamScheduler.acquire=acquire;
    assert.equal(db.default.prepare('SELECT count(*) n FROM team_continuations WHERE session_id=?').get(room).n,0);
    assert.deepEqual(statuses,[409,409,409,200],action+' '+JSON.stringify(run.progress).slice(-680));
    assert.equal(interrupted,action==='stop');
    assert.equal(await change({action:'stop',taskId:'work-a'}),409);
    assert.ok(!calls.some(c=>c.prompt.includes('本次只负责 b\n')));
    assert.equal(run.done.teamCompleted,action==='steer',JSON.stringify(run.progress).slice(-680));
    if(action==='steer') {
      assert.ok(!calls.some(c=>c.prompt.includes('本次只负责 x\n')));
      assert.ok(run.progress.some(p=>p.taskId==='work-x' && p.superseded));
      assert.equal(calls.filter(c=>c.prompt.includes('只负责规划')).length,2);
      const revised=calls.find(c=>c.prompt.includes('本次只负责 adjust-'));
      assert.match(revised.prompt,/先只核对编辑规范/);
      assert.match(revised.prompt,/example.org\/original/);
    } else {
      assert.equal(calls.filter(c=>c.prompt.includes('本次只负责 a\n')).length,1);
      assert.ok(run.progress.some(p=>p.taskId==='work-x' && p.status==='done'));
    }
  }
  registry.stream=originalStream;
  console.log('PASS scoped steering, preserved evidence, selective cancellation, dependency blocking and stale requests');
  const group=make();
  const team=await send('实现一个搜索功能，写测试并逐项验证',group);
  assert.deepEqual(team.agents,['qoder','pi','opencode','qoder']);
  assert.ok(team.progress.some(p=>p.status==='waiting'));
  assert.equal(team.progress.filter(p=>p.status==='done').length,4);
  assert.equal(team.done.teamCompleted,true);
  assert.ok((await send('继续刚才的工作',group)).agents.length>=3);
  assert.deepEqual((await send('请各自提交一份完整方案')).agents,agents);
  const getAgent=registry.get;
  const fanout=process.env.CLAB_GROUP_MAX_FANOUT;
  try {
    process.env.CLAB_GROUP_MAX_FANOUT='2';
    registry.get=id=> {
      const agent=getAgent(id);
      return id==='qoder' ? {...agent,status:{...agent.status,availability:'needs-auth'}} : agent;
    };
    const limited=await send('请各自提交一份完整方案');
    assert.deepEqual(limited.agents,['pi','opencode']);
  } finally {
    registry.get=getAgent;
    if (fanout==null) delete process.env.CLAB_GROUP_MAX_FANOUT;
    else process.env.CLAB_GROUP_MAX_FANOUT=fanout;
  }
  console.log('PASS three-member discussion, task planning, continuation, contribution progress and independent alternatives');

  for (const [text,kind] of [['请调研最近两年的论文，写一篇有正反证据的综述。','review-writing'],['写一篇研究评论','perspective'],
    ['根据以下访谈写一篇研究论文','paper'],['探讨科学问题，比较竞争性解释','question']]) {
    assert.equal(decideGroup(text).writing,kind);
    const r=await send(text);
    assert.ok(calls[0].prompt.includes('本次只负责 r0'));
    assert.ok(calls[3].prompt.includes('前置任务 r0'));
    // With no independent reviewer the coordinator can also take an automatic role.
    assert.deepEqual(new Set(r.agents.slice(0,4)),new Set(agents));
    for (let i=0;i<4;i++) assert.ok(calls[i].prompt.includes('本次只负责 r'+i));
    assert.equal(r.agents[4],'qoder');
    assert.equal(r.done.pendingHumanReview,true);
    assert.equal(r.done.teamCompleted,false);
    assert.ok(r.progress.some(e=>e.status==='pending'));
  }
  const reassigned = make();
  const templates = 'team-blueprints/'+reassigned;
  const choosePi = { coordinator:'pi', expectedCoordinator:'qoder', expectedAgent:'pi' };
  const preview = JSON.parse(await post(templates,{action:'preview-coordinator', ...choosePi}));
  assert.equal(preview.coordinator,'qoder');
  assert.equal(preview.previewCoordinator,'pi');
  assert.deepEqual(preview.options.map(a=>a.id),agents);
  assert.ok(!db.getSession(reassigned).group_reply_owner);
  const roles = ['qoder','opencode','pi','opencode'];
  await post(templates,{action:'apply',version:'question', ...choosePi,picks:roles});
  assert.equal(db.getSession(reassigned).group_reply_owner,'pi');
  const execution=await send('探讨科学问题，比较竞争性解释',reassigned,{expectedReplyOwner:'pi'});
  assert.deepEqual(execution.agents,[...roles,'pi']);
  assert.equal(execution.done.pendingHumanReview,true);
  assert.match(calls[2].prompt,/本次只负责 r2/);
  console.log('PASS three-member coordinator preview, explicit roles, Pi execution and summary');
  const pair=make(['qoder','pi']);
  const pairRoles=['qoder','pi','qoder','pi'];
  await post('team-blueprints/'+pair,{action:'apply',version:'question',picks:pairRoles});
  const dual=await send('探讨科学问题，比较竞争性解释',pair);
  assert.deepEqual(dual.agents,[...pairRoles,'qoder']);
  assert.equal(dual.done.pendingHumanReview,true);
  assert.equal(dual.done.teamCompleted,false);
  const strict=await send('继续分工',pair,{orchestration:'supervisor'});
  assert.deepEqual(strict.agents,[]);
  assert.match(strict.data,/缺少独立只读/);
  console.log('PASS two-member shared execution, human draft and strict review preflight');
  const bound=make();
  await post('team-blueprints/'+bound,{action:'apply',version:'review-writing'});
  db.updateSession(bound,{orchestration:'leader',group_reply_owner:'qoder'});
  const oneOff=await send('@Pi @OpenCode 请分工写一篇综述',bound,{
    orchestration:'leader',expectedReplyOwner:'qoder',replyModels:{pi:piModel,opencode:openCodeModel},
  });
  assert.deepEqual(oneOff.agents.sort(),['opencode','pi']);
  assert.deepEqual(modelsUsed(),{pi:piModel,opencode:openCodeModel});
  assert.equal(oneOff.progress.length,0);
  assert.equal(db.getSession(bound).orchestration,'leader');
  assert.equal(db.getSession(bound).group_reply_owner,'qoder');
  assert.deepEqual(JSON.parse(db.getSession(bound).agent_ids),agents);
  const restored=await send('请将材料整合成一篇清晰的文章',bound,{orchestration:'leader'});
  assert.ok(restored.progress.some(p=>p.mode==='综述撰写'));
  assert.equal(restored.agents.at(-1),'qoder');
  console.log('PASS one-off recipients skip the saved workflow, next turn uses the original team and coordinator');
  const boundRun=await send('请将材料整合成一篇清晰的文章',bound);
  assert.ok(boundRun.progress.some(p=>p.mode==='综述撰写'));
  const required=await send('继续写作',bound,{orchestration:'supervisor'});
  assert.equal(calls.length,0);
  assert.equal(required.done.teamCompleted,false);
  assert.match(required.data,/缺少独立只读/);
  assert.deepEqual((await send('你们好',bound)).agents,['qoder']);
  console.log('PASS four automatic presets, applied template, human draft state, strict review preflight before any call');

  const llm=make(['codex','pi','opencode']);
  const ambiguous='请仔细考虑如下情境，看看这个思路究竟还有没有出路。';
  const inferred=await send(ambiguous,llm,{permissionMode:'bypassPermissions'});
  assert.ok(calls[0].isolatedReview && calls[0].permissionMode==='plan');
  assert.ok(calls.slice(1).some(c=>c.agent==='codex'));
  assert.ok(calls.slice(1).every(c=>!c.isolatedReview && c.permissionMode==='bypassPermissions'));
  assert.ok(inferred.progress.some(e=>e.mode==='自由讨论'));
  assert.doesNotMatch(inferred.data,/"mode":"discussion"/);
  semantic='{"mode":"solo","agent":"pi"}';
  assert.deepEqual((await send(ambiguous,llm)).agents,['codex','pi']);
  semantic='{"mode":"solo","agent":"outsider"}';
  assert.deepEqual((await send(ambiguous,llm)).agents,['codex','codex']);
  assert.deepEqual((await send('请帮我润色这句话',llm)).agents,['pi']);
  const review=await send('请独立评审这篇论文\n原文：演示材料',llm);
  assert.ok(review.progress.length>=6 && calls.every(c=>c.isolatedReview));
  assert.ok(calls.every(c=>!c.prompt.includes('这个思路究竟')));
  console.log('PASS isolated semantic decision, scope enforcement, skill-based selection and independent review without history');
  if (process.argv.includes('--ui')) {
    const {chromium}=await import('playwright-core');
    const {resolveChromePath}=await import('./lib/chrome.mjs');
    const browser=await chromium.launch({executablePath:resolveChromePath()});
    try {
      const page=await browser.newPage({extraHTTPHeaders:headers,viewport:{width:1240,height:820},serviceWorkers:'block'});
      page.setDefaultTimeout(12000);
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',r=>r.request().url().startsWith(local+'/') ? r.continue() : r.abort());
      await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/,r=>r.fulfill({json:{models:[]}}));
      for (const [agent,modelId,name] of [['pi',piModel,'DeepSeek Flash'],['opencode',openCodeModel,'MiniMax M3.1 Flash']]) {
        await page.route('**/api/agents/'+agent+'/models',r=>r.fulfill({json:{selectable:true,models:[{modelId,name}]}}));
      }
      const id=make();
      await page.goto(local+'/chat/'+id);
      const sender=page.locator('t-chat-sender textarea');
      const target=page.locator('[data-group-model-trigger]');
      const progress=page.locator('[data-group-progress]');
      const submit=async text=>{
        calls.length=0;
        await sender.fill(text);
        await page.locator('[data-send-ready]').waitFor();
        const sent=page.waitForResponse(r=>r.url().endsWith('/api/group-chat'));
        await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
        const response=await sent;
        assert.equal(response.status(),200);
        await response.finished();
      };
      await sender.waitFor();
      assert.equal(await target.count(),0);
      await submit('RAG 是不是已经过时了？大家怎么看？');
      await progress.waitFor({state:'detached'});
      assert.equal(await page.locator('[data-blackboard-bar],.tc-round-board').count(),0);
      assert.ok(calls.some(c=>c.prompt.includes('具体依据')));
      await page.setViewportSize({width:390,height:780});
      await submit('请调研近期论文，写一篇关于 RAG 的综述');
      await page.locator('[data-group-progress][data-progress-status="pending"]').waitFor();
      assert.match(await progress.innerText(),/综述撰写/);
      assert.ok(await progress.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      await submit('这次不用分工，直接回答就好');
      assert.deepEqual(calls.map(c=>c.agent),['qoder']);
      await progress.waitFor({state:'hidden'});
      const picker=page.locator('[data-composer-mentions]');
      const modelButton=name=>picker.getByRole('button',{name:'选择 '+name+' 的模型',exact:true});
      const chooseModel=async (member,model)=>{
        await modelButton(member).click();
        await picker.getByRole('button',{name:model,exact:true}).click();
        await picker.waitFor({state:'hidden'});
      };
      await sender.fill('@Pi @');
      await picker.getByRole('option',{name:'OpenCode'}).click();
      assert.equal(await sender.inputValue(),'@Pi @OpenCode ');
      await sender.fill('@Pi @OpenCode @');
      await chooseModel('Pi','DeepSeek Flash');
      assert.equal(await sender.inputValue(),'@Pi @OpenCode ');
      await sender.fill('@Pi @OpenCode @');
      await chooseModel('OpenCode','MiniMax M3.1 Flash');
      await sender.fill('@Pi @OpenCode @');
      await chooseModel('Pi','默认模型');
      await sender.fill('@Pi @OpenCode @');
      assert.doesNotMatch(await modelButton('Pi').innerText(),/DeepSeek Flash/);
      assert.equal(await modelButton('OpenCode').innerText(),'MiniMax M3.1 Flash');
      await chooseModel('Pi','DeepSeek Flash');
      await sender.fill('@Pi @');
      assert.equal(await modelButton('Pi').innerText(),'DeepSeek Flash');
      assert.equal(await modelButton('OpenCode').innerText(),'模型');
      assert.ok(await picker.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      await chooseModel('OpenCode','MiniMax M3.1 Flash');
      await sender.fill((await sender.inputValue())+'请分别给出一条建议');
      assert.equal(await sender.inputValue(),'@Pi @OpenCode 请分别给出一条建议');
      await submit(await sender.inputValue());
      assert.deepEqual(calls.map(c=>c.agent).sort(),['opencode','pi']);
      assert.deepEqual(modelsUsed(),{pi:piModel,opencode:openCodeModel});
      assert.equal(await sender.inputValue(),'');
      await submit('@Pi @OpenCode 再次回答');
      assert.deepEqual(modelsUsed(),defaults);
      console.log('PASS per-member models from multi-select through execution, individual removal, default and send reset');
      await page.setViewportSize({width:1240,height:820});
      // Exercise the pencil against the real group route, including two replies to one prompt.
      const beforeEdit = db.getMessagesBySession(id);
      const lastPrompt = beforeEdit.findLast(m => m.role === 'user');
      const prior = beforeEdit.slice(0, beforeEdit.indexOf(lastPrompt));
      const bubble = page.locator('[data-message-id="' + lastPrompt.id + '"] .tc-bubble-user');
      const pencil = page.locator('[data-user-action="edit"]');
      const editLast = async () => {
        await bubble.hover();
        assert.equal(await pencil.count(), 1);
        await pencil.click();
        await page.locator('[data-turn-edit]').waitFor();
      };
      await sender.fill('未发送的草稿');
      await editLast();
      assert.equal(await sender.inputValue(), lastPrompt.content);
      await sender.fill('取消本次编辑');
      await page.locator('[data-cancel-edit]').click();
      assert.equal(await sender.inputValue(), '未发送的草稿');
      assert.equal(await bubble.innerText(), lastPrompt.content);
      const replace = async text => {
        await editLast();
        await sender.fill(text);
        calls.length = 0;
        await page.locator('[data-send-ready]').waitFor();
        await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
        const sent = page.waitForResponse(r => r.url().endsWith('/api/group-chat'));
        await page.locator('[data-confirm-edit]').click();
        const response = await sent;
        assert.equal(response.status(), 200, response.ok() ? '' : await response.text());
        await response.finished();
        await page.locator('[data-turn-edit]').waitFor({state:'detached'});
        await page.waitForFunction(({id,text}) => document.getElementById('msg-'+id)?.querySelector('.tc-bubble-user')?.innerText === text,
          {id:lastPrompt.id,text});
        assert.equal(await sender.inputValue(), '未发送的草稿');
        assert.deepEqual(calls.map(c => c.agent), ['pi']);
        assert.ok(!calls[0].prompt.includes(lastPrompt.content));
        const stored = db.getMessagesBySession(id);
        assert.deepEqual(stored.slice(0, prior.length), prior);
        assert.equal(stored[prior.length].id, lastPrompt.id);
        assert.equal(stored[prior.length].content, text);
        assert.equal(stored.length, prior.length + 2);
        assert.equal(await page.getByText(lastPrompt.content, {exact:true}).and(page.locator('.tc-bubble-user')).count(), 0);
        assert.equal(await page.getByText(text, {exact:true}).and(page.locator('.tc-bubble-user')).count(), 1);
        return response.request().postDataJSON();
      };
      const revised = '@Pi 只核对修改后的内容';
      const request = await replace(revised);
      const stale = await fetch(local+'/api/group-chat', {method:'POST',headers:{...headers,'Content-Type':'application/json'},
        body:JSON.stringify(request)});
      assert.equal(stale.status, 409);
      assert.equal(calls.length, 1);
      await replace(revised);
      await page.reload();
      await bubble.waitFor();
      assert.equal(await bubble.innerText(), revised);
      assert.equal(await page.getByText(revised, {exact:true}).and(page.locator('.tc-bubble-user')).count(), 1);
      await sender.fill('');
      console.log('PASS group edit replaces the original bubble and replies, rejects stale edits and survives reload');
      await page.locator('button[data-group-mention-avatar="pi"]').last().click({button:'right'});
      await page.getByRole('menuitem',{name:'@ Pi',exact:true}).click();
      assert.equal(await sender.inputValue(),'@Pi ');
      await submit((await sender.inputValue())+'再核对一下');
      assert.deepEqual(calls.map(c=>c.agent),['pi']);
      await submit('这次不用分工，直接回答就好');
      assert.deepEqual(calls.map(c=>c.agent),['qoder']);
      console.log('PASS avatar mention reaches one member and next turn resumes group coordination');
      const settings = page.locator('[data-group-settings]');
      const member = agent => settings.locator('[data-settings-member="' + agent + '"]');
      const remove = async agent => {
        await member(agent).locator('[data-settings-remove-member]').click();
        await member(agent).waitFor({state:'detached'});
        assert.ok(!JSON.parse(db.getSession(id).agent_ids).includes(agent));
      };
      const openSettings = async () => {
        await sender.waitFor();
        if (!await settings.isVisible()) await page.locator('[data-right-panel-toggle]').click();
        await member('pi').waitFor();
      };
      const settingsButton = page.locator('.group-chat-row').getByRole('button', {name:'群聊设置',exact:true});
      const memberCount = settings.getByRole('region', {name:'群聊成员'}).getByRole('heading');
      await settingsButton.click();
      await member('pi').waitFor();
      assert.ok(await settings.locator('[data-settings-invite-toggle]').isVisible());
      await remove('pi');
      assert.match(await memberCount.innerText(), /群聊成员\s*2/);
      await settings.locator('[data-settings-invite-toggle]').click();
      await settings.locator('[data-settings-invite-item="pi"] button').click();
      await member('pi').waitFor();
      assert.match(await memberCount.innerText(), /群聊成员\s*3/);
      await page.reload();
      await settingsButton.click();
      await openSettings();
      assert.deepEqual(JSON.parse(db.getSession(id).agent_ids), ['qoder','opencode','pi']);
      await remove('opencode');
      await remove('pi');
      assert.ok(await member('qoder').locator('button[data-settings-remove-member]').isDisabled());
      assert.deepEqual(JSON.parse(db.getSession(id).agent_ids), ['qoder']);
      console.log('PASS group settings remove, invite, reload and last-member protection');
      assert.deepEqual(errors,[]);
      console.log('PASS real composer-to-SSE discussion, named contributions, narrow draft and return to single reply');
    } finally { await browser.close(); }
  }
} finally { await close(); }
