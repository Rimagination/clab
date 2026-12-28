// Real Electron renderer and WebContentsView. Only temporary profile and loopback fixtures.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
  await mkdir(path.join(directory, 'vendor'));
  await writeFile(path.join(directory, 'vendor/scene.js'), 'window.sceneColor = "teal"');
  await writeFile(path.join(directory, 'private.js'), 'window.privateLoaded = true');
  await writeFile(path.join(directory, 'scene.html'), `<title>File preview</title>
    <style>body{margin:0;overflow:hidden}main,canvas{width:1920px;height:1080px}</style>
    <main><canvas width="1920" height="1080"></canvas></main>
    <script src="./vendor/scene.js"></script>
    <script>
      document.body.style.background = window.sceneColor;
      const script = document.createElement('script');
      script.src = 'private.js';
      document.body.append(script);
    </script>`);
  for (const id of ['preview-team', 'another-team']) {
    db.createSession({
      id, kind: 'group', title: '浏览器验证', agent_id: null, model: '', agent_ids: '["pi","qoder"]',
      orchestration: 'dispatch', cwd: directory, created_at: now, updated_at: now
    });
    db.createMessage({
      id: id + '-reply', session_id: id, role: 'assistant', author_agent_id: 'pi',
      content: '请检查 [示例页面](' + url + ')。另见 [作品](scene.html)。', created_at: now
    });
  }
  for (const dir of ['.tmp/demo', 'other']) {
    await mkdir(path.join(directory, dir), { recursive: true });
    await writeFile(path.join(directory, dir, 'report.md'), 'Findings');
    await writeFile(path.join(directory, dir, 'preview.png'), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  }
  await writeFile(path.join(directory, '.tmp/demo/notes.txt'), 'notes');
  for (const [id, content] of [
    ['companions', '[报告](.tmp/demo/report.md)。截图 `preview.png`，说明 notes.txt，曾查阅 `config.json`。'],
    ['ambiguous', '[报告](.tmp/demo/report.md) 和 [另一份](other/report.md)。截图 preview.png。'],
    ['unrelated', '截图 preview.png。'],
  ]) db.createMessage({ id, session_id: 'preview-team', role: 'assistant', author_agent_id: 'pi', created_at: now, content });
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
  const sidebar = page.locator('[data-right-panel-toggle]');
  const start = page.locator('[data-group-start]');
  const settings = page.locator('[data-group-settings-entry="settings"]');
  const openBrowser = async () => {
    await sidebar.click();
    await start.getByRole('button', { name: '浏览器', exact: true }).click();
  };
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
  await page.waitForURL(local + '/**');
  await page.goto(local + '/', { waitUntil: 'networkidle' });
  await switchTo('preview-team');
  await settings.waitFor();
  assert.equal(await page.locator('[data-group-browser-toggle]').count(), 0);
  assert.equal(await settings.innerText(), '');
  assert.equal(await settings.locator('svg circle').count(), 3);
  await settings.click();
  await page.locator('[data-group-settings]').waitFor();
  await sidebar.click();
  await page.locator('[data-group-settings]').waitFor({ state: 'hidden' });
  const companions = page.locator('#msg-companions');
  await companions.locator('[data-format="PNG"]').waitFor();
  assert.deepEqual(await companions.locator('[data-answer-document-card]').evaluateAll(cards =>
    cards.map(c => c.dataset.format)), ['MD', 'PNG', 'TXT']);
  assert.equal(await companions.locator('a[data-clab-file]').count(), 3);
  const statuses = await page.evaluate(async () => Promise.all(['companions', 'ambiguous', 'unrelated'].map(async messageId =>
    (await fetch('/api/chat/image?' + new URLSearchParams({ messageId, source: 'preview.png' }))).status)));
  assert.deepEqual(statuses, [200, 404, 404]);
  assert.equal(await page.locator('#msg-ambiguous [data-format="PNG"],#msg-unrelated [data-format="PNG"]').count(), 0);
  console.log('PASS only verified named siblings, no ambiguous or cross-message matches');
  await page.evaluate(() => localStorage.setItem('clab.workspace-tab', 'git'));
  await sidebar.click();
  await start.waitFor();
  await start.getByRole('button', { name: '通信时间线' }).click();
  await page.locator('[role="tab"][aria-selected="true"][aria-controls="group-timeline"]').waitFor();
  await page.getByRole('button', { name: '返回新标签页' }).click();
  const lookup = start.getByRole('searchbox');
  await lookup.fill('report.md');
  await start.getByRole('button', { name: 'report.md' }).first().waitFor();
  await lookup.fill(url + '/start');
  await lookup.press('Enter');
  await at(url + '/start');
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
  await openBrowser();
  await at(url + '/manual');
  await pane.getByRole('button', { name: '返回新标签页' }).click();
  await start.getByRole('button', { name: '群聊设置' }).click();
  await page.locator('[data-group-settings]').waitFor();
  await sidebar.click();
  await page.locator('[data-group-settings]').waitFor({ state: 'hidden' });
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
  await openBrowser();
  await address.waitFor();
  assert.notEqual((await page.evaluate(() => window.clab.browserState())).url, url);
  await address.fill(url + '/another');
  await address.press('Enter');
  await at(url + '/another');
  await switchTo('preview-team');
  await pane.waitFor({ state: 'hidden' });
  await resize(910);
  await page.waitForFunction(() => window.innerWidth < 1000);
  await openBrowser();
  await pane.and(page.locator('[data-workspace-mode="drawer"]')).waitFor().catch(async err => {
    console.log('drawer diagnostics', await page.evaluate(() => [innerWidth, document.querySelector('[data-workspace-mode]')?.getAttribute('data-workspace-mode'), location.pathname]), errors);
    throw err;
  });
  await at(url);
  await pane.getByLabel('关闭网页预览').click();
  await pane.waitFor({ state: 'hidden' });
  await openBrowser();
  await address.waitFor();
  assert.notEqual((await page.evaluate(() => window.clab.browserState())).url, url);
  assert.equal(await page.evaluate(() => localStorage.getItem('clab.workspace-tab')), 'git');
  assert.deepEqual(fileCalls, []);
  console.log('PASS per-chat URLs, drawer, close, no group filesystem load or changes to direct workspace tab');
  assert.equal((await current()).tabs.length, 1);
  await pane.locator('[data-browser-close-tab]').click();
  await pane.waitFor({ state: 'hidden' });
  console.log('PASS last blank tab closes preview');
  await page.evaluate(() => localStorage.setItem('clab.link-open-mode', 'system'));
  await page.locator('a[href="' + url + '"]').first().click();
  await electron.evaluate(async (_, expected) => {
    for (let step = 0; step < 40 && globalThis.external !== expected; step++)await new Promise(resolve => setTimeout(resolve, 50));
    if (globalThis.external !== expected) throw Error('System browser preference was not respected');
  }, url);
  assert.equal(await pane.count(), 0);
  // This fixture uses an external loopback host. Authenticate its main-process
  // document request just as page.context().route does for renderer requests.
  await electron.evaluate((_, { local, headers }) => {
    const original = globalThis.fetch;
    globalThis.fetch = (input, init) => String(input).startsWith(local + '/api/chat/document?')
      ? original(input, { ...init, headers }) : original(input, init);
  }, { local, headers });
  const fileCard = page.locator('#msg-preview-team-reply [data-answer-document-card]');
  await fileCard.locator('.tc-icon-btn').click();
  await page.getByRole('menuitem', { name: '内置浏览器', exact: true }).click();
  const waitForFile = async (color = 'teal') => {
    await pane.locator('[data-browser-viewport]').waitFor();
    await page.waitForFunction(async () => {
      const state = await window.clab.browserState();
      return !state.loading && state.title === 'File preview' && state.localFile === 'scene.html';
    });
    // Inspect the actual, visible child of the main window. A popup or blank
    // workspace with a valid title must not pass this check.
    const result = await electron.evaluate(async ({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows();
      // Bounds arrive from the renderer's first ResizeObserver frame, after navigation on fast loads.
      const children = () => windows[0].contentView.children;
      const find = () => children().find(v => v.getVisible() && v.getBounds().height && v.webContents?.getURL().startsWith('clab-preview:'));
      for (let i = 0; i < 40 && !find(); i++) await new Promise(resolve => setTimeout(resolve, 50));
      const view = find();
      if (!view) throw Error('No visible file view ' + JSON.stringify(children().map(v =>
        [v.getVisible(), v.getBounds(), v.webContents?.getURL().split(':')[0]])));
      const state = await view.webContents.executeJavaScript(`(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const canvas = document.querySelector('canvas');
        const box = canvas.getBoundingClientRect();
        return [document.body.style.background, typeof window.clab, typeof window.require, typeof window.privateLoaded,
          canvas.width, canvas.height, [innerWidth, innerHeight, box.x, box.y, box.width, box.height]];
      })()`);
      return [windows.length, ...state];
    });
    const bounds = result.pop();
    const [width, height, x, y, w, h] = bounds;
    assert.ok(w > 0 && h > 0 && x >= -1 && y >= -1 && x + w <= width + 1 && y + h <= height + 1 &&
      Math.abs(w / h - 16 / 9) < 0.01, 'Canvas should fit the viewport ' + JSON.stringify(bounds));
    assert.deepEqual(result, [1, color, 'undefined', 'undefined', 'undefined', 1920, 1080]);
    return (await current()).activeTab;
  };
  const fileTab = await waitForFile();
  await pane.getByLabel('最小化网页预览').click();
  await pane.waitFor({ state: 'hidden' });
  await fileCard.locator('.tc-delivery-main').click();
  assert.equal(await waitForFile(), fileTab);
  assert.equal(await page.evaluate(() => window.clab.browserLoad('file:///scene.html')), false);
  assert.equal(await page.evaluate(() => window.clab.chatFileAction('preview-team-reply', 'not-cited.html', 'browser')), false);
  await pane.locator('[data-browser-new]').click();
  await pane.locator('[data-browser-close-tab]').nth(1).click();
  assert.equal(await waitForFile(), fileTab);
  await pane.getByLabel('最小化网页预览').click();
  await pane.waitFor({ state: 'hidden' });
  await writeFile(path.join(directory, 'vendor/scene.js'), 'window.sceneColor = "navy"');
  await fileCard.locator('.tc-delivery-main').click();
  await page.waitForFunction(async previous => (await window.clab.browserState()).activeTab !== previous, fileTab);
  await waitForFile('navy');
  assert.equal((await current()).tabs.length, 1);
  await writeFile(path.join(directory, 'vendor/scene.js'), 'window.sceneColor = "teal"');
  await pane.locator('[data-browser-close-tab]').click();
  await pane.waitFor({ state: 'hidden' });
  assert.ok(!(await current()).tabs.some(t => t.id === fileTab));
  console.log('PASS chat file menu opens an isolated native tab inline, minimize and reopen reuse it, invalid sources rejected');
  await resize(1310);
  await switchTo('shared');
  const workspace = page.locator('[data-workspace-toggle]');
  await workspace.waitFor();
  if (await workspace.getAttribute('data-workspace-toggle') === 'expand') await workspace.click();
  await pane.getByRole('tab', { name: '浏览器' }).click();
  await address.fill(url + '/direct');
  await address.press('Enter');
  await at(url + '/direct');
  // A renderer screenshot cannot tell whether Electron is drawing the native
  // web page over Settings. Check the view itself and its identity on return.
  const directView = visible => electron.evaluate(async ({ BrowserWindow }, { address, visible }) => {
    const main = BrowserWindow.getAllWindows()[0];
    for (let i = 0; i < 40; i++) {
      const view = main.contentView.children.find(child => child.webContents?.getURL() === address);
      if (view?.getVisible() === visible) return view.webContents.id;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Expected native preview visibility: ' + visible);
  }, { address: url + '/direct', visible });
  const viewId = await directView(true);
  await page.locator('[data-nav-rail]').getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.locator('[data-settings-modal]');
  await modal.waitFor();
  assert.equal(await directView(false), viewId);
  await modal.locator('[data-settings-section="appearance"]').click();
  await modal.locator('[data-settings-panel="appearance"]').waitFor();
  assert.equal(await directView(false), viewId);
  await modal.locator('[data-settings-close]').click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await directView(true), viewId);
  console.log('PASS settings covers the native view across sections and restores the same preview');
  await pane.locator('[data-browser-close-tab]').click();
  await pane.waitFor({ state: 'hidden' });
  assert.notEqual((await current()).url, url + '/direct');
  assert.deepEqual(errors, []);
  console.log('PASS group system-browser preference and direct conversation workspace browser');

  // Imported messages have no chat.db message id. Exercise the same IPC and actual preview tab.
  const { upsertConversation } = await import('../server/library/store.ts');
  const key = 'claude:local-preview';
  const reply = '**交付** [演示](scene.html)，[报告](.tmp/demo/report.md)，截图 preview.png。参见 [网页](' + url + '/local)。';
  upsertConversation({ conv_key: key, source: 'claude', source_id: 'local-preview', agent: 'claude',
    title: '本机预览', project_dir: directory, message_count: 2, created_at: Date.now(), updated_at: Date.now() }, [
    { seq: 0, role: 'user', author: null, content: '见 [说明](.tmp/demo/notes.txt)', ts: null },
    { seq: 1, role: 'assistant', author: null, content: '交付', segments: [{ kind: 'text', text: reply }], ts: null },
  ]);
  await page.evaluate(() => localStorage.setItem('clab.link-open-mode', 'in-app'));
  await page.goto(local + '/?conversation=' + encodeURIComponent(key), { waitUntil: 'networkidle' });
  const history = page.locator('[data-library-detail]');
  await history.locator('[data-format="PNG"]').waitFor();
  assert.deepEqual(await history.locator('[data-answer-document-card]').evaluateAll(cards =>
    cards.map(c => c.dataset.format)), ['TXT', 'HTML', 'MD', 'PNG']);
  await history.locator('a[data-clab-file]').nth(3).waitFor({ timeout: 5000 });
  assert.equal(await history.locator('a[data-clab-file]').count(), 4);
  const fileStatus = (seq, source) => fetch(local + '/api/chat/document?' +
    new URLSearchParams({ messageId: 'library-file:' + seq + ':' + key, source }), { headers }).then(r => r.status);
  assert.equal(await fileStatus(0, '.tmp/demo/notes.txt'), 200);
  assert.equal(await fileStatus(0, 'scene.html'), 404);
  assert.equal(await fileStatus(2, 'scene.html'), 404);
  await history.locator('a[href="' + url + '/local"]').first().click();
  await at(url + '/local');
  await pane.locator('[data-browser-close-tab]').click();
  await pane.waitFor({ state: 'hidden' });
  await history.locator('a[data-clab-file]').filter({ hasText: '演示' }).click();
  const localTab = await waitForFile();
  await pane.getByLabel('最小化网页预览').click();
  await pane.waitFor({ state: 'hidden' });
  await history.locator('[data-format="HTML"] .tc-delivery-main').click();
  assert.equal(await waitForFile(), localTab);
  await pane.locator('[data-browser-close-tab]').click();
  await pane.waitFor({ state: 'hidden' });
  await history.locator('[data-format="MD"] .tc-icon-btn').click();
  await page.getByRole('menuitem', { name: '添加到对话框' }).click();
  await page.locator('[data-local-composer] [data-attachment$="report.md"]').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS local rich text, original file references, inline HTML preview and per-message isolation');

  const { resolveLibraryImage } = await import('../server/library/images.ts');
  const previousConfig = process.env.QODER_CONFIG_DIR;
  try {
    process.env.QODER_CONFIG_DIR = path.join(directory, 'qoder');
    const project = path.join(directory, 'work');
    const thread = { source: 'qoder', project_dir: project, source_id: 'fixture' };
    const folder = path.join(process.env.QODER_CONFIG_DIR, 'tmp', project.replace(/[\\/:]/g, '-'), 'images', thread.source_id);
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, 'attachment.png');
    await writeFile(file, await readFile(path.join(directory, 'other/preview.png')));
    const msg = { role: 'user', content: '附件引用：\n- 文件：' + file };
    assert.equal(resolveLibraryImage(thread, msg, file)?.mime, 'image/png');
    assert.equal(resolveLibraryImage({ ...thread, source_id: 'other' }, msg, file), null);
    assert.equal(resolveLibraryImage({ ...thread, project_dir: path.join(directory, 'other') }, msg, file), null);
    assert.equal(resolveLibraryImage(thread, { ...msg, role: 'assistant' }, file), null);
    assert.equal(resolveLibraryImage(thread, { ...msg, content: '未引用' }, file), null);
    console.log('PASS Qoder cached images require the original project, thread and user reference');
  } finally {
    if (previousConfig === undefined) delete process.env.QODER_CONFIG_DIR;
    else process.env.QODER_CONFIG_DIR = previousConfig;
  }
} finally {
  await electron?.close();
  site.closeAllConnections();
  site.close();
  await close();
}
