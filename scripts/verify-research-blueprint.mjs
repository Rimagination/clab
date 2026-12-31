/** A temporary SQLite store, loopback-only queue and scripted research turns. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const tmp = await mkdtemp(join(tmpdir(), 'clab-research-blueprint-'));
process.env.CLAB_DATA_DIR = tmp;
const { default: db, createSession, getSession } = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { registerBlueprints, activeBlueprint } = await import('../server/team-blueprints.ts');
const { beginResearch, finishResearch, saveResearchProgress, submitAssignmentChat, registerResearchQueueRoutes,
  researchQueueState } = await import('../server/research-queue.ts');
const { researchTeamSnapshot } = await import('../server/research-blueprint.ts');
const { runOrchestration } = await import('../server/orchestrator.ts');

const members = ['lead', 'codex', 'gemini', 'claude', 'qoder'];
const agents = members.map(id => ({ id, name: id, status: { availability: 'ready' },
  capabilities: id === 'qoder' ? ['chat'] : ['chat', 'write', 'search'] }));
registry.get = id => agents.find(a => a.id === id);
registry.list = () => agents;
const app = express();
app.use(express.json());
registerBlueprints(app);
registerResearchQueueRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
async function post(path, body) {
  const response = await fetch(origin + path, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(body) });
  assert(response.ok, await response.clone().text());
  return response.json();
}
const templates = body => post('/api/team-blueprints/team', body);
const now = new Date().toISOString();
const question = '核对给定材料的适用范围。';
function begin(id, profile, abort = () => {}) {
  db.prepare("INSERT OR IGNORE INTO messages(id,session_id,role,content,created_at) VALUES (?,'team','user',?,?)").run(id, question, now);
  return beginResearch('team', id, question, abort, profile, member => members.includes(member));
}
const manual = (scope, role, owner) => db.prepare("INSERT OR REPLACE INTO group_assignments VALUES ('team',?,?,?)")
  .run(scope, role, owner);
const adjust = text => submitAssignmentChat(getSession('team'), text).text;
const roles = { plan: 'codex', search: 'gemini', review: 'claude', report: 'codex' };
const profile = { models: { codex: 'unit-model', gemini: 'unit-model' },
  roles: { plan: 'gemini', search: 'codex', review: 'codex', report: 'gemini' } };

async function run(progress, { taskId, roster = members, delegated = false, onCall, denied, limit = 12 } = {}) {
  const calls = [], notes = [];
  let outcome;
  await runOrchestration({
    mode: 'research', members: roster, prompt: question, maxTurns: limit, researchProgress: progress,
    researchRoles: progress.assignments, researchDelegated: delegated,
    saveResearchProgress(p, result) {
      if (taskId) saveResearchProgress('team', taskId, p, result);
      if (result) outcome = result;
    },
  }, {
    displayName: id => id, isUsable: id => members.includes(id) && id !== denied, canPlan: () => false,
    capabilities: id => registry.get(id).capabilities, canSearch: id => id === 'gemini', note: text => notes.push(text),
    async runAgent(id, prompt, phase) {
      calls.push({ id, prompt, phase });
      onCall?.(phase);
      const response = {
        'research-plan': { assignments: [{ agentId: progress.assignments.search ?? 'gemini', subtask: '查证范围', acceptance: '核对原文' }] },
        'research-search': { sources: [{ title: 'Fixture', url: 'https://fixture.invalid/record', excerpt: 'Sample excerpt.', finding: 'Scope limited.' }] },
        'research-review': { assessment: '已查阅记录', followUp: '',
          decision: { question: '优先说明哪个范围？', reason: '影响讨论', options: ['范围一', '范围二'] } },
        'research-report': '【报告正文】\n记录支持有限范围 [[S1]]。',
        'research-report-check': { issues: [] },
      }[phase];
      assert.ok(response, phase);
      return { status: 'ok', messageId: 'reply-' + phase, text: typeof response === 'string' ? response : JSON.stringify(response) };
    },
  });
  return { calls, notes, outcome };
}

try {
  createSession({ id: 'team', title: 'team', model: '', kind: 'group', agent_id: null, sdk_session_id: null,
    agent_ids: JSON.stringify(members), orchestration: 'research', created_at: now, updated_at: now });
  const plain = begin('plain');
  assert(!plain.blueprint);
  assert.deepEqual(plain.assignments, {});
  const legacy = await run(plain);
  assert.equal(legacy.outcome, 'complete');
  assert(legacy.calls.every(c => !c.prompt.includes('本群采用的研究模板')));
  finishResearch('team', true);

  const spec = { name: '材料核对', roles: [
    { title: '规划', duty: '界定研究边界' }, { title: '取证', duty: '记录查证过程', capability: 'search' },
    { title: '独立复核', duty: '核实材料出处' }, { title: '写作', duty: '归纳结论', capability: 'write' },
  ], acceptance: '逐项核对材料版本', deliverable: '结论与材料对照表', calls: 8, review: true, notes: '本机备注' };
  const published = await templates({ action: 'publish', spec });
  const version = published.versions.find(v => v.spec.name === spec.name).id;
  await templates({ action: 'apply', version, picks: Object.values(roles) });
  const team = activeBlueprint('team');
  manual('default', 'search', 'codex');
  manual('once', 'search', 'claude');
  assert.deepEqual(begin('once', profile).assignments, { ...roles, search: 'claude' });
  finishResearch('team', true);
  assert.deepEqual(begin('default', profile).assignments, { ...roles, search: 'codex' });
  finishResearch('team', true);
  db.prepare("DELETE FROM group_assignments WHERE session_id='team'").run();
  const inherited = researchTeamSnapshot(profile, {}, { ...team, picks: ['codex'] });
  assert.deepEqual(inherited.assignments, { ...profile.roles, plan: 'codex' });

  const actual = begin('run', profile);
  assert.deepEqual(actual.assignments, roles);
  assert(!JSON.stringify(actual).includes(spec.notes));
  const result = await run(actual, { taskId: 'run', onCall(phase) {
    if (phase === 'research-search') {
      assert.match(adjust('这次由 Qoder 检索'), /需要 search 能力/);
      assert.match(adjust('这次由 Gemini 复核'), /独立复核/);
    }
    if (phase === 'research-review') {
      assert.match(adjust('这次由 Gemini 写报告'), /尚未开始/);
      assert.match(adjust('这次由 Codex 检索，Gemini 复核，Codex 写报告'), /独立复核/);
    }
  } });
  assert.equal(result.outcome, 'complete');
  assert.deepEqual(result.calls.map(c => c.id), ['codex', 'gemini', 'claude', 'gemini', 'claude']);
  for (const [i, call] of result.calls.entries()) {
    assert(call.prompt.includes(spec.roles[[0, 1, 2, 3, 2][i]].duty));
    assert(call.prompt.includes(spec.acceptance) && call.prompt.includes(spec.deliverable));
    assert(!call.prompt.includes('额外输出 decision') && !call.prompt.includes(spec.notes));
  }
  assert.equal(researchQueueState('team').task.status, 'complete');
  assert(!researchQueueState('team').task.blueprint);
  finishResearch('team', true);

  const fresh = (t = team) => ({ plan: [], lanes: [], ...researchTeamSnapshot(null, {}, t) });
  const conflictingTeam = { ...team, spec: { ...team.spec, roles: [
    ...team.spec.roles, { title: '补充检索', duty: '复查边界', capability: 'search' },
  ] }, picks: [...team.picks, 'codex'] };
  for (const [snapshot, options, reason] of [
    [fresh(), { denied: 'gemini' }, /不支持当前权限/],
    [fresh(), { roster: members.filter(id => id !== 'codex') }, /离群/],
    [fresh({ ...team, picks: ['codex', 'qoder'] }), {}, /能力不足/],
    [fresh({ ...team, picks: ['codex', 'gemini', 'gemini'] }), {}, /独立复核/],
    [fresh({ ...team, picks: [] }), { roster: ['gemini'] }, /独立复核/],
    [{ plan: [], lanes: [], ...researchTeamSnapshot(profile, {}, conflictingTeam) }, {}, /指定了多位成员/],
  ]) {
    const blocked = await run(snapshot, options);
    assert.equal(blocked.calls.length, 0);
    assert.equal(blocked.outcome, 'partial');
    assert.match(blocked.notes.join(''), reason);
  }
  const changed = await run(fresh(), { onCall(phase) {
    if (phase === 'research-plan') registry.get('gemini').capabilities = ['chat'];
  } });
  registry.get('gemini').capabilities = ['chat', 'write', 'search'];
  assert.deepEqual(changed.calls.map(call => call.phase), ['research-plan']);
  assert.equal(changed.outcome, 'partial');
  const baselineReview = await run(fresh({ ...team, spec: { ...team.spec, review: false } }));
  assert(baselineReview.calls.some(call => call.phase === 'research-report-check'));
  assert(baselineReview.calls.some(call => call.phase === 'research-review'));
  const automatic = fresh({ ...team, picks: [] });
  const auto = await run(automatic, { roster: ['codex', 'gemini'] });
  assert.equal(auto.outcome, 'complete');
  assert.equal(automatic.assignments.search, 'gemini');
  assert.equal(automatic.assignments.report, 'gemini');
  assert.equal(automatic.assignments.review, 'codex');
  const limited = fresh({ ...team, spec: { ...team.spec, calls: 3 } });
  assert.equal((await run(limited)).calls.length, 3);
  assert.equal((await run(fresh(), { limit: 3 })).calls.length, 3);
  const delegated = fresh();
  assert.equal((await run(delegated, { delegated: true })).outcome, 'partial');
  assert.equal(delegated.decisions.length, 1);
  assert.equal((await run(delegated)).calls.length, 0);

  let aborted = false;
  const first = begin('resume', null, () => { aborted = true; });
  await templates({ action: 'apply', expected: version, version: 'paper' });
  const steered = await post('/api/research/team/follow-up', { mode: 'steer', text: '缩小查证范围' });
  assert(aborted);
  finishResearch('team', false);
  assert.deepEqual(begin(steered.items[0].id).blueprint, first.blueprint);
  finishResearch('team', false);
  assert.deepEqual(begin('resume').blueprint, first.blueprint);
  finishResearch('team', false);
  const next = begin('next');
  assert.equal(next.blueprint.id, 'paper');
  assert.deepEqual(next.blueprint.stages, ['plan', 'search', 'review', 'report']);
  finishResearch('team', true);
  console.log('Research blueprints passed: legacy, precedence, actual stages, live changes, group permissions, independent review, limits, delegation, steering and resume.');
} finally {
  server.close();
  db.close();
  await rm(tmp, { recursive: true, force: true });
}
