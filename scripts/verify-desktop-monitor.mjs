// Run after the web and Electron builds with node --import tsx scripts/verify-desktop-monitor.mjs.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { _electron } from 'playwright-core';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { adaptAnchor, anchorFor, inReservedArea, monitorPosition } from '../electron/monitor-geometry.ts';

// Display fixtures are in DIPs, just like Electron. Include fractional scales,
// negative virtual desktop coordinates and work areas inset on each side.
function verifyMonitorGeometry() {
  const original = { id: 1, workArea: { x: 0, y: 0, width: 1600, height: 900 } };
  const saved = anchorFor({ x: 750, y: 791, width: 96, height: 96 }, original);
  for (const [pixels, scale, x, y] of [[1920, 1, 0, 0], [2560, 1.25, -2048, 0], [1440, 1.5, 0, -1280], [3840, 2, 1920, -225]]) {
    const width = Math.round(pixels / scale);
    const height = y === -1280 ? 1280 : Math.round(width * 9 / 16);
    const bounds = { x, y, width, height };
    for (const edge of ['left', 'right', 'top', 'bottom']) {
      const horizontal = edge === 'top' || edge === 'bottom';
      const area = { x: x + (edge === 'left' ? 44 : 0), y: y + (edge === 'top' ? 44 : 0),
        width: width - (horizontal ? 0 : 44), height: height - (horizontal ? 44 : 0) };
      const display = { id: 2, bounds, workArea: area };
      const start = {
        x: horizontal ? area.x + 220 : edge === 'left' ? area.x + 24 : area.x + area.width - 120,
        y: !horizontal ? area.y + 180 : edge === 'top' ? area.y + 24 : area.y + area.height - 120,
        width: 96, height: 96,
      };
      const p = anchorFor(start, display);
      assert.equal(p.edge, edge);
      for (const size of [{ width: 60, height: 30 }, { width: 68, height: 42 }, { width: 76, height: 64 }]) {
        const pos = monitorPosition(p, area, size, 'tab');
        assert(pos.x >= area.x && pos.x + size.width <= area.x + area.width);
        assert(pos.y >= area.y && pos.y + size.height <= area.y + area.height);
        const gap = { left: pos.x - area.x, right: area.x + area.width - pos.x - size.width,
          top: pos.y - area.y, bottom: area.y + area.height - pos.y - size.height };
        assert.equal(gap[edge], 0);
      }
      const strip = { x: edge === 'left' ? x : edge === 'right' ? x + width - 1 : x + 200,
        y: edge === 'top' ? y : edge === 'bottom' ? y + height - 1 : y + 200 };
      assert(inReservedArea(strip, display));
      assert(!inReservedArea(strip, { ...display, workArea: bounds }));
      assert(!inReservedArea({ x: x - 1, y: y - 1 }, display));
      const moved = adaptAnchor(saved, display);
      assert.equal(moved.edge, 'bottom');
      assert.equal(moved.y, area.y + area.height);
      assert(Math.abs(moved.x - area.x - area.width * saved.x / original.workArea.width) <= 1);
    }
  }
  console.log('PASS display changes, four work-area insets, fractional scaling and variable native minimum sizes');
}
verifyMonitorGeometry();

