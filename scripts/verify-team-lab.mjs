import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { collaborationHost } from './lib/collaboration-host.mjs';

const { db, local, headers, close } = await collaborationHost();
const { registry } = await import('../server/agents/registry.ts');
const members = ['claude','codex','gemini'];
const now = new Date().toISOString();
for (const id of ['science','other']) db.createSession({ id, kind:'group', title:id, model:'', agent_id:null,
  agent_ids:JSON.stringify(members), orchestration:'leader', created_at:now, updated_at:now });
const kit = '/api/team-blueprints/science', lab = '/api/team-lab/science';
const test = async (path,body,expected=200,method=body ? 'POST' : 'GET') => {
  const r = await fetch(local+path,{headers:{...headers,'Content-Type':'application/json'},method,body:JSON.stringify(body)});
  const text = await r.text();
  assert.equal(r.status,expected,path+' '+text.slice(-400));
  return r.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text;
};
const tasks = JSON.parse(readFileSync(new URL('../public/benchmarks/clab-v1.json',import.meta.url),'utf8')).tasks;
const calls = [];
let mode = 'normal';
registry.supportsIsolatedReview = () => true;
registry.stream = async function* (agent,ctx) {
  calls.push({agent,...ctx});
  if (mode === 'delay') await pause(100);
  if (mode !== 'unknown') yield {type:'init',sessionId:ctx.sessionId,model:ctx.model};
  yield {type:'text',content:ctx.prompt.includes('PASS') ? 'PASS\nverdict-private' : 'delivery-'+calls.length};
  yield mode === 'unknown' ? {type:'done'} : {type:'done',tokens:10,cost:0.01};
};
try {
  for (const path of [kit,lab]) {
    assert.ok([401,403].includes((await fetch(local+path)).status));
    await test(path.replace('science','isolated'),undefined,404);
  }
  const initial = await test(kit);
  const alternate = kit.replace('science','other');
  const selection = {action:'apply',version:'question',coordinator:'codex',expectedCoordinator:'claude',
    expectedAgent:'codex',picks:['claude','gemini']};
  await test(alternate,{...selection,coordinator:'outsider'},400);
  await test(alternate,{...selection,expectedCoordinator:'gemini'},409);
  await test(alternate,{...selection,expectedAgent:'gemini'},409);
  await test(alternate,{...selection,picks:['outsider']},400);
  db.default.exec("CREATE TEMP TRIGGER fail_binding BEFORE INSERT ON team_binding WHEN NEW.session = 'other' BEGIN SELECT RAISE(ABORT, 'write failed'); END;");
  try { await test(alternate,selection,400); }
  finally { db.default.exec('DROP TRIGGER fail_binding'); }
  assert.equal((await test(alternate)).coordinator,'claude');
  assert.ok(!(await test(alternate)).active);
  assert.equal(db.default.prepare("SELECT COUNT(*) AS n FROM team_role_choices WHERE session = 'other'").get().n,0);
  console.log('PASS stale coordinator, changed binding, non-member and failed writes leave no partial save');
  const presets = initial.versions.slice(0,4).map(v => v.spec);
  assert.deepEqual(presets.map(p => p.name),tasks.slice(0,4).map(t => t.title));
  assert.equal(new Set(presets.map(p => p.acceptance)).size,4);
  assert.match(presets[1].deliverable,/证据矩阵/);
  assert.match(presets[2].acceptance,/立场/);
  assert.match(presets[3].acceptance,/未提供研究材料/);
  for (const v of initial.versions) assert.deepEqual(await test(kit,{action:'preview',spec:v.spec}),v.spec);
  const minimal = {name:'论证组',roles:[{title:'分析',duty:'整理理由'},{title:'反驳',duty:'寻找反例',after:0}]};
  for (const spec of [{...minimal,cwd:'private'},{...minimal,tools:['password=123']},{...minimal,roles:[{...minimal.roles[0],after:0}]},
    {...minimal,roles:[minimal.roles[0],minimal.roles[0]]}]) await test(kit,{action:'publish',spec},400);
  const first = (await test(kit,{action:'publish',spec:minimal})).versions[0];
  assert.equal(first.spec.roles[0].capability,'chat');
  assert.deepEqual(first.spec.steps,['整理理由','寻找反例']);
  const picks = ['gemini','codex'];
  await test(kit,{action:'apply',version:first.id,picks:['invalid']},400);
  assert.deepEqual((await test(kit,{action:'apply',version:first.id,picks})).picks,picks);
  const publish = {action:'publish',version:first.id,spec:{...first.spec,notes:'new'}};
  const second = (await test(kit,publish)).versions[0];
  assert.equal(second.version,2);
  await test(kit,publish,409);
  await test(kit,{action:'apply',version:second.id},409);
  await test(kit,{action:'apply',version:second.id,expected:first.id});
  await test(kit,{action:'apply',version:second.id,expected:second.id});
  assert.deepEqual((await test(kit,{action:'rollback',expected:second.id})).picks,picks);
  assert.deepEqual((await test(kit.replace('science','other'))).picks,[]);
  const dual = await test(alternate,{...selection,picks:['codex','gemini']});
  assert.equal(dual.coordinator,'codex');
  assert.deepEqual((await test(alternate)).picks,['codex','gemini']);
  assert.equal(calls.length,0);
  console.log('PASS presets, minimal template, preview, invalid import, member scope, immutable versions, stale writes and rollback');
  const send = message => test('/api/group-chat',{sessionId:'science',agentIds:members,orchestration:'leader',message});
  const transcript = await send('请分工完成这项论证并核对结论');
  assert.deepEqual(calls.map(c => c.agent),['gemini','codex','claude'],transcript.slice(-750));
  assert.match(calls[0].prompt,/本次只负责 r0/);
  assert.match(calls[1].prompt,/前置任务 r0[\s\S]*delivery-1/);
  calls.length = 0;
  await send('你好');
  assert.deepEqual(calls.map(c => c.agent),['claude']);
  assert.doesNotMatch(calls[0].prompt,/本次只负责/);
  calls.length = 0;
  console.log('PASS actual group routing, pinned roles and upstream evidence, normal chat bypass');
  const stream = registry.stream;
  registry.stream = async function* (agent,ctx) {
    const stage = Math.floor(calls.length/2);
    const evidence = 'stage-output-'+stage;
    calls.push({agent,...ctx});
    yield {type:'text',content:ctx.isolatedReview
      ? JSON.stringify({ verdicts:[{id:'r'+stage,score:97,verdict:'pass',reason:'checked',evidence}],issues:[] })
      : evidence};
    yield {type:'done',tokens:10,cost:0.01};
  };
  let active = first.id;
  for (const preset of initial.versions.slice(0,4)) {
    await test(kit,{action:'apply',version:preset.id,expected:active});
    active = preset.id;
    const text = await send('请分工完成任务并验收，'+preset.spec.name);
    assert.match(text,/通过 4\/4/,text.slice(-900));
    assert.equal(calls.length,8);
    for (const [i,role] of preset.spec.roles.entries()) {
      assert.ok(calls[2*i].prompt.includes('本次只负责 r'+i) && calls[2*i].prompt.includes(role.duty));
      assert.ok(calls[2*i+1].isolatedReview && calls[2*i+1].prompt.includes(preset.spec.acceptance));
      assert.notEqual(calls[2*i+1].agent,calls[2*i].agent);
    }
    for (const i of [0,1,2]) assert.ok(calls[6].prompt.includes('stage-output-'+i));
    calls.length = 0;
    console.log('PASS staged workflow and independent review',preset.spec.name);
  }
  registry.stream = stream;
  await test(kit,{action:'apply',version:first.id,expected:active,picks});
  const research = JSON.parse(readFileSync(new URL('../research/deep-research/cases.json',import.meta.url),'utf8')).tasks;
  const start = {action:'start',primary:'codex',peer:'gemini',models:{codex:'gpt-5.4',gemini:'gemini-2.5-pro'},task:research[4],confirm:true};
  await test(lab,{...start,confirm:false},400);
  await test(lab,{...start,models:{...start.models,gemini:'gpt-5.4'}},400);
  process.env.CLAB_GROUP_MAX_TURNS='3';
  await test(lab,start,409);
  process.env.CLAB_GROUP_MAX_TURNS='8';
  const finish = async id => {
    for (let i=0;i<150;i++) {
      const r = await test(lab+'?id='+id);
      if (r.state !== 'running') return r;
      await pause(40);
    }
    assert.fail('Timed out');
  };
  const {id} = await test(lab,start,202);
  const blind = await finish(id);
  assert.equal(blind.state,'grading',JSON.stringify(blind).slice(-1000));
  assert.ok(blind.cells.every(c => !c.stats && c.state === 'done' && !c.answer.includes('verdict-private')));
  assert.equal(blind.profiles,undefined);
  assert.equal(calls.length,11);
  assert.equal(new Set(calls.map(c => c.sessionId)).size,11);
  assert.ok(calls.every(c => c.isolatedReview && c.permissionMode === 'plan' && !c.allowedTools.length && !c.prompt.includes(start.task.rubric)));
  await test(lab.replace('science','other')+'?id='+id,undefined,404);
  await test(lab,{action:'grade',id,grades:{}},400);
  const checks = ['pass','pass','fail','pass','unknown'];
  const grade = r => test(lab,{action:'grade',id:r.id,grades:Object.fromEntries(r.cells.map(c => [c.id,{marks:[5,4,3,4],interventions:1,checks,critical:true}]))});
  const revealed = await grade(blind);
  assert(revealed.cells.every(c => c.stats.critical && c.stats.checks.join() === checks.join()));
  assert.deepEqual(revealed.cells.map(c => c.stats.strategy).sort(),['cross','review','same','solo']);
  assert.ok(revealed.cells.every(c => c.stats.checked && c.stats.score === 80 && c.stats.tokens === c.stats.calls*10));
  const review = revealed.cells.find(c => c.stats.strategy === 'review').stats;
  assert.equal(review.usd,0.04);
  assert.equal(review.reviewReason,'verdict-private');
  assert.equal(review.accepted,true);
  assert.equal(db.default.prepare("SELECT COUNT(*) n FROM turn_usage WHERE phase='benchmark'").get().n,11);
  assert.deepEqual((await test(kit)).versions.find(v => v.id === first.id).results,{runs:1,avg:80});
  assert.ok((await test(kit.replace('science','other'))).versions.every(v => !v.results));
  console.log('PASS 11 isolated calls, private rubric, anonymous shuffled arms, grade reveal, separate cost and group statistics');
  mode='unknown';
  const unknown = await grade(await finish((await test(lab,start,202)).id));
  assert.ok(unknown.cells.every(c => !c.stats.checked && c.stats.usd === null && c.stats.tokens === null));
  assert.equal((await test(kit)).versions.find(v => v.id === first.id).results.runs,1);
  mode='delay';
  const pending = await test(lab,start,202);
  await test(lab,start,409);
  await test(lab,{action:'delete',id:pending.id},409);
  await test(lab,{action:'stop',id:pending.id},202);
  assert.equal((await finish(pending.id)).state,'stopped');
  await test(lab,{action:'delete',id:pending.id},204);
  await test(lab+'?id='+pending.id,undefined,404);
  await test(kit,{action:'clear',expected:first.id});
  assert.ok(!(await test(kit)).active);
  console.log('PASS missing receipts, same-vendor rejection, budget, double start, stop, delete and disable');
} finally { await close(); }
