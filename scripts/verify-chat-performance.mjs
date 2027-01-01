// Run with node --import tsx, CLAB_WEB_DIR pointing to a production Vite build.
// CLAB_PERF_BASELINE=1 measures the previous version without imposing new limits.
// CLAB_PERF_TURNS=1000 CLAB_PERF_BUDGET=1 checks the desktop target on an idle machine.
import './lib/temp-data-dir.ts';
import { closeTestDatabases } from './lib/close-test-databases.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
process.env.CLAB_AUTO_REFLECT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { app } = await import('../server/index.ts');
const baseline = process.env.CLAB_PERF_BASELINE === '1';
const turns = Number(process.env.CLAB_PERF_TURNS || 160);
assert.ok(Number.isInteger(turns) && turns >= 80);
const result = { turns };
const at = i => new Date(1700000000000 + i * 1000).toISOString();
const stepCount = 240;
const stepOutput = n => 'Result ' + n + (n === 0 ? '\0' : '') + '\n' + 'x'.repeat(32000) + '\n末尾 ' + n;
const histories = Array.from({ length: 7 }, (_, i) => 'history-' + i);
const legacyCall = { id: 'old-call', name: 'bash', result: 'saved output'.repeat(600), status: 'completed' };
for (const id of ['short', 'long', 'tools', 'wheel', 'legacy-error', ...histories]) {
  db.createSession({ id, title: 'Fixture ' + id, agent_id: 'codex', model: 'gpt-5.4',
    sdk_session_id: null, kind: 'direct', agent_ids: null, orchestration: null, cwd: null,
    reasoning_effort: null, scenario_id: null, system_prompt: null, created_at: at(0), updated_at: at(2 * turns) });
  const length = id === 'long' ? turns : id === 'wheel' ? 12 : 1;
  for (let i = 0; i < length * 2; i++) {
    const user = i % 2 === 0;
    const content = user ? 'Question ' + i + ' 检查这份长会话中的滚动位置。'
      : id === 'wheel' && (i === 9 || i === 13)
        ? '|Name|Length|\n|---|---|\n' + '|Sample|100 km|\n'.repeat(i === 9 ? 2 : 30)
      : '**Reply ' + i + '**\n\n' + 'The answer contains inline code like \x60data.id\x60, a few words and 中文。'.repeat(i % 4 + 1)
        + (i % 9 === 1 ? '\n\n- first\n- second\n- third' : '');
    const blocks = id === 'tools' && !user ? [
      ...Array.from({ length: stepCount }, (_, n) => ({
        type: 'tool', id: 'block/' + n, toolId: 'call-' + n, name: n === 2 ? 'VideoGen' : 'bash', status: 'completed',
        input: { command: 'echo step-' + n }, output: n === 1 ? 'small output' : stepOutput(n),
        startedAt: 1000 + n * 100, endedAt: 1090 + n * 100,
      })),
      { type: 'text', id: 'final-text', text: content, state: 'done' },
    ] : !user && id === 'legacy-error' ? [{ type: 'error', message: 'Interrupted' }] : null;
    const toolCalls = id === 'tools' && !user
      ? blocks.filter(b => b.type === 'tool').map(({ id, name, status, input, output }) => ({ id, name, status, input, result: output }))
      : id === 'legacy-error' && !user ? [legacyCall] : null;
    db.createMessage({ id: id + '-' + i, session_id: id, role: user ? 'user' : 'assistant', content,
      blocks: blocks && JSON.stringify(blocks),
      model: 'gpt-5.4', author_agent_id: user ? null : 'codex', created_at: at(i), tool_calls: toolCalls && JSON.stringify(toolCalls) });
  }
}
const agents = registry.list().filter(agent => agent.id === 'codex')
  .map(agent => ({ ...agent, status: { ...agent.status, availability: 'ready' } }));
