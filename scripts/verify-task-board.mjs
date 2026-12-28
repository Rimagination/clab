import { reportPdf } from './lib/report-pdf.mjs';
// Disposable production server, actual file and SQLite writes, controlled agent stream.
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { pickEnum } from './lib/enum-select.mjs';

if (process.argv.includes('--host') && process.send) {
  const { startServer } = await import('../server/index.ts');
  const { registry } = await import('../server/agents/registry.ts');
  const { mobileReview } = await import('../server/mobile-review.ts');
  const get = registry.get.bind(registry);
  registry.get = id => {
    const agent = get(id);
    return agent && { ...agent, status: { ...agent.status, installed: true, availability: 'ready' } };
  };
  registry.list = () => [registry.get('codex'), registry.get('claude')];
  registry.prewarm = registry.ensureProbedInBackground = () => {};
  registry.probeAll = async () => [];
  registry.needsProbe = () => false;
  const gates = new Map();
  process.on('message', message => {
    if (message.release) gates.get(message.release)?.();
    if (message.mobile) process.send({ plan: mobileReview.resolve(message.mobile) });
  });
  registry.stream = async function* (id, ctx) {
    assert.ok(ctx.cwd.startsWith(process.env.CLAB_DATA_DIR));
    const name = /项目任务：(\w+)/.exec(ctx.prompt)?.[1];
    process.send({ call: name, cwd: ctx.cwd, id, prompt: ctx.prompt });
    if (['Hold', 'Interrupt'].includes(name)) await new Promise(resolve => gates.set(name, resolve));
    if (name === 'Retry' && !(await stat(join(ctx.cwd, 'attempt.txt')).catch(() => null))) {
      await writeFile(join(ctx.cwd, 'attempt.txt'), 'keep');
      yield { type: 'text', content: 'Needs retry\nCLAB_TASK_RESULT: blocked' };
    } else {
      const revision = ctx.prompt.includes('更正到第二行金额');
      const value = revision ? 32 : 12;
      await writeFile(join(ctx.cwd, 'report.html'), `<b>${value}</b>`);
      await writeFile(join(ctx.cwd, 'report.pdf'), reportPdf('Amount ' + value));
      yield { type: 'tool', id: 'fixture', name: 'Bash', input: { command: 'check input.csv' }, source: 'structured_cli' };
      yield { type: 'tool_result', toolId: 'fixture', content: 'two rows' };
      yield { type: 'text', content: `金额 ${value} [来源:input.csv#L${revision ? 3 : 2}]\n[来源:../outside.txt#L1]\nCLAB_TASK_RESULT: done` };
    }
    yield { type: 'done' };
  };
  const server = startServer();
  if (!server.listening) await once(server, 'listening');
  process.send({ port: server.address().port });
} else {
  const root = await mkdtemp(join(tmpdir(), 'clab-task-board-'));
  const token = randomUUID();
  const calls = [];
  let host, browser, local, page, plan;
  const headers = { 'x-clab-token': token };
  const start = async () => {
    host = fork(new URL(import.meta.url), ['--host'], { windowsHide: true, env: {
      ...process.env, CLAB_HOST: '127.0.0.1', PORT: '0', CLAB_DATA_DIR: root, CLAB_EXT_HOME: join(root, 'home'),
      CLAB_AUTO_REFLECT: '0', CLAB_LOCAL_TOKEN: token, CLAB_RELAY_ORIGIN: '', CLAB_RELAY_TOKEN: '',
    } });
    host.on('message', m => {
      if (m.call) calls.push(m);
      if ('plan' in m) plan = m.plan;
      if (m.port) local = 'http://127.0.0.1:' + m.port;
    });
    await until(() => local, 'server ready');
  };
  const stop = async () => {
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const done = once(host, 'exit');
    host.kill();
    await done;
    local = undefined;
  };
  const until = async (fn, context) => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const result = await fn();
      if (result) return result;
      if (host?.exitCode != null) throw Error('server exited ' + host.exitCode);
      await wait(65);
    }
    throw Error('timeout: ' + context);
  };
  const request = async (url, body, expected, method = body ? 'POST' : 'GET') => {
    const r = await fetch(local + url, { method, headers: { ...headers, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const data = r.status === 204 ? {} : await r.json();
    assert.ok(expected ? r.status === expected : r.ok, `${url} ${r.status} ${JSON.stringify(data).slice(0, 500)}`);
    return data;
  };
  const board = '/api/task-board';
  const task = id => '/api/tasks/' + id;
  const queue = (id, run, action, code = 204) => request(`${board}/${id}/queue/${run}`, { action }, code);
  const run = (id, body = {}, expected = 202) => request(task(id) + '/run', { agentId: 'codex', ...body }, expected);
  const latest = async id => (await request(board + '/' + id)).runs[0];
  const version = (id, run) => `${board}/${id}/versions/${run}`;
  const done = async (id, status = 'review') => until(async () => {
    const row = await latest(id);
    if (row?.status === status) return row;
    if (row?.status === 'failed') throw Error(JSON.stringify(row));
  }, id + ' ' + status);
  try {
    const source = join(root, 'fixture');
    await mkdir(source);
    await mkdir(join(root, 'home'));
    await writeFile(join(source, 'input.csv'), 'id,amount\n001,12\n002,32\n');
    const git = (...args) => execFileSync('git', args, { cwd: source, windowsHide: true });
    git('init', '-q');
    git('add', 'input.csv');
    git('-c', 'user.name=Clab fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'inputs');
    await start();
    const { project } = await request('/api/projects', { cwd: source, name: '合同复核' });
    const create = async title => (await request(`/api/projects/${project.id}/tasks`, { title })).task.id;
    const limit = n => request(board + '/limit', { limit: n }, n === 0 ? 400 : 200, 'PUT');
    await limit(0);
    await limit(1);
    const untracked = join(source, 'untracked');
    await mkdir(untracked);
    await writeFile(join(untracked, 'local.csv'), '001,12');
    const nested = await request('/api/projects', { cwd: untracked });
    const empty = await request('/api/projects/' + nested.project.id + '/tasks', { title: 'Missing' });
    await run(empty.task.id);
    assert.match((await done(empty.task.id, 'failed')).error, /不包含这个项目目录/);
    assert.equal(calls.length, 0);
    const a = await create('Hold'), b = await create('Report'), c = await create('Retry'), d = await create('Cancel');
    await run(a, { expectedRunId: null });
    await until(() => calls.length === 1, 'first job');
    await run(b);
    await run(c, { note: '请保留未完成文件' });
    await run(d);
    const initial = await request(board);
    assert.deepEqual([b, c, d].map(id => initial.tasks.find(t => t.id === id).position), [1, 2, 3]);
    await run(b, {}, 409);
    await request(task(b), { title: 'forbidden' }, 409, 'PATCH');
    await request(task(b), undefined, 409, 'DELETE');
    await queue(d, (await latest(d)).id, 'cancel');
    assert.equal(await latest(d), undefined);
    const paused = (await latest(c)).id;
    await queue(c, paused, 'pause');
    assert.equal(calls.length, 1);
    host.send({ release: 'Hold' });
    const first = await done(a);
    const report = await done(b);
    assert.notEqual(first.workspace, report.workspace);
    assert.deepEqual(calls.map(c => c.call), ['Hold', 'Report']);
    await queue(c, paused, 'resume');
    const failed = await done(c, 'failed');
    assert.match(failed.error, /受阻/);
    await run(c, { expectedRunId: failed.id, agentId: 'claude' });
    const retry = await done(c);
    assert.equal(retry.sessionId, failed.sessionId);
    assert.equal(retry.workspace, failed.workspace);
    assert.equal(retry.note, '请保留未完成文件');
    assert.equal(await readFile(join(retry.workspace, 'attempt.txt'), 'utf8'), 'keep');
    assert.equal(calls.at(-1).id, 'claude');
    await request(task(a) + '/runs/' + first.id + '/accept', {});
    await run(a, { expectedRunId: first.id, note: '过期退回' }, 409);
    await run(b, { expectedRunId: report.id }, 400);
    const v1 = await request(version(b, report.id));
    assert.equal(v1.sources[0].excerpt, '001,12');
    assert.equal(v1.sources[1].excerpt, null);
    assert.equal(v1.tools[0].output, 'two rows');
    assert.equal(v1.tools[0].command, 'check input.csv');
    const pdf = v => v.delivery.changes.find(c => c.path === 'report.pdf');
    const pdfData = async (id, versionId, file) => Buffer.from((await request(version(id, versionId) + '/files/' + file)).data, 'base64').toString();
    assert.match(await pdfData(b, report.id, pdf(v1).fileId), /Amount 12/);
    await request(version(c, report.id), undefined, 404);
    await request(version(c, retry.id) + '/files/' + pdf(v1).fileId, undefined, 404);
    host.send({ mobile: { action: 'project-task-continue', taskId: b, runId: report.id, note: '更正到第二行金额' } });
    await until(() => plan, 'mobile return action');
    await request(plan.path, plan.body, 202);
    await request(plan.path, plan.body, 409);
    await request(task(b) + '/runs/' + report.id + '/accept', {}, 409);
    const revised = await done(b);
    assert.equal(revised.sessionId, report.sessionId);
    assert.equal(revised.note, plan.body.note);
    const v2 = await request(version(b, revised.id));
    assert.equal(v2.delivery.previousRunId, report.id);
    assert.match(v2.delivery.changes.find(c => c.path === 'report.html').diff, /- <b>12<\/b>\n\+ <b>32<\/b>/);
    assert.equal(v2.sources[0].excerpt, '002,32');
    assert.match(await pdfData(b, revised.id, pdf(v2).fileId), /Amount 32/);
    assert.match(await pdfData(b, report.id, pdf(v1).fileId), /Amount 12/);
    await limit(2);
    const active = await create('Interrupt');
    await run(active);
    await until(() => calls.some(c => c.call === 'Interrupt'), 'interrupted job');
    const together = await create('Parallel');
    await run(together);
    await done(together);
    await limit(1);
    assert.equal((await latest(active)).status, 'running');
    await run(d);
    const waiting = await latest(d);
    const artifact = join(first.workspace, 'report.html');
    const before = await stat(artifact);
    const count = calls.length;
    await stop();
    const time = Date.now();
    await start();
    assert.equal((await request(board)).limit, 1);
    assert.equal((await latest(a)).status, 'accepted');
    assert.equal((await latest(b)).status, 'review');
    assert.match((await latest(active)).error, /重启/);
    assert.match((await latest(d)).hold, /重启/);
    assert.equal(calls.length, count);
    assert.equal((await stat(artifact)).mtimeMs, before.mtimeMs);
    console.log('restart ms:', Date.now() - time, 'automatic repeated calls:', calls.length - count);
    await queue(d, waiting.id, 'resume');
    await done(d);
    assert.equal(calls.length, count + 1);
    if (process.argv.includes('--ui')) {
      browser = await chromium.launch({ executablePath: resolveChromePath() });
      page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1240, height: 800 }, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(11000);
      await page.goto(local);
      await page.locator('[data-conversation-add]').click();
      await page.locator('[data-open-task-board]').click();
      const panel = page.locator('[data-task-board]:visible').first();
      const press = name => panel.getByRole('button', { name, exact: true }).click();
      await panel.getByRole('button', { name: /^待验收/ }).click();
      await panel.locator(`[data-task-row="${b}"]`).click();
      await panel.getByText('更正到第二行金额', { exact: true }).waitFor();
      await panel.getByText('<b>32</b>', { exact: true }).first().waitFor();
      await panel.getByText('[来源:input.csv#L3]', { exact: true }).first().click();
      await panel.getByText('002,32', { exact: true }).waitFor();
      await panel.getByRole('button', { name: /report.pdf/ }).click();
      const pdfCanvas = panel.locator('canvas[aria-label="report.pdf"]');
      await pdfCanvas.waitFor();
      assert.ok(await pdfCanvas.evaluate(c => c.width > 100 && c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v,i) => i % 4 === 0 && v < 128)));
      await panel.getByRole('button', { name: /第 1 轮原件/ }).click();
      await panel.getByText('<b>12</b>', { exact: true }).first().waitFor();
      assert.equal(await panel.getByText('确认验收', { exact: true }).count(), 0);
      await press('回到最新一轮');
      const feedback = panel.getByLabel('修改意见');
      await feedback.fill('请保留这条草稿');
      await press('新任务');
      await press('取消');
      await panel.locator(`[data-task-row="${b}"]`).click();
      assert.equal(await feedback.inputValue(), '请保留这条草稿');
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
      await page.locator('[data-conversation-add]').click();
      await page.locator('[data-open-task-board]').click();
      await panel.locator(`[data-task-row="${b}"]`).click();
      assert.equal(await feedback.inputValue(), '请保留这条草稿');
      await page.context().setOffline(true);
      await press('刷新任务');
      await panel.getByText(/连接已断开/).waitFor();
      await page.context().setOffline(false);
      await panel.getByText(/连接已断开/).waitFor({ state: 'hidden' });
      assert.equal(await feedback.inputValue(), '请保留这条草稿');
      assert.equal(calls.length, count + 1);
      await feedback.fill('');
      await panel.getByText(/执行记录读取失败|无法读取本轮快照/).first().waitFor({ state: 'hidden' });
      assert.equal(await panel.locator('[role=alert]').count(), 0);
      await panel.locator('main').evaluate(el => { el.scrollTop = 0; });
      if (process.env.CLAB_BOARD_CAPTURE) await page.screenshot({ path: process.env.CLAB_BOARD_CAPTURE });
      await press('确认验收');
      await done(b, 'accepted');
      await press('新任务');
      await pickEnum(panel.getByRole('combobox', { name: '所属项目' }), project.id);
      await panel.getByLabel('任务内容').fill('Browser');
      await press('保存待办');
      await press('开始执行');
      await until(() => calls.some(c => c.call === 'Browser'), 'browser job');
      await panel.getByText('确认验收', { exact: true }).waitFor();
      await page.setViewportSize({ width: 410, height: 740 });
      await press('返回列表');
      await panel.locator(`[data-task-row="${b}"]`).click();
      await panel.getByText('更正到第二行金额', { exact: true }).waitFor();
      const overflow = await panel.locator('main').evaluate(node => {
        if (node.scrollWidth <= node.clientWidth + 1) return [];
        return [node.scrollWidth - node.clientWidth, ...Array.from(node.querySelectorAll('*')).filter(el =>
          el.getBoundingClientRect().right > node.getBoundingClientRect().right + 1).slice(0, 5).map(el => el.className)];
      });
      assert.deepEqual(overflow, []);
      assert.deepEqual(errors, []);
    }
    console.log('PASS project board, FIFO, pauses, stale operations, retry, mobile return, versions, source rows, process restart' +
      (browser ? ', browser controls, offline draft, compact view' : ''));
  } catch (e) {
    if (page) console.error(await page.locator('body').innerText().then(text => text.slice(-1050)).catch(() => ''));
    throw e;
  } finally { await browser?.close(); await stop(); }
}
