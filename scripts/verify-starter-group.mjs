// Production session API, disposable data and scripted local group replies.
import assert from 'node:assert/strict';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { AI_CROSS_SESSION_ID as oldId, AI_CROSS_SESSION_TITLE } from '../shared/ai-cross.ts';
import { DISCUSSION_SESSION_ID as id } from '../shared/starter-group.ts';
import { guestEligible } from '../shared/guest.ts';

const { db, headers, local, close, calls } = await collaborationHost();
const { registry } = await import('../server/agents/registry.ts');
const { hideBuiltinAgent, showBuiltinAgent } = await import('../server/agents/hiddenAgents.ts');
const members = ['codex','claude','workbuddy'];
let ready = false;
registry.list = () => ['pi', ...members, 'gemini'].map(agent => {
  const entry = registry.get(agent);
  return ready || agent === 'codex' || agent === 'pi' ? entry : {...entry, status:{availability:'unknown'}};
});
const list = async () => {
  const response = await fetch(local+'/api/sessions',{headers});
  assert.equal(response.status,200);
  return response.json();
};
const visible = async target => (await list()).sessions.find(s=>s.id===target);
const now = new Date().toISOString();
const old = {id:oldId,title:AI_CROSS_SESSION_TITLE,kind:'group',model:'',agent_id:null,
  agent_ids:JSON.stringify(['codex','claude','antigravity']),orchestration:'ai-cross',
  permission_mode:'plan',created_at:now,updated_at:now};
let browser;
try {
  const initial = await list();
  assert.ok(initial.discussionPending);
  assert.ok(!db.getSession(oldId) && !db.getSession(id));
  assert.ok(!guestEligible(id) && !guestEligible(oldId) && guestEligible('ordinary'));
  const sql = db.default;
  sql.prepare('INSERT OR IGNORE INTO applied_defaults (key) VALUES (?)').run(oldId);
  for (const [test,changes] of [
    ['unused',{}], ['legacy',{agent_ids:'["codex","claude","gemini"]'}], ['renamed',{title:'保留我的群'}],
    ['roster',{agent_ids:'["claude","pi"]'}], ['pinned',{pinned:1}], ['message',{}], ['limits',{}],
  ]) {
    sql.prepare('DELETE FROM applied_defaults WHERE key=?').run(oldId+':retired');
    db.createSession({...old,...changes});
    if (test==='message') db.createMessage({id:'prior',session_id:oldId,role:'user',content:'保留记录',created_at:now});
    if (test==='limits') sql.prepare('INSERT INTO team_limits (session_id,value) VALUES (?,?)').run(oldId,'{}');
    const archived = test==='unused' || test==='legacy';
    assert.equal(!await visible(oldId),archived,test);
    assert.equal(!!db.getSession(oldId).archived_at,archived,test);
    if (archived) {
      db.setSessionArchived(oldId,false);
      assert.ok(await visible(oldId),'restore is permanent');
    }
    if (test==='message') assert.equal(db.getMessagesBySession(oldId)[0].content,'保留记录');
    db.deleteSession(oldId);
  }
  console.log('PASS no AI Cross seed, both old rosters recoverable, used and customized groups preserved');
  ready = true;
  for (const agent of ['claude','workbuddy','gemini']) hideBuiltinAgent(agent);
  assert.ok((await list()).discussionPending,'hidden and non-read-only members cannot fill the group');
  for (const agent of ['claude','workbuddy','gemini']) showBuiltinAgent(agent);
  if (process.argv.includes('--ui')) {
    const {chromium}=await import('playwright-core');
    const {resolveChromePath}=await import('./lib/chrome.mjs');
    browser=await chromium.launch({executablePath:resolveChromePath()});
    const page=await browser.newPage({extraHTTPHeaders:headers,viewport:{width:1240,height:820},serviceWorkers:'block'});
    page.setDefaultTimeout(18000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>r.request().url().startsWith(local+'/') ? r.continue() : r.abort());
    await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/,r=>r.fulfill({json:{models:[]}}));
    ready=false;
    await page.goto(local+'/chat/shared');
    const sender=page.locator('t-chat-sender textarea');
    await sender.fill('保留正在输入的草稿');
    ready=true;
    const tile=page.locator('[data-conversation-item="'+id+'"]');
    await tile.waitFor();
    assert.equal(await sender.inputValue(),'保留正在输入的草稿');
    await tile.getByRole('button').first().click();
    await page.waitForURL(local+'/chat/'+id);
    const starters=page.locator('[data-discussion-starters]');
    await starters.waitFor();
    if (process.env.CLAB_DISCUSSION_PREVIEW) {
      const top=await page.locator('.group-chat-row').boundingBox();
      const body=await page.locator('[data-chat-page]').boundingBox();
      await page.screenshot({path:process.env.CLAB_DISCUSSION_PREVIEW,animations:'disabled',
        clip:{x:body.x,y:top.y,width:body.width,height:body.y+body.height-top.y}});
    }
    for (const [key,word] of [['choose','一小时'],['critique','例会'],['ideas','十分钟']]) {
      if(key==='critique') await page.setViewportSize({width:390,height:780});
      assert.ok(await starters.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      await page.locator('[data-discussion-example="'+key+'"]').click();
      await starters.waitFor({state:'hidden'});
      assert.ok((await sender.inputValue()).includes(word),key);
      if(key!=='ideas') await sender.fill('');
    }
    assert.equal(calls.length,0);
    assert.equal(db.getMessagesBySession(id).length,0);
    await page.locator('[data-send-ready]').waitFor();
    const response = page.waitForResponse(r => r.url().endsWith('/api/group-chat') && r.ok());
    await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
    await (await response).finished();
    await page.locator('[data-group-progress], [data-blackboard-bar], .tc-round-board').waitFor({state:'detached'});
    assert.deepEqual(new Set(calls.map(c=>c.agent)),new Set(members));
    assert.equal(calls.length,members.length+1,'identical replies go directly to the summary');
    assert.ok(calls.every(c=>c.mode==='plan'));
    assert.equal(await starters.count(),0);
    assert.deepEqual(errors,[]);
    await browser.close();
    browser=undefined;
    console.log('PASS delayed roster, retained draft, desktop and narrow editable examples, manual send, real read-only discussion');
  }
  const group=await visible(id);
  assert.equal(group.title,'一起讨论');
  assert.equal(group.orchestration,'discussion');
  assert.equal(group.permission_mode,'plan');
  assert.deepEqual(JSON.parse(group.agent_ids),members);
  db.updateSession(id,{title:'我的讨论',agent_ids:'["codex","claude"]'});
  assert.equal((await visible(id)).title,'我的讨论');
  db.setSessionArchived(id,true);
  assert.ok(!await visible(id));
  db.deleteSession(id);
  assert.ok(!await visible(id));
  const restart=await import('../server/starter-group.ts?restart');
  assert.equal(restart.ensureStarterGroup(()=>false),false);
  assert.ok(!db.getSession(id) && !db.getSession(oldId));
  console.log('PASS single default group, ready-only roster, editing, archive and deletion survive initialization');
} finally {
  await browser?.close();
  await close();
}

