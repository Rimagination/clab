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
    {kind:'direct'},{orchestration:'review'},{orchestration:'research',groupModels:{codex:'gpt-5.4'}},{orchestration:'ai-cross'}]) {
    const id=crypto.randomUUID();
    const res=await fetch(local+'/api/sessions',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({id,kind:'group',agentIds:agents,groupModels,...invalid})});
    assert.equal(res.status,400);
    assert.ok(!db.getSession(id));
  }
  console.log('PASS first turn uses both chosen models and invalid defaults do not create a group');
  {
    const research = {orchestration:'research',permissionMode:'plan'};
    const {session:{id}} = JSON.parse(await post('sessions',{kind:'group',...research,
      agentIds:['antigravity','gemini','codex'],groupReplyOwner:'codex',
      groupModels:{codex:{model:'gpt-5.4',reasoningEffort:'high'},gemini:'gemini-2.5-pro'}}));
    const stream = registry.stream;
    const study = async (room = id, lead = 'codex', permissionMode = 'plan') => {
      const replies = [
        {assignments:[{agentId:'gemini',subtask:'查阅原始材料',acceptance:'核对原文'}]},
        {sources:[{title:'Fixture',url:'https://fixture.invalid/doc',excerpt:'Original text.',finding:'Scope limited.'}]},
        {assessment:'证据已核对',nextStep:'建议比对不同年份的原始记录，确认这个范围是否稳定。',followUp:''}, '【报告正文】\n记录支持有限范围 [[S1]]。', {issues:[]},
      ];
      registry.stream = async function* (agent,ctx) {
        calls.push({agent,...ctx});
        const item = replies.shift();
        yield {type:'init',sessionId:ctx.sessionId,model:ctx.model,resumeToken:ctx.resumeToken || agent+'-research-'+calls.length};
        yield {type:'text',content:typeof item==='string' ? item : JSON.stringify(item)};
        yield {type:'done',tokens:12};
      };
      try {
        const r = await send('核对一项材料并总结证据',room,{...research,permissionMode,requireExistingSession:true});
        const delivery = db.getMessagesBySession(room).at(-1);
        assert.match(delivery.id,/^research-summary-/);
        assert.doesNotMatch(delivery.content,/记录支持有限范围。/);
        assert.ok(db.getMessagesBySession(room).some(m=>m.content.includes('记录支持有限范围')));
        assert.match(delivery.content,/建议比对不同年份的原始记录，确认这个范围是否稳定。$/);
        assert.ok(r.events.some(e=>e.type==='group_note' && e.messageId===delivery.id && e.text===delivery.content));
        assert.deepEqual(r.agents,[lead,'gemini',lead,lead,lead]);
        assert.equal(db.default.prepare('SELECT count(*) n FROM child_tracks WHERE session=?').get(room).n,0);
        const [plan,search,review,writer,check] = calls;
        assert.ok(!check.groupMember && !check.resumeToken, 'the final evidence check is fresh');
        assert.match(writer.prompt,/Original text/);
        if (lead==='codex') {
          assert.ok(plan.groupMember && review.groupMember && writer.groupMember);
          assert.equal(review.resumeToken,'codex-research-1');
          assert.equal(writer.resumeToken,review.resumeToken);
          assert.notEqual(search.resumeToken,review.resumeToken);
          assert.equal(db.default.prepare("SELECT token FROM group_member_sessions WHERE session_id=? AND agent_id='codex'").get(room)?.token,
            writer.resumeToken, 'removing the draft badge leaves the original native thread intact');
        }
        if (permissionMode !== 'plan') assert.ok(!plan.resumeToken, 'permission changes reset the native thread');
        assert.ok(calls.every(c=>c.permissionMode===permissionMode));
        assert.ok(calls.filter(c=>c.agent==='codex').every(c=>c.model==='gpt-5.4' && c.reasoningEffort==='high'));
      } finally { registry.stream = stream; }
    };
    await study();
    assert.equal(modelsUsed().gemini,'gemini-2.5-pro');
    const {session:{id:branch}}=JSON.parse(await post('sessions',{kind:'group',...research,
      agentIds:['codex','gemini'],groupReplyOwner:'codex'}));
    const messages = [
      {action:'investigate',assignments:[{agentId:'gemini',subtask:'找反证',independent:true}]},
      {sources:[{url:'https://fixture.invalid/original',title:'实测',locator:'表 1',excerpt:'甲站为 4 吨。',finding:'观测值'}]},
      {action:'report'},
      '【报告正文】\\n甲站为 4 吨 [[S1.1]]。',
      {issues:[]},
      {action:'inspect',reusePrevious:true},
      {action:'revise',corrections:[{ref:'S1.1',excerpt:'甲站更正为 2 吨。',finding:'勘误值'}]},
      {issues:[{block:1,quote:'甲站为 4 吨',replacement:'甲站为 2 吨',reason:'项目组勘误'}],revisionSummary:'甲站修订为 2 吨。'},
      {issues:[]},
    ];
    registry.stream=async function* (agent,ctx) {
      calls.push({agent,...ctx});
      const item=messages.shift();
      yield {type:'init',sessionId:ctx.sessionId,model:ctx.model,resumeToken:agent+'-research-branch'};
      yield {type:'text',content:typeof item==='string'?item:JSON.stringify(item)};
      yield {type:'done',tokens:5};
    };
    try {
      await send('核对甲站的年数据',branch,research);
      assert.equal(calls.length,5);
      assert.ok(!calls[1].groupMember && !calls[1].resumeToken && calls[1].sessionId!==branch);
      await send('甲站更正为 2 吨。请核对原报告',branch,research);
      assert.match(calls[0].prompt,/前次研究索引/);
      assert.match(calls[1].prompt,/前次报告/);
      assert.equal(messages.length,0);
      const history=db.getMessagesBySession(branch);
      assert.ok(history.some(m=>m.content.includes('甲站为 4 吨')));
      assert.ok(history.some(m=>m.content.includes('甲站为 2 吨')));
      assert.equal(history.at(-1).content,'甲站修订为 2 吨。');
      assert.equal(db.default.prepare('SELECT count(*) n FROM child_tracks WHERE session=?').get(branch).n,0);
      console.log('PASS model-directed isolated research and in-chat correction preserve both studies');
    } finally {registry.stream=stream;}
    await study();
    const profile = {models:{codex:'gpt-5.3-codex',gemini:'gemini-profile'},
      roles:{plan:'codex',search:'gemini',review:'codex',report:'codex'}};
    db.default.prepare('INSERT INTO research_teams(session_id,profile) VALUES (?,?)').run(id,JSON.stringify(profile));
    await post('team-blueprints/'+id+'/models',{agent:'gemini',model:'',expected:'gemini-2.5-pro'});
    await study();
    assert.equal(modelsUsed().gemini,'gemini-profile');
    assert.equal(calls[0].resumeToken,'codex-research-1');
    assert.match(calls[0].prompt,/建议比对不同年份/);
    assert.doesNotMatch(calls[0].prompt,/记录支持有限范围/);
    assert.match(calls[0].groupMember.fullPrompt,/记录支持有限范围/);
    assert.doesNotMatch(calls[2].prompt,/recent-group-history/);
    const priorReport=db.getMessagesBySession(id).find(row=>row.content.includes('记录支持有限范围'));
    db.updateMessage(priorReport.id,{content:'实质性更正。',blocks:null});
    assert.equal(db.default.prepare('SELECT count(*) n FROM group_member_sessions WHERE session_id=?').get(id).n,0);
    await send('@Codex 解释一下',id,{...research,replyEfforts:{codex:'low'}});
    assert.deepEqual(usedEfforts(),{codex:'low'});
    assert.deepEqual(modelsUsed(),{codex:'gpt-5.4'});
    assert.equal(db.getSession(id).orchestration,'research');
    const queued = await fetch(local+'/api/sessions/'+id+'/followups',{method:'POST',
      headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({action:'add',id:crypto.randomUUID(),message:'下一项'})});
    assert.equal(queued.status,409);
    console.log('PASS research coordinator, per-member models, effort, profile fallback, read-only filtering and separate queue');
    const {session:{id:room}} = JSON.parse(await post('sessions',{kind:'group',orchestration:'research',
      agentIds:['antigravity','gemini'],groupReplyOwner:'antigravity'}));
    await study(room,'antigravity','default');
    for (const permissionMode of ['acceptEdits','bypassPermissions']) {
      const saved = await fetch(local+'/api/sessions/'+room,{method:'PATCH',
        headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({permissionMode})});
      assert.equal(saved.status,200);
      await study(room,'antigravity',permissionMode);
    }
    const stale = await fetch(local+'/api/group-chat',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({sessionId:room,...research,message:'过期窗口的研究',requireExistingSession:true})});
    assert.equal(stale.status,409);
    console.log('PASS research uses group permissions for Antigravity planning, evidence, review and report; stale permission rejected');
  }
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
      // A failed search can be resumed from the same research task after switching models.
      const {startResearchQueue,stopResearchQueue,researchQueueState}=await import('../server/research-queue.ts');
      const room=make(['antigravity','codex']);
      db.updateSession(room,{orchestration:'research',permission_mode:'plan'});
      const originalStream=registry.stream;
      const attempts=[];
      const release=Promise.withResolvers();
      registry.stream=async function*(agent,ctx) {
        attempts.push([agent,ctx.model,ctx.permissionMode]);
        if (attempts.length===1) {
          await release.promise;
          yield {type:'error',message:'fixture model unavailable'};
          return;
        }
        yield {type:'text',content:'{"sources":[],"gaps":"无可引用原文"}'};
        yield {type:'done'};
      };
      startResearchQueue(Number(new URL(local).port),headers['x-clab-token']);
      try {
        await page.route('**/api/agents/codex/models',r=>r.fulfill({json:{selectable:true,models:[
          {modelId:'gpt-5.4',name:'GPT-5.4'},{modelId:'gpt-5.3-codex',name:'GPT-5.3 Codex'}]}}));
        await page.goto(local+'/chat/'+room);
        await page.locator('[data-permission-gap]').getByText(/Antigravity/).waitFor();
        const selectPermission = async label => {
          await page.locator('[data-permission-mode-select] .clab-chip-select').click();
          const saved = page.waitForResponse(r=>r.url().endsWith('/api/sessions/'+room) && r.request().method()==='PATCH');
          await page.locator('.permission-select-popup:visible').getByText(label,{exact:true}).click();
          assert.equal((await saved).status(),200);
        };
        await selectPermission('默认模式');
        await page.locator('[data-permission-gap]').waitFor({state:'hidden'});
        assert.equal(db.getSession(room).permission_mode,'default');
        assert.equal(db.getSession(room).orchestration,'research');
        await selectPermission('只读');
        await page.locator('[data-permission-gap]').getByText(/Antigravity/).waitFor();
        await page.locator('[data-coordinator-picker]').click();
        await page.locator('[data-coordinator-options]').getByRole('button',{name:'Codex',exact:true}).click();
        const choose=async model=>{
          await page.locator('[data-coordinator-model="codex"]').click();
          const saved=page.waitForResponse(r=>r.url().endsWith('/'+room+'/models') && r.request().method()==='POST');
          await page.locator('[data-model-popup] [data-model-id="'+model+'"]').click();
          assert.equal((await (await saved).json()).defaults.codex,model);
        };
        await choose('gpt-5.4');
        await sender.fill('请调查材料的适用范围');
        await sender.press('Enter');
        await page.locator('t-chat-sender .tc-chat-task-action').waitFor();
        const task=page.locator('[data-research-task]');
        await task.waitFor();
        await sender.fill('下一项研究');
        const queued=page.waitForResponse(r=>r.url().endsWith('/'+room+'/follow-up'));
        await sender.press('Enter');
        assert.equal((await queued).status(),201);
        await task.locator('[data-research-activity] > summary').click();
        await task.getByText('下一项研究',{exact:true}).waitFor();
        assert.equal(await sender.inputValue(),'');
        await task.getByRole('button',{name:'移除待办研究任务'}).click();
        await task.getByText('下一项研究',{exact:true}).waitFor({state:'detached'});
        assert.equal(researchQueueState(room).items.length,0);
        release.resolve();
        const resume=task.getByRole('button',{name:'继续研究'});
        await resume.waitFor();
        const outcome=page.locator('[data-message-id^="research-summary-"]');
        await outcome.getByText(/未完成该方向的检索|还没取得可引用/).waitFor();
        assert.equal(await page.locator('[data-blackboard-bar],.tc-round-board,.tc-round-actions,[data-group-progress]').count(),0);
        assert.equal(await page.locator('[data-message-id]').last().getAttribute('data-message-id'),await outcome.getAttribute('data-message-id'));
        await choose('gpt-5.3-codex');
        await selectPermission('完全访问');
        const resumed=page.waitForResponse(r=>r.url().endsWith('/continue') && r.request().method()==='POST');
        await sender.fill('继续研究');
        await sender.press('Enter');
        assert.equal((await resumed).status(),202);
        for(let i=0;i<100 && researchQueueState(room).active;i++) await new Promise(resolve=>setTimeout(resolve,50));
        assert.equal(researchQueueState(room).active,false);
        assert.deepEqual(attempts[0],['codex','gpt-5.4','plan']);
        assert.ok(attempts.length>1 && attempts.slice(1).every(([, ,p])=>p==='bypassPermissions'));
        assert.ok(attempts.some(([a,m,p])=>a==='codex' && m==='gpt-5.3-codex' && p==='bypassPermissions'));
        assert.equal(db.getMessagesBySession(room).filter(m=>m.role==='user').length,1);
        console.log('PASS research permission switch, capability warning, failure, model switch and continuation with updated permissions');

        // Older interrupted reports have no persisted closing message.
        const legacy=make(['codex']);
        const goal='调查样本可以代表哪些地区？';
        const id='legacy-research';
        db.updateSession(legacy,{orchestration:'research',permission_mode:'plan'});
        db.createMessage({id,session_id:legacy,role:'user',content:goal,author_agent_id:null,model:null,
          created_at:new Date().toISOString(),tool_calls:null});
        db.default.prepare("INSERT INTO research_tasks(id,session_id,goal,status,progress) VALUES (?,?,?,'partial',?)")
          .run(id,legacy,goal,JSON.stringify({
            plan:[],lanes:[{agentId:'codex',scope:'核对样本',failed:false,followUp:false,evidence:{gaps:'',sources:[
              {title:'样本登记表',url:'https://fixture.invalid/doc',excerpt:'A',finding:'记录只涉及甲地。',locator:''}]}}],
            review:{through:1,assessment:'目前的样本都来自甲地，不能直接推广到全省。',followUp:'比对各地的抽样框和覆盖率；再看人口结构。',reason:''},
            reportDraft:{through:1,body:'旧稿',issue:'局部修订已保存，下一轮可直接复核。',candidate:{body:'未审内容',blocks:[1,2,3,4,5]}},
          }));
        await page.goto(local+'/chat/'+legacy);
        const closing=page.locator('[data-message-id="research-summary-legacy-research"]');
        await closing.waitFor({timeout:10000});
        assert.match(await closing.innerText(),/目前的样本都来自甲地[\s\S]*5 个段落[\s\S]*比对各地的抽样框和覆盖率。[\s\S]*调用上限。$/);
        assert.doesNotMatch(await closing.innerText(),/未审内容|标记任务已解决|归档到记忆/);
        assert.equal(db.getMessagesBySession(legacy).length,1);
        if(process.env.CLAB_CLOSING_SCREENSHOT) await closing.screenshot({path:process.env.CLAB_CLOSING_SCREENSHOT,animations:'disabled'});
        console.log('PASS legacy research ends with evidence, next step and actual limit without rewriting history');
      } finally {
        release.resolve();
        await stopResearchQueue();
        registry.stream=originalStream;
      }
      assert.deepEqual(errors,[]);
      console.log('PASS real composer-to-SSE discussion, named contributions, narrow draft and return to single reply');
    } finally { await browser.close(); }
  }
} finally { await close(); }
