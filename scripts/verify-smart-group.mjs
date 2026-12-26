// Full group route with a temporary host, scripted model responses and no external calls.
import assert from 'node:assert/strict';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { decideGroup } from '../shared/smart-group.ts';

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
  assert.ok(!calls.some(c=>c.prompt.includes('明确采纳哪一方')));
  const group=make();
  const team=await send('实现一个搜索功能，写测试并逐项验证',group);
  assert.deepEqual(team.agents,['qoder','pi','opencode','qoder']);
  assert.ok(team.progress.some(p=>p.status==='waiting'));
  assert.equal(team.progress.filter(p=>p.status==='done').length,4);
  assert.equal(team.done.teamCompleted,true);
  assert.ok((await send('继续刚才的工作',group)).agents.length>=3);
  assert.deepEqual((await send('请各自提交一份完整方案')).agents,agents);
  console.log('PASS three-member discussion, task planning, continuation, contribution progress and independent alternatives');

  for (const [text,kind] of [['请调研最近两年的论文，写一篇有正反证据的综述。','review-writing'],['写一篇研究评论','perspective'],
    ['根据以下访谈写一篇研究论文','paper'],['探讨科学问题，比较竞争性解释','question']]) {
    assert.equal(decideGroup(text).writing,kind);
    const r=await send(text);
    assert.ok(calls[0].prompt.includes('本次只负责 r0'));
    assert.ok(calls[3].prompt.includes('前置任务 r0'));
    // Matching a specialist may outrank rotation. Both workers participate
    // and each stage still receives the whole upstream chain in order.
    assert.deepEqual(new Set(r.agents.slice(0,4)),new Set(['pi','opencode']));
    for (let i=0;i<4;i++) assert.ok(calls[i].prompt.includes('本次只负责 r'+i));
    assert.equal(r.agents[4],'qoder');
    assert.equal(r.done.pendingHumanReview,true);
    assert.equal(r.done.teamCompleted,false);
    assert.ok(r.progress.some(e=>e.status==='pending'));
  }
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
  const inferred=await send(ambiguous,llm);
  assert.ok(calls[0].isolatedReview && calls[0].permissionMode==='plan');
  assert.ok(calls.slice(1).filter(c=>c.agent==='codex').every(c=>c.isolatedReview && c.permissionMode==='plan'));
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
      assert.equal((await target.innerText()).trim(), '智能协作');
      await submit('RAG 是不是已经过时了？大家怎么看？');
      await page.locator('[data-group-progress][data-progress-status="done"]').waitFor();
      assert.match(await progress.innerText(),/自由讨论/);
      await progress.locator('button[aria-expanded]').click();
      for(const who of ['Qoder','Pi','OpenCode']) assert.ok((await progress.innerText()).includes(who));
      assert.match(await progress.innerText(),/具体依据/);
      await page.setViewportSize({width:390,height:780});
      await submit('请调研近期论文，写一篇关于 RAG 的综述');
      await page.locator('[data-group-progress][data-progress-status="pending"]').waitFor();
      assert.match(await progress.innerText(),/综述撰写/);
      assert.ok(await progress.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      await submit('这次不用分工，直接回答就好');
      assert.deepEqual(calls.map(c=>c.agent),['qoder']);
      await progress.waitFor({state:'hidden'});
      await sender.fill('@Pi 请分别给出一条建议');
      await target.click();
      const picker=page.locator('[data-group-model-menu]');
      const toggle=name=>picker.getByRole('button',{name,exact:true});
      assert.equal(await toggle('Pi').getAttribute('aria-pressed'),'true');
      await toggle('OpenCode').click();
      await toggle('Qoder').click();
      assert.equal((await target.innerText()).trim(),'Pi、OpenCode 等 3 人');
      await toggle('Qoder').click();
      const modelButton=name=>toggle('选择 '+name+' 的模型');
      await modelButton('Pi').click();
      await toggle('DeepSeek Flash').click();
      await modelButton('OpenCode').click();
      await toggle('MiniMax M3.1 Flash').click();
      await modelButton('Pi').click();
      await toggle('默认模型').click();
      assert.equal(await modelButton('Pi').innerText(),'默认');
      assert.equal(await modelButton('OpenCode').innerText(),'MiniMax M3.1 Flash');
      await modelButton('Pi').click();
      await toggle('DeepSeek Flash').click();
      await toggle('OpenCode').click();
      assert.match(await target.innerText(),/DeepSeek Flash/);
      await toggle('OpenCode').click();
      assert.equal(await modelButton('OpenCode').innerText(),'默认');
      await modelButton('OpenCode').click();
      await toggle('MiniMax M3.1 Flash').click();
      assert.equal(await modelButton('Pi').innerText(),'DeepSeek Flash');
      assert.ok(await picker.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      await toggle('完成').click();
      assert.equal(await sender.inputValue(),'@Pi @OpenCode 请分别给出一条建议');
      await submit(await sender.inputValue());
      assert.deepEqual(calls.map(c=>c.agent).sort(),['opencode','pi']);
      assert.deepEqual(modelsUsed(),{pi:piModel,opencode:openCodeModel});
      assert.equal((await target.innerText()).trim(),'智能协作');
      await submit('@Pi @OpenCode 再次回答');
      assert.deepEqual(modelsUsed(),defaults);
      console.log('PASS per-member models from multi-select through execution, individual removal, default and send reset');
      console.log('PASS typed and menu recipients share one selection, only selected members called');
      await page.setViewportSize({width:1240,height:820});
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
      await openSettings();
      await remove('pi');
      await settings.locator('[data-settings-invite-toggle]').click();
      await settings.locator('[data-settings-invite-item="pi"] button').click();
      await member('pi').waitFor();
      await page.reload();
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
