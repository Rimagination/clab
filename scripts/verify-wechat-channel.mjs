import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { createMessage, createSession, getMessagesBySession, updateSession } from '../server/db.ts';
import { createWechatApi, WECHAT_ORIGIN, wechatOrigin } from '../server/wechat-api.ts';
import { createWechatChannel } from '../server/wechat-channel.ts';
import { checkPersonal, personalSnapshot } from '../server/assistant/personal.ts';
import { registry } from '../server/agents/registry.ts';
import { registerResearchBookRoutes } from '../server/research-book.ts';

const file = path.join(process.env.CLAB_DATA_DIR, 'test-wechat.json');
const events = [];
const replies = [];
const delivered = [];
const cursors = [];
const account = { bot_token: 'test-only-credential', ilink_bot_id: 'test-bot', ilink_user_id: 'owner', baseurl: WECHAT_ORIGIN };
let statusRequests = 0;
let rejectReply = false;
let retryClientId;
const reply = value => Response.json(value);
const api = createWechatApi(async (url, options) => {
  assert.equal(url.origin, WECHAT_ORIGIN);
  const headers = new Headers(options.headers);
  assert.equal(headers.get('iLink-App-Id'), 'bot');
  assert.equal(options.redirect, 'error');
  switch (url.pathname.split('/').at(-1)) {
    case 'get_bot_qrcode':
      assert.equal(url.searchParams.get('bot_type'), '3');
      assert.deepEqual(JSON.parse(options.body), { local_token_list: [] });
      return reply({ qrcode: 'test-private-qr-id', qrcode_img_content: 'https://weixin.qq.com/test-pairing' });
    case 'get_qrcode_status': {
      assert.equal(headers.has('Authorization'), false);
      assert.equal(url.searchParams.get('qrcode'), 'test-private-qr-id');
      statusRequests++;
      const pin = url.searchParams.get('verify_code');
      if (pin !== '2468') return reply({ status: 'need_verifycode' });
      return reply({ status: 'confirmed', ...account });
    }
    case 'getupdates': {
      assert.equal(headers.get('Authorization'), 'Bearer ' + account.bot_token);
      cursors.push(JSON.parse(options.body).get_updates_buf);
      return reply(events.shift() ?? { ret: 0, msgs: [] });
    }
    case 'sendmessage': {
      const { msg } = JSON.parse(options.body);
      assert.equal(msg.to_user_id, account.ilink_user_id);
      if (msg.context_token === 'context-27') {
        if (!retryClientId) {
          retryClientId = msg.client_id;
          return new Response(null, { status: 503 });
        }
        assert.equal(msg.client_id, retryClientId);
      }
      if (rejectReply) return reply({ ret: -2 });
      replies.push({ context: msg.context_token, text: msg.item_list[0].text_item.text });
      return reply({ ret: 0 });
    }
    default: throw new Error('Unexpected endpoint');
  }
});

const moment = new Date().toISOString();
for (const id of ['book', 'another']) createSession({ id, title: '《时空智能》测试课题组', kind: 'group',
  agent_ids: '["codex","gemini"]', orchestration: 'research', model: '', created_at: moment, updated_at: moment });
const app = express();
app.use(express.json());
app.post('/api/group-chat', (req, res) => {
  delivered.push(req.body);
  const id = `reply-${delivered.length}`;
  createMessage({ id, session_id: req.body.sessionId, role: 'assistant', content: '已记下这条编辑意见。', created_at: moment });
  res.type('text/event-stream');
  for (const event of [{ type: 'group_note', messageId: id }, { type: 'done', researchCompleted: true }]) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
});
let port;
const channel = createWechatChannel(() => ({ port }), { api, file });
channel.register(app);
registerResearchBookRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
port = server.address().port;
const base = `http://127.0.0.1:${port}/api/im/wechat`;

async function request(route = '', method = 'GET', body, status = 200, headers = {}) {
  const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal(response.status, status);
  return response.headers.get('Content-Type')?.includes('json') ? response.json() : undefined;
}

