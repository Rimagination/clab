// node --import tsx scripts/verify-agent-hud.mjs after a web build
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { QuotaHistory } from '../shared/quota-pace.ts';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const now = Date.now();
const iso = seconds => new Date(now + seconds * 1000).toISOString();
const quota = (seconds, remainingPercent, resetsAt = iso(7200)) => ({
  id: 'codex-active-account', accountLabel: 'ChatGPT', checkedAt: iso(seconds), agentIds: ['codex'],
  reading: { state: 'available', pools: [{ id:'regular', windows:[{ remainingPercent, durationMinutes: 300, resetsAt }] }] },
});
const history = new QuotaHistory();
function read(group) {
  history.record(group);
  return history.get(group.reading.pools[0].windows[0]);
}
assert(!read(quota(-240, 35)).perHour);
assert(!read(quota(-240, 35)).perHour);
assert(!read(quota(-120, 32)).perHour);
const forecast = read(quota(0, 30));
assert.equal(forecast.perHour, 75);
assert.equal(forecast.minutesLeft, 24);
assert(forecast.risk);
assert(!read(quota(120, 76)).perHour);
assert(!read(quota(240, 60, iso(8000))).perHour);
assert(!read(quota(360, 40, null)));
assert(read(quota(420, 0)).risk);
console.log('PASS measured quota rate, reset, cached readings, refill, unknown and exhausted');

const chromeEnv = { ...process.env };
const home = await mkdtemp(join(tmpdir(), 'clab-hud-test-'));
const screenshots = resolve('output/playwright/agent-hud');
await mkdir(screenshots, { recursive: true });
Object.assign(process.env, { CODEX_HOME: home, USERPROFILE: home, HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'),
  CLAB_WEB_DIR: resolve(process.env.CLAB_WEB_DIR || 'dist') });
