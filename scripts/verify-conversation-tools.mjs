// Production page and API, disposable storage and no calls to real providers.
import './lib/temp-data-dir.ts';
import { closeTestDatabases } from './lib/close-test-databases.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const dir = process.env.CLAB_DATA_DIR;
Object.assign(process.env, { CLAB_EXT_HOME: dir, CLAB_HOST: '127.0.0.1', PORT: '0', CLAB_AUTO_REFLECT: '0' });
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { app } = await import('../server/index.ts');
const { registry } = await import('../server/agents/registry.ts');
const ready = registry.list().filter(a => a.id === 'codex').map(a => ({ ...a, status: { ...a.status, availability: 'ready' } }));
registry.list = () => ready;
registry.probeAll = async () => ready;
registry.prewarm = registry.ensureProbedInBackground = () => {};
registry.needsProbe = () => false;
let sends = 0;
registry.stream = async function* () { sends++; yield { type: 'done' }; };
const root = join(dir, 'fixture');
for (const folder of ['a', 'b']) {
  await mkdir(join(root, folder), { recursive: true });
  await writeFile(join(root, folder, 'result.csv'), 'name,amount\n' + folder + ',10');
}
await writeFile(join(root, 'hidden.md'), 'never linked');
await writeFile(join(dir, 'external.md'), 'unrelated');
const stamp = i => new Date(1710000000000 + i * 1000).toISOString();
for (const id of ['main', 'other']) {
  db.createSession({ id, title: 'Transcript ' + id, agent_id: 'codex', model: '', cwd: root, kind: 'direct',
    created_at: stamp(0), updated_at: stamp(2100) });
  const history = [];
  for (let i = 0; i < (id === 'main' ? 2000 : 2); i++) {
    const role = i % 2 ? 'assistant' : 'user';
    let content = (role === 'user' ? 'Question ' : 'Reply ') + i;
    if (i === 25 || i === 1777) content += ' · 核对 [A+B] ' + i;
    if (i === 73 || i === 1801) content += '\n\n[春季结果](a/result.csv)';
    if (i === 1203) content += '\n\n[秋季结果](b/result.csv)\n\n[不可用](../external.md)\n\n~~~txt\n[示例](hidden.md)\n~~~';
    const blocks = role === 'assistant' ? JSON.stringify([
      { type: 'text', id: 'body', text: content },
      ...(i === 1203 ? [{ type: 'tool', id: 'tool', toolId: 'test', name: 'check', output: 'tool-only-needle', status: 'completed' },
        { type: 'thinking', id: 'thinking', text: 'thought-only-needle' }] : []),
    ]) : null;
    history.push({ session_id: id, id: id + i, role, content, blocks, created_at: stamp(i) });
  }
  db.createMessages(history);
}
const server = app.listen(0, '127.0.0.1');
if (!server.listening) await once(server, 'listening');
const browser = await chromium.launch({ executablePath: resolveChromePath() });
const page = await browser.newPage({ viewport: { width: 1240, height: 800 }, reducedMotion: 'reduce' });
page.setDefaultTimeout(11000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
await page.route('**/api/agents/*/models', route => route.fulfill({ json: { models: [] } }));
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/chat/main`);
  const sender = page.locator('t-chat-sender textarea');
  await page.locator('[data-history-slot="main1999"]').waitFor({ state: 'attached' });
  await sender.fill('保留原草稿');
  await page.keyboard.press('Control+f');
  const find = page.locator('[data-chat-find] input');
  const visible = async id => {
    const anchor = page.locator('[data-history-slot="main' + id + '"][data-chat-located]');
    await anchor.locator('[data-answer-markdown]').waitFor();
    await page.waitForFunction(id => {
      const rect = document.querySelector('[data-history-slot="main' + id + '"]')?.getBoundingClientRect();
      const area = document.querySelector('[data-chat-scroll]').getBoundingClientRect();
      return rect && rect.top >= area.top - 2 && rect.top < area.bottom;
    }, id);
  };
  await find.fill('[a+b]');
  await visible(1777);
  assert.equal(await page.locator('[data-chat-find] [role=status]').innerText(), '1 / 2');
  await find.press('Enter');
  await visible(25);
  await find.press('Shift+Enter');
  await visible(1777);
  for (const text of ['tool-only-needle', 'thought-only-needle']) {
    await find.fill(text);
    await page.locator('[data-chat-find]').getByText('没有匹配的消息', { exact: true }).waitFor();
  }
  await find.press('Escape');
  await find.waitFor({ state: 'detached' });
  const openFiles = async () => {
    await page.locator('[data-chat-more] summary').first().click();
    await page.locator('[data-show-chat-files]').first().click();
  };
  await openFiles();
  const panel = page.locator('[data-conversation-files]:visible').first();
  const rows = panel.locator('[data-chat-file-row]');
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(), 2);
  if (process.env.CLAB_CHAT_CAPTURE) await panel.screenshot({ path: process.env.CLAB_CHAT_CAPTURE + '-files.png' });
  assert.match(await panel.innerText(), /共 2 条回复引用/);
  assert.doesNotMatch(await panel.innerText(), /external\.md|hidden\.md/);
  const query = panel.getByRole('searchbox');
  await query.fill('秋季');
  assert.equal(await rows.count(), 1);
  await panel.getByText('定位回复').click();
  await visible(1203);
  await openFiles();
  await rows.nth(1).waitFor();
  await unlink(join(root, 'b', 'result.csv'));
  await panel.getByLabel('刷新文件').click();
  await panel.getByText('a/result.csv', { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  await panel.getByText('添加到聊天', { exact: true }).click();
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await sender.inputValue(), '保留原草稿');
  await page.getByText('result.csv', { exact: true }).last().waitFor();
  assert.equal(await page.locator('.tc-attachment-strip [data-attachment]').getAttribute('data-attachment'), join(root, 'a', 'result.csv'));
  await page.setViewportSize({ width: 410, height: 740 });
  await page.keyboard.press('Control+f');
  await find.fill('核对');
  await visible(1777);
  assert.ok(await page.locator('[data-chat-find]').evaluate(n => n.scrollWidth <= n.clientWidth + 1));
  if (process.env.CLAB_CHAT_CAPTURE) await page.screenshot({ path: process.env.CLAB_CHAT_CAPTURE + '-narrow.png' });
  await page.locator('[data-chat-find]').getByText('文件', { exact: true }).click();
  await rows.first().waitFor();
  assert.ok(await rows.first().evaluate(n => n.scrollWidth <= n.clientWidth + 1));
  if (process.env.CLAB_CHAT_CAPTURE) await page.screenshot({ path: process.env.CLAB_CHAT_CAPTURE + '-sheet.png' });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1240, height: 800 });
  await page.keyboard.press('Control+f');
  await find.fill('核对');
  await page.locator('[data-conversation-item="other"] [role=button]').first().click();
  await page.locator('#msg-other1').waitFor();
  await find.waitFor({ state: 'detached' });
  assert.equal(await sender.inputValue(), '');
  assert.equal(await page.locator('.tc-attachment-strip [data-attachment]').count(), 0);
  await page.locator('[data-chat-more] summary').first().click();
  await page.locator('[data-find-in-chat]').first().click();
  assert.equal(await find.inputValue(), '');
  await find.fill('核对');
  await page.locator('[data-chat-find]').getByText('没有匹配的消息', { exact: true }).waitFor();
  assert.equal(sends, 0);
  assert.deepEqual(errors, []);
  console.log('PASS 1000 turns, quoted punctuation, hidden blocks, source jumps, stale and duplicate paths, no send, draft isolation, narrow layout');
} catch (error) {
  console.error(await page.evaluate(() => {
    const area = document.querySelector('[data-chat-scroll]');
    const row = document.querySelector('[data-chat-located]');
    return { path: location.pathname, main: !!document.getElementById('msg-main1777'), other: document.getElementById('msg-other1')?.getBoundingClientRect().toJSON(),
      y: area?.scrollTop, top: area?.getBoundingClientRect().top, bottom: area?.getBoundingClientRect().bottom,
      id: row?.dataset.historySlot, row: row?.getBoundingClientRect().toJSON(),
      panel: document.querySelector('[data-conversation-files]')?.innerText, find: document.querySelector('[data-chat-find]')?.innerText };
  }));
  throw error;
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await closeTestDatabases(dir);
}
