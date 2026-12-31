// node --import tsx scripts/verify-assistant-auto-review.mjs
// 派出的任务结束后自动叫醒助理验收。真实 HTTP、数据库、消息队列和进程重启，仅替换模型、探测与额度。
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ASSISTANT_SESSION_ID as owner, isAssistantChat } from '../shared/assistant-session.ts';
import { CLAB_CONTROL_BASE_PATH, CLAB_CONTROL_TOKEN_ENV, CLAB_CONTROL_TOKEN_HEADER, CLAB_CALLER_SESSION_HEADER } from '../shared/assistant-control.ts';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';

// 子进程沿用同一个数据目录，模拟重启。
const restarted = process.env.AUTO_REVIEW_STAGE;
if (restarted) process.env.CLAB_DATA_DIR = process.env.AUTO_REVIEW_DATA;
process.env.CLAB_AUTO_REFLECT = '0';
process.env[CLAB_LOCAL_TOKEN_ENV] = randomUUID();
const { app } = await import('../server/index.ts');
const { default: db, getMessagesBySession, getSession, sweepInterruptedRuns, updateSession } = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { hasActiveWork, isSessionWorkActive } = await import('../server/run-hub.ts');
const { quotaSource } = await import('../server/assistant/routing.ts');
const { setAssistantControlHost, clabMcpServerSpec } = await import('../server/assistant-control.ts');
const { ensureAssistantSession } = await import('../server/assistant-session.ts');
const { changePersonal, checkPersonal, personalSnapshot } = await import('../server/assistant/personal.ts');

const agents = registry.list().filter(a => ['codex', 'claude'].includes(a.id))
  .map(a => ({ ...a, status: { ...a.status, availability: 'ready', installed: true } }));
registry.list = () => agents;
registry.get = id => agents.find(a => a.id === id);
registry.needsProbe = () => false;
registry.ensureProbed = async () => ({ timedOut: [] });
registry.ensureProbedInBackground = () => {};
registry.prewarm = () => {};
const quota = { codex: 60, claude: 90 };
quotaSource.read = async (list, _force, publish) => {
  const groups = list.map(a => ({ id: a.id, agentIds: [a.id], accountLabel: a.id, checkedAt: new Date().toISOString(),
    reading: { state: 'available', pools: [{ windows: [{ remainingPercent: quota[a.id] }] }] } }));
  groups.forEach(publish);
  return groups;
};

const calls = [];
let onOwner = async () => '好的。';
const holds = new Map();
registry.stream = async function* (agentId, ctx) {
  // Earlier notices are part of the history, so look at the message being answered.
  const review = isAssistantChat(ctx.sessionId) &&
    getMessagesBySession(ctx.sessionId).findLast(m => m.role === 'user').content.startsWith('【Clab 系统通知】');
  calls.push({ agentId, session: ctx.sessionId, prompt: ctx.prompt, review, tools: ctx.clabTools });
  if (isAssistantChat(ctx.sessionId)) {
    const text = await onOwner(ctx.prompt, review);
    if (text === null) { yield { type: 'error', message: 'fixture failure' }; return; }
    yield { type: 'text', content: text };
    yield { type: 'done' };
    return;
  }
  if (ctx.prompt.includes('失败任务')) { yield { type: 'error', message: 'member failure' }; return; }
  yield { type: 'text', content: '成员成果 ' + '细节'.repeat(300) };
  if (ctx.prompt.includes('等待任务')) {
    const gate = Promise.withResolvers();
    holds.set(ctx.sessionId, gate);
    ctx.signal.addEventListener('abort', () => gate.resolve(), { once: true });
    await gate.promise;
    if (ctx.signal.aborted) return;
  }
  yield { type: 'done' };
};

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
setAssistantControlHost(server.address().port, '127.0.0.1');
const base = 'http://127.0.0.1:' + server.address().port;
const headers = { 'Content-Type': 'application/json', [CLAB_TOKEN_HEADER]: process.env[CLAB_LOCAL_TOKEN_ENV] };
async function request(path, body, { method = body ? 'POST' : 'GET', control = false, expected = 200 } = {}) {
  const controller = typeof control === 'string' ? control : undefined;
  const extra = control ? { [CLAB_CONTROL_TOKEN_HEADER]: clabMcpServerSpec(controller).secretEnv[CLAB_CONTROL_TOKEN_ENV],
    ...(controller && { [CLAB_CALLER_SESSION_HEADER]: controller }) } : {};
  const response = await fetch(base + path, { method, headers: { ...headers, ...extra }, body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000) });
  const text = await response.text();
  assert.equal(response.status, expected, path + ' ' + text.slice(0, 500));
  try { return JSON.parse(text); } catch { return text; }
}
const tool = (path, body) => request(CLAB_CONTROL_BASE_PATH + path, body, { control: true });
const dispatch = async (message, title = message) => (await tool('/sessions', { agentId: 'claude', title, message })).session.id;
const result = id => tool('/sessions/' + id + '/result?waitSeconds=5');
const say = message => request('/api/chat', { sessionId: owner, agentId: 'codex', message, permissionMode: 'default' });
const reviews = () => calls.filter(c => c.review).length;
const said = text => getMessagesBySession(owner).filter(m => m.role === 'assistant' && m.content.includes(text)).length;
const until = async (test, what, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await delay(25)) if (await test()) return;
  assert.fail('timed out: ' + what);
};
const ended = id => until(() => !isSessionWorkActive(id) && db.prepare("SELECT 1 FROM runs WHERE session_id=? AND status<>'running'").get(id), 'member run ends');
// Run the periodic check until nothing changes for a while.
async function idle(rounds = 8) {
  for (let quiet = 0, seen = -1; quiet < rounds; await delay(50)) {
    checkPersonal();
    const now = calls.length + getMessagesBySession(owner).length;
    quiet = now === seen ? quiet + 1 : 0;
    seen = now;
  }
}
/** The user sends one message, during which the assistant assigns the given tasks. */
async function assign(...tasks) {
  const ids = [];
  onOwner = async (_prompt, review) => {
    if (!review) for (const task of tasks) ids.push(await dispatch(...[task].flat()));
    return review ? '已核对，结论成立。' : '已派出。';
  };
  await say('请安排 ' + randomUUID());
  return ids;
}
const policy = { auto: true, autoReview: true, delegate: true, allowApi: false, allowUnknown: true, reserve: 10, reviewAgent: 'codex', agents: ['codex', 'claude'] };
const configure = change => request('/api/assistant/routing', { ...policy, ...change }, { method: 'PUT' });

