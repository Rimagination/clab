/**
 * Browser regression for execution activity embedded in each reply.
 * Run after building the frontend with npm run verify:process-panel-ui.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const dist = resolve(process.env.CLAB_UI_CHECK_DIST || 'dist');
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
const now = new Date().toISOString();
const cwd = 'D:/example/project';
const insidePath = 'D:\\example\\project\\src\\config.ts';
const outsidePath = 'D:/example/project-other/' + 'nested-folder/'.repeat(6) + 'config.ts';
const readOutput = Array.from({ length: 40 }, (_, i) => 'line ' + i).join('\n');
const agent = { id: 'codex', name: 'Codex', kind: 'sdk', icon: 'codex', capabilities: ['chat'], status: { availability: 'ready' } };
const session = { id: 's1', title: '消息内执行记录', agent_id: agent.id, kind: 'direct', model: 'm1', cwd, created_at: now, updated_at: now };
const command = 'node sample.js';
const output = 'Sample command exited with code 1';
const tool = (id, status, details = {}) => ({
  id, type: 'tool', toolId: id, name: 'bash', input: { command: id === 'running-step' ? 'npm test' : command },
  status, startedAt: Date.now() - 2000, ...details,
});
const answer = (id, text) => ({ id, type: 'text', text, state: 'done' });
const messages = [
  { id: 'u1', role: 'user', content: '检查示例脚本', created_at: now },
  { id: 'first', role: 'assistant', content: '第一次检查结束。', created_at: now, blocks: [
    tool('failed-step', 'failed', { output, endedAt: Date.now() - 1000, outputTruncated: true }),
    answer('first-answer', '第一次检查结束。'),
  ] },
  { id: 'u2', role: 'user', content: '再检查一次', created_at: now },
  { id: 'second', role: 'assistant', content: '第二次检查结束。', created_at: now, blocks: [
    tool('missing-step', 'interrupted'),
    answer('second-answer', '第二次检查结束。'),
  ] },
];
const responses = {
  '/api/agents': { agents: [agent] },
  '/api/agents/probe': { agents: [agent] },
  '/api/models': { models: [{ modelId: 'm1', name: 'Sample Model' }] },
  '/api/sessions': { sessions: [session] },
  '/api/sessions/s1': { session, messages },
  '/api/runs/active': { runs: [] },
  '/api/fs/list': { root: cwd, entries: [] },
};

// 同一组事件分别回放为单聊和群聊，以实际排版和独立的交互状态为准。
const peer = { ...agent, id: 'gemini', name: 'Gemini', icon: 'gemini' };
responses['/api/agents'].agents.push(peer);
responses['/api/agents/probe'].agents.push(peer);
for (const kind of ['direct', 'group']) {
  const room = { ...session, kind, id: kind, title: '检查测试结果',
    ...(kind === 'group' ? { agent_id: null, agent_ids: JSON.stringify([agent.id, peer.id]), orchestration: 'relay' } : {}) };
  const end = Date.now();
  const author = kind === 'group' ? peer.id : agent.id;
  const read = kind === 'group'
    ? { name: 'File D:/example/project/src/config.ts', input: { Path: insidePath } }
    : { name: 'Read', input: { file_path: outsidePath } };
  const thinking = { type: 'thinking', state: 'done', id: 'think', startedAt: end - 10200, endedAt: end,
    format: 'summary', text: '已核对测试范围，接下来检查命令输出和未通过的用例。' };
  const rows = [
    { id: 'question', role: 'user', content: '请检查测试结果。' },
    { id: 'solo', role: 'assistant', content: '已确认测试范围。', author_agent_id: agent.id, blocks: [
      thinking, answer('note', '已确认测试范围。'),
    ] },
    { id: 'mixed', role: 'assistant', content: '24 项测试全部通过。', author_agent_id: author, blocks: [
      { ...thinking, id: 'before', text: '检查测试配置。', startedAt: end - 3100, endedAt: end - 2100 },
      tool('read', 'completed', { ...read, output: readOutput, startedAt: end - 2100, endedAt: end - 1900 }),
      tool('test', 'completed', { name: 'exec_command', input: { cmd: 'npm test' }, output: 'Tests  24 passed (24)', startedAt: end - 1900, endedAt: end }),
      answer('report', '24 项测试全部通过。'),
    ] },
  ].map(row => ({ ...row, session_id: room.id, created_at: now }));
  responses['/api/sessions'].sessions.push(room);
  responses['/api/sessions/' + room.id] = { session: room, messages: rows };
}

let startReview, requestApproval, startCommand, showImage, finishRun;
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname === '/api/chat' && req.method === 'POST') {
    for await (const _ of req) { /* Drain the request. */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    const runId = 'live-run';
    let seq = 0;
    const send = frame => res.write('data: ' + JSON.stringify({ ...frame, runId, seq: ++seq }) + '\n\n');
    send({ type: 'run_start', sessionId: session.id, messageId: 'live', agentId: agent.id });
    send({ type: 'block_open', block: { type: 'thinking', id: 'plan', state: 'streaming',
      format: 'summary', text: '检查项目的测试配置', startedAt: Date.now() } });
    startReview = () => {
      send({ type: 'block_close', blockId: 'plan', state: 'done' });
      send({ type: 'block_open', block: tool('review', 'running', {
        input: { description: 'Reviewing UI auth endpoint', command: 'git diff -- src/auth.ts' },
      }) });
    };
    requestApproval = () => {
      send({ type: 'block_close', blockId: 'review', state: 'done' });
      send({ type: 'block_open', block: tool('approval', 'running', { name: 'RequestPermission' }) });
    };
    startCommand = () => {
      send({ type: 'block_close', blockId: 'approval', state: 'done' });
      send({ type: 'block_open', block: tool('running-step', 'running') });
    };
    showImage = () => send({ type: 'block_open', block: {
      id: 'preview', type: 'artifact', name: '预览', mediaType: 'image/png',
      data: { encoding: 'base64', content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
    } });
    finishRun = () => {
      send({ type: 'block_patch', blockId: 'running-step', patch: { output: 'All checks passed' } });
      send({ type: 'block_close', blockId: 'running-step', state: 'done' });
      send({ type: 'block_open', block: answer('live-answer', '示例测试通过。') });
      send({ type: 'run_end', status: 'ok', durationMs: 2800 });
      res.end();
    };
    return;
  }
  if (pathname.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(responses[pathname] ?? {}));
    return;
  }
  const filename = pathname.startsWith('/assets/') ? join(dist, pathname) : join(dist, 'index.html');
  try {
    const contents = await readFile(filename);
    res.writeHead(200, { 'Content-Type': mime[extname(filename)] ?? 'application/octet-stream' });
    res.end(contents);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/chat/s1';
const browser = await chromium.launch({ executablePath: resolveChromePath() });
const detached = '[data-process-panel], [data-panel-mode-menu], [data-turn-chips]';
const workspace = '[data-tc-column="workspace"]';
const errors = [];

async function open(width, mode, id = 's1') {
  const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: id === 's1' ? 1 : 2 });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(mode => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
    window.__CLAB_PREFS__ = { interfaceLanguage: 'zh', workspaceOpen: false, processPanel: { mode, x: 100, y: 100 } };
  }, mode);
  await page.goto(url.replace('/chat/s1', '/chat/' + id));
  await page.locator((id === 's1' ? '#msg-second' : '#msg-mixed') + ' [data-flow-summary]').waitFor();
  return page;
}

