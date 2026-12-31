import { pickEnum } from './lib/enum-select.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

// ConPTY's output worker inherits execArgv and cannot start with --input-type.
assert.ok(process.platform !== 'win32' || !process.execArgv.some(arg => /^--input-type(?:=|$)/.test(arg)),
  'Run npm run verify:remote-chat so the Windows ConPTY worker can start.');

// Uses an isolated host database and replaces Agent execution with a scripted reply.
// The browser still loads Clab's production assets and sends through the real chat route.
process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-remote-chat-'));
process.env.CLAB_LOCAL_TOKEN = 'remote-chat-verifier-local-token';
process.env.PORT = '0';
process.env.CLAB_HOST = '127.0.0.1';

// Choose a fixture port without taking over the desktop app's remote listener.
const portProbe = createServer().listen(0, '127.0.0.1');
await once(portProbe, 'listening');
const fixturePort = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
register('./lib/remote-chat-port.mjs', import.meta.url, {
  data: { url: new URL('../shared/remote-chat.ts', import.meta.url).href, port: fixturePort },
});
const { REMOTE_CHAT_LOCAL_ORIGIN: remote } = await import('../shared/remote-chat.ts');
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
let agentRequest;
const searches = [];
const refreshCalls = [];
const refreshChecks = [];
const revisedSource = 'https://example.org/source-2025';
const researchProviders = [];
const trialCalls = [];
let finishReview = false;
const project = join(process.env.CLAB_DATA_DIR, 'workspace-fixture');
await mkdir(project);
await writeFile(join(project, 'probe.txt'), 'Original workspace text.\n');
const git = (...args) => execFileSync('git', args, { cwd: project, windowsHide: true });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Clab test');
git('config', 'user.email', 'test@example.invalid');
git('add', 'probe.txt');
git('-c', 'user.name=Clab test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'workspace fixture');
git('branch', 'test-branch');
const web = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end('<button style="position:absolute;left:90px;top:75px;width:160px;height:60px" onclick="this.textContent=\'Clicked on host\';document.body.style.background=\'green\'">Host page</button>');
}).listen(0, '127.0.0.1');
await once(web, 'listening');
registry.prewarm = () => {};
registry.probeAll = async () => [];
registry.needsProbe = () => false;
const getAgent = registry.get.bind(registry);
registry.get = id => {
  const agent = getAgent(id);
  return agent && { ...agent, status: { ...agent.status, availability: 'ready' } };
};
registry.stream = async function* (id, options) {
  agentRequest = { id, ...options };
  if (options.prompt.includes('Pilot research fixture')) {
    let kind;
    let content;
    if (options.liveWebSearch) {
      kind = 'search';
      content = JSON.stringify({ sources: [{
        url: 'https://example.org/pilot', title: 'Pilot study', excerpt: 'Pilot data found.', finding: 'The finding.',
      }], gaps: '' });
    } else if (options.prompt.includes('"assignments"')) {
      kind = 'plan';
      content = '{"assignments":[{"agentId":"gemini","subtask":"Find the original study","acceptance":"Cite the original"}]}';
    } else if (options.prompt.includes('【验收条件】')) {
      kind = 'review';
      content = '{"assessment":"The evidence supports the finding.","followUp":""}';
    } else if (options.prompt.includes('<report-data>')) {
      kind = 'report-check';
      content = '{"issues":[]}';
    } else {
      kind = 'report';
      content = '【报告正文】\nPilot research result [[S1]].';
    }
    trialCalls.push({ id, kind, model: options.model, sessionId: options.sessionId, prompt: options.prompt });
    yield { type: 'text', content };
    yield { type: 'done', tokens: id === 'gemini' && kind === 'review' && options.prompt.includes('fixture 2') ? undefined : id === 'codex' ? 50 : 80 };
    return;
  }
  if (options.sessionId === 'original-research') {
    researchProviders.push(id);
    if (options.liveWebSearch && options.prompt.includes('打开并读取这一个来源')) {
      refreshCalls.push(options.prompt);
      yield { type: 'text', content: JSON.stringify({ sources: [{
        url: revisedSource, title: 'Revised study', excerpt: 'The estimate was 30%.', finding: '30%',
      }] }) };
    } else if (options.liveWebSearch) {
      searches.push(options.prompt);
      if (searches.length === 1 && !options.signal.aborted) {
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      }
      if (options.signal.aborted) return;
      yield { type: 'text', content: JSON.stringify({ sources: [{
        url: 'https://example.org/source', title: 'Study', excerpt: 'The estimate was 40%.', finding: '40%',
      }, {
        url: 'https://example.org/methods', title: 'Methods', excerpt: 'Each tow lasted two minutes.', finding: 'Two minutes',
      }], gaps: '' }) };
    } else if (options.prompt.includes('<report-data>')) {
      const payload = JSON.parse(options.prompt.match(/<report-data>\n([\s\S]*?)\n<\/report-data>/)[1]);
      const changed = payload.evidence.flat().some(source => source.title === 'Revised study');
      if (changed) refreshChecks.push(payload.blocks.map(block => block.text));
      const stale = changed && payload.blocks.find(block => block.text.includes('The estimate was 40% [[S1]].'));
      const content = stale ? JSON.stringify({ issues: [{ block: stale.id, quote: 'The estimate was 40% [[S1]].',
        reason: 'Revised data', replacement: 'The estimate was 30% [[S1]].' }] }) : options.prompt.includes('[[S99]]')
        ? '{"issues":[{"block":1,"quote":"[[S99]]","reason":"The source identifier is invalid.","replacement":"[[S1]]"}]}'
        : '{"issues":[]}';
      yield { type: 'text', content };
    } else if (finishReview && options.prompt.includes('【验收条件】')) {
      yield { type: 'text', content: '{"assessment":"The original data supports the answer.","followUp":""}' };
    } else {
      yield { type: 'text', content: '【报告正文】\nResearch report with source [[S99]]. The estimate was 40% [[S1]]. Each tow lasted two minutes [[S2]].' };
    }
    yield { type: 'done' };
    return;
  }
  yield { type: 'text', content: 'Reply from original host.' };
  yield { type: 'done' };
};

