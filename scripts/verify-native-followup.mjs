// node --import tsx scripts/verify-native-followup.mjs [--ui] [--pty]
// Temporary homes, real local routes, fixture PTY. Never queue into a real thread.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import express from 'express';
import { chromium } from 'playwright-core';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const chromeEnv = { ...process.env };
const home = await mkdtemp(join(tmpdir(), 'clab-native-followup-'));
Object.assign(process.env, { CODEX_HOME: home, CODEX_SQLITE_HOME: home, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'claude') });
const { local, headers, close } = await collaborationHost();
const { registry } = await import('../server/agents/registry.ts');
const { backgroundJob, indexedThread, registerNativeFollowup } = await import('../server/library/native-followup.ts');
const { readSseStream } = await import('../shared/sse-parse.ts');
const { nativeActivity, nativeEvent } = await import('../server/library/native-activity.ts');
const db = new DatabaseSync(join(home, 'state_5.sqlite'));
const id = randomUUID(), key = 'codex:' + id;
const now = new Date();
const root = join(home, 'sessions', String(now.getFullYear()), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0'));
await mkdir(root, { recursive: true });
const filename = join(root, 'rollout-' + id + '.jsonl');
const line = (type, payload) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + '\n';
await writeFile(filename, line('session_meta', { id, cwd: home }) + line('response_item', {
  type: 'message', role: 'user', content: [{ type:'input_text', text:'follow-up fixture' }] }) + line('event_msg', { type:'task_started' }));
db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, sandbox_policy TEXT)');
db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(id, filename, '{"type":"read-only"}');
db.close();
const request = (path, body, method = 'POST', extra = {}) => fetch(local + '/api/library/' + path, {
  method, headers: { ...headers, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) });
const fake = express();
fake.use(express.json());
const cli = join(home, 'stub.mjs');
await writeFile(cli, 'if (process.argv.slice(2).join(" ") !== "attach 1234abcd") process.exit(3); process.stdin.setRawMode(true); process.stdout.write("attached"); process.stdin.on("data", () => process.stdout.write("acknowledged"));');
const target = { command: process.execPath, prefixArgs: [cli], displayPath: 'fixture' };
const item = { id: key, agent: 'codex', at: Date.now(), state: 'running' };
let entry = { item, root: join(home, 'sessions'), filename, inode: 1, generation: {} };
const actions = [];
let job = { job:'1234abcd', pid: 234, startedAt: Date.now() };
const revoke = registerNativeFollowup(fake, '/fixture', async id => id === item.id ? entry : undefined,
  async () => item.agent === 'codex' ? { kind:'queue', target } : { kind:'attach', target, ...job },
  async (_, args) => { actions.push(args); return { code: actions.length === 1 ? 0 : null }; });
const server = fake.listen(0, '127.0.0.1');
await once(server, 'listening');
const send = (name, data, signal) => fetch('http://127.0.0.1:' + server.address().port + '/fixture/' + name, {
  method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data), signal });
