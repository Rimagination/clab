import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runOrchestration } from '../server/orchestrator.ts';
import { researchRegister, readResearchEvidence } from '../server/research-evidence.ts';
import { researchDelivery } from '../server/research-delivery.ts';
import { bindReportClaims, affectedReportClaims, citationProblems } from '../server/research-report.ts';
import { correctedRecords } from '../server/research-direction.ts';

const make = (locator, excerpt, url = 'https://example.org/a') => ({
  url, locator, excerpt, title: '样地观测', finding: excerpt, datasetId: 'P17',
});
const area = make('表 1', '面积为 8 公顷。');
const rate = make('表 2', '年净差为 0.5 吨/公顷。');
const alt = make('表 3', '乙站为 3 吨/年。', 'https://example.org/b');
const evidence = sources => readResearchEvidence({ sources });
const long = '样本仅取自甲地。'.repeat(60) + '不能外推至全国。';
assert.equal(evidence([{ ...area, excerpt: long }]).sources[0].excerpt, long);
const oversized = evidence([{ ...area, excerpt: long.repeat(6) }]);
assert(oversized.incomplete && oversized.gaps && !oversized.sources.length);
assert(evidence(Array(10).fill(area)).incomplete);
const lane = { scope: '甲站', evidence: evidence([area, rate, alt]), agentId: 'a', followUp: false, failed: false };
const reg = researchRegister([lane]);
assert.deepEqual(reg.packets[0].records[0].overlap, ['S2']);
assert.equal(citationProblems('错误引用 [[S1.7]]。', reg.sources).length, 1);
const old = '面积为 8 公顷 [[S1.1]]。\n\n甲站为 4 吨/年 [[S1.2]]。\n\n甲高于乙 [[S2]]。\n\n因此超过目标 [[S2]]。';
const links = [{ claim: '甲高于乙', reliesOn: '甲站为 4' }, { claim: '因此超过目标', reliesOn: '甲高于乙' }];
const claims = bindReportClaims(old, reg.versions, links);
const updated = researchRegister([lane], [{ sourceId:'S1', records:[{ ...rate, excerpt:'更正净差。' }, area] }]);
assert.deepEqual(affectedReportClaims(old, claims, updated.versions).map(c => c.id), [2,3,4]);
assert.equal(updated.versions['S1.1'], reg.versions['S1.1']);
const correction = { ref:'S1.2', excerpt:'净差现改为 0.25 吨/公顷。', finding:'本轮用户更正' };
assert.equal(correctedRecords([correction], '用户没说这个数', reg), undefined);

