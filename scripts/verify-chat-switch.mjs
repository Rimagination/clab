import './lib/temp-data-dir.ts';
import { closeTestDatabases } from './lib/close-test-databases.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

// Real app, chat routes and storage. Model lists and Agent streams are scripted.
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { app } = await import('../server/index.ts');
const { ASSISTANT_SESSION_ID } = await import('../shared/assistant-session.ts');
const { estimateTokens } = await import('../server/kb/chunk.ts');
const { historySummary, SUMMARY_TOKEN_BUDGET, HISTORY_TOKEN_BUDGET } = await import('../server/history.ts');

const { historyPreamble, deltaHeader } = await import('../shared/session-context.ts');
const ROOT = process.cwd();
const SHOTS = process.env.CLAB_SWITCH_SHOTS ?? join(ROOT, '.tmp', 'chat-switch');
fs.mkdirSync(SHOTS, { recursive: true });

const now = new Date().toISOString();
const seedSession = (id, extra = {}) => db.createSession({
  id,
  title: `切换联测 ${id}`,
  agent_id: 'antigravity',
  model: 'gemini-4-neon',
  sdk_session_id: null,
  kind: 'direct',
  agent_ids: null,
  orchestration: null,
  cwd: null,
  reasoning_effort: null,
  scenario_id: null,
  system_prompt: null,
  permission_mode: 'default',
  created_at: now,
  updated_at: now,
  ...extra,
});
const seedMessage = (id, sessionId, role, content, createdAt, extra = {}) => db.createMessage({
  id,
  session_id: sessionId,
  role,
  content,
  model: 'gemini-4-neon',
  author_agent_id: role === 'assistant' ? 'antigravity' : null,
  created_at: createdAt,
  tool_calls: null,
  ...extra,
});

seedSession('switch-main');
seedMessage('main-history', 'switch-main', 'assistant', '切换前的基础回复。', new Date(Date.now() - 60_000).toISOString());

seedSession('switch-fail');
seedMessage('fail-history', 'switch-fail', 'assistant', '失败回滚样例。', new Date(Date.now() - 60_000).toISOString());

seedSession('switch-guard');
seedSession('switch-leading', { agent_id: 'antigravity', model: 'gemini-4-pro' });
const leadingBase = Date.parse('2026-01-02T00:00:00.000Z');
seedMessage('leading-history', 'switch-leading', 'assistant', '连续切换前的基础回复。',
  new Date(leadingBase).toISOString(), { author_agent_id: 'antigravity' });
[
  ['model', 'antigravity', 'gemini-4-pro', 'antigravity', 'gemini-4-neon'],
  ['agent', 'antigravity', 'gemini-4-neon', 'codex', ''],
  ['agent', 'codex', '', 'antigravity', 'gemini-4-neon'],
  ['model', 'antigravity', 'gemini-4-neon', 'antigravity', 'gemini-4-pro'],
].forEach(([kind, fromAgentId, fromModel, toAgentId, toModel], index) => {
  db.createSessionSwitch({
    sessionId: 'switch-leading', kind, fromAgentId, fromModel, toAgentId, toModel,
    createdAt: new Date(leadingBase + (index + 1) * 1000).toISOString(),
    ...(index === 2 ? {
      handoffPreview: { mode: 'resume', available: 4, included: 2, clipped: 1, tokens: 90 },
      handoffSummary: deltaHeader + historyPreamble + '\n\n用户：请核对这句说明。\n助手：' + historyPreamble,
    } : {}),
  });
});
const leadingLatest = db.getSwitchesBySession('switch-leading').at(-1);
const legacyText = [
  '【附件交接】', '未交接 "notes.pdf"，文件不存在或无权访问', '', '旧版交接正文。',
  '用户：如何核对结果？', '助手：### 先验证指标，再验证系统', '', '1. **指标校准**', '   - 检查样本', '   - 记录误差', '',
  '| 项目 | 进度 |', '| --- | --- |', '| 指标 | 完成 |', '', '公式 $x^2 + y^2$。', '',
  '```txt', '助手：**代码中的文字**', '```', '',
  '![图片](/handoff-test/image.png)', '<img src="/handoff-test/html.png">',
].join('\n');
seedSession('switch-history', { agent_id: 'codex', model: 'gpt-5.4' });
const historyAt = seconds => new Date(Date.parse('2026-01-03T00:00:00.000Z') + seconds * 1000).toISOString();
seedMessage('history-m1', 'switch-history', 'assistant', '历史消息一。', historyAt(1), { author_agent_id: 'antigravity' });
db.createSessionSwitch({
  sessionId: 'switch-history', kind: 'model', fromAgentId: 'antigravity', fromModel: 'gemini-4-neon',
  toAgentId: 'antigravity', toModel: 'gemini-4-pro', createdAt: historyAt(2),
});
seedMessage('history-m2', 'switch-history', 'assistant', '历史消息二。', historyAt(3), { author_agent_id: 'antigravity' });
db.createSessionSwitch({
  sessionId: 'switch-history', kind: 'agent', fromAgentId: 'antigravity', fromModel: 'gemini-4-pro',
  toAgentId: 'codex', toModel: '', createdAt: historyAt(4),
  handoffSummary: legacyText,
});
seedMessage('history-m3', 'switch-history', 'assistant', '历史消息三。', historyAt(5), { author_agent_id: 'codex' });
seedSession('switch-archived', { archived_at: new Date().toISOString() });
seedSession('switch-group', {
  kind: 'group', agent_id: null, model: '', agent_ids: JSON.stringify(['antigravity', 'codex']),
});