const now = new Date().toISOString();
db.createSession({
  id: 'original-thread', title: 'Original host thread', agent_id: 'codex', model: '',
  sdk_session_id: 'fixture-resume-token', kind: 'direct', agent_ids: null, orchestration: null,
  cwd: project, system_prompt: 'Original instructions', created_at: now, updated_at: now,
});
db.createSession({
  id: 'original-group', title: 'Original host group', agent_id: null, model: '',
  sdk_session_id: null, kind: 'group', agent_ids: '["codex"]', orchestration: 'broadcast',
  cwd: process.cwd(), created_at: now, updated_at: now,
});
db.createSession({
  id: 'original-research', title: 'Research fixture', agent_id: null, model: 'default-model',
  sdk_session_id: null, kind: 'group', agent_ids: '["deepseek-harness","codex"]', orchestration: 'research',
  // This case expects only the member that can enforce read-only access.
  permission_mode: 'plan',
  cwd: project, created_at: now, updated_at: now,
});
for (const [role, content] of [['user', 'Existing question.'], ['assistant', 'Existing answer.']]) {
  db.createMessage({
    id: 'fixture-' + role, session_id: 'original-thread', role, content, model: null,
    author_agent_id: role === 'assistant' ? 'codex' : null, created_at: now, tool_calls: null,
  });
}

