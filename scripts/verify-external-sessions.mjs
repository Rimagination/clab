import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { writeTokenFile } from '../harness/token.ts';

const host = await collaborationHost();
const { db, local, headers, directory, close } = host;
const get = async route => {
  const response = await fetch(local + '/api/' + route, { headers });
  assert.equal(response.status, 200);
  return response.json();
};
const remove = async id => {
  const response = await fetch(local + '/api/sessions/' + id, { headers, method: 'DELETE' });
  assert.equal(response.status, 200);
  assert.equal(db.getSession(id), undefined);
  assert.deepEqual(db.sessionChanges.actions(id), []);
};
const delta = cursor => get('sessions?includeArchived=1&includePreview=1&since=' + encodeURIComponent(cursor));
const direct = { title: 'External direct sample', client: 'codex', agentId: 'codex' };
const group = { title: 'External group sample', client: 'claude-code', agentIds: ['pi', 'codex'], orchestration: 'broadcast' };
let browser;
try {
  const { runClab } = await import('./clab.mjs');
  const { registry } = await import('../server/agents/registry.ts');
  await assert.rejects(runClab('status'), /Clab/);
  writeTokenFile(directory, { token: headers['x-clab-token'], pid: process.pid, port: Number(new URL(local).port),
    startedAt: new Date().toISOString() });
  assert.deepEqual(await runClab('status'), { connected: true, liveSync: true });
  const baseline = await get('sessions?includeArchived=1');
  const before = baseline.sessionRevision;
  assert.equal((await get('runs/active?sidebar=1')).sessionRevision, before);
  assert.throws(() => db.withTransaction(() => { db.updateSession('shared', { title: 'Rollback' }); throw new Error('rollback'); }));
  assert.equal(db.sessionChanges.revision(), before);
  assert.deepEqual((await delta(before)).sessions, []);
  const fallback = await delta('old-process:10');
  assert.equal(fallback.removedIds, undefined);
  assert.equal(fallback.sessions.length, baseline.sessions.length);
  const first = await runClab('create', direct);
  const id = first.sessionId;
  const created = await delta(before);
  assert.deepEqual(created.sessions.map(s => [s.id, s.client_source, s.messageCount]), [[id, 'Codex', 0]]);
  assert.equal((await runClab('list')).find(s => s.sessionId === id).source, 'Codex');
  const answer = await runClab('send', { sessionId: id, client: 'claude-code', message: 'Direct test prompt' });
  assert.match(answer.replies[0].content, /Verified reply/);
  assert.equal(answer.replies.length, 1);
  const updated = await delta(created.sessionRevision);
  assert.equal(updated.sessions.find(s => s.id === id).messageCount, 2);
  await runClab('rename', { sessionId: id, client: 'codex', title: 'Retained ordinary chat' });
  const saved = await runClab('read', { sessionId: id });
  assert.equal(saved.title, 'Retained ordinary chat');
  assert.deepEqual(saved.actions.map(a => a.action), ['create', 'message', 'update']);
  assert.deepEqual(saved.messages.map(m => m.source), ['Claude Code', undefined]);
  assert.equal(saved.messages[0].content, 'Direct test prompt');
  assert.equal(saved.actions[1].message_id, saved.messages[0].id);
  assert.ok(!JSON.stringify(saved.actions).includes('Direct test prompt'));
  assert.ok(!JSON.stringify(saved).includes(headers['x-clab-token']));
  const team = await runClab('create', { ...group, message: 'Two independent drafts' });
  assert.deepEqual(team.replies.map(r => r.agentId).sort(), ['codex', 'pi']);
  const teamChat = await runClab('read', { sessionId: team.sessionId });
  assert.equal(teamChat.messages[0].source, 'Claude Code');
  assert.equal(teamChat.messages.length, 3);
  assert.equal(teamChat.actions.length, 2);
  console.log('PASS durable direct and group histories, per-message attribution, no duplicate prompts, rollback and cursor reset');

  await assert.rejects(runClab('test', { ...direct, sessionId: id }), /不能指定/);
  await assert.rejects(runClab('test', { ...direct, id }), /不能指定/);
  await assert.rejects(runClab('send', { sessionId: id, test: true, message: 'blocked' }), /test/);
  const stream = registry.stream;
  const seen = new Set();
  registry.stream = async function* (agent, options) {
    const chat = db.getSession(options.sessionId);
    if (!seen.has(options.sessionId)) assert.ok(chat?.title.startsWith('[测试] '));
    assert.equal(chat.permission_mode, 'plan');
    seen.add(chat.id);
    if (chat.title.endsWith('Synthetic failure')) throw new Error('Synthetic failure');
    yield* stream.call(this, agent, options);
  };
  const testCursor = db.sessionChanges.revision();
  const scoped = await runClab('test', direct, { onTestSession: async sessionId => {
    await runClab('send', { sessionId, message: 'Temporary first turn' });
    await runClab('send', { sessionId, message: 'Temporary second turn' });
    assert.equal(db.getMessagesBySession(sessionId).length, 4);
  } });
  assert.ok(scoped.testDeleted && seen.has(scoped.sessionId));
  for (const entry of [direct, group]) {
    const test = await runClab('test', { ...entry, message: 'Temporary verification' });
    assert.ok(test.testDeleted && seen.has(test.sessionId));
  }
  await assert.rejects(runClab('test', { ...direct, title: 'Synthetic failure', message: 'Failure test' }), /会话/);
  registry.stream = stream;
  assert.equal(seen.size, 4);
  for (const key of seen) {
    assert.equal(db.getSession(key), undefined);
    assert.equal(db.getMessagesBySession(key).length, 0);
    assert.deepEqual(db.sessionChanges.actions(key), []);
  }
  const swept = await delta(testCursor);
  assert.deepEqual(new Set(swept.removedIds), seen);
  assert.equal(db.getMessagesBySession(id).length, 2);
  assert.equal(db.getMessagesBySession(team.sessionId).length, 3);
  assert.equal(db.getSession('shared').title, 'Review sample');
  console.log('PASS ordinary deletion on direct/group completion and provider failure, existing chats preserved');

  if (process.argv.includes('--ui')) {
    const { chromium } = await import('playwright-core');
    const { resolveChromePath } = await import('./lib/chrome.mjs');
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    const page = await browser.newPage({ viewport: { width: 1340, height: 860 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(16000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('**/*', route => route.request().url().startsWith(local + '/')
      ? route.continue({ headers: { ...route.request().headers(), ...headers } }) : route.abort());
    await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, route => route.fulfill({ json: { models: [] } }));
    await page.goto(local + '/chat/' + id);
    const row = key => page.locator('[data-conversation-item="' + key + '"]');
    const source = (key, client) => row(key).locator('[data-client-source="' + client + '"]');
    await source(id, 'Codex').waitFor();
    await page.locator('[data-message-id="' + answer.messageId + '"] [data-client-source="Claude Code"]').waitFor();
    await page.locator('[data-thread-panel-toggle]').click();
    await page.locator('#conversation-details').getByText(/近期外部操作|Recent external activity/).waitFor();
    await page.keyboard.press('Escape');
    const sender = page.locator('t-chat-sender textarea').first();
    await sender.fill('Unsaved draft survives external activity');
    const blank = await runClab('create', { ...group, title: 'Watch new chat' });
    await source(blank.sessionId, 'Claude Code').waitFor();
    assert.ok(page.url().endsWith('/chat/' + id));
    assert.equal(await sender.inputValue(), 'Unsaved draft survives external activity');
    await row(blank.sessionId).locator('.tc-task-row').click();
    await runClab('rename', { sessionId: blank.sessionId, client: 'codex', title: 'Updated while open' });
    await row(blank.sessionId).getByText('Updated while open', { exact: true }).waitFor();
    const sent = await runClab('send', { sessionId: blank.sessionId, client: 'codex', message: 'Visible without reloading' });
    await page.locator('[data-message-id="' + sent.messageId + '"] [data-client-source="Codex"]').waitFor();
    for (const reply of sent.replies) await page.locator('[data-message-id="' + reply.id + '"]').waitFor();
    await remove(blank.sessionId);
    await row(blank.sessionId).waitFor({ state: 'detached' });
    await page.waitForURL(url => !url.pathname.endsWith(blank.sessionId));
    await row(id).waitFor();
    await row(id).locator('.tc-task-row').click();
    await page.locator('[data-message-id="' + answer.messageId + '"]').waitFor();
    assert.equal(await sender.inputValue(), 'Unsaved draft survives external activity');
    assert.deepEqual(pageErrors, []);
    console.log('PASS open desktop sees creation, rename, messages, details and deletion without reload');
    await browser.close();
    browser = undefined;
  }

  await remove(team.sessionId);
  await remove(id);
  for (const s of baseline.sessions) assert.ok(db.getSession(s.id));
  for (let i = 0; i < 660; ++i) db.updateSession('shared', { pinned: i % 2 });
  assert.equal((await delta(before)).removedIds, undefined);
  console.log('PASS old cursor falls back to full snapshot, original fixture sessions intact');
} finally {
  await browser?.close();
  await close();
  assert.equal(existsSync(directory), false, 'temporary profile removed after verification');
}
