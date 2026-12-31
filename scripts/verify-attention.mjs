// Run after npm run build: node --import tsx scripts/verify-attention.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { ACCENT_PRESETS } from '../shared/accent-preset.ts';

process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-attention-'));
process.env.CLAB_LOCAL_TOKEN = 'clab-attention-fixture';
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
const { startResearchQueue, stopResearchQueue } = await import('../server/research-queue.ts');

const sessionId = 'delegated-research';
const shortId = 'short-research';
const backgroundId = 'background-research';
const question = '低温预警应该按站点最低值，还是区域平均值计算？';
const reason = '两种口径会改变预警覆盖范围，现有证据支持两种计算方法。';
const options = ['使用站点最低值（推荐）', '使用区域平均值'];
const calls = [];
registry.prewarm = () => {};
registry.probeAll = async () => [];
registry.needsProbe = () => false;
const realGet = registry.get.bind(registry);
registry.get = id => {
  const agent = realGet(id);
  return agent && { ...agent, status: { ...agent.status, availability: 'ready' } };
};
registry.stream = async function* (_id, { prompt }) {
  let content;
  if (prompt.includes('<report-data>')) {
    calls.push('check');
    content = '{"issues":[]}';
  } else if (prompt.includes('只输出 JSON {"assessment"')) {
    calls.push(prompt.includes('【研究者的答复】') ? 'review with answer' : 'review');
    content = JSON.stringify({ assessment: '可分别报告两种指标。', followUp: '', reason: '', decision: { question, reason, options } });
  } else if (prompt.includes('依据下列带编号的原文摘录写一份')) {
    calls.push(prompt.includes(options[0]) ? 'write with answer' : 'write');
    content = '【报告正文】\n原始资料提供站点级气象观测数据 [[S1]]。';
  } else {
    calls.push('search');
    content = JSON.stringify({ sources: [{
      url: 'https://example.org/weather', title: 'Weather station data fixture', excerpt: 'Daily measurements are available for each station.',
      finding: 'Station observations are available.', locator: 'Table 1',
    }] });
  }
  yield { type: 'text', content };
  yield { type: 'done' };
};

