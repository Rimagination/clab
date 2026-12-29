import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { ASSISTANT_SESSION_ID as owner } from '../shared/assistant-session.ts';
import { resolveChromePath } from './lib/chrome.mjs';

process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-prompt-'));
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
process.env.CLAB_AUTO_REFLECT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { predictionPrompt, cleanSuggestion, cleanRecoverySuggestion, localSuggestion, groundedSuggestion } = await import('../server/agents/prompt-sample.ts');
const { GroupSuggestions, SuggestionSource } = await import('../server/prompt-suggestions.ts');
const { startServer } = await import('../server/index.ts');
const { loadPrefs, savePrefs } = await import('../server/preferences.ts');
const { automaticPredictors, rankPredictors } = await import('../server/prediction-model.ts');
assert.equal(groundedSuggestion('请查2025年北京的编制岗位', '北京的编制岗位', ''), null);
assert.equal(groundedSuggestion('核对5人回执', '通知12人', '已提交5人'), '核对5人回执');
const { saveProvider, bindProvider, providerForTurn, removeProvider } = await import('../server/shared-providers.ts');
for (const text of [' ', 'null', '是否需要我帮你？', '点这里\n再操作', '/delete', '确认', 'a'.repeat(130), '解释\u202e文本']) {
  assert.equal(cleanSuggestion(text), null);
}
assert.equal(localSuggestion('Compare releases', 'I can also list the API changes.'), 'List the API changes');
assert.equal(localSuggestion('比较版本', '我可以帮你列出需要删除的文件。'), null);
assert.equal(localSuggestion('比较版本', '版本 B 有三次更新。'), null);
for (const generic of ['重试', '请继续', '确认报名的12人各发一次', '核实后再发送剩余通知', '重新执行整个任务', 'try again', '整理季度报告。']) {
  assert.equal(cleanRecoverySuggestion(generic, '整理季度报告'), null);
}
// Only this turn should reach the optional fallback. Bound native samples
// even with long replies and never pass through paths, credentials or URLs.
const sample = predictionPrompt('检查图例', '见 C:\\private-path\\report\n[图](https://test.local/private-url)\nAPI_KEY=private-token\n' + '图'.repeat(4500),
  [{ speaker: 1, text: '已经标注了' }], 4000);
assert(Buffer.byteLength(sample) <= 4000);
assert.match(sample, /检查图例/);
assert.doesNotMatch(sample, /private-|test\.local/);
for (const s of ['先删除旧版本', '再试一次', '把旧备份删了吧', '发给收件人', 'Clear and then publish', '请保留结论！']) {
  assert.equal(groundedSuggestion(s, '请保留结论', ''), null);
}
assert.equal(groundedSuggestion('核实是否已提交', '进展如何', ''), '核实是否已提交');
// Resolve only, without contacting the preset. ZCode uses /v1 even when the
// stored connection is the bare origin. A changed binding must still fail closed.
const preset = saveProvider({ name: 'ZCode fixture', model: 'example-flash', key: 'fixture',
  protocol: 'openai-chat-completions', baseUrl: 'https://api.deepseek.com' });
bindProvider('zcode', preset.id, preset.model);
const controller = new SuggestionSource(false, undefined, () => true);
controller.shared = providerForTurn('zcode');
assert.equal(controller.provider(false, 'zcode')?.baseUrl, preset.baseUrl + '/v1');
saveProvider({ ...preset, key: 'fixture', baseUrl: preset.baseUrl + '/changed' }, preset.id);
assert.equal(controller.provider(false, 'zcode'), undefined);
bindProvider('zcode', null);
assert.equal(controller.provider(false, 'zcode'), undefined);
removeProvider(preset.id);
const requests = [];
const fallback = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push({ url: req.url, body: JSON.parse(body) });
  res.setHeader('Content-Type', 'application/json');
  const prompt = requests.at(-1).body.messages[0].content;
  const content = !prompt.includes('"issues"') ? '把结果整理成表格'
    : prompt.includes('保留草稿') ? '继续'
    : prompt.includes('核对报告') ? '先核对报告里已写好的摘要，列出还缺的证据'
    : prompt.includes('第三章') ? '先列出第三章已有的小节和待核实的引用'
    : '结合版本 B 的更新，指出版本 A 还缺哪些对照信息';
  res.end(JSON.stringify({ choices: [{ message: { content } }],
    usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 } }));
});
fallback.listen(0, '127.0.0.1');
await once(fallback, 'listening');
const provider = saveProvider({ name: '本地轻量模型', model: 'example-pro', addModels: ['deepseek-v4-flash', 'text-embedding-mini'], key: 'fixture',
  protocol: 'openai-chat-completions', baseUrl: `http://127.0.0.1:${fallback.address().port}/v1` });
