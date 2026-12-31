// Real routes, registry and renderer. Only the provider endpoints are simulated.
import './lib/temp-data-dir.ts';
import { closeTestDatabases } from './lib/close-test-databases.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const root = process.env.CLAB_DATA_DIR;
Object.assign(process.env, { CLAB_HOST: '127.0.0.1', PORT: '0', CLAB_EXT_HOME: root, CLAB_AUTO_REFLECT: '0' });
delete process.env.CLAB_LOCAL_TOKEN;
const { savePrefs, loadPrefs, agentsOnDemand } = await import('../server/preferences.ts');
assert.equal(agentsOnDemand(), false);
savePrefs({ onDemandAgents: true, canaryEnabled: true });
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { findDef } = await import('../server/agents/definitions.ts');
const { startAgentHealthChecks, stopAgentHealthChecks } = await import('../server/agents/canary.ts');
const { app } = await import('../server/index.ts');
const checks = [], sends = [], warmed = [], catalogs = [];
const ids = ['workbuddy', 'claude', 'deepseek-harness'];
const ready = () => ({ installed: true, availability: 'ready', probedAt: new Date().toISOString() });
let gate;
for (const [id, provider] of registry.providers) {
  if (!ids.includes(id)) { registry.providers.delete(id); continue; }
  // Use an existing executable so discovery is independent of installed clients.
  findDef(id).descriptor.command = 'node';
  provider.refreshCredential = undefined;
  if (id === 'claude') provider.resolveLocalCli = async () => { catalogs.push(id); return null; };
  provider.prewarm = ctx => warmed.push([id, ctx.sessionId]);
  provider.discoverModels = async () => { catalogs.push(id); };
  provider.probe = async () => { checks.push(id); await gate; return ready(); };
  provider.send = async function* (ctx) {
    sends.push([id, ctx.sessionId, ctx.cwd]);
    yield { type: 'text', content: 'Local fixture reply' };
    yield { type: 'done' };
  };
}
const now = new Date().toISOString();
db.createSession({ id: 'saved-chat', title: 'History', kind: 'direct', agent_id: 'workbuddy', model: '', created_at: now, updated_at: now });
db.createMessage({ id: 'old', role: 'assistant', session_id: 'saved-chat', content: 'Saved message', created_at: now });
db.createSession({ id: 'team', title: 'Team', kind: 'group', agent_id: null, model: '', agent_ids: JSON.stringify(ids),
  orchestration: 'dispatch', group_reply_owner: 'workbuddy', created_at: now, updated_at: now });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const request = async (path, body, method = body ? 'POST' : 'GET') => {
  const r = await fetch(base + '/api/' + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text();
  assert.equal(r.ok, true, text.slice(0, 300));
  return text;
};
let browser, page;
const pageErrors = [];
try {
  startAgentHealthChecks();
  const list = JSON.parse(await request('agents')).agents;
  for (const id of ids) {
    const status = list.find(a => a.id === id)?.status;
    assert.ok(status?.onDemand && status.installed && status.availability === 'unknown', id + ' ' + JSON.stringify(status));
    assert.equal(status.probedAt, '');
    assert.equal(registry.hasProbedResult(id), false);
    await request('agents/' + id + '/models');
  }
  await request('agents?discover=1');
  await request('sessions/saved-chat');
  await request('sessions/team');
  if (process.argv.includes('--ui')) {
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on('pageerror', error => pageErrors.push(error.message));
    page.setDefaultTimeout(9000);
    await page.goto(base + '/chat/saved-chat');
    await page.locator('#msg-old').waitFor();
    await page.keyboard.press('Control+,');
    await page.locator('.settings-find input').fill('按需连接');
    await page.locator('#settings-results [role=option]').filter({ hasText: '按需连接' }).first().click();
    const toggle = page.locator('[data-agent-connection-setting] [role=switch]');
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await page.keyboard.press('Escape');
    await page.reload();
    await page.locator('#msg-old').waitFor();
  }
  assert.deepEqual([checks, warmed, sends, catalogs], [[], [], [], []]);
  console.log('PASS cold start, foreground discovery, history and cached model menus without provider calls');

  let release;
  gate = new Promise(resolve => { release = resolve; });
  const send = async (sessionId, signal) => {
    const cwd = join(root, sessionId);
    await mkdir(cwd);
    for await (const e of registry.stream('claude', { sessionId, cwd, signal, prompt: 'test', chatKind: 'group', pureMode: true })) {
      assert.notEqual(e.type, 'error', e.message);
    }
  };
  const abort = new AbortController();
  const pending = [send('cancelled', abort.signal), send('one'), send('two')];
  await delay(120);
  abort.abort();
  release();
  await Promise.all(pending);
  assert.deepEqual(checks, ['claude']);
  assert.deepEqual(sends.sort(), ['one', 'two'].map(id => ['claude', id, join(root, id)]));
  await request('agents?discover=1');
  assert.equal(registry.get('claude').status.availability, 'ready');
  assert.equal(registry.hasProbedResult('claude'), true);
  console.log('PASS shared first check, independent cancellation, session ids and working directories');

  const group = await request('group-chat', { sessionId: 'team', agentIds: ids, orchestration: 'dispatch',
    message: 'Please reply', replyTarget: { agentId: 'deepseek-harness' }, worktree: false });
  assert.match(group, /Local fixture reply/);
  assert.deepEqual(checks, ['claude', 'deepseek-harness']);
  assert.equal(sends.length, 3);
  assert.equal(sends.at(-1)[0], 'deepseek-harness');
  assert.deepEqual(warmed, []);
  console.log('PASS directed send leaves the coordinator asleep');
  if (page) {
    gate = new Promise(resolve => { release = resolve; });
    const sender = page.locator('t-chat-sender textarea');
    await sender.fill('Start first connection');
    await sender.press('Enter');
    try { await page.getByText('正在连接助手', { exact: false }).first().waitFor(); }
    finally { release(); }
    await page.locator('[data-chat-scroll]').getByText('Local fixture reply').first().waitFor();
    assert.equal(checks.at(-1), 'workbuddy');
    console.log('PASS first connection and direct reply in the chat window');
  }
  const beforeManual = checks.length;
  await registry.probeOne('workbuddy', true);
  assert.equal(checks.length, beforeManual + 1);
  await request('agents/probe', {});
  assert.deepEqual(checks.slice(beforeManual + 1).sort(), [...ids].sort());
  await request('sessions/saved-chat');
  assert.deepEqual(warmed, []);
  savePrefs({ canaryEnabled: false });
  if (page) {
    await page.keyboard.press('Control+,');
    const toggle = page.locator('[data-agent-connection-setting] [role=switch]');
    await toggle.click();
    await page.locator('[data-agent-connection-setting] [aria-checked=false]').waitFor();
  } else await request('preferences', { onDemandAgents: false }, 'PATCH');
  assert.equal(loadPrefs(true).onDemandAgents, false);
  await request('sessions/saved-chat');
  assert.deepEqual(warmed.at(-1), ['workbuddy', 'saved-chat']);
  if (page) {
    await page.locator('[data-agent-connection-setting] [role=switch]').click();
    await page.locator('[data-agent-connection-setting] [aria-checked=true]').waitFor();
    assert.equal(loadPrefs(true).onDemandAgents, true);
    const count = warmed.length;
    await request('sessions/saved-chat');
    assert.equal(warmed.length, count);
    assert.deepEqual(pageErrors, []);
  }
  console.log('PASS manual checks, full refresh, preference persistence and restored prewarm');
} finally {
  stopAgentHealthChecks();
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await closeTestDatabases(root);
}
