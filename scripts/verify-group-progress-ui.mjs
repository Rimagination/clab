// Run against a built Clab UI. Pause the group SSE at exact frame boundaries
// to test navigation and cancellation without a provider or external requests.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { makeAgentMessage } from '../shared/agent-messages.ts';

const { db, local, headers, close, calls } = await collaborationHost();
const now = new Date().toISOString();
const a = 'progress-room-a', b = 'progress-room-b';
let browser, recoveryFixture;
try {
  for (const id of [a, b]) {
    db.createSession({ id, title: id, kind: 'group', model: '', agent_id: null,
      agent_ids: JSON.stringify(['codex', 'gemini']), orchestration: 'leader', created_at: now, updated_at: now });
    db.createMessage({ id: 'seed-' + id, session_id: id, role: 'user', created_at: now, content: 'Seed ' + id });
  }
  browser = await chromium.launch({ executablePath: resolveChromePath() });
  const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1240, height: 820 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
  const errors = [], stopped = [], adjustments = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== local) return route.abort();
    if (recoveryFixture && url.pathname === '/api/group-chat/recovery' && url.searchParams.get('sessionId') === a) {
      return route.fulfill({ json: recoveryFixture });
    }
    if (/\/api\/(?:agents\/[^/]+\/)?models$/.test(url.pathname)) {
      return route.fulfill({ json: { models: [], defaultModel: null } });
    }
    if (/\/api\/runs\/fixture-.*\/stop$/.test(url.pathname)) {
      stopped.push(url.pathname);
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/group-chat/adjust') {
      adjustments.push(route.request().postDataJSON());
      return route.fulfill({json:{ok:true}});
    }
    if (url.pathname === '/api/group-chat' || url.pathname === '/api/chat') return route.abort();
    return route.continue();
  });
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fixtureGroupStreams = {};
    window.fetch = async (input, init) => {
      if (new URL(input.url ?? input, location.href).pathname !== '/api/group-chat') return original(input, init);
      const { sessionId, clientMessageId, teamRecovery } = JSON.parse(init.body);
      if (teamRecovery) window.fixtureRecovery = JSON.parse(init.body);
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
  const expand = async () => {
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  };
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
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('[data-msg-list] [data-group-bubble]').count(), 2);
  assert.equal(await progress.evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
  const checkMargins = async width => {
    await page.setViewportSize({ width, height: 820 });
    assert.equal(await page.locator('[data-group-progress],[data-blackboard-bar]').count(), 1);
    const [row, composer] = await Promise.all([progress.boundingBox(), page.locator('.tc-chat-composer .tc-chat-column').boundingBox()]);
    const left = row.x - composer.x;
    const right = row.x + row.width - composer.x - composer.width;
    assert.ok(Math.abs(left) <= 8 && Math.abs(right) <= 8, JSON.stringify({ width, left, right }));
    assert.ok(await progress.evaluate(el => el.scrollWidth <= el.clientWidth));
    console.log('Progress margins', { width, left, right, column: row.width });
  };
  await checkMargins(1240);
  await checkMargins(520);
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await expand();
  await progress.getByText('审核格式').waitFor();
  await checkMargins(520);
  await checkMargins(1240);
  // Timeline reads only the visible room. A new event must arrive without switching tabs.
  const addEvent = (to, taskLabel, phase = 'work') => db.insertAgentMessage(makeAgentMessage({
    sessionId: a, sender: { kind: 'system', id: 'orchestrator' }, recipients: [to], intent: 'dispatch',
    payload: { phase, taskLabel, userMessageId: 'seed-' + a, prompt: 'PRIVATE_PROMPT' },
  }));
  addEvent('codex', '核对样本数');
  addEvent('private-reviewer', 'PRIVATE_REVIEW', 'blind-review');
  const settings = page.locator('[data-group-settings-entry="settings"]');
  await settings.click();
  const timeline = page.getByRole('tabpanel', { name: '通信时间线' });
  const response = page.waitForResponse(r => r.url().includes('/api/agent-messages/timeline?'));
  await page.getByRole('tab', { name: '通信时间线' }).click();
  assert.doesNotMatch(await (await response).text(), /PRIVATE_|private-reviewer/);
  await timeline.locator('[data-communication] button').click();
  await timeline.getByText('核对样本数').waitFor();
  addEvent('gemini', '独立核对');
  await timeline.locator('[data-communication]').nth(1).waitFor();
  assert.ok(await timeline.getByText('核对样本数').isVisible());
  await timeline.getByRole('button', { name: '搜索通信记录' }).click();
  await timeline.getByRole('searchbox').fill('独立核对');
  assert.equal(await timeline.locator('[data-communication]').count(), 1);
  await timeline.getByRole('button', { name: '返回实时' }).click();
  await timeline.getByRole('button', { name: '按时间降序' }).click();
  await timeline.locator('[data-communication] button').first().click();
  await timeline.getByText('独立核对').waitFor();
  await settings.click();
  console.log('PASS live group timeline, hidden prompts and blind reviews, selection, filtering and sort order');
  assert.equal(await progress.locator('[data-progress-step]').count(), 2);
  assert.doesNotMatch(await progress.innerText(), /private-route|assignments|Wrong/);
  if (process.env.CLAB_PROGRESS_SHOT) await progress.screenshot({ path: process.env.CLAB_PROGRESS_SHOT });

  // Each turn has its own clock. Stream frequent deltas, a tool update, a replay and a snapshot.
  const first = { type: 'run_start', runId: 'fixture-clock', messageId: 'fixture-clock-reply', agentId: 'codex', seq: 1 };
  const second = { type: 'run_start', runId: 'fixture-parallel', messageId: 'fixture-parallel-reply', agentId: 'gemini', seq: 1 };
  const text = { type: 'text', id: 'words', text: '正在核对材料', state: 'streaming' };
  const tool = { type: 'tool', id: 'read', name: 'Read', input: {}, startedAt: Date.now(), state: 'running' };
  const tick = async run => {
    const timer = page.locator('#msg-' + run.messageId + ' [data-stream-status] .tabular-nums');
    const value = await timer.innerText();
    assert.match(value, /\d+\s*秒/);
    return parseInt(value, 10);
  };
  await emit(a, [first, { type: 'block_open', runId:first.runId, block: text, seq: 2 }]);
  await page.locator('#msg-fixture-clock-reply [data-stream-status]').waitFor();
  assert.ok(await progress.evaluate(el => (el.compareDocumentPosition(document.getElementById('msg-fixture-clock-reply')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0));
  const sample = [await tick(first)];
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(850);
    const batch = [{ type: 'block_delta', channel: 'text', blockId: text.id, delta: '。', runId:first.runId, seq: 3 + i * 2 }];
    if (i === 2) batch.push(second);
    if (i === 3) batch.push({ type:'block_open', runId:first.runId, block:tool, seq:10 });
    if (i === 4) batch.push({ type:'block_patch', runId:first.runId, blockId:tool.id, patch:{ output:'完成' }, seq:12 });
    if (i === 5) batch.push(first);
    if (i === 6) batch.push({ type:'snapshot', runId:first.runId, blocks:[text], seq:16 });
    await emit(a, batch);
    await page.waitForTimeout(170);
    sample.push(await tick(first));
  }
  const parallel = await tick(second);
  console.log('Reply seconds across updates', sample.join(','), 'parallel', parallel);
  assert.ok(sample.every((value, index) => index === 0 || value >= sample[index - 1]));
  assert.ok(sample.at(-1) >= 9 && parallel >= 6 && parallel < sample.at(-1));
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
  await expand();
  await progress.locator('[data-progress-step="stopped"]').waitFor();
  assert.equal(await page.evaluate(id => window.fixtureGroupStreams[id].aborted, b), true);
  await open(a);
  await state('running');
  await expand();
  await emit(a, [{ type:'snapshot', runId:first.runId, blocks:[text], seq:25 }]);
  await page.waitForTimeout(250);
  assert.ok(await tick(first) >= sample.at(-1), 'the speaker clock survives switching rooms');
  await emit(a, [first, second].map(run => ({ type:'turn_done', runId:run.runId, messageId:run.messageId })));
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
  await expand();
  await progress.getByText('缺少必要材料').waitFor();
  assert.ok(await progress.locator('[data-assistant-handoff="group"]').isVisible());
  await send(a, '预算只够发言，无法质询');
  await emit(a, [step('open', 'done', { mode: '自由讨论', task: '独立发言' })], {teamCompleted:false});
  await state('failed');
  await send(a, '一位成员失败，其他成员完成汇总');
  await emit(a, [
    step('discussion-open-1','failed',{mode:'自由讨论',task:'独立发言'}),
    step('discussion-summary','done',{...review,mode:'自由讨论',task:'整理结论与分歧'}),
  ], {teamCompleted:false});
  await state('partial');
  await progress.getByRole('status').filter({hasText:'部分完成'}).waitFor();
  await send(a,'核对两个来源');
  await emit(a,[step('work-a','running',{canCancel:true,canSteer:true})]);
  await expand();
  const direction = progress.locator('[data-group-adjust] input');
  await direction.fill('只核对官网');
  await direction.press('Enter');
  await progress.getByText(/已收到/).waitFor();
  await progress.locator('[data-stop-step="work-a"]').click();
  await progress.getByText('正在停止').waitFor();
  assert.deepEqual(adjustments,[
    {sessionId:a,roundId:'round-sensitive',action:'steer',text:'只核对官网'},
    {sessionId:a,roundId:'round-sensitive',action:'stop',taskId:'work-a'},
  ]);
  await emit(a,[step('work-a','stopped'),step('work-b','done')],{teamCompleted:false});
  await state('partial');
  console.log('PASS steer and stop one step from expanded progress, with session and round scope');
  await send(a,'改为核对官网');
  await emit(a,[step('work-original','waiting'),step('work-original','stopped',{superseded:true}),
    step('work-revised','done')],{teamCompleted:true});
  await state('done');
  await send(a, '需要人工复核');
  await emit(a, [step('draft', 'pending', { mode: '综述撰写', task: '草稿', detail: '成员贡献摘要' })],
    {teamCompleted:false, pendingHumanReview:true});
  await state('pending');
  await expand();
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
  recoveryFixture = { ticket: 'checkpoint-a', completed: 1, total: 3, awaitingReview: 1, uncertain: ['核对导出记录'] };
  await page.reload();
  const notice = page.locator('[data-team-recovery]');
  await notice.getByText(/已完成 1\/3 项/).waitFor();
  await notice.getByText('从断点继续').click();
  await notice.getByText('核对导出记录').waitFor();
  assert.ok(await notice.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
  await notice.getByText('取消', { exact:true }).click();
  assert.equal(await page.evaluate(() => window.fixtureRecovery), undefined);
  await page.setViewportSize({width:1240,height:820});
  await notice.getByText('从断点继续').click();
  await input.fill('保留这条草稿');
  await notice.getByText('已核对，继续未完成任务').click();
  await page.waitForFunction(() => window.fixtureRecovery);
  const payload = await page.evaluate(() => window.fixtureRecovery);
  assert.equal(payload.sessionId, a);
  assert.deepEqual(payload.teamRecovery, { ticket:'checkpoint-a', confirm:true });
  assert.equal(payload.message, undefined);
  assert.equal(await input.inputValue(), '保留这条草稿');
  assert.equal(await page.locator('#msg-seed-' + a).count(), 1);
  recoveryFixture = undefined;
  await emit(a, [step('check', 'done')], true);
  await state('done');
  await notice.waitFor({ state:'hidden' });
  console.log('PASS checkpoint confirmation, cancellation, narrow layout and preservation of the existing draft');
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
  console.log('PASS narrow layout, legacy stream, failure, pending review, summary-only persistence and unconfirmed reload');
} finally {
  await browser?.close();
  await close();
}
