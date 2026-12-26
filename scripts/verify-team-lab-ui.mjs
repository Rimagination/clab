import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, local, headers, close } = await collaborationHost();
const { registry } = await import('../server/agents/registry.ts');
const id = 'lab-ui';
const now = new Date().toISOString();
const calls = [];
registry.supportsIsolatedReview = () => true;
registry.stream = async function* (agent,ctx) {
  calls.push(agent);
  yield {type:'init',sessionId:ctx.sessionId,model:ctx.model};
  yield {type:'text',content:ctx.prompt.includes('PASS') ? 'PASS\n已核实材料' : '匿名交付'};
  yield {type:'done',tokens:11,cost:0.005};
};
db.createSession({id,title:'Test lab',kind:'group',model:'',agent_id:null,agent_ids:JSON.stringify(['codex','gemini']),
  orchestration:'leader',created_at:now,updated_at:now});
db.createSession({id:'lab-project',title:'Project',kind:'group',model:'',agent_id:null,agent_ids:JSON.stringify(['codex','gemini']),
  orchestration:'research',created_at:now,updated_at:now});
const browser = await chromium.launch({executablePath:resolveChromePath()});
const page = await browser.newPage({extraHTTPHeaders:headers,viewport:{width:390,height:780}});
const panel = page.getByRole('dialog',{name:'智能体协作'});
try {
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror',e => errors.push(e.message));
  await page.route('**/*',r => r.request().url().startsWith(local+'/') ? r.continue() : r.abort());
  await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/,r => r.fulfill({json:{models:[]}}));
  await page.route('**/api/agents/codex/models',r => r.fulfill({json:{selectable:true,models:[
    {modelId:'gpt-5.4',name:'GPT-5.4',enabled:true,verified:true}
  ]}}));
  const button = name => page.getByRole('button',{name,exact:true});
  const select = async (name,option) => {
    await panel.getByRole('combobox',{name,exact:true}).click();
    const target = page.getByRole('option',{name:option,exact:true});
    await target.scrollIntoViewIfNeeded();
    assert.ok(await target.evaluate(e => {
      const r=e.getBoundingClientRect();
      return r.width > 0 && r.left >= 0 && r.right <= innerWidth+1 && r.top >= 0 && r.bottom <= innerHeight+1;
    }),option);
    await target.click();
  };
  const open = async () => {
    await page.goto(local+'/chat/'+id);
    await button('智能体协作').click();
    await panel.getByText('团队模板',{exact:true}).click();
  };
  await open();
  const modelsPanel = panel.getByText('成员默认模型',{exact:true});
  const modelButton = panel.getByRole('button',{name:'Codex 的本群默认模型'});
  await modelsPanel.click();
  await modelButton.click();
  await panel.locator('[data-model-popup] [data-model-id="gpt-5.4"]').click();
  await modelButton.getByText('GPT-5.4').waitFor();
  await page.setViewportSize({width:320,height:740});
  assert.ok(await panel.evaluate(e=>e.scrollWidth <= e.clientWidth+1));
  await page.setViewportSize({width:390,height:780});
  await modelsPanel.click();
  await select('预览团队模板','研究评论／观点文章');
  await panel.getByText(/公平呈现相反证据/).waitFor();
  await button('新建模板').click();
  await panel.getByLabel('团队名',{exact:true}).fill('评论小组');
  await panel.getByLabel('角色 1',{exact:true}).fill('质询');
  await panel.getByLabel('职责',{exact:true}).fill('寻找反例');
  await button('保存模板').click();
  await select('质询的执行成员','Gemini');
  await button('本群采用').click();
  await panel.getByText(/本群正在使用 评论小组 v1/).waitFor();
  assert.ok(await panel.evaluate(e => e.scrollWidth <= e.clientWidth+1));
  await panel.getByText('导入与导出',{exact:true}).click();
  const downloaded = page.waitForEvent('download');
  await button('导出模板').click();
  const template = await (await downloaded).path();
  const raw = await (await import('node:fs/promises')).readFile(template,'utf8');
  assert.doesNotMatch(raw,/gemini|codex|lab-ui/i);
  await panel.getByLabel('导入模板',{exact:true}).setInputFiles({name:'example.json',mimeType:'application/json',buffer:Buffer.from(raw)});
  await button('保存模板').waitFor();
  assert.equal(await panel.locator('label').filter({hasText:/^职责/}).locator('textarea').inputValue(),'寻找反例');
  await button('取消').click();
  assert.equal(calls.length,0);
  console.log('PASS narrow screen, preset selection, minimal editor, explicit assignment and apply without invocation');
  await page.setViewportSize({width:1240,height:860});
  await open();
  await panel.getByText(/本群正在使用 评论小组 v1/).waitFor();
  await modelsPanel.click();
  await modelButton.getByText('GPT-5.4').waitFor();
  await button('恢复 Codex 的助手默认模型').click();
  await modelButton.getByText('跟随助手').waitFor();
  await modelsPanel.click();
  await panel.getByText('真实任务评测',{exact:true}).click();
  await select('任务来源','模拟样题 / 研究评论／观点文章');
  const models = panel.getByLabel('模型 ID',{exact:true});
  await models.nth(0).fill('gpt-5.4');
  await models.nth(1).fill('gemini-2.5-pro');
  assert.ok(await button('开始四组评测').isDisabled());
  await panel.getByRole('checkbox',{name:/确认可向/}).check();
  await button('开始四组评测').click();
  await button('确认评分并揭晓').waitFor();
  assert.equal(calls.length,11);
  assert.equal(await panel.getByText(/已核实材料/).count(),0);
  const fields = panel.locator('form input[max="5"]');
  assert.equal(await fields.count(),16);
  for (const f of await fields.all()) await f.fill('4');
  await button('确认评分并揭晓').click();
  await panel.getByText(/独立验收通过，已核实材料/).waitFor();
  assert.equal(await panel.getByText(/总分 80/).count(),4);
  const download = page.waitForEvent('download');
  await button('导出匿名统计').click();
  const file = await download;
  assert.equal(file.suggestedFilename(),'clab-scores.json');
  const data = JSON.parse(await (await import('node:fs/promises')).readFile(await file.path(),'utf8'));
  assert.equal(data.comparable,true);
  assert.doesNotMatch(JSON.stringify(data),/匿名交付|已核实材料|唯一遴选标准/);
  assert.deepEqual(errors,[]);
  console.log('PASS desktop persistence, consent, four blind scores, receipt reveal and private export');
  await page.goto(local+'/chat/lab-project');
  await button('智能体协作').click();
  await button('研究项目').click();
  await panel.getByText(/定性分析和文献研究可直接整理证据/).waitFor();
  assert.equal(calls.length,11);
  assert.deepEqual(errors,[]);
  console.log('PASS research group opens the project tab without launching experiments or agents');
} catch(e) {
  console.error((await panel.innerText({timeout:1500}).catch(() => '')).slice(-800));
  throw e;
} finally { await browser.close(); await close(); }
