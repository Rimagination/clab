import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, admin, headers, local, remote, close, calls } = await collaborationHost();
const options = { sessionId: 'shared', history: false, minutes: 15, allowRequests: true };
const create = overrides => admin('/guests', { ...options, ...overrides });
const visit = (route, body, cookie, origin = remote) => fetch(remote + route, {
  method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', Origin: origin, ...(cookie && { cookie }) },
});
const login = async ({ url, share }) => {
  const path = '/api/guest/' + share.id;
  const body = { invite: new URLSearchParams(new URL(url).hash.slice(1)).get('invite'), name: 'Guest' };
  assert.equal((await visit(path + '/join', body, '', 'https://other.invalid')).status, 403);
  const responses = await Promise.all([visit(path + '/join', body), visit(path + '/join', body)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200,410]);
  const set = responses.find(r => r.ok).headers.get('set-cookie');
  assert.match(set, /HttpOnly/i);
  assert.match(set, /SameSite=Strict/i);
  return { path, cookie: set.split(';')[0] };
};
let browser, owner, guest;
const shot = async (page, name) => {
  if (page && process.env.CLAB_COLLAB_SHOTS) await page.screenshot({ path: join(process.env.CLAB_COLLAB_SHOTS, name + '.png') }).catch(() => {});
};
try {
  assert.equal((await create()).status, 409);
  assert.equal((await admin('', { enabled: true, origin: remote }, 'PUT')).status, 200);
  assert.equal((await fetch(local + '/api/remote-access/guests')).status, 401);
  assert.equal((await fetch(local + '/api/remote-access/guests', { headers: { ...headers, Origin: remote } })).status, 403);
  for (const value of [{ sessionId: 'missing' }, { minutes: 1441 }, { history: 'yes' }]) assert.equal((await create(value)).status, 409);
  const first = await (await create()).json();
  const { path, cookie } = await login(first);
  assert.equal((await visit(path)).status, 410);
  assert.deepEqual((await (await visit(path, undefined, cookie)).json()).messages, []);
  for (const route of ['/api/sessions', '/api/sessions/isolated','/api/remote/review','/api/remote-access/guests',
    '/api/remote/workspace','/api/session-organizer/rules']) assert.ok(!(await visit(route, undefined, cookie)).ok);
  assert.equal((await (await visit('/api/remote/session', undefined, cookie)).json()).paired, false);
  for (const route of ['/api/chat','/api/permission-response','/api/remote-access/guests','/api/remote/review'])
    assert.ok(!(await visit(route, { sessionId: 'isolated', message: 'Never' }, cookie)).ok);
  console.log('PASS local management boundary, disabled default, one browser, origin and device isolation');
  db.createMessage({ id: randomUUID(), session_id: 'shared', role: 'user', created_at: new Date().toISOString(),
    content: 'New message. password=do-not-leak\n\n[附件]\n- D:\\private\\hidden.png' });
  const view = await (await visit(path, undefined, cookie)).json();
  assert.equal(view.messages.length, 1);
  assert.match(view.messages[0].text, /New message/);
  assert.doesNotMatch(JSON.stringify(view), /hidden\.png|do-not-leak|Never visible|secret-instructions|private-credential|Before sharing/);
  const submit = body => visit(path + '/request', { id: randomUUID(), text: 'Review this', ...body }, cookie);
  for (const name of ['../unsafe.txt', 'bad.svg', 'agent.exe', 'bad.png']) {
    assert.equal((await submit({ files: [{ name, data: 'YQ==' }] })).status, 400);
  }
  assert.equal((await submit({ files: Array(5).fill({ name: 'note.txt', data: 'YQ==' }) })).status, 400);
  assert.equal((await submit({ files: [{ name: 'x.txt', data: Buffer.alloc(65537, 97).toString('base64') }] })).status, 400);
  const id = randomUUID();
  const proposal = { id, text: 'Owner approved prompt', sessionId: 'isolated', permissionMode: 'bypassPermissions',
    files: [{ name: 'review.txt', data: Buffer.from('Check this note').toString('base64') }] };
  assert.ok((await submit(proposal)).ok);
  assert.ok((await submit(proposal)).ok);
  const list = await (await admin('/guests/' + first.share.id)).json();
  assert.equal(list.requests.length, 1);
  assert.equal(calls.length, 0);
  const review = '/guests/' + first.share.id + '/' + list.requests[0].id;
  const decisions = await Promise.all([admin(review + '/send', {}), admin(review + '/send', {})]);
  const results = await Promise.all(decisions.map(r => r.text()));
  assert.deepEqual(decisions.map(r => r.status).sort(), [200,409], results.join('').slice(0,300));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].session, 'shared');
  assert.match(calls[0].prompt, /Check this note/);
  assert.equal(calls[0].mode, 'default');
  assert.equal((await admin(review + '/send', {})).status, 409);
  assert.equal((await (await visit(path, undefined, cookie)).json()).requests[0].status, 'sent');
  console.log('PASS filtered messages, bounded files, no automatic sends, duplicate approval suppressed and exact target');
  const second = await (await create({ history: true, allowRequests: false, replace: first.share.id })).json();
  assert.equal((await visit(path, undefined, cookie)).status, 410);
  const next = await login(second);
  const read = await (await visit(next.path, undefined, next.cookie)).json();
  assert.match(JSON.stringify(read), /Before sharing/);
  assert.doesNotMatch(JSON.stringify(read), /private-credential|secret-instructions/);
  assert.equal((await visit(next.path + '/request', { id, text: 'No' }, next.cookie)).status, 403);
  db.setSessionArchived('shared', true);
  db.setSessionArchived('shared', false);
  assert.equal((await visit(next.path, undefined, next.cookie)).status, 410);
  const third = await (await create()).json();
  const now = Date.now;
  try {
    Date.now = () => third.share.expiresAt + 1;
    assert.equal((await admin('/guests/' + third.share.id)).status, 410);
  } finally { Date.now = now; }
  const fourth = await login(await (await create()).json());
  assert.ok((await visit(fourth.path + '/leave', {}, fourth.cookie)).ok);
  assert.equal((await visit(fourth.path, undefined, fourth.cookie)).status, 410);
  const fifth = await login(await (await create()).json());
  for (const enabled of [false, true]) assert.ok((await admin('', { enabled }, 'PUT')).ok);
  assert.equal((await visit(fifth.path, undefined, fifth.cookie)).status, 410);
  console.log('PASS read-only, replacement, archive and restore, expiry, leave and access shutdown');

  if (!process.argv.includes('--api-only')) {
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    owner = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1240, height: 810 } });
    guest = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
    const errors = [];
    for (const page of [owner, guest]) {
      page.setDefaultTimeout(12500);
      page.on('pageerror', error => errors.push(error.message));
      await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route => route.fulfill({ json: { models: [] } }));
    }
    await owner.goto(local + '/chat/shared');
    // History restoration scrolls the chat and dismisses an open context menu.
    await owner.locator('[data-message-id]').first().waitFor();
    await owner.evaluate(() => document.fonts.ready);
    await owner.locator('[data-conversation-item="shared"]').click({ button: 'right' });
    await owner.locator('[data-menu-item="share"]').click();
    await owner.locator('[data-menu-item="guest"]').click();
    const dialog = owner.locator('[data-guest-owner]');
    await dialog.getByRole('combobox').click();
    await owner.keyboard.press('Home');
    await owner.keyboard.press('Enter');
    await dialog.locator('[data-guest-create]').click();
    const url = await dialog.locator('[data-guest-url]').inputValue();
    assert.ok(url.startsWith(remote + '/guest/'));
    await guest.goto(url);
    await guest.locator('[data-guest-name]').fill('Guest A');
    assert.equal(new URL(guest.url()).hash, '');
    await guest.locator('[data-guest-join]').click();
    await guest.locator('[data-guest-message]').fill('Please review');
    await guest.locator('[data-guest-file]').setInputFiles({ name: 'readme.txt', buffer: Buffer.from('attachment evidence'), mimeType: 'text/plain' });
    await guest.locator('[data-guest-send]').click();
    const request = dialog.locator('[data-guest-review]');
    await request.getByText('attachment evidence').waitFor();
    await shot(owner, 'review');
    await shot(guest, 'guest');
    assert.equal(calls.length, 1);
    await request.getByRole('button', { name: '驳回' }).click();
    await guest.getByText('未采纳').waitFor();
    assert.equal(calls.length, 1);
    await guest.emulateMedia({ colorScheme: 'dark' });
    await guest.locator('[data-guest-message]').fill('A second request');
    await guest.locator('[data-guest-send]').click();
    await request.getByText('A second request').waitFor();
    await request.getByRole('button', { name: '确认并发送' }).click();
    await guest.getByText('Verified reply from fixture', { exact: true }).waitFor();
    assert.equal(calls.length, 2);
    await shot(guest, 'dark');
    assert.ok(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await guest.reload();
    await guest.getByText('Verified reply from fixture', { exact: true }).waitFor();
    await owner.locator('[data-guest-notice] button').first().click();
    await dialog.locator('[data-guest-stop]').click();
    await guest.getByText('无法访问此会话').waitFor();
    assert.equal(await guest.getByText('Verified reply from fixture').count(), 0);
    assert.deepEqual(errors, []);
    console.log('PASS two separate browsers, narrow screen, attachment preview, dismiss, approve, reply, refresh and revoke');
  }

  const createdAt = new Date().toISOString();
  const session = { title: 'Review group', model: '', kind: 'group', agent_id: null, agent_ids: '["codex"]',
    orchestration: 'dispatch', created_at: createdAt, updated_at: createdAt };
  db.createSession({ ...session, id: 'private-research', orchestration: 'research' });
  db.createSession({ ...session, id: 'private-images', scenario_id: 'image' });
  db.createSession({ ...session, id: 'group', permission_mode: 'bypassPermissions' });
  for (const sessionId of ['private-research', 'private-images', 'group'])
    assert.equal((await create({ sessionId })).status, 409);
  db.updateSession('group', { permission_mode: 'default' });
  const group = await (await create({ sessionId: 'group' })).json();
  const viewer = await login(group);
  const ask = () => visit(viewer.path + '/request', { id: randomUUID(), text: 'Hello', agentIds: ['other'] }, viewer.cookie);
  for (let i = 0; i < 5; i++) assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429);
  const reviewGroup = '/guests/' + group.share.id;
  const pending = (await (await admin(reviewGroup)).json()).requests;
  const approved = await admin(reviewGroup + '/' + pending[0].id + '/send', {});
  assert.equal(approved.status, 200, (await approved.text()).slice(0, 200));
  assert.equal(db.getMessage(pending[0].id).session_id, 'group');
  assert.deepEqual(JSON.parse(db.getSession('group').agent_ids), ['codex']);
  assert.equal((await (await visit(viewer.path, undefined, viewer.cookie)).json()).requests[0].status, 'sent');
  db.updateSession('group', { permission_mode: 'bypassPermissions' });
  assert.equal((await admin(reviewGroup + '/' + pending[1].id + '/send', {})).status, 409);
  assert.equal((await visit(viewer.path, undefined, viewer.cookie)).status, 410);
  console.log('PASS scoped group approval, pending limit, restricted sessions and permission change invalidation');
} catch (error) {
  await shot(owner, 'owner-failure');
  await shot(guest, 'guest-failure');
  throw error;
} finally { await browser?.close(); await close(); }

