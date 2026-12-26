// Run with node --import tsx, CLAB_WEB_DIR pointing to a production Vite build.
// CLAB_PERF_BASELINE=1 measures the previous version without imposing new limits.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-perf-'));
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
const baseline = process.env.CLAB_PERF_BASELINE === '1';
const turns = Number(process.env.CLAB_PERF_TURNS || 160);
assert.ok(Number.isInteger(turns) && turns >= 80);
const result = { turns };
const at = i => new Date(1700000000000 + i * 1000).toISOString();
for (const id of ['short', 'long']) {
  db.createSession({ id, title: 'Fixture ' + id, agent_id: 'codex', model: 'gpt-5.4',
    sdk_session_id: null, kind: 'direct', agent_ids: null, orchestration: null, cwd: null,
    reasoning_effort: null, scenario_id: null, system_prompt: null, created_at: at(0), updated_at: at(2 * turns) });
  const length = id === 'short' ? 1 : turns;
  for (let i = 0; i < length * 2; i++) {
    const user = i % 2 === 0;
    const content = user ? 'Question ' + i + ' 检查这份长会话中的滚动位置。'
      : '**Reply ' + i + '**\n\n' + 'The answer contains inline code like \x60data.id\x60, a few words and 中文。'.repeat(i % 4 + 1)
        + (i % 9 === 1 ? '\n\n- first\n- second\n- third' : '');
    db.createMessage({ id: id + '-' + i, session_id: id, role: user ? 'user' : 'assistant', content,
      model: 'gpt-5.4', author_agent_id: user ? null : 'codex', created_at: at(i), tool_calls: null });
  }
}
const agents = registry.list().filter(agent => agent.id === 'codex')
  .map(agent => ({ ...agent, status: { ...agent.status, availability: 'ready' } }));
registry.list = () => agents;
registry.prewarm = () => {};
registry.probeAll = async () => agents;
registry.needsProbe = () => false;
let release;
let first;
let finished;
const streamDone = new Promise(resolve => { finished = resolve; });
const gate = new Promise(resolve => { release = resolve; });
registry.stream = async function* () {
  yield { type: 'init', resumeToken: 'perf' };
  first = Date.now();
  yield { type: 'text', content: 'First output' };
  await gate;
  for (let i = 0; i < 64; i++) {
    await delay(24);
    yield { type: 'text', content: ' unit' + i };
  }
  yield { type: 'text', content: ' Complete.' };
  yield { type: 'done' };
  finished();
};
const server = startServer();
if (!server.listening) await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ executablePath: resolveChromePath() });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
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
    const target = id === 'short' ? 'short-1' : last;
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
  await page.goto(base + '/chat/short');
  await page.locator('#msg-short-1 [data-answer-markdown]').waitFor();
  await page.locator('[data-conversation-item="long"]').waitFor();
  result.openMs = await show('long');
  await show('short');
  result.cachedSwitchMs = await show('long');
  await delay(300);
  const scroller = page.locator('[data-chat-scroll]');
  const hasBottom = async () => scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 5);
  assert.ok(await hasBottom(), 'Opening a cached session should start at the latest message');
  result.mountedAnswers = await scroller.locator('[data-answer-markdown]').count();
  result.chatElements = await scroller.locator('*').count();
  console.log('Opened and switched', result);
  const scrollStart = await scriptTime();
  result.scroll = await scroller.evaluate(async el => {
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
  result.scroll.scriptMs = Math.round(((await scriptTime()) - scrollStart) * 1000);
  const middle = 'long-' + 2 * Math.floor(turns / 2);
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
  await show('short');
  await delay(300);
  const commits = await page.evaluate(() => window.commits);
  const start = await scriptTime();
  release();
  await Promise.race([streamDone, delay(10000).then(() => { throw Error('Stream never finished'); })]);
  await delay(350);
  result.backgroundScriptMs = Math.round(((await scriptTime()) - start) * 1000);
  result.backgroundCommits = await page.evaluate(() => window.commits) - commits;
  await show('long');
  await scroller.getByText(/unit63 Complete\./).first().waitFor();
  assert.ok(await hasBottom(), 'Background completion must preserve the final frame');
  await page.goto(base + '/chat/long#msg-long-51');
  await page.locator('#msg-long-51 [data-answer-markdown]').waitFor();
  await delay(300);
  assert.ok(await page.locator('#msg-long-51').evaluate(el => {
    const box = el.getBoundingClientRect();
    const viewport = el.closest('[data-chat-scroll]').getBoundingClientRect();
    return box.top < viewport.bottom && box.bottom > viewport.top;
  }), 'Deep links should load and display historical Markdown');
  assert.deepEqual(errors, []);
  console.log('CHAT_PERF ' + JSON.stringify(result));
  if (!baseline) {
    assert.ok(result.mountedAnswers <= 32, 'Off-screen markdown should not mount eagerly');
    assert.ok(result.backgroundCommits > 0 && result.backgroundCommits < 64, 'Background stream should batch renderer commits');
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  release();
  await browser.close();
  server.closeAllConnections();
  server.close();
}
process.exit(failed ? 1 : 0);
