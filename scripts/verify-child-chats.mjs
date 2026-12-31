// Real Clab server, disposable directory, scripted providers and an optional loopback-only browser.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { ASSISTANT_SESSION_ID as root } from '../shared/assistant-session.ts';

const {db,headers,local,close,calls}=await collaborationHost();
const {registry}=await import('../server/agents/registry.ts');
// The delegated correction runs in plan mode. Use a simulated Pi version that supports it.
const listAgents = registry.list.bind(registry);
registry.list = () => listAgents().map(agent => agent.id === 'pi'
  ? { ...agent, status: { ...agent.status, version: '1.11.0' } } : agent);
const {setAssistantControlHost}=await import('../server/assistant-control.ts');
const {setDelegationLink}=await import('../server/assistant/session-links.ts');
setAssistantControlHost(Number(new URL(local).port),'127.0.0.1');
const agents=['qoder','pi','opencode'];
const group='group-test';
const now=new Date().toISOString();
const plan={assignments:[
  {id:'a',agentId:'pi',subtask:'核对材料'},
  {id:'b',agentId:'opencode',subtask:'生成初稿',dependsOn:['a']},
  {id:'c',agentId:'pi',subtask:'独立测试'},
  {id:'d',agentId:'opencode',subtask:'校对初稿',dependsOn:['b']},
]};
let richDelivery = '';
registry.stream=async function*(agent,ctx) {
  calls.push({agent,prompt:ctx.prompt});
  yield {type:'init',sessionId:ctx.sessionId,model:ctx.model};
  yield {type:'text',content:ctx.prompt.includes('只负责规划')?JSON.stringify(plan):
    (ctx.prompt.includes('仅修订指定子任务')?'修订稿':'原始交付')+' '+agent+' #'+calls.length+richDelivery};
  yield {type:'done',tokens:10};
};
async function request(path,body,expected=200) {
  const r=await fetch(local+'/api/'+path,{method:body?'POST':'GET',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await r.text();
  assert.equal(r.status,expected,path+' '+data.slice(-360));
  if(expected!==200) return;
  if(r.headers.get('content-type').includes('application/json')) return JSON.parse(data);
  assert.ok(data.includes('"type":"done"'),data.slice(-400));
}
const list=async()=> (await request('child-chats')).nodes;
const get=id=>request('child-chats/'+id);
const act=(node,action='adopt',extra={},code)=>request('child-chats/'+node.id+'/'+action,
  {version:node.version,parentId:node.parentId,...extra},code);
const revise=(n,extra={},code)=>request('group-chat',{sessionId:group,requireExistingSession:true,agentIds:agents,
  orchestration:'dispatch',message:'只考虑最新证据',replyTarget:{agentId:n.agentId},childRevision:{id:n.id,version:n.version},...extra},code);
let browser;
try {
  await request('sessions');
  assert.ok(db.getSession(root));
  for (const [id,parent] of [['first',root],['nested','first'],['sibling','first'],['unrelated',root]]) {
    db.createSession({id,kind:'direct',agent_id:'pi',title:'任务 '+id,model:'',created_at:now,updated_at:now});
    setDelegationLink(id,parent,id==='unrelated'?undefined:'run-'+id);
    for(const role of ['user','assistant']) db.createMessage({id:id+role,session_id:id,role,created_at:now,content:role+' '+id},
      {unread: role==='assistant' && id==='nested'});
    db.markRunStarted('run-'+id,id,'pi');
    db.markRunFinished('run-'+id,'finished');
  }
  assert.equal((await fetch(local+'/api/child-chats')).ok,false);
  assert.equal((await fetch(local+'/api/child-chats',{headers:{...headers,Origin:'https://example.invalid'}})).status,403);
  const {bridgePath}=await import('../server/remote-boundary.ts');
  assert.equal(bridgePath('/api/child-chats','GET'),false);
  assert.equal(bridgePath('/api/child-chats/first/adopt','POST'),false);
  const tree=await list();
  assert.equal(tree.find(n=>n.id==='first').parentId,root);
  assert.equal(tree.find(n=>n.id==='nested').parentId,'first');
  assert.ok(!tree.find(n=>n.id==='unrelated'));
  await request('child-chats/unrelated',undefined,404);
  db.default.exec(`
    INSERT INTO turn_usage (id,session_id,round_id,message_id,agent_id,status,started)
      VALUES ('use','first','round','firstassistant','pi','ok',1);
    INSERT INTO turn_file_reviews (session_id,round_id,status) VALUES ('first','round','ready');
    INSERT INTO turn_file_changes (id,session_id,round_id,path) VALUES ('file','first','round','docs/notes.md');
  `);
  const first=await get('first');
  await act(first.node,'delete',{},409);
  assert.deepEqual(first.entries.map(e=>e.text),['user first','assistant first']);
  assert.deepEqual(first.entries.at(-1).files,['docs/notes.md']);
  assert.ok(first.canAdopt);
  await act(first.node,'adopt',{parentId:'isolated'},409);
  const posted=await act(first.node);
  assert.match(db.getMessage(posted.note).content,/assistant first/);
  await act(first.node,'adopt',{},409);
  console.log('PASS nested delegation, ordinary contacts excluded, owner scope, original messages and guarded parent notification');

  db.createMessage({id:'tools',session_id:'shared',role:'assistant',content:'parent-only',created_at:now,blocks:JSON.stringify([
    {type:'thinking',text:'never-return-this'}, {type:'tool',name:'Agent',toolId:'T',status:'completed',
      input:{description:'原生核对',prompt:'核对三项'},output:'核对完成'},
    {type:'tool',name:'Read',toolId:'R',parentToolId:'T',input:{path:'docs.md',token:'key-only'},status:'completed',output:'文本'},
    {type:'tool',name:'Task',toolId:'S',parentToolId:'T',input:{description:'下级检查'},status:'failed',isError:true},
    {type:'tool',name:'Read',toolId:'N',input:{path:'other-only'},status:'completed'}
  ])});
  const native=(await list()).filter(n=>n.kind==='native');
  assert.equal(native.length,2);
  const read=native.find(n=>n.parentId==='shared');
  assert.ok(native.some(n=>n.parentId===read.id && n.status==='failed'));
  const detail=await get(read.id);
  assert.equal(detail.canAdopt||detail.canCorrect,false);
  assert.match(JSON.stringify(detail.entries),/docs.md/);
  assert.doesNotMatch(JSON.stringify(detail),/parent-only|never-return-this|other-only|key-only/);
  await act(read,'adopt',{},409);
  await act(read,'pin',{pinned:true});
  assert.equal((await get(read.id)).node.pinned,true);
  await act(read,'pin',{pinned:false});
  await act(read,'delete',{parentId:'other'},409);
  await act(read,'rename',{title:'   '},400);
  console.log('PASS native tree, read-only boundary, scoped tools, pin and unpin');

  db.createSession({id:group,title:'小组验证',kind:'group',model:'',agent_id:null,agent_ids:JSON.stringify(agents),
    orchestration:'dispatch',created_at:now,updated_at:now});
  await request('group-chat',{sessionId:group,message:'实现一个搜索功能，写测试并逐项验证',agentIds:agents,orchestration:'dispatch',worktree:false});
  const groupRows=(await list()).filter(n=>n.sessionId===group);
  assert.equal(groupRows.length,4,JSON.stringify(groupRows.map(n=>[n.title,n.agentId,n.status])));
  const [a,b,c,d]=plan.assignments.map(task=>groupRows.find(n=>n.title===task.subtask));
  const before=await get(a.id);
  assert.equal(before.entries.length,2);
  assert.equal(before.node.adopted,1);
  assert.deepEqual((await get(b.id)).dependencies,[{id:a.id,title:a.title}]);
  assert.equal(before.canCorrect,true,before.notice);
  const start=calls.length;
  db.default.prepare("UPDATE child_tracks SET required=? WHERE id=?").run('["missing-fixture-ability"]',a.id);
  assert.equal((await get(a.id)).canCorrect,false);
  await revise(a,{},409);
  db.default.prepare("UPDATE child_tracks SET required='[]' WHERE id=?").run(a.id);
  await revise(a,{childRevision:{id:a.id,version:'old'}},409);
  await revise(a,{permissionMode:'full'},400);
  await revise(a,{sessionId:'shared'},400);
  assert.equal(calls.length,start);
  await revise(a,{replyTarget:{agentId:'opencode'}});
  assert.equal(calls.length,start+1);
  assert.equal(calls.at(-1).agent,'opencode');
  const revised=await get(a.id);
  assert.equal(revised.node.status,'pending');
  assert.ok(revised.canAdopt);
  assert.deepEqual(revised.entries.map(e=>e.revision),[undefined,1,undefined,2]);
  assert.equal(revised.entries[1].text,before.entries[1].text);
  const {groupHistory}=await import('../server/child-records.ts');
  const context=()=>groupHistory(group,db.getMessagesBySession(group)).map(m=>m.content).join('\n');
  assert.doesNotMatch(context(),/修订稿|只考虑最新证据/);
  assert.equal((await get(b.id)).canCorrect,false);
  await revise(a,{},409);
  await act(a,'adopt',{},409);
  assert.equal((await get(b.id)).node.status,'finished');
  console.log('PASS isolated group revision and reassignment, revision history, stale client and permission override rejected');
  const adopted=await act(revised.node);
  assert.ok(context().includes(revised.entries[3].text));
  assert.ok(!context().includes(before.entries[1].text));
  assert.deepEqual(adopted.affected.sort(),[b.id,d.id].sort());
  assert.equal((await get(a.id)).node.adopted,2);
  assert.equal((await get(c.id)).node.version,c.version);
  assert.equal((await get(d.id)).canCorrect,false);
  const outdated=await get(b.id);
  assert.equal(outdated.node.status,'stale');
  assert.equal(outdated.canCorrect,true);
  assert.equal(calls.length,start+1);
  richDelivery = '\n\n## 可检验的判断\n\n**仅凭公开材料**还不足以下结论。\n\n1. 核对原文\n   - 记录出处\n\n> 保留原始证据\n\n```js\nconst count = 2;\n```';
  await revise(outdated.node);
  richDelivery = '';
  assert.equal(calls.length,start+2);
  assert.ok(!context().includes(outdated.entries.at(-1).text));
  assert.ok(calls.at(-1).prompt.includes(revised.entries[3].text));
  assert.ok(!calls.at(-1).prompt.includes(before.entries[1].text));
  await act((await get(b.id)).node);
  assert.equal((await get(d.id)).canCorrect,true);
  console.log('PASS explicit adoption, transitive stale marking, ordered redo with latest input and unaffected branch preserved');
  // Re-open the same temporary database and delegation file in a fresh process, with no in-memory indexes.
  execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {groupTasks, outputs} from './server/child-records.ts';
    import {assistantTaskIds} from './server/assistant/session-links.ts';
    import db from './server/db.ts';
    assert.ok(assistantTaskIds().includes('nested'));
    const track=groupTasks().find(t=>t.task==='a');
    assert.equal(outputs(track.id)[1].message,track.adopted);
    assert.equal(db.prepare('SELECT count(*) AS c FROM child_native').get().c,2);
    db.close();
  `],{stdio:'pipe',timeout:30000});
  console.log('PASS fresh process reloads delegation tree, adopted versions, file references and native index');

  const named='named-members';
  db.createSession({id:named,title:'点名检查',kind:'group',model:'',agent_id:null,agent_ids:JSON.stringify(agents),
    orchestration:'dispatch',created_at:now,updated_at:now});
  const ask=message=>request('group-chat',{sessionId:named,message,agentIds:agents,orchestration:'dispatch',worktree:false});
  const namedRows=async()=>(await list()).filter(n=>n.sessionId===named);
  await ask('你好');
  await ask('@Pi 解释一下');
  assert.equal((await namedRows()).length,0);
  await ask('@Pi @OpenCode 请各自给出建议');
  assert.deepEqual((await namedRows()).map(n=>n.agentId).sort(),['opencode','pi']);
  const pick=(await namedRows())[0];
  await revise(pick,{sessionId:named});
  const second=await get(pick.id);
  assert.equal(second.node.status,'pending');
  await revise(second.node,{sessionId:named,message:'再精简一次'});
  const third=await get(pick.id);
  assert.equal(third.node.count,3);
  assert.equal(third.node.adopted,1);
  await act(second.node,'adopt',{},409);
  await act(third.node);
  assert.equal((await get(pick.id)).node.adopted,3);
  await ask('大家怎么看这个方案？');
  assert.equal((await namedRows()).length,2);
  const speech=db.default.prepare("SELECT prompt_id,message_id,agent_id FROM turn_usage WHERE session_id=? AND phase='debate' LIMIT 1").get(named);
  assert.ok(speech?.message_id);
  const {groupRecorder}=await import('../server/child-records.ts');
  groupRecorder(named,speech.prompt_id)({id:'discussion-open-0',subtask:'独立发言',acceptance:'',dependsOn:[],requires:[]},
    speech.agent_id,'done',{messageId:speech.message_id});
  const legacy=db.default.prepare("SELECT id FROM child_tracks WHERE session=? AND task='discussion-open-0'").get(named);
  assert.equal((await namedRows()).length,2);
  const oldSpeech=await get(legacy.id);
  assert.equal(oldSpeech.entries[1].id,speech.message_id);
  await act(oldSpeech.node,'pin',{pinned:true});
  assert.ok((await namedRows()).some(n=>n.id===legacy.id && n.pinned));
  await act((await get(legacy.id)).node,'pin',{pinned:false});
  await revise((await get(legacy.id)).node,{sessionId:named});
  assert.ok((await namedRows()).some(n=>n.id===legacy.id && n.count===2));
  console.log('PASS no speech tasks, legacy speeches retained, pins, assignments and revisions remain visible');
  const legacyRoom='legacy-research-sidebar';
  db.createSession({id:legacyRoom,title:'旧研究',kind:'group',model:'',agent_id:null,agent_ids:JSON.stringify(agents),
    orchestration:'research',created_at:now,updated_at:now});
  await request('group-chat',{sessionId:legacyRoom,message:'核对原文',agentIds:agents,orchestration:'research',worktree:false});
  const records=()=>db.default.prepare('SELECT * FROM child_tracks WHERE session=?').all(legacyRoom);
  assert.equal(records().length,0);
  const turns=db.default.prepare("SELECT prompt_id,message_id,agent_id FROM turn_usage WHERE session_id=? AND phase IN ('research-search','research-plan','research-review') AND message_id IS NOT NULL").all(legacyRoom);
  assert.ok(turns.length);
  turns.forEach((u,i)=>groupRecorder(legacyRoom,u.prompt_id)({id:'locked-turn-'+(i+1),subtask:'步骤',acceptance:'',dependsOn:[],requires:[]},
    u.agent_id,'done',{messageId:u.message_id}));
  const legacyStep=records()[0];
  const steps=async()=>(await list()).filter(n=>n.sessionId===legacyRoom);
  assert.equal((await steps()).length,0);
  const retained=await get(legacyStep.id);
  assert.ok(retained.entries.length>=2);
  await act(retained.node,'pin',{pinned:true});
  assert.ok((await steps()).some(n=>n.id===legacyStep.id && n.pinned));
  await act((await get(legacyStep.id)).node,'pin',{pinned:false});
  db.default.prepare('INSERT INTO child_display(id,message,title) VALUES (?,?,?)').run(legacyStep.id,legacyStep.origin,'自己改的标题');
  assert.ok((await steps()).some(n=>n.title==='自己改的标题'));
  console.log('PASS legacy research steps hidden without deleting records, pins or user titles');

  if(process.argv.includes('--ui')) {
    const {chromium}=await import('playwright-core');
    const {resolveChromePath}=await import('./lib/chrome.mjs');
    browser=await chromium.launch({executablePath:resolveChromePath()});
    const page=await browser.newPage({extraHTTPHeaders:headers,viewport:{width:1240,height:820},serviceWorkers:'block'});
    page.setDefaultTimeout(10000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>r.request().url().startsWith(local+'/') ? r.continue() : r.abort());
    await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/,r=>r.fulfill({json:{models:[]}}));
    await page.goto(local+'/chat/'+group);
    const mainRow=id=>page.locator('[data-conversation-item="'+id+'"] .tc-task-row');
    const search=page.locator('[data-conversation-panel] .tc-sidebar-search input');
    const treeButton=id=>page.locator('[data-child-tree="'+id+'"] > button');
    const reveal=async id=>{
      await mainRow(id).hover();
      await page.locator('[data-child-tree="'+id+'"] > button[aria-expanded="true"]').waitFor();
    };
    const row=id=>page.locator('[data-child-row="'+id+'"] > button');
    const dialog=page.locator('[data-child-dialog]');
    const menuItem=key=>page.locator('[data-menu-item="'+key+'"]');
    const confirmation=page.locator('[data-confirm-dialog]');
    const rightClick=id=>row(id).click({button:'right'});
    const rename=async title=>{
      await menuItem('rename').click();
      await page.locator('[data-remark-input]').fill(title);
      await page.locator('[data-remark-save]').click();
    };
    const summary=mainRow(root).locator('[data-child-unread="1"]');
    await summary.waitFor();
    assert.equal(await treeButton(root).count(),0);
    assert.equal(await treeButton(group).count(),0);
    const checkBranch = async (id, expanded) => {
      const layout = await treeButton(id).evaluate(button => {
        const parent = button.parentElement.previousElementSibling;
        const icon = parent.querySelector('.activity-avatar, [aria-haspopup="menu"] > svg').getBoundingClientRect();
        const toggle = button.getBoundingClientRect();
        const corner = getComputedStyle(button, '::before');
        const arrow = button.querySelector(':scope > svg');
        return {
          offset: toggle.left + parseFloat(corner.left) - (icon.left + icon.width / 2),
          gap: toggle.top + parseFloat(corner.top) - parent.getBoundingClientRect().bottom,
          right: toggle.right - arrow.getBoundingClientRect().right,
          rotated: getComputedStyle(arrow).transform !== 'none',
        };
      });
      assert.ok(Math.abs(layout.offset) < 2 && Math.abs(layout.gap) < 2, 'branch connects to the parent icon above');
      assert.ok(layout.right >= 0 && layout.right <= 16, 'disclosure arrow remains on the right');
      assert.equal(layout.rotated, expanded);
    };
    assert.equal(await page.locator('[data-conversation-item="first"]').count(),0);
    await reveal(root);
    await checkBranch(root, true);
    assert.ok(await summary.isHidden());
    await row('first').hover();
    await treeButton('first').locator('[data-child-unread="1"]').waitFor();
    await page.mouse.move(0,0);
    await summary.waitFor();
    assert.equal(await treeButton(root).count(),0);
    assert.ok(db.unreadReplies().some(r=>r.sessionId==='nested'));
    await page.keyboard.press('Tab');
    await mainRow(root).focus();
    await treeButton(root).locator('[data-child-unread="1"]').waitFor();
    await checkBranch(root, false);
    await treeButton(root).press('Enter');
    await row('first').press('Escape');
    assert.ok(await mainRow(root).evaluate(el=>el===document.activeElement));
    await search.focus();
    await summary.waitFor();
    await reveal(root);
    await search.fill(await mainRow(root).locator('.tc-sidebar-row-title').innerText());
    await treeButton(root).waitFor({state:'detached'});
    await search.hover();
    await search.fill('');
    await summary.waitFor();
    assert.equal(await treeButton(root).count(),0,'clearing a filter must not reopen a previous hover');
    await reveal(root);
    await treeButton(root).click();
    await checkBranch(root, false);
    await treeButton(root).click();
    await treeButton('first').locator('[data-child-unread="1"]').waitFor();
    await checkBranch(root, true);
    console.log('PASS hover shows subchats, crossing to a child keeps them open, leaving restores the unread summary, keyboard access and manual toggle');
    await checkBranch('first', false);
    await treeButton('first').click();
    await row('nested').locator('[data-child-unread="1"]').waitFor();
    assert.match(await treeButton('first').innerText(), /2 个子对话/);
    const titleX = id => row(id).locator('.truncate').first().evaluate(el => el.getBoundingClientRect().left);
    assert.equal(await titleX('nested'), await titleX('sibling'), 'siblings use the same indentation');
    assert.ok(await titleX('nested') > await titleX('first'), 'descendants start inside their parent');
    await row('sibling').click({button:'right',position:{x:190,y:20}});
    assert.equal(await dialog.count(),0);
    for(const key of ['rename','pin','unread','project','section','forward','fork','share','copy','new-window','archive','delete'])
      assert.equal(await menuItem(key).count(),1,key);
    if(process.env.CLAB_CHILD_MENU_CAPTURE) await page.screenshot({path:process.env.CLAB_CHILD_MENU_CAPTURE,animations:'disabled'});
    await rename('独立委派改名');
    await reveal(root);
    await row('sibling').getByText('独立委派改名').waitFor();
    await row('sibling').press('Shift+F10');
    await menuItem('unread').click();
    await reveal(root);
    await row('sibling').locator('[data-child-unread="1"]').waitFor();
    await row('sibling').click();
    await dialog.locator('[data-child-entry="siblingassistant"]').waitFor();
    await summary.waitFor({state:'attached'});
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.ok(db.unreadReplies().some(r=>r.sessionId==='nested'));
    await reveal(root);
    await rightClick('sibling');
    await menuItem('delete').click();
    await confirmation.getByText(/独立委派改名/).waitFor();
    await confirmation.getByRole('button',{name:'取消'}).click();
    assert.ok(db.getSession('sibling'));
    await reveal(root);
    await rightClick('sibling');
    await menuItem('delete').click();
    await confirmation.getByRole('button',{name:'永久删除',exact:true}).click();
    await row('sibling').waitFor({state:'detached'});
    assert.ok(!db.getSession('sibling') && db.getSession('first') && db.getSession('nested'));
    assert.equal((await get('first')).entries.length,2);
    console.log('PASS delegated context menu, keyboard, rename, unread, cancel and isolated deletion');
    const rail=page.locator('[data-rail-count="messages"]');
    const beforeRead=Number(await rail.textContent());
    await reveal(root);
    await row('nested').click();
    await dialog.locator('[data-child-entry="nestedassistant"]').waitFor();
    await summary.waitFor({state:'detached'});
    assert.ok(!db.unreadReplies().some(r=>r.sessionId==='nested'));
    await page.waitForFunction(expected => Number(document.querySelector('[data-rail-count="messages"]')?.textContent ?? 0)===expected, beforeRead-1);
    console.log('PASS folded and nested badges, foreground dialog clears only its own loaded reply, rail count updated');
    await dialog.locator('[data-child-open]').click();
    await page.locator('[data-child-links]').waitFor();
    await page.goto(local+'/chat/'+group);
    await reveal(root);
    await row('nested').waitFor();
    assert.equal(await row('nested').locator('[data-child-unread]').count(),0);
    await search.fill('生成初稿');
    assert.match(await page.locator('[data-child-matches] h2').innerText(), /^\d+ 个子对话$/);
    await page.locator('[data-child-matches] [data-child-row="'+b.id+'"] > button').click();
    await dialog.locator('[data-child-compare]').click();
    assert.equal(await dialog.locator('[data-child-entry]').count(),2);
    const answer = dialog.locator('[data-child-entry] [data-answer-markdown]');
    await answer.locator('h2').filter({hasText:'可检验的判断'}).first().waitFor();
    await answer.locator('strong').filter({hasText:'仅凭公开材料'}).first().waitFor();
    await answer.locator('li').filter({hasText:'记录出处'}).first().waitFor();
    await answer.locator('blockquote').first().waitFor();
    await answer.locator('pre').first().waitFor();
    assert.equal(await answer.locator('li').first().evaluate(n => getComputedStyle(n).fontSize), '14px');
    assert.equal(await answer.locator('pre code').first().evaluate(n => getComputedStyle(n).fontSize), '12px');
    const childSearch = dialog.locator('input[type=search]');
    await childSearch.fill('仅凭公开材料');
    assert.equal(await dialog.locator('[data-child-entry]').count(),1);
    if(process.env.CLAB_CHILD_RICH_CAPTURE) await page.screenshot({path:process.env.CLAB_CHILD_RICH_CAPTURE});
    await page.setViewportSize({width:390,height:780});
    assert.ok(await dialog.locator('.clab-feature-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.setViewportSize({width:1240,height:820});
    await childSearch.fill('');
    console.log('PASS rich Markdown in child revisions, filtering and narrow viewport');
    const upstream=dialog.locator('[data-child-related="dependencies"]');
    await upstream.locator('summary').click();
    await upstream.locator('button').click();
    const original = dialog.locator('[data-child-entry="'+revised.entries[3].id+'"]');
    await original.locator('[data-answer-markdown]').waitFor();
    await original.getByText('定位原文').click();
    await dialog.waitFor({state:'hidden'});
    await page.locator('#msg-'+revised.entries[3].id).waitFor();
    await search.fill('');
    await reveal(group);
    await row(d.id).click();
    await dialog.locator('[data-child-correct]').click();
    await dialog.locator('textarea').fill('按最新版更新最后一项');
    await dialog.locator('[data-child-send]').click();
    await dialog.locator('[data-child-adopt]').click();
    if(process.env.CLAB_CHILD_CAPTURE) await page.screenshot({path:process.env.CLAB_CHILD_CAPTURE});
    await dialog.locator('[data-child-confirm]').click();
    await dialog.getByText(/已同步到上级/).waitFor();
    await dialog.locator('input[type=search]').fill('最后一项');
    assert.equal(await dialog.locator('[data-child-entry]').count(),1);
    await dialog.locator('[data-child-pin]').click();
    await page.locator('[data-child-pinned] [data-child-row="'+d.id+'"]').waitFor();
    assert.equal(await row(d.id).count(),1);
    await page.setViewportSize({width:390,height:780});
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+2 && el.getBoundingClientRect().right<=innerWidth+1));
    await page.setViewportSize({width:1240,height:820});
    await page.goto(local+'/chat/shared');
    await rightClick(d.id);
    await menuItem('pin').click();
    await page.locator('[data-child-pinned] [data-child-row="'+d.id+'"]').waitFor({state:'detached'});
    await search.fill('独立测试');
    await rightClick(c.id);
    await rename('独立测试改名');
    await row(c.id).getByText('独立测试改名').waitFor();
    const originalIds=db.getMessagesBySession(group).map(m=>m.id);
    await rightClick(c.id);
    await menuItem('delete').click();
    await confirmation.getByText(/上级会话中的原始消息/).waitFor();
    await confirmation.getByRole('button',{name:'删除子对话'}).click();
    await row(c.id).waitFor({state:'detached'});
    await request('child-chats/'+c.id,undefined,404);
    assert.deepEqual(db.getMessagesBySession(group).map(m=>m.id),originalIds);
    assert.ok((await get(b.id)).node);
    await search.fill('');
    await reveal('shared');
    await row(read.id).click();
    await dialog.locator('[data-child-correct]').click();
    await dialog.locator('textarea').fill('核实第三项');
    const callCount=calls.length;
    await dialog.locator('[data-child-send]').click();
    const sender=page.locator('t-chat-sender textarea').first();
    await sender.waitFor();
    assert.match(await sender.inputValue(),/核实第三项/);
    assert.equal(calls.length,callCount);
    await reveal(root);
    await row('nested').click();
    await dialog.locator('[data-child-correct]').click();
    await dialog.locator('textarea').fill('只补充二级任务');
    await dialog.locator('[data-child-send]').click();
    await dialog.locator('[data-child-compare]').waitFor();
    assert.equal(calls.length,callCount+1);
    assert.ok(db.getMessagesBySession('nested').some(m=>m.content==='只补充二级任务'));
    assert.ok(!db.getMessagesBySession('first').some(m=>m.content==='只补充二级任务'));
    await page.goto(local+'/chat/shared');
    await reveal('shared');
    await rightClick(read.id);
    await menuItem('share').click();
    const downloading = page.waitForEvent('download');
    await menuItem('export').click();
    const download = await downloading;
    const markdown = await readFile(await download.path(),'utf8');
    assert.match(markdown,/核对完成/);
    assert.doesNotMatch(markdown,/parent-only|never-return-this|other-only|key-only/);
    await reveal('shared');
    await rightClick(read.id);
    await menuItem('pin').click();
    await page.locator('[data-child-pinned] [data-child-row="'+read.id+'"]').waitFor();
    await rightClick(read.id);
    await menuItem('delete').click();
    await confirmation.getByRole('button',{name:'删除子对话'}).click();
    await row(read.id).waitFor({state:'detached'});
    await page.reload();
    await reveal('shared');
    await row(native.find(n=>n.parentId===read.id).id).waitFor();
    assert.equal(await row(read.id).count(),0);
    assert.ok(db.getMessage('tools'));
    assert.equal(db.default.prepare('SELECT id FROM child_pins WHERE id=?').get(read.id),undefined);
    console.log('PASS group and native menus, search, pinned deletion, descendants and original transcripts');
    assert.deepEqual(errors,[]);
    console.log('PASS desktop tree, expansion, targeted correction, adoption, comparison, both searches, dependencies, pin, narrow layout and draft only');
  }
  db.default.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(now,group);
  await request('child-chats/'+a.id,undefined,404);
  assert.ok(!(await list()).some(n=>n.sessionId===group));
  db.default.prepare('UPDATE sessions SET archived_at=NULL WHERE id=?').run(group);
  assert.equal((await get(a.id)).node.adopted,2);
  db.default.prepare('DELETE FROM messages WHERE id=?').run('tools');
  await request('child-chats/'+read.id,undefined,404);
  db.default.prepare('DELETE FROM sessions WHERE id=?').run(group);
  await request('child-chats/'+a.id,undefined,404);
  console.log('PASS deleted sources removed from index');
} finally {
  await browser?.close();
  await close();
}