process.env.CLAB_WEB_DIR = path.resolve(process.env.CLAB_WEB_DIR || 'dist');
const output = path.resolve(process.env.CLAB_FLOAT_SHOTS ? path.join(process.env.CLAB_FLOAT_SHOTS, 'tasks') : 'output/playwright/desktop-monitor');
await mkdir(output, { recursive: true });
const { db, directory, headers, local, close } = await collaborationHost();
const profile = path.join(directory, 'profile');
let electron, feed;
try {
  const { runHub } = await import('../server/run-hub.ts');
  const { recordPendingPermissionMeta, takePendingPermissionMeta } = await import('../server/agents/permissionMeta.ts');
  const now = Date.now();
  const iso = ms => new Date(now - ms).toISOString();
  const create = (id, title, agent) => {
    db.createSession({ id, title, kind: 'direct', agent_id: agent, model: '', created_at: iso(0), updated_at: iso(0) });
    return id;
  };
  const start = (id, sessionId, agentId) => {
    runHub.create(id);
    runHub.publish({ type: 'run_start', runId: id, sessionId, agentId, messageId: id, seq: 1 });
  };
  start('one', create('code', '核对数据清洗脚本', 'codex'), 'codex');
  start('two', create('paper', '整理文献与研究方法', 'claude'), 'claude');
  start('three', 'paper', 'gemini');
  start('four', create('chart', '绘制月度趋势图', 'gemini'), 'gemini');
  runHub.publish({ type: 'block_open', runId: 'two', seq: 2,
    block: { type: 'tool', id: 'lookup', toolId: 'lookup', name: 'fixture-tool', status: 'running', startedAt: now } });
  recordPendingPermissionMeta({ requestId: 'review', agentId: 'codex', sessionId: 'code', at: now - 45000,
    toolName: 'fixture-tool', inputSummary: 'never-present-in-monitor' });
  for (const [id, title, end] of [['done', '导出周报与附件', 65000], ['old', '历史任务', 900000]]) {
    create(id, title, 'codex');
    db.default.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?)').run(id, id, 'codex', 'finished', iso(end + 138000), iso(end));
  }
  const { startTurnUsage, finishTurnUsage } = await import('../server/turn-records.ts');
  const { LiveOutputRate, measuredTps } = await import('../shared/output-speed.ts');
  const meter = new LiveOutputRate();
  meter.append('first', 0);
  assert.equal(meter.read(400), undefined);
  meter.append('abcd', 500);
  meter.append('abcd', 1000);
  assert.equal(meter.read(1000), 2);
  assert.equal(meter.read(4000), undefined);
  assert.equal(measuredTps('ok', 300, undefined), undefined);
  assert.equal(measuredTps('error', 300, 1000), undefined);
  const sample = at => runHub.observeOutput('four', { type: 'text', content: 'a'.repeat(64) }, at);
  for (let i = 4; i >= 0; i--) sample(Date.now() - i * 500);
  feed = setInterval(() => sample(Date.now()), 500);
  for (const runId of ['two', 'three']) {
    for (const offset of [1000, 500, 0]) runHub.observeOutput(runId, { type: 'text', content: 'abcd' }, Date.now() - offset);
  }
  const url = local + '/api/desktop-monitor';
  assert.equal((await fetch(url)).status, 401);
  const data = await (await fetch(url, { headers })).json();
  assert.deepEqual(data.tasks.map(task => task.status), ['approval', 'running', 'running', 'finished']);
  assert.equal(data.tasks.find(task => task.sessionId === 'paper').activity, 'tool');
  assert(data.tasks.find(task => task.sessionId === 'paper').liveTps > 3);
  for (const runId of ['two', 'three']) runHub.observeOutput(runId, { type: 'tool' });
  assert(!runHub.activeRuns().find(run => run.runId === 'two').liveTps);
  startTurnUsage({ id: 'done', sessionId: 'done', roundId: 'round', messageId: 'answer', agentId: 'codex' });
  assert.equal(finishTurnUsage('done', 'ok', { tokens: 567, outputTokens: 120, textSpanMs: 4000 }), 30);
  db.createMessage({ id: 'answer', session_id: 'done', role: 'assistant', created_at: iso(65000), content: '导出完成' });
  const recent = await (await fetch(url, { headers })).json();
  assert.equal(recent.tasks.find(task => task.sessionId === 'done').tokensPerSecond, 30);
  console.log('PASS live TPS, stale samples, parallel aggregation, tool reset and measured output only');
  assert(!JSON.stringify(data).includes('fixture-tool') && !JSON.stringify(data).includes('never-present'));
  const env = { ...process.env, CLAB_USER_DATA_DIR: profile, CLAB_DATA_DIR: profile, CLAB_EXISTING_SERVER_URL: local,
    CLAB_CDP: '0', CLAB_SAFE_GRAPHICS: '1', CLAB_TERMINAL_NO_PTY: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  electron = await _electron.launch({ args: [path.resolve(process.env.CLAB_MONITOR_APP || '.')], env, timeout: 30000 });
  const main = await electron.firstWindow();
  main.on('pageerror', error => console.warn('main:', error.message));
  electron.on('console', event => { if (/\[Monitor\]/.test(event.text())) console.warn(event.text()); });
  // Existing-server mode has no harness token. Authenticate only the test host, in the main process.
  await electron.evaluate((_, { url, headers }) => {
    const request = globalThis.fetch;
    globalThis.fetch = (input, init) => request(input, input === url ? { ...init, headers } : init);
  }, { url, headers });
  await electron.evaluate(({ app, BrowserWindow }) => {
    // Keep the fixture out of the owner's workspace. CDP captures still show the rendered page.
    const hide = win => { win.setOpacity(0.01); win.setIgnoreMouseEvents(true); };
    BrowserWindow.getAllWindows().forEach(hide);
    app.on('browser-window-created', (_event, win) => hide(win));
  });
  await main.context().route(local + '/api/**', route => {
    if (/\/models(?:\?|$)/.test(route.request().url())) return route.fulfill({ json: { models: [] } });
    return route.continue({ headers: { ...route.request().headers(), ...headers } });
  });
  await main.waitForURL(address => address.origin === local);
  await main.goto(local + '/settings?section=profile');
  const setting = main.locator('[data-monitor-setting] .tc-switch-hit');
  await setting.waitFor({ timeout: 15000 }).catch(async error => {
    console.log(main.url(), (await main.locator('body').innerText()).slice(0, 300));
    throw error;
  });
  assert.equal(await main.evaluate(() => window.clab.desktopMonitor.get()), false);
  const next = electron.waitForEvent('window');
  await setting.click();
  const hud = await next;
  hud.setDefaultTimeout(12000);
  const errors = [];
  hud.on('pageerror', err => errors.push(err.message));
  const mode = name => hud.locator('[data-mode="' + name + '"]').waitFor();
  const shot = async name => {
    await hud.waitForTimeout(230);
    await hud.screenshot({ path: path.join(output, name + '.png'), omitBackground: true });
  };
  await mode('icon');
  await hud.locator('.monitor-compact').hover();
  await mode('bar');
  console.log('Monitor started');
  assert.equal(await hud.evaluate(() => typeof window.clab), 'undefined');
  await hud.locator('.monitor-summary').waitFor();
  await shot('bar');
  const getBounds = () => electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .find(win => win.webContents.getURL().endsWith('/monitor.html')).getBounds());
  const bar = await getBounds();
  assert.equal(bar.width, 308);
  assert.match(await hud.locator('.monitor-rate').innerText(), /^\d+(?:\.\d+)? TPS$/);
  // Playwright drives a virtual pointer, so give Electron matching screen coordinates.
  await electron.evaluate(({ screen }, bar) => {
    const area = screen.getPrimaryDisplay().workArea;
    const positions = [{ x: bar.x + 25, y: bar.y + 48 }, { x: area.x + 65, y: bar.y + 48 }];
    const original = screen.getCursorScreenPoint.bind(screen);
    screen.getCursorScreenPoint = () => positions.shift() ?? original();
  }, bar);
  await hud.mouse.move(25, 48);
  await hud.mouse.down();
  await hud.mouse.move(45, 48);
  await hud.locator('[data-edge="left"]').waitFor();
  assert.equal((await getBounds()).x, await electron.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea.x));
  await hud.mouse.up();
  await hud.waitForTimeout(170);
  const snapped = await getBounds();
  assert.equal(snapped.x, await electron.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea.x));
  const saved = JSON.parse(await readFile(path.join(profile, 'desktop-monitor.json'), 'utf8'));
  assert.equal(saved.anchor.x, snapped.x);
  assert.equal(saved.enabled, true);
  await mode('bar');
  await hud.mouse.move(-5, -5);
  await mode('icon');
  await hud.locator('.monitor-compact').hover();
  await mode('bar');
  await hud.waitForTimeout(650);
  assert.equal(await hud.locator('.monitor-panel').count(), 0);
  await hud.locator('.monitor-compact').click();
  await mode('panel');
  console.log('Snap and expand passed');
  await shot('light');
  assert.equal(await hud.locator('[data-status="finished"] .monitor-time strong').filter({ hasText: /^30\.0 TPS$/ }).count(), 1);
  const panel = await getBounds();
  assert.equal(panel.width, 360);
  assert.equal(panel.x, snapped.x + 4);
  assert.equal(await hud.locator('.monitor-task').count(), 4);
  for (const phase of ['approval', 'tool', 'running', 'finished']) {
    assert.equal(await hud.locator('.monitor-task .activity-avatar[data-phase="' + phase + '"]').count(), 1, phase);
  }
  await hud.mouse.move(-5, -5);
  await hud.waitForTimeout(500);
  assert.equal(await hud.locator('[aria-pressed=true]').count(), 1);
  await hud.locator('[aria-pressed]').click();
  await hud.mouse.move(-5, -5);
  await mode('icon');
  await hud.locator('.monitor-compact').click();
  await mode('panel');
  await main.evaluate(() => { window.clab.setTheme('dark'); window.clab.setAccentPreset('ocean'); });
  await hud.locator('html.dark[data-accent-preset="ocean"]').waitFor({ state: 'attached' });
  await shot('dark');
  await hud.locator('.monitor-collapse').click();
  await mode('icon');
  await hud.mouse.move(-5, -5);
  await hud.locator('[data-metric="approval"]').waitFor();
  await shot('ball-alert');
  await hud.locator('[data-metric="speed"]').waitFor();
  assert.equal(await hud.locator('.monitor-ball-speed').count(), 1);
  assert.match(await hud.locator('.monitor-ball-speed').innerText(), /^\d+(?:\.\d+)?\s+TPS$/);
  await shot('ball');
  assert.equal((await getBounds()).x, saved.anchor.x);
  assert.equal((await hud.locator('[data-mode="icon"]').boundingBox()).x, 0);
  await hud.emulateMedia({ reducedMotion: 'reduce' });
  await hud.waitForFunction(() => !document.querySelector('.monitor-mascot')?.src.endsWith('#wave'));
  await hud.emulateMedia({ reducedMotion: 'no-preference' });
  await hud.waitForFunction(() => document.querySelector('.monitor-mascot')?.src.endsWith('#wave'));
  await hud.locator('.monitor-compact').click();
  await mode('panel');
  await hud.keyboard.press('Escape');
  await mode('icon');
  await hud.mouse.move(-5, -5);
  await hud.locator('.monitor-compact').hover();
  await mode('bar');
  await hud.locator('.monitor-compact').click();
  await mode('panel');
  await electron.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(win => !win.webContents.getURL().endsWith('/monitor.html')).hide();
  });
  takePendingPermissionMeta('review');
  await hud.locator('.monitor-task[data-status="approval"]').waitFor({ state: 'detached' });
  await hud.locator('.monitor-task').filter({ hasText: '核对数据清洗脚本' }).click();
  await main.waitForURL(local + '/chat/code', { timeout: 10000 });
  assert(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(win => win.isVisible())));
  await hud.keyboard.press('Escape');
  await mode('icon');
  await main.evaluate(() => window.clab.setTheme('light'));
  await hud.locator('html:not(.dark)').waitFor({ state: 'attached' });
  await hud.locator('.monitor-compact').click();
  await mode('panel');
  await hud.locator('.monitor-collapse').click();
  await mode('icon');
  await hud.mouse.move(-5, -5);
  await shot('ball-light');
  clearInterval(feed);
  for (const runId of ['one', 'two', 'three', 'four']) runHub.publish({ runId, type: 'run_end', seq: runId === 'two' ? 3 : 2, status: 'ok' });
  db.default.prepare('DELETE FROM runs WHERE id=?').run('done');
  assert.deepEqual((await (await fetch(url, { headers })).json()).tasks, []);
  await hud.waitForFunction(() => !document.querySelector('.monitor-ball-speed'));
  await hud.mouse.move(42, 43);
  await hud.mouse.move(-5, -5);
  await mode('tab');
  await shot('tab');
  assert.equal((await hud.locator('.monitor-tab').boundingBox()).width, 30);
  await hud.locator('.monitor-tab').hover();
  await mode('bar');
  await hud.keyboard.press('Escape');
  await mode('icon');
  console.log('PASS bar, ball, edge tuck and hover restore');
  await shot('idle');
  // With auto-hide disabled, a dragged ball must still dock before release.
  await main.evaluate(() => window.clab.desktopMonitor.preferences({ edgeHide: false }));
  const edgeX = await electron.evaluate(({ screen }, bounds) => {
    const area = screen.getPrimaryDisplay().workArea;
    const right = area.x + area.width;
    const origin = { x: bounds.x + 40, y: bounds.y + 40 };
    const points = [origin, ...[40, 60, 100, 32].map(gap => ({
      x: right - bounds.width - gap + 40, y: origin.y,
    }))];
    const original = screen.getCursorScreenPoint.bind(screen);
    screen.getCursorScreenPoint = () => points.shift() ?? original();
    return right;
  }, await getBounds());
  await hud.mouse.move(40, 40);
  await hud.mouse.down();
  await hud.mouse.move(50, 40);
  await hud.locator('[data-edge="right"]').waitFor();
  const dock = await getBounds();
  const orb = await hud.locator('[data-mode="icon"]').boundingBox();
  assert.equal(dock.x + orb.x + orb.width, edgeX);
  await hud.mouse.move(55, 40);
  assert.equal((await getBounds()).x, dock.x);
  await hud.mouse.move(60, 40);
  await hud.locator('[data-view="icon"]:not([data-edge])').waitFor();
  assert.equal((await getBounds()).x, dock.x - 100);
  await hud.mouse.move(66, 40);
  await hud.locator('[data-edge="right"]').waitFor();
  await hud.mouse.up();
  await hud.mouse.move(-5, -5);
  await hud.waitForTimeout(4300);
  assert(await hud.locator('[data-mode="icon"]').isVisible());
  assert.equal(JSON.parse(await readFile(path.join(profile, 'desktop-monitor.json'), 'utf8')).anchor.x, edgeX);
  console.log('PASS right edge snap, release threshold and persistent docking without auto-hide');
  await main.evaluate(() => window.clab.desktopMonitor.preferences({ edgeHide: true }));
  const { workArea: area, bounds: display } = await electron.evaluate(({ screen }) => screen.getPrimaryDisplay());
  const mid = { x: area.x + Math.floor(area.width / 2), y: area.y + Math.floor(area.height / 2) };
  const top = { x: mid.x, y: area.y + 68 };
  const bottom = { x: mid.x, y: area.y + area.height - 68 };
  const taskbar = { x: mid.x, y: area.y + area.height + 3 };
  const windowsTaskbar = process.platform === 'win32' && taskbar.y < display.y + display.height;
  const hold = async points => {
    const from = await getBounds();
    await electron.evaluate(({ screen }, path) => {
      const original = screen.getCursorScreenPoint.bind(screen);
      screen.getCursorScreenPoint = () => path.shift() ?? original();
    }, [{ x: from.x + 48, y: from.y + 48 }, ...points]);
    await hud.mouse.move(48, 48);
    await hud.mouse.down();
  };
  await hold([top, mid, bottom, ...(windowsTaskbar ? [taskbar, bottom] : [])]);
  await hud.mouse.move(48, 31);
  await hud.locator('[data-edge="top"][data-dock="fold"]').waitFor({ timeout: 1400 });
  await shot('held-top');
  const folded = await hud.locator('[data-mode="icon"]').boundingBox();
  assert.equal(folded.width, 60);
  assert.equal(folded.height, 30);
  assert.equal(folded.y + (await getBounds()).y, area.y);
  await hud.mouse.move(48, 48);
  await hud.locator('[data-view="icon"]:not([data-edge])').waitFor({ timeout: 1400 });
  await hud.mouse.move(48, 66);
  await hud.locator('[data-edge="bottom"][data-dock="fold"]').waitFor({ timeout: 1400 });
  if (windowsTaskbar) {
    await hud.mouse.move(48, 74);
    await hud.locator('[data-dock="taskbar"]').waitFor();
    await shot('taskbar-preview');
    await hud.mouse.move(48, 63);
    await hud.locator('[data-edge="bottom"][data-dock="fold"]').waitFor();
  }
  await hud.mouse.up();
  await hud.locator('[data-mode="tab"]').waitFor({ timeout: 1400 });
  const down = await getBounds();
  const visibleTab = await hud.locator('.monitor-tab').boundingBox();
  assert.equal(visibleTab.width, 60);
  assert.equal(visibleTab.height, 30);
  assert(Math.abs(down.y + visibleTab.y + visibleTab.height - area.y - area.height) <= 1);
  await shot('tab-bottom');
  await hud.mouse.move(-5, -5);
  await hud.locator('.monitor-tab').hover();
  await mode('icon');
  console.log('PASS top and bottom fold during drag, pull out, commit and reveal');
  if (windowsTaskbar) {
    await mode('bar');
    await hud.waitForFunction(() => window.innerWidth === 308);
    await hold([taskbar]);
    await hud.mouse.move(48, 68);
    await hud.locator('[data-dock="taskbar"]').waitFor();
    await hud.mouse.up();
    await hud.waitForTimeout(450);
    const minimized = await electron.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/monitor.html'));
      const result = win.isMinimized();
      win.restore();
      return result;
    });
    assert(minimized, 'Dropping into the taskbar minimizes only the floating window');
    await mode('icon');
    assert(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .find(w => w.webContents.getURL().endsWith('/monitor.html')).isAlwaysOnTop()));
    console.log('PASS Windows taskbar minimize and restore');
  }
  await hud.locator('.monitor-compact').click();
  await mode('panel');
  await shot('empty-panel');
  assert(!/TPS/.test(await hud.locator('.monitor-panel').innerText()));
  assert.equal(await hud.locator('.monitor-collapse').count(), 1);
  await Promise.all([hud.waitForEvent('close'), hud.locator('header button').last().click()]);
  assert.equal(await main.evaluate(() => window.clab.desktopMonitor.get()), false);
  assert.equal(JSON.parse(await readFile(path.join(profile, 'desktop-monitor.json'), 'utf8')).enabled, false);
  await main.goto(local + '/chat/done');
  await main.locator('[data-usage]').filter({ hasText: '30.0 TPS' }).first().waitFor({ timeout: 10000 });
  console.log('PASS measured TPS on conversation reload');
  assert.deepEqual(errors, []);
  console.log('PASS desktop monitor — isolated API, grouping, desktop IPC, theme, hidden updates, focus, idle and close');
} finally {
  clearInterval(feed);
  if (electron) await electron.close().catch(() => {});
  await close();
}