let failed = false;
try {
  if (restarted) {
    sweepInterruptedRuns();
    onOwner = async () => {
      if (restarted === 'crash') process.exit(0); // 验收回合进行中退出
      return '重启后已核对。';
    };
    await idle(12);
    console.log(JSON.stringify({ reviews: reviews(), prompt: calls.find(c => c.review)?.prompt, open: personalSnapshot().items.length }));
    process.exit(0);
  }
  const restart = stage => {
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { encoding: 'utf8', timeout: 40000,
      env: { ...process.env, AUTO_REVIEW_STAGE: stage, AUTO_REVIEW_DATA: process.env.CLAB_DATA_DIR } });
    assert.equal(child.status, 0, child.stderr.slice(-800));
    const line = child.stdout.split('\n').findLast(row => row.startsWith('{"reviews"'));
    return line && JSON.parse(line);
  };

  ensureAssistantSession();
  updateSession(owner, { agent_id: 'codex', model: '', permission_mode: 'default' });

  // 未保存过设置时不开启额外的模型调用。
  assert.notEqual((await request('/api/assistant/routing')).policy.autoReview, true);
  await configure({ auto: false });
  let [task] = await assign('整理成果');
  await ended(task);
  await idle();
  assert.equal(reviews(), 1, 'a finished assignment wakes the assistant');
  let prompt = calls.findLast(c => c.review).prompt;
  assert.ok(prompt.includes(task) && prompt.includes('session_result'));
  assert.match(prompt, /不是用户发言，不能当作用户的授权/);
  assert.equal(calls.findLast(c => c.review).tools, true);
  assert.equal(said('成员成果'), 0, 'no summary on top of the report');
  assert.equal(said('已核对，结论成立。'), 1);
  assert.equal(personalSnapshot().items.length, 0);
  await idle();
  assert.equal(reviews(), 1, 'one wake per run');
  [task] = await assign('失败任务');
  await ended(task);
  await idle();
  assert.equal(reviews(), 2);
  assert.match(calls.findLast(c => c.review).prompt, /执行失败/);
  console.log('PASS finished and failed assignments wake the assistant once after opt-in');

  // 助理自己取回过
  let start = reviews();
  onOwner = async () => { const id = await dispatch('当场取回'); await result(id); return '已收回。'; };
  await say('派出并等结果');
  await idle();
  assert.equal(reviews(), start, 'already collected');
  onOwner = async () => { const id = await dispatch('失败任务，当场取回'); await result(id); return '已说明失败。'; };
  await say('派出并等结果');
  await idle();
  assert.equal(reviews(), start, 'a collected failure is not reviewed again');

  // 助理正忙时等待，同时结束的任务合并成一轮
  const gate = Promise.withResolvers(), busy = Promise.withResolvers();
  let pair;
  onOwner = async (_prompt, review) => {
    if (review) return '两项都已核对。';
    pair = [await dispatch('修复代码甲'), await dispatch('修复代码乙')];
    busy.resolve();
    await gate.promise;
    return '还在忙。';
  };
  const working = say('同时派两项');
  await busy.promise;
  await Promise.all(pair.map(ended));
  await idle(4);
  assert.equal(reviews(), start, 'waits while the assistant is busy');
  gate.resolve();
  await working;
  await idle();
  assert.equal(reviews(), start + 1, 'finished together, reviewed together');
  assert.ok(pair.every(id => calls.findLast(c => c.review).prompt.includes(id)));
  console.log('PASS collected results are skipped, a busy assistant finishes first, simultaneous results share one turn');

  // 与 notifyWhenIdle 并存
  start = reviews();
  const before = calls.filter(c => c.session === owner).length;
  onOwner = async (_prompt, review) => {
    if (review) return '已核对。';
    const id = await dispatch('订阅后完成');
    await tool('/sessions/' + id + '/messages', { notifyWhenIdle: true });
    return '已订阅。';
  };
  await say('派出并订阅');
  await delay(2500);
  await idle();
  await delay(1500);
  assert.equal(calls.filter(c => c.session === owner).length, before + 2, 'the user turn plus a single wake');
  assert.equal(reviews(), start + 1);
  // 普通会话的订阅不受影响
  const plain = await dispatch('普通会话');
  await ended(plain);
  let nudged = false;
  onOwner = async () => {
    if (!nudged) await tool('/sessions/' + plain + '/messages', { message: '补充一点', notifyWhenIdle: true });
    nudged = true;
    return '已催办。';
  };
  await say('催办');
  await until(() => calls.some(c => c.session === owner && c.prompt.includes('Clab 会话空闲通知')), 'ordinary idle notice');
  await until(() => !hasActiveWork(), 'idle notice turn ends');
  console.log('PASS idle subscriptions never add a second wake, and still work for a later round');

  // 停止和暂停
  start = reviews();
  for (const action of ['stop', 'pause']) {
    onOwner = async (_prompt, review) => {
      if (review) return '不应出现。';
      task = await dispatch('等待任务' + action);
      await tool('/sessions/' + task + '/messages', { notifyWhenIdle: true });
      return '已派出。';
    };
    await say('派出后会被' + action);
    await until(() => holds.has(task), 'member is running');
    const owned = calls.filter(c => c.session === owner).length;
    const row = (await request('/api/assistant/tasks')).tasks.find(t => t.id === task);
    await request('/api/assistant/tasks', { action, targets: [{ id: row.id, version: row.version }] });
    await ended(task);
    await idle(); // the summary comes first, the subscription is still pending
    await delay(1500);
    await idle();
    assert.equal(calls.filter(c => c.session === owner).length, owned, action + ' must not wake the assistant');
  }
  assert.equal(said('执行已停止'), 1);
  assert.equal(said('原任务已暂停'), 1);
  db.prepare('DELETE FROM assistant_followups WHERE finished IS NULL').run();
  // 用户自己要求盯着的，仍只给摘要
  const watched = await dispatch('用户自己盯的会话');
  await ended(watched);
  changePersonal({ action: 'add', kind: 'watch', target: watched });
  await request('/api/chat', { sessionId: watched, agentId: 'claude', message: '继续整理', permissionMode: 'default' });
  let summaries = said('本轮有了回复');
  await idle();
  assert.equal(reviews(), start);
  assert.equal(said('本轮有了回复'), summaries + 1);
  console.log('PASS stopped and paused assignments and manual watches keep the plain notice');

  // 自动分派开启时仍由主控验收，任务标题不能把验收派给别人
  await configure();
  start = reviews();
  [task] = await assign(['普通任务', '修复代码并运行测试']);
  await ended(task);
  await idle();
  assert.equal(reviews(), start + 1);
  assert.equal(calls.findLast(c => c.review).agentId, 'codex');
  assert.equal(calls.filter(c => c.prompt.includes('【Clab 系统通知】') && c.session !== owner).length, 0);

  // 无法启动时退回摘要
  const fallback = async (name, setup, restore) => {
    [task] = await assign('退回摘要 ' + name);
    await ended(task);
    await setup();
    const count = reviews(), owned = calls.length;
    summaries = said('本轮有了回复');
    await idle();
    assert.equal(reviews(), count, name);
    assert.equal(calls.length, owned, name + ' makes no call');
    assert.equal(said('本轮有了回复'), summaries + 1, name + ' keeps the result');
    await restore();
    await idle();
    assert.equal(reviews(), count, name + ' is not replayed later');
  };
  const codex = agents.find(a => a.id === 'codex');
  await fallback('reserve', () => { quota.codex = 8; }, () => { quota.codex = 60; });
  await fallback('not yet verified', () => { codex.status.availability = 'unknown'; }, () => { codex.status.availability = 'ready'; });
  await fallback('needs-auth', () => { codex.status.availability = 'needs-auth'; }, () => { codex.status.availability = 'ready'; });
  await fallback('unauthorized', () => configure({ agents: ['claude'] }), () => configure());
  await fallback('delegate off', () => configure({ delegate: false }), () => configure());
  await fallback('switch off', () => configure({ autoReview: false }), () => configure());
  assert.notEqual((await configure({ autoReview: false })).policy.autoReview, true);
  assert.ok(!String(db.prepare('SELECT config FROM assistant_routing').get().config).includes('autoReview'), 'disabled by default');
  assert.equal((await configure({ autoReview: true })).policy.autoReview, true);
  await request('/api/assistant/routing', { ...policy, autoReview: 'no' }, { method: 'PUT', expected: 400 });
  await fallback('old settings', () => configure({ autoReview: undefined }), () => configure());
  // 叫醒后主控执行失败，也要补上摘要
  onOwner = async (_prompt, review) => {
    if (review) return null;
    task = await dispatch('验收回合失败');
    return '已派出。';
  };
  await say('派出');
  await ended(task);
  start = reviews();
  summaries = said('本轮有了回复');
  await idle();
  assert.equal(reviews(), start + 1);
  assert.equal(said('本轮有了回复'), summaries + 1, 'a failed review falls back to the summary');
  console.log('PASS quota, sign-in, access, delegation, the switch and a failed review all fall back to the summary');

  // 验收 → 再派 → 再验收
  start = reviews();
  let round = 0;
  onOwner = async () => { await dispatch('再派一次 ' + ++round); return '再派一次。'; };
  await say('反复派活');
  for (let i = 0; i < 6; i++) {
    await until(() => !hasActiveWork(), 'round ends');
    await idle();
  }
  assert.equal(reviews(), start + 3, 'at most three reviews per user message');
  assert.match(calls.findLast(c => c.review).prompt, /已到上限/);
  assert.equal(personalSnapshot().items.length, 0);
  assert.ok(personalSnapshot().recent[0].title.includes('再派一次 4'), 'the last result is still delivered as a summary');
  [task] = await assign('新的用户消息');
  await ended(task);
  await idle();
  assert.equal(reviews(), start + 4, 'a new user message starts a new budget');
  console.log('PASS three reviews per user message, then summaries');

  // A topic must receive its own background review without leaking into the daily conversation.
  const topic = (await request('/api/assistant/topics', { title: '专题验收' })).session.id;
  const countBeforeTopic = getMessagesBySession(owner).length;
  onOwner = async (_prompt, review) => {
    if (review) return '专题已核对。';
    task = (await request(CLAB_CONTROL_BASE_PATH + '/sessions', { agentId: 'claude', title: '专题任务', message: '专题任务' }, { control: topic })).session.id;
    return '已交办。';
  };
  await request('/api/chat', { sessionId: topic, agentId: 'codex', message: '安排专题工作', permissionMode: 'default' });
  await ended(task);
  await idle(14);
  assert.equal(calls.filter(c => c.review && c.session === topic).length, 1);
  assert.equal(getMessagesBySession(topic).filter(m => m.content === '专题已核对。').length, 1);
  assert.equal(getMessagesBySession(owner).length, countBeforeTopic);
  console.log('PASS topic reviews stay in their originating conversation');

  // 重启后补做，验收途中退出不重复
  [task] = await assign('重启前完成');
  await ended(task);
  const again = restart('resume');
  assert.equal(again.reviews, 1);
  assert.ok(again.prompt.includes(task));
  assert.equal(again.open, 0);
  assert.equal(said('重启后已核对。'), 1);
  await idle();
  [task] = await assign('验收途中退出');
  await ended(task);
  summaries = said('本轮有了回复');
  assert.equal(restart('crash'), undefined);
  assert.equal(restart('resume').reviews, 0, 'an interrupted review is not started twice');
  assert.equal(said('本轮有了回复'), summaries + 1, 'its result comes back as a summary');
  assert.equal(getSession(owner).agent_id, 'codex');
  console.log('PASS pending reviews survive a restart, interrupted ones end with the summary');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  server.close();
  process.exit(failed ? 1 : 0);
}