try {
  const layouts = [];
  for (const kind of ['direct', 'group']) {
    const page = await open(1350, 'right', kind);
    const solo = page.locator('#msg-solo [data-flow]');
    const mixed = page.locator('#msg-mixed [data-flow]');
    const header = solo.locator('[data-flow-summary]');
    const summary = mixed.locator('[data-flow-summary]');
    if (kind === 'group') {
      assert.equal(await page.locator('#msg-solo [data-msg-agent]').getAttribute('data-msg-agent'), agent.id);
      assert.equal(await page.locator('#msg-mixed [data-msg-agent]').getAttribute('data-msg-agent'), peer.id);
    }
    assert.equal(await page.locator('[data-flow-think-note], [data-flow-steps]').count(), 0);
    await header.click();
    await solo.getByText('已核对测试范围', { exact: false }).first().waitFor();
    assert.equal(await solo.locator('button[aria-expanded]').count(), 1);
    assert.equal(await solo.locator('.pf-meta').innerText(), '10.2s');
    assert.equal(await summary.getAttribute('aria-expanded'), 'false');
    assert.match(await summary.innerText(), /3 步/);
    await summary.press('Space');
    assert.equal(await mixed.locator('[data-flow-row]').count(), 3);
    assert.equal(await mixed.locator('[data-flow-detail], [data-flow-think-note]').count(), 0);
    const test = mixed.locator('[data-flow-row="test"]');
    assert.match(await summary.innerText(), /读完 1 个文件，运行了 1 条命令/);
    const readRow = mixed.locator('[data-flow-row="read"]');
    assert.equal(await readRow.locator('.pf-verb').innerText(), '已读取');
    assert.equal(await readRow.locator('.pf-target').innerText(), 'config.ts');
    assert.equal(await readRow.locator('.lucide-file-text').count(), 1);
    await test.getByRole('button').click();
    assert.equal(await test.locator('.pf-verb').innerText(), '执行');
    assert.equal(await test.locator('.lucide-square-terminal').count(), 1);
    assert.equal(await test.locator('[data-flow-command]').innerText(), 'npm test');
    assert.equal(await test.locator('[data-flow-output]').innerText(), 'Tests  24 passed (24)');
    assert.equal(await test.locator('[data-flow-result]').innerText(), '成功');
    assert.equal(await mixed.locator('[data-flow-row="read"] button').getAttribute('aria-expanded'), 'false');
    assert.equal(await solo.locator('[data-flow-think-note]').isVisible(), true);
    await page.locator('[data-flow]').evaluateAll(flows =>
      Promise.all(flows.flatMap(flow => flow.getAnimations({ subtree: true })
        .filter(animation => animation.transitionProperty === 'transform').map(animation => animation.finished))));
    const layout = await page.evaluate(() => {
      const size = selector => getComputedStyle(document.querySelector(selector)).fontSize;
      const widths = selector => document.querySelector(selector).getBoundingClientRect().width;
      return [size('#msg-solo .pf-steps-bar'), size('#msg-mixed .pf-step-head'), size('.pf-think-note'),
        size('[data-flow-command]'), widths('.pf-activity-icon'), widths('.pf-ico'), widths('.pf-chev'),
        getComputedStyle(document.querySelector('.pf-steps')).rowGap];
    });
    assert.deepEqual(layout, ['14px', '14px', '13px', '12px', 16, 16, 14, '4px']);
    layouts.push(layout);
    for (const dark of [false, true]) {
      await page.evaluate(d => document.documentElement.classList.toggle('dark', d), dark);
      const panel = test.locator('[data-flow-detail]');
      assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      if (process.env.CLAB_ACTIVITY_SHOTS) {
        await page.mouse.move(1, 1);
        for (const [name, locator] of [['thinking', solo], ['tools', mixed]]) {
          await locator.screenshot({ animations: 'disabled', path: join(process.env.CLAB_ACTIVITY_SHOTS,
            kind + '-' + name + (dark ? '-dark' : '') + '.png') });
        }
      }
    }
    await page.setViewportSize({ width: 480, height: 740 });
    const copy = async (row, name, value) => {
      await row.getByRole('button', { name, exact: true }).click();
      assert.equal(await page.evaluate(() => window.copied), value);
    };
    await copy(test, '复制命令', 'npm test');
    await copy(test, '复制输出', 'Tests  24 passed (24)');
    await readRow.locator('.pf-step-head').click();
    const path = readRow.locator('[data-flow-path]');
    const rawPath = kind === 'group' ? insidePath : outsidePath;
    assert.equal(await path.textContent(), kind === 'group' ? 'src/config.ts' : outsidePath);
    assert.equal(await readRow.locator('.pf-tool-body').evaluate(el => el.scrollHeight > el.clientHeight), true);
    await copy(readRow, '复制文件路径', rawPath);
    await copy(readRow, '复制输出', readOutput);
    await path.press('Enter');
    assert.equal(await path.textContent(), rawPath);
    assert.equal(await path.getAttribute('aria-expanded'), 'true');
    assert.equal(await test.locator('[data-flow-result]').isVisible(), true);
    assert.equal(await mixed.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await path.press('Space');
    assert.equal(await path.getAttribute('aria-expanded'), 'false');
    assert.equal(await mixed.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await summary.click();
    assert.equal(await mixed.locator('[data-flow-detail]').count(), 0);
    await mixed.getByText('24 项测试全部通过。', { exact: true }).first().waitFor();
    await summary.click();
    assert.equal(await test.locator('[data-flow-result]').isVisible(), true);
    await page.close();
    console.log('PASS ' + kind + ' disclosure, tool output, dark mode, narrow width and typography', layout);
  }
  assert.deepEqual(layouts[0], layouts[1]);
  for (const [width, mode] of [[1400, 'right'], [1400, 'floating'], [900, 'minimized'], [900, 'top']]) {
    const page = await open(width, mode);
    const first = page.locator('#msg-first');
    const second = page.locator('#msg-second');
    const summary = first.locator('[data-flow-summary]');
    const otherSummary = second.locator('[data-flow-summary]');
    assert.equal(await page.locator(detached).count(), 0);
    assert.equal(await page.locator('[data-bg-tasks]').count(), 0);
    assert.equal(await summary.getAttribute('aria-expanded'), 'false');
    assert.match(await summary.innerText(), /失败/);
    assert.match(await otherSummary.innerText(), /结果未回传/);
    await first.locator('[data-flow-answer]').getByText('第一次检查结束。', { exact: true }).waitFor();

    await summary.press('Enter');
    const step = first.locator('[data-flow-row="failed-step"] button');
    await step.press('Space');
    assert.equal(await first.locator('[data-flow-command]').innerText(), command);
    assert.equal(await first.locator('[data-flow-output]').innerText(), output);
    assert.equal(await first.locator('[data-flow-result]').innerText(), '失败');
    assert.equal(await first.locator('[data-flow-detail] h4').innerText(), 'Shell');
    assert.equal(await first.locator('[data-flow-result] svg').count(), 0);
    assert.equal(await second.locator('[data-flow-row]').count(), 0);
    assert.equal(await first.locator('[data-flow-row-state="error"]').count(), 1);

    await page.locator('[data-workspace-toggle="expand"]').click();
    await page.locator(workspace + ' [data-detail-empty-state]').waitFor();
    await page.locator('[data-workspace-toggle="collapse"]').click();
    await page.locator(workspace).waitFor({ state: 'detached' });
    assert.equal(await first.locator('[data-flow-output]').innerText(), output);
    assert.equal(await page.locator(detached).count(), 0);

    await summary.click();
    assert.equal(await first.locator('[data-flow-detail]').count(), 0);
    await page.close();
    console.log('PASS historical replies and workspace with legacy ' + mode + ' setting, ' + width + 'px');
  }

  const page = await open(1400, 'right');
  const composer = page.locator('t-chat-sender textarea').last();
  await composer.fill('运行一次示例测试');
  await composer.press('Enter');
  const live = page.locator('[data-flow-state="running"]');
  const liveSummary = live.locator('[data-flow-summary]');
  const liveStep = live.locator('[data-flow-row="running-step"]');
  await liveSummary.getByText('正在思考').waitFor();
  const phaseText = liveSummary.locator('.tc-phase-text');
  assert.match(await phaseText.evaluate(el => getComputedStyle(el).animationName), /tc-phase-enter/);
  const initialPhase = await phaseText.elementHandle();
  await page.waitForTimeout(1100);
  assert.ok(await initialPhase.evaluate(el => el.isConnected), 'Timer updates must not restart the phase animation');
  assert.equal(await liveSummary.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('[data-stream-status]').count(), 1);
  assert.equal(await live.locator('[data-flow-steps]').count(), 0);
  await liveSummary.press('Enter');
  const thought = live.locator('[data-flow-think-note]');
  await thought.getByText('检查项目的测试配置').waitFor();
  assert.equal(await live.locator('button[aria-expanded]').count(), 1);
  assert.equal(await live.locator('[data-flow-think-badge]').innerText(), '摘要');
  startReview();
  await liveSummary.getByText('Reviewing UI auth endpoint').waitFor();
  assert.ok(await initialPhase.evaluate(el => !el.isConnected), 'A different stage rolls in fresh text');
  assert.equal(await liveSummary.getAttribute('aria-expanded'), 'true');
  assert.equal(await thought.isVisible(), true);
  assert.equal(await live.locator('[data-flow-row="review"] [data-flow-detail]').count(), 0);
  await liveSummary.click();
  assert.equal(await liveSummary.getAttribute('aria-expanded'), 'false');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await phaseText.evaluate(el => getComputedStyle(el).animationName), 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  requestApproval();
  await liveSummary.getByText('等待确认').waitFor();
  assert.equal(await phaseText.evaluate(el => getComputedStyle(el).animationName), 'none');
  await liveSummary.press('Enter');
  startCommand();
  await liveSummary.getByText('正在执行 npm test').waitFor();
  assert.match(await phaseText.evaluate(el => getComputedStyle(el).animationName), /tc-phase-enter/);
  assert.equal(await liveSummary.getAttribute('aria-expanded'), 'true');
  await liveStep.waitFor();
  assert.match(await liveStep.innerText(), /执行中/);
  await liveSummary.click();
  assert.match(await liveSummary.innerText(), /正在执行 npm test/);
  assert.equal(await liveStep.count(), 0);
  await liveSummary.press('Space');
  await liveStep.getByRole('button').press('Enter');
  assert.equal(await liveStep.locator('[data-flow-command]').innerText(), 'npm test');
  await liveStep.getByText('输出中', { exact: true }).waitFor();
  showImage();
  await live.locator('[data-answer-image] img').waitFor();
  assert.equal(await liveSummary.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('[data-stream-status]').count(), 1);
  assert.equal(await liveStep.locator('[data-flow-command]').innerText(), 'npm test');
  await liveSummary.click();
  assert.equal(await live.locator('[data-flow-steps]').count(), 0);
  assert.equal(await live.locator('[data-answer-image] img').isVisible(), true);
  await liveSummary.click();
  assert.equal(await page.locator(detached).count(), 0);
  finishRun();
  const reply = page.locator('[data-flow]').filter({ hasText: '示例测试通过。' });
  await reply.locator('[data-flow-output]').waitFor();
  assert.equal(await reply.locator('[data-phase-moving]').count(), 0);
  assert.equal(await reply.locator('[data-flow-output]').innerText(), 'All checks passed');
  assert.equal(await reply.locator('[data-flow-result]').innerText(), '成功');
  assert.equal(await reply.locator('[data-flow-result] svg').count(), 1);
  assert.equal(await reply.locator('[data-answer-image] img').count(), 1);
  assert.equal(await reply.locator('[data-flow-clock]').count(), 1);
  assert.equal(await reply.locator('[data-flow-row-state="running"]').count(), 0);
  assert.equal(await page.locator('[data-stream-status]').count(), 0);
  assert.equal(await page.locator(detached).count(), 0);
  await page.close();
  assert.deepEqual(errors, []);
  console.log('PASS live steps, inline output, completion, and manually opened detail');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
