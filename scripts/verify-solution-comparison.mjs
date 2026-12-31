// node --import tsx scripts/verify-solution-comparison.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { closeTestDatabases } from './lib/close-test-databases.mjs';

const parent = fs.realpathSync(tmpdir());
const root = fs.mkdtempSync(path.join(parent, 'clab-solutions-'));
const repo = path.join(root, 'source');
fs.mkdirSync(repo);
process.env.CLAB_DATA_DIR = path.join(root, 'data');
process.env.CLAB_EXT_HOME = root;
process.env.CLAB_LOCAL_TOKEN = 'clab-test-solutions';
process.env.CLAB_AUTO_REFLECT = '0';
const { app } = await import('../server/index.ts');
const { registry } = await import('../server/agents/registry.ts');
const { setAssistantControlHost } = await import('../server/assistant-control.ts');
const db = await import('../server/db.ts');
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
setAssistantControlHost(port, '127.0.0.1');
const rootUrl = 'http://127.0.0.1:' + port;
const headers = { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN, 'Content-Type': 'application/json' };
const request = async (url, input, status = 200) => {
  const response = await fetch(rootUrl + url, { headers, method: input ? 'POST' : 'GET', body: JSON.stringify(input) });
  const payload = await response.json();
  assert.equal(response.status, status, url + ' ' + JSON.stringify(payload).slice(0, 400));
  return payload;
};
const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
const allowed = ['codex', 'gemini'];
const available = registry.list().filter(agent => allowed.includes(agent.id))
  .map(agent => ({ ...agent, status: { ...agent.status, availability: 'ready', installed: true } }));
