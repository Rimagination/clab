import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-prompt-'));
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { cleanSuggestion } = await import('../server/agents/prompt-sample.ts');
const { SuggestionSource } = await import('../server/prompt-suggestions.ts');
const { startServer } = await import('../server/index.ts');
const { loadPrefs, savePrefs } = await import('../server/preferences.ts');
const { saveProvider } = await import('../server/shared-providers.ts');
for (const text of [' ', 'null', '是否需要我帮你？', '点这里\n再操作', '/delete', '确认', 'a'.repeat(130), '解释\u202e文本']) {
  assert.equal(cleanSuggestion(text), null);
}
const requests = [];
const fallback = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push({ url: req.url, body: JSON.parse(body) });
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content: '把结果整理成表格' } }],
    usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 } }));
});
fallback.listen(0, '127.0.0.1');
await once(fallback, 'listening');
const provider = saveProvider({ name: '本地轻量模型', model: 'deepseek-v4-flash', key: 'fixture',
  protocol: 'openai-chat-completions', baseUrl: `http://127.0.0.1:${fallback.address().port}/v1` });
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
const agents = registry.list().filter(item => item.id === agent)
  .map(item => ({ ...item, status: { ...item.status, availability: 'ready' } }));
registry.list = () => agents;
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
let source;
let calls = 0;
registry.stream = async function* (_, ctx) {
  calls++;
  source = ctx.promptSuggestion;
  if (source && mode !== 'generic') {
    source.nativeMode = 'claude';
    if (mode === 'native') source.publish(predicted);
  }
  yield { type: 'init', sessionId: ctx.sessionId };
  yield { type: 'thinking', content: 'internal-only-phrase' };
  yield { type: 'text', content: '版本 B 有三次更新。' };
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
const send = async text => {
  const done = page.waitForResponse(res => res.url().endsWith('/api/chat'));
  await textarea.fill(text);
  await textarea.press('Enter');
  const response = await done;
  assert.equal(response.status(), 200);
  await response.finished();
};
const offers = [];
page.on('request', req => { if (req.url().includes('/prompt-suggestion/')) offers.push(req.url()); });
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
  await textarea.press('Tab');
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), predicted);
  assert.equal(calls, 1);
  await textarea.fill('');
  assert.equal(await hint.count(), 0);
  await send('列出修改日期');
  await hint.waitFor();
  await textarea.press('Escape');
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), '');
  await send('继续对比');
  await hint.waitFor();
  await textarea.fill('自己写');
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), '自己写');
  mode = 'late';
  const pending = page.waitForRequest('**/prompt-suggestion/*');
  await send('只看最近一次');
  await pending;
  const cancelled = source.signal.aborted ? Promise.resolve() : once(source.signal, 'abort', { signal: AbortSignal.timeout(3000) });
  await textarea.fill('未发送的草稿');
  await cancelled;
  source.publish('迟到的建议');
  await page.waitForFunction(() => document.querySelector('[data-send-ready]'));
  assert.equal(await textarea.inputValue(), '未发送的草稿');
  assert.equal(await hint.count(), 0);
  mode = 'generic';
  await send('不用额外模型');
  await page.goto(base + '/settings?section=chat');
  const setting = page.locator('[data-prompt-suggestion-setting]');
  await setting.waitFor();
  assert.equal(requests.length, 0);
  await page.setViewportSize({ width: 390, height: 820 });
  await setting.getByRole('combobox').click();
  await page.getByRole('option', { name: /本地轻量模型/ }).waitFor();
  await page.screenshot({ path: shots + '/settings.png' });
  const configured = page.waitForResponse(res => res.request().method() === 'PATCH' && res.url().endsWith('/api/preferences'));
  await page.getByRole('option', { name: /本地轻量模型/ }).click();
  await configured;
  assert.equal(loadPrefs().promptSuggestionProviderId, provider.id);
  savePrefs({ theme: 'dark' });
  await page.goto(base + '/chat/' + id);
  await send('汇总结果\nAPI_KEY=secret_fixture_value');
  await hint.waitFor();
  assert.equal(requests.length, 1);
  const usage = db.default.prepare("SELECT tokens FROM turn_usage WHERE phase = 'prompt-suggestion'").all();
  assert.deepEqual(usage.map(item => item.tokens), [50]);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert(!JSON.stringify(requests).match(/internal-only-phrase|secret_fixture_value|比较 A 和 B/));
  assert.equal(await hint.locator('span').innerText(), '把结果整理成表格');
  const box = await hint.boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 390);
  await page.locator('[data-chat-composer]').screenshot({ path: shots + '/dark.png' });
  await hint.getByRole('button').click();
  assert.equal(await textarea.inputValue(), '把结果整理成表格');
  assert.equal((await (await fetch(offers.at(-1), { method: 'POST' })).json()).text, null);
  assert.equal(requests.length, 1);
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
  assert.equal(requests.length, 1);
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
  console.log('PASS prompt suggestions: native, editable Tab, click, Escape, drafts, IME, consent, privacy, mobile and settings');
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
