// Production routes, real Git worktrees and Node tests. No provider calls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { collaborationHost } from './lib/collaboration-host.mjs';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.ts';

const { db, directory, local, headers, close } = await collaborationHost();
const { registry } = await import('../server/agents/registry.ts');
const lookup = registry.get.bind(registry);
const versions = { qoder: '1.2.6', pi: '1.11.0', opencode: '2.6.7' };
registry.get = id => {
  const agent = lookup(id);
  return versions[id] && agent ? { ...agent, status: { ...agent.status, version: versions[id] } } : agent;
};
const cwd = join(directory, 'csv');
const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim();
const endpoint = local + '/api/group-chat';
const get = async id => {
  const res = await fetch(endpoint + '/assistant' + (id ? '?sessionId=' + id : ''), { headers });
  assert.equal(res.status, 200);
  return res.json();
};
const post = (body, path = '') => fetch(endpoint + path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify(body) });
const make = (dir = cwd) => {
  const id = randomUUID(), now = new Date().toISOString();
  db.createSession({ id, title: 'CSV', kind: 'group', model: '', agent_id: null, cwd: dir,
    agent_ids: '["qoder","pi","opencode"]', orchestration: 'dispatch', created_at: now, updated_at: now });
  return id;
};
const start = (view, allowTests = true) => post({ sessionId: view.id, controlId: randomUUID(),
  message: '导出 CSV，保留前导零，转义引号，支持跨行字段。', assistantTeam: { revision: view.revision, allowTests },
  // These overrides must not affect the saved team or the permissions.
  permissionMode: 'bypassPermissions', agentIds: ['codex'], worktree: false, reviewWorktrees: false });
let mode, session, adjustment;
const calls = [];
const csv = "module.exports = rows => rows.map(row => row.map(require('./escape.cjs')).join(',')).join('\\n')";
const escape = 'module.exports = s => /[,"\\n]/.test(s) ? \'"\' + s.replaceAll(\'"\', \'""\') + \'"\' : s';
const original = 'module.exports = () => null';
registry.stream = async function* (agent, ctx) {
  calls.push({ agent, cwd: ctx.cwd, permission: ctx.permissionMode, prompt: ctx.prompt });
  let content = '已完成验收，所有测试均通过。';
  if (ctx.prompt.includes('只负责规划')) {
    if (mode === 'amended' && !adjustment) {
      const { round_id } = db.default.prepare('SELECT round_id FROM turn_usage WHERE session_id=? ORDER BY rowid DESC LIMIT 1').get(session);
      adjustment = await post({ sessionId: session, roundId: round_id, action: 'steer', text: '补充要求，空表导出空字符串。' }, '/adjust');
    }
    content = JSON.stringify({ assignments: [
      { id: 'a', agentId: 'pi', subtask: '实现行序列化', writes: ['csv.cjs'] },
      { id: 'b', agentId: 'opencode', subtask: '实现字段转义', writes: ['escape.cjs'] },
    ] });
  } else if (ctx.prompt.includes('本次只负责')) {
    const first = /本次只负责 (?:a|adjust-1-0)(?:\s|$)/u.test(ctx.prompt);
    const file = first || mode === 'collision' ? 'csv.cjs' : 'escape.cjs';
    if (ctx.permissionMode !== 'plan') {
      await writeFile(join(ctx.cwd, file), first ? csv : mode === 'broken' ? 'module.exports = s => s' : escape);
      if (mode === 'tamper' && first) await writeFile(join(ctx.cwd, 'csv.test.cjs'), 'process.exit(0)');
      if (mode === 'extra' && first) await writeFile(join(ctx.cwd, 'unrelated.md'), 'unexpected');
    }
    content = agent + ' 已交付 ' + file + '，测试通过。';
  }
  yield { type: 'init', sessionId: ctx.sessionId, model: ctx.model };
  yield { type: 'text', content };
  yield { type: 'done', tokens: 12, cost: 0.001 };
};

async function run(kind, dir) {
  calls.length = 0;
  mode = kind;
  session = make(dir);
  const view = await get(session);
  assert.ok(!view.blocked, JSON.stringify(view));
  const res = await start(view);
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(-400));
  const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const done = events.find(e => e.type === 'done');
  const notes = db.getMessagesBySession(session).map(row => row.content).join('\n');
  assert.ok(done, text.slice(-500));
  assert.equal(db.getSession(session).orchestration, 'dispatch');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(await readFile(join(cwd, 'csv.cjs'), 'utf8'), original);
  assert.ok(calls.length && calls.every(c => c.permission !== 'bypassPermissions' && c.agent !== 'codex' && c.cwd !== cwd));
  const tasks = db.default.prepare('SELECT status, adopted FROM child_tracks WHERE session=?').all(session);
  assert.ok(tasks.length > 0 && tasks.every(t => done.teamCompleted || (t.status !== 'finished' && !t.adopted)), notes);
  if (done.pendingHumanReview) assert.ok(db.default.prepare(`SELECT 1 FROM child_outputs o JOIN child_tracks t ON o.track=t.id
    WHERE t.session=? AND t.status='pending' AND o.valid=1 AND t.adopted IS NULL`).get(session), notes);
  return { done, notes, events };
}