assert.equal(loadPrefs().promptSuggestionProviderId, undefined);
assert.deepEqual(automaticPredictors().map(c => c.model), ['deepseek-v4-flash', 'example-pro']);
const host = new URL(provider.baseUrl).host;
assert.equal(rankPredictors([provider], [
  { host, model: 'example-pro', ms: 700, unitCost: 0.000001 },
  { host, model: 'deepseek-v4-flash', ms: 2900, unitCost: 0.000005 },
])[0].model, 'example-pro');
assert.equal(rankPredictors([provider], [{ host, model: 'deepseek-v4-flash', failed: true }])[0].model, 'example-pro');
assert.equal(rankPredictors([{ ...provider, disabledModels: ['deepseek-v4-flash'] }], [])[0].model, 'example-pro');
const sameFailed = new SuggestionSource();
sameFailed.shared = provider;
sameFailed.observe('pi', 'error', [], { failure: { kind: 'authentication' } });
assert.equal(sameFailed.canPredictGap, false);
const date = new Date().toISOString();
const agent = 'antigravity';
const model = 'gemini-4-neon';
const id = 'suggestions-main';
const other = 'suggestions-other';
for (const key of [id, other]) {
  db.createSession({ id: key, title: key === id ? '对比两个版本' : '另一会话', agent_id: agent, model,
    sdk_session_id: null, kind: 'direct', agent_ids: null, orchestration: null, cwd: null,
    reasoning_effort: null, scenario_id: null, system_prompt: null, created_at: date, updated_at: date });
  db.createMessage({ id: key + '-old', session_id: key, role: 'assistant', content: '已读取两个版本。',
    model, author_agent_id: agent, created_at: date, tool_calls: null });
}
const groupId = 'suggestions-group';
const members = [agent, 'pi'];
db.createSession({ id: groupId, title: '共同分析版本', kind: 'group', agent_id: null, model: '',
  agent_ids: JSON.stringify(members), orchestration: 'broadcast', created_at: date, updated_at: date });
const discussionId = 'suggestions-discussion';
db.createSession({ id: discussionId, title: '讨论发布范围', kind: 'group', agent_id: null, model: '',
  agent_ids: JSON.stringify(members), orchestration: 'discussion', created_at: date, updated_at: date });
const agents = registry.list().filter(item => members.includes(item.id))
  .map(item => ({ ...item, status: { ...item.status, availability: 'ready' } }));
