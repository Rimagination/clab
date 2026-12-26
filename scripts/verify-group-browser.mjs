// Real Electron renderer and WebContentsView. Only temporary profile and loopback fixtures.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { _electron } from 'playwright-core';
import { collaborationHost } from './lib/collaboration-host.mjs';

process.env.CLAB_WEB_DIR = path.resolve('dist');
const { db, directory, headers, local, calls, close } = await collaborationHost();
const site = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Frame-Options', 'DENY');
  res.end('<title>Clab preview</title><button id="sample" onclick="document.body.style.background=\'blue\'" style="width:140px;height:70px">示例按钮</button>');
}).listen(0, '127.0.0.1');
await once(site, 'listening');
const url = 'http://127.0.0.1:' + site.address().port + '/demo';
const profile = path.join(directory, 'profile');
let electron;
try {
  const now = new Date().toISOString();
  for (const id of ['preview-team', 'another-team']) {
    db.createSession({
      id, kind: 'group', title: '浏览器验证', agent_id: null, model: '', agent_ids: '["pi","qoder"]',
      orchestration: 'dispatch', cwd: directory, created_at: now, updated_at: now
    });
    db.createMessage({
      id: id + '-reply', session_id: id, role: 'assistant', author_agent_id: 'pi',
      content: '请检查 [示例页面](' + url + ')。', created_at: now
    });
  }
  const env = {
    ...process.env, CLAB_USER_DATA_DIR: profile, CLAB_DATA_DIR: profile, CLAB_EXISTING_SERVER_URL: local,
    CLAB_SAFE_GRAPHICS: '1', CLAB_TERMINAL_NO_PTY: '1', CLAB_CDP: '0'
  };
  delete env.ELECTRON_RUN_AS_NODE;
  electron = await _electron.launch({ args: ['.'], env, timeout: 30000 });
  const page = await electron.firstWindow();
  page.setDefaultTimeout(23000);
  const resize = width => electron.evaluate(({ BrowserWindow }, w) => {
    const main = BrowserWindow.getAllWindows()[0];
    if (main.isMaximized()) main.unmaximize();
    main.setContentSize(w, 780);
  }, width);
  await resize(1310);
  const errors = [], fileCalls = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().route(local + '/api/**', route => {
    if (/\/models(?:\?|$)/.test(route.request().url())) return route.fulfill({ json: { models: [] } });
    if (route.request().url().includes('/api/fs/')) fileCalls.push(route.request().url());
    return route.continue({ headers: { ...route.request().headers(), ...headers } });
  });
  await electron.evaluate(({ shell }) => {
    shell.openExternal = async address => { globalThis.external = address; };
  });
  const button = page.locator('[data-group-browser-toggle]');
  const pane = page.locator('[data-tc-column="workspace"]');
  const address = pane.getByLabel('预览地址');
  const at = target => page.waitForFunction(async target => {
    const nav = await window.clab.browserState();
    return nav.url === target && !nav.loading;
  }, target);
  const switchTo = async id => {
    const row = page.locator('[data-conversation-item="' + id + '"]');
    await row.locator(':scope > [role="button"]').first().click();
    await row.locator(':scope > [aria-current="true"]').waitFor();
  };
  await page.waitForFunction(() => !!window.clab?.browserLoad);
  await page.goto(local + '/');
  await switchTo('preview-team');
  await button.waitFor();
  await page.evaluate(() => localStorage.setItem('clab.workspace-tab', 'git'));
  await button.click();
  await address.waitFor();
  assert.equal(await pane.getByRole('tab').count(), 0);
  assert.equal(await pane.getAttribute('data-workspace-mode'), 'docked');
  await address.fill(url + '/manual');
  await address.press('Enter');
  await at(url + '/manual');
  const current = () => page.evaluate(() => window.clab.browserState());
  const first = (await current()).activeTab;
  const inView = (script) => electron.evaluate(async ({ webContents }, { target, script }) => {
    for (let i = 0; i < 50; i++) {
      const wc = webContents.getAllWebContents().find(w => w.getURL() === target && !w.isLoading());
      if (wc) return wc.executeJavaScript(script);
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    throw Error('Native view missing ' + webContents.getAllWebContents().map(w => w.getURL()));
  }, { target: url + '/manual', script });
  await inView('window.inMemory=123');
  await pane.locator('[data-browser-new]').click();
  await pane.locator('[data-browser-tab]').nth(1).waitFor();
  const second = (await current()).activeTab;
  assert.notEqual(second, first);
  await address.fill(url + '/two');
  await address.press('Enter');
  await at(url + '/two');
  await pane.locator('[data-browser-tab]').first().click();
  await at(url + '/manual');
  assert.equal(await inView('window.inMemory'), 123);
  assert.equal(await page.evaluate(id => window.clab.browserRecord(id, true), second), false);
  assert.equal(await page.evaluate(id => window.clab.browserFrame(id), second), null);
  await pane.locator('[data-browser-close-tab]').nth(1).click();
  await page.waitForFunction(async () => (await window.clab.browserState()).tabs.length === 1);
  assert.equal((await current()).activeTab, first);
  console.log('PASS two live tabs, retained page state, inactive recording denied, background tab close');
  const movie = path.join(directory, 'capture.webm');
  await electron.evaluate(({ session }, path) => {
    session.defaultSession.once('will-download', (_, item) => {
      item.setSavePath(path);
      item.once('done', (_, state) => globalThis.movieState = state);
    });
  }, movie);
  await pane.locator('[data-browser-record]').click();
  await page.getByRole('button', { name: '开始录制' }).click();
  await pane.getByRole('timer').waitFor();
  await page.waitForTimeout(750);
  await electron.evaluate(({ webContents }, target) => {
    const wc = webContents.getAllWebContents().find(w => w.getURL() === target);
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, button: 'left', x: 30, y: 30, clickCount: 1 });
  }, url + '/manual');
  await page.waitForTimeout(800);
  assert.equal(await inView('document.body.style.background'), 'blue');
  await pane.locator('[data-browser-record]').click();
  await electron.evaluate(async () => {
    for (let n = 0; n < 100 && !globalThis.movieState; n++)await new Promise(resolve => setTimeout(resolve, 50));
    if (globalThis.movieState !== 'completed') throw Error('Movie download ' + globalThis.movieState);
  });
  const bytes = await readFile(movie);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '1a45dfa3');
  await page.route(local + '/recording.webm', route => route.fulfill({ contentType: 'video/webm', body: bytes }));
  const frames = await page.evaluate(async () => {
    const video = document.createElement('video');
    video.muted = true;
    video.src = '/recording.webm';
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d');
    const colors = new Set();
    const check = () => {
      ctx.drawImage(video, 0, 0, 1, 1);
      const [r, , b] = ctx.getImageData(0, 0, 1, 1).data;
      if (r > 190 && b > 190) colors.add('white');
      if (r < 60 && b > 190) colors.add('blue');
      if (!video.ended) video.requestVideoFrameCallback(check);
    };
    video.requestVideoFrameCallback(check);
    const ended = new Promise(resolve => video.onended = resolve);
    await video.play();
    await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 4200))]);
    return [...colors];
  });
  assert.deepEqual(frames, ['white', 'blue']);
  assert.equal(await page.evaluate(id => window.clab.browserFrame(id), first), null);
  console.log('PASS downloaded WebM decoded before and after real input, capture disarmed on stop');
  await pane.getByLabel('最大化网页预览').click();
  await pane.and(page.locator('[data-workspace-mode="focused"]')).waitFor();
  await pane.getByLabel('还原网页预览').click();
  await pane.getByLabel('最小化网页预览').click();
  await pane.waitFor({ state: 'hidden' });
  await button.click();
  await at(url + '/manual');
  await page.locator('[data-right-panel-toggle]').click();
  await pane.waitFor({ state: 'hidden' });
  await page.locator('[data-right-panel-toggle][aria-expanded=true]').click();
  console.log('PASS native preview, address bar, maximize/restore, minimize/reopen, group settings');
  const input = page.locator('t-chat-sender textarea').first();
  await input.fill('已有的群草稿');
  await page.locator('a[href="' + url + '"]').first().click();
  await at(url);
  await pane.locator('[data-browser-design-toggle]').click();
  await pane.locator('[data-browser-design-banner]').waitFor();
  await electron.evaluate(async ({ webContents }, url) => {
    const preview = webContents.getAllWebContents().find(item => item.getURL() === url);
    if (!preview) throw Error('No native view');
    // The banner appears before the independent renderer has installed its listeners.
    await preview.executeJavaScript(`new Promise((resolve,reject)=>{
      const start=performance.now();
      const tick=()=>{
        if(typeof window.__CLAB_DESIGN_CLEANUP__==='function' && document.getElementById('sample')) return resolve(true);
        if(performance.now()-start>5000) return reject(Error('Design listener missing'));
        setTimeout(tick,30);
      };
      tick();
    })`);
    preview.focus();
    preview.sendInputEvent({ type: 'mouseMove', x: 33, y: 31 });
    preview.sendInputEvent({ type: 'mouseDown', button: 'left', x: 33, y: 31, clickCount: 1 });
    preview.sendInputEvent({ type: 'mouseUp', button: 'left', x: 33, y: 31, clickCount: 1 });
  }, url);
  await pane.locator('[data-design-pick-card]').waitFor();
  assert.equal(await pane.locator('[data-design-send-agent]').count(), 0);
  await pane.locator('[data-design-pick-note]').fill('请检查按钮');
  await pane.locator('[data-design-insert-input]').click();
  const draft = await input.inputValue();
  assert.match(draft, /已有的群草稿/);
  assert.match(draft, /请检查按钮/);
  assert.match(draft, /sample/);
  assert.equal(calls.length, 0);
  assert.equal(await electron.evaluate(() => globalThis.external), undefined);
  console.log('PASS inline group link, native element selection, draft retained, no auto-send or system browser');
  await switchTo('another-team');
  await pane.waitFor({ state: 'hidden' });
  await button.click();
  await address.waitFor();
  assert.notEqual((await page.evaluate(() => window.clab.browserState())).url, url);
  await address.fill(url + '/another');
  await address.press('Enter');
  await at(url + '/another');
  await switchTo('preview-team');
  await pane.waitFor({ state: 'hidden' });
  await resize(910);
  await page.waitForFunction(() => window.innerWidth < 1000);
  await button.click();
  await pane.and(page.locator('[data-workspace-mode="drawer"]')).waitFor().catch(async err => {
    console.log('drawer diagnostics', await page.evaluate(() => [innerWidth, document.querySelector('[data-workspace-mode]')?.getAttribute('data-workspace-mode'), location.pathname]), errors);
    throw err;
  });
  await at(url);
  await pane.getByLabel('关闭网页预览').click();
  await pane.waitFor({ state: 'hidden' });
  await button.click();
  await address.waitFor();
  assert.notEqual((await page.evaluate(() => window.clab.browserState())).url, url);
  assert.equal(await page.evaluate(() => localStorage.getItem('clab.workspace-tab')), 'git');
  assert.deepEqual(fileCalls, []);
  console.log('PASS per-chat URLs, drawer, close, no group filesystem load or changes to direct workspace tab');
  await pane.getByLabel('关闭网页预览').click();
  await pane.waitFor({ state: 'hidden' });
  await page.evaluate(() => localStorage.setItem('clab.link-open-mode', 'system'));
  await page.locator('a[href="' + url + '"]').first().click();
  await electron.evaluate(async (_, expected) => {
    for (let step = 0; step < 40 && globalThis.external !== expected; step++)await new Promise(resolve => setTimeout(resolve, 50));
    if (globalThis.external !== expected) throw Error('System browser preference was not respected');
  }, url);
  assert.equal(await pane.count(), 0);
  await resize(1310);
  await switchTo('shared');
  const workspace = page.locator('[data-workspace-toggle]');
  await workspace.waitFor();
  if (await workspace.getAttribute('data-workspace-toggle') === 'expand') await workspace.click();
  await pane.getByRole('tab', { name: '浏览器' }).click();
  await address.fill(url + '/direct');
  await address.press('Enter');
  await at(url + '/direct');
  assert.deepEqual(errors, []);
  console.log('PASS group system-browser preference and direct conversation workspace browser');
} finally {
  await electron?.close();
  site.closeAllConnections();
  site.close();
  await close();
}