const now = new Date().toISOString();
for (const [id, title] of [[sessionId, '气象预警课题组'], [shortId, '临时研究'], [backgroundId, '后台研究']]) {
  db.createSession({ id, title, agent_id: null, model: 'default-model', sdk_session_id: null, kind: 'group',
    agent_ids: '["codex"]', orchestration: 'research', created_at: now, updated_at: now });
}
const server = startServer();
if (!server.listening) await once(server, 'listening');
const port = server.address().port;
const host = `http://127.0.0.1:${port}`;
const headers = { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN, 'Content-Type': 'application/json' };
async function request(path, method = 'GET', data) {
  return fetch(host + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(20000) });
}
const statePath = `/api/research/${sessionId}`;
const state = () => request(statePath).then(res => res.json());
const begin = id => request('/api/group-chat', 'POST', {
  sessionId: id, message: '研究站点气象观测在低温预警中的应用。', agentIds: ['codex'], orchestration: 'research',
});
const browser = await chromium.launch({ executablePath: resolveChromePath() });
let exitCode = 0;
try {
  const page = await (await browser.newContext({ extraHTTPHeaders: headers })).newPage();
  await page.addInitScript(() => {
    window.attentionTest = { focused: true, notifications: 0 };
    document.hasFocus = () => window.attentionTest.focused;
    window.clab = {
      setTheme() {},
      notifyAttention() { window.attentionTest.notifications += 1; },
    };
  });
  page.on('pageerror', error => console.error('Browser:', error.message));
  page.setDefaultTimeout(15000);
  await page.goto(`${host}/chat/${sessionId}`);
  await page.getByRole('button', { name: '智能体协作', exact: true }).click();
  const delegate = page.getByRole('checkbox', { name: /长期委托/ });
  assert.equal(await delegate.isChecked(), false);
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/delegation') && response.request().method() === 'POST'),
    delegate.click(),
  ]);
  assert.equal(saved.status(), 200);
  assert.equal((await state()).delegated, true);

  const run = await begin(sessionId);
  assert.equal(run.status, 200);
  assert.match(await run.text(), /"researchCompleted":true/);
  const checkpoint = await state();
  const { task } = checkpoint;
  assert.ok(!checkpoint.active && task.decision && task.status === 'partial');
  assert.deepEqual(calls, ['search', 'review']);
  const pendingRoute = `${statePath}/task/${task.id}`;
  assert.equal((await request(`${pendingRoute}/continue`, 'POST')).status, 409);
  assert.equal((await begin(sessionId)).status, 409);

  // Reinitialize the host queue while there is a persisted decision.
  const queued = await request(`${statePath}/follow-up`, 'POST', { text: '下一项委托', mode: 'queue' });
  assert.equal(queued.status, 201);
  const next = (await queued.json()).items[0];
  await stopResearchQueue();
  startResearchQueue(port, headers['x-clab-token']);
  assert.equal((await state()).task.decision.id, task.decision.id);
  assert.equal((await state()).items[0].status, 'pending');
  assert.equal((await request(`${statePath}/queue/${next.id}`, 'DELETE')).status, 200);

  const navBadge = page.getByRole('button', { name: /需要我.*1/ });
  await navBadge.waitFor();
  assert.equal(await page.evaluate(() => window.attentionTest.notifications), 0);
  await page.reload();
  await navBadge.click();
  const inbox = page.locator('[data-attention-inbox]');
  await inbox.locator('[data-inbox-toggle]').filter({ hasText: question }).click();
  await inbox.locator('[data-inbox-toggle][aria-expanded="true"]').filter({ hasText: question }).waitFor();
  assert.equal(await navBadge.getAttribute('aria-current'), 'page');
  if (process.env.CLAB_ATTENTION_SCREENSHOT) {
    await page.screenshot({ path: process.env.CLAB_ATTENTION_SCREENSHOT, animations: 'disabled' });
  }
  await inbox.getByRole('button', { name: '查看并答复' }).click();
  const form = page.locator(`#research-decision-${task.decision.id}`);
  const submitAnswer = form.getByRole('button', { name: '答复并继续' });
  assert.ok(await submitAnswer.isDisabled());
  const answer = form.getByRole('textbox');
  await answer.fill('只关注山区');
  assert.ok(await submitAnswer.isEnabled());
  await form.getByRole('button', { name: options[1] }).click();
  await form.getByRole('button', { name: options[0] }).click();
  assert.equal(await form.locator('[aria-pressed=true]').count(), 1);
  assert.equal(await answer.inputValue(), '只关注山区');
  assert.deepEqual(calls, ['search', 'review']);
  if (process.env.CLAB_QUESTION_SCREENSHOT) {
    await form.screenshot({ path: process.env.CLAB_QUESTION_SCREENSHOT, animations: 'disabled' });
  }
  const originalSize = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 800 });
  assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth + 1));
  await page.setViewportSize(originalSize);
  await form.getByRole('button', { name: '答复并继续' }).click();
  await page.locator('[data-message-id]').getByText('原始资料提供站点级气象观测数据').waitFor();
  assert.deepEqual(calls, ['search', 'review', 'review with answer', 'write with answer', 'check']);
  const resumed = await state();
  assert.equal(resumed.task.id, task.id);
  const savedTask = db.default.prepare('SELECT progress FROM research_tasks WHERE id=?').get(task.id);
  assert.equal(JSON.parse(savedTask.progress).decisions[0].answer.text, options[0] + '\n只关注山区');
  await form.waitFor({state:'detached'});
  assert.equal(resumed.task.status, 'complete');
  assert.deepEqual(resumed.task.sources, task.sources);
  assert.equal((await request(`${pendingRoute}/decision/${task.decision.id}`, 'POST', { text: '重复答复' })).status, 409);
  // Many days exceed the former top threshold. Keep a duplicate and one
  // outlier to exercise equal totals and the continuous upper range.
  const totals = [0, 1, 25, 26, 52, 99, 99, 250, 1450];
  await page.route('**/api/metrics/activity', route => route.fulfill({ json: {
    days: Array.from({ length: 84 }, (_, i) => ({
      date: new Date(Date.UTC(2026, 9, 5 + i)).toISOString().slice(0, 10),
      userMessages: (totals[i] ?? 0) - (i === 6 ? 47 : 0),
      completedRuns: i === 6 ? 47 : 0, activeSessions: 0,
    })),
  } }));
  await page.getByRole('button', { name: '需要我', exact: true }).click();
  await inbox.getByText('暂时没有需要关注的事项').waitFor();
  const activity = inbox.locator('[data-work-activity]');
  await activity.getByRole('heading', { name: '活动地图' }).waitFor();
  assert.equal(await activity.evaluate(node => node.closest('details') === null), true);
  await activity.locator('[data-activity-date]').first().waitFor();
  assert.equal(await activity.locator('[data-activity-date]').count(), 84);
  const cells = activity.locator('[data-activity-date]');
  await cells.nth(5).click();
  await page.keyboard.press('ArrowDown');
  assert.equal(await cells.nth(6).getAttribute('aria-pressed'), 'true');
  await activity.evaluate((node, presets) => {
    const root = document.documentElement;
    const original = root.getAttribute('data-accent-preset');
    const mode = root.getAttribute('theme-mode');
    const dark = root.classList.contains('dark');
    const days = [...node.querySelectorAll('[data-activity-date]')].slice(0, 9);
    const strengths = days.map(el => parseFloat(getComputedStyle(el).getPropertyValue('--activity-intensity')));
    if (strengths[0] !== 0 || strengths[8] !== 100 || strengths[5] !== strengths[6] ||
        strengths.some((n,i) => i && i !== 6 && !(n > strengths[i-1]))) throw Error('活动强度映射不连续');
    const peaks = new Set();
    const gradients = new Set();
    const ctx = document.createElement('canvas').getContext('2d');
    for (const isDark of [false, true]) {
      root.classList.toggle('dark', isDark);
      root.setAttribute('theme-mode', isDark ? 'dark' : 'light');
      const empty = new Set();
      for (const preset of presets) {
        root.dataset.accentPreset = preset;
        const colors = days.map(el => getComputedStyle(el).backgroundColor);
        if (new Set(colors).size !== 8) throw Error('不同强度没有区分');
        if (preset === 'graphite') {
          ctx.fillStyle = colors[8];
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          if (!(r < g && g < b) || b - r < 30 || b - r > 85 || (r > 128) !== isDark) {
            throw Error('石墨主题的活动强度应使用随明暗模式变化的低饱和蓝灰色');
          }
        }
        empty.add(colors[0]);
        peaks.add(colors[8]);
        const gradient = getComputedStyle(node.querySelector('.work-activity-legend i')).backgroundImage;
        if (!gradient.startsWith('linear-gradient')) throw Error('缺少连续图例');
        gradients.add(gradient);
      }
      if (empty.size !== 1) throw Error('空白日期不应着色');
    }
    root.classList.toggle('dark', dark);
    if (mode === null) root.removeAttribute('theme-mode');
    else root.setAttribute('theme-mode', mode);
    if (original === null) root.removeAttribute('data-accent-preset');
    else root.setAttribute('data-accent-preset', original);
    if (peaks.size !== 2 * presets.length || gradients.size !== peaks.size) throw Error('主题色切换未生效');
  }, ACCENT_PRESETS);
  console.log('PASS continuous activity map and legend across light and dark accent presets');
  await inbox.getByRole('button', { name: '历史', exact: true }).click();
  await activity.waitFor({ state: 'hidden' });
  await inbox.locator('[data-inbox-toggle]').filter({ hasText: question }).click();
  await inbox.getByText(options[0], { exact: false }).waitFor();

  const quickRun = await begin(shortId);
  assert.equal(quickRun.status, 200);
  await quickRun.text();
  const quick = await request(`/api/research/${shortId}`).then(res => res.json());
  assert.ok(!quick.delegated && !quick.task.decision && quick.task.status === 'complete');
  assert.equal((await request('/api/attention').then(res => res.json())).items.length, 1);

  await page.evaluate(() => { window.attentionTest.focused = false; });
  assert.equal((await request(`/api/research/${backgroundId}/delegation`, 'POST', { enabled: true })).status, 200);
  const background = await begin(backgroundId);
  assert.equal(background.status, 200);
  await background.text();
  await page.waitForFunction(() => window.attentionTest.notifications === 1);
  await navBadge.waitFor();
  console.log('PASS delegation → persisted decision → inbox → answer → same task and evidence → history; short task stays quiet; background requests one notification');
} catch (error) {
  console.error(error, calls);
  exitCode = 1;
} finally {
  await browser.close();
  await stopResearchQueue();
  server.closeAllConnections();
  server.close();
  process.exit(exitCode);
}
