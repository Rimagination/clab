// Run with node --import tsx scripts/verify-workspace-quote.mjs [--ui].
// The UI fixture uses a disposable local workspace and simulated desktop IPC.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lastTerminalError, pageQuote, workspaceQuote } from '../src/lib/workspace-quote.ts';

const nav = { workspaceId: 'shared', activeTab: 'page', title: 'Reference page',
  url: 'https://fixture:secret@example.test/help?code=private#fragment', loading: false };
const pageExcerpt = pageQuote(nav, nav, 'shared', false);
assert.match(pageExcerpt, /Reference page\n> https:\/\/example.test\/help$/);
assert.doesNotMatch(pageExcerpt, /private|fragment|fixture|secret/);
for (const changed of [{ activeTab: 'other' }, { workspaceId: 'other' }, { loading: true }, { url: 'about:blank' },
  { localFile: 'private' }, { title: 'changed' }]) {
  assert.equal(pageQuote(nav, { ...nav, ...changed }, 'shared', false), undefined);
}
assert.equal(pageQuote(nav, null, 'shared', false), undefined);
assert.equal(pageQuote(nav, nav, 'other', false), undefined);
const selected = workspaceQuote('selection', 'API_KEY=not-for-chat\nAuthorization: Bearer do-not-send\n' +
  'Cookie: id=private\nfoo --password "private"\n{"access_token":"private"}\nnext\r\n/run a', true);
assert.doesNotMatch(selected, /not-for-chat|do-not-send|private/);
assert.match(selected, /> next\n> \/run a$/);
assert.equal(workspaceQuote('selection', '-----BEGIN PRIVATE KEY-----\nprivate', false), undefined); // secret-scan:ignore Header-only redaction fixture, no key material.
assert.match(workspaceQuote('selection', 'a'.repeat(8200), true), /first 8,000 characters/);
assert.deepEqual(lastTerminalError(['Error: old', 'ok', 'TypeError: failed', '  at main', 'next command']), {start:2,end:3});
assert.deepEqual(lastTerminalError(['src/view.ts(8,2): error TS1234: wrong', 'done']), {start:0,end:0});
assert.equal(lastTerminalError(['echo Error: sample', '0 errors']), undefined);
console.log('PASS scoped web references, redaction, length and diagnostic matching');

