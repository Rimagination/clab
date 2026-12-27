// Run against the built UI and an isolated instance of the real host.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, local, headers, close } = await collaborationHost();
const { registry } = await import('../server/agents/registry.ts');
const id = 'long-running-qa';
const now = new Date().toISOString();
const calls = [];
registry.stream = async function* (agent) {
  calls.push(agent);
  yield { type: 'text', content: 'Reply by ' + agent };
  yield { type: 'done', tokens: 11, cost: 0.005 };
};
db.createSession({ id, title: 'Runtime test', kind: 'group', model: '', agent_id: null,
  agent_ids: JSON.stringify(['codex','gemini']), orchestration: 'leader', created_at: now, updated_at: now });
const browser = await chromium.launch({ executablePath: resolveChromePath() });
try {
  const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 412, height: 780 } });
  page.setDefaultTimeout(14000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', route => (route.request().url().startsWith(local + '/') ?
    route.continue() : route.abort()));
  await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route =>
    route.fulfill({ json: { models: [], defaultModel: null } }));
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const panel = page.getByRole('dialog', { name: '智能体协作' });
  const open = async () => {
    await page.goto(local + '/chat/' + id);
    await button(page,'智能体协作').click();
    await panel.waitFor();
    await button(panel,'高级设置').click();
  };
  const limits = panel.getByText('运行预算与调度', { exact: true });
  const memory = panel.locator('[data-team-memory]');
  const cap = panel.locator('input[name="calls"]');
  const save = async n => {
    await cap.fill(n);
    const updated = page.waitForResponse(r => r.url().endsWith('/api/team-limits/' + id) && r.request().method() === 'PUT');
    await button(panel, '保存预算').click();
    assert.equal((await updated).status(), 200);
    await panel.getByText(/已保存，下次/).waitFor();
  };
  const workflow = page.locator('.workflow-dialog');
  const editor = async () => {
    await panel.locator('[data-chat-workflow]').click();
    await workflow.waitFor();
  };
  const execute = async element => {
    const submitted = page.waitForResponse(r => r.url().endsWith('/api/workflow/run'));
    await element.click();
    const response = await submitted;
    const result = await response.text();
    assert.equal(response.status(), 200, result.slice(-500));
    return result;
  };
  await open();
  await limits.click();
  await panel.locator('input[name="concurrency"]').fill('2');
  assert.ok(await cap.evaluate(e => getComputedStyle(e.closest('fieldset')).borderLeftWidth === '0px'));
  assert.ok(!await panel.locator('input[name="reserveUsd"]').isVisible());
  await panel.locator('input[name="usd"]').fill('0.1');
  await panel.locator('input[name="reserveUsd"]').fill('0.02');
  await button(panel,'返回协作设置').click();
  await button(panel,'高级设置').click();
  assert.equal(await panel.locator('input[name="reserveUsd"]').inputValue(),'0.02');
  await save('1');
  assert.ok(await panel.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
  await limits.click();
  await memory.locator('summary').first().click();
  await button(memory, '新增记忆').click();
  await memory.getByRole('textbox').fill('测量数据须记录单位');
  await button(memory, '保存').click();
  await memory.getByText('测量数据须记录单位', { exact: true }).waitFor();
  await editor();
  await workflow.locator('textarea').fill("export default async function run(ctx) { await ctx.assign('codex','part one'); return await ctx.assign('gemini','part two') }");
  const first = await execute(workflow.locator('button[type=submit]'));
  assert.match(first, /调用次数预算已用完/);
  assert.deepEqual(calls, ['codex']);
  console.log('PASS narrow viewport, persistent memory, per-group budget enforced during script execution');

  await page.setViewportSize({ width: 1180, height: 820 });
  await open();
  await memory.locator('summary').first().click();
  await memory.getByText('测量数据须记录单位', { exact: true }).waitFor();
  await limits.click();
  assert.equal(await cap.inputValue(), '1');
  await panel.locator('dl > div').filter({hasText:/预计每轮.*0.005.*11 Token/}).waitFor();
  await save('3');
  await editor();
  await button(workflow,'运行记录').click();
  await workflow.locator('.workflow-run-row').filter({ hasText: '已完成步骤 1 / 2' }).click();
  const resume = button(workflow,'从断点继续');
  assert.ok(await resume.isDisabled());
  await workflow.getByRole('checkbox').check();
  const second = await execute(resume);
  assert.match(second, /工作流完成/, second.slice(-500));
  assert.deepEqual(calls, ['codex','gemini']);
  assert.equal(db.default.prepare('SELECT count(DISTINCT round_id) AS count FROM turn_usage WHERE session_id=?').get(id).count, 1);
  assert.deepEqual(errors, []);
  console.log('PASS desktop reload, forecast, checkpoint confirmation, exactly one call per completed step, shared round ledger');
} finally {
  await browser.close();
  await close();
}