async function checkBrowser() {
  const { chromium } = await import('playwright-core');
  const { resolveChromePath } = await import('./lib/chrome.mjs');
  const browser = await chromium.launch({ executablePath: resolveChromePath() });
  try {
    const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 1210, height: 850 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(12000);
    await page.route('**/*', r => r.request().url().startsWith(local + '/') ? r.continue() : r.abort());
    await page.route(/\/api\/(?:agents\/[^/]+\/)?models(?:\?|$)/, r => r.fulfill({ json: { models: [] } }));
    session = make();
    mode = 'browser';
    await page.goto(local + '/chat/' + ASSISTANT_SESSION_ID);
    const toggle = page.locator('[data-assistant-toggle]');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    const toolbar = page.locator('[data-assistant-tree] .assistant-toolbar');
    await toolbar.getByRole('button', { name: '任务看板' }).waitFor();
    const draft = page.locator('t-chat-sender textarea').first();
    await draft.fill('保留我的私人草稿');
    await toolbar.getByRole('button', { name: '发起协作' }).click();
    const dialog = page.locator('[data-assistant-team]');
    const submit = dialog.getByRole('button', { name: '发送并开始分工' });
    const check = dialog.getByRole('checkbox');
    await check.waitFor();
    assert.match(await dialog.innerText(), /本轮预算/);
    await dialog.getByRole('textbox').fill('导出 CSV，自动回归。');
    assert.ok(await submit.isDisabled());
    for (const width of [390, 1210]) {
      await page.setViewportSize({ width, height: 760 });
      for (const el of [toolbar, dialog]) assert.ok(await el.evaluate(e => e.scrollWidth <= e.clientWidth + 1), 'Overflow at ' + width);
    }
    await check.check();
    await submit.click();
    await page.waitForURL(local + '/chat/' + session);
    await page.getByText(/自动验收通过.*通过 5\/5/).first().waitFor();
    assert.ok(calls.length && !calls.some(c => c.prompt.includes('保留我的私人草稿')));
    assert.deepEqual(errors, []);
    console.log('PASS browser assistant launch, narrow window, consent, isolated draft, navigation and test receipt');
  } finally { await browser.close(); }
}

async function verify() {
  await mkdir(cwd);
  git('init', '-q');
  await writeFile(join(cwd, 'csv.cjs'), original);
  await writeFile(join(cwd, 'csv.test.cjs'), [
    "const test = require('node:test'), assert = require('node:assert/strict'), csv = require('./csv.cjs');",
    "test('leading zero', () => assert.equal(csv([['0012']]), '0012'));",
    "test('quote', () => assert.equal(csv([['a\"b']]), '\"a\"\"b\"'));",
    "test('multiline', () => assert.equal(csv([['a\\nb']]), '\"a\\nb\"'));",
    "test('empty', () => assert.equal(csv([]), ''));",
  ].join('\n'));
  await writeFile(join(cwd, 'existing.test.cjs'), "require('node:test')('regression', () => require('node:assert/strict').equal(require('./csv.cjs')([['a','b']]), 'a,b'))");
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline');
  if (process.argv.includes('--ui') || process.argv.includes('--ui-only')) await checkBrowser();
  if (process.argv.includes('--ui-only')) return;
  calls.length = 0;
  const id = make();
  assert.ok((await get()).some(group => group.id === id));
  const view = await get(id);
  assert.equal(view.tests, 2);
  assert.equal(view.head, git('rev-parse', 'HEAD'));
  assert.equal((await start(view, false)).status, 409);
  await writeFile(join(cwd, 'dirty'), 'private');
  assert.match((await get(id)).blocked, /未提交/);
  assert.equal((await start(view)).status, 409);
  await rm(join(cwd, 'dirty'));
  db.updateSession(id, { permission_mode: 'plan' });
  assert.equal((await start(view)).status, 409);
  db.default.prepare('INSERT INTO team_limits VALUES (?,?)').run(id, JSON.stringify({ ...view.limits, calls: 1 }));
  assert.match((await get(id)).blocked, /至少需要 2 次调用/);
  db.default.prepare('UPDATE team_limits SET value=? WHERE session_id=?').run(JSON.stringify({ ...view.limits, usd: 1 }), id);
  assert.match((await get(id)).blocked, /没有本群费用记录/);
  assert.equal(calls.length, 0);
  assert.equal(db.getMessagesBySession(id).length, 0);
  console.log('PASS confirmation, dirty checkout, call and cost limits, changed permission blocked before dispatch');
  const ok = await run('amended');
  assert.equal(adjustment?.status, 200, ok.notes);
  assert.equal(ok.done.teamCompleted, true, ok.notes);
  assert.match(ok.notes, /通过 5\/5/);
  assert.ok(calls.some(c => c.prompt.includes('本次只负责') && c.prompt.includes('空表导出空字符串')));
  console.log('PASS CSV with mid-round amendment and existing regression, all five real Node checks');
  for (const [kind, pattern] of [['broken', /自动验收未通过.*失败 2/], ['collision', /都改动了 csv\.cjs/], ['tamper', /原有测试文件被改动/]]) {
    const { done, notes } = await run(kind);
    assert.equal(done.teamCompleted, false, notes);
    assert.match(notes, pattern);
    console.log('PASS', kind, 'blocked, main checkout unchanged');
  }
  const readOnly = await run('readonly', null);
  assert.match(readOnly.notes, /只读协作/);
  assert.ok(calls.every(c => c.permission === 'plan'));
  const extra = await run('extra');
  assert.equal(extra.done.teamCompleted, false);
  assert.match(extra.notes, /计划外改动 unrelated.md/);
  git('rm', '-q', 'csv.test.cjs', 'existing.test.cjs');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'no tests');
  const pending = await run('manual');
  assert.equal(pending.done.teamCompleted, false, pending.notes);
  assert.equal(pending.done.pendingHumanReview, true);
  assert.match(pending.notes, /待人工验收/);
  console.log('PASS read-only fallback, unplanned edits and pending human acceptance without tests');
}
try { await verify(); } finally { await close(); }