registry.list = () => agents;
registry.prewarm = () => {};
registry.probeAll = async () => agents;
registry.needsProbe = () => false;
let release;
let grow;
const nextChunk = new Promise(resolve => { grow = resolve; });
let first;
let finished;
const streamDone = new Promise(resolve => { finished = resolve; });
const gate = new Promise(resolve => { release = resolve; });
registry.stream = async function* () {
  yield { type: 'init', resumeToken: 'perf' };
  first = Date.now();
  yield { type: 'text', content: 'First output' };
  await nextChunk;
  yield { type: 'text', content: '\n\n' + 'Additional text for the streaming answer. '.repeat(15) };
  await gate;
  for (let i = 0; i < 64; i++) {
    await delay(24);
    yield { type: 'text', content: ' unit' + i };
  }
  yield { type: 'text', content: ' Complete.' };
  yield { type: 'done' };
  finished();
};
// The renderer only needs the local HTTP routes. Avoid CLI discovery, external
// catalog refreshes and scheduled jobs that could outlive this measurement.
const server = app.listen(0, '127.0.0.1');
if (!server.listening) await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ executablePath: resolveChromePath() });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // A passive quota refresh would start a real Codex app-server during the benchmark.
  await page.route('**/api/metrics/quotas*', route => route.fulfill({ json: { groups: [] } }));
  await page.route('**/api/agents/*/models', route => route.fulfill({ json: {
    models: [{ modelId: 'gpt-5.4', name: 'GPT 5.4' }], defaultModel: 'gpt-5.4',
  } }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const scriptTime = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'ScriptDuration').value;
  await page.addInitScript(() => {
    window.commits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true, inject: () => 1, onCommitFiberRoot: () => window.commits++, onCommitFiberUnmount: () => {},
    };
    window.afterFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now()))));
  });
  const last = 'long-' + (2 * turns - 1);
  const show = async id => {
    const target = id === 'long' ? last : id + '-1';
    const start = await page.evaluate(id => {
      const row = document.querySelector('[data-conversation-item="' + id + '"] [role=button]');
      if (!row) throw Error('Missing conversation ' + id);
      const t = performance.now();
      row.click();
      return t;
    }, id);
    await page.waitForFunction(target => !!document.getElementById('msg-' + target)?.querySelector('[data-answer-markdown]'), target);
    return Math.round(await page.evaluate(() => window.afterFrame()) - start);
  };
  await page.goto(base + '/chat/wheel');
  const body = page.locator('[data-chat-scroll]');
  await page.locator('#msg-wheel-23 [data-answer-markdown]').waitFor();
  await page.waitForFunction(() => document.fonts.status === 'loaded');
  await delay(400);
  for (const inner of [page.locator('#msg-wheel-9 .tc-answer-table-scroll'),
    page.locator('#msg-wheel-13 .tc-answer-table-scroll'), page.locator('.tc-turn-rail-track')]) {
    await inner.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await inner.hover();
    await delay(350);
    if (await inner.evaluate(el => el.scrollHeight > el.clientHeight)) {
      await page.mouse.wheel(0, 128);
      await delay(350);
      assert.ok(await inner.evaluate(el => el.scrollTop > 0), 'Scrollable table moves first');
      await inner.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await delay(300);
    }
    const top = await body.evaluate(el => el.scrollTop);
    assert.ok(await inner.evaluate(el => el.matches(':hover')), 'Wheel target must remain under the pointer');
    await page.mouse.wheel(0, 128);
    await page.waitForFunction(y => document.querySelector('[data-chat-scroll]').scrollTop > y, top, { timeout: 2500 });
    await delay(300);
  }
  await page.goto(base + '/chat/short');
  await page.locator('#msg-short-1 [data-answer-markdown]').waitFor();
  await page.locator('[data-conversation-item="long"]').waitFor();
  result.openMs = await show('long');
  result.cachedSwitchSamplesMs = [];
  for (let i = 0; i < 3; ++i) {
    await show('short');
    result.cachedSwitchSamplesMs.push(await show('long'));
  }
  result.cachedSwitchMs = [...result.cachedSwitchSamplesMs].sort((a, b) => a - b)[1];
  await delay(300);
  const scroller = page.locator('[data-chat-scroll]');
  const hasBottom = async () => scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 5);
  assert.ok(await hasBottom(), 'Opening a cached session should start at the latest message');
  result.mountedAnswers = await scroller.locator('[data-answer-markdown]').count();
  result.chatElements = await scroller.locator('*').count();
  console.log('Opened and switched', result);
  const measureScroll = async () => {
    const scrollStart = await scriptTime();
    const frames = await scroller.evaluate(async el => {
      const durations = [];
      let last = performance.now();
      for (let i = 0; i < 45; i++) {
        el.scrollTop -= 70;
        await new Promise(requestAnimationFrame);
        const now = performance.now();
        durations.push(now - last);
        last = now;
      }
      durations.sort((a, b) => a - b);
      return { p95FrameMs: Math.round(durations[Math.floor(durations.length * 0.95)]),
        slowFrames: durations.filter(n => n > 50).length };
    });
    return { ...frames, scriptMs: Math.round(((await scriptTime()) - scrollStart) * 1000) };
  };
  result.scroll = await measureScroll();
  const middle = 'long-' + 2 * Math.floor(turns / 2);
  const track = page.locator('[data-turn-rail] .tc-turn-rail-track');
  result.mountedMarkers = await track.locator('[data-turn-marker]').count();
  await track.locator('[aria-current]').focus();
  for (const [key, index] of [['Home', 0], ['ArrowDown', 1], ['End', turns - 1], ['ArrowUp', turns - 2]]) {
    await page.keyboard.press(key);
    await track.locator(`[data-turn-marker="long-${2 * index}"]:focus`).waitFor();
  }
  await page.keyboard.press('Escape');
  await track.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) / 2; });
  await page.locator('[data-turn-marker="' + middle + '"]').evaluate(button => button.click());
  await page.locator('#msg-' + middle).getByText(/Question/).first().waitFor();
  await delay(300);
  const jumpOffset = await page.locator('#msg-' + middle).evaluate(el => {
    const top = el.closest('[data-chat-scroll]').getBoundingClientRect().top;
    return Math.round(el.getBoundingClientRect().top - top);
  });
  console.log('Jump offset', jumpOffset, result.scroll);
  assert.ok(Math.abs(jumpOffset - 16) < 45, 'A long jump must keep its target in view after measuring rows');
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await page.locator('#msg-long-1 [data-answer-markdown]').waitFor();
  await page.locator('[data-jump-latest]').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-chat-scroll]');
    return el.scrollHeight - el.scrollTop - el.clientHeight < 5;
  });
  console.log('Continuous scroll, middle jump, top and bottom passed', result.scroll);
  const input = page.locator('t-chat-sender textarea');
  await input.fill('Run stream benchmark');
  await page.evaluate(() => {
    window.firstVisible = new Promise(resolve => {
      const check = () => {
        if (document.querySelector('[data-answer-streaming="1"][data-revealed]:not([data-revealed="0"])')) resolve(Date.now());
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    document.addEventListener('keydown', e => { if (e.key === 'Enter') window.sentAt = Date.now(); }, { once: true, capture: true });
  });
  await input.press('Enter');
  await page.locator('[data-answer-streaming="1"]').first().waitFor();
  const [visible, sent] = await page.evaluate(async () => [await window.firstVisible, window.sentAt]);
  result.firstVisibleMs = visible - sent;
  result.deltaToFrameMs = visible - first;
  await delay(350);
  await scroller.hover();
  await page.mouse.wheel(0, -24);
  await page.locator('[data-jump-latest]').waitFor({ timeout: 2500 });
  await delay(150);
  const position = await scroller.evaluate(el => [el.scrollTop, el.scrollHeight]);
  grow();
  await page.waitForFunction(height => document.querySelector('[data-chat-scroll]').scrollHeight > height, position[1]);
  await delay(200);
  assert.equal(await scroller.evaluate(el => el.scrollTop), position[0], 'Small wheel input must suspend streaming follow');
  await page.locator('[data-jump-latest]').click();
  assert.ok(await hasBottom());
  const historyReads = new Map();
  page.on('request', request => {
    const id = new URL(request.url()).pathname.match(/^\/api\/sessions\/([^/]+)$/)?.[1];
    if (id && request.method() === 'GET') historyReads.set(id, (historyReads.get(id) ?? 0) + 1);
  });
  // The last answer is still streaming. Switching through enough other
  // histories to evict a normal entry must leave this stream attached.
  for (const id of histories) await show(id);
  await show('short');
  await delay(300);
  const commits = await page.evaluate(() => window.commits);
  const start = await scriptTime();
  release();
  await Promise.race([streamDone, delay(10000, undefined, { ref: false }).then(() => { throw Error('Stream never finished'); })]);
  await delay(350);
  result.backgroundScriptMs = Math.round(((await scriptTime()) - start) * 1000);
  result.backgroundCommits = await page.evaluate(() => window.commits) - commits;
  await show('long');
  await scroller.getByText(/unit63 Complete\./).first().waitFor();
  assert.ok(!historyReads.has('long'), 'An active stream must not be evicted and reloaded');
  assert.ok(await hasBottom(), 'Background completion must preserve the final frame');
  await page.goto(base + '/chat/long#msg-long-51');
  await page.locator('#msg-long-51 [data-answer-markdown]').waitFor();
  await delay(300);
  assert.ok(await page.locator('#msg-long-51').evaluate(el => {
    const box = el.getBoundingClientRect();
    const viewport = el.closest('[data-chat-scroll]').getBoundingClientRect();
    return box.top < viewport.bottom && box.bottom > viewport.top;
  }), 'Deep links should load and display historical Markdown');
  historyReads.clear();
  const outputReads = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/tool-output')) outputReads.push(url);
  });
  const toolsResponse = page.waitForResponse(base + '/api/sessions/tools');
  result.tools = { stepCount, openMs: await show('tools') };
  const response = await toolsResponse;
  result.tools.bytes = (await response.body()).length;
  if (!baseline) {
    const reply = (await response.json()).messages.at(-1);
    assert.equal(reply.tool_calls, null);
    assert.ok(result.tools.bytes < 128 * 1024, 'Initial history should not transfer megabytes of folded outputs');
    assert.equal(reply.blocks.length, stepCount + 1);
    assert.equal(reply.blocks.at(-1).text, reply.content);
    assert.equal(reply.blocks[1].output, 'small output');
    assert.equal(reply.blocks[2].output, stepOutput(2), 'Video task recovery reads the saved tool result');
    assert.equal(reply.blocks.filter(b => b.type === 'tool' && b.output === undefined).length, stepCount - 2);
    const original = await fetch(base + '/api/sessions/tools').then(r => r.json());
    assert.equal(original.messages.at(-1).tool_calls.length, stepCount, 'Default API keeps legacy tool calls');
    assert.equal(original.messages.at(-1).blocks[120].output, stepOutput(120));
    const previous = await fetch(base + '/api/sessions/tools', { headers: { 'X-Clab-Prefer-Blocks': '1' } }).then(r => r.json());
    assert.equal(previous.messages.at(-1).blocks[120].output, stepOutput(120), 'Older renderers need inline output');
    assert.deepEqual({ ...reply, blocks: undefined }, { ...previous.messages.at(-1), blocks: undefined });
    const legacy = await fetch(base + '/api/sessions/legacy-error', {
      headers: { 'X-Clab-Prefer-Blocks': '1', 'X-Clab-Defer-Tool-Output': '1' },
    }).then(r => r.json());
    assert.deepEqual(legacy.messages.at(-1).tool_calls, [legacyCall], 'Retry review needs tools for error-only blocks');

    const input = JSON.parse('['.repeat(1001) + '0' + ']'.repeat(1001));
    db.createMessage({ id: 'deep', session_id: 'legacy-error', role: 'assistant', content: '', created_at: at(2),
      blocks: JSON.stringify([{ type: 'tool', id: 'nested', name: 'bash', input, output: stepOutput(0) }]) });
    const deep = await fetch(base + '/api/sessions/legacy-error/messages/deep/tool-output?index=0&blockId=nested');
    assert.equal(deep.status, 200, 'Tool inputs can exceed the SQLite JSON nesting limit');
    assert.equal((await deep.json()).output, stepOutput(0));
  }
  const toolMessage = page.locator('#msg-tools-1');
  const summary = toolMessage.locator('[data-flow-summary]');
  assert.equal(await toolMessage.locator('[data-flow-row]').count(), 0);
  result.tools.expandMs = await summary.evaluate(async button => {
    const start = performance.now();
    button.click();
    return Math.round(await window.afterFrame() - start);
  });
  const steps = toolMessage.locator('[data-flow-row]');
  assert.equal(await steps.count(), stepCount);
  assert.equal(await toolMessage.locator('[data-flow-output]').count(), 0);
  await steps.last().scrollIntoViewIfNeeded();
  await delay(150);
  assert.ok(await scroller.evaluate(el => el.scrollTop > 3200), 'Expect the expanded tool list to fill multiple screens');
  result.tools.scroll = await measureScroll();
  const selected = steps.nth(120);
  assert.equal(outputReads.length, 0, 'Opening and scrolling the step list must not load outputs');
  await selected.locator('.pf-step-head').click();
  assert.equal(await selected.locator('[data-flow-output]').textContent(), stepOutput(120));
  assert.equal(await toolMessage.locator('[data-flow-output]').count(), 1);
  if (!baseline) {
    assert.equal(outputReads.length, 1);
    const url = new URL(outputReads[0]);
    assert.equal((await fetch(url.href.replace('/sessions/tools/', '/sessions/short/'))).status, 404);
    url.searchParams.set('index', '0');
    assert.equal((await fetch(url)).status, 404, 'Block ID must match the saved position');
    url.searchParams.set('blockId', 'block/0');
    assert.equal((await (await fetch(url)).json()).output, stepOutput(0));
    await selected.locator('.pf-step-head').click();
    await selected.locator('.pf-step-head').click();
    assert.equal(await selected.locator('[data-flow-output]').textContent(), stepOutput(120));
    assert.equal(outputReads.length, 1, 'Reopening a loaded step reuses its output');
  }
  await summary.click();
  await toolMessage.locator('[data-flow-steps]').waitFor({ state: 'detached' });
  assert.ok(await toolMessage.locator('[data-flow-answer]').isVisible());
  await toolMessage.locator('t-chat-md-content').first().evaluate(host => { window.previousAnswer = new WeakRef(host); });
  await input.fill('Unsaved tools draft');
  for (const id of histories) await show(id);
  await show(histories.at(-2));
  assert.equal(historyReads.get(histories.at(-2)), 1, 'Recent histories stay cached');
  if (!baseline) {
    await cdp.send('HeapProfiler.collectGarbage');
    assert.ok(await page.evaluate(() => !window.previousAnswer.deref()), 'Detached Markdown must be collectible');
  }
  await show('tools');
  if (!baseline) assert.equal(historyReads.get('tools'), 2, 'Old histories must be released and reloaded');
  assert.equal(await input.inputValue(), 'Unsaved tools draft', 'Evicting a history must preserve its unsent draft');
  await summary.click();
  await selected.locator('.pf-step-head').click();
  assert.equal(await selected.locator('[data-flow-output]').textContent(), stepOutput(120));
  if (!baseline) {
    assert.equal(outputReads.length, 2, 'A reloaded history fetches its own output');
    const firstStep = steps.first();
    await page.route('**/tool-output?*', route => route.fulfill({ status: 503 }), { times: 1 });
    await firstStep.locator('.pf-step-head').click();
    await firstStep.locator('[role=alert] button').click();
    assert.equal(await firstStep.locator('[data-flow-output]').textContent(), stepOutput(0));
    assert.equal(await selected.locator('[data-flow-output]').textContent(), stepOutput(120));
  }
  assert.deepEqual(errors, []);
  console.log('CHAT_PERF ' + JSON.stringify(result));
  if (!baseline) {
    assert.ok(result.mountedAnswers <= 32, 'Off-screen markdown should not mount eagerly');
    assert.ok(result.mountedMarkers <= 80, 'The long turn rail must keep the marker count bounded');
    assert.ok(result.chatElements < turns * 3 + 900, 'Use a single offscreen slot for each message');
    assert.ok(result.backgroundCommits > 0 && result.backgroundCommits < 64, 'Background stream should batch renderer commits');
    if (process.env.CLAB_PERF_BUDGET === '1') {
      assert.ok(result.cachedSwitchMs <= 300, 'Median cached switch exceeds 300 ms');
      assert.ok(result.scroll.p95FrameMs <= 33, 'Long conversation scrolling exceeds the 33 ms frame budget');
      assert.ok(result.tools.scroll.p95FrameMs <= 33, 'Expanded tool trace exceeds the 33 ms frame budget');
    }
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  grow();
  release();
  await browser.close();
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
  await closeTestDatabases(process.env.CLAB_DATA_DIR);
}
process.exitCode = failed ? 1 : 0;