async function until(check, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  assert.fail(label);
}

const message = (id, text, overrides = {}) => ({ message_id: id, message_type: 1, from_user_id: account.ilink_user_id,
  context_token: `context-${id}`, item_list: [{ type: 1, text_item: { text } }], ...overrides });

try {
  assert.throws(() => wechatOrigin('https://ilinkai.weixin.qq.com.evil.invalid'));
  assert.throws(() => wechatOrigin('https://ilinkai.weixin.qq.com@evil.invalid'));
  assert.deepEqual(await request(), { state: 'disconnected' });
  await request('/login', 'POST', { sessionId: 'book' }, 403, { 'Sec-Fetch-Site': 'cross-site' });
  const cancelled = await request('/login', 'POST', { sessionId: 'book' }, 202);
  await request(`/login/${cancelled.id}`, 'DELETE', undefined, 204);
  assert.equal((await request(`/login/${cancelled.id}`)).state, 'expired');
  assert.equal(existsSync(file), false);
  const login = await request('/login', 'POST', { sessionId: 'book' }, 202);
  await request('/login', 'POST', { sessionId: 'another' }, 409);
  const flow = `/login/${login.id}`;
  const waiting = await until(async () => { const state = await request(flow); return state.state === 'waiting' && state; }, 'QR rendered');
  assert.equal(waiting.qr, 'https://weixin.qq.com/test-pairing');
  assert.doesNotMatch(JSON.stringify(waiting), /test-private-qr-id/);
  await until(async () => (await request(flow)).state === 'pin', 'PIN challenge');
  await request(flow + '/code', 'POST', { pin: '1234' }, 204);
  await until(async () => !!(await request(flow)).error, 'wrong PIN should be visible');
  await request(flow + '/code', 'POST', { pin: '2468' }, 204);
  await until(async () => (await request()).state === 'connected', 'authorization');
  assert.ok(statusRequests >= 3);
  assert.doesNotMatch(JSON.stringify(await request(flow)), /test-only-credential/);
  assert.doesNotMatch(JSON.stringify(await request()), /test-only-credential/);
  await request('', 'DELETE', { sessionId: 'another' }, 409);

  const prompt = '把咸海影像查询的例子讲透，保留真实查询参数';
  events.push({ get_updates_buf: 'cursor-1', msgs: [message(1, prompt, { from_user_id: 'unapproved' }),
    message(2, prompt, { group_id: 'any-group' }), message(3, prompt), message(3, prompt)] });
  await until(() => replies.length === 1, 'reply reached WeChat');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].message, prompt);
  assert.equal(delivered[0].sessionId, 'book');
  assert.equal(delivered[0].orchestration, 'research');
  assert.deepEqual(delivered[0].agentIds, ['codex', 'gemini']);
  assert.equal(delivered[0].backgroundTurn, true);
  assert.deepEqual(replies[0], { context: 'context-3', text: '已记下这条编辑意见。' });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).cursor, 'cursor-1');

  channel.stop();
  const restored = createWechatChannel(() => ({ port }), { api, file });
  restored.start();
  try {
    events.push({ get_updates_buf: 'cursor-2', msgs: [message(3, prompt), message(4, '上次结果')] });
    await until(() => replies.length === 2, 'persisted reply after restart');
    assert.ok(cursors.includes('cursor-1'));
    assert.equal(delivered.length, 1);
    assert.equal(replies[1].context, 'context-4');
    rejectReply = true;
    events.push({ msgs: [message(5, prompt)] });
    await until(() => delivered.length === 2 && JSON.parse(readFileSync(file, 'utf8')).lastReply === 'reply-2', 'store result before WeChat push');
    rejectReply = false;
    events.push({ msgs: [message(6, '上次结果')] });
    await until(() => replies.some(item => item.context === 'context-6'), 'expired reply context can be recovered in a new incoming message');
  } finally { restored.stop(); }
  await request('', 'DELETE', { sessionId: 'book' }, 204);
  assert.deepEqual(await request(), { state: 'disconnected' });
  assert.equal(existsSync(file), false);

  const workspace = path.join(process.env.CLAB_DATA_DIR, 'assistant-book');
  mkdirSync(path.join(workspace, 'drafts'), { recursive: true });
  writeFileSync(path.join(workspace, 'outline.md'), '### 第 3 章 大语言模型与时空查询\n');
  writeFileSync(path.join(workspace, 'drafts', 'ch03.md'), '# 第 3 章 大语言模型与时空查询\n\n使用 `aral-nasa-84437` 查询影像。\n');
  updateSession('book', { title: '《时空智能零基础入门》课题组', cwd: workspace, agent_ids: '["codex","zcode","antigravity"]' });
  updateSession('another', { title: '另一个课题组' });
  writeFileSync(path.join(process.env.CLAB_DATA_DIR, 'model-catalog.json'), JSON.stringify({
    version: 5, fetchedAt: Date.now(), agents: { codex: ['fixture-codex'] }, providers: {}, defaults: { codex: 'fixture-codex' },
  }));
  const stages = [];
  let needsFigure = false;
  registry.needsProbe = () => false;
  const realAgent = registry.get.bind(registry);
  registry.get = id => {
    const candidate = realAgent(id);
    return ['codex', 'antigravity'].includes(id) && candidate
      ? { ...candidate, status: { ...candidate.status, availability: 'ready' } } : candidate;
  };
  // The choice of controller now comes from the ready roster.
  registry.list = () => ['codex','antigravity'].map(id=>registry.get(id));
  registry.modelsFor = async id => {
    const modelId = id === 'codex' ? 'fixture-codex' : 'gemini-4-neon';
    return [{ modelId, name:modelId }];
  };
  let failCodexSwitch = false;
  registry.stream = async function* (agent, { prompt, conversationOnly, permissionMode, model }) {
    if (conversationOnly) {
      assert.equal(permissionMode, 'plan');
      const { current, history, candidates } = JSON.parse(prompt.slice(prompt.lastIndexOf('上下文：') + 4));
      let action;
      if (current === '换成 Gemini' || current === '我刚才问的是哪一章？') {
        assert.equal(agent, 'antigravity');
        assert.equal(model, 'gemini-4-neon');
        assert.ok(history.some(message => message.role === 'user' && message.text.includes('第三章')));
        action = { action: 'reply', text: current === '换成 Gemini' ? '可以继续聊第三章。' : '你刚才问的是第三章。' };
      } else if (current === '换成 fixture-codex' && failCodexSwitch) {
        assert.equal(model, 'fixture-codex');
        yield { type: 'error', message: 'Model unavailable' };
        return;
      } else if (current === '你好') action = { action: 'reply', text: '你好，我在。' };
      else if (current.includes('哪一个Agent')) {
        yield { type: 'error', message: 'Reconnecting... 1/5' };
        action = { action: 'reply', text: '我是 Clab 私人助理，这轮用 Codex 跟你聊。' };
      }
      else if (current === '那你听得懂我吗') {
        assert.ok(history.some(message => message.role === 'user' && message.text.includes('哪一个Agent')));
        action = { action: 'reply', text: '听得懂。你刚才问我用的是哪个 Agent。' };
      } else if (current.includes('工作进度')) action = { action: 'overview' };
      else if (current.includes('课题组')) action = { action: 'groups' };
      else if (current.includes('修改进度')) action = { action: 'advance', sessionId: 'book', chapterId: 'ch03' };
      else if (current.includes('进度')) action = { action: 'progress', sessionId: 'book', chapterId: 'ch03' };
      else if (candidates.some(group => group.title.includes('研究手记'))) action = { action: 'reply', text: '你指的是哪个课题组？' };
      else action = { action: 'advance', sessionId: 'book', chapterId: 'ch03' };
      yield { type: 'text', content: JSON.stringify(action) };
      yield { type: 'done', tokens: 10 };
      return;
    }
    stages.push(agent);
    const result = prompt.includes('easyunslop')
      ? { edits: [{ id: 2, text: '程序以 `aral-nasa-84437` 为索引，在影像目录中定位咸海专题。' }] }
      : prompt.includes('你负责科技图书配图')
        ? { target: 2, title: '影像查询', rows: [{ heading: '查询', steps: [{ title: '输入', detail: '地区编号' }, { title: '筛选', detail: '读目录' }] }] }
        : prompt.includes('你是科技书末轮核查编辑')
          ? { accepted: [2], figureAccepted: true, summary: '保留原样的地区编号。',
            decision: needsFigure && !prompt.includes('选时轴图') ? {
              id: 2, question: '本章使用时轴图还是格网图？', reason: '两张图分别服务于不同的教学目标。',
              options: ['时轴图', '格网图'],
            } : null }
          : { summary: '目录地区编号与原稿一致。', findings: [] };
    yield { type: 'text', content: JSON.stringify(result) };
    yield { type: 'done', tokens: 10 };
  };
  const assistant = await request('/login', 'POST', {}, 202);
  await until(async () => (await request(`/login/${assistant.id}`)).state === 'pin', 'assistant PIN challenge');
  await request(`/login/${assistant.id}/code`, 'POST', { pin: '2468' }, 204);
  await until(async () => (await request()).target === 'assistant', 'assistant is the sole pairing target');
  events.push({ msgs: [message(17, '你好'), message(18, '帮我看看现在的工作进度'), message(19, '帮我查一下时空智能第三章的进度')] });
  await until(() => replies.some(item => item.context === 'context-17' && item.text === '你好，我在。'), 'greeting gets a natural acknowledgement');
  await until(() => replies.some(item => item.context === 'context-18' && item.text.includes('现在没有正在运行的任务')), 'global progress without a project name');
  await until(() => replies.some(item => item.context === 'context-19' && item.text.includes('第 3 章') && item.text.includes('待推进')), 'unquoted project shorthand');
  events.push({ msgs: [message(27, '你现在哪一个Agent在和我说话'), message(28, '那你听得懂我吗')] });
  await until(() => replies.some(item => item.context === 'context-27' && item.text.includes('Codex')), 'model gives its real identity');
  await until(() => replies.some(item => item.context === 'context-28' && item.text.includes('刚才问我')), 'model sees preceding turns');
  events.push({ msgs: [message(26, '帮我把时空智能第三章的修改进度告诉我')] });
  await until(() => replies.some(item => item.context === 'context-26' && item.text.includes('待推进')), 'progress phrasing does not start work');
  assert.equal(stages.length, 0, 'status and lookup did not start a chapter');
  events.push({ msgs: [message(20, '有哪些课题组')] });
  await until(() => replies.some(item => item.context === 'context-20' && item.text.includes('另一个课题组')), 'lookup spans groups');
  const advance = '帮我把时空智能第三章往前推一下，照原来的分工，咸海的查询参数保留。给我看改前改后。';
  events.push({ msgs: [message(21, advance), message(21, advance)] });
  await until(() => replies.some(item => item.context === 'context-21' && /已绑定第 3 章/.test(item.text)), 'chapter accepted');
  await until(() => replies.some(item => item.context === 'context-21' && /改前\n.*\n\n改后\n/s.test(item.text)), 'reviewed result sent');
  assert.deepEqual(stages.sort(), ['antigravity','antigravity','codex','codex','zcode'].sort());
  assert.equal(getMessagesBySession('book').filter(item => item.content === advance).length, 1);
  assert.equal(getMessagesBySession('another').filter(item => item.content === advance).length, 0);
  assert.ok(!replies.some(item => item.context === 'context-21' && /需要你选图/.test(item.text)));
  events.push({ msgs: [message(22, '查进度')] });
  await until(() => replies.some(item => item.context === 'context-22' && item.text.includes('已完成')), 'short query uses selected chapter');
  events.push({ msgs: [message(24, '帮我看看现在的工作进度')] });
  await until(() => replies.some(item => item.context === 'context-24' && item.text.includes('最近完成') && item.text.includes('第 3 章')), 'global progress after picking a chapter');
  updateSession('another', { title: '《时空智能研究手记》课题组' });
  events.push({ msgs: [message(25, '帮我把时空智能第三章往前推进一下')] });
  await until(() => replies.some(item => item.context === 'context-25' && item.text.includes('你指的是哪个课题组')), 'ambiguous target asks a focused question');
  assert.equal(stages.length, 5);
  updateSession('another', { title: '另一个课题组' });
  needsFigure = true;
  events.push({ msgs: [message(23, advance)] });
  await until(() => replies.some(item => item.context === 'context-23' && item.text.includes('需要你选图')), 'figure choice needs the owner');
  const bookUrl = `http://127.0.0.1:${port}/api/research/book/book`;
  const book = await fetch(bookUrl).then(response => response.json());
  const decision = book.chapters[0].decision;
  assert.ok(decision.id);
  await delay(3600);
  assert.equal(replies.filter(item => item.context === 'context-23' && item.text.includes('需要你选图')).length, 1);
  const answer = await fetch(`${bookUrl}/ch03/decision/${decision.id}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '选时轴图' }),
  });
  assert.equal(answer.status, 202);
  await until(() => replies.some(item => item.context === 'context-23' && /改前\n.*\n\n改后\n/s.test(item.text)), 'result follows a single decision');
  await request('/models', 'POST', { agentId: 'codex', model: 'arbitrary-model' }, 400);
  await request('/models', 'POST', { agentId: 'antigravity', model: 'gemini-4-neon' }, 200);
  assert.equal((await request('/models')).current.model, 'gemini-4-neon', 'desktop default applies when following default');
  await request('/models', 'POST', { agentId: 'codex', model: 'fixture-codex' }, 200);
  events.push({ msgs: [message(29, '换成 Gemini'), message(30, '我刚才问的是哪一章？')] });
  await until(() => replies.some(item => item.context === 'context-29' && item.text.includes('已切换到 gemini-4-neon')), 'switch is acknowledged with the real model id');
  await until(() => replies.some(item => item.context === 'context-30' && item.text.includes('第三章')), 'new model sees earlier context');
  const models = await request('/models');
  assert.equal(models.default.agentId, 'codex');
  assert.equal(models.current.agentId, 'antigravity');
  assert.equal(models.followsDefault, false);
  failCodexSwitch = true;
  events.push({ msgs: [message(31, '换成 fixture-codex')] });
  await until(() => replies.some(item => item.context === 'context-31' && item.text.includes('当前仍使用 gemini-4-neon')), 'failed switch preserves working model');
  assert.equal((await request('/models')).current.agentId, 'antigravity');
  const reset = await request('/models', 'POST', { followDefault: true }, 200);
  assert.equal(reset.followsDefault, true);
  assert.equal(reset.current.agentId, 'codex');
  events.push({ msgs: [message(72, '十分钟后提醒我整理组会稿')] });
  await until(() => replies.some(item => item.context === 'context-72' && item.text.includes('我会在')), 'assistant saved a reminder');
  const due = personalSnapshot().items.find(item => item.title === '整理组会稿').due;
  checkPersonal(due + 1000);
  checkPersonal(due + 2000);
  await until(() => replies.some(item => item.context === 'context-72' && item.text.includes('到提醒时间了')), 'reminder returns to the originating private chat');
  assert.equal(replies.filter(item => item.context === 'context-72').length, 2);
  console.log('PASS: WeChat pairing, legacy sessions, assistant group lookup, chapter execution, progress and reviewed before/after.');
} finally {
  channel.stop();
  await new Promise(resolve => server.close(resolve));
}
