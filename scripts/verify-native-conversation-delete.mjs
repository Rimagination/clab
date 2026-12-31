import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const dataDir = process.env.CLAB_DATA_DIR;
const claudeDir = path.join(dataDir, 'isolated-claude');
const codexDir = path.join(dataDir, 'isolated-codex');
const cwd = path.join(dataDir, 'fixture-directory');
const claudeProject = path.join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const codexArchive = path.join(codexDir, 'archived_sessions');
await Promise.all([cwd, claudeProject, codexArchive].map(dir => fs.mkdir(dir, { recursive: true })));
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.CODEX_HOME = codexDir;
process.env.CODEX_SQLITE_HOME = codexDir;
process.env.CHATMEM_DB_PATH = path.join(dataDir, 'fixture-chatmem.db');
process.env.CLAB_LOCAL_TOKEN = randomUUID();
process.env.PORT = '0';
process.env.CLAB_HOST = '127.0.0.1';

const { createSession, getSession, updateSession } = await import('../server/db.ts');
const { upsertConversation, getConversationMeta, isDeletedLibraryConversation } = await import('../server/library/store.ts');
const { registry } = await import('../server/agents/registry.ts');
registry.prewarm = () => {};
registry.probeAll = async () => [];
const { app } = await import('../server/index.ts');
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const token = { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN };
const time = new Date().toISOString();

function createClab(agent, native, title = 'Fixture conversation') {
  const id = randomUUID();
  createSession({ id, title, kind: 'direct', model: '', agent_id: agent, sdk_session_id: native, cwd, created_at: time, updated_at: time });
  return id;
}

async function claudeFixture() {
  const id = randomUUID();
  const file = path.join(claudeProject, id + '.jsonl');
  await fs.writeFile(file, JSON.stringify({ type: 'user', sessionId: id, cwd, uuid: randomUUID(), timestamp: time,
    message: { role: 'user', content: 'Disposable native conversation' } }) + '\n');
  return { id, file };
}

function importCopy(key, source, id, agent) {
  upsertConversation({ conv_key: key, source, source_id: id, title: 'Imported fixture', project_dir: cwd, agent, message_count: 1,
    created_at: Date.now(), updated_at: Date.now() }, [{ seq: 0, role: 'user', author: null, content: 'Disposable text', ts: null }]);
}

const call = (route, method = 'GET', target) => fetch(base + route, {
  method, headers: { ...token, ...(target ? { 'x-clab-native-session': target } : {}) },
  signal: AbortSignal.timeout(20000),
});
const nativeSession = id => '/api/sessions/' + id + '/native';
const localHistory = key => '/api/library/conversations/' + encodeURIComponent(key);
const nativeHistory = key => localHistory(key) + '/native';
let browser;

async function verifyCodexLock(id, nativeId, file) {
  const key = 'codex:' + nativeId;
  importCopy(key, 'codex', nativeId, 'codex');
  const history = nativeHistory(key);
  assert.equal((await (await call(history)).json()).target, key);
  const locks = path.join(codexDir, 'thread-writer-locks');
  await fs.mkdir(locks, { recursive: true });
  const lock = path.join(locks, nativeId + '.lock');
  const writer = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop"; $s=[IO.File]::Open($env:TEST_LOCK,"OpenOrCreate","ReadWrite","ReadWrite");' +
    'try { $s.Lock(0,1); [Console]::WriteLine("locked"); [Console]::ReadLine() | Out-Null } finally { $s.Dispose() }'],
    { windowsHide: true, env: { ...process.env, TEST_LOCK: lock }, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(writer, 'close');
  let dialog;
  try {
    assert.equal(await Promise.race([once(writer.stdout, 'data').then(([data]) => data.toString().trim()), closed]), 'locked');
    const options = await (await call(history)).json();
    assert.equal(options.available, false);
    assert.equal(options.reasonCode, 'codex_busy');
    const conflict = await call(history, 'DELETE', key);
    assert.equal(conflict.status, 409);
    assert.match((await conflict.json()).error, /Codex 正在使用/);
    assert.ok(getConversationMeta(key));
    assert.equal((await call(localHistory(key), 'DELETE')).status, 200);
    assert.equal(getConversationMeta(key), undefined);
    assert.equal(isDeletedLibraryConversation(key), true);
    await fs.access(file);
    if (browser) {
      const page = await browser.newPage({ extraHTTPHeaders: token, viewport: { width: 1300, height: 850 } });
      await page.goto(base + '/chat/' + id);
      await page.getByText('Codex lock fixture', { exact: true }).first().click({ button: 'right' });
      await page.getByText('永久删除', { exact: true }).click();
      dialog = page.getByRole('dialog', { name: '永久删除会话' });
      await dialog.getByText(/Codex 正在使用原会话/).waitFor();
      assert.equal(await dialog.getByRole('checkbox').count(), 0);
      assert.ok(await dialog.getByRole('button', { name: '仅删除 Clab 副本' }).isEnabled());
    }
  } finally {
    writer.stdin.end('\n');
    await closed;
  }
  await fs.access(lock); // An unlocked file is not evidence of activity.
  assert.equal((await (await call(nativeSession(id))).json()).target, key);
  if (dialog) {
    const checkbox = dialog.getByRole('checkbox', { name: /同时删除.*中的原会话/ });
    await checkbox.waitFor({ state: 'attached', timeout: 8000 });
    assert.equal(await checkbox.isChecked(), false);
    await dialog.getByRole('button', { name: '取消' }).click();
  }
  assert.ok(getSession(id));
  await fs.access(file);
}