const branchBase = Date.parse('2026-01-01T00:00:00.000Z');
const at = seconds => new Date(branchBase + seconds * 1000).toISOString();
seedSession('switch-branch', { agent_id: 'codex', model: 'gemini-4-pro' });
seedMessage('branch-m1', 'switch-branch', 'assistant', '分支前第一条。', at(1), { author_agent_id: 'antigravity' });
db.createSessionSwitch({
  sessionId: 'switch-branch', kind: 'model', fromAgentId: 'antigravity', fromModel: 'gemini-4-neon',
  toAgentId: 'antigravity', toModel: 'gemini-4-pro', createdAt: at(2),
});
seedMessage('branch-m2', 'switch-branch', 'assistant', '切换模型之后。', at(3), { author_agent_id: 'antigravity' });
db.createSessionSwitch({
  sessionId: 'switch-branch', kind: 'agent', fromAgentId: 'antigravity', fromModel: 'gemini-4-pro',
  toAgentId: 'codex', toModel: '', createdAt: at(4),
});
seedMessage('branch-m3', 'switch-branch', 'assistant', '切换 Agent 之后。', at(5), { author_agent_id: 'codex' });

seedSession(ASSISTANT_SESSION_ID, {
  title: '我的助理', model: 'gemini-4-neon', agent_id: 'antigravity', permission_mode: 'plan', pinned: 1,
});

