// Run after the web and Electron builds with node scripts/verify-startup-modes.mjs.
import './lib/test-temp-root.cjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { _electron } from 'playwright-core';
import express from 'express';

// The mode belongs to the desktop process. Do not probe installed agents,
// touch user settings or start a database for window visibility tests.
const directory = await mkdtemp(join(tmpdir(), 'clab-startup-'));
const web = resolve(process.env.CLAB_WEB_DIR || 'dist');
const app = express();
app.get('/api/desktop-monitor', (_req, res) => res.json({ tasks: [] }));
app.use('/api', (_req, res) => res.sendStatus(404));
app.get('/no-close-handler', (_req, res) => res.send('<!doctype html><title>Loading</title>'));
app.use(express.static(web));
app.get('/settings', (_req, res) => res.sendFile(join(web, 'index.html')));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const local = 'http://127.0.0.1:' + server.address().port;
const profile = join(directory, 'profile');
const desktop = join(directory, 'test-desktop');
const output = resolve(process.env.CLAB_FLOAT_SHOTS || 'output/playwright/startup');
for (const dir of [profile, desktop, output]) await mkdir(dir, { recursive: true });
const config = join(profile, 'desktop-monitor.json');
const preference = async () => JSON.parse(await readFile(config, 'utf8'));
const env = { ...process.env, CLAB_USER_DATA_DIR: profile, CLAB_DATA_DIR: profile, CLAB_EXISTING_SERVER_URL: local,
  CLAB_CDP: '0', CLAB_SAFE_GRAPHICS: '1', CLAB_TERMINAL_NO_PTY: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const flag = '--clab-lightweight';
let electron;

// Supply known live rates to the actual floating window. Measuring a rectangle
// against the square viewport alone misses clipping by the bottom arc.
async function verifyBallReadings(hud) {
  const ball = hud.locator('[data-mode="icon"]');
  const line = hud.locator('[data-metric="speed"]');
  let outermost = 0;
  const rates = [
    [0.02, '<0.1'], [9.24, '9.2'], [99.94, '99.9'], [99.95, '100'],
    [100, '100'], [128.3, '128'], [888.8, '889'], [999.4, '999'], [999.5, '1k'],
    [1000, '1k'], [1250, '1.3k'], [9950, '10k'], [999499, '999k'],
    [999500, '1M'], [9800000, '9.8M'], [999499999, '999M'], [999500000, '≥1G'],
  ];
  for (const [liveTps, expected] of rates) {
    await electron.evaluate(({ BrowserWindow }, liveTps) => {
      const monitor = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/monitor.html'));
      monitor.webContents.send('clab:monitor-state', {
        online: true, dark: false, english: false, edgeHide: false, revision: 0, accent: 'ocean',
        tasks: [{ sessionId: 'speed', status: 'running', title: '示例任务', since: Date.now(), liveTps }],
      });
    }, liveTps);
    await hud.waitForFunction(value => document.querySelector('[data-metric="speed"]')?.textContent.trim() === value + ' TPS', expected);
    const result = await line.evaluate(async el => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const orb = el.closest('[data-mode="icon"]').getBoundingClientRect();
      const x = orb.left + orb.width / 2, y = orb.top + orb.height / 2;
      const range = document.createRange();
      range.selectNodeContents(el);
      const radius = Math.max(...Array.from(range.getClientRects()).flatMap(r =>
        [r.left, r.right].flatMap(a => [r.top, r.bottom].map(b => Math.hypot(x - a, y - b)))));
      return { radius, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height };
    });
    outermost = Math.max(outermost, result.radius);
    assert(result.radius <= 36.5 && result.width <= 52.5 && result.height <= 16,
      expected + ' TPS is outside the safe circle ' + JSON.stringify(result));
    if ([128.3, 999.4, 1250].includes(liveTps)) {
      await ball.screenshot({ path: join(output, 'tps-' + expected + '.png'), animations: 'disabled', omitBackground: true });
    }
  }
  console.log('PASS ' + rates.length + ' TPS cases, maximum text radius ' + outermost.toFixed(2) + ' / 36.5px');
}

