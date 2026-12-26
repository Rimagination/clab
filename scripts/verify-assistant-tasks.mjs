// node --import tsx scripts/verify-assistant-tasks.mjs [--ui]
// 独立数据目录，真实 HTTP、任务执行、存储、暂停与切换。仅替换模型和探测。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.ts';
import { CLAB_CONTROL_BASE_PATH, CLAB_CALLER_SESSION_HEADER, CLAB_CONTROL_TOKEN_HEADER, CLAB_CONTROL_TOKEN_ENV } from '../shared/assistant-control.ts';
import { CLAB_LOCAL_TOKEN_ENV, CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';

const root = await mkdtemp(join(tmpdir(), 'clab-assistant-tasks-'));
const ui = process.argv.includes('--ui');
process.env.CLAB_DATA_DIR = root;
process.env.CLAB_EXT_HOME = join(root, 'home');
await mkdir(process.env.CLAB_EXT_HOME);
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
process.env.CLAB_AUTO_REFLECT = '0';
if (ui) delete process.env[CLAB_LOCAL_TOKEN_ENV];
else process.env[CLAB_LOCAL_TOKEN_ENV] = 'isolated-ui-test';
const { app } = await import('../server/index.ts');
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { runHub } = await import('../server/run-hub.ts');
const { setDelegationLink } = await import('../server/assistant/session-links.ts');
const control = await import('../server/assistant-control.ts');
const { ensureAssistantSession } = await import('../server/assistant-session.ts');
const agents = registry.list().filter(a => ['codex', 'antigravity'].includes(a.id))
  .map(a => ({ ...a, status: { ...a.status, availability: 'ready' } }));
const registryGet = registry.get.bind(registry);
registry.list = () => agents;
registry.get = id => agents.find(a => a.id === id) ?? registryGet(id);
registry.prewarm = () => {};
registry.needsProbe = () => false;
registry.probeAll = async () => agents;
registry.ensureProbedInBackground = () => {};
const calls = [];
const hold = new Set();
let fail = false;
registry.stream = async function* (agentId, ctx) {
  calls.push({ agentId, session: ctx.sessionId, prompt: ctx.prompt });
  if (fail) {
    fail = false;
    yield { type: 'error', message: 'fixture failure' };
    return;
  }
  yield { type: 'text', content: '已收到。' };
  if (hold.has(ctx.sessionId) || ctx.prompt.includes('保持运行') && !calls.slice(0, -1).some(c => c.session === ctx.sessionId)) {
    if (!ctx.signal.aborted) await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
    return;
  }
  yield { type: 'done' };
};

const server = app.listen(0, '127.0.0.1');
if (!server.listening) await once(server, 'listening');
control.setAssistantControlHost(server.address().port, '127.0.0.1');
const base = 'http://127.0.0.1:' + server.address().port;
const endpoint = '/api/assistant/tasks';
const local = ui ? {} : { [CLAB_TOKEN_HEADER]: process.env[CLAB_LOCAL_TOKEN_ENV] };
const master = control.clabMcpServerSpec().secretEnv[CLAB_CONTROL_TOKEN_ENV];
const request = async (path, data, expected = 200, headers = local) => {
  const response = await fetch(base + path, {
    headers: { ...headers, 'Content-Type': 'application/json' },
    method: data ? 'POST' : 'GET', body: JSON.stringify(data), signal: AbortSignal.timeout(12000),
  });
  const text = await response.text();
  assert.equal(response.status, expected, path + ' ' + response.status + ' ' + text.slice(0, 800));
  return expected === 200 ? JSON.parse(text) : undefined;
};
const delegate = async (title, message, parent) => {
  const result = await request(CLAB_CONTROL_BASE_PATH + '/sessions', { agentId: 'codex', title, message }, 200,
    parent ? { [CLAB_CALLER_SESSION_HEADER]: parent, [CLAB_CONTROL_TOKEN_HEADER]: control.deriveCallerToken(parent) }
      : { [CLAB_CONTROL_TOKEN_HEADER]: master });
  assert.equal(result.started, !!message, result.error);
  return result.session.id;
};
const task = async (id, state) => {
  let item;
  for (let i = 0; i < 80; i++) {
    item = (await request(endpoint)).tasks.find(t => t.id === id);
    if (item && (!state || item.status === state)) return item;
    await delay(80);
  }
  assert.fail('expected ' + state + ' for ' + id + ', got ' + JSON.stringify(item));
};
const act = (action, entries, extra = {}, status = 200) =>
  request(endpoint, { action, targets: entries.map(({ id, version }) => ({ id, version })), ...extra }, status);
let browser;
let failed = false;
try {
  const rootSession = ensureAssistantSession();
  const other = db.createSession({ ...rootSession, id: 'other', title: '普通会话', agent_id: 'codex' });
  setDelegationLink(other.id, ASSISTANT_SESSION_ID);
  if (!ui) await request(endpoint, undefined, 401, { [CLAB_CONTROL_TOKEN_HEADER]: master });
  assert.deepEqual((await request(endpoint)).tasks, []);
  const p = await delegate('主分支', '保持运行，检查需求');
  const c = await delegate('下级成员', '保持运行，修复错误', p);
  const parent = await task(p, 'running');
  const child = await task(c, 'running');
  assert.equal(parent.parentId, ASSISTANT_SESSION_ID);
  assert.equal(child.parentId, p);
  assert.ok(child.elapsedMs >= 0);
  await act('stop', [parent, { id: other.id }], {}, 403);
  await act('stop', [parent, { ...child, version: 'stale' }], {}, 409);
  assert.equal((await task(p)).status, 'running');
  console.log('✓ 真实父子层级、用时、通信关系隔离、批量预检和版本校验');
  await act('pause', [parent, child]);
  const paused = await Promise.all([task(p, 'paused'), task(c, 'paused')]);
  assert.equal(paused[1].title, '下级成员');
  await act('stop', [parent], {}, 409);
  hold.add(p);
  hold.add(c);
  await act('resume', paused);
  const resumed = await Promise.all([task(p, 'running'), task(c, 'running')]);
  assert.ok(calls.some(call => call.session === c && call.prompt.includes('原任务') && call.prompt.includes('修复错误')));
  await act('supplement', [resumed[1]], { message: '增加断言' });
  assert.equal((await request('/api/sessions/' + c + '/followups')).items[0].message, '增加断言');
  await act('stop', resumed);
  hold.clear();
  await Promise.all([task(p, 'stopped'), task(c, 'stopped')]);
  console.log('✓ 暂停全部、保留上下文继续、运行中补充要求入队、停止全部');
  fail = true;
  const bad = await delegate('失败成员', '执行回归测试');
  const errored = await task(bad, 'failed');
  await act('retry', [errored]);
  const complete = await task(bad, 'finished');
  assert.ok(calls.at(-1).prompt.includes('执行回归测试'));
  await act('retry', [complete], {}, 409);
  await act('reassign', [complete], { agentId: 'unknown' }, 409);
  await act('reassign', [complete], { agentId: 'antigravity' });
  const switched = await task(bad, 'finished');
  assert.equal(switched.agentId, 'antigravity');
  assert.equal(calls.at(-1).agentId, 'antigravity');
  assert.ok(calls.at(-1).prompt.includes('执行回归测试'));
  await act('supplement', [switched], { message: '增加测试报告' });
  await task(bad, 'finished');
  assert.ok(calls.at(-1).prompt.includes('增加测试报告'));
  console.log('✓ 失败重试、禁止错误重试和无效改派、真实转交与补充要求');
  const branch = await delegate('停止分支', '保持运行');
  const leaf = await delegate('停止分支末端', '保持运行', branch);
  const independent = await delegate('另一分支', '保持运行');
  const run = runHub.activeRuns().find(entry => entry.sessionId === branch);
  await request('/api/runs/' + run.runId + '/stop', {});
  await Promise.all([task(branch, 'stopped'), task(leaf, 'stopped')]);
  assert.equal((await task(independent)).status, 'running');
  console.log('✓ 原会话停止联动本轮下级，其他分支继续运行');
  const top = await delegate('暂停上级', '保持运行');
  const bottom = await delegate('暂停下级', '保持运行', top);
  await act('pause', [await task(top, 'running'), await task(bottom, 'running')]);
  const [frozen] = await Promise.all([task(top, 'paused'), task(bottom, 'paused')]);
  assert.equal((await act('stop', [frozen])).accepted, 2);
  await Promise.all([task(top, 'stopped'), task(bottom, 'stopped')]);
  console.log('✓ 停止暂停中的分支会同时清理下级暂停状态');
  if (ui) {
    const { chromium } = await import('playwright-core');
    const { resolveChromePath } = await import('./lib/chrome.mjs');
    browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
    const page = await browser.newPage({ viewport: { width: 1260, height: 800 } });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/agents/*/models', route => route.fulfill({ json: { models: [], selectable: false } }));
    await page.goto(base + '/chat/' + ASSISTANT_SESSION_ID);
    await page.locator('[data-assistant-tree]').getByRole('button', { name: '查看全部' }).click();
    const dialog = page.locator('[data-assistant-tree-dialog]');
    const row = id => dialog.locator('[data-assistant-task="' + id + '"]');
    await row(p).locator('[data-assistant-task="' + c + '"]').waitFor();
    await row(independent).getByRole('button', { name: '暂停', exact: true }).click();
    await row(independent).getByRole('button', { name: '继续', exact: true }).waitFor();
    await row(independent).getByRole('button', { name: '停止', exact: true }).click();
    await dialog.getByRole('button', { name: '确认停止' }).click();
    await row(independent).getByRole('button', { name: '重试', exact: true }).waitFor();
    await row(bad).getByRole('button', { name: '补充要求', exact: true }).click();
    await row(bad).getByRole('textbox').fill('界面补充');
    await row(bad).getByRole('button', { name: '发送', exact: true }).click();
    await row(bad).getByRole('textbox').waitFor({ state: 'hidden' });
    assert.ok(calls.at(-1).prompt.includes('界面补充'));
    await row(c).getByText(child.title, { exact: true }).click();
    await page.waitForURL('**/chat/' + c);
    assert.deepEqual(errors, []);
    console.log('✓ 浏览器层级、暂停、停止确认、补充表单和成员会话跳转');
  } else await act('stop', [await task(independent)]);
} catch (error) {
  failed = true;
  if (browser) console.error((await browser.contexts()[0].pages()[0].locator('body').innerText()).slice(0, 1100));
  console.error(error);
} finally {
  await browser?.close();
  server.close();
  process.exit(failed ? 1 : 0);
}
