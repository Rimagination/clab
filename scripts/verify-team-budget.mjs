import assert from 'node:assert/strict';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, local, headers, close } = await collaborationHost();
const { TeamBudget } = await import('../server/team-budget.ts');
const { startTurnUsage, finishTurnUsage } = await import('../server/turn-records.ts');
const { rankMembers } = await import('../server/team-plan.ts');
const { registry } = await import('../server/agents/registry.ts');
const { teamScheduler } = await import('../server/team-scheduler.ts');
const { createTurnRunner } = await import('../server/turn-runner.ts');
const id = 'budget';
const now = new Date().toISOString();
const members = ['codex', 'gemini'];
const endpoint = local + '/api/team-limits/' + id;
const defaults = { concurrency: 2, calls: null, tokens: null, usd: null, reserveUsd: null, economy: true };
const put = patch => fetch(endpoint, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify({ ...defaults, ...patch }) });
const update = async patch => { const res = await put(patch); assert.equal(res.status, 200); return res.json(); };
const notes = [];
const begin = (round = 'new') => new TeamBudget(id, round, note => notes.push(note));
const hold = (budget, agent = 'codex') => budget.reserve(agent, 'work', 'test');
try {
  db.createSession({ id, title: 'Budget fixture', kind: 'group', model: '', agent_ids: JSON.stringify(members),
    orchestration: 'leader', created_at: now, updated_at: now });
  assert.ok([401,403].includes((await fetch(endpoint)).status));
  assert.equal((await fetch(endpoint, { headers: { ...headers, origin: 'https://other.invalid' } })).status, 403);
  assert.equal((await fetch(local + '/api/team-limits/isolated', { headers })).status, 404);
  for (const invalid of [{ calls: -1 }, { calls: 1.5 }, { concurrency: 17 }, { tokens: '1' }, { usd: 1, reserveUsd: 2 }, { economy: 1 }])
    assert.equal((await put(invalid)).status, 400);
  await update({ usd: 1 });
  assert.match(hold(begin()).error, /没有本群费用记录/);
  await update({ usd: 1, reserveUsd: 0.4 });
  const cold = begin();
  const a = hold(cold), b = hold(cold);
  assert.ok(cold.pressure);
  assert.match(hold(cold).error, /美元/);
  b.settle({ skipped: true });
  a.settle({ costUSD: 0.1 });
  a.settle({ costUSD: 40 });
  hold(cold).settle({});
  assert.match(hold(cold).error, /未报告费用/);
  await update({ tokens: 1050 });
  const token = begin();
  assert.match(token.reserve('codex','work','x'.repeat(4000)).error, /Token/);
  hold(token).settle({});
  assert.match(hold(token).error, /未报告 Token/);
  console.log('PASS local-only limits, malformed settings, concurrent reservations, cancellation, unknown charges and missing receipts');

  for (const [agentId, cost, tokens] of [['codex', 0.1, 40], ['gemini', 0.04, 20]]) {
    startTurnUsage({ id: agentId, agentId, sessionId: id, roundId: agentId, phase: 'work' });
    finishTurnUsage(agentId, 'ok', { cost, tokens });
  }
  const view = await update({ usd: 1, tokens: 200 });
  assert.deepEqual(view.forecast, { usd: 0.07, tokens: 30, rounds: 2 });
  const budget = begin();
  const task = { subtask: 'test', requires: ['code'], preferred: 'codex' };
  const order = current => rankMembers([...members, 'other'], task, {
    isUsable: () => true, capabilities: id => id === 'other' ? [] : ['code'], economyCost: id => current.economyCost(id),
    skillScore: id => id === 'codex' ? 10 : 0,
  }, new Set()).map(c => c.id);
  assert.deepEqual(order(budget), members);
  hold(budget).settle({ costUSD: 0.8, tokens: 151 });
  assert.ok(budget.pressure);
  assert.match(notes.join(' '), /75%/);
  assert.deepEqual(order(budget), ['gemini', 'codex']);
  hold(budget, 'gemini').settle({ costUSD: 0.3, tokens: 21 });
  assert.match(hold(budget).error, /美元/);
  assert.match(notes.join(' '), /超过预留/);
  await update({ usd: 1, economy: false });
  const manual = begin();
  hold(manual).settle({ costUSD: 0.8 });
  assert.deepEqual(order(manual), members);
  await update({ calls: 1 });
  assert.match(hold(begin('codex')).error, /次数/);
  console.log('PASS median forecast, eligible low-cost routing, overspend stop, opt-out, prior round ledger on resume');

  const called = [];
  registry.stream = async function* (agent) {
    called.push(agent);
    yield { type: 'text', content: 'Result' };
    yield { type: 'done', cost: 0.16, tokens: 70 };
  };
  const runner = createTurnRunner({ session: { id }, roundId: 'parallel', enforceTeamLimits: true,
    signal: new AbortController().signal, emitBlocks() {} });
  const results = await Promise.all(members.map(agent => runner.runAgent(agent, 'Sample', 'work')));
  assert.deepEqual(results.map(r => r.status).sort(), ['aborted','ok']);
  assert.equal(called.length, 1);
  assert.match(runner.blocked, /次数/);
  assert.equal(teamScheduler.status(id).active, 0);
  assert.match(hold(begin('parallel')).error, /次数/);
  await update({ usd: 0.01 });
  const send = async () => {
    const response = await fetch(local + '/api/group-chat', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '请完成小组分工并校对报告', agentIds: members, sessionId: id, orchestration: 'leader' }) });
    assert.equal(response.status, 200);
    return response.text();
  };
  const output = await send();
  assert.match(output, /超出本轮美元预算/);
  assert.match(output, /"teamCompleted":false/);
  assert.equal(called.length, 1);
  assert.equal(teamScheduler.status(id).waiting, 0);
  assert.match(db.default.prepare('SELECT routing_notes FROM group_turn_timing WHERE session_id=? ORDER BY rowid DESC').get(id).routing_notes, /超出本轮美元预算/);
  console.log('PASS real group SSE, shared turn runner, parallel call cap, no dispatch over budget or false completion');
} finally { await close(); }