const ticket = async () => (await (await send('inspect', { id:item.id })).json()).ticket;
let browser;
try {
  assert(indexedThread(entry));
  assert(!indexedThread({ ...entry, filename:cli }));
  await request('live', { agent:'codex', enabled:true }, 'PUT');
  for (let n=0; !nativeActivity().length && n<40; n++) await pause(100);
  assert.equal(nativeActivity()[0].id, key);
  assert.equal((await request('live/inspect', { id:key }, 'POST', { origin:'https://example.invalid' })).status,403);
  assert.equal((await request('live/open', { id:key })).status,200);
  const path = 'conversations/' + encodeURIComponent(key) + '/continue';
  const plan = await (await request(path, undefined, 'GET')).json();
  assert.equal(plan.active?.id,key);
  if (process.argv.includes('--codex-check')) {
    assert.equal((await (await request('live/inspect', { id:key })).json()).kind, 'queue');
    console.log('PASS installed Codex queue capability detection on an isolated thread index');
  }
  assert.equal((await request(path, { revision:plan.revision, agentId:'codex', model:'', cwd:home, permissionMode:'plan' })).status,409);
  const text = 'Follow "exactly" & keep\nline breaks';
  const action = { ticket:await ticket(), text, thread:randomUUID() };
  assert.deepEqual((await Promise.all([send('queue', action),send('queue', action)])).map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(actions,[['queue','--thread',id,'--message',text]]);
  assert.equal((await send('queue',{ticket:await ticket(), text})).status,409);
  const oldTurn = await ticket();
  entry = { ...entry, turn:'next' };
  assert.equal((await send('queue', {ticket:oldTurn, text:'new turn'})).status,409);
  const stale = await ticket();
  item.state='waiting';
  assert.equal((await send('queue',{ticket:stale,text:'no'})).status,409);
  item.state='running';
  const uncertain = { ticket:await ticket(), text:'delivery unknown' };
  assert.equal((await send('queue',uncertain)).status,502);
  assert.equal((await send('queue',uncertain)).status,409);
  assert.equal(actions.length,2);
  console.log('PASS exact thread, active native resume blocked, duplicate, wait, uncertain delivery and local-only boundary');
  if (process.argv.includes('--ui')) {
    browser = await chromium.launch({executablePath:resolveChromePath(),env:chromeEnv,headless:true});
    const page = await browser.newPage({ viewport:{width:1230,height:816} });
    page.setDefaultTimeout(12000);
    const sent = [];
    await page.route(local + '/api/**', route => {
      const req = route.request();
      if (new URL(req.url()).pathname.endsWith('/models')) return route.fulfill({json:{models:[]}});
      if (req.url().endsWith('/live/inspect')) return route.fulfill({json:{kind:'queue',ticket:'test'}});
      if (req.url().endsWith('/live/queue')) { sent.push(req.postDataJSON()); return route.fulfill({json:{queued:true}}); }
      return route.continue({headers:{...req.headers(),...headers}});
    });
    await page.goto(local+'/chat/shared');
    await page.getByRole('group',{name:'会话列表',exact:true}).getByRole('button',{name:'本机会话'}).click();
    await page.locator('[data-external-activity]').getByRole('button',{name:'跟进'}).click();
    const dialog = page.locator('[data-native-followup]');
    await dialog.getByRole('button', {name:'复制原会话 ID'}).waitFor();
    await dialog.locator('textarea').fill(text);
    assert.equal(sent.length,0);
    await dialog.getByRole('button',{name:'加入 Codex 队列'}).click();
    await dialog.getByText(/已加入队列/).waitFor();
    assert.deepEqual(sent,[{ticket:'test',text}]);
    await browser.close();
    console.log('PASS local follow-up dialog and explicit queue confirmation');
  }
  // Current Codex can put more than a tail window between task_started and
  // the user item, and wraps tool execution as custom_tool_call.
  const turnId = randomUUID();
  await appendFile(filename, line('event_msg',{type:'task_started',turn_id:turnId}) +
    line('response_item',{type:'message',role:'developer',content:'x'.repeat(110000)}) +
    line('event_msg',{type:'item_completed',turn_id:turnId,item:{type:'UserMessage'}}) +
    line('response_item',{type:'custom_tool_call',name:'exec'}));
  await request('live',{agent:'codex',enabled:false},'PUT');
  await request('live',{agent:'codex',enabled:true},'PUT');
  for(let n=0;n<40&&!nativeActivity().length;n++) await pause(100);
  assert.equal(nativeActivity().find(x=>x.id===key)?.state,'tool');
  if(process.argv.includes('--codex-check')) {
    assert.equal((await (await request('live/inspect',{id:key})).json()).kind,'queue');
  }
  assert.equal(nativeEvent('codex',line('response_item',{type:'custom_tool_call_output'})),'running');
  assert.equal(nativeEvent('codex',line('event_msg',{type:'item_completed',item:{type:'AgentMessage',phase:'final_answer'}})),'finished');
  console.log('PASS Codex large context, item_completed turn marker and custom tool events');
  await appendFile(filename,line('event_msg',{type:'permission_request'}));
  assert.equal((await (await request('live/inspect',{id:key})).json()).kind,'readonly');
  await request('live',{agent:'codex',enabled:false},'PUT');
  assert.equal((await request('live/inspect',{id:key})).status,409);
  item.agent='claude';
  item.id='claude:' + id;
  const row={...job,id:job.job,sessionId:id,state:'blocked',status:'waiting',kind:'background'};
  const jobs=(...rows)=>backgroundJob(JSON.stringify(rows),id);
  assert.deepEqual(jobs(row),job);
  for (const alt of [{state:'stopped'},{kind:'interactive'},{pid:null},{id:'wrong'},{sessionId:randomUUID()}]) assert(!jobs({...row,...alt}));
  assert(!jobs(row,row));
  const failed = { ...row, state:'failed', status:'idle' };
  assert(!jobs(failed));
  assert.deepEqual(backgroundJob(JSON.stringify([failed]),id,true),job);
  for(const alt of [{state:'stopped'},{kind:'interactive'},{pid:null},{status:'busy'}]) {
    assert(!backgroundJob(JSON.stringify([{...failed,...alt}]),id,true));
  }
  const project = join(home, 'claude', 'projects', 'isolated');
  await mkdir(project,{recursive:true});
  const event = value => JSON.stringify({ sessionId:id,timestamp:new Date().toISOString(),...value })+'\n';
  await writeFile(join(project,id+'.jsonl'), event({type:'user'}) +
    event({type:'assistant',isApiErrorMessage:true}) + event({type:'system',subtype:'turn_duration'}));
  await request('live',{agent:'claude',enabled:true},'PUT');
  for(let n=0;n<40&&!nativeActivity().some(x=>x.id===item.id);n++) await pause(100);
  assert.equal(nativeActivity().find(x=>x.id===item.id)?.state,'failed');
  await request('live',{agent:'claude',enabled:false},'PUT');
  console.log('PASS Claude API failures remain failed after turn_duration; stopped sessions excluded');
  const old = await ticket();
  job = { ...job, pid:235 };
  assert.equal((await send('attach', { ticket:old })).status,409);
  if (process.argv.includes('--pty')) {
    const controller = new AbortController();
    const response = await send('attach',{ticket:await ticket()},controller.signal);
    assert.equal(response.status,200);
    let token = '', output = '';
    const stream = readSseStream(response, frame => { token = frame.token || token; output += frame.text ?? ''; });
    try {
      for (let i=0; i<60 && !output.includes('attached'); i++) await pause(80);
      assert(output.includes('attached') && token);
      assert.equal((await send('input',{token:'wrong',text:'q'})).status,409);
      assert.equal((await send('input',{token,text:'x'})).status,204);
      for (let i=0; i<60 && !output.includes('acknowledged'); i++) await pause(80);
      assert(output.includes('acknowledged'));
      revoke('claude');
      await stream;
      assert.equal((await send('input',{token,text:'x'})).status,409);
    } finally { controller.abort(); await stream.catch(()=>{}); }
    console.log('PASS dedicated PTY roundtrip, token isolation and disconnect on revocation');
  }
  console.log('PASS exact Claude UUID, job, kind, live process, stopped and changed PID');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  revoke('claude');
  server.closeAllConnections();
  server.close();
  registry.disposeAll();
  await close();
}
// Allow normal exit to catch Windows reader handles retained after detach.
