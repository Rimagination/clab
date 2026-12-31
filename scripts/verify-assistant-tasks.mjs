// node --import tsx scripts/verify-assistant-tasks.mjs [--ui]
// 独立数据目录，真实 HTTP、任务执行、存储、暂停与切换。仅替换模型和探测。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.ts';
import { CLAB_CONTROL_BASE_PATH, CLAB_CALLER_SESSION_HEADER, CLAB_CONTROL_TOKEN_HEADER, CLAB_CONTROL_TOKEN_ENV } from '../shared/assistant-control.ts';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';

const root = await mkdtemp(join(tmpdir(), 'clab-assistant-tasks-'));
const ui = process.argv.includes('--ui');
process.env.CLAB_DATA_DIR = root;
process.env.CLAB_EXT_HOME = join(root, 'home');
await mkdir(process.env.CLAB_EXT_HOME);
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
process.env.CLAB_AUTO_REFLECT = '0';
if (ui) delete process.env[CLAB_LOCAL_TOKEN_ENV];
else process.env[CLAB_LOCAL_TOKEN_ENV] = 'isolated-ui-test';
const { app } = await import('../server/index.ts');
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { runHub } = await import('../server/run-hub.ts');
const { setDelegationLink } = await import('../server/assistant/session-links.ts');
const control = await import('../server/assistant-control.ts');
const agents = registry.list().filter(a => ['codex', 'antigravity'].includes(a.id))
  .map(a => ({ ...a, status: { ...a.status, availability: 'ready' } }));
const registryGet = registry.get.bind(registry);
registry.list = () => agents;
registry.get = id => agents.find(a => a.id === id) ?? registryGet(id);
registry.prewarm = () => {};
registry.needsProbe = () => false;
registry.probeAll = async () => agents;
registry.ensureProbedInBackground = () => {};
const calls = [];
const hold = new Set();
let fail = false;
registry.stream = async function* (agentId, ctx) {
  calls.push({ agentId, session: ctx.sessionId, prompt: ctx.prompt, mode:ctx.permissionMode });
  if (fail) {
    fail = false;
    yield { type: 'error', message: 'fixture failure' };
    return;
  }
  const reply = ctx.prompt.includes('只限周报，其他场景照常')
    ? '明白，范围只限周报。\n建议记住「项目周报先写结论」'
    : ctx.prompt.includes('我想和你核对这条判断') ? '这是只针对周报，还是所有材料？' : '已收到。';
  yield { type: 'text', content: reply };
  if (hold.has(ctx.sessionId) || (ctx.sessionId !== ASSISTANT_SESSION_ID && ctx.prompt.includes('保持运行') &&
      !calls.slice(0, -1).some(c => c.session === ctx.sessionId))) {
    if (!ctx.signal.aborted) await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
    return;
  }
  yield { type: 'done' };
};

const server = app.listen(0, '127.0.0.1');
if (!server.listening) await once(server, 'listening');
control.setAssistantControlHost(server.address().port, '127.0.0.1');
const base = 'http://127.0.0.1:' + server.address().port;
const endpoint = '/api/assistant/tasks';
const local = ui ? {} : { [CLAB_TOKEN_HEADER]: process.env[CLAB_LOCAL_TOKEN_ENV] };
const master = control.clabMcpServerSpec().secretEnv[CLAB_CONTROL_TOKEN_ENV];
const request = async (path, data, expected = 200, headers = local) => {
  const response = await fetch(base + path, {
    headers: { ...headers, 'Content-Type': 'application/json' },
    method: data ? 'POST' : 'GET', body: JSON.stringify(data), signal: AbortSignal.timeout(12000),
  });
  const text = await response.text();
  assert.equal(response.status, expected, path + ' ' + response.status + ' ' + text.slice(0, 800));
  return expected === 200 ? JSON.parse(text) : undefined;
};
const delegate = async (title, message, parent) => {
  const result = await request(CLAB_CONTROL_BASE_PATH + '/sessions', { agentId: 'codex', title, message }, 200,
    parent ? { [CLAB_CALLER_SESSION_HEADER]: parent, [CLAB_CONTROL_TOKEN_HEADER]: control.deriveCallerToken(parent) }
      : { [CLAB_CONTROL_TOKEN_HEADER]: master });
  assert.equal(result.started, !!message, result.error);
  return result.session.id;
};
const task = async (id, state) => {
  let item;
  for (let i = 0; i < 80; i++) {
    item = (await request(endpoint)).tasks.find(t => t.id === id);
    if (item && (!state || item.status === state)) return item;
    await delay(80);
  }
  assert.fail('expected ' + state + ' for ' + id + ', got ' + JSON.stringify(item));
};
const act = (action, entries, extra = {}, status = 200) =>
  request(endpoint, { action, targets: entries.map(({ id, version }) => ({ id, version })), ...extra }, status);