const { db, local, headers, close } = await collaborationHost();
const { registry } = await import('../server/agents/registry.ts');
const { runHub } = await import('../server/run-hub.ts');
const { recordPendingPermissionMeta } = await import('../server/agents/permissionMeta.ts');
const { nativeEvent } = await import('../server/library/native-activity.ts');
const { makeAgentMessage } = await import('../shared/agent-messages.ts');
const request = (path, body, method = body ? 'POST' : 'GET') => fetch(local + '/api/' + path, {
  method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const snapshot = async () => (await request('library/live')).json();
const enable = (agent, enabled) => request('library/live', { agent, enabled }, 'PUT');
const eventLog = [];
let browser;
try {
  const id = randomUUID();
  const date = new Date();
  const root = join(home, 'sessions', String(date.getFullYear()), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0'));
  await mkdir(root, {recursive:true});
  const file = join(root, 'rollout-' + id + '.jsonl');
  const line = (type, payload) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + '\n';
  await writeFile(file, line('session_meta', {id}) + line('response_item', { type:'message', role:'user',
    content:[{type:'input_text',text:'Sample outside chat'}] }) + line('event_msg', {type:'task_started'}));
  assert.deepEqual((await snapshot()).enabled, []);
  assert.equal((await enable('invalid', true)).status, 400);
  assert.equal((await enable('codex', true)).status, 200);
  const check = async state => {
    for(let attempt=0;attempt<25;attempt++) {
      const {items} = await snapshot();
      if(items.some(item => item.id === 'codex:' + id && item.state === state)) return;
      await wait(150);
    }
    assert.fail('No external state ' + state);
  };
  await check('running');
  await appendFile(file,line('response_item',{type:'function_call',name:'request_user_input',arguments:'never-in-snapshot'}));
  await check('waiting');
  assert(!JSON.stringify(await snapshot()).includes('never-in-snapshot'));
  assert((await (await request('workbench/inbox')).json()).items.some(item=>item.kind==='external'));
  assert((await (await request('desktop-monitor')).json()).tasks.some(item=>item.external));
  assert.equal((await request('library/live/open',{id:'../../outside'})).status,404);
  const detail = await request('library/live/open',{id:'codex:'+id});
  assert.equal(detail.status,200);
  assert.equal((await detail.json()).key,'codex:'+id);
  await appendFile(file,line('event_msg',{type:'task_complete'}));
  await check('finished');
  db.default.prepare("UPDATE sessions SET sdk_session_id=? WHERE id='shared'").run(id);
  assert.equal((await snapshot()).items.length,0);
  await enable('codex',false);
  assert.equal((await request('library/live/open',{id:'codex:'+id})).status,404);
  assert.equal(nativeEvent('claude',JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'AskUserQuestion'}]}})), 'waiting');
  assert.equal(nativeEvent('claude','{"type":"assistant","message":{"stop_reason":"end_turn"}}'), 'finished');
  console.log('PASS external opt-in, transitions, isolation, no raw log exposure, open and revoke');

  db.createSession({ id:'team',title:'研究小组',kind:'group',agent_id:null,model:'',agent_ids:'["codex","claude"]',
    orchestration:'dispatch',created_at:iso(-300),updated_at:iso(-5) });
  db.createMessage({id:'q',session_id:'team',role:'user',content:'核对原表的记录总数',created_at:iso(-300)});
  db.createMessage({id:'r',session_id:'team',role:'assistant',author_agent_id:'codex',duration_ms:12600,tokens:12680,
    content:'已核对并导出结果。',model:'codex',created_at:iso(-200)});
  const add = (id, from, to, extra) => db.insertAgentMessage({...makeAgentMessage({id,sessionId:'team',
    sender:{id:from,kind:from === 'system' ? 'system' : 'agent'},recipients:[to],intent:'request',...extra,
    payload:{userMessageId:'q',...extra.payload}}),createdAt:iso(-300 + 12*Number(id))});
  add('1','system','codex',{payload:{phase:'execute',taskLabel:'核对记录',prompt:'hidden-control-text'}});
  add('2','codex','claude',{payload:{team:{kind:'question',text:'是否包含空行？'}}});
  add('3','claude','codex',{correlationId:'2',payload:{team:{kind:'answer',text:'排除空行。'}}});
  add('4','codex','orchestrator',{intent:'report',correlationId:'1',payload:{phase:'execute',messageId:'r'},
    refs:{artifacts:[{kind:'file',id:'file-1',label:'汇总.xlsx'}]}});
  const { events } = await (await request('agent-messages/timeline?sessionId=team')).json();
  assert.equal(events[0].state,'finished');
  assert.equal(events[0].resultId,'r');
  assert.equal(events[0].tokens,12680);
  assert.equal(events[0].durationMs,12600);
  assert.equal(events[1].relatedId,'3');
  assert(!JSON.stringify(events).includes('hidden-control-text'));
  console.log('PASS timeline correlation, result receipts and visibility');
  const { ensureAssistantSession } = await import('../server/assistant-session.ts');
  const { setDelegationLink } = await import('../server/assistant/session-links.ts');
  const assistant = ensureAssistantSession();
  db.createSession({...assistant,id:'assignment',title:'任务检查',agent_id:'codex'});
  setDelegationLink('assignment', assistant.id, null);
  db.createMessage({id:'work',session_id:'assignment',role:'user',content:'整理原始记录',created_at:iso(-240)});
  db.createMessage({id:'reply',session_id:'assignment',role:'assistant',content:'已整理',tokens:231,created_at:iso(-220)});
  db.default.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?)').run('complete', 'assignment','codex','finished',iso(-240),iso(-220));
  const task = (await (await request('assistant/tasks')).json()).tasks.find(row=>row.id==='assignment');
  assert.equal(task.requestId,'work');
  assert.equal(task.resultId,'reply');
  assert.equal(task.tokens,231);

  browser = await chromium.launch({executablePath:resolveChromePath(),headless:true, env:chromeEnv});
  const page = await browser.newPage({ viewport:{width:1430,height:920} });
  page.on('pageerror', e => eventLog.push(e.message));
  page.setDefaultTimeout(13000);
  let sample = 0;
  await page.route(local+'/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/metrics/quotas') {
      if (new URL(route.request().url()).searchParams.has('passive')) {
        const scoped = {...quota(0,75),id:'claude-active-account',accountLabel:'Anthropic',
          accountId:'claude-example',agentIds:['claude']};
        scoped.reading.pools[0].windows.push({remainingPercent:0,models:['sonnet'],durationMinutes:10080,resetsAt:iso(7200)});
        return route.fulfill({json:{groups:[{...quota(0,0),accountId:'exhausted'},scoped]}});
      }
      const n = Math.min(sample++,2);
      return route.fulfill({json:{groups:[quota(-240+n*120, 35 - n * 2.5)]}});
    }
    if (path === '/api/agents/claude/models') return route.fulfill({json:{selectable:true,models:[
      {modelId:'claude-fixture-sonnet',name:'Fixture Sonnet'},{modelId:'claude-fixture-opus',name:'Fixture Opus'}]}});
    if (path.endsWith('/models')) return route.fulfill({json:{models:[]}});
    return route.continue({headers:{ ...route.request().headers(), ...headers }});
  });
  await page.goto(local+'/chat/assignment');
  await page.locator('[data-quota-sidebar]').getByText('0%', {exact:true}).waitFor();
  await page.locator('[data-quota-hint]').filter({hasText:/已用尽.*距重置/}).first().waitFor();
  await page.locator('[data-quota-sidebar]').click();
  await page.locator('[data-quota-kind=agent] .quota-pace').first().waitFor();
  sample = 0;
  console.log('PASS depleted allowance in chat, reset timer and sidebar navigation');
  await page.goto(local+'/chat/team');
  const input = page.locator('t-chat-sender textarea').first();
  const picker = page.locator('[data-composer-mentions]');
  for (const variant of ['sonnet','opus']) {
    await input.fill('@');
    await picker.getByRole('button',{name:/选择 Claude.*的模型/}).click();
    await picker.locator('[data-model-id="claude-fixture-'+variant+'"]').first().click();
    await picker.waitFor({state:'hidden'});
    await page.locator('[data-group-this-turn]').filter({hasText:/Fixture/i}).waitFor();
    await page.locator('[data-quota-hint]').filter({hasText:/Claude.*已用尽/}).waitFor({
      state:variant === 'sonnet' ? 'visible' : 'hidden',
    });
    await input.fill('');
  }
  console.log('PASS model-specific group mention warnings for Sonnet and Opus');
  const panel = page.locator('[data-group-settings]');
  if (!await panel.isVisible()) await page.locator('[data-group-settings-entry="settings"]').click();
  await page.getByRole('tab',{name:'通信时间线'}).click();
  const timeline = page.locator('#group-timeline');
  await timeline.locator('[data-communication=dispatch] .ct-row').click();
  assert.match(await timeline.innerText(), /12,680 Tokens/);
  await timeline.screenshot({path:join(screenshots,'timeline.png')});
  await timeline.locator('[data-communication=question] .ct-row').click();
  await timeline.getByText('定位答复').click();
  await timeline.locator('[data-communication=answer] [data-communication-detail]').waitFor();
  await timeline.getByRole('button',{name:'筛选事件'}).click();
  await timeline.getByRole('button',{name:'问答',exact:true}).click();
  assert.equal(await timeline.locator('.ct-row').count(),2);
  await timeline.locator('[data-party=codex]').first().click();
  await timeline.locator('[data-highlight=true]').first().waitFor();
  await timeline.getByRole('button',{name:'返回实时'}).click();
  await timeline.locator('[data-communication=dispatch] .ct-row').click();
  await timeline.getByText('查看结果').click();
  await page.waitForURL(url=>url.hash==='#msg-r');
  await page.goto(local+'/chat/'+assistant.id);
  const toolbarToggle = page.locator('[data-assistant-toggle]');
  if (await toolbarToggle.getAttribute('aria-expanded') === 'false') await toolbarToggle.click();
  await page.locator('[data-assistant-tree]').getByRole('button',{name:'查看全部'}).click();
  const delegated = page.locator('[data-delegation-timeline]');
  await delegated.locator('summary').click();
  await delegated.locator('[data-communication=dispatch] .ct-row').click();
  assert.match(await delegated.innerText(),/231 Tokens/);
  await page.locator('[data-assistant-tree-dialog]').screenshot({path:join(screenshots,'delegations.png')});
  await delegated.getByText('打开子对话').click();
  await page.waitForURL(url=>url.pathname==='/chat/assignment');
  await page.getByRole('group',{name:'会话列表',exact:true}).getByRole('button',{name:'本机会话'}).click();
  await page.locator('[data-external-activity] > button').click();
  const toggle=page.locator('[data-external-activity] .tc-switch-hit').first();
  await toggle.click();
  await page.waitForTimeout(650);
  assert.deepEqual((await snapshot()).enabled,['codex']);
  const testId=randomUUID();
  const testFile=join(root,'rollout-'+testId+'.jsonl');
  await writeFile(testFile,line('session_meta',{id:testId})+line('event_msg',{type:'task_started'}));
  await page.locator('[data-native-status="running"]').first().waitFor();
  await page.locator('[data-external-activity]').screenshot({path:join(screenshots,'external.png')});
  await toggle.click();
  await page.locator('[data-native-status]').waitFor({state:'detached'});
  assert.deepEqual((await snapshot()).enabled,[]);
  console.log('PASS original result, assistant child jump and live native monitor controls');
  await page.goto(local+'/insights?quota=agent');
  await page.locator('.quota-pace').first().waitFor();
  const refresh = page.locator('[aria-label="刷新额度"]');
  for (let i=0;i<2;i++) {await refresh.click();await page.waitForTimeout(300);}
  await page.locator('.quota-pace[data-risk=true]').first().waitFor();
  await page.screenshot({path:join(screenshots,'pace.png')});
  console.log('PASS timeline actions, member highlights, filtering and quota forecast in Chromium');

  const decisions = [];
  registry.resolvePermissionAnywhere = (id, decision) => { decisions.push({id,decision});return 'codex'; };
  for (const [index,sessionId] of ['shared','isolated'].entries()) {
    const runId = 'running-' + index, requestId = 'edit-' + index, toolName = 'Edit';
    runHub.create(runId);
    runHub.publish({type:'run_start',runId,seq:1,sessionId,agentId:'codex'});
    recordPendingPermissionMeta({runId,sessionId,requestId,agentId:'codex',toolName,at:Date.now()-90000-index*1000});
    runHub.publish({type:'permission_request',runId,seq:2,toolName,requestId,toolUseId:'edit',
      input:{file_path:'report.md',old_string:'记录数 40',new_string:'记录数 42'}});
  }
  await page.goto(local+'/attention');
  const rows = page.locator('[data-inbox-kind=approval]');
  await rows.nth(1).waitFor();
  await page.keyboard.press('Alt+ArrowDown');
  const first = rows.first();
  await first.locator('[data-permission-changes]').waitFor();
  await page.screenshot({path:join(screenshots,'inbox.png')});
  assert.equal(decisions.length,0);
  await first.getByRole('button',{name:/拒绝/}).first().click();
  await page.locator('[data-inbox-kind=approval][data-expanded=true] [data-permission-card="edit-1"]').waitFor();
  assert.equal(decisions.length,1);
  assert.equal(decisions[0].decision.behavior,'deny');
  assert.deepEqual(eventLog,[]);
  console.log('PASS permission edit preview, keyboard navigation, explicit decision and auto advance');
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) {
    console.log(eventLog.slice(0,3));
    await page.screenshot({path:join(screenshots,'debug.png')}).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await close();
}
