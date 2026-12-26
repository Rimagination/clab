import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { _electron, chromium } from 'playwright-core';
import { pickEnum } from './lib/enum-select.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const token = randomUUID();
process.env.CLAB_LOCAL_TOKEN = token;
process.env.CLAB_HOST = '127.0.0.1';
process.env.CLAB_AUTO_REFLECT = '0';
process.env.PORT = '0';

const repo = path.join(process.env.CLAB_DATA_DIR, 'fixture-repo');
await fs.mkdir(repo);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const commit = label => git(repo, '-c', 'user.name=Clab Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', label);
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'config', 'core.autocrlf', 'false');
await fs.writeFile(path.join(repo, 'README.md'), 'first base\n');
git(repo, 'add', 'README.md');
commit('first base');
git(repo, 'branch', 'first-base');
await fs.writeFile(path.join(repo, 'README.md'), 'latest base\n');
git(repo, 'add', 'README.md');
commit('latest base');

const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
registry.needsProbe = () => false;
registry.prewarm = () => {};
registry.probeAll = async () => [];
const executing = new Set();
let release;
const bothStarted = new Promise(resolve => { release = resolve; });
registry.stream = async function* (agentId, ctx) {
  if (!['codex', 'claude'].includes(agentId) || !ctx.cwd?.startsWith(process.env.CLAB_DATA_DIR)) {
    throw Error('Unexpected fixture run');
  }
  executing.add(agentId);
  if (executing.size === 2) release();
  await bothStarted;
  await fs.writeFile(path.join(ctx.cwd, agentId + '.txt'), agentId);
  yield { type: 'text', content: 'Fixture result\nCLAB_TASK_RESULT: done' };
  yield { type: 'done' };
};