const server = startServer();
if (!server.listening) await once(server, 'listening');
const local = `http://127.0.0.1:${server.address().port}`;
const admin = (method, path, body) => fetch(local + path, {
  method,
  headers: { 'Content-Type': 'application/json', 'x-clab-token': process.env.CLAB_LOCAL_TOKEN },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const browser = await chromium.launch({ executablePath: resolveChromePath() });
let failed = false;
try {
  assert.equal((await fetch(local + '/api/remote-access')).status, 401);
  const initial = await (await admin('GET', '/api/remote-access')).json();
  assert.equal(initial.enabled, false);
  const enabled = await admin('PUT', '/api/remote-access', { enabled: true });
  assert.equal(enabled.status, 200, await enabled.text());
  assert.equal((await fetch(remote + '/api/sessions/original-thread', {
    headers: { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN },
  })).status, 401);

  const { url } = await (await admin('POST', '/api/remote-access/pair', { sessionId: 'original-thread' })).json();
  const pairUrl = new URL(url);
  assert.equal(pairUrl.pathname, '/remote/chat/original-thread');
  const code = new URLSearchParams(pairUrl.hash.slice(1)).get('pair');
  assert.equal((await fetch(remote + '/api/remote/pair', {
    method: 'POST', headers: { Origin: 'https://other.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  })).status, 403);

  const remoteContext = await browser.newContext();
  const page = await remoteContext.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => console.error('Browser:', error.message));
  page.on('response', response => {
    if (response.request().resourceType() === 'script' && response.status() >= 400) {
      console.error(`Script ${new URL(response.url()).pathname}: HTTP ${response.status()}`);
    }
  });
  const pairingPage = await page.goto(url);
  assert.equal(pairingPage?.status(), 200);
  await page.getByText('为设备起名（选填）', { exact: true }).click();
  await page.getByRole('textbox', { name: '设备名称' }).fill('Second computer');
  await page.getByRole('button', { name: '配对并打开会话' }).click();
  await page.getByText('Existing answer.', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '');
  const sidebar = page.locator('.split #sidebar');
  const original = sidebar.getByRole('button', { name: /Original host thread/ });
  await original.waitFor();
  assert.equal(await original.getAttribute('aria-current'), 'true');
  assert.ok(await page.locator('#thread').isVisible());
  const input = page.locator('#text');
  await input.fill('Unsent on this computer');
  await sidebar.getByRole('button', { name: /Original host group/ }).click();
  assert.equal(await input.inputValue(), '');
  await original.click();
  assert.equal(await input.inputValue(), 'Unsent on this computer');
  await page.setViewportSize({width: 390, height: 844});
  await sidebar.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(), 'Unsent on this computer');
  await page.setViewportSize({width: 960, height: 740});
  await sidebar.waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await sidebar.locator('#tasks').click();
  await page.getByText('报告与交付物', {exact:true}).waitFor();
  await original.click();
  await page.locator('#thread').getByText('Existing answer.', {exact:true}).waitFor();
  assert.equal(await input.inputValue(), 'Unsent on this computer');
  await input.fill('');
  await page.setViewportSize({width:1280,height:800});
  await page.locator('#full-mode').click();
  await page.getByRole('textbox', {name:'续聊消息'}).waitFor();
  await page.getByRole('link', {name:'返回 Clab Connect'}).click();
  await original.waitFor();
  await page.locator('#full-mode').click();
  await page.getByRole('textbox', {name:'续聊消息'}).waitFor();
  console.log('PASS paired web sidebar, deep link, narrow resize, task and draft isolation, full mode round trip');
  const cookies = await remoteContext.cookies(remote);
  const deviceCookie = cookies.find(cookie => cookie.name === 'clab_remote');
  assert.ok(deviceCookie?.httpOnly && deviceCookie.sameSite === 'Strict');
  const persisted = await readFile(join(process.env.CLAB_DATA_DIR, 'remote-chat.json'), 'utf8');
  assert.ok(!persisted.includes(deviceCookie.value) && !persisted.includes(code));
  const { devices } = await (await admin('GET', '/api/remote-access')).json();
  assert.equal(devices[0]?.name, 'Second computer');
  assert.equal('hash' in devices[0], false);

  // The same paired browser on a narrow viewport should open the common phone UI.
  const phone = await remoteContext.newPage();
  await phone.setViewportSize({ width: 320, height: 660 });
  await phone.goto(remote + '/remote/chat/original-thread');
  await phone.locator('#thread .message').first().waitFor();
  await phone.locator('#text').fill('Only a draft');
  await phone.locator('#back').click();
  await phone.locator('#dock').waitFor();
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 320);
  await phone.getByRole('button', { name: /Original host thread/ }).click();
  await phone.getByText('Existing answer.', { exact: true }).waitFor();
  assert.equal(await phone.locator('#text').inputValue(), 'Only a draft');
  const unsafeChoice = await phone.evaluate(async () => (await fetch('/api/remote/phone', {
    method:'POST', headers:{ 'Content-Type':'application/json' },
    body:JSON.stringify({ action:'manage-session', operation:'delete', sessionId:'original-thread' }),
  })).json());
  assert.ok(unsafeChoice.error);
  await phone.close();

  const pairedStatus = path => page.evaluate(async url => (await fetch(url, { signal: AbortSignal.timeout(5000) })).status, path);
  assert.equal(await pairedStatus('/api/remote-access'), 404);
  assert.equal(await pairedStatus('/api/remote-access/ssh-hosts'), 404);
  assert.equal(await pairedStatus('/api/fleet/hosts'), 404);
  assert.equal(await pairedStatus('/api/fleet/peer/snapshot'), 404);
  for (const path of ['/api/fleet/peer/dispatch', '/api/session-transfer/peer/export']) {
    assert.equal(await page.evaluate(async url => (await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).status, path), 404);
  }
  assert.equal(await pairedStatus('/api/fs/read?path=private'), 404);
  assert.equal(await pairedStatus('/api/remote/workspace/files'), 403);
  assert.equal(await pairedStatus('/api/remote/workspace/git/status'), 403);
  assert.equal(await pairedStatus('/api/remote/workspace/git/pull-requests'), 403);
  assert.equal(await page.evaluate(async code => (await fetch('/api/remote/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  })).status, code), 401);

  const sessionsBeforeReply = db.getAllSessions().length;
  await page.getByRole('textbox', { name: '续聊消息' }).fill('Continue on another computer.');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText('Reply from original host.', { exact: true }).waitFor();
  assert.equal(agentRequest.id, 'codex');
  assert.equal(agentRequest.sessionId, 'original-thread');
  assert.equal(agentRequest.resumeToken, 'fixture-resume-token');
  assert.equal(agentRequest.systemPrompt, 'Original instructions');
  assert.equal(db.getAllSessions().length, sessionsBeforeReply);

  await page.reload();
  await page.getByText('Reply from original host.', { exact: true }).waitFor();
  const hosted = await (await admin('GET', '/api/sessions/original-thread')).json();
  assert.equal(hosted.messages.at(-1)?.content, 'Reply from original host.');
  await page.getByRole('button', { name: 'Original host group' }).click();
  await page.getByRole('textbox', { name: '续聊消息' }).fill('Continue the original group.');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText('Reply from original host.', { exact: true }).waitFor();
  assert.equal(agentRequest.sessionId, 'original-group');
  assert.ok(db.getMessagesBySession('original-group').some(message => message.content === 'Continue the original group.'));

  await page.getByRole('button', { name: 'Research fixture' }).click();
  const composer = page.getByRole('textbox', { name: '续聊消息' });
  await composer.fill('你好！');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText(/你好！把想查证的问题/).waitFor();
  assert.deepEqual(researchProviders, []);
  assert.equal((await (await admin('GET', '/api/research/original-research')).json()).task, null);
  await page.reload();
  await page.getByText(/你好！把想查证的问题/).waitFor();
  await composer.fill('Initial research scope.');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText(/研究进行中|正在研究/).waitFor();
  await composer.fill('Independent queued research.');
  const researchSummary = page.locator('[data-research-activity] > summary');
  await researchSummary.click();
  await page.getByRole('button', { name: '排队下一项' }).click();
  await page.getByRole('list', { name: '待办研究任务' }).getByText('Independent queued research.').waitFor();
  await page.reload();
  await researchSummary.click();
  await page.getByRole('list', { name: '待办研究任务' }).getByText('Independent queued research.').waitFor();
  await composer.fill('Correct the scope to peer-reviewed articles.');
  await page.getByRole('button', { name: '纠正当前方向' }).click();
  await page.getByText('Research report with source', { exact: false }).first().waitFor();
  await page.getByRole('list', { name: '待办研究任务' }).waitFor({ state: 'hidden' });
  assert.equal(searches.length, 3);
  assert.ok(researchProviders.length && researchProviders.every(id => id === 'codex'));
  assert.match(searches[1], /Initial research scope\.[\s\S]*【最新方向修正】\s*Correct the scope/);
  assert.match(searches[2], /【本次请求】\s*Independent queued research\./);
  assert.deepEqual(db.getMessagesBySession('original-research').filter(m => m.role === 'user').map(m => m.content),
    ['你好！', 'Initial research scope.', 'Correct the scope to peer-reviewed articles.', 'Independent queued research.']);
  finishReview = true;
  if (!await researchSummary.evaluate(summary => summary.parentElement.open)) await researchSummary.click();
  await page.getByRole('button', { name: '继续研究' }).click();
  await page.getByText('研究已完成').waitFor();
  assert.equal(searches.length, 3, 'Continuing a remote task reuses its finished search');
  const corrected = db.getMessagesBySession('original-research').filter(m => m.author_agent_id && m.content.includes('Research report with source'));
  assert.equal(corrected.length, 2, 'Verified corrections update the two original reports in place');
  assert.ok(corrected.every(m => m.content.includes('[S1](https://example.org/source)') && !m.content.includes('报告草稿') &&
    JSON.parse(m.blocks).some(block => block.type === 'text' && block.text.includes('[S1](https://example.org/source)'))));
  await page.locator(`[data-message-id="${corrected.at(-1).id}"] [data-clab-url="https://example.org/source"]`).first().waitFor();

  const snapshot = async () => (await admin('GET', '/api/research/original-research')).json();
  const beforeRefresh = (await snapshot()).task;
  await page.getByRole('button', { name: '更新证据', exact: true }).click();
  await page.getByRole('textbox', { name: '新版原文地址（留空重读原址）' }).fill(revisedSource);
  await page.getByRole('button', { name: '更新并复核', exact: true }).click();
  await page.locator(`[data-message-id="${corrected.at(-1).id}"] [data-clab-url="${revisedSource}"]`).first().waitFor();
  const afterRefresh = (await snapshot()).task;
  assert.equal(afterRefresh.reportMessageId, beforeRefresh.reportMessageId);
  assert.notEqual(afterRefresh.sources[0].version, beforeRefresh.sources[0].version);
  assert.equal(afterRefresh.sources[1].version, beforeRefresh.sources[1].version);
  assert.equal(refreshCalls.length, 1);
  assert.equal(searches.length, 3);
  assert.equal(refreshChecks.length, 2);
  assert.ok(refreshChecks.flat().every(text => !text.includes('Each tow')));
  assert.match(db.getMessage(afterRefresh.reportMessageId).content, /The estimate was 30% .*Each tow lasted two minutes/);
  assert.equal((await admin('POST', `/api/research/original-research/task/${beforeRefresh.id}/evidence`,
    { sourceId: 'S1', version: beforeRefresh.sources[0].version, url: revisedSource })).status, 409);

  const countBeforeTrial = db.getMessagesBySession('original-research').length;
  db.updateSession('original-research', { group_memory: 'Pilot lab memory held constant.' });
  await page.getByRole('button', { name: '智能体协作', exact: true }).click();
  const lab = page.getByRole('dialog', { name: '智能体协作' });
  await lab.getByText('实验模型与分工', { exact: true }).click();
  await lab.getByRole('textbox', { name: /GPT 模型 ID/ }).fill('gpt-5.4');
  await lab.getByRole('textbox', { name: /Gemini 模型 ID/ }).fill('gemini-2.5-pro');
  await lab.getByRole('textbox', { name: '同一批任务' }).fill('Pilot research fixture 1\nPilot research fixture 2');
  await lab.getByRole('textbox', { name: '验收标准' }).fill('Check the primary source.');
  await lab.getByRole('button', { name: '保存分工' }).click();
  await lab.getByText('分工已保存。').waitFor();
  await lab.getByRole('button', { name: '开始对照' }).click();
  const resultA = lab.getByRole('region', { name: '组合 A 结果' });
  const resultB = lab.getByRole('region', { name: '组合 B 结果' });
  await resultA.getByRole('button', { name: '标为达标', exact: true }).waitFor();
  assert.equal(trialCalls.length, 20);
  const callsByRun = [...Map.groupBy(trialCalls, call => call.sessionId).values()];
  assert.deepEqual(callsByRun.map(calls => calls.find(call => call.kind === 'review').id), ['codex', 'gemini', 'gemini', 'codex']);
  assert.ok(trialCalls.every(call => call.model === (call.id === 'codex' ? 'gpt-5.4' : 'gemini-2.5-pro')));
  assert.ok(trialCalls.every(call => call.prompt.includes('Pilot lab memory held constant.') && call.prompt.includes('Check the primary source.')));
  assert.equal(db.getMessagesBySession('original-research').length, countBeforeTrial, 'Trials do not write to the group transcript');
  await resultA.getByText('280', { exact: true }).waitFor();
  await resultB.getByText('340', { exact: true }).waitFor();
  await resultA.getByText('查看结果', { exact: true }).click();
  await resultA.getByText(/Pilot research result/).waitFor();
  await resultA.getByRole('button', { name: '标为达标', exact: true }).click();
  await resultB.getByRole('button', { name: '标为未达标', exact: true }).click();
  await lab.getByRole('button', { name: 'Pilot research fixture 2', exact: true }).click();
  await resultB.getByText('260（部分未上报）', { exact: true }).waitFor();
  await resultA.getByRole('button', { name: '标为达标', exact: true }).click();
  await resultB.getByRole('button', { name: '标为未达标', exact: true }).click();
  await lab.getByRole('textbox', { name: '适用条件和经验' }).fill('Keep GPT on evidence review for these tasks.');
  await lab.getByRole('button', { name: '追加到协作指令' }).click();
  await lab.getByText('已追加到协作指令：组合 A').waitFor();
  const learned = db.getSession('original-research').group_memory;
  assert.match(learned, /Pilot lab memory held constant[\s\S]*2\/2 项达标[\s\S]*Keep GPT/);
  await page.reload();
  await page.getByRole('button', { name: '智能体协作', exact: true }).click();
  await lab.getByRole('button', { name: '对照结果' }).click();
  await lab.getByText('已追加到协作指令：组合 A').waitFor();
  await lab.getByRole('button', { name: '关闭智能体协作' }).click();
  await composer.fill('Pilot research fixture follow-up.');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText(/Pilot research result/).first().waitFor();
  const pilotSummary = page.locator('[data-research-task] [data-research-activity] > summary[title="Pilot research fixture follow-up."]');
  await pilotSummary.filter({ hasText: '研究已完成' }).waitFor();
  assert.deepEqual(trialCalls.slice(20).map(call => [call.kind, call.id]),
    [['plan', 'codex'], ['search', 'gemini'], ['review', 'codex'], ['report', 'codex'], ['report-check', 'codex']]);

  const workLink = await (await admin('POST', '/api/remote-access/pair', {
    sessionId: 'original-thread', workspace: true, previewPort: web.address().port,
  })).json();
  await page.goto(workLink.url);
  await page.getByRole('button', { name: '配对并打开会话' }).click();
  await page.locator('#full-mode').click();
  await page.getByRole('button', { name: '开发工作区' }).click();
  await page.getByRole('button', { name: 'probe.txt' }).click();
  const editor = page.getByRole('textbox', { name: '原主机文件内容' });
  assert.equal(await editor.inputValue(), 'Original workspace text.\n');
  await editor.fill('Edited from another computer.\n');
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/remote/workspace/file?') && r.request().method() === 'PUT'),
    page.getByRole('button', { name: '保存文件' }).click(),
  ]);
  assert.equal(saved.status(), 200);
  assert.equal(await readFile(join(project, 'probe.txt'), 'utf8'), 'Edited from another computer.\n');
  assert.equal(await pairedStatus('/api/remote/workspace/file?path=../chat.db'), 404);
  await page.getByRole('button', { name: '改动', exact: true }).click();
  await page.getByRole('button', { name: 'probe.txt', exact: true }).click();
  const addedLine = page.locator('[data-workspace-diff-view] [data-kind="add"]').filter({ hasText: 'Edited from another computer.' });
  await addedLine.waitFor();
  await page.getByRole('button', { name: '暂存块 1', exact: true }).click();
  await page.getByRole('heading', { name: '已暂存', exact: true }).locator('..').getByText('1', { exact: true }).waitFor();
  assert.equal(git('show', ':probe.txt').toString().trim(), 'Edited from another computer.');
  await page.getByRole('button', { name: '取消暂存文件', exact: true }).click();
  await page.getByRole('heading', { name: '未暂存', exact: true }).locator('..').getByText('1', { exact: true }).waitFor();
  assert.equal(git('diff', '--cached', '--name-only').toString().trim(), '');
  await page.getByRole('button', { name: '暂存文件', exact: true }).click();
  await page.getByRole('textbox', { name: '提交信息' }).fill('Remote staged fixture');
  await page.getByRole('button', { name: '提交暂存区', exact: true }).click();
  await page.getByText('当前没有未提交的改动。').waitFor();
  assert.equal(git('log', '-1', '--format=%s').toString().trim(), 'Remote staged fixture');
  await page.getByText('分支和提交', { exact: true }).click();
  await page.getByRole('button', { name: /Remote staged fixture/ }).click();
  await addedLine.waitFor();
  await pickEnum(page.getByRole('combobox', { name: '本地分支' }), 'test-branch');
  await page.getByRole('button', { name: '切换分支', exact: true }).click();
  await page.getByRole('dialog', { name: '切换工作区分支' }).getByRole('button', { name: '切换分支', exact: true }).click();
  await page.getByText(/^test-branch [a-f0-9]{8}$/).waitFor();
  assert.equal(git('branch', '--show-current').toString().trim(), 'test-branch');
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: 'probe.txt', exact: true }).click();
  assert.equal(await editor.inputValue(), 'Original workspace text.\n');

  await page.getByRole('button', { name: '终端', exact: true }).click();
  const [terminalStart] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/remote/workspace/terminal/start'),
    page.getByRole('button', { name: '连接原主机终端' }).click(),
  ]);
  assert.equal(terminalStart.status(), 200, await terminalStart.text());
  const terminal = await terminalStart.json();
  assert.equal(terminal.running, true);
  assert.equal(terminal.pty, true, 'Expected an interactive PTY');
  await page.locator('[data-remote-terminal] .xterm').waitFor();
  // Escape the underscore so the marker can only match command output.
  const command = process.platform === 'win32' ? 'echo CLAB_WORKSPACE^_OK' : 'echo CLAB_WORKSPACE\\_OK';
  await page.evaluate(async command => {
    const request = await fetch('/api/remote/workspace/terminal/input', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: command + '\r' }), signal: AbortSignal.timeout(5000),
    });
    if (!request.ok) throw new Error(`Host did not accept terminal input (HTTP ${request.status})`);
  }, command);
  await page.locator('[data-remote-terminal]').getByText(/CLAB_WORKSPACE_OK/).first().waitFor();
  const [terminalStop] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/remote/workspace/terminal/stop'),
    page.getByRole('button', { name: '关闭终端' }).click(),
  ]);
  assert.equal(terminalStop.status(), 200);
  assert.equal(await pairedStatus('/api/remote/workspace/terminal/events'), 404);
  console.log('Workspace branch switch and PTY start, output and stop passed');

  await page.getByRole('button', { name: '预览', exact: true }).click();
  await page.getByRole('button', { name: /打开原主机端口/ }).click();
  await page.getByRole('button', { name: '原主机网页画面' }).waitFor();
  const framesDiffer = await page.evaluate(async () => {
    const frame = async () => {
      for (let i = 0; i < 10; i++) {
        const res = await fetch('/api/remote/workspace/preview/frame', { signal: AbortSignal.timeout(5000) });
        if (res.ok && res.status !== 204) return new Uint8Array(await res.arrayBuffer());
        if (res.status !== 204) return null;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return null;
    };
    const before = await frame();
    const action = await fetch('/api/remote/workspace/preview/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'click', x: .13, y: .13 }),
      signal: AbortSignal.timeout(5000),
    });
    const after = await frame();
    return Boolean(action.ok && before && after && (before.length !== after.length || before.some((v, i) => v !== after[i])));
  });
  assert.equal(framesDiffer, true);
  console.log('Workspace preview opened and updated after a remote click');

  const { devices: authorized } = await (await admin('GET', '/api/remote-access')).json();
  assert.equal(authorized.length, 1);
  assert.equal(authorized[0].workspace.root.toLowerCase(), project.toLowerCase());
  assert.equal((await admin('DELETE', `/api/remote-access/devices/${authorized[0].id}`)).status, 200);
  assert.equal(await pairedStatus('/api/sessions/original-thread'), 401);
  assert.equal(await pairedStatus('/api/remote/workspace/terminal/events'), 401);
  assert.equal(await pairedStatus('/api/remote/workspace/preview/frame'), 401);
  assert.equal(await pairedStatus('/api/remote/workspace/git/status'), 401);
  assert.equal(await pairedStatus('/api/remote/workspace/git/pull-requests'), 401);
  await page.reload();
  await page.getByRole('heading', { name: '连接这台设备' }).waitFor();
  console.log('Revoked device lost chat and workspace access and returned to pairing');

  // Simulate the headers from a localhost HTTPS reverse proxy.
  const httpsOrigin = 'https://clab.example.test';
  assert.equal((await admin('PUT', '/api/remote-access', { enabled: true, origin: httpsOrigin })).status, 200);
  assert.equal((await fetch(remote + '/api/remote/session')).status, 421);
  const httpsLink = new URL((await (await admin('POST', '/api/remote-access/pair')).json()).url);
  assert.equal(httpsLink.origin, httpsOrigin);
  const httpsPair = await fetch(remote + '/api/remote/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Host': httpsLink.host, Origin: httpsOrigin },
    body: JSON.stringify({ code: new URLSearchParams(httpsLink.hash.slice(1)).get('pair') }),
  });
  assert.equal(httpsPair.status, 200);
  assert.match(httpsPair.headers.get('set-cookie'), /^__Host-clab_remote=.*; Secure;/);
  await admin('PUT', '/api/remote-access', { enabled: false });
  console.log('Remote pairing, workspace file/Git/terminal/live preview, Research queue and steering, and device revocation passed');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await admin('PUT', '/api/remote-access', { enabled: false }).catch(() => {});
  await browser.close();
  server.closeAllConnections();
  server.close();
  web.closeAllConnections();
  web.close();
}
process.exit(failed ? 1 : 0);
