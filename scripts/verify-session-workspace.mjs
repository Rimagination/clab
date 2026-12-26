// node --import tsx scripts/verify-session-workspace.mjs
// Local repositories only. GitHub review data is intercepted in the browser.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { pickEnum } from './lib/enum-select.mjs';

const fixture = await mkdtemp(join(tmpdir(), 'clab-session-workspace-'));
const repo = join(fixture, 'repo');
await mkdir(join(repo, 'sub'), { recursive: true });
Object.assign(process.env, { CLAB_DATA_DIR: join(fixture, 'data'), CLAB_HOST: '127.0.0.1', PORT: '0',
  CLAB_WEB_DIR: resolve(process.env.CLAB_TEST_WEB_DIR || 'dist'), CLAB_LOCAL_TOKEN: 'workspace-fixture' });
const { git, createWorktrees } = await import('../server/worktree.ts');
const { rememberWorktree } = await import('../server/worktree-review.ts');
const db = await import('../server/db.ts');
const { runHub } = await import('../server/run-hub.ts');
const { reserveGitWrite } = await import('../server/workspace-activity.ts');
const { startServer } = await import('../server/index.ts');
const { stopScheduler } = await import('../server/scheduler.ts');
async function run(...args) {
  const result = await git(args, repo);
  assert.ok(result.ok, result.stderr);
  return result.stdout.trim();
}
await run('init', '-b', 'main');
await run('config', 'user.name', 'Clab test');
await run('config', 'user.email', 'test@example.invalid');
await run('config', 'commit.gpgsign', 'false');
await writeFile(join(repo, 'note.txt'), 'base');
await run('add', 'note.txt');
await run('commit', '-m', 'baseline');
await run('branch', 'alternate');
await run('remote', 'add', 'origin', 'https://github.com/example/clab-fixture.git');
const server = startServer();
if (!server.listening) await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const auth = { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN };
async function call(route, body, status = 200, method = body ? 'POST' : 'GET') {
  const response = await fetch(origin + route, { method, headers: { ...auth, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body) });
  const data = await response.json();
  assert.equal(response.status, status, route + ' ' + JSON.stringify(data).slice(0, 300));
  return data;
}
const newChat = async (title, cwd = repo) => (await call('/api/sessions', { title, cwd, agentId: 'codex' })).session.id;
const base = id => '/api/sessions/' + id;
function active(sessionId) {
  const runId = 'fixture-' + sessionId;
  runHub.create(runId);
  runHub.publish({ type: 'run_start', runId, sessionId, agentId: 'codex', seq: 1 });
  return () => runHub.publish({ type: 'run_end', runId, seq: 2 });
}
let browser;
try {
  const a = await newChat('A'), b = await newChat('B'), sub = await newChat('Subdirectory', join(repo, 'sub'));
  const local = base(b) + '/workspace-git';
  const { revision, head } = await call(local + '/status');
  for (const id of [a, b, sub]) {
    const finish = active(id);
    await call(local + '/switch', { revision, branch: 'alternate' }, 409);
    await call(local + '/commit', { revision, message: 'unwanted' }, 409);
    assert.equal(await run('branch', '--show-current'), 'main');
    finish();
  }
  const release = reserveGitWrite(repo);
  await call('/api/chat', { sessionId: a, message: 'blocked', cwd: repo }, 409);
  release();
  await call(local + '/switch', { revision, branch: 'alternate' });
  assert.equal(await run('branch', '--show-current'), 'alternate');
  await call(local + '/switch', { revision: (await call(local + '/status')).revision, branch: 'main' });
  console.log('PASS 1: active same session, second session, subdirectory, reverse race and idle switch');

  const file = (name, cwd = repo) => base(b) + '/workspace-file?' + new URLSearchParams({ cwd, path: name });
  const before = await call(file('note.txt'));
  await call(file('note.txt'), { revision: before.revision, content: 'mine' }, 200, 'PUT');
  await call(file('note.txt'), { revision: before.revision, content: 'stale' }, 409, 'PUT');
  await call(file('../outside'), undefined, 404);
  await call(file('note.txt', fixture), undefined, 409);
  assert.equal(await readFile(join(repo, 'note.txt'), 'utf8'), 'mine');
  const independent = await newChat('Independent');
  await call(base(independent) + '/worktree', { cwd: repo, baseBranch: 'missing' }, 409);
  await call(base(independent) + '/worktree', { cwd: repo, head: 'stale' }, 409);
  const end = active(a);
  const isolated = await call(base(independent) + '/worktree', { cwd: repo, baseBranch: 'alternate' }, 201);
  assert.equal((await call(base(independent))).session.cwd, isolated.cwd);
  assert.equal(await readFile(join(isolated.cwd, 'note.txt'), 'utf8'), 'base');
  assert.equal(await readFile(join(repo, 'note.txt'), 'utf8'), 'mine');
  await call('/api/chat', { sessionId: independent, cwd: repo, message: 'stale' }, 409);
  const isoGit = base(independent) + '/workspace-git';
  const status = await call(isoGit + '/status');
  assert.ok(status.managed && !status.inUse && status.head === head);
  await call(isoGit + '/switch', { revision: status.revision, branch: 'alternate' }, 409);
  const { workspaces } = await call('/api/review-workspaces?owner=session&id=' + independent);
  assert.equal(workspaces.length, 1);
  const ws = '/api/review-workspaces/' + workspaces[0].id;
  const blocked = await call(ws + '/merge', { revision: (await call(ws)).revision }, 409);
  assert.match(blocked.error, /正在/);
  end();
  assert.equal((await call(ws + '/continue', {})).sessionId, independent);
  console.log('PASS 3: editor conflict, path scope, worktree creation, isolation, stale requests and merge guard');

  browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  const page = await browser.newPage({ extraHTTPHeaders: auth, viewport: { width: 1450, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true });
  const tab = name => page.getByRole('tab', { name, exact: true });
  await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route => route.fulfill({ json: { models: [] } }));
  let branch = 'main';
  const pr = { number: 41, state: 'OPEN', title: 'Example PR', headRefOid: head, changedFiles: 0, latestReviews: [],
    statusCheckRollup: [{ name: 'CI', conclusion: 'FAILURE' }], baseRefName: 'base', isCrossRepository: false };
  await page.route(/\/pull-requests(?:[/?]|$)/, route => {
    const suffix = new URL(route.request().url()).pathname.split('/pull-requests')[1];
    const detail = { ...pr, headRefName: branch };
    const json = suffix === '' ? [detail] : suffix.endsWith('/files') ? [] : suffix.endsWith('/feedback') ?
      { comments: [{ body: 'Fix marker', author: 'reviewer' }], checks: [{ name: 'CI', outcome: 'FAILURE', details: 'missing marker' }],
        statusCheckRollup: pr.statusCheckRollup } : detail;
    return route.fulfill({ json });
  });
  const finish = active(a);
  await page.goto(origin + '/chat/' + b);
  await page.locator('[data-shared-directory]').waitFor();
  finish();
  await page.locator('[data-shared-directory]').waitFor({ state: 'hidden' });
  await page.locator('[data-workspace-toggle="expand"]').click();
  await tab('文件').click();
  await page.locator('[data-workspace-mode]').getByText('note.txt', { exact: true }).click();
  await button('编辑').click();
  const editor = page.locator('[data-project-file-editor] textarea');
  await editor.fill('my draft');
  await writeFile(join(repo, 'note.txt'), 'external changes');
  await button('保存').click();
  await page.getByText(/文件已有新改动/).waitFor();
  assert.equal(await editor.inputValue(), 'my draft');
  await button('重新读取').click();
  await page.getByRole('dialog').getByRole('button', { name: /重新读取/ }).click();
  await page.waitForFunction(() => document.querySelector('[data-project-file-editor] textarea')?.value === 'external changes');
  await editor.fill('saved from Clab');
  await button('保存').click();
  await page.locator('[data-project-file-editor]').getByText('已保存').waitFor();
  assert.equal(await readFile(join(repo, 'note.txt'), 'utf8'), 'saved from Clab');
  await tab('改动').click();
  async function returnFeedback(target) {
    await target.click();
    const dialog = page.locator('[data-pr-review]');
    await pickEnum(dialog.getByRole('combobox', { name: '打开的 PR' }), '41');
    await dialog.getByRole('button', { name: '交回原任务' }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  await page.locator('t-chat-sender textarea').fill('Keep existing text');
  await returnFeedback(button('审查 GitHub PR'));
  const draft = await page.locator('t-chat-sender textarea').inputValue();
  assert.match(draft, /Keep existing text[\s\S]*missing marker[\s\S]*Fix marker/);
  assert.equal(db.getMessagesBySession(b).length, 0);
  console.log('PASS 4: PR comments and failing checks return to the matching branch, existing draft preserved, no auto-send');
  await button('新建独立工作树').click();
  await button('创建并切换').click();
  const review = page.locator('[data-worktree-review="session"]');
  await review.getByRole('button', { name: /^工作树/ }).click();
  branch = db.getSession(b).cwd.split(/[\\/]/).pop();
  await review.getByRole('button').filter({ hasText: branch }).click();
  branch = 'clab/wt/' + branch;
  await returnFeedback(review.getByRole('button', { name: '审查 GitHub PR' }));
  assert.equal((await page.locator('t-chat-sender textarea').inputValue()).split('Fix marker').length, 3);
  assert.equal(db.getSession(b).cwd === repo, false);
  console.log('PASS 3/4 UI: ordinary chat editor, conflict recovery, isolated worktree, same-session PR review');

  const { session: group } = await call('/api/sessions', { title: 'Group', kind: 'group',
    agentIds: ['codex', 'workbuddy'], cwd: repo, orchestration: 'broadcast' });
  const batch = await createWorktrees(repo, ['codex'], group.id);
  const slot = batch.slots.get('codex');
  assert.ok(slot);
  rememberWorktree('group', group.id, batch, slot);
  await writeFile(join(slot.dir, 'note.txt'), 'group change');
  branch = slot.branch;
  await page.goto(origin + '/chat/' + group.id);
  const area = page.locator('[data-worktree-review="group"]');
  await area.getByRole('button', { name: /^审查代码改动/ }).click();
  await area.getByRole('button').filter({ hasText: branch }).click();
  await returnFeedback(area.getByRole('button', { name: '审查 GitHub PR' }));
  await page.waitForURL(url => url.pathname.startsWith('/chat/') && !url.pathname.endsWith(group.id));
  const child = new URL(page.url()).pathname.split('/').pop();
  assert.equal(db.getSession(child).cwd, slot.dir);
  assert.equal(db.getSession(child).agent_id, 'codex');
  const composer = page.locator('t-chat-sender textarea');
  await composer.waitFor({ state: 'visible' });
  assert.match(await composer.inputValue(), /missing marker[\s\S]*Fix marker/);
  assert.equal(db.getMessagesBySession(child).length, 0);
  assert.equal(db.getMessagesBySession(group.id).length, 0);
  assert.deepEqual(errors, []);
  console.log('PASS 4 UI: group feedback opens the correct member session and worktree with an unsent draft');
} finally {
  await browser?.close();
  stopScheduler();
  const closed = once(server, 'close');
  server.closeAllConnections();
  server.close();
  await closed;
}
// The embedded service can retain background worker handles after server.close().
process.exit(0);