async function run(reply, extra = {}) {
  const calls = [], published = [];
  const progress = extra.researchProgress ?? { lanes: [], plan: [] };
  let outcome;
  await runOrchestration({
    mode: 'research', members: ['a', 'b', 'c'], controllerAgentId: 'a', maxTurns: 10,
    prompt: '旧结论干扰项。核对样地数据', taskPrompt: '核对样地数据', researchProgress: progress,
    saveResearchProgress(_, result) { if (result) outcome = result; },
    publishResearchReport(id, text) { published.push({ id, text }); return true; }, ...extra,
  }, {
    displayName: id => id, isUsable: () => true, canSearch: () => true, note() {},
    async runAgent(id, prompt, phase, _round, format) {
      const n = calls.push({ id, prompt, phase });
      const answer = await reply({ id, phase, prompt, n });
      const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
      format?.(text);
      return { status: 'ok', text, messageId: 'm'+n };
    },
  });
  return { calls, progress, published, outcome };
}
for (const members of [['a'],['a','b']]) {
  const simple = await run(() => ({ action:'answer', sources:[area], answer:'面积为 8 公顷 [[S1.1]]。' }), { members });
  assert.equal(simple.calls.length, 1);
  assert.equal(simple.outcome, 'complete');
  assert.match(researchDelivery(simple.progress, simple.outcome), /https:\/\/example.org\/a/);
}
const job = { action:'investigate', assignments:[
  {agentId:'b',subtask:'找原文'}, {agentId:'c',subtask:'找反例',independent:true},
] };
let simultaneous = 0, highest = 0;
const complex = await run(async ({ id, phase, prompt, n }) => {
  if (n === 1) return job;
  if (phase === 'research-search' || phase === 'research-independent') {
    if (phase === 'research-independent') assert(!prompt.includes('旧结论干扰项'));
    highest = Math.max(highest, ++simultaneous);
    await new Promise(resolve => setTimeout(resolve, id==='b' ? 1 : 6));
    simultaneous--;
    return { sources: id==='b' ? [area,rate] : [alt] };
  }
  if (phase === 'research-review' && n === 4) {
    assert(prompt.includes('表 1') && prompt.includes('表 3'));
    return { action:'investigate', assignments:[{agentId:'a',subtask:'核对样本重叠'}] };
  }
  if (phase === 'research-review') return { action:'report', reportBy:'c', checkBy:'b' };
  if (phase === 'research-report') return old;
  return { issues:[], dependencies:links };
});
assert.equal(highest, 2);
assert.equal(complex.outcome, 'complete');
assert.deepEqual(complex.calls.slice(-2).map(c => c.id), ['c','b']);
assert.deepEqual(complex.progress.reportDraft.claims.at(-1).inherited, ['S1.2']);
const before = structuredClone(complex.progress);
const revised = await run(({ phase, prompt }) => {
  if (phase === 'research-plan') return { action:'inspect', reusePrevious:true };
  if (phase === 'research-review') {
    assert(prompt.includes('前次报告') && prompt.includes('表 2'));
    return { action:'revise', corrections:[correction] };
  }
  assert.equal(phase,'research-report-check');
  if (prompt.includes('甲高于乙')) {
    const { blocks } = JSON.parse(prompt.split('<report-data>').at(-1).split('</report-data>')[0]);
    assert.deepEqual(blocks.map(b => b.id),[2,3,4]);
    return { issues: [
      { block:2, quote:'甲站为 4', replacement:'甲站为 2', reason:'面积乘净差' },
      { block:3, quote:'甲高于乙', replacement:'甲低于乙', reason:'乙站为 3' },
      { block:4, quote:'因此超过目标', replacement:'因此未超过目标', reason:'未达到 3' },
    ], revisionSummary:'甲站降至 2 吨/年，低于乙站。监测面积未变。' };
  }
  return { issues:[] };
}, { previousStudy:{ id:'old',goal:'先前调查',progress:complex.progress },taskPrompt:correction.excerpt });
assert.deepEqual(complex.progress, before);
assert.equal(revised.outcome,'complete');
assert.equal(revised.published[0].id,'m2');
assert.match(revised.published[0].text,/甲低于乙/);
assert.match(researchDelivery(revised.progress,'complete'), /低于乙站/);
assert.equal(revised.progress.reportDraft.changes.length,3);
assert.deepEqual(revised.progress.reportDraft.claims.at(-1).inherited,['S1.2']);
const limited = await run(({ n }) => n===1 ? job : {sources:[area]}, { maxTurns:2 });
assert.equal(limited.calls.length,2);
assert.equal(limited.progress.pendingSearches.length,1);
assert(researchDelivery(limited.progress,'partial','本轮额度已用完。').endsWith('本轮额度已用完。'));
const resume = await run(({n}) => n===1 ? {sources:[alt]} : { action:'answer',answer:'甲站面积为 8 公顷 [[S1.1]]。' },
  {researchProgress:limited.progress});
assert.deepEqual(resume.calls.map(c=>c.id), ['c','a']);
const pause = await run(() => ({ action:'pause',summary:'没有取得原文。',nextStep:'请补充原文页码。' }));
assert.equal(pause.calls.length,1);
assert.match(researchDelivery(pause.progress,pause.outcome), /补充原文页码/);
const ask = await run(() => ({ action:'ask', decision:{question:'研究范围？',reason:'资料不可互换',options:['甲站','乙站']} }),{researchDelegated:true});
assert.equal(ask.progress.decisions.length,1);
const samples = JSON.parse(readFileSync(new URL('../research/deep-research/cases.json',import.meta.url))).tasks;
assert.equal(samples.length,6);
assert(samples.every(t => t.rubric.match(/[①-⑤]/g).length === 5));
console.log('PASS model-directed decisions, independent checks, budget resume, evidence lineage, correction and 6 lab tasks');
