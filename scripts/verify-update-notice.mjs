// Exercise the production renderer with an isolated desktop IPC bridge. No release is downloaded.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

process.env.CLAB_WEB_DIR = resolve('dist');
const { local, headers, close } = await collaborationHost();
let browser;
try {
  browser = await chromium.launch({ executablePath: resolveChromePath() });
  const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1140, height: 750 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.route('**/*', route => route.request().url().startsWith(local + '/') ? route.continue() : route.abort());
  await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route => route.fulfill({ json: { models: [] } }));
  await page.addInitScript(() => {
    let current = { phase: 'idle', supported: true, currentVersion: '0.1.0' };
    const listeners = new Set();
    window.calls = [];
    window.pushUpdate = patch => {
      current = { ...current, ...patch };
      for (const listener of listeners) listener(current);
    };
    window.clab = { setTheme() {}, update: {
      getState: async () => current,
      onStateChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
      check: async () => window.calls.push('check'),
      download: async () => {
        window.calls.push('download');
        window.pushUpdate({ phase: 'downloading', progress: { percent: 45 } });
      },
      quitAndInstall: async () => { window.calls.push('install'); return { ok: true }; },
    }};
  });
  const push = patch => page.evaluate(value => window.pushUpdate(value), patch);
  const calls = () => page.evaluate(() => window.calls);
  const nav = page.locator('[data-nav-update]');
  const banner = page.locator('[data-update-notice]');
  const release = { version: '0.2.0', notes: '测试更新说明', channel: 'stable', size: 21500000,
    fullSize: 140000000, requiresFull: false };
  await page.goto(local);
  await page.locator('[data-nav-rail]').waitFor();
  assert.equal(await nav.count(), 0);
  await push({ phase: 'available', release });
  await nav.locator('svg.lucide-download').waitFor();
  assert.match(await nav.getAttribute('aria-label'), /0\.2\.0/);
  assert.match(await banner.innerText(), /0\.2\.0/);
  await nav.hover();
  await page.locator('.tc-nav-tooltip').filter({ hasText: '0.2.0' }).first().waitFor();
  if (process.env.CLAB_UPDATE_SCREENSHOT) await page.screenshot({ path: process.env.CLAB_UPDATE_SCREENSHOT });
  await nav.click();
  const download = page.locator('[data-update-download]');
  await download.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('section'), 'about');
  assert.deepEqual(await calls(), []);
  await download.click();
  await page.locator('[data-nav-update="downloading"]').waitFor({ state: 'attached' });
  assert.match(await nav.getAttribute('aria-label'), /45%/);
  await push({ phase: 'ready', stagedVersion: '0.2.0' });
  await page.locator('[data-update-phase="ready"]').waitFor();
  await page.keyboard.press('Escape');
  await nav.locator('svg.lucide-rotate-ccw').waitFor();
  assert.deepEqual(await calls(), ['download']);
  await page.setViewportSize({ width: 488, height: 560 });
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.ok(await nav.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
  await nav.focus();
  await nav.press('Enter');
  await page.getByRole('button', { name: '退出并重启' }).click();
  assert.deepEqual(await calls(), ['download', 'install']);
  await page.keyboard.press('Escape');
  await push({ phase: 'available', release: { ...release, requiresFull: true } });
  await banner.click();
  await download.waitFor();
  assert.equal(await page.locator('[data-update-phase="available"] a').count(), 0);
  await download.click();
  await page.locator('[data-update-progress]').waitFor();
  assert.match(await page.locator('[data-update-progress]').innerText(), /EXE/);
  await push({ phase: 'ready', stagedVersion: release.version });
  await page.locator('.tc-update-ready').waitFor();
  assert.match(await page.locator('.tc-update-ready').innerText(), /覆盖安装|install over/);
  await page.keyboard.press('Escape');
  for (const patch of [{ phase: 'latest' }, { phase: 'error', error: { code: 'network' } },
    { phase: 'available', supported: false }]) {
    await push(patch);
    await nav.waitFor({ state: 'detached' });
    assert.equal(await banner.count(), 0);
  }
  assert.deepEqual(await calls(), ['download', 'install', 'download']);
  assert.deepEqual(errors, []);
  console.log('PASS sidebar, tooltip, title bar, opt-in download and restart, narrow keyboard, full package and hidden states');
} finally {
  await browser?.close();
  await close();
}