if (process.argv.includes('--ui')) {
  const { chromium } = await import('playwright-core');
  const { resolveChromePath } = await import('./lib/chrome.mjs');
  const { collaborationHost } = await import('./lib/collaboration-host.mjs');
  const { headers, directory, db, local, close, calls } = await collaborationHost();
  let browser;
  try {
    const cwd = join(directory, 'preview');
    await mkdir(cwd);
    await writeFile(join(cwd, 'example.txt'), 'before\nline two\nline three\nafter');
    await writeFile(join(cwd, 'guide.md'), 'A selected **markdown excerpt**.');
    await writeFile(join(cwd, 'report.xlsx'), '');
    db.updateSession('shared', { cwd });
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    const errors = [];
    const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1410, height: 870 }, serviceWorkers: 'block' });
    page.on('pageerror', err => { errors.push(err.message); console.error('Page error', err.message); });
    page.setDefaultTimeout(8000);
    await page.route('**/*', r => r.request().url().startsWith(local + '/') ? r.continue() : r.abort());
    await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, r => r.fulfill({ json: { models: [] } }));
    await page.route('**/api/fs/read?*report.xlsx', r => r.fulfill({ json: { kind:'office', size:320,
      office: { kind:'spreadsheet', sections:[{ title:'Inventory', rows:[['units', '12']] }], limited:false } } }));
    await page.addInitScript(({ nav, cwd }) => {
      localStorage.setItem('clab.workspace-tab', 'files');
      let current = nav;
      window.clab = {
        setTheme() {},
        browserWorkspace(id) { current = { ...nav, workspaceId: id }; },
        browserLoad: async () => true,
        browserState: async () => ({ ...current, tabs: [{ id: nav.activeTab, title: nav.title, url: nav.url }] }),
        terminalStart: async () => ({ ok: true, reused: true }),
        terminalState: async () => ({ cwd, running: true, pty: location.search.includes('pty'), shell: 'fixture', cols: 100, rows: 9 }),
        terminalOutput: async () => 'old output\r\nTypeError: sample --password terminal-secret\r\n    at main\r\nnext command\r\n',
      };
      window.changeQuoteTarget = id => { current.activeTab = id; };
    }, { nav, cwd });
    await page.goto(local + '/chat/shared');
    const toggle = page.locator('[data-workspace-toggle]');
    await toggle.waitFor({state:'attached'}).catch(async err => {
      console.log('Workspace diagnostics', page.url(), (await page.locator('body').innerText()).slice(0, 500));
      throw err;
    });
    if (await toggle.getAttribute('data-workspace-toggle') === 'expand') await toggle.click();
    const panel = page.locator('aside[data-workspace-mode]');
    const draft = page.locator('t-chat-sender textarea').first();
    await draft.fill('keep draft');
    await panel.getByText('example.txt', { exact:true }).click();
    await panel.locator('[data-quote-lines]').evaluate(pre => {
      const range = document.createRange();
      range.setStart(pre.firstChild, 7);
      range.setEnd(pre.firstChild, 26);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await panel.getByRole('button', {name:'引用选区'}).click();
    const file = await draft.inputValue();
    assert.match(file, /^keep draft[\s\S]*example.txt#L2-L3\n> line two\n> line three$/);
    assert.doesNotMatch(file, /before|after/);
    for (const [name, selector, check] of [
      ['report.xlsx', '[data-office-preview] td', /report.xlsx \/ Inventory\n> units$/],
      ['guide.md', '[data-markdown-preview] strong', /guide.md\n> markdown excerpt$/],
    ]) {
      await panel.locator('[data-file-preview-close]').click();
      await panel.getByText(name, { exact:true }).click();
      await panel.locator(selector).first().evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await panel.getByRole('button', {name:'引用选区'}).click();
      assert.match(await draft.inputValue(), check);
    }
    await panel.getByRole('tab', { name: '浏览器' }).click();
    const reference = panel.locator('[data-browser-quote]');
    await reference.click();
    await panel.getByText('网页已加入草稿').waitFor();
    const withPage = await draft.inputValue();
    assert.ok(withPage.startsWith(file) && withPage.endsWith(pageExcerpt));
    await page.evaluate(() => window.changeQuoteTarget('new-tab'));
    await reference.click();
    await panel.getByText(/页面已变化/).waitFor();
    assert.equal(await draft.inputValue(), withPage);
    console.log('PASS file lines, spreadsheet and Markdown selections, scoped page reference and preserved drafts');
    for (const pty of [false, true]) {
      if (pty) await page.goto(local + '/chat/shared?pty=1');
      const toggleTerminal = page.locator('[data-terminal-toggle]');
      if (await toggleTerminal.getAttribute('aria-expanded') !== 'true') await toggleTerminal.click();
      const drawer = page.locator('#conversation-terminal');
      await drawer.locator(pty ? '[data-terminal-host] .xterm' : 'pre').waitFor();
      await drawer.getByText(/TypeError: sample/).first().waitFor();
      const before = await draft.inputValue();
      await drawer.locator('[data-terminal-locate-error]').click();
      await drawer.getByRole('button', { name: '引用终端选区' }).click();
      const after = await draft.inputValue();
      assert.ok(after.startsWith(before));
      assert.match(after.slice(before.length), /TypeError: sample[\s\S]*at main/);
      assert.doesNotMatch(after, /terminal-secret|old output|next command/);
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(errors, []);
    console.log('PASS pipe and PTY error selection, no credentials or neighbouring commands copied, no model calls');
  } finally {
    await browser?.close();
    await close();
  }
}