const modelCatalog = {
  antigravity: [
    { modelId: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { modelId: 'gemini-4-pro', name: 'Gemini 4 Pro' },
  ],
  codex: [
    { modelId: 'gpt-5.4', name: 'GPT-5.4' },
    { modelId: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
  ],
};
const liveAgents = registry.list().filter(agent => agent.id in modelCatalog)
  .map(agent => ({ ...agent, status: { ...agent.status, availability: 'ready' } }));
registry.list = () => liveAgents;
const originalGet = registry.get.bind(registry);
registry.get = id => liveAgents.find(agent => agent.id === id) ?? originalGet(id);
registry.prewarm = () => {};
registry.probeAll = async () => liveAgents;
registry.needsProbe = () => false;
const calls = [];
let failNext = false;
registry.stream = async function* (agentId, context) {
  calls.push({ agentId, model: context.model, prompt: context.prompt, history: context.history, resumeToken: context.resumeToken });
  if (agentId !== 'doubao') yield { type: 'init', resumeToken: 'switch-fixture-token' };
  if (failNext) {
    failNext = false;
    yield { type: 'error', message: '模拟首次转交失败' };
    return;
  }
  yield { type: 'text', content: '切换后自动续接回复。' };
  yield { type: 'done' };
};

let passed = 0;
const check = (condition, name, extra = '') => {
  assert.ok(condition, `${name}${extra ? ` [${extra}]` : ''}`);
  passed++;
  console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
};

const readJson = async response => {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
};
const request = async (base, path, method, body) => fetch(`${base}${path}`, {
  method,
  headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const server = app.listen(0, '127.0.0.1');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
let failed = false;
try {
  console.log('\n[1] 接口层：切换守卫、幂等与事件');
  const guards = '/api/sessions/switch-guard';
  for (const [label, body] of [
    ['缺少 model', {}],
    ['非字符串 model', { model: 42 }],
    ['空 model', { model: '   ' }],
    ['超长 model', { model: 'x'.repeat(1025) }],
    ['带控制字符 model', { model: `bad${String.fromCharCode(0)}model` }],
  ]) {
    const response = await request(base, `${guards}/model`, 'PUT', body);
    check(response.status === 400, `模型切换拒绝${label}`);
  }
  check((await request(base, '/api/sessions/no-such/model', 'PUT', { model: 'm' })).status === 404, '未知会话模型切换返回 404');
  check((await request(base, '/api/sessions/switch-archived/model', 'PUT', { model: 'm' })).status === 409, '归档会话拒绝模型切换');
  check((await request(base, '/api/sessions/switch-group/model', 'PUT', { model: 'm' })).status === 400, '群聊拒绝模型切换');
  check((await request(base, `/api/sessions/${ASSISTANT_SESSION_ID}/model`, 'PUT', { model: 'm' })).status === 409, '助理会话拒绝普通模型切换路由');
  check((await request(base, `${guards}/model`, 'PUT', { model: 'gemini-4-pro', expectedAgentId: 'codex' })).status === 409, 'expectedAgentId 不一致时拒绝模型切换');
  check(db.getSwitchesBySession('switch-guard').length === 0, '被拒绝的模型切换不落状态事件');

  const same = await request(base, `${guards}/model`, 'PUT', { model: 'gemini-4-neon' });
  check(same.status === 200 && (await readJson(same)).switchEvent === null, '模型未改变返回 switchEvent=null');
  check(db.getSwitchesBySession('switch-guard').length === 0, '模型未改变不落状态事件');

  const modelSwitch = await request(base, `${guards}/model`, 'PUT', { model: 'gemini-4-pro', expectedAgentId: 'antigravity' });
  const modelSwitchBody = await readJson(modelSwitch);
  check(modelSwitch.status === 200 && modelSwitchBody.switchEvent?.kind === 'model', '模型切换成功返回事件');
  check(modelSwitchBody.switchEvent.fromAgentId === 'antigravity' && modelSwitchBody.switchEvent.toAgentId === 'antigravity' &&
    modelSwitchBody.switchEvent.fromModel === 'gemini-4-neon' && modelSwitchBody.switchEvent.toModel === 'gemini-4-pro',
    '模型切换事件记录前后 Agent 与模型');
  check(db.getSession('switch-guard').model === 'gemini-4-pro', '模型切换落库到会话');
  const guardDetail = await readJson(await request(base, guards, 'GET'));
  check(guardDetail.switches?.length === 1 && guardDetail.switches[0].id === modelSwitchBody.switchEvent.id,
    '会话详情按原样返回切换事件');
  const sameAgain = await request(base, `${guards}/model`, 'PUT', { model: 'gemini-4-pro' });
  check(sameAgain.status === 200 && (await readJson(sameAgain)).switchEvent === null, '重复模型切换幂等返回 null');
  check(db.getSwitchesBySession('switch-guard').length === 1, '重复模型切换不追加事件');

  const handoffBase = '/api/sessions/switch-guard/handoff';
  check((await request(base, handoffBase, 'POST', { targetAgentId: 'antigravity' })).status === 400, '同 Agent 转交返回 400');
  check((await request(base, handoffBase, 'POST', { targetAgentId: 'no-such-agent' })).status === 404, '未知 Agent 转交返回 404');
  check((await request(base, handoffBase, 'POST', { targetAgentId: 'codex', expectedAgentId: 'codex' })).status === 409, 'expectedAgentId 不一致时拒绝转交');
  check(db.getSwitchesBySession('switch-guard').length === 1, '被拒绝的转交不落状态事件');
  check((await request(base, '/api/sessions/switch-group/handoff', 'POST', { targetAgentId: 'codex' })).status === 400, '群聊拒绝 Agent 转交');
  check((await request(base, '/api/sessions/switch-archived/handoff', 'POST', { targetAgentId: 'codex' })).status === 409, '归档会话拒绝 Agent 转交');
  check((await request(base, `/api/sessions/${ASSISTANT_SESSION_ID}/handoff`, 'POST', { targetAgentId: 'codex' })).status === 409, '助理会话拒绝普通转交路由');

  const handoff = await request(base, handoffBase, 'POST', { targetAgentId: 'codex', expectedAgentId: 'antigravity' });
  const handoffBody = await readJson(handoff);
  check(handoff.status === 200 && handoffBody.switchEvent?.kind === 'agent', 'Agent 转交成功返回事件');
  check(handoffBody.switchEvent.fromAgentId === 'antigravity' && handoffBody.switchEvent.toAgentId === 'codex' &&
    handoffBody.switchEvent.fromModel === 'gemini-4-pro' && handoffBody.switchEvent.toModel === '',
    'Agent 转交事件记录旧 Agent/模型与新 Agent');
  const guardAfterHandoff = db.getSession('switch-guard');
  check(guardAfterHandoff.agent_id === 'codex' && guardAfterHandoff.model === '', 'Agent 转交更新会话并清空模型');
  check(db.getSwitchesBySession('switch-guard').length === 2, 'Agent 转交追加第二条事件');

  const goal = '只改前端，不改数据库';
  const longReply = '已完成布局。' + '说明'.repeat(749) + '待办：检查登录页。';
  const row = (role, content) => ({ id: role, role, content });
  const twoRounds = [row('user', goal), row('assistant', '收到'), row('user', '进度如何'), row('assistant', longReply)];
  const summary = historySummary(twoRounds);
  check(summary.includes(goal) && summary.includes(longReply), '两轮对话的 1500 字回复和第一轮要求均保留');
  const lengthy = Array.from({ length: 30 }, (_, i) => [row('user', i === 1 ? '必须保留原配色。' : '继续' + i), row('assistant', '收到')]).flat();
  const huge = historySummary([...twoRounds, ...lengthy, row('user', '最后的问题'), row('assistant',
    '进展'.repeat(4000) + '。验证登录页失败。' + '详情'.repeat(4000) + '待办：检查登录页。')]);
  check([goal, '必须保留原配色', '最后的问题', '验证登录页失败', '待办：检查登录页'].every(text => huge.includes(text)) &&
    estimateTokens(huge) <= SUMMARY_TOKEN_BUDGET, '超长历史独立保留目标、中途限制、最新问题、验证和待办，不突破预算');
  const partial = historySummary([row('user', goal), { ...row('assistant', '原始错误'), blocks: JSON.stringify([
    { type: 'thinking', text: '私有思考' }, { type: 'text', text: '已修复登录页' }, { type: 'error', message: '原始错误' },
  ]) }]);
  check(partial.includes('已修复登录页') && partial.includes('回复中断') && !/私有思考|原始错误/.test(partial),
    '中途中断只带已输出的正文，并标明未完成');

  const sid = 'switch-bounded';
  const endpoint = '/api/sessions/' + sid;
  seedSession(sid);
  const stamp = i => new Date(Date.now() - (60 - i) * 1000).toISOString();
  seedMessage('goal', sid, 'user', goal + '\nAPI_KEY=sk-fake-private-123456', stamp(0));
  for (let i = 1; i <= 5; i++) {
    if (i !== 1) seedMessage('q' + i, sid, 'user', '本轮进度' + i, stamp(i * 2));
    const reply = i === 5 ? longReply : '完成';
    seedMessage('a' + i, sid, 'assistant', reply, stamp(i * 2 + 1),
      { blocks: JSON.stringify([{ type: 'thinking', text: '私有思考' }, { type: 'text', text: reply }]) });
  }
  db.createVerification({ id: 'v', session_id: sid, message_id: 'a5', command_id: 'check', command: 'secret-arguments',
    kind: 'test', label: '前端构建', status: 'fail', created_at: now, output: 'secret-output', output_truncated: 0 });
  db.default.prepare('INSERT INTO turn_usage(id,session_id,round_id,message_id,agent_id,status,started) VALUES(?,?,?,?,?,?,?)')
    .run('h', sid, 'r', 'a5', 'antigravity', 'ok', Date.now());
  db.default.prepare('INSERT INTO turn_file_reviews(session_id,round_id,status) VALUES(?,?,?)').run(sid, 'r', 'ready');
  db.default.prepare('INSERT INTO turn_file_changes(id,session_id,round_id,path) VALUES(?,?,?,?)').run('file', sid, 'r', 'src/login.tsx');
  const changeTo = async targetAgentId => (await readJson(await request(base, endpoint + '/handoff', 'POST', { targetAgentId }))).switchEvent?.handoffSummary;
  const ask = async (message, extra) => {
    const response = await request(base, '/api/chat', 'POST', { sessionId: sid, message, ...extra });
    const result = await response.text();
    assert.equal(response.status, 200, result.slice(0, 300));
    return calls.at(-1);
  };
  const snapshot = await changeTo('codex');
  check(snapshot?.includes(goal) && snapshot.includes('src/login.tsx') && snapshot.includes('前端构建 (fail)') &&
    !/sk-fake|私有思考|secret-/.test(snapshot), '交接带实际文件、验证状态，不携带思考、密钥或原始命令和输出');
  failNext = true;
  const failedCall = await ask('第一次尝试');
  check(failedCall.prompt.includes(snapshot) && db.getSession(sid).handoff_context === snapshot, '调用失败后保留待交接内容');
  const retry = await ask('重试', { resumeChoice: 'fresh' });
  check(retry.prompt.split(goal).length === 2 && retry.prompt.includes(snapshot) && !db.getSession(sid).handoff_context,
    '成功重试只附一次摘要，回复落库后清除待交接内容');
  const follow = await ask('下一轮');
  check(follow.resumeToken === 'switch-fixture-token' && !follow.prompt.includes(goal), '后续走原生续接，不重复注入');
  const httpSnapshot = await changeTo('doubao');
  const httpCall = await ask('换到 HTTP');
  check(httpSnapshot?.includes(goal) && estimateTokens(httpSnapshot) <= HISTORY_TOKEN_BUDGET &&
    httpCall.prompt.includes(httpSnapshot) && !httpCall.history && !db.getSession(sid).handoff_context,
    'HTTP 首轮有交接内容，不重复回填同一段历史');
  const httpFollow = await ask('HTTP 后续请求');
  check(httpFollow.history?.[0].content.includes(goal) && httpFollow.history.at(-2).content === '换到 HTTP' &&
    !httpFollow.prompt.includes(httpSnapshot) && !JSON.stringify(httpFollow.history).includes('sk-fake'),
    'HTTP 后续轮次保留原目标和最近回复，敏感值已清除');
  await changeTo('codex');
  await request(base, endpoint + '/messages', 'DELETE');
  check(!db.getSession(sid).handoff_context && db.getSwitchesBySession(sid).length === 0, '清空会话同时删除交接快照和待交接内容');

  console.log('\n[2] 接口层：助理绑定与分支/清空');
  const assistantRoute = '/api/assistant/session/model';
  const assistantModel = await request(base, assistantRoute, 'PUT', {
    agentId: 'antigravity', model: 'gemini-4-pro', expectedAgentId: 'antigravity', expectedModel: 'gemini-4-neon',
  });
  const assistantModelBody = await readJson(assistantModel);
  check(assistantModel.status === 200 && assistantModelBody.switchEvent?.kind === 'model', '助理仅换模型记为 model 事件');
  const assistantAgent = await request(base, assistantRoute, 'PUT', {
    agentId: 'codex', model: 'gpt-5.3-codex', expectedAgentId: 'antigravity', expectedModel: 'gemini-4-pro',
  });
  const assistantAgentBody = await readJson(assistantAgent);
  check(assistantAgent.status === 200 && assistantAgentBody.switchEvent?.kind === 'agent' &&
    assistantAgentBody.switchEvent.fromAgentId === 'antigravity' && assistantAgentBody.switchEvent.toAgentId === 'codex',
    '助理换 Agent 记为 agent 事件');
  check(db.getSwitchesBySession(ASSISTANT_SESSION_ID).length === 2, '助理会话持久化两条事件');
  const assistantSame = await request(base, assistantRoute, 'PUT', {
    agentId: 'codex', model: 'gpt-5.3-codex', expectedAgentId: 'codex', expectedModel: 'gpt-5.3-codex',
  });
  check(assistantSame.status === 200 && (await readJson(assistantSame)).switchEvent === null, '助理绑定未变化返回 switchEvent=null');
  check(db.getSwitchesBySession(ASSISTANT_SESSION_ID).length === 2, '助理绑定未变化不追加事件');
  check((await request(base, assistantRoute, 'PUT', {
    agentId: 'codex', model: 'gpt-5.4', expectedAgentId: 'codex', expectedModel: 'stale',
  })).status === 409, '助理绑定 expected 不一致时拒绝切换');
  check(db.getSwitchesBySession(ASSISTANT_SESSION_ID).length === 2, '助理绑定被拒绝不追加事件');

  const branchPartial = await readJson(await request(base, '/api/sessions/switch-branch/branch', 'POST', { messageId: 'branch-m2' }));
  check(branchPartial.success === true, '按消息分支成功');
  const branchPartialDetail = await readJson(await request(base, `/api/sessions/${branchPartial.sessionId}`, 'GET'));
  check(branchPartialDetail.messages.length === 2, '分支只复制截至消息的消息');
  check(branchPartialDetail.switches.length === 1 && branchPartialDetail.switches[0].kind === 'model',
    '分支只复制截至消息之前的状态事件');
  const branchFull = await readJson(await request(base, '/api/sessions/switch-branch/branch', 'POST', {}));
  const branchFullDetail = await readJson(await request(base, `/api/sessions/${branchFull.sessionId}`, 'GET'));
  check(branchFullDetail.switches.length === 2, '完整分支复制全部状态事件');

  const clearResponse = await request(base, '/api/sessions/switch-branch/messages', 'DELETE');
  check(clearResponse.status === 200, '清空会话消息成功');
  const clearedDetail = await readJson(await request(base, '/api/sessions/switch-branch', 'GET'));
  check(clearedDetail.messages.length === 0 && clearedDetail.switches.length === 0, '清空消息同时清空状态事件');

  const deleteResponse = await request(base, `/api/sessions/${branchFull.sessionId}`, 'DELETE');
  check(deleteResponse.status === 200, '删除会话成功');
  check(db.getSwitchesBySession(branchFull.sessionId).length === 0, '删除会话同时移除状态事件');

  console.log('\n[3] 浏览器：成功切换、持久化、自动解析与失败回滚');
  browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.route('**/api/metrics/quotas*', route => route.fulfill({ json: { groups: [] } }));
  await page.route('**/api/agents/*/models', route => {
    const agent = new URL(route.request().url()).pathname.split('/')[3];
    const list = modelCatalog[agent] ?? [];
    return route.fulfill({
      json: {
        models: list,
        defaultModel: list[0]?.modelId,
        source: 'catalog',
        selectable: true,
      },
    });
  });
  const mediaRequests = [];
  await page.route('**/handoff-test/**', route => { mediaRequests.push(route.request().url()); return route.abort(); });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const switchRows = () => page.locator('[data-session-switch-row]');
  await page.goto(`${base}/chat/switch-main`);
  await page.locator('[data-msg-list]').getByText('切换前的基础回复。', { exact: true }).first().waitFor();
  check(await switchRows().count() === 0, '初始会话没有切换状态行');

  await page.locator('[data-model-trigger]').click();
  await page.locator('[data-model-id="gemini-4-pro"]').click();
  await switchRows().first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-session-switch-row]').length === 1);
  const modelRow = switchRows().first();
  check(await modelRow.getAttribute('data-switch-kind') === 'model', '模型切换成功后出现 model 状态行');
  check(await modelRow.getAttribute('role') === 'group', '状态行是只读分组，不冒充按钮');
  const modelAria = await modelRow.getAttribute('aria-label');
  check(modelAria.includes('切换模型') && modelAria.includes('Gemini 4 Neon') && modelAria.includes('Gemini 4 Pro'),
    '状态行可访问名称说明切换前后模型', modelAria);
  check((await modelRow.locator('[data-switch-from]').innerText()).trim() === 'Gemini 4 Neon', '状态行左端显示旧模型');
  check((await modelRow.locator('[data-switch-to]').innerText()).trim() === 'Gemini 4 Pro', '状态行右端显示新模型');
  check(await modelRow.locator('[data-switch-from]').getAttribute('title') === 'Gemini 4 Neon', '旧模型悬停说明保留原名');
  check(await modelRow.locator('[data-switch-to]').getAttribute('title') === 'Gemini 4 Pro', '新模型悬停说明保留原名');
  check(await modelRow.locator('svg.lucide-arrow-left-right').count() === 1 &&
    await modelRow.locator('svg.lucide-arrow-right').count() === 1, '状态行使用 Lucide 切换与指向图标');
  check(await modelRow.locator('svg[aria-hidden="true"]').count() >= 2, '装饰性图标对读屏隐藏');
  check(await modelRow.locator('[data-agent-avatar]').count() === 2, '状态行两端各有一个头像');
  check(await modelRow.locator('button, a, [tabindex]').count() === 0, '状态行不提供可交互控件');
  const modelBox = await modelRow.boundingBox();
  check(modelBox && modelBox.height >= 38, '状态行保持可读点击高度基线', `${modelBox?.height}`);
  const modelStyle = await modelRow.evaluate(el => {
    const style = getComputedStyle(el);
    return { bg: style.backgroundColor, border: style.borderTopWidth };
  });
  check(modelStyle.bg === 'rgba(0, 0, 0, 0)' && modelStyle.border === '0px',
    '状态行不显示外框与底色', JSON.stringify(modelStyle));
  const modelEvent = db.getSwitchesBySession('switch-main')[0];
  check(modelEvent?.kind === 'model' && db.getSession('switch-main').model === 'gemini-4-pro',
    '模型切换已持久化到会话与事件表');

  const orderBefore = await page.locator('[data-msg-list]').evaluate(root => Array.from(root.children).map(el => {
    if (el.matches('[data-session-switch-row]')) return `switch:${el.getAttribute('data-switch-kind')}`;
    if (el.matches('[data-message-id]')) return `msg:${el.getAttribute('data-message-id')}`;
    return null;
  }).filter(Boolean));
  check(orderBefore[0] === 'msg:main-history' && orderBefore[1] === 'switch:model', '状态行按时间插在消息之后',
    orderBefore.join(' > '));

  await page.reload();
  await switchRows().first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-session-switch-row]').length === 1);
  check((await switchRows().first().locator('[data-switch-from]').innerText()).trim() === 'Gemini 4 Neon' &&
    (await switchRows().first().locator('[data-switch-to]').innerText()).trim() === 'Gemini 4 Pro',
    '刷新后模型切换状态行仍保留');

  const oldAgentName = liveAgents.find(agent => agent.id === 'antigravity')?.name ?? 'antigravity';
  const newAgentName = liveAgents.find(agent => agent.id === 'codex')?.name ?? 'Codex';
  const agentTrigger = page.locator('[data-chat-agent-switch]');
  check(await agentTrigger.locator('[data-agent-avatar]').count() === 1, 'Agent 切换入口显示 Agent Logo');
  const triggerBefore = (await agentTrigger.innerText()).trim();
  check(triggerBefore === oldAgentName && !triggerBefore.includes('切换 Agent'),
    'Agent 切换入口只显示 Agent 名称，不重复切换前缀', triggerBefore);
  await agentTrigger.click();
  await page.locator('button[data-agent="codex"]').click();
  await agentTrigger.filter({ hasText: newAgentName }).waitFor();
  const triggerAfter = (await agentTrigger.innerText()).trim();
  check(triggerAfter === newAgentName, '切换后入口只显示新的 Agent 名称', triggerAfter);
  await page.waitForFunction(() => {
    const rows = document.querySelectorAll('[data-session-switch-row]');
    return rows.length === 1 && rows[0].getAttribute('data-switch-kind') === 'agent';
  });
  check(await switchRows().count() === 1, '同一位置连续切换只显示最新一条状态行');
  const agentRow = switchRows().first();
  check(await agentRow.getAttribute('data-switch-kind') === 'agent', 'Agent 切换成功后最新状态行以 agent 为准');
  check((await agentRow.locator('[data-switch-from]').innerText()).trim() === oldAgentName &&
    (await agentRow.locator('[data-switch-to]').innerText()).trim() === newAgentName,
    'Agent 状态行显示旧 Agent 到新 Agent', `${oldAgentName} → ${newAgentName}`);
  const agentAria = await agentRow.getAttribute('aria-label');
  check(agentAria.includes('切换 Agent') && agentAria.includes(oldAgentName) && agentAria.includes(newAgentName),
    'Agent 状态行可访问名称说明切换前后', agentAria);
  check(await agentRow.locator('[data-agent-avatar]').count() === 2, 'Agent 状态行显示两位 Agent 头像');
  const handoffDetail = agentRow.locator('[data-handoff-summary]');
  const tip = handoffDetail.locator('summary');
  const stats = handoffDetail.locator('p').first();
  const detail = handoffDetail.locator('[data-handoff-content]');
  const formatted = handoffDetail.locator('[data-handoff-content="rich"]');
  const original = handoffDetail.locator('[data-handoff-content="source"]');
  const markdown = handoffDetail.getByRole('button', { name: 'Markdown', exact: true });
  const preview = handoffDetail.getByRole('button', { name: '预览', exact: true });
  check(await detail.count() === 0, '收起时不加载交接富文本');
  check(await tip.count() === 1 && await tip.locator('[data-agent-avatar]').count() === 2 &&
    await tip.locator('svg.lucide-chevron-right').count() === 1 &&
    (await tip.getAttribute('aria-label')).includes('交接详情'), '两个头像和展开箭头都在同一可点击行内');
  check(!/切换 Agent|Token|新会话|1 条消息/.test(await agentRow.innerText()) &&
    !await detail.isVisible() && !await stats.isVisible(), '默认只展示切换方向，交接统计和正文收起');
  await agentRow.screenshot({ path: join(SHOTS, 'switch-collapsed.png') });
  const bounds = await tip.boundingBox();
  await tip.click({ position: { x: bounds.width - 6, y: bounds.height / 2 } });
  await stats.waitFor();
  check(await stats.isVisible() && /新会话，1 条消息，约 [\d,]+ Token/.test(await stats.innerText()),
    '点击行末空白区域展开续接方式、消息数和预估 Token');
  await formatted.getByText('切换前的基础回复。', { exact: true }).first().waitFor();
  check(await formatted.isVisible() && await preview.getAttribute('aria-pressed') === 'true' &&
    await markdown.getAttribute('aria-pressed') === 'false', '默认选中预览，提供 Markdown 入口');
  check(await formatted.getByText(/以下为历史记录/).count() === 0 && await handoffDetail.getByText(/预览选入|已截短|未带入/).count() === 0,
    '预览省去固定说明和无异常时的重复统计');
  check(await preview.evaluate(el => getComputedStyle(el).backgroundColor) !==
    await markdown.evaluate(el => getComputedStyle(el).backgroundColor), '高亮当前视图');
  await agentRow.screenshot({ path: join(SHOTS, 'switch-expanded.png') });
  const storedText = db.getSwitchesBySession('switch-main').at(-1).handoffSummary;
  const callsBeforeToggle = calls.length;
  await markdown.click();
  check(await original.textContent() === storedText && storedText.includes('以下为历史记录') &&
    await markdown.getAttribute('aria-pressed') === 'true' && await preview.getAttribute('aria-pressed') === 'false',
    'Markdown 源码逐字匹配交接快照，按钮允许返回');
  await preview.press('Enter');
  await formatted.waitFor();
  check(await formatted.isVisible() && !await original.isVisible(), '键盘可切回富文本');
  await markdown.click();
  await tip.press('Space');
  check(!await detail.isVisible(), '空格收起交接详情');
  await tip.press('Enter');
  await formatted.waitFor();
  check(await formatted.isVisible() && calls.length === callsBeforeToggle, '重新展开默认恢复富文本，切换视图无模型调用');
  await tip.click();
  check(!await detail.isVisible(), '再次点击收起交接详情');
  const agentEvents = db.getSwitchesBySession('switch-main');
  check(agentEvents.length === 2 && agentEvents[1].kind === 'agent' &&
    agentEvents[1].fromAgentId === 'antigravity' && agentEvents[1].toAgentId === 'codex' &&
    db.getSession('switch-main').agent_id === 'codex', 'Agent 切换持久化到会话与事件表');

  await page.locator('[data-model-trigger]').filter({ hasText: 'GPT-5.4' }).waitFor();
  const textarea = page.locator('t-chat-sender textarea');
  await textarea.fill('切换后继续。');
  await textarea.press('Enter');
  await page.locator('[data-msg-list]').getByText('切换后自动续接回复。', { exact: true }).first().waitFor();
  const lastCall = calls[calls.length - 1];
  check(lastCall.agentId === 'codex' && lastCall.model === 'gpt-5.4',
    '切换 Agent 后自动解析并携带新 Agent 的默认模型', `${lastCall.agentId}/${lastCall.model}`);
  await page.reload();
  await tip.waitFor();
  check(!await stats.isVisible(), '刷新后默认收起交接详情');
  await tip.click();
  await formatted.waitFor();
  await markdown.click();
  check(await original.textContent() === storedText && lastCall.prompt.includes(storedText), '刷新后原文和实际传入快照一致');
  check(/新会话，1 条消息，约 [\d,]+ Token/.test(await stats.innerText()), '刷新后保留切换时的上下文统计');
  await tip.click();
  check(await switchRows().count() === 1, '自动解析与回退模型不会新增状态行');
  const orderAfter = await page.locator('[data-msg-list]').evaluate(root => Array.from(root.children).map(el => {
    if (el.matches('[data-session-switch-row]')) return `switch:${el.getAttribute('data-switch-kind')}`;
    if (el.matches('[data-message-id]')) return `msg:${el.getAttribute('data-message-id')}`;
    return null;
  }).filter(Boolean));
  const switchRowIndex = orderAfter.indexOf('switch:agent');
  const lastMessageIndex = orderAfter.findLastIndex(entry => entry.startsWith('msg:'));
  check(orderAfter[0] === 'msg:main-history' && switchRowIndex === 1 && lastMessageIndex > switchRowIndex &&
    !orderAfter.includes('switch:model'),
    '连续切换折叠后的最新状态行位于后续消息之前', orderAfter.join(' > '));
  await page.screenshot({ path: join(SHOTS, 'success-light.png'), fullPage: true });

  const details = page.locator('#conversation-details');
  await page.locator('[data-thread-panel-toggle]').click();
  const source = details.getByRole('button', { name: /最初请求.*切换后继续/ });
  await source.waitFor();
  check(await source.isVisible(), '会话详情提供任务要点和对应原文');
  await source.click();
  await details.waitFor({ state: 'hidden' });
  check(await page.locator('[data-message-id]').filter({ hasText: '切换后继续。' }).first().isVisible(), '点选任务要点回到来源消息');
  await page.setViewportSize({ width: 390, height: 844 });
  check(await tip.evaluate(el => {
    const y = [...el.querySelectorAll('[data-switch-from], [data-switch-to], svg.lucide-chevron-right')]
      .map(node => { const rect = node.getBoundingClientRect(); return rect.y + rect.height / 2; });
    return y.length === 3 && Math.max(...y) - Math.min(...y) < 1 && el.scrollWidth <= el.clientWidth + 1;
  }), '390px 窄屏仍保持头像、名称与箭头同一行');
  await tip.click();
  await formatted.waitFor();
  check(await handoffDetail.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '窄屏下富文本与交接信息不横向溢出');
  await markdown.click();
  check(await original.textContent() === storedText && await handoffDetail.evaluate(el => el.scrollWidth <= el.clientWidth + 1),
    '窄屏下原文不横向溢出');
  await page.setViewportSize({ width: 1280, height: 850 });

  await page.goto(`${base}/chat/switch-leading`);
  await switchRows().first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-session-switch-row]').length === 1);
  check(await switchRows().count() === 1, '同一条消息前连续多次切换只显示一条状态行');
  const leadingRow = switchRows().first();
  check(await leadingRow.getAttribute('data-switch-id') === leadingLatest?.id &&
    await leadingRow.getAttribute('data-switch-kind') === 'model',
    '连续切换以最新一次为准', leadingLatest?.id ?? '');
  check((await leadingRow.locator('[data-switch-from]').innerText()).trim() === 'Gemini 4 Neon' &&
    (await leadingRow.locator('[data-switch-to]').innerText()).trim() === 'Gemini 4 Pro',
    '连续切换状态行显示最新一次切换的前后值');
  const leadingOrder = await page.locator('[data-msg-list]').evaluate(root => Array.from(root.children).map(el => {
    if (el.matches('[data-session-switch-row]')) return `switch:${el.getAttribute('data-switch-kind')}`;
    if (el.matches('[data-message-id]')) return `msg:${el.getAttribute('data-message-id')}`;
    return null;
  }).filter(Boolean));
  check(leadingOrder.join(' > ') === 'msg:leading-history > switch:model',
    '连续切换后的最新状态行仍位于上一条消息之后', leadingOrder.join(' > '));
  check(db.getSwitchesBySession('switch-leading').length === 4, '展示折叠不删除已持久化的切换事件');
  await page.screenshot({ path: join(SHOTS, 'leading-light.png'), fullPage: true });
  await leadingRow.locator('summary').click();
  const resumed = leadingRow.locator('[data-handoff-content="rich"]');
  await resumed.getByText(historyPreamble, { exact: true }).first().waitFor();
  check(await resumed.getByText(historyPreamble, { exact: true }).count() === 1 &&
    await resumed.getByText(/上次答复后的新增记录/).count() === 0, '预览只省去开头的固定说明，保留消息内的同文引用');
  check((await leadingRow.locator('p').first().innerText()).includes('续接会话，新增 2 条消息，约 90 Token，2 条未带入，1 条已截短'),
    '包含省略或截短时分别显示数量，连续切换仍能查看交接');
  await leadingRow.locator('summary').click();
  check(pageErrors.length === 0, '成功路径没有未捕获异常', pageErrors.slice(0, 2).join(' | '));

  await page.goto(`${base}/chat/switch-fail`);
  await page.locator('[data-msg-list]').getByText('失败回滚样例。', { exact: true }).first().waitFor();
  await page.route('**/api/sessions/switch-fail/model', route => route.fulfill({
    status: 500, contentType: 'application/json', body: '{}',
  }), { times: 1 });
  await page.locator('[data-model-trigger]').click();
  await page.locator('[data-model-id="gemini-4-pro"]').click();
  await page.getByText('切换模型失败，请重试。', { exact: true }).first().waitFor();
  await page.locator('[data-model-trigger][title="Gemini 4 Neon"]').waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-model-trigger]')?.disabled);
  check(await switchRows().count() === 0, '模型切换失败不产生状态行');
  check(db.getSession('switch-fail').model === 'gemini-4-neon' && db.getSwitchesBySession('switch-fail').length === 0,
    '模型切换失败回滚会话且不落事件');

  await page.route('**/api/sessions/switch-fail/handoff', route => route.fulfill({
    status: 500, contentType: 'application/json', body: '{}',
  }), { times: 1 });
  await page.locator('[data-chat-agent-switch]').click();
  await page.locator('button[data-agent="codex"]').click();
  await page.getByText('切换 Agent 失败，请重试。', { exact: true }).first().waitFor();
  await page.waitForFunction(expected => {
    const trigger = document.querySelector('[data-chat-agent-switch]');
    return trigger && !trigger.disabled && trigger.textContent.includes(expected);
  }, oldAgentName);
  check(await switchRows().count() === 0, 'Agent 切换失败不产生状态行');
  check(db.getSession('switch-fail').agent_id === 'antigravity' && db.getSwitchesBySession('switch-fail').length === 0,
    'Agent 切换失败保留原 Agent 且不落事件');

  console.log('\n[4] 浏览器：窄屏、深色与英文状态行');
  await page.goto(`${base}/chat/switch-history`);
  await switchRows().first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-session-switch-row]').length === 2);
  const historyOrder = await page.locator('[data-msg-list]').evaluate(root => Array.from(root.children).map(el => {
    if (el.matches('[data-session-switch-row]')) return `switch:${el.getAttribute('data-switch-kind')}`;
    if (el.matches('[data-message-id]')) return `msg:${el.getAttribute('data-message-id')}`;
    return null;
  }).filter(Boolean));
  check(historyOrder.join(' > ') === 'msg:history-m1 > switch:model > msg:history-m2 > switch:agent > msg:history-m3',
    '有消息隔开的切换状态行分别保留', historyOrder.join(' > '));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await switchRows().first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-session-switch-row]').length === 2);
  const narrow = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-session-switch-row]')];
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      rows: rows.map(row => {
        const rect = row.getBoundingClientRect();
        return { scroll: row.scrollWidth, client: row.clientWidth, right: rect.right, left: rect.left };
      }),
    };
  });
  check(narrow.rows.every(row => row.scroll <= row.client + 1), '窄屏下状态行不横向溢出', JSON.stringify(narrow.rows));
  check(narrow.rows.every(row => row.left >= 0 && row.right <= 390.5), '窄屏下状态行留在可视宽度内');
  await page.screenshot({ path: join(SHOTS, 'narrow.png'), fullPage: true });

  await page.setViewportSize({ width: 1280, height: 850 });
  await request(base, '/api/preferences', 'PATCH', { theme: 'dark' });
  await page.reload();
  await switchRows().first().waitFor();
  const darkStyle = await switchRows().first().evaluate(el => {
    const style = getComputedStyle(el);
    return { bg: style.backgroundColor, border: style.borderTopWidth, color: style.color };
  });
  check(darkStyle.bg === 'rgba(0, 0, 0, 0)' && darkStyle.border === '0px',
    '深色主题下状态行仍无外框与底色', JSON.stringify(darkStyle));
  const legacy = switchRows().nth(1).locator('summary');
  check(await legacy.locator('svg.lucide-triangle-alert').isVisible() &&
    (await legacy.getAttribute('aria-label')).includes('有附件未交接'), '收起时仍然提醒附件未交接');
  await legacy.click();
  const legacyRow = switchRows().nth(1);
  const rich = legacyRow.locator('[data-handoff-content="rich"]');
  await rich.locator('h3').first().waitFor();
  await legacyRow.screenshot({ path: join(SHOTS, 'rich-dark.png') });
  check(await rich.locator('h3').first().innerText() === '先验证指标，再验证系统' &&
    await rich.locator('strong').filter({ hasText: '指标校准' }).count() === 1 &&
    await rich.locator('ol li ul li').count() === 2, '旧记录按角色分段，支持标题、加粗与嵌套列表');
  check(await rich.locator('table').count() === 1 && await rich.locator('math').count() > 0 &&
    (await rich.locator('pre').innerText()).includes('助手：**代码中的文字**'), '表格、数学公式和代码块正确渲染，代码不被改写');
  const images = await rich.locator('img').evaluateAll(nodes => nodes.map(node => node.getAttribute('src')));
  check(images.length === 0 && mediaRequests.length === 0, '打开交接详情不请求嵌入图片', JSON.stringify({ images, mediaRequests }));
  await legacyRow.getByRole('button', { name: 'Markdown' }).click();
  check(await legacyRow.locator('[data-handoff-content="source"]').textContent() === legacyText,
    '旧版 Markdown 交接原文与数据库记录逐字相同');
  await legacy.click();
  await page.screenshot({ path: join(SHOTS, 'success-dark.png'), fullPage: true });

  await request(base, '/api/preferences', 'PATCH', { interfaceLanguage: 'en' });
  await page.reload();
  await switchRows().first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-session-switch-row]').length === 2);
  const enLabels = await switchRows().evaluateAll(rows => rows.map(row => row.innerText.trim()));
  check(enLabels[0]?.includes('Switched model') && enLabels[0]?.includes('Gemini 4 Neon') && enLabels[0]?.includes('Gemini 4 Pro'),
    '英文界面下模型状态行切换语言', enLabels[0]?.slice(0, 60));
  const enHandoff = await legacy.getAttribute('aria-label');
  check(!enLabels[1]?.includes('Switched agent') && enLabels[1]?.includes(oldAgentName) && enLabels[1]?.includes(newAgentName) &&
    enHandoff.includes('Switched agent') && enHandoff.includes('Handoff details'), '英文界面也只显示名称，可访问名称随语言切换', enLabels[1]?.slice(0, 60));
  const enAria = await switchRows().first().getAttribute('aria-label');
  check(enAria === `Switched model: Gemini 4 Neon to Gemini 4 Pro`, '英文状态行可访问名称随语言切换', enAria);
  await page.screenshot({ path: join(SHOTS, 'success-en.png'), fullPage: true });
  await legacy.click();
  await legacyRow.getByRole('button', { name: 'Markdown' }).click();
  check(await legacyRow.getByRole('button', { name: 'Preview' }).isVisible(), '英文界面原文与富文本入口已本地化');
  check(pageErrors.length === 0, '完整浏览器流程没有未捕获异常', pageErrors.slice(0, 2).join(' | '));
  await context.close();

  console.log(`\n  截图：${SHOTS}`);
} catch (error) {
  failed = true;
  console.error('\n验证失败：', error);
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await closeTestDatabases(process.env.CLAB_DATA_DIR);
}
console.log(`\n=== 切换状态行：${passed} 项断言完成${failed ? '（存在失败）' : '，全部通过'} ===`);
process.exit(failed ? 1 : 0);