const server = startServer();
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
let page;
async function request(route, method = 'GET', body) {
  const response = await fetch(base + route, { method, headers: { 'x-clab-token': token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
}

try {
  const { project } = await request('/api/projects', 'POST', { cwd: repo, name: 'Workspace fixture' });
  const projectRoute = '/api/projects/' + project.id;
  assert.ok((await request(projectRoute + '/task-branches')).branches.includes('refs/heads/first-base'));
  const { task: first } = await request(projectRoute + '/tasks', 'POST', { title: 'First independent task' });
  const { task: second } = await request(projectRoute + '/tasks', 'POST', { title: 'Second independent task' });
  await Promise.all([
    request('/api/tasks/' + first.id + '/run', 'POST', { agentId: 'codex', baseRef: 'refs/heads/first-base' }),
    request('/api/tasks/' + second.id + '/run', 'POST', { agentId: 'claude' }),
  ]);
  let firstRun, secondRun;
  for (let i = 0; i < 80; i++) {
    const { tasks } = await request(projectRoute + '/tasks');
    firstRun = tasks.find(task => task.id === first.id).runs[0];
    secondRun = tasks.find(task => task.id === second.id).runs[0];
    if (firstRun.status !== 'running' && secondRun.status !== 'running') break;
    await wait(150);
  }
  assert.equal(firstRun.status, 'review', JSON.stringify(firstRun));
  assert.equal(secondRun.status, 'review', JSON.stringify(secondRun));
  assert.notEqual(firstRun.sessionId, secondRun.sessionId);
  assert.notEqual(firstRun.workspace, secondRun.workspace);
  assert.equal(await fs.readFile(path.join(firstRun.workspace, 'README.md'), 'utf8'), 'first base\n');
  assert.equal(await fs.readFile(path.join(secondRun.workspace, 'README.md'), 'utf8'), 'latest base\n');

  const endpoint = (taskId, sessionId, file = 'README.md') => '/api/tasks/' + taskId +
    '/workspace-file?' + new URLSearchParams({ sessionId, path: file });
  const firstFile = endpoint(first.id, firstRun.sessionId);
  const secondFile = endpoint(second.id, secondRun.sessionId);
  const invalid = await fetch(base + endpoint(first.id, secondRun.sessionId), { headers: { 'x-clab-token': token } });
  assert.equal(invalid.status, 404);
  const outside = await fetch(base + endpoint(first.id, firstRun.sessionId, '../../outside.txt'), { headers: { 'x-clab-token': token } });
  assert.equal(outside.status, 404);
  const largeText = 'x'.repeat(130_000) + '\n';
  const original = await request(firstFile);
  assert.equal((await request(firstFile, 'PUT', { content: largeText, revision: original.revision })).content, largeText);
  const updated = await request(firstFile);
  await request(firstFile, 'PUT', { content: original.content, revision: updated.revision });

  browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  page = await browser.newPage({ viewport: { width: 1536, height: 960 }, extraHTTPHeaders: { 'x-clab-token': token } });
  await page.goto(base + '/projects/' + project.id);
  await page.locator('[data-project-task-row="' + first.id + '"] [data-project-task-open-chat]').click();
  const workspace = page.locator('[data-tc-column="workspace"]');
  const trigger = page.locator('[data-project-task-switcher] [aria-haspopup="listbox"]');
  const edit = async () => {
    await workspace.getByRole('tab', { name: '文件', exact: true }).click();
    await workspace.getByText('README.md', { exact: true }).click();
    await workspace.getByRole('button', { name: '编辑', exact: true }).click();
    return workspace.getByRole('textbox', { name: '编辑项目文件' });
  };
  const firstEditor = await edit();
  assert.equal(await firstEditor.inputValue(), 'first base\n');
  await firstEditor.fill('first task draft\n');
  await pickEnum(trigger, second.id);
  await page.waitForURL('**/chat/' + secondRun.sessionId + '?*');
  const secondEditor = await edit();
  assert.equal(await secondEditor.inputValue(), 'latest base\n');
  await secondEditor.fill('second task saved\n');
  await workspace.getByRole('button', { name: '保存', exact: true }).click();
  await workspace.getByText('已保存', { exact: true }).waitFor();
  assert.equal((await request(secondFile)).content, 'second task saved\n');

  await fs.writeFile(path.join(firstRun.workspace, 'README.md'), 'updated by another editor\n');
  await pickEnum(trigger, first.id);
  await page.waitForURL('**/chat/' + firstRun.sessionId + '?*');
  assert.equal(await (await edit()).inputValue(), 'first task draft\n');
  await workspace.getByRole('button', { name: '保存', exact: true }).click();
  await workspace.getByRole('alert').filter({ hasText: '文件已有新改动' }).waitFor();
  assert.equal((await request(firstFile)).content, 'updated by another editor\n');

  await workspace.getByRole('tab', { name: '改动', exact: true }).click();
  await workspace.getByText('codex.txt', { exact: true }).waitFor();
  assert.equal(await workspace.getByText('claude.txt', { exact: true }).count(), 0);
  if (process.env.CLAB_TEST_SCREENSHOT) await page.screenshot({ path: process.env.CLAB_TEST_SCREENSHOT });

  await page.setViewportSize({ width: 900, height: 820 });
  await workspace.waitFor({ state: 'hidden' });
  await trigger.click();
  const option = page.getByRole('option', { name: second.title });
  await option.waitFor();
  const optionBounds = await option.boundingBox();
  assert.ok(optionBounds && optionBounds.x >= 0 && optionBounds.x + optionBounds.width <= 900);
  await option.click();
  await page.waitForURL('**/chat/' + secondRun.sessionId + '?*');
  console.log('Project task workspaces passed: parallel worktrees, branch selection, switcher, scoped files, draft recovery, conflict handling and Git diff.');

  if (process.argv.includes('--native')) {
    const profile = path.join(process.env.CLAB_DATA_DIR, 'electron-profile');
    await fs.mkdir(profile);
    const env = { ...process.env, CLAB_USER_DATA_DIR: profile, CLAB_DATA_DIR: profile, CLAB_EXISTING_SERVER_URL: base,
      CLAB_SAFE_GRAPHICS: '1', CLAB_TERMINAL_NO_PTY: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const electron = await _electron.launch({ args: ['.'], env, timeout: 25_000 });
    try {
      const desktop = await electron.firstWindow();
      await desktop.waitForFunction(() => !!window.clab?.terminalStart);
      const terminals = [[firstRun.sessionId, firstRun.workspace, 'first-workspace-marker'],
        [secondRun.sessionId, secondRun.workspace, 'second-workspace-marker']];
      assert.deepEqual(await desktop.evaluate(async terminals => {
        return Promise.all(terminals.map(async ([id, cwd, marker]) => {
          const start = await window.clab.terminalStart(cwd, true, id);
          window.clab.terminalInput('echo ' + marker, id);
          return start.ok;
        }));
      }, terminals), [true, true]);
      await desktop.waitForFunction(async terminals => (await Promise.all(terminals.map(async ([id, , marker]) =>
        (await window.clab.terminalOutput(id)).includes(marker)))).every(Boolean), terminals);
      const output = await desktop.evaluate(async terminals => {
        return Promise.all(terminals.map(([id]) => window.clab.terminalOutput(id)));
      }, terminals);
      assert.ok(!output[0].includes(terminals[1][2]) && !output[1].includes(terminals[0][2]));
      await desktop.evaluate(id => window.clab.terminalKill(id), firstRun.sessionId);
      assert.ok((await desktop.evaluate(id => window.clab.terminalState(id), secondRun.sessionId)).running);

      const preview = async (id, label) => {
        const url = base + '/api/health?' + label;
        await desktop.evaluate(async ({ id, url }) => {
          window.clab.browserWorkspace(id);
          return window.clab.browserLoad(url);
        }, { id, url });
        await desktop.waitForFunction(async url => (await window.clab.browserState()).url === url, url);
      };
      await preview(firstRun.sessionId, 'first-task');
      await preview(secondRun.sessionId, 'second-task');
      await desktop.evaluate(id => window.clab.browserWorkspace(id), firstRun.sessionId);
      await desktop.waitForFunction(async url => (await window.clab.browserState()).url === url, base + '/api/health?first-task');
      const navigation = await electron.evaluate(({ BrowserWindow, shell }, target) => {
        const original = shell.openExternal;
        let external;
        let prevented = false;
        shell.openExternal = async url => { external = url; };
        try {
          BrowserWindow.getAllWindows()[0].webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, target);
          return { external, prevented };
        } finally {
          shell.openExternal = original;
        }
      }, 'https://example.invalid/pull/1');
      assert.deepEqual(navigation, { external: 'https://example.invalid/pull/1', prevented: true });
      console.log('Electron passed: two scoped terminals remained active and isolated, and switching workspaces restored their preview URLs.');

      const { createMessage } = await import('../server/db.ts');
      const link = base + '/api/health?chat-preview';
      createMessage({ id: randomUUID(), session_id: firstRun.sessionId, role: 'assistant', author_agent_id: 'codex',
        content: '页面在 [预览测试链接](' + link + ')。', created_at: new Date().toISOString() });
      await desktop.context().route(base + '/api/**', route => route.continue({
        headers: { ...route.request().headers(), 'x-clab-token': token },
      }));
      await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(920, 680));
      await desktop.goto(base + '/projects/' + project.id);
      await desktop.locator('[data-project-task-row="' + first.id + '"] [data-project-task-open-chat]').click();
      await desktop.waitForURL('**/chat/' + firstRun.sessionId + '?*');
      await desktop.locator('a[href="' + link + '"]').click({ timeout: 8000 });
      await desktop.waitForFunction(async url => (await window.clab.browserState()).url === url, link);

      const webPreview = desktop.locator('[data-tc-column="workspace"]');
      const maximize = webPreview.getByRole('button', { name: '最大化网页预览' });
      const restore = webPreview.getByRole('button', { name: '还原网页预览' });
      const minimize = webPreview.getByRole('button', { name: '最小化网页预览' });
      const close = webPreview.getByRole('button', { name: '关闭网页预览' });
      await maximize.click();
      await webPreview.and(desktop.locator('[data-workspace-mode="focused"]')).waitFor();
      await restore.click();
      await webPreview.and(desktop.locator('[data-workspace-mode="drawer"]')).waitFor();
      await minimize.click();
      await webPreview.waitFor({ state: 'hidden' });
      assert.equal((await desktop.evaluate(() => window.clab.browserState())).url, link);
      await desktop.locator('[data-workspace-toggle="expand"]').click();
      await close.click();
      await webPreview.waitFor({ state: 'hidden' });
      await desktop.waitForFunction(async () => (await window.clab.browserState()).url === '');
      await desktop.locator('[data-workspace-toggle="expand"]').click();
      assert.equal(await webPreview.getByRole('textbox', { name: '预览地址' }).inputValue(), '');
      console.log('Electron chat link preview passed: narrow drawer, maximize and restore, minimize retains the page, close clears it.');

      const detachedWindow = electron.waitForEvent('window');
      assert.equal(await desktop.evaluate(id => window.clab.openConversationWindow(id, false), firstRun.sessionId), true);
      const detached = await detachedWindow;
      await detached.waitForFunction(() => window.clab && !window.clab.browserLoad);
      await electron.evaluate(({ shell }) => {
        const original = shell.openExternal;
        shell.openExternal = async url => {
          globalThis.previewExternalUrl = url;
          shell.openExternal = original;
        };
      });
      assert.equal(await detached.evaluate(url => window.clab.externalOpen(url), link), true);
      assert.equal(await electron.evaluate(() => globalThis.previewExternalUrl), link);
    } finally {
      await electron.close();
    }
  }
} catch (error) {
  if (page) console.error('Workspace UI:', (await page.locator('body').innerText()).slice(-2200));
  throw error;
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
process.exit(0);