try {
  const retained = await claudeFixture();
  const first = createClab('claude', retained.id);
  assert.equal((await call('/api/sessions/' + first, 'DELETE')).status, 200);
  await fs.access(retained.file);

  const fixture = await claudeFixture();
  const sibling = createClab('claude', fixture.id, 'Other Clab copy');
  const direct = createClab('claude', fixture.id, 'Delete only fixture');
  const rawKey = 'claude:' + fixture.id;
  const chatmemId = randomUUID();
  const mirrored = 'chatmem:' + chatmemId;
  const archive = new DatabaseSync(process.env.CHATMEM_DB_PATH);
  archive.exec('CREATE TABLE conversations(conversation_id TEXT, source_agent TEXT, source_conversation_id TEXT)');
  archive.prepare('INSERT INTO conversations VALUES (?, ?, ?)').run(chatmemId, 'claude', fixture.id);
  archive.close();
  importCopy(rawKey, 'claude', fixture.id, 'claude');
  importCopy(mirrored, 'chatmem', chatmemId, 'claude');
  const options = await (await call(nativeSession(direct))).json();
  assert.deepEqual(options, { available: true, agent: 'claude', target: rawKey });
  assert.equal((await (await call(nativeHistory(mirrored))).json()).target, rawKey);
  assert.equal((await call(nativeSession(direct), 'DELETE')).status, 409);
  updateSession(direct, { sdk_session_id: retained.id });
  assert.equal((await call(nativeSession(direct), 'DELETE', rawKey)).status, 409);
  updateSession(direct, { sdk_session_id: fixture.id });
  await fs.access(retained.file);
  await fs.access(fixture.file);

  if (process.env.CLAB_WEB_DIR) {
    browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
    const page = await browser.newPage({ extraHTTPHeaders: token, viewport: { width: 1300, height: 850 } });
    await page.goto(base + '/chat/' + direct);
    await page.getByText('Delete only fixture', { exact: true }).first().click({ button: 'right' });
    await page.getByText('永久删除', { exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '永久删除会话' });
    const native = dialog.getByRole('checkbox', { name: /同时删除.*中的原会话/ });
    assert.equal(await native.isChecked(), false);
    await dialog.getByRole('button', { name: '仅删除 Clab 副本', exact: true }).waitFor();
    await dialog.getByText(/同时删除.*中的原会话/).click();
    assert.equal(await native.isChecked(), true);
    assert.match(await dialog.innerText(), /无法恢复.*子对话/);
    const response = page.waitForResponse(res => res.url().endsWith(nativeSession(direct)) && res.request().method() === 'DELETE');
    await dialog.getByRole('button', { name: '删除副本和原会话' }).click();
    assert.equal((await response).status(), 200, await (await response).text());
    await dialog.waitFor({ state: 'hidden' });
  } else {
    const result = await call(nativeSession(direct), 'DELETE', rawKey);
    assert.equal(result.status, 200, await result.text());
  }
  assert.equal(getSession(direct), undefined);
  assert.equal(getSession(sibling).sdk_session_id, null);
  assert.equal(getConversationMeta(rawKey), undefined);
  assert.equal(getConversationMeta(mirrored), undefined);
  assert.equal(isDeletedLibraryConversation(rawKey), true);
  assert.equal(isDeletedLibraryConversation(mirrored), true);
  await assert.rejects(fs.access(fixture.file), { code: 'ENOENT' });
  await fs.access(retained.file);

  const missing = randomUUID();
  const failed = createClab('claude', missing);
  assert.equal((await call(nativeSession(failed), 'DELETE', 'claude:' + missing)).status, 409);
  assert.ok(getSession(failed));

  const imported = await claudeFixture();
  const importedKey = 'claude:' + imported.id;
  importCopy(importedKey, 'claude', imported.id, 'claude');
  assert.equal((await call(nativeHistory(importedKey), 'DELETE', importedKey)).status, 200);
  await assert.rejects(fs.access(imported.file), { code: 'ENOENT' });

  if (process.argv.includes('--codex')) {
    const nativeId = randomUUID();
    const file = path.join(codexArchive, 'rollout-2026-09-28T00-00-00-' + nativeId + '.jsonl');
    await fs.writeFile(file, [
      { timestamp: time, type: 'session_meta', payload: { id: nativeId, timestamp: time, cwd, originator: 'codex_cli_rs',
        source: 'cli', cli_version: '0.150.0', model_provider: 'openai' } },
      { timestamp: time, type: 'event_msg', payload: { type: 'user_message', message: 'Disposable Codex transcript' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const id = createClab('codex', nativeId, 'Codex lock fixture');
    if (process.platform === 'win32') await verifyCodexLock(id, nativeId, file);
    const result = await call(nativeSession(id), 'DELETE', 'codex:' + nativeId);
    assert.equal(result.status, 200, await result.text());
    await assert.rejects(fs.access(file), { code: 'ENOENT' });
  }
  console.log('Native deletion passed: real isolated SDK storage, local-only option, exact-ID confirmation, imported history, failure and surviving copies.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
process.exit(0);
