// Run against a built Clab UI. Pause the group SSE at exact frame boundaries
// to test navigation and cancellation without a provider or external requests.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, local, headers, close, calls } = await collaborationHost();
const now = new Date().toISOString();
const a = 'progress-room-a', b = 'progress-room-b';
let browser;
try {
  for (const id of [a, b]) {
    db.createSession({ id, title: id, kind: 'group', model: '', agent_id: null,
      agent_ids: JSON.stringify(['codex', 'gemini']), orchestration: 'leader', created_at: now, updated_at: now });
    db.createMessage({ id: 'seed-' + id, session_id: id, role: 'user', created_at: now, content: 'Seed ' + id });
  }
  browser = await chromium.launch({ executablePath: resolveChromePath() });
  const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1240, height: 820 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
  const errors = [], stopped = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== local) return route.abort();
    if (/\/api\/(?:agents\/[^/]+\/)?models$/.test(url.pathname)) {
      return route.fulfill({ json: { models: [], defaultModel: null } });
    }
    if (/\/api\/runs\/fixture-.*\/stop$/.test(url.pathname)) {
      stopped.push(url.pathname);
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/group-chat' || url.pathname === '/api/chat') return route.abort();
    return route.continue();
  });
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fixtureGroupStreams = {};
    window.fetch = async (input, init) => {
      if (new URL(input.url ?? input, location.href).pathname !== '/api/group-chat') return original(input, init);
      const { sessionId, clientMessageId } = JSON.parse(init.body);
      const encoder = new TextEncoder();
      const stream = new ReadableStream({ start(controller) {
        const send = frame => controller.enqueue(encoder.encode('data: ' + JSON.stringify(frame) + '\n\n'));
        const feed = { send, aborted: false, close() { controller.close(); delete window.fixtureGroupStreams[sessionId]; } };
        init.signal.addEventListener('abort', () => {
          feed.aborted = true;
          controller.error(new DOMException('Stopped', 'AbortError'));
        }, { once: true });
        window.fixtureGroupStreams[sessionId] = feed;
        send({ type: 'group_init', sessionId, userMessageId: clientMessageId, orchestration: 'leader', members: ['codex', 'gemini'] });
      } });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    };
  });

  const progress = page.locator('[data-group-progress]');
  const state = value => page.locator('[data-group-progress][data-progress-status="' + value + '"]').waitFor();
  const toggle = progress.locator('button[aria-expanded]');
  const input = page.locator('t-chat-sender textarea');
  const send = async (id, prompt) => {
    await input.fill(prompt);
    await page.locator('[data-send-ready]').waitFor();
    await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
    await page.waitForFunction(key => {
      const stream = window.fixtureGroupStreams[key];
      return stream && !stream.aborted;
    }, id);
  };
  const open = async id => {
    await page.locator('[data-conversation-item="' + id + '"] [role=button]').first().click();
    await page.waitForURL(local + '/chat/' + id);
    await page.locator('#msg-seed-' + id).waitFor();
  };
  const emit = (id, events, finish = false) => page.evaluate(({ id, events, finish }) => {
    const feed = window.fixtureGroupStreams[id];
    for (const event of events) feed.send(event);
    if (finish) { feed.send({ type: 'done', ...(typeof finish === 'object' ? finish : {}) }); feed.close(); }
  }, { id, events, finish });
  const step = (taskId, status, override = {}) => ({
    type: 'group_progress', roundId: 'round-sensitive', mode: '并行分工',
    agentId: 'codex', name: '成员甲', taskId, task: '材料核对', status, ...override,
  });
  const review = { agentId: 'gemini', name: '成员乙', task: '审核格式' };
  await page.goto(local + '/chat/' + a);
  await page.locator('#msg-seed-' + a).waitFor();
  await send(a, '核对材料并审核格式');
  await emit(a, [
    step('check', 'running'), step('review', 'waiting', review),
    step('check', 'running', { detail: '{"assignments":[{"agentId":"private-route"}]}' }),
    step('wrong', 'running', { roundId: 'other-round', task: 'Wrong round' }),
    step('wrong', 'done', { sessionId: b, task: 'Wrong group' }),
  ]);
  await state('running');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await toggle.click();
  await progress.getByText('审核格式').waitFor();
  assert.equal(await progress.locator('[data-progress-step]').count(), 2);
  assert.doesNotMatch(await progress.innerText(), /private-route|assignments|Wrong/);
  await open(b);
  await progress.waitFor({ state: 'hidden' });
  await send(b, '自由讨论');
  await emit(b, [
    { type: 'run_start', runId: 'fixture-b', messageId: 'fixture-answer', agentId: 'gemini', seq: 1 },
    step('debate', 'running', { mode: '自由讨论', task: '交流观点', roundId: 'different-round' }),
  ]);
  await progress.getByText('自由讨论').waitFor();
  await emit(a, [step('check', 'done', { detail: '独立贡献一' }), step('review', 'running', review)]);
  assert.doesNotMatch(await progress.innerText(), /独立贡献一|材料核对/);
  await progress.locator('[data-group-progress-stop]').click();
  await state('stopped');
  await toggle.click();
  await progress.locator('[data-progress-step="stopped"]').waitFor();
  assert.equal(await page.evaluate(id => window.fixtureGroupStreams[id].aborted, b), true);
  await open(a);
  await state('running');
  await toggle.click();
  await progress.getByText('独立贡献一').waitFor();
  await emit(a, [step('review', 'done', { ...review, detail: '校验完成' })], true);
  await state('done');
  await progress.getByText('校验完成').waitFor();
  assert.equal(await progress.locator('[data-progress-step="done"]').count(), 2);
  assert.deepEqual(stopped, ['/api/runs/fixture-b/stop']);
  console.log('PASS live SSE updates, deduplication, hidden routing, group isolation, scoped stop and completion');

  await page.setViewportSize({ width: 390, height: 780 });
  await page.reload();
  await state('done');
  await toggle.click();
  await progress.getByText(/刷新后仅保留/).waitFor();
  assert.ok(await progress.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
  const stored = await page.evaluate(id => sessionStorage.getItem('clab:group-progress:1:' + id), a);
  assert.deepEqual(JSON.parse(stored), { status: 'done', total: 2, completed: 2, members: 2 });
  await send(a, '普通群回复');
  await emit(a, [{ type: 'group_note', text: 'Legacy group reply' }], true);
  await progress.waitFor({ state: 'hidden' });
  await page.getByText('Legacy group reply', { exact: true }).first().waitFor();
  await send(a, '审核样例');
  await emit(a, [step('review', 'failed', { ...review, detail: '缺少必要材料' })], true);
  await state('failed');
  await toggle.click();
  await progress.getByText('缺少必要材料').waitFor();
  await send(a, '预算只够发言，无法质询');
  await emit(a, [step('open', 'done', { mode: '自由讨论', task: '独立发言' })], {teamCompleted:false});
  await state('failed');
  await send(a, '需要人工复核');
  await emit(a, [step('draft', 'pending', { mode: '综述撰写', task: '草稿', detail: '成员贡献摘要' })],
    {teamCompleted:false, pendingHumanReview:true});
  await state('pending');
  await toggle.click();
  await progress.locator('[data-progress-step="pending"]').getByText('待人工复核', { exact: true }).waitFor();
  await progress.getByText('成员贡献摘要').waitFor();
  await page.reload();
  await state('pending');
  assert.match(await toggle.innerText(), /待人工复核/);
  assert.doesNotMatch(await progress.innerText(), /成员贡献摘要/);
  await send(a, '刷新中断样例');
  await emit(a, [step('draft', 'running', { mode: '综述撰写', detail: 'Sensitive live detail' })]);
  await state('running');
  await page.reload();
  await state('interrupted');
  assert.equal(await progress.locator('[data-group-progress-stop]').count(), 0);
  await toggle.click();
  assert.doesNotMatch(await progress.innerText(), /Sensitive|round-sensitive/);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
  console.log('PASS narrow layout, legacy stream, failure, pending review, summary-only persistence and unconfirmed reload');
} finally {
  await browser?.close();
  await close();
}
