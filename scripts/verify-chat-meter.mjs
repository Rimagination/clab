import './lib/temp-data-dir.ts';
import { closeTestDatabases } from './lib/close-test-databases.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { openAiTextPrice } from '../server/openai-token-price.ts';

import { requestWindow } from '../shared/chat-meter.ts';

assert.equal(requestWindow(-1,200000),undefined);
assert.deepEqual(requestWindow(12345,null),{ kind: 'request', used: 12345, size: undefined });
const api = 'https://api.openai.com/v1/chat/completions';
assert.equal(openAiTextPrice(api,'gpt-6.1-terra',272000,100000,2000).estimateUsd, .187);
assert.equal(openAiTextPrice(api,'gpt-6.1-terra',300000,100000,2000).estimateUsd, .425);
assert.equal(openAiTextPrice(api,'gpt-5.4',20,null,8).estimateUsd,undefined);
assert.equal(openAiTextPrice(api,'gpt-5.4',20,0,8,'priority').estimateUsd,undefined);
assert.equal(openAiTextPrice('https://proxy.example/v1','gpt-5.4',20,0,8),undefined);

process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { app } = await import('../server/index.ts');
const { startTurnUsage, finishTurnUsage } = await import('../server/turn-records.ts');
const assistant = (await import('../server/assistant-session.ts')).ensureAssistantSession().id;
const date = new Date().toISOString();
const group = 'meter-group', direct = 'meter-direct';
const ids = ['codex','antigravity'];
const agents = registry.list().filter(a=>ids.includes(a.id)).map(a=>({...a,status:{...a.status,availability:'ready'}}));
registry.list=()=>agents;
registry.prewarm=()=>{};
registry.probeAll=async()=>agents;
registry.needsProbe=()=>false;
db.updateSession(assistant,{agent_id:'codex',model:'gpt-5.4'});
for (const id of [group,direct]){
  db.createSession({id,kind:id===group?'group':'direct',title:'模型评估', agent_id:id===group?null:'codex',
    agent_ids:id===group?JSON.stringify(ids):null,orchestration:id===group?'dispatch':null,
    model:id===group?'':'gpt-5.4',permission_mode:'default',cwd:process.env.CLAB_DATA_DIR,created_at:date,updated_at:date});
}
for (const sessionId of [direct,group,assistant]){
  db.createMessage({id:sessionId+'-reply',session_id:sessionId,role:'assistant',content:'评估已完成。',
    model:'gpt-5.4',author_agent_id:'codex',created_at:date,tool_calls:null});
  for(const [i,used] of [38000,46000,68000,69000,125000,192000,31000,50000,67400].entries()){
    const id=sessionId+i;
    startTurnUsage({id,sessionId,agentId:'codex',model:'gpt-5.4',roundId:id});
    finishTurnUsage(id,'ok',{tokens:used+320,tokenBreakdown:{input:used,generated:320,cachedInput:Math.floor(used*.84)},
      outputTokens:320,textSpanMs:8000,cost:.15,meter:{window:{kind:'native',used,size:200000},compacted:i===6}}, {providerHost:'private.example'});
  }
}
startTurnUsage({id:'g2',sessionId:group,agentId:'antigravity',model:'gemini-4-neon',roundId:'g2'});
finishTurnUsage('g2','ok',{tokens:8040,outputTokens:300,textSpanMs:3000,meter:{window:{kind:'request',used:7740,size:100000,parts:{system:500,history:6900,prompt:340}}}});
startTurnUsage({id:'s',sessionId:group,agentId:'codex',phase:'prompt-suggestion',roundId:'s'});
finishTurnUsage('s','ok',{tokens:30,meter:{estimateUsd:.003}});
const server=app.listen(0, '127.0.0.1');
if(!server.listening)await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:resolveChromePath()});
let failed=false;
try{
  const report=await (await fetch(base+'/api/sessions/'+group+'/turn-records/meter')).json();
  assert.equal(report.total.calls,11);
  assert.equal(report.total.priced,10);
  assert.equal(report.members.length,2);
  assert.equal(report.members.find(m=>m.id==='codex').speed,40);
  assert.equal(report.total.compactions,1);
  assert.equal(report.suggestions.tokens,30);
  assert.equal(report.total.estimated,.003);
  assert.ok(!JSON.stringify(report).includes('private.example'));
  const page=await browser.newPage({viewport:{width:1280,height:810}});
  const errors=[];
  page.setDefaultTimeout(7000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>r.request().url().startsWith(base)?r.continue():r.abort());
  await page.route('**/api/metrics/quotas*', route => route.fulfill({ json: { groups: [] } }));
  const button=page.locator('[data-chat-meter]');
  const panel=page.locator('.cm-panel');
  const shot=async name=>{if(process.env.CLAB_METER_SHOTS)await page.locator('.clab-feature-card:has(.cm-panel)').screenshot({path:join(process.env.CLAB_METER_SHOTS,name+'.png')})};
  for(const id of [direct,assistant,group]){
    await page.goto(base+'/chat/'+id);
    await button.filter({hasText:id===group?'100 TPS':'40.0 TPS'}).waitFor();
    if(process.env.CLAB_METER_SHOTS)await button.locator('xpath=ancestor::header').screenshot({path:join(process.env.CLAB_METER_SHOTS,id+'-header.png')});
    await button.click();
    await panel.waitFor();
    if(id===group){
      await panel.getByText('Clab 输入文本',{exact:false}).waitFor();
      await panel.locator('.cm-members button').filter({hasText:'Codex'}).click();
    }
    await panel.getByText('剩余 132,600',{exact:false}).waitFor();
    await panel.locator('.cm-mode button').first().click();
    assert.match(await panel.locator('.cm-chart span').last().getAttribute('title'),/67,720/);
    await panel.locator('.cm-mode button').last().click();
    assert.match(await panel.locator('.cm-chart span').last().getAttribute('title'),/67,400/);
    assert.equal(await panel.locator('.cm-chart i[data-compacted=true]').count(),1);
    await shot(id);
    if (id === direct) {
      assert.match(await button.innerText(), /33\.7%/);
      assert.equal(await panel.locator('.cm-reading .cm-ring').evaluate(el => {
        const style = getComputedStyle(el);
        return style.width === '16px' && style.height === '16px' && style.backgroundImage.includes('33.7%') &&
          style.maskImage !== 'none';
      }), true, 'The context ring should show the reported fraction');
      const tones = await panel.evaluate(el => ['i[data-peak=true]', 'i[data-compacted=true]', '.cm-chart span:last-child i']
        .map(selector=>getComputedStyle(el.querySelector(selector)).backgroundColor));
      assert.equal(new Set(tones).size,3);
      for (const preset of ['tsinghua','wechat','claude','ocean','graphite']) {
        await page.evaluate(p => { document.documentElement.dataset.accentPreset = p; },preset);
        await shot('meter-' + preset);
      }
    }
    for (const width of [820,460]){
      await page.setViewportSize({width,height:720});
      await page.waitForTimeout(140);
      assert.ok(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      assert.ok(await button.evaluate(e=>{const h=e.closest('header');return h.scrollWidth<=h.clientWidth+1}));
    }
    await page.keyboard.press('Escape');
    await panel.waitFor({state:'hidden'});
    await page.setViewportSize({width:1280,height:810});
    console.log('PASS',id);
  }
  startTurnUsage({id:'high',sessionId:direct,agentId:'codex',model:'gpt-5.4',roundId:'high'});
  finishTurnUsage('high','ok',{meter:{window:{kind:'native',used:180000,size:200000}}});
  await page.goto(base+'/chat/'+direct);
  await button.filter({hasText:'90%'}).waitFor();
  assert.ok(await button.locator('.cm-ring').evaluate(el => {
    const style = getComputedStyle(el);
    const warning = style.getPropertyValue('--td-warning-color').trim();
    return warning && style.getPropertyValue('--cm-fill').trim() === warning;
  }), 'Context usage at 90% should show the warning color');
  await button.click();
  await shot('meter-warning');
  await page.keyboard.press('Escape');
  console.log('PASS 90% context warning');
  await page.route('**/api/runs/active*', r=>r.fulfill({json:{runs:ids.map((agentId,i)=>({
    runId:'sim'+i,agentId,sessionId:group,startedAt:Date.now(),liveTps:20+i,approvals:0
  }))}}));
  await page.setViewportSize({width:460,height:720});
  await page.goto(base+'/chat/'+group);
  await button.locator('[data-live-tps]').filter({hasText:'41.0 TPS'}).waitFor();
  assert.ok(await button.evaluate(e=>e.getBoundingClientRect().right<=innerWidth));
  await button.click();
  assert.doesNotMatch(await button.innerText(),/%/);
  await panel.getByText('≈20.0 TPS').waitFor();
  await panel.getByText('≈21.0 TPS').waitFor();
  await page.keyboard.press('Escape');
  await page.route('**/turn-records/meter', r=>r.fulfill({json:{total:{calls:1,tokenReports:0,priced:0},members:[]}}));
  await page.goto(base+'/chat/'+direct);
  await button.click();
  await panel.getByText('未收到窗口数据',{exact:false}).waitFor();
  assert.doesNotMatch(await panel.innerText(),/\$0|NaN|Infinity|%/);
  assert.deepEqual(errors,[]);
  console.log('PASS parallel rates and unknown usage');
}catch(e){failed=true;console.error(e)}finally{
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await closeTestDatabases(process.env.CLAB_DATA_DIR);
}
process.exit(failed?1:0);
