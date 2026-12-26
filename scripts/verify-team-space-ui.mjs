// Run after the web build. Two isolated browser profiles, two disposable loopback listeners.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, local, remote, admin, headers, calls, close } = await collaborationHost();
const id = 'space-ui-group';
const now = new Date().toISOString();
let browser;
try {
  db.createSession({ id, title: 'Owner-only group', kind: 'group', model: '', agent_id: null,
    agent_ids: JSON.stringify(['codex', 'gemini']), orchestration: 'leader', created_at: now, updated_at: now });
  db.createMessage({ id: 'private-space-message', session_id: id, role: 'user', created_at: now, content: 'Not a team-space entry' });
  assert.equal(new URL(remote).hostname, '127.0.0.1');
  assert.equal((await admin('', { enabled: true, origin: remote }, 'PUT')).status, 200);
  browser = await chromium.launch({ executablePath: resolveChromePath() });
  const owner = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1180, height: 820 }, serviceWorkers: 'block' });
  const member = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const errors = [], memberCalls = [];
  for (const [page, allowed] of [[owner, local], [member, remote]]) {
    page.setDefaultTimeout(15000);
    page.on('pageerror', err => errors.push(err.message));
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== allowed) return route.abort();
      if (/\/api\/(?:agents\/[^/]+\/)?models$/.test(url.pathname)) {
        return route.fulfill({ json: { models: [], defaultModel: null } });
      }
      if (page === member && url.pathname.startsWith('/api/')) {
        memberCalls.push(url.pathname);
        if (request.headers()['x-clab-token']) errors.push('Member received local token');
      }
      return route.continue();
    });
  }
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const action = (scope, value) => scope.locator('[data-space-action="' + value + '"]');
  const tab = (scope, value) => scope.locator('[data-space-tab="' + value + '"]').click();
  const fill = (scope, key, value) => scope.locator('form [name="' + key + '"]').fill(value);
  async function choose(scope, name, option) {
    await scope.getByRole('combobox', { name, exact: true }).click();
    await scope.getByRole('option', { name: option, exact: true }).click();
  }
  async function confirm(page, scope) {
    const response = page.waitForResponse(r => r.request().method() === 'POST' && /\/api\/team-spaces?\//.test(r.url()));
    await scope.locator('[data-space-confirm]').click();
    assert.equal((await response).status(), 200);
    await scope.locator('[data-space-confirm]').waitFor({ state: 'hidden' });
  }

  await owner.goto(local + '/chat/' + id);
  await button(owner, '智能体协作').click();
  const panel = owner.getByRole('dialog', { name: '智能体协作' });
  await panel.getByText('团队空间', { exact: true }).click();
  await panel.locator('[data-team-space-open]').click();
  const board = owner.locator('[data-team-space]');
  await action(board, 'create').click();
  await fill(board, 'title', '桥梁验收');
  await fill(board, 'name', '项目所有者');
  await confirm(owner, board);
  await tab(board, 'members');
  await action(board, 'invite').click();
  await fill(board, 'name', '李工');
  await choose(board, '角色', '普通成员');
  await confirm(owner, board);
  const invite = await board.locator('[data-team-invite]').inputValue();
  assert.ok(invite.startsWith(remote + '/team/'));
  await member.goto(invite);
  await member.locator('[data-space-join]').waitFor();
  assert.equal(new URL(member.url()).hash, '');
  await member.locator('[data-space-join]').click();
  await member.getByText('桥梁验收', { exact: true }).waitFor();
  assert.equal(await action(member, 'project').count(), 0);
  await tab(member, 'members');
  assert.equal(await action(member, 'invite').count(), 0);
  assert.equal(await member.locator('[data-space-tab="audit"]').count(), 0);
  await button(board, '刷新').click();
  await board.getByText(/普通成员.*已授权/).waitFor();
  console.log('PASS desktop group space, one-use invitation, isolated mobile identity and role controls');

  await tab(board, 'projects');
  await action(board, 'project').click();
  await fill(board, 'title', '过桥检查');
  await confirm(owner, board);
  await action(board, 'task').click();
  await fill(board, 'title', '复核两侧车道');
  await fill(board, 'acceptance', '分别记录左右两侧');
  await choose(board, '执行人', '李工');
  await confirm(owner, board);
  await member.reload();
  await member.getByText('复核两侧车道', { exact: true }).waitFor();
  assert.equal(await action(member, 'assign').count(), 0);
  await action(member, 'start').click();
  await confirm(member, member);
  await action(member, 'submit').click();
  await fill(member, 'text', '仅记录左侧');
  await confirm(member, member);
  assert.equal(await action(member, 'accept').count(), 0);
  await button(board, '刷新').click();
  await action(board, 'return').click();
  await fill(board, 'note', '请补右侧记录');
  await confirm(owner, board);
  await button(member, '刷新').click();
  await member.getByText(/请补右侧记录/).waitFor();
  await action(member, 'submit').click();
  await fill(member, 'text', '两侧复核通过');
  await confirm(member, member);
  await button(board, '刷新').click();
  await action(board, 'accept').click();
  await fill(board, 'note', '两侧齐全，验收通过');
  await confirm(owner, board);
  await button(member, '刷新').click();
  await member.getByText(/两侧齐全，验收通过/).waitFor();
  assert.equal(await action(member, 'submit').count(), 0);
  assert.doesNotMatch(await member.locator('body').innerText(), /Owner-only group|Not a team-space entry|Private project/);
  assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.ok(await board.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  console.log('PASS human assignment, delivery, return for changes and independent acceptance across reload');

  await tab(board, 'audit');
  await board.getByText(/验收通过.*复核两侧车道/).waitFor();
  await tab(board, 'members');
  await action(board, 'revoke').click();
  await confirm(owner, board);
  await member.getByText(/团队空间访问已结束/).waitFor();
  assert.equal(await member.getByText('两侧复核通过', { exact: true }).count(), 0);
  assert.ok(memberCalls.length > 0 && memberCalls.every(path => path.startsWith('/api/team-space/')), memberCalls.join(', '));
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
  console.log('PASS audit, revocation, no private APIs or model calls');
} finally {
  await browser?.close();
  await close();
}