registry.list = () => agents;
const getAgent = registry.get.bind(registry);
registry.get = id => agents.find(item => item.id === id) ?? getAgent(id);
registry.prewarm = () => {};
registry.probeAll = async () => agents;
registry.needsProbe = () => false;
const predicted = '把B的完整历史拉出来看看';
const acp = new SuggestionSource();
acp.nativeMode = 'acp';
acp.publish(null);
acp.publish('上一条建议');
acp.publish(predicted);
assert.equal(await acp.predict({ sessionId: id }, '', ''), predicted);
acp.controller.abort();
let mode = 'native';
let observedGap;
let source;
let calls = 0;
const groupCalls = [];
let releaseFirst;
registry.stream = async function* (speaker, ctx) {
  calls++;
  source = ctx.promptSuggestion;
  const group = ctx.chatKind === 'group';
  if (group) groupCalls.push({ speaker, source });
  if (source && mode !== 'generic' && mode !== 'local' && mode !== 'discussion') {
    source.nativeMode = 'claude';
    if (mode === 'member-sample' && speaker === 'pi') {
      source.sample = async (_signal, user, answer, context) => {
        observedGap = { user, answer, context };
        return { text: '版本 A 有哪些改动在 B 里找不到？', usage: { tokens: 10 } };
      };
    }
    if (mode === 'native') {
      source.publish(group && speaker === agent ? '看看第一个版本的更新' : predicted);
      source.publish(null);
    }
  }
  yield { type: 'init', sessionId: ctx.sessionId };
  yield { type: 'thinking', content: 'internal-only-phrase' };
  if (group && speaker === agent && mode === 'native') await new Promise(resolve => { releaseFirst = resolve; });
  if (mode === 'pause') {
    if (!ctx.signal.aborted) await once(ctx.signal, 'abort');
    return;
  }
  if ((mode === 'silent' || mode === 'member-sample') && speaker === agent) {
    yield { type: 'done' };
    return;
  }
  if (mode === 'error' && speaker === agent) {
    yield { type: 'error', message: '模拟成员失败 timeout private-error-detail' };
    return;
  }
  yield { type: 'text', content: mode === 'discussion'
    ? source.summarizer ? '最终汇总：分批发布。' : speaker === agent ? '试点范围十人。\nAPI_KEY=secret_speaker_value\n' + '甲'.repeat(6400) : '第二批周五发布。'
    : mode === 'local' ? '版本 B 有三次更新。如果你愿意，我可以把更新记录整理成表格。'
    : group && speaker === agent ? 'first-member-only' : '版本 B 有三次更新。' };
  yield { type: 'done' };
};
const server = startServer();
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath() });
const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
page.setDefaultTimeout(8_000);
const shots = 'output/playwright/prompt-suggestions';
await mkdir(shots, { recursive: true });
const hint = page.locator('[data-prompt-suggestion]');
const textarea = page.locator('t-chat-sender textarea');
const send = async (text, group = false) => {
  const done = page.waitForResponse(res => res.url().endsWith(group ? '/api/group-chat' : '/api/chat'));
  await textarea.fill(text);
  await textarea.press('Enter');
  const response = await done;
  assert.equal(response.status(), 200);
  await response.finished();
  return response;
};
const offers = [];
page.on('request', req => { if (req.url().includes('/prompt-suggestion/')) offers.push(req.url()); });
async function clearAndCheckHint(expected, requestCount = offers.length) {
  await textarea.press('ControlOrMeta+a');
  await textarea.press('Backspace');
  await hint.waitFor();
  assert.equal(await textarea.inputValue(), '');
  assert.equal(await hint.locator('span').innerText(), expected);
  assert.equal(await page.locator('[data-send-ready]').count(), 0);
  assert.equal(offers.length, requestCount);
}
page.on('pageerror', error => console.error(error.message));
await page.route('**/api/agents/*/models', route => route.fulfill({ json: {
  models: [{ modelId: model, name: model }], defaultModel: model,
} }));
let failed = false;
try {
  await page.goto(base + '/chat/' + id);
  await page.locator('[data-message-id]').getByText('已读取两个版本。', { exact: true }).waitFor();
  assert.equal(offers.length, 0);
  await send('比较 A 和 B 的更新记录');
  await hint.waitFor();
  assert.equal(await hint.locator('span').innerText(), predicted);
  assert.equal(await textarea.inputValue(), '');
  assert.equal(await page.locator('[data-send-ready]').count(), 0);
  assert(!JSON.stringify(db.getMessagesBySession(id)).includes(predicted));
  const visible = await hint.getByRole('button').evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  assert(visible, 'the sender must not cover the Tab hint');
  await page.locator('[data-chat-composer]').screenshot({ path: shots + '/light.png' });
  await textarea.press('Enter');
  assert.equal(calls, 1);
  await textarea.dispatchEvent('keydown', { key: 'Tab', isComposing: true, bubbles: true, composed: true });
  assert.equal(await textarea.inputValue(), '');
  await textarea.dispatchEvent('compositionstart', { bubbles: true, composed: true });
  await hint.waitFor({ state: 'hidden' });
  await textarea.dispatchEvent('compositionend', { bubbles: true, composed: true });
  await hint.waitFor();
  await textarea.press('Tab');
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), predicted);
  assert.equal(calls, 1);
  await clearAndCheckHint(predicted, 1);
  await send('列出修改日期');
  await hint.waitFor();
  await textarea.press('Escape');
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), '');
  await textarea.fill('先试试自己的写法');
  await clearAndCheckHint(predicted, 2);
  await send('继续对比');
  await hint.waitFor();
  await textarea.fill('自己写');
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), '自己写');
  await clearAndCheckHint(predicted, 3);
  await textarea.fill('还是换一个');
  await clearAndCheckHint(predicted, 3);
  mode = 'late';
  const pending = page.waitForRequest('**/prompt-suggestion/*');
  await send('只看最近一次');
  await pending;
  const late = page.waitForResponse('**/prompt-suggestion/*');
  await textarea.fill('未发送的草稿');
  assert.equal(source.signal.aborted, false);
  source.publish('迟到的建议');
  await (await late).finished();
  await page.waitForFunction(() => document.querySelector('[data-send-ready]'));
  assert.equal(await textarea.inputValue(), '未发送的草稿');
  assert.equal(await hint.count(), 0);
  await clearAndCheckHint('迟到的建议', 4);
  mode = 'native';
  await page.goto(base + '/chat/' + groupId);
  const beforeGroup = offers.length;
  const round = send('对比两个版本的发布时间', true);
  await page.locator('[data-message-id]').getByText('版本 B 有三次更新。', { exact: true }).first().waitFor();
  assert.equal(offers.length, beforeGroup, 'no prediction before the whole round finishes');
  releaseFirst();
  await round;
  await hint.waitFor();
  assert.deepEqual(groupCalls.map(c => c.speaker), members);
  assert.equal(offers.length, beforeGroup + 1);
  assert.equal(await hint.locator('span').innerText(), predicted);
  await page.locator('[data-chat-composer]').screenshot({ path: shots + '/group.png' });
  assert(!JSON.stringify(db.getMessagesBySession(groupId)).includes(predicted));
  await textarea.press('Shift+ArrowRight');
  assert.equal(await textarea.inputValue(), '');
  await textarea.press('ArrowRight');
  assert.equal(await textarea.inputValue(), predicted);
  await clearAndCheckHint(predicted, beforeGroup + 1);
  assert.equal(groupCalls.length, 2);
  assert(groupCalls.every(c => c.source.signal.aborted));
  mode = 'error';
  assert.equal(requests.length, 0, 'native result takes precedence over automatic fallback');
  await send('自动选择补充模型，比较版本差异', true);
  await hint.waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests.shift().body.model, 'deepseek-v4-flash');
  await textarea.press('Escape');
  savePrefs({ promptSuggestionProviderId: 'current' });
  const failedRound = await send('模拟一人失败', true);
  assert.doesNotMatch(await failedRound.text(), /suggestionRunId/);
  assert.equal(offers.length, beforeGroup + 2);
  mode = 'member-sample';
  await send('比较 A 和 B 的更新范围', true);
  await hint.waitFor();
  assert.equal(observedGap.context.issues[0].outcome, 'silent');
  assert.equal(observedGap.context.issues[0].agent, agent);
  assert.equal(observedGap.answer, '版本 B 有三次更新。');
  assert.equal(await hint.locator('span').innerText(), '版本 A 有哪些改动在 B 里找不到？');
  assert.equal(requests.length, 0);
  await textarea.press('Escape');
  mode = 'local';
  await send('比较各版本', true);
  await hint.waitFor();
  assert.equal(await hint.locator('span').innerText(), '把更新记录整理成表格');
  assert.equal(requests.length, 0);
  await page.goto(base + '/chat/' + id);
  await send('给我各版本的更新记录');
  await hint.waitFor();
  assert.equal(await hint.locator('span').innerText(), '把更新记录整理成表格');
  assert.equal(requests.length, 0);
  mode = 'generic';
  await send('不用额外模型');
  await page.goto(base + '/settings?section=chat');
  const setting = page.locator('[data-prompt-suggestion-setting]');
  await setting.waitFor();
  assert.equal(requests.length, 0);
  await page.setViewportSize({ width: 390, height: 820 });
  await setting.getByRole('combobox').click();
  const auto = page.getByRole('option', { name: /自动选择/ });
  const choseAuto = page.waitForResponse(res => res.request().method() === 'PATCH' && res.url().endsWith('/api/preferences'));
  await auto.click();
  await choseAuto;
  assert.equal(loadPrefs().promptSuggestionProviderId, 'auto');
  await setting.getByText(/本地轻量模型.*deepseek-v4-flash/).first().waitFor();
  await setting.getByRole('combobox').click();
  await page.screenshot({ path: shots + '/settings.png' });
  const configured = page.waitForResponse(res => res.request().method() === 'PATCH' && res.url().endsWith('/api/preferences'));
  await page.getByRole('option', { name: /^本地轻量模型/ }).click();
  await configured;
  assert.equal(loadPrefs().promptSuggestionProviderId, provider.id);
  savePrefs({ theme: 'dark' });
  await page.goto(base + '/chat/' + id);
  await send('汇总结果\nAPI_KEY=secret_fixture_value');
  await hint.waitFor();
  assert.equal(requests.length, 1);
  const usage = db.default.prepare("SELECT tokens FROM turn_usage WHERE phase = 'prompt-suggestion'").all();
  assert.deepEqual(usage.map(item => item.tokens).sort((a, b) => a - b), [10, 50, 50]);
  assert.equal(requests[0].body.model, 'example-pro');
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert(!JSON.stringify(requests).match(/internal-only-phrase|secret_fixture_value|比较 A 和 B/));
  const direct = JSON.parse(requests[0].body.messages[0].content.split('Conversation (JSON):\n')[1]);
  assert.equal(direct.assistant, '版本 B 有三次更新。');
  assert.deepEqual(Object.keys(direct).sort(), ['assistant', 'user']);
  assert.doesNotMatch(JSON.stringify(direct), /不用额外模型|只看最近一次/);
  assert.equal(await hint.locator('span').innerText(), '把结果整理成表格');
  const box = await hint.boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 390);
  await page.locator('[data-chat-composer]').screenshot({ path: shots + '/dark.png' });
  await hint.getByRole('button').click();
  assert.equal(await textarea.inputValue(), '把结果整理成表格');
  await clearAndCheckHint('把结果整理成表格');
  assert.equal((await (await fetch(offers.at(-1), { method: 'POST' })).json()).text, null);
  assert.equal(requests.length, 1);
  await page.goto(base + '/chat/' + groupId);
  await send('只整理群聊本轮结果\nAPI_KEY=secret_group_value', true);
  await hint.waitFor();
  assert.equal(requests.length, 2);
  const transcript = JSON.stringify(requests[1].body);
  assert.match(transcript, /只整理群聊本轮结果/);
  assert.match(transcript, /版本 B 有三次更新/);
  assert.doesNotMatch(transcript, /internal-only-phrase|secret_group_value|private-error-detail|不用额外模型/);
  const currentGroup = JSON.parse(requests[1].body.messages[0].content.split('Conversation (JSON):\n')[1]);
  assert.equal(currentGroup.assistant, '版本 B 有三次更新。');
  assert.doesNotMatch(transcript, /first-member-only|模拟一人失败|比较各版本/);
  assert(!('discussion' in currentGroup));
  await textarea.press('Escape');
  await hint.waitFor({ state: 'hidden' });
  mode = 'discussion';
  await page.goto(base + '/chat/' + discussionId);
  const roundStart = groupCalls.length;
  await send('两位各自发言后直接汇总发布计划，不需要质询。', true);
  await hint.waitFor();
  assert.equal(requests.length, 3);
  const discussionCalls = groupCalls.slice(roundStart);
  const summary = discussionCalls.findLast(c => c.source?.summarizer);
  assert.ok(summary);
  const usageRow = db.default.prepare("SELECT agent_id, round_id FROM turn_usage WHERE phase='prompt-suggestion' AND session_id=?").get(discussionId);
  assert.equal(usageRow.agent_id, summary.speaker);
  assert.equal(db.default.prepare('SELECT phase FROM turn_usage WHERE id=?').get(usageRow.round_id).phase, 'converge');
  const prompt = requests[2].body.messages[0].content;
  const data = JSON.parse(prompt.split('Conversation (JSON):\n')[1]);
  assert.equal(data.finalSummary, '最终汇总：分批发布。');
  assert.equal(data.discussion.length, discussionCalls.length - 1);
  assert.match(prompt, /试点范围十人/);
  assert.match(prompt, /第二批周五发布/);
  assert.doesNotMatch(prompt, /secret_speaker_value|internal-only-phrase|first-member-only|group-message/);
  assert(data.discussion.reduce((n, row) => n + row.text.length, 0) <= 6000);
  assert.deepEqual(data.discussion.map(r => r.speaker), discussionCalls.slice(0, -1).map(c => c.speaker === summary.speaker ? 0 : 1));
  // A trailing regular message cannot take prediction ownership from the final writer.
  const replies = db.getMessagesBySession(discussionId).filter(m => m.role === 'assistant');
  for (const phase of ['summary', 'converge', 'research-report']) {
    const group = new GroupSuggestions();
    const writer = group.start('writer', replies.at(-1).id, summary.speaker, phase);
    const last = group.start('last', replies[0].id, replies[0].author_agent_id, 'work');
    const chosen = group.take(db.getSession(discussionId), 'user');
    assert.equal(chosen.source, writer);
    assert.equal(chosen.group.latestRunId, 'last');
    group.dispose();
    assert(last.signal.aborted && !writer.signal.aborted);
    writer.controller.abort();
  }
  mode = 'error';
  await page.goto(base + '/chat/' + groupId);
  await send('对比两个版本在性能上的差异', true);
  await hint.waitFor();
  const recoveryPrompt = () => requests.at(-1).body.messages[0].content;
  const recoveryData = () => JSON.parse(recoveryPrompt().split('Conversation (JSON):\n')[1]);
  assert.equal(recoveryData().issues[0].agent, agent);
  assert.equal(recoveryData().issues[0].reason, 'timeout');
  assert.match(recoveryPrompt(), /版本 B 有三次更新/);
  assert.doesNotMatch(recoveryPrompt(), /private-error-detail|internal-only-phrase/);
  assert.equal(await textarea.inputValue(), '');
  await textarea.press('Escape');
  mode = 'silent';
  await send('比较版本 A 与版本 B', true);
  await hint.waitFor();
  assert.equal(recoveryData().issues[0].outcome, 'silent');
  assert.equal(requests.length, 5);
  mode = 'error';
  await page.goto(base + '/chat/' + other);
  const question = '核对报告的所有引用，整理摘要';
  await send(question);
  const afterError = calls;
  await hint.waitFor();
  assert.equal(await page.locator('[data-turn-edit]').count(), 0);
  assert.equal(await textarea.inputValue(), '');
  assert.equal(requests.length, 6, 'one suggestion for a failed direct turn');
  assert.equal(recoveryData().issues[0].reason, 'timeout');
  assert.doesNotMatch(recoveryPrompt(), /private-error-detail|internal-only-phrase/);
  await page.locator('[data-skip-failure]').click();
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), '');
  assert.equal(calls, afterError);
  mode = 'pause';
  await textarea.fill('整理第三章的引用');
  await textarea.press('Enter');
  await page.locator('t-chat-sender [slot="actions"]').getByRole('button', { name: '暂停任务', exact: true }).click();
  await hint.waitFor();
  assert.equal(recoveryData().issues[0].outcome, 'paused');
  await textarea.press('Escape');
  await hint.waitFor({ state: 'hidden' });
  // The assistant reloads messages on focus and on the first poll after a reply.
  // Neither refresh may consume the live hint or request it a second time.
  mode = 'native';
  const { ensureAssistantSession } = await import('../server/assistant-session.ts');
  ensureAssistantSession();
  db.updateSession(owner, { agent_id: agent, model, permission_mode: 'default' });
  await page.goto(base + '/chat/' + owner);
  await textarea.waitFor();
  const offered = offers.length;
  await send('比较 A 和 B 的更新记录');
  await hint.waitFor();
  const reloaded = page.waitForResponse(res => res.request().method() === 'GET' && res.url().endsWith('/api/sessions/' + owner));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await reloaded).finished();
  await page.waitForTimeout(250);
  assert.equal(await hint.isVisible(), true);
  assert.equal(offers.length, offered + 1);
  await textarea.press('Tab');
  assert.equal(await textarea.inputValue(), predicted);
  await textarea.fill('');
  await page.reload();
  await textarea.waitFor();
  assert.equal(await hint.count(), 0);
  assert.equal(offers.length, offered + 1);
  mode = 'error';
  savePrefs({ promptSuggestionsEnabled: false });
  await page.goto(base + '/chat/' + id);
  await textarea.fill('');
  await send('保留草稿');
  await page.waitForFunction(() => document.querySelector('[data-turn-edit]'));
  await page.waitForTimeout(500);
  assert.equal(requests.length, 7);
  assert.equal(await hint.count(), 0);
  assert.equal(await textarea.inputValue(), '保留草稿');
  await page.locator('[data-cancel-edit]').click();
  savePrefs({ promptSuggestionsEnabled: true });
  mode = 'generic';
  await page.goto(base + '/chat/' + other);
  await textarea.waitFor();
  assert.equal(await hint.count(), 0);
  await page.goto(base + '/settings?section=chat');
  const toggled = page.waitForResponse(res => res.request().method() === 'PATCH' && res.url().endsWith('/api/preferences'));
  await setting.getByRole('switch').click();
  await toggled;
  assert.equal(loadPrefs().promptSuggestionsEnabled, false);
  await page.goto(base + '/chat/' + other);
  await send('已关闭建议');
  assert.equal(source, undefined);
  assert.equal(requests.length, 7);
  await page.goto(base + '/chat/' + groupId);
  const disabled = await send('群聊也关闭建议', true);
  assert.doesNotMatch(await disabled.text(), /suggestionRunId/);
  assert(groupCalls.slice(-2).every(c => c.source === undefined));
  assert.equal(requests.length, 7);
  await page.goto(base + '/chat/' + other);
  await textarea.waitFor();
  // Exercise the send shortcut against an actual composer and isolated preferences.
  await page.keyboard.press('Control+,');
  await page.locator('[data-settings-modal]').waitFor();
  await page.keyboard.press('Control+f');
  const search = page.locator('.settings-find input');
  await search.fill('发送快捷键');
  await search.press('Enter');
  await page.locator('[data-send-key] [role="combobox"]').click();
  const savedShortcut = page.waitForResponse(res => res.request().method() === 'PATCH' && res.url().endsWith('/api/preferences'));
  await page.getByRole('option', { name: /Ctrl|⌘/ }).click();
  assert.equal((await savedShortcut).status(), 200);
  assert.equal(loadPrefs().sendWithModifier, true);
  await page.locator('[data-settings-close]').click();
  await textarea.waitFor();
  await page.reload();
  const before = calls;
  await textarea.fill('第一行');
  await textarea.press('Enter');
  await textarea.pressSequentially('B');
  assert.equal(await textarea.inputValue(), '第一行\nB');
  assert.equal(calls, before);
  const sent = page.waitForResponse(res => res.url().endsWith('/api/chat'));
  await textarea.press('Control+Enter');
  assert.equal((await sent).status(), 200);
  console.log('PASS prompt suggestions: direct and parallel group chat, native, editable Tab, click, Escape, drafts, IME, consent, privacy, mobile and settings');
} catch (e) {
  console.error(e, { calls, offers, mode, requests: requests.length });
  await page.screenshot({ path: shots + '/failure.png' });
  failed = true;
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  fallback.close();
}
process.exit(failed ? 1 : 0);