registry.list = () => available;
registry.get = id => available.find(agent => agent.id === id);
registry.needsProbe = () => false;
registry.ensureProbedInBackground = () => undefined;
const calls = [];
const release = Promise.withResolvers();
registry.stream = async function* (agentId, { sessionId, prompt, cwd }) {
  if (!cwd || !path.relative(root, cwd).startsWith('data' + path.sep)) throw new Error('unexpected test cwd');
  calls.push({ agentId, sessionId, prompt, cwd });
  if (prompt.includes('CODE_VERSIONS')) {
    await release.promise;
    const file = path.join(cwd, 'output.txt');
    assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
    fs.writeFileSync(file, sessionId + '\n');
  }
  if (prompt.includes('ONE_FAILS') && agentId === 'gemini') {
    yield { type: 'error', message: 'mock agent failure' };
    return;
  }
  yield { type: 'text', content: 'answer-' + sessionId };
  yield { type: 'done', tokens: 5 };
};
const pathFor = id => '/api/sessions/' + id + '/solutions';
const base = pathFor('source');
async function readUntil(url, condition) {
  const end = Date.now() + 18000;
  let data;
  do {
    data = await request(url);
    if (condition(data)) return data;
    await delay(90);
  } while (Date.now() < end);
  assert.fail('timeout ' + JSON.stringify(data).slice(0, 1200));
}
const finished = batch => !batch.variants.some(row => ['preparing', 'running'].includes(row.status));
try {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Clab verification');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'output.txt'), 'original\n');
  git('add', 'output.txt');
  git('commit', '-qm', 'base');
  const original = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'output.txt'), 'local edit\n');
  for (const id of ['source', 'group']) {
    const now = new Date().toISOString();
    db.createSession({ id, title: id, model: '', agent_id: 'codex', agent_ids: JSON.stringify(allowed), cwd: id === 'source' ? repo : null,
      kind: id === 'group' ? 'group' : 'direct', permission_mode: 'plan', created_at: now, updated_at: now });
  }
  const catalog = await request(base);
  assert.equal(catalog.baseCommit, original);
  assert.equal(catalog.agents.length, 2);
  const payload = { agentIds: ['codex', 'codex'], prompt: 'CODE_VERSIONS', baseCommit: original };
  await request(base, { ...payload, baseCommit: 'a'.repeat(40) }, 409);
  await request(base, { ...payload, agentIds: ['codex'] }, 400);
  await request(base, { ...payload, agentIds: ['codex', 'made-up'] }, 400);
  const batch = await request(base, payload, 202);
  const url = base + '/' + batch.id;
  const choose = row => ({ variantId: row.id, messageId: row.messageId });
  const early = await readUntil(url, () => calls.length === 2);
  assert.ok(early.variants.every(item => item.status === 'running'));
  assert.ok(calls.every(call => call.prompt.includes(payload.prompt)));
  assert.equal(new Set(calls.map(call => call.cwd)).size, 2);
  assert.equal(new Set(calls.map(call => call.sessionId)).size, 2);
  assert.ok(calls.every(call => db.getSession(call.sessionId).permission_mode === 'plan'));
  await request(url + '/adopt', choose(early.variants[0]), 409);
  release.resolve();
  const result = await readUntil(url, finished);
  assert.ok(result.variants.every(item => item.status === 'ready'), JSON.stringify(result));
  const [a, b] = result.variants;
  assert.notEqual(a.workspaceId, b.workspaceId);
  for (const variant of result.variants) {
    const changes = await request('/api/review-workspaces/' + variant.workspaceId);
    assert.deepEqual(changes.files, ['output.txt']);
    assert.ok(changes.patch.includes(variant.sessionId));
    assert.equal(variant.answer, 'answer-' + variant.sessionId);
    assert.deepEqual(variant.checks, []);
  }
  const review = db.default.prepare('SELECT after_version AS version FROM turn_file_reviews WHERE session_id=?').get(b.sessionId);
  assert.ok(review.version);
  db.createVerification({ id: 'test', session_id: b.sessionId, message_id: b.messageId, command_id: 'sample',
    command: 'mock', kind: 'test', label: 'fixture', status: 'pass', workspace_version: review.version,
    output_truncated: 0, created_at: new Date().toISOString() });
  const check = (await request(url)).variants[1].checks[0];
  assert.equal(check.status, 'pass');
  assert.equal(check.version, review.version);
  const current = '/api/sessions/' + b.sessionId + '/turn-records/review-version?messageId=' + b.messageId;
  assert.equal((await request(current)).current, check.version);
  fs.writeFileSync(path.join(db.getSession(b.sessionId).cwd, 'output.txt'), 'further edits');
  assert.notEqual((await request(current)).current, check.version);
  await request(pathFor('group') + '/' + batch.id, undefined, 404);
  await request(url + '/adopt', { variantId: a.id, messageId: b.messageId }, 409);
  assert.equal((await request(url + '/adopt', choose(b))).answer, b.answer);
  await request(url + '/adopt', choose(a), 409);
  assert.equal((await request(url)).adoptedId, b.id);
  assert.equal((await request(base)).history[0].id, batch.id);
  assert.equal(db.getMessagesBySession('source').length, 0);
  assert.equal(git('rev-parse', 'HEAD'), original);
  assert.equal(fs.readFileSync(path.join(repo, 'output.txt'), 'utf8'), 'local edit\n');
  db.deleteMessagesBySession(b.sessionId);
  assert.equal((await request(url)).variants[1].status, 'removed');
  await request(url + '/adopt', choose(b), 409);
  db.updateSession('group', { orchestration: 'research', permission_mode: 'default' });
  const second = await request(pathFor('group'), { agentIds: allowed, prompt: 'ONE_FAILS', baseCommit: null }, 202);
  const path2 = pathFor('group') + '/' + second.id;
  const partial = await readUntil(path2, finished);
  assert.deepEqual(partial.variants.map(item => item.status), ['ready', 'failed']);
  assert.ok(calls.slice(-2).every(call => db.getSession(call.sessionId).permission_mode === 'plan'));
  assert.equal(new Set(calls.slice(-2).map(call => call.cwd)).size, 2);
  await request(path2 + '/adopt', choose(partial.variants[1]), 409);
  assert.equal((await request(path2 + '/adopt', choose(partial.variants[0]))).adoptedId, partial.variants[0].id);
  console.log('PASS solution comparison: parallel sessions, same-agent worktrees, text isolation, failure, checks, scoped adoption, unchanged parent');
} finally {
  release.resolve();
  await new Promise(resolve => server.close(resolve));
  await closeTestDatabases(path.join(root, 'data'));
  const target = fs.realpathSync(root);
  assert.equal(path.dirname(target), parent);
  assert.match(path.basename(target), /^clab-solutions-[A-Za-z0-9]+$/);
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
}