async function expectWindows(main, monitor) {
  let state;
  for (let i = 0; i < 100; i++) {
    state = await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .map(w => [w.webContents.getURL().endsWith('/monitor.html') ? 'monitor' : 'main', w.isVisible()]).sort());
    if (JSON.stringify(state) === JSON.stringify(monitor ? [['main', main], ['monitor', true]] : [['main', main]])) return;
    await delay(100);
  }
  assert.fail('Unexpected windows ' + JSON.stringify(state));
}

async function launch(mainVisible, hud, ...args) {
  if (electron) await electron.close();
  electron = await _electron.launch({ args: [resolve(process.env.CLAB_MONITOR_APP || '.'), ...args], env, timeout: 30000 });
  const main = await electron.firstWindow();
  await electron.evaluate(({ app, BrowserWindow }, path) => {
    app.setPath('desktop', path);
    // Keep test windows unobtrusive while preserving their native visibility.
    const quiet = w => { w.setIgnoreMouseEvents(true); w.setOpacity(0.01); };
    BrowserWindow.getAllWindows().forEach(quiet);
    app.on('browser-window-created', (_event, w) => quiet(w));
  }, desktop);
  await main.waitForURL(url => url.origin === local);
  await expectWindows(mainVisible, hud);
  return main;
}

try {
  const page = await launch(true, false);
  const executable = await electron.evaluate(() => process.execPath);
  const again = (...args) => promisify(execFile)(executable, [resolve(process.env.CLAB_MONITOR_APP || '.'), ...args], { env, timeout: 15000 });
  page.setDefaultTimeout(12000);
  await page.goto(local + '/settings?section=profile');
  const setting = page.locator('[data-startup-setting]');
  const select = setting.getByRole('combobox');
  await setting.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: join(output, 'settings.png'), scale: 'css' });
  await select.click({ timeout: 15000 });
  await page.locator('[data-startup-mode="lightweight"]').waitFor();
  await page.screenshot({ path: join(output, 'modes.png'), scale: 'css' });
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForFunction(async () => await window.clab.desktopMonitor.startupMode() === 'combined');
  await expectWindows(true, false);
  await page.goto(local + '/settings?section=appearance');
  await page.locator('[data-theme-option="dark"]').click();
  await page.locator('html.dark').waitFor({ state: 'attached' });
  await page.goto(local + '/settings?section=profile');
  await page.locator('html.dark').waitFor({ state: 'attached' });
  await page.setViewportSize({ width: 720, height: 530 });
  await select.click();
  const panel = page.locator('[data-startup-mode="lightweight"]');
  await panel.waitFor();
  const bounds = await panel.boundingBox();
  assert(bounds.x >= 0 && bounds.x + bounds.width <= 720 && bounds.y >= 0 && bounds.y + bounds.height <= 530);
  await page.screenshot({ path: join(output, 'narrow-dark.png'), scale: 'css' });
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => window.clab.desktopMonitor.setStartupMode('unrecognized')), null);
  assert.equal((await preference()).startupMode, 'combined');
  console.log('PASS full startup, settings, keyboard, narrow dark menu and invalid value');
  if (process.platform === 'win32') {
    const path = join(desktop, 'Clab 轻量模式.lnk');
    assert.equal(await electron.evaluate(({ app }) => app.getPath('desktop')), desktop);
    await page.locator('[data-lightweight-shortcut] button').click();
    await page.locator('[data-lightweight-shortcut] button:enabled').waitFor();
    const info = await electron.evaluate(({ shell }, p) => shell.readShortcutLink(p), path);
    assert.equal(info.args, '"' + resolve(process.env.CLAB_MONITOR_APP || '.') + '" ' + flag);
    assert.equal(info.target.toLowerCase(), executable.toLowerCase());
    assert.equal(await page.evaluate(() => window.clab.desktopMonitor.createShortcut()), true);
    console.log('PASS Windows desktop shortcut and repeat creation');
  }
  assert.deepEqual(await page.evaluate(() => window.clab.desktopMonitor.preferences()), { minimize: 'auto', edgeHide: true });
  assert.match(await page.locator('[data-close-behavior-setting]').innerText(), /每次询问|Ask every time/);
  assert.equal(await page.locator('[data-close-behavior-select]').count(), 0);
  await page.evaluate(() => localStorage.setItem('clab.close-behavior', 'quit'));
  const act = async action => page.evaluate(name => window.clab.windowControl.send(name), action);
  const prompt = page.locator('dialog[data-close-window]');
  const choice = action => prompt.locator('[data-close-choice="' + action + '"]');
  const nativeClose = () => electron.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(w => !w.webContents.getURL().endsWith('/monitor.html')).close();
  });
  await page.locator('[data-caption-button="close"]').click();
  await prompt.waitFor();
  assert.equal(await prompt.locator('[data-close-choice]').count(), 4);
  assert.equal(await page.locator(':focus').getAttribute('data-close-choice'), 'cancel');
  await nativeClose();
  await page.evaluate(() => window.clab.desktopMonitor.respondToClose('expired', 'quit'));
  assert.equal(await prompt.count(), 1);
  await prompt.screenshot({ path: join(output, 'close-dark.png'), scale: 'css' });
  await page.keyboard.press('Escape');
  await prompt.waitFor({ state: 'hidden' });
  await expectWindows(true, false);
  await nativeClose();
  await prompt.waitFor();
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await prompt.screenshot({ path: join(output, 'close.png'), scale: 'css' });
  await choice('cancel').click();
  await prompt.waitFor({ state: 'hidden' });
  await expectWindows(true, false);
  console.log('PASS caption and system close always ask, duplicate requests, keyboard and button cancel');
  // A WebContentsView is above the DOM. It must yield to the same dialog even
  // if another preview visibility update arrives before the user chooses.
  const preview = () => electron.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children[0];
    return { id: view.webContents.id, visible: view.getVisible() };
  });
  assert(await page.evaluate(url => {
    window.clab.browserRect({ x: 230, y: 100, width: 450, height: 360 });
    window.clab.browserVisible(true);
    return window.clab.browserLoad(url);
  }, local + '/no-close-handler'));
  const original = await preview();
  assert(original.visible);
  await nativeClose();
  await prompt.waitFor();
  await page.evaluate(() => window.clab.browserVisible(true));
  assert.deepEqual(await preview(), { ...original, visible: false });
  assert.equal(await page.locator(':focus').getAttribute('data-close-choice'), 'cancel');
  await page.keyboard.press('Escape');
  await prompt.waitFor({ state: 'hidden' });
  assert.deepEqual(await preview(), original);
  await page.evaluate(() => { window.clab.browserVisible(false); window.clab.browserClosePage(); });
  console.log('PASS web preview yields to the themed close prompt and resumes the same tab on Escape');
  async function checkFold(action) {
    const opened = electron.waitForEvent('window', { timeout: 12000 });
    if (action === 'menu') {
      await page.locator('[data-monitor-menu]').click();
      await page.locator('[data-menu-item="fold-auto"]').click();
    } else if (action === 'close') {
      await nativeClose();
      await choice('float').click();
    } else await act(action);
    const floating = await opened;
    floating.setDefaultTimeout(8000);
    const mode = name => floating.locator('[data-mode="' + name + '"]').waitFor();
    await mode('icon');
    assert(await electron.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find(w => !w.webContents.getURL().endsWith('/monitor.html'));
      return main.isMinimized() || !main.isVisible();
    }));
    if (action === 'close') {
      const shot = name => floating.screenshot({ path: join(output, name + '.png'), scale: 'css', omitBackground: true });
      await shot('ball');
      await floating.locator('.monitor-compact').hover();
      await mode('bar');
      await delay(650);
      await shot('bar');
      assert.equal(await floating.locator('.monitor-panel').count(), 0);
      await floating.mouse.move(-10, -10);
      await mode('icon');
      await verifyBallReadings(floating);
    }
    await floating.locator('.monitor-compact').click();
    await mode('panel');
    await floating.locator('.monitor-open').click();
    await expectWindows(true, false);
  }
  await checkFold('minimize');
  await page.locator('[data-monitor-menu]').click();
  await page.locator('[data-menu-item="fold-auto"]').waitFor();
  await page.locator('[data-monitor-menu]').click();
  assert.equal(await page.locator('[data-monitor-menu]').getAttribute('aria-expanded'), 'false');
  await checkFold('menu');
  await page.locator('[data-minimize-setting] [role=combobox]').click();
  await page.locator('[data-minimize-mode="taskbar"]').click();
  await page.waitForFunction(async () => (await window.clab.desktopMonitor.preferences()).minimize === 'taskbar');
  await page.locator('[data-minimize-setting] [role=combobox]').click();
  await page.locator('[data-minimize-mode="auto"]').click();
  await page.locator('[data-edge-setting] .tc-switch-hit').click();
  await page.waitForFunction(async () => !(await window.clab.desktopMonitor.preferences()).edgeHide);
  await checkFold('minimize');
  await act('close');
  await choice('tray').click();
  await expectWindows(false, false);
  await again();
  await expectWindows(true, false);
  await checkFold('close');
  console.log('PASS minimize, menu, close to tray / floating monitor, hover preview, click and restore');
  // Simulate a renderer that loads, but never acknowledges the prompt. Intercept
  // the native dialog so a headless test never blocks on a real OS button.
  await page.goto(local + '/no-close-handler');
  const fallback = await electron.evaluate(({ BrowserWindow, dialog }) => new Promise((resolve, reject) => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/no-close-handler'));
    const original = dialog.showMessageBox;
    const timer = setTimeout(() => { dialog.showMessageBox = original; reject(Error('No fallback dialog')); }, 7000);
    dialog.showMessageBox = async (parent, options) => {
      dialog.showMessageBox = original;
      clearTimeout(timer);
      resolve({ parent: parent === win, ...options });
      return { response: options.cancelId, checkboxChecked: false };
    };
    win.close();
  }));
  assert(fallback.parent);
  assert.equal(fallback.defaultId, fallback.cancelId);
  assert.equal(fallback.buttons.length, 4);
  assert.match(fallback.buttons[fallback.cancelId], /取消|Cancel/);
  await expectWindows(true, false);
  console.log('PASS missing renderer acknowledgement falls back to native prompt with Cancel as default');
  const combined = await launch(true, true);
  assert.deepEqual(await combined.evaluate(() => window.clab.desktopMonitor.preferences()), { minimize: 'auto', edgeHide: false });
  assert.equal(await combined.evaluate(() => window.clab.desktopMonitor.setStartupMode('lightweight')), 'lightweight');
  await expectWindows(true, true);
  const hidden = await launch(false, true);
  assert.equal(await hidden.evaluate(() => window.clab.desktopMonitor.setStartupMode('full')), 'full');
  console.log('PASS combined and lightweight startup, unchanged current windows');
  await launch(false, true, flag);
  await again();
  await expectWindows(true, true);
  await again(flag);
  await expectWindows(false, true);
  assert.equal((await preference()).startupMode, 'full');
  await launch(true, false);
  await again(flag);
  await expectWindows(false, true);
  console.log('PASS one-off launch, reuse of running instance, restore, no change to next normal startup');
  await electron.close();
  electron = undefined;
  await writeFile(config, JSON.stringify({ enabled: true, minimize: 'icon', compact: 'bar' }));
  const legacy = await launch(true, true);
  assert.equal(await legacy.evaluate(() => window.clab.desktopMonitor.startupMode()), 'combined');
  assert.equal((await legacy.evaluate(() => window.clab.desktopMonitor.preferences())).minimize, 'auto');
  await nativeClose();
  await legacy.locator('[data-close-choice="tray"]').click({ timeout: 8000 });
  await expectWindows(false, false);
  await again();
  await expectWindows(true, true);
  await nativeClose();
  await Promise.all([electron.waitForEvent('close', { timeout: 12000 }),
    legacy.locator('[data-close-choice="quit"]').click({ timeout: 8000 })]);
  electron = undefined;
  console.log('PASS legacy preferences, combined mode tray restore, explicit quit');
} finally {
  await electron?.close().catch(() => {});
  server.closeAllConnections();
  server.close();
}