let browser;
let failed = false;
try {
  const assistantInList = async () => (await request('/api/sessions')).sessions.find(s => s.id === ASSISTANT_SESSION_ID);
  const rootSession = await assistantInList();
  assert.equal(rootSession?.pinned, 1, '首次加载会话列表时默认置顶我的助理');
  const other = db.createSession({ ...rootSession, id: 'other', title: '普通会话', agent_id: 'codex', pinned: 0 });
  setDelegationLink(other.id, ASSISTANT_SESSION_ID);
  if (!ui) await request(endpoint, undefined, 401, { [CLAB_CONTROL_TOKEN_HEADER]: master });
  assert.deepEqual((await request(endpoint)).tasks, []);
  const p = await delegate('主分支', '保持运行，检查需求');
  assert.equal(calls.at(-1).mode,'plan');
  db.updateSession(ASSISTANT_SESSION_ID,{permission_mode:'bypassPermissions'});
  const c = await delegate('下级成员', '保持运行，修复错误', p);
  assert.equal(db.getSession(c).permission_mode,'plan','active callers retain the mode they started with');
  db.updateSession(ASSISTANT_SESSION_ID,{permission_mode:'plan'});
  const parent = await task(p, 'running');
  const child = await task(c, 'running');
  assert.equal(parent.parentId, ASSISTANT_SESSION_ID);
  assert.equal(child.parentId, p);
  assert.ok(child.elapsedMs >= 0);
  await act('stop', [parent, { id: other.id }], {}, 403);
  await act('stop', [parent, { ...child, version: 'stale' }], {}, 409);
  assert.equal((await task(p)).status, 'running');
  console.log('✓ 真实父子层级、用时、通信关系隔离、批量预检和版本校验');
  await act('pause', [parent, child]);
  const paused = await Promise.all([task(p, 'paused'), task(c, 'paused')]);
  assert.equal(paused[1].title, '下级成员');
  await act('stop', [parent], {}, 409);
  hold.add(p);
  hold.add(c);
  await act('resume', paused);
  const resumed = await Promise.all([task(p, 'running'), task(c, 'running')]);
  assert.ok(calls.some(call => call.session === c && call.prompt.includes('原任务') && call.prompt.includes('修复错误')));
  await act('supplement', [resumed[1]], { message: '增加断言' });
  assert.equal((await request('/api/sessions/' + c + '/followups')).items[0].message, '增加断言');
  await act('stop', resumed);
  hold.clear();
  await Promise.all([task(p, 'stopped'), task(c, 'stopped')]);
  console.log('✓ 暂停全部、保留上下文继续、运行中补充要求入队、停止全部');
  fail = true;
  const bad = await delegate('回归测试', '执行回归测试');
  const errored = await task(bad, 'failed');
  await act('retry', [errored]);
  const complete = await task(bad, 'finished');
  assert.ok(calls.at(-1).prompt.includes('执行回归测试'));
  await act('retry', [complete], {}, 409);
  await act('reassign', [complete], { agentId: 'unknown' }, 409);
  await act('reassign', [complete], { agentId: 'antigravity' },409);
  db.updateSession(ASSISTANT_SESSION_ID,{permission_mode:'acceptEdits'});
  await act('reassign', [complete], { agentId: 'antigravity' });
  const switched = await task(bad, 'finished');
  assert.equal(switched.agentId, 'antigravity');
  assert.equal(calls.at(-1).agentId, 'antigravity');
  assert.equal(calls.at(-1).mode, 'acceptEdits');
  assert.ok(calls.at(-1).prompt.includes('执行回归测试'));
  await act('supplement', [switched], { message: '增加测试报告' });
  await task(bad, 'finished');
  assert.ok(calls.at(-1).prompt.includes('增加测试报告'));
  console.log('✓ 失败重试、禁止错误重试和无效改派、真实转交与补充要求');
  const branch = await delegate('停止分支', '保持运行');
  const leaf = await delegate('停止分支末端', '保持运行', branch);
  const independent = await delegate('另一分支', '保持运行');
  const run = runHub.activeRuns().find(entry => entry.sessionId === branch);
  await request('/api/runs/' + run.runId + '/stop', {});
  await Promise.all([task(branch, 'stopped'), task(leaf, 'stopped')]);
  assert.equal((await task(independent)).status, 'running');
  console.log('✓ 原会话停止联动本轮下级，其他分支继续运行');
  const top = await delegate('暂停上级', '保持运行');
  const bottom = await delegate('暂停下级', '保持运行', top);
  await act('pause', [await task(top, 'running'), await task(bottom, 'running')]);
  const [frozen] = await Promise.all([task(top, 'paused'), task(bottom, 'paused')]);
  assert.equal((await act('stop', [frozen])).accepted, 2);
  await Promise.all([task(top, 'stopped'), task(bottom, 'stopped')]);
  console.log('✓ 停止暂停中的分支会同时清理下级暂停状态');
  if (ui) {
    const { chromium } = await import('playwright-core');
    const { resolveChromePath } = await import('./lib/chrome.mjs');
    browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
    const page = await browser.newPage({ viewport: { width: 1260, height: 800 } });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/agents/*/models', route => route.fulfill({ json: { models: [], selectable: false } }));
    await page.goto(base + '/chat/' + ASSISTANT_SESSION_ID);
    const assistantRow = page.locator(`[data-conversation-item="${ASSISTANT_SESSION_ID}"]`);
    const pinMenu = page.locator('[data-menu-item="pin"]');
    await assistantRow.locator('[aria-label="已置顶"]').waitFor();
    await assistantRow.click({ button: 'right' });
    await pinMenu.filter({ hasText: '取消置顶' }).click();
    await assistantRow.locator('button[aria-label="置顶"]').waitFor({ state: 'attached' });
    assert.equal((await assistantInList()).pinned, 0);
    await page.reload();
    await page.locator('[data-personal-starters]').waitFor();
    await assistantRow.hover();
    const repin = assistantRow.getByRole('button', { name: '置顶', exact: true });
    await repin.focus();
    await repin.press('Enter');
    await assistantRow.locator('[aria-label="已置顶"]').waitFor();
    assert.equal((await assistantInList()).pinned, 1);
    console.log('✓ 我的助理首次置顶，右键取消后刷新保留，可重新置顶');
    const starters = page.locator('[data-personal-starters]');
    const priorCalls = calls.length;
    await starters.getByRole('button', { name: '告诉我你的偏好' }).click();
    const starterDraft = page.locator('t-chat-sender textarea').first();
    await starters.getByRole('button', { name: '告诉我你的偏好' }).waitFor({ state: 'hidden' });
    assert.equal(await starterDraft.inputValue(), '以后回答时，请');
    await starterDraft.fill('');
    assert.equal(calls.length, priorCalls);
    await starters.getByRole('button', { name: '设个提醒' }).click();
    await starters.getByRole('button', { name: '设个提醒' }).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('t-chat-sender textarea').first().inputValue(), '明天上午九点提醒我准备会议材料。');
    assert.equal(calls.length, priorCalls, 'starter fills the draft only');
    assert.equal((await request('/api/assistant/personal')).items.length, 0);
    const toggle = page.locator('[data-assistant-toggle]');
    const expandToolbar = async () => {
      if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    };
    await expandToolbar();
    await page.locator('[data-assistant-tree]').getByRole('button', { name: '查看全部' }).click();
    const dialog = page.locator('[data-assistant-tree-dialog]');
    const follow = dialog.locator('[data-personal-followups]');
    const button = name => follow.getByRole('button', { name, exact: true });
    await follow.getByText(/明天上午九点提醒我准备会议材料/).waitFor();
    await button('新增跟进').click();
    await page.setViewportSize({ width: 390, height: 740 });
    const kind = follow.getByRole('combobox', { name: '跟进方式' });
    await kind.click();
    await follow.getByRole('option', { name: '跟进会话' }).click();
    await follow.getByRole('combobox', { name: '选择会话' }).click();
    await follow.getByRole('option', { name: /普通会话/ }).click();
    assert.ok(await follow.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'narrow dialog should fit');
    await button('保存').click();
    await button('暂停跟进').click();
    await button('恢复跟进').click();
    await button('取消跟进').click();
    await follow.locator('[data-personal-item]').waitFor({ state: 'hidden' });
    assert.equal((await request('/api/assistant/personal')).items.length, 0);
    await page.setViewportSize({ width: 1260, height: 800 });
    console.log('✓ 窄窗选择会话、新增、暂停、恢复、取消跟进');
    const row = id => dialog.locator('[data-assistant-task="' + id + '"]');
    await row(p).locator('[data-assistant-task="' + c + '"]').waitFor();
    await row(independent).getByRole('button', { name: '暂停', exact: true }).click();
    await row(independent).getByRole('button', { name: '继续', exact: true }).waitFor();
    await row(independent).getByRole('button', { name: '停止', exact: true }).click();
    await dialog.getByRole('button', { name: '确认停止' }).click();
    await row(independent).getByRole('button', { name: '重试', exact: true }).waitFor();
    await row(bad).getByRole('button', { name: '补充要求', exact: true }).click();
    await row(bad).getByRole('textbox').fill('界面补充');
    await row(bad).getByRole('button', { name: '发送', exact: true }).click();
    await row(bad).getByRole('textbox').waitFor({ state: 'hidden' });
    assert.ok(calls.at(-1).prompt.includes('界面补充'));
    await row(c).getByText(child.title, { exact: true }).click();
    await page.waitForURL('**/chat/' + c);
    assert.deepEqual(errors, []);
    console.log('✓ 浏览器层级、暂停、停止确认、补充表单和成员会话跳转');
    await assistantRow.click();
    await page.waitForURL('**/chat/' + ASSISTANT_SESSION_ID);
    await starterDraft.fill('日常对话暂存');
    await page.locator('[data-new-topic]').click();
    await page.waitForURL('**/chat/clab-topic-*');
    const paperId = page.url().split('/').at(-1);
    const topicRow = page.locator('[data-assistant-topic="' + paperId + '"]');
    await topicRow.waitFor();
    assert.equal(await starterDraft.inputValue(),'');
    await starterDraft.fill('论文返修');
    await starterDraft.press('Enter');
    await topicRow.getByText('论文返修').waitFor();
    await starterDraft.fill('保留论文草稿');
    await page.locator('[data-new-topic]').click();
    await page.waitForURL(url=>url.pathname.includes('clab-topic-') && !url.pathname.endsWith(paperId));
    assert.equal(await starterDraft.inputValue(),'');
    await starterDraft.fill('杭州出差');
    await starterDraft.press('Enter');
    await page.locator('[data-assistant-topic]').getByText('杭州出差').waitFor();
    assert.doesNotMatch(calls.at(-1).prompt,/论文返修|保留论文草稿/);
    await topicRow.click();
    await page.waitForURL('**/chat/' + paperId);
    assert.equal(await starterDraft.inputValue(),'保留论文草稿');
    await page.getByRole('combobox',{name:'切换助理对话'}).click();
    await page.getByRole('option',{name:'日常对话'}).click();
    await page.waitForURL('**/chat/' + ASSISTANT_SESSION_ID);
    assert.equal(await starterDraft.inputValue(),'日常对话暂存');
    await starterDraft.fill('');
    await expandToolbar();
    const dayButton=page.locator('[data-open-day]');
    await dayButton.click();
    const brief = dialog.locator('[data-assistant-day]');
    await brief.waitFor();
    await brief.locator('summary').click();
    const watchedFile = join(root,'组会材料.md');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(watchedFile,'不要显示我的正文');
    await brief.getByRole('combobox',{name:'来源类型'}).click();
    await page.getByRole('option',{name:'文档',exact:true}).click();
    await brief.getByLabel('本机路径').fill(watchedFile);
    await brief.getByText('开始关注').click();
    await brief.getByText('停止关注').waitFor();
    await writeFile(watchedFile,'同步修改后的版本，不要显示我的正文');
    await dialog.getByRole('button',{name:'刷新',exact:true}).first().click();
    await brief.getByText('文档有更新').waitFor();
    assert.doesNotMatch(await brief.innerText(),/我的正文/);
    await brief.locator('summary').click();
    for (const width of [1260,390]) {
      await page.setViewportSize({width,height:800});
      await page.waitForTimeout(150);
      assert.ok(await brief.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert.ok(await dialog.locator('.assistant-sections button').evaluateAll(buttons=>buttons.every(b=>getComputedStyle(b).whiteSpace==='nowrap' && b.scrollWidth<=b.clientWidth+1)));
      if(process.env.CLAB_PLAN_SCREENSHOTS) await dialog.screenshot({path:join(process.env.CLAB_PLAN_SCREENSHOTS,'brief-'+width+'.png')});
    }
    await brief.getByText('知道了').click();
    await brief.getByText('文档有更新').waitFor({state:'hidden'});
    await brief.locator('summary').click();
    await brief.getByText('停止关注').click();
    await brief.getByText('停止关注').waitFor({state:'hidden'});
    await page.keyboard.press('Escape');
    await page.locator('.t-message.t-is-info').first().waitFor({state:'hidden'});
    for(const width of [390,1260]) {
      await page.setViewportSize({width,height:800});
      await page.waitForTimeout(180);
      const head=page.locator('.assistant-chat-row');
      assert.ok(await head.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert.ok(await head.locator('.assistant-topic-picker .clab-select__value').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'日常对话 should fit without clipping');
      if(process.env.CLAB_PLAN_SCREENSHOTS) await page.screenshot({path:join(process.env.CLAB_PLAN_SCREENSHOTS,'topics-'+width+'.png')});
    }
    console.log('✓ 切换独立对话、自动标题、草稿隔离、今日简报、本机文件关注与撤销');
    process.env.CLAB_AUTO_REFLECT = '1';
    const { observeTurn } = await import('../server/assistant/learning.ts');
    const source = db.createSession({ ...rootSession, id:'plan-source', title:'周会材料', agent_id:'codex', pinned:0 });
    const planText = '我明天上午九点要开组会，先帮我看看有什么准备工作。';
    for (const [role, content] of [['user', planText], ['assistant', '主图可以用了。还缺新一轮的样本数。需要确认汇报时长。']]) {
      db.createMessage({ id:'plan-' + role, role, session_id:source.id, content, author_agent_id:role === 'user' ? null : 'codex',
        model:null, tool_calls:null, created_at:new Date().toISOString() });
    }
    observeTurn(source.id, 'plan-user', 'codex', planText, Date.now(), 'plan-assistant');
    const planCalls = calls.length;
    await page.goto(base + '/chat/' + source.id);
    await page.locator('t-chat-sender textarea').first().fill('先留着原对话草稿');
    await page.locator('[data-learning-badge]').waitFor();
    await assistantRow.click();
    const plan = page.locator('[data-plan-suggestion]');
    await plan.getByText(/上次提到「还缺新一轮的样本数」/).waitFor();
    await plan.getByText('看看准备项').click();
    await plan.getByText('还缺新一轮的样本数', { exact:true }).waitFor();
    for (const width of [1260,390]) {
      await page.setViewportSize({width,height:800});
      await page.waitForTimeout(150);
      assert.ok(await plan.evaluate(el => el.scrollWidth <= el.clientWidth &&
        [...el.querySelectorAll('button')].every(b => b.scrollWidth <= b.clientWidth+1 && b.getBoundingClientRect().right <= el.getBoundingClientRect().right+1)));
      if (process.env.CLAB_PLAN_SCREENSHOTS) await page.locator('.assistant-toolbar').screenshot({
        path:join(process.env.CLAB_PLAN_SCREENSHOTS, 'plan-' + width + '.png'),
      });
    }
    await plan.getByText('预览草稿').click();
    await plan.getByText(/简短提纲/).waitFor();
    await page.setViewportSize({width:1260,height:800});
    await plan.getByText('加入原对话草稿').click();
    await page.waitForURL('**/chat/' + source.id);
    const prepared = await page.locator('t-chat-sender textarea').first().inputValue();
    assert.match(prepared,/先留着原对话草稿[\s\S]*开组会[\s\S]*简短提纲/);
    assert.equal(calls.length,planCalls,'preparation must not call a model or send the draft');
    console.log('✓ 临近安排、原话摘录、窄窗布局、保留原对话草稿且不自动发送');
    await page.goto(base + '/chat/' + c);
    const { CodexSdkAdapter } = await import('../server/agents/adapters/codex-sdk.ts');
    let reviews = 0;
    CodexSdkAdapter.prototype.sendIsolatedReview = async function* (ctx) {
      assert.equal(ctx.isolatedReview, true);
      assert.match(ctx.prompt, /汇报要点/);
      reviews++;
      yield { type: 'text', content: JSON.stringify({ findings: [
        { kind: 'work', label: '每次汇报需要解释周际变化', refs: [1,2] },
        { kind: 'habit', label: '汇报材料习惯先写结论', refs: [1,2] }] }) };
      yield { type: 'done', tokens: 876 };
    };
    for (const agent of ['codex', 'antigravity']) {
      const session = db.createSession({ ...rootSession, id: 'learn-' + agent, title: '例会材料' + agent, agent_id: agent });
      const content = '准备项目周报';
      const message = 'prompt-' + agent;
      db.createMessage({ id: message, role: 'user', session_id: session.id, content, author_agent_id: null,
        model: null, tool_calls: null, created_at: new Date().toISOString() });
      const answer = 'answer-' + agent;
      db.createMessage({ id: answer, role: 'assistant', session_id: session.id, content: '已整理汇报要点', author_agent_id: agent,
        model: null, tool_calls: null, created_at: new Date().toISOString() });
      observeTurn(session.id, message, agent, content, Date.now(), answer);
    }
    await page.reload();
    await page.locator('[data-learning-badge]').waitFor();
    let forwardStatus = 'running';
    await page.route('**/api/sessions/' + ASSISTANT_SESSION_ID + '/forwards', route => route.fulfill({
      json: { forwards: [{ id: 'from-codex', sourceId: 'learn-codex', sourceMessageId: 'prompt-codex',
        sourceTitle: '例会材料codex', targetId: ASSISTANT_SESSION_ID, status: forwardStatus }] },
    }));
    await page.goto(base + '/chat/' + ASSISTANT_SESSION_ID);
    const toolbar = page.locator('[data-assistant-tree] .assistant-toolbar');
    await toolbar.locator('[data-forward-link="origin"]').waitFor();
    assert.equal(await page.locator('[data-conversation-forwards]').count(), 1);
    forwardStatus = 'done';
    await toolbar.locator('[data-forward-link="origin"]').waitFor({state:'detached'});
    const draft = page.locator('t-chat-sender textarea');
    await draft.fill('保留原有草稿');
    const unchanged = calls.length;
    await toolbar.locator('[data-learning-preview]').getByText('看看建议').click();
    const learn = dialog.locator('[data-learning]');
    const section = id => dialog.locator('[data-assistant-section="' + id + '"]');
    const capture = async name => {
      if (process.env.CLAB_LEARNING_SCREENSHOTS) await dialog.screenshot({
        path: join(process.env.CLAB_LEARNING_SCREENSHOTS, name + '.png'),
      });
    };
    assert.equal(await section('learning').getAttribute('aria-pressed'), 'true');
    await learn.getByRole('button', { name: '加入草稿', exact: true }).waitFor();
    assert.equal(await dialog.locator('[data-assistant-task]:visible, [data-codex-review]:visible').count(), 0);
    await capture('learning');
    await learn.getByText('预览草稿').click();
    await learn.getByText(/请帮我准备项目周报/).waitFor();
    assert.equal(await draft.inputValue(), '保留原有草稿');
    await learn.getByText('查看来源').first().click();
    await learn.getByText(/codex.*例会材料codex/).waitFor();
    await learn.getByText('先聊聊建议').click();
    await dialog.waitFor({state:'hidden'});
    assert.match(await draft.inputValue(), /保留原有草稿[\s\S]*我想先聊聊这个建议[\s\S]*准备项目周报/);
    assert.doesNotMatch(await draft.inputValue(), /例会材料codex|prompt-codex/);
    assert.equal(calls.length, unchanged);
    await draft.fill('保留原有草稿');
    await expandToolbar();
    await toolbar.getByText('查看全部').click();
    await section('learning').click();
    await learn.getByText('稍后再看').click();
    await dialog.waitFor({ state: 'hidden' });
    await toolbar.locator('[data-learning-preview]').waitFor({ state: 'hidden' });
    assert.equal(await draft.inputValue(), '保留原有草稿');
    assert.equal(calls.length, unchanged);
    await expandToolbar();
    await toolbar.getByText('查看全部').click();
    await section('learning').click();
    await learn.getByRole('button', { name: '加入草稿', exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 740 });
    assert.ok(await learn.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await capture('learning-narrow');
    await section('review').click();
    await learn.getByText('暂停学习').click();
    await learn.getByText('恢复学习').click();
    await section('learning').click();
    await learn.getByRole('button', { name: '加入草稿', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.match(await draft.inputValue(), /保留原有草稿[\s\S]*请帮我准备项目周报/);
    await draft.fill('');
    await page.locator('[data-learning-preview]').waitFor({ state: 'hidden' });
    await expandToolbar();
    assert.ok(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.equal(await toolbar.locator('[data-forward-link="origin"]').count(), 0);
    assert.equal(unchanged, calls.length);
    await page.locator('[data-assistant-tree]').getByText('查看全部').click();
    const history = dialog.locator('[data-forward-history]');
    await history.getByText('转发记录').click();
    await history.locator('[data-forward-link="origin"]').getByText('原会话：例会材料codex').waitFor();
    await history.getByText('转发记录').click();
    await section('review').click();
    const codex = learn.locator('[data-codex-review]');
    await codex.getByText('开启复盘').click();
    await codex.getByText(/已复盘 2 轮/).waitFor();
    // TDesign renders disabled controls as a div with a disabled attribute.
    assert.ok(await codex.getByText('立即复盘').evaluate(el => !!el.closest('[disabled]')));
    await codex.getByText('纳入复盘').waitFor();
    await codex.getByText('今日复盘 1 次').waitFor();
    await codex.getByText('876 tokens').waitFor();
    const home = process.env.CLAB_EXT_HOME;
    process.env.HOME = process.env.USERPROFILE = process.env.APPDATA = process.env.LOCALAPPDATA = home;
    process.env.CODEX_HOME = process.env.CODEX_SQLITE_HOME = join(home, '.codex');
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    process.env.QODER_CONFIG_DIR = join(home, '.qoder');
    process.env.PI_CODING_AGENT_DIR = join(home, '.pi');
    process.env.CHATMEM_DB_PATH = join(home, 'none.db');
    assert.equal(homedir(), home);
    const { upsertConversation } = await import('../server/library/store.ts');
    const at = Date.now();
    upsertConversation({ conv_key: 'claude:fixture', source: 'claude', source_id: 'fixture', title: '例会',
      project_dir: null, agent: 'claude', message_count: 2, created_at: at, updated_at: at },
      ['以后每次都要核对数字','已核对'].map((content,seq)=>({seq,role:seq?'assistant':'user',content,ts:at,author:null})));
    await codex.getByText('纳入复盘').click();
    await codex.locator('[data-native-history] dt').getByText('候选轮数').waitFor({ timeout: 15000 });
    assert.deepEqual(await codex.locator('[data-native-history] dd').allTextContents(), ['1','1','1','0']);
    assert.ok(await codex.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.setViewportSize({ width: 1260, height: 800 });
    await capture('review');
    await page.setViewportSize({ width: 390, height: 740 });
    await codex.getByText('移出复盘').click();
    await codex.getByText('纳入复盘').waitFor();
    await section('learning').click();
    const finding = learn.locator('[data-learning-item]').filter({ hasText: '每次汇报需要解释周际变化' });
    await finding.getByText('查看来源').click();
    assert.equal(await finding.locator('[data-learning-sources] button').count(), 2);
    await finding.getByText('自己处理').click();
    await finding.getByText('忽略 90 天').waitFor();
    await finding.getByText('忘记', { exact: true }).click();
    await page.getByText('确认忘记', { exact: true }).click();
    await finding.waitFor({ state: 'hidden' });
    const habit = learn.locator('[data-learning-item]').filter({ hasText: '汇报材料习惯先写结论' });
    const beforeChat = calls.length;
    await habit.getByText('和助理聊聊').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.match(await draft.inputValue(), /我想和你核对这条判断[\s\S]*汇报材料习惯先写结论/);
    assert.equal(calls.length, beforeChat, 'discussing a finding only prepares the draft');
    await draft.press('Enter');
    await page.getByText('这是只针对周报，还是所有材料？', {exact:true}).first().waitFor();
    const confirm = page.locator('[data-learning-confirm]');
    assert.equal(await confirm.count(), 0);
    await draft.fill('只限周报，其他场景照常');
    await page.locator('[data-chat-composer] [data-send-ready]').waitFor();
    await draft.press('Enter');
    await confirm.waitFor();
    assert.equal(await confirm.locator('input').inputValue(), '项目周报先写结论');
    const { personalStyle } = await import('../server/assistant-memory.ts');
    assert.ok(!personalStyle().includes('项目周报先写结论'));
    await confirm.locator('input').fill('撰写项目周报时先写结论，再写数据');
    await confirm.getByText('保存为私有偏好').click();
    await confirm.waitFor({state:'hidden'});
    assert.ok(personalStyle().includes('撰写项目周报时先写结论，再写数据'));
    await page.locator('[data-thread-panel-toggle]').click();
    const details = page.locator('#conversation-details');
    await details.getByText('任务要点', { exact: true }).waitFor();
    const highlights = await request('/api/sessions/' + ASSISTANT_SESSION_ID + '/task-highlights');
    const goal = highlights.items.find(item => item.kind === 'goal');
    await details.getByText('最初请求', { exact: true }).click();
    await page.waitForURL('**/chat/' + ASSISTANT_SESSION_ID + '#msg-' + goal.messageId);
    console.log('✓ 我的助理会话详情展示任务要点，可跳回原消息');
    await expandToolbar();
    await toolbar.getByText('查看全部').click();
    await section('learning').click();
    assert.equal(await habit.count(), 0, 'saved preference replaces only the discussed inference');
    console.log('✓ 讨论草稿不直接发送，追问后可修改并确认偏好');
    await section('review').click();
    await codex.getByText('关闭复盘').click();
    await codex.getByText('开启复盘').waitFor();
    assert.ok(await codex.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await section('learning').click();
    await learn.getByText('自己处理').click();
    await learn.getByText('更正', { exact: true }).click();
    await learn.locator('input.tc-input').fill('以后核对清单都要保留顺序');
    await section('tasks').click();
    await section('learning').click();
    assert.equal(await learn.locator('input.tc-input').inputValue(), '以后核对清单都要保留顺序');
    assert.ok(await learn.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await learn.getByText('保存为私有偏好').click();
    await learn.getByText('还在了解你。', { exact: false }).waitFor();
    assert.ok(personalStyle().includes('以后核对清单都要保留顺序'));
    console.log('✓ 单条忘记、窄窗更正并确认保存私有偏好');
    assert.equal(reviews, 1);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await page.setViewportSize({width:1260,height:800});
    // Long findings and several sources must leave the text a full reading column.
    const learningUrl = '**/api/assistant/personal/learning';
    const longList = route => route.fulfill({json: {
      enabled: true,
      offer: { id: 'plan', label: '要我把这周的项目进展和待确认的问题整理成一份周报吗？', draft: '请帮我整理项目周报。' },
      patterns: [
        ['correction', '在汇报中引用上周的数据时，要说明统计口径的变化，避免把统计范围扩大写成项目进度提升。'],
        ['habit', '给团队整理周报时，先写需要大家决定的事项，再列出各项目的进展和下一步安排。'],
        ['work', '核对本月的计划与实际交付，整理尚未解决的问题。'],
        ['sequence', '确认项目进度后，按负责人整理待办清单。'],
      ].map(([kind, label], i) => ({id: i === 1 ? 'plan' : 'note-' + i, kind, label, count: 2, origin: 'review',
        sources: ['例会材料', '交付清单'].map((title, j) => ({ title, agentId:'codex', sessionId:'learn-codex', messageId:'prompt-' + j }))})),
    }});
    await page.route(learningUrl, longList);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await toolbar.locator('[data-learning-preview]').getByText(/项目进展和待确认/).click();
    const firstNote = learn.locator('[data-learning-item="note-0"]');
    await firstNote.waitFor();
    if (process.env.CLAB_LEARNING_SCREENSHOTS) await page.locator('.t-message').first().waitFor({state:'hidden'});
    await capture('learning-list');
    for (const width of [1260, 390]) {
      await page.setViewportSize({width, height: 800});
      assert.ok(await firstNote.evaluate(el => {
        const body = el.querySelector('p').getBoundingClientRect();
        const actions = el.querySelector('button').getBoundingClientRect();
        return el.scrollWidth <= el.clientWidth + 1 && body.width >= el.clientWidth - 36 && actions.top >= body.bottom;
      }), 'long observations have a full-width row above their actions');
    }
    await capture('learning-list-narrow');
    await learn.locator('[data-learning-item]').last().scrollIntoViewIfNeeded();
    await section('tasks').click();
    assert.equal(await dialog.locator('.clab-feature-body').evaluate(el => el.scrollTop), 0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await page.unroute(learningUrl, longList);
    await page.setViewportSize({width:1260,height:800});
    console.log('✓ 长判断独占一行，窄窗操作换行，切换后回到页首');
    for (const [label,mode] of [['默认模式','default'],['自动编辑','acceptEdits'],['只读','plan'],['完全访问','bypassPermissions']]) {
      await page.locator('[data-permission-mode-select]').first().click();
      await page.locator('.permission-select-popup .t-select-option:visible').filter({hasText:label}).click();
      await page.waitForFunction(async mode=>{
        const response=await fetch('/api/assistant/routing');
        return (await response.json()).mode===mode;
      },mode,{timeout:5000});
    }
    await page.setViewportSize({width:390,height:740});
    await expandToolbar();
    await page.locator('[data-assistant-tree]').getByText('用量与授权').click();
    const routing=page.locator('[data-assistant-routing]');
    await routing.getByRole('switch',{name:'自动分派'}).click();
    await routing.locator('[data-route-agent="codex"] input[type="checkbox"]').check();
    assert.equal(await routing.getByText(/每日总次数|每日上限|成员权限上限/).count(),0);
    assert.equal(await routing.locator('[data-route-agent] input[type="number"]').count(),0);
    await routing.getByText('剩余额度',{exact:true}).waitFor();
    await routing.getByText('今日调用',{exact:true}).waitFor();
    const preferred=routing.getByRole('combobox',{name:'默认派发成员'});
    const choosePreferred=async label=>{
      await preferred.click();
      await routing.getByRole('option',{name:label}).click();
      await routing.getByText('保存设置').click();
      await routing.getByText('已保存，下次调用生效').waitFor();
    };
    await choosePreferred('Codex');
    assert.equal((await request('/api/assistant/routing')).policy.preferred,'codex');
    if (process.env.CLAB_ROUTING_PREVIEW) await routing.screenshot({path:'output/playwright/routing-preferred.png'});
    await choosePreferred('按能力和额度选择');
    assert.equal((await request('/api/assistant/routing')).policy.preferred,undefined);
    // Review requires an explicit opt-in. The hint must mention the cost.
    const review=routing.getByRole('switch',{name:'完成后自动验收'});
    assert.equal(await review.isChecked(),false);
    await routing.getByText(/每次验收都会使用主控额度/).waitFor();
    if (process.env.CLAB_ROUTING_PREVIEW) {
      await page.locator('.t-message').first().waitFor({state:'hidden'});
      await review.evaluate(el=>el.scrollIntoView({block:'center'}));
      await page.screenshot({path:'output/playwright/auto-review-narrow.png'});
      await page.setViewportSize({width:1260,height:800});
      await review.scrollIntoViewIfNeeded();
      await page.screenshot({path:'output/playwright/auto-review-desktop.png'});
      await page.setViewportSize({width:390,height:740});
    }
    for (const on of [true,false]) {
      await review.click();
      await routing.getByText('保存设置').click();
      await routing.getByText('已保存，下次调用生效').waitFor();
      assert.equal((await request('/api/assistant/routing')).policy.autoReview===true,on);
    }
    await routing.getByLabel('保留额度 (%)').fill('12');
    await routing.getByText(/主控为 Codex，当前为完全访问/).waitFor();
    await routing.getByText(/今日共调用 \d+ 次/).waitFor();
    await routing.getByText('保存设置').click();
    await routing.getByText('已保存，下次调用生效').waitFor();
    const policy=(await request('/api/assistant/routing')).policy;
    assert.equal(policy.reserve,12);
    assert.ok(!('daily' in policy) && !('limits' in policy));
    assert.ok(await routing.locator('.clab-feature-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'narrow routing dialog should fit');
    console.log('✓ 四档权限、自动分派、只读调用统计与服务商额度');
    // Use the existing refresh signals to simulate new alerts without sending anything.
    let offer;
    let items = [];
    await page.route('**/api/assistant/personal/learning', route => route.fulfill({ json: { offer } }));
    await page.route('**/api/assistant/tasks', route => route.fulfill({ json: {
      tasks: [{ id: 'worker', status: 'running' }], personalCount: 2, agents: [],
    } }));
    await page.route('**/api/workbench/inbox', route => route.fulfill({ json: { items, approvals: [] } }));
    const refresh = () => page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('clab:attention-changed'));
    });
    // The assistant polls in the background. Wait for the relevant snapshot,
    // since other requests need not become idle while the chat is open.
    await Promise.all([page.waitForResponse('**/api/assistant/tasks'),page.reload()]);
    await draft.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await toolbar.isVisible(), false, 'ongoing work, future reminders and forwards stay quiet');
    const authorized = page.getByRole('listbox', { name: '点名或引用' });
    const savedDraft = await draft.inputValue();
    await draft.fill('＠cod');
    await authorized.getByRole('option', { name: /Codex.*本轮点名/ }).waitFor();
    await authorized.getByRole('option', { name: /引用文件/ }).waitFor();
    assert.equal(await authorized.locator('.group-composer-model-choice').count(), 0);
    await draft.press('Tab');
    assert.equal(await draft.inputValue(), '@codex ');
    await draft.fill('正文提到 @cod');
    await authorized.waitFor({ state:'hidden' });
    await page.getByRole('listbox', {name:'引用', exact:true}).waitFor();
    await draft.fill('/branch');
    await page.getByRole('option', { name: /创建会话分支/ }).waitFor();
    await draft.press('Escape');
    await draft.fill(savedDraft);
    console.log('✓ 助理开头点名、全角输入、键盘选择、正文不改派');
    offer = { id: 'offer-a', label: '整理本周进度' };
    await refresh();
    await toolbar.getByText(offer.label).waitFor();
    await toggle.click();
    await page.reload();
    await toolbar.getByText(offer.label).waitFor({ state: 'attached' });
    assert.equal(await toolbar.isVisible(), false, 'same suggestion stays collapsed across reloads');
    items = [{ id: 'q1', sessionId: 'worker', kind: 'question', title: '需要回复' }];
    await refresh();
    await toolbar.getByText(/需要我/).waitFor();
    await toggle.click();
    items = [{ ...items[0], id: 'q2' }];
    await refresh();
    await toolbar.getByText(/需要我/).waitFor();
    items = [];
    await refresh();
    await toolbar.waitFor({ state: 'hidden' });
    offer = { ...offer, id: 'offer-b' };
    await refresh();
    await toolbar.waitFor({ state: 'visible' });
    offer = undefined;
    await refresh();
    await toolbar.waitFor({ state: 'hidden' });
    console.log('✓ 工具栏默认收起，按新建议、待处理请求自动展开，同一条收起后不再打扰，处理完自动收起');
    await page.setViewportSize({ width: 1260, height: 800 });
    offer = { id: 'offer-c', label: '整理本周汇报' };
    items = [
      { id: 'q3', sessionId: 'worker', kind: 'question', title: '需要回复' },
      { id: 'due', sessionId: ASSISTANT_SESSION_ID, kind: 'personal', title: '提醒到期' },
      { id: 'other', sessionId: 'learn-codex', kind: 'question', title: '无关会话' },
    ];
    const worker = { id: 'worker', sessionId: 'worker', kind: 'delegated', parentId: ASSISTANT_SESSION_ID,
      title: '委派成员', agentId: 'codex', status: 'running', updated: new Date().toISOString(), count: 0,
      waiting: 'question', waitingId: 'q3' };
    const workers = [worker];
    await page.route('**/api/child-chats', route => route.fulfill({ json: { nodes: workers } }));
    await page.route('**/api/assistant/personal/learning?badge=1', route => route.fulfill({
      json: { available: !!offer, offerId: offer?.id },
    }));
    const elsewhere = () => page.goto(base + '/chat/learn-codex', { waitUntil: 'networkidle' });
    await elsewhere();
    await assistantRow.locator('[data-learning-badge]').waitFor();
    await assistantRow.locator('[data-assistant-pending="2"]').waitFor();
    await assistantRow.locator('.activity-avatar[data-phase="question"]').waitFor();
    assert.match(await assistantRow.innerText(), /2 件事等你处理/);
    await assistantRow.click();
    await toolbar.getByText(offer.label).waitFor();
    assert.equal(await assistantRow.locator('[data-learning-badge]').count(), 0);
    await elsewhere();
    await assistantRow.locator('[data-assistant-pending="2"]').waitFor();
    assert.equal(await assistantRow.locator('[data-learning-badge]').count(), 0);
    items = items.slice(2);
    delete worker.waiting;
    delete worker.waitingId;
    workers.push({ ...worker, id: 'worker2', sessionId: 'worker2', agentId: 'antigravity' });
    await refresh();
    await assistantRow.getByText('正在协调 2 位成员…').waitFor();
    assert.ok(await assistantRow.getAttribute('data-assistant-coordinating'));
    const delegates = page.locator('[data-composer-pickers] [data-assistant-delegates]');
    assert.equal(await delegates.count(), 0, '普通单聊不显示助理委派');
    await assistantRow.click();
    const delegate = delegates.locator('[data-assistant-delegate="antigravity"]');
    await delegate.locator('[data-activity="working"]').waitFor();
    assert.equal(await delegates.locator('[data-assistant-delegate]').count(), 1, '不重复显示主控');
    const model = page.locator('[data-composer-pickers] [data-model-trigger]');
    const selectedModel = await model.innerText();
    await draft.fill('委派期间的草稿');
    const dots = delegates.locator('.assistant-handoff-dots i');
    const delays = await dots.evaluateAll(nodes => nodes.map(n => getComputedStyle(n).animationDelay));
    assert.equal(new Set(delays).size, 3);
    assert.equal(await delegate.locator('.activity-avatar').evaluate(n => getComputedStyle(n, '::before').animationName), 'activity-trace');
    workers.push({ ...workers[1], id: 'parallel', sessionId: 'parallel', waiting: 'approval' });
    workers.push({ ...worker, id: 'nested', sessionId: 'nested', parentId: 'worker2', agentId: 'deepseek', status: 'starting' });
    await refresh();
    await delegates.locator('[data-assistant-delegate="deepseek"]').waitFor();
    assert.equal(await delegates.locator('[data-assistant-delegate]').count(), 2, '同一执行者只显示一次');
    await delegate.locator('[data-activity="working"]').waitFor();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await delegates.evaluate(n => n.getAnimations({subtree: true}).length), 0);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await delegates.locator('[data-compact-delegates]').filter({ hasText: '+1' }).waitFor();
      await page.waitForFunction(() => {
        const n = document.querySelector('[data-composer-pickers]');
        return n?.clientWidth > 0 && n.scrollWidth <= n.clientWidth + 1 &&
          n.querySelector('[data-model-trigger]').clientWidth >= 32;
      });
    }
    await page.setViewportSize({ width: 1260, height: 800 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    workers[1].status = 'paused';
    workers[3].status = 'failed';
    await refresh();
    await delegate.locator('[data-phase="approval"]').waitFor();
    assert.equal(await delegates.getAttribute('data-working'), null);
    assert.equal(await model.innerText(), selectedModel);
    assert.equal(await draft.inputValue(), '委派期间的草稿');
    assert.match(await page.locator('[data-chat-agent-switch]').innerText(), /Codex/);
    console.log('✓ 输入框委派头像、并行去重、跨级委派、等待反馈、窄窗和减少动态效果');
    for (const member of workers) {
      delete member.waiting;
      member.status = 'finished';
    }
    await refresh();
    await delegates.waitFor({ state: 'detached' });
    await assistantRow.locator('[data-assistant-preview="finished"]').waitFor();
    await assistantRow.locator('[data-assistant-preview]').waitFor({ state: 'detached' });
    await elsewhere();
    offer = { ...offer, id: 'offer-d' };
    await refresh();
    await assistantRow.locator('[data-learning-badge]').waitFor();
    await assistantRow.locator('[data-assistant-preview="suggestion"]').waitFor();
    console.log('✓ 侧栏提示新建议和待处理数量，委派去重，排除无关会话，看过的建议消失，未处理项保留');
    // The badge-only fixtures above omit the full learning and task records needed by View all.
    await page.unroute('**/api/assistant/personal/learning');
    await page.unroute('**/api/assistant/tasks');
    const { saveProvider, bindProvider } = await import('../server/shared-providers.ts');
    const service = saveProvider({name:'DeepSeek',protocol:'anthropic-messages',model:'fixture/model',
      baseUrl:'https://fixture.example',key:'private-routing-fixture'});
    for (const id of ['zcode', 'claude', 'workbuddy', 'opencode', 'deepseek-harness']) {
      const a = registryGet(id);
      agents.push({...a, status:{...a.status, availability:'ready', installed:true}});
    }
    for (const id of ['zcode', 'claude']) bindProvider(id,service.id,'fixture/model');
    db.updateSession(ASSISTANT_SESSION_ID, {agent_id:'zcode', model:'fixture/model'});
    const beforeBlocked = calls.length;
    const blocked = await fetch(base + '/api/chat', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({sessionId:ASSISTANT_SESSION_ID, agentId:'zcode', message:'帮我处理', permissionMode:'bypassPermissions'})});
    assert.match(await blocked.text(), /ZCode 尚未获准使用共享 API/);
    assert.equal(calls.length,beforeBlocked);
    await page.goto(base + '/chat/' + ASSISTANT_SESSION_ID);
    const failure = page.locator('[data-chat-failure]').filter({hasText:'ZCode 尚未获准'});
    await failure.waitFor();
    await expandToolbar();
    await toolbar.waitFor();
    assert.equal(await toolbar.locator('[data-forward-link]').count(),0,'past forwards stay out of the toolbar after reload');
    await failure.getByRole('button',{name:'用量与授权'}).click();
    const zcode = routing.locator('[data-route-agent="zcode"]');
    const check = zcode.getByRole('checkbox');
    await zcode.getByText('主控',{exact:true}).waitFor();
    assert.equal(await check.isEnabled(),true);
    assert.equal(await check.isChecked(),false);
    if (process.env.CLAB_ROUTING_PREVIEW) await routing.screenshot({path:'output/playwright/routing-light.png'});
    await zcode.locator('.routing-name').click();
    assert.equal(await check.isChecked(),true);
    assert.equal(await routing.getByRole('switch',{name:'统一允许使用 API'}).isChecked(),false);
    const unknown = routing.getByRole('switch',{name:'允许未知额度'});
    await unknown.click();
    await zcode.getByText(/额度未知/).waitFor();
    await unknown.click();
    await routing.getByText('保存设置').click();
    await routing.getByText('已保存，下次调用生效').waitFor();
    const saved = (await request('/api/assistant/routing')).policy;
    assert.deepEqual(saved.apiGrants,{zcode:'shared:'+service.id});
    assert.equal(saved.allowApi,false);
    assert.equal(calls.length,beforeBlocked,'saving never resends a message');
    await page.keyboard.press('Escape');
    await failure.locator('[data-chat-failure-retry]').click();
    await failure.waitFor({state:'detached'});
    for(let i=0; i<60 && calls.length === beforeBlocked; i++) await delay(80);
    assert.equal(calls.length,beforeBlocked+1);
    assert.equal(calls.at(-1).agentId,'zcode');
    await expandToolbar();
    await page.locator('[data-assistant-tree]').getByText('用量与授权').click();
    await zcode.waitFor();
    assert.equal(await check.isChecked(),true);
    await page.evaluate(()=>document.documentElement.classList.add('dark'));
    if (process.env.CLAB_ROUTING_PREVIEW) await routing.screenshot({path:'output/playwright/routing-dark.png'});
    for (const width of [390,320]) {
      await page.setViewportSize({width,height:740});
      assert.ok(await routing.locator('.routing-layout').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    }
    await routing.getByText('独立复盘通道',{exact:true}).first().click();
    const reviewer = routing.getByRole('combobox',{name:'独立复盘通道'});
    await reviewer.press('Enter');
    await routing.getByRole('option',{name:'Codex'}).waitFor();
    await page.keyboard.press('Escape');
    await zcode.scrollIntoViewIfNeeded();
    if (process.env.CLAB_ROUTING_PREVIEW) await routing.screenshot({path:'output/playwright/routing-narrow.png'});
    await check.press('Space');
    assert.equal(await check.isChecked(),false);
    await routing.getByText('保存设置').click();
    await routing.getByText('已保存，下次调用生效').waitFor();
    assert.equal((await request('/api/assistant/routing')).policy.apiGrants,undefined);
    await page.keyboard.press('Escape');
    await page.setViewportSize({width:1260,height:800});
    await toolbar.getByText('查看全部').click();
    await history.getByText('转发记录').click();
    await history.locator('[data-forward-link="origin"]').click();
    await page.waitForURL('**/chat/learn-codex#msg-prompt-codex');
    console.log('✓ ZCode 授权与重试，重新打开后键盘撤销，其他 API 保持关闭');
    assert.deepEqual(errors, []);
    console.log('✓ 侧栏建议、跨 Agent 来源、暂停与恢复、窄窗建议和保留草稿');
  } else await act('stop', [await task(independent)]);
} catch (error) {
  failed = true;
  if (browser) console.error((await browser.contexts()[0].pages()[0].locator('body').innerText()).slice(0, 1100));
  console.error(error);
} finally {
  await browser?.close();
  server.close();
  process.exit(failed ? 1 : 0);
}
