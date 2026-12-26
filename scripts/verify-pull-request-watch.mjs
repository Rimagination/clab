// node --import tsx scripts/verify-pull-request-watch.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';

const parent = realpathSync(tmpdir());
const root = mkdtempSync(path.join(parent, 'clab-pr-watch-'));
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
process.env.CLAB_DATA_DIR = path.join(root, 'data');
const { default: db, createSession } = await import('../server/db.ts');
const { rememberWorktree } = await import('../server/worktree-review.ts');
const { readWatchSnapshot, registerPullRequestWatchRoutes } = await import('../server/pull-request-watch.ts');
const repository = 'example/watch-test';
const number = 23;
const head = 'a'.repeat(40);
const review = { state: 'OPEN', number, headRefOid: head, latestReviews: [],
  statusCheckRollup: [{ name: 'CI', conclusion: 'SUCCESS' }, { name: 'Tests', conclusion: 'SUCCESS' }] };
const comments = [];
let attempts = 0;
let offline = false;
async function mock(args) {
  if (args[1] === 'view') {
    attempts++;
    if (offline) throw new Error('Offline');
    return JSON.stringify(review);
  }
  if (args[0] === 'api' && args[1].includes('/comments?')) {
    return JSON.stringify(args[1].includes('/issues/') ? comments : []);
  }
  assert.fail('unexpected GitHub command ' + JSON.stringify(args));
}
const read = (repo, value) => readWatchSnapshot(repo, value, mock);
const app = express();
app.use(express.json());
let scan = registerPullRequestWatchRoutes(app, read);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port + '/api/pull-request-watches';
const post = (body, suffix = '') => fetch(url + suffix, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const items = async () => (await (await fetch(url)).json()).items;
const mark = item => post({ notificationId: item.notificationId }, '/' + item.id + '/read');
let now = Date.now();
const tick = () => scan(now += 11 * 60_000);
try {
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  for (const id of ['one', 'two', 'group']) {
    const at = new Date().toISOString();
    createSession({ id, title: id, model: '', cwd: root, kind: id === 'group' ? 'group' : 'direct', created_at: at, updated_at: at });
  }
  const subscription = { sessionId: 'one', repository, number, head };
  assert.equal((await post({ ...subscription, repository: 'unrelated/other' })).status, 409);
  assert.equal(attempts, 0);
  assert.equal((await post({ ...subscription, head: 'b'.repeat(40) })).status, 409);
  assert.equal((await post(subscription)).status, 200);
  assert.equal((await post(subscription)).status, 200);
  assert.equal((await items()).length, 1);
  assert.equal((await items())[0].notificationId, undefined);
  await scan(now);
  assert.equal(attempts, 3);
  // A new scheduler, with no in-memory watches, must honor the persisted one.
  scan = registerPullRequestWatchRoutes(express(), read);
  review.statusCheckRollup.reverse();
  await tick();
  assert.equal((await items())[0].notificationId, undefined);
  review.statusCheckRollup[0].conclusion = 'FAILURE';
  await tick();
  const failed = (await items())[0];
  assert.deepEqual(failed.changes, ['failure']);
  await tick();
  assert.equal((await items())[0].notificationId, failed.notificationId);
  comments.push({ id: 1, body: 'Untrusted external text' });
  review.latestReviews.push({ state: 'CHANGES_REQUESTED' });
  await tick();
  await mark(failed);
  const changed = (await items())[0];
  assert.deepEqual(changed.changes, ['failure', 'comments', 'reviews']);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM pull_request_watches').all()), /Untrusted/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
  await mark(changed);
  assert.equal((await post({ ...subscription, sessionId: 'two' })).status, 200);
  const second = (await items()).find(item => item.sessionId === 'two');
  await fetch(url + '/' + second.id, { method: 'DELETE' });
  assert.equal((await items()).length, 1);
  review.state = 'MERGED';
  await tick();
  const merged = (await items())[0];
  assert.equal(merged.active, false);
  assert.deepEqual(merged.changes, ['merged']);
  const count = attempts;
  await tick();
  assert.equal(attempts, count);
  await mark(merged);
  assert.deepEqual(await items(), []);
  rememberWorktree('group', 'group', { baseDir: root }, { dir: path.join(root, 'wt'), branch: 'feature', baseCommit: head, agentId: 'codex' });
  const workspaceId = db.prepare('SELECT id FROM review_workspaces').get().id;
  review.state = 'OPEN';
  assert.equal((await post({ workspaceId, repository, number, head })).status, 200);
  assert.equal((await items())[0].sessionId, 'group');
  review.state = 'CLOSED';
  await tick();
  assert.deepEqual((await items())[0].changes, ['closed']);
  await mark((await items())[0]);
  review.state = 'OPEN';
  await post(subscription);
  offline = true;
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual((await items())[0].changes, ['unavailable']);
  assert.equal((await items())[0].active, false);
  offline = false;
  await post(subscription);
  git('remote', 'remove', 'origin');
  await tick();
  assert.deepEqual((await items())[0].changes, ['moved']);
  console.log('PASS PR watch: origin/head, restart, dedup, CI, comments, reviews, no sends, session isolation, stop, merge/close, retries');
} finally {
  server.close();
  db.close();
  const target = realpathSync(root);
  assert.equal(path.dirname(target), parent);
  assert.match(path.basename(target), /^clab-pr-watch-[A-Za-z0-9]+$/);
  rmSync(target, { recursive: true, force: true });
}
