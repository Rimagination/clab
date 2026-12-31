// Run from the repository root with node --import tsx research/deep-research/probe.mjs
// Observations, not a test that future versions must preserve today's limitations.
import { readResearchEvidence, researchRegister } from '../../server/research-evidence.ts';
import { affectedReportClaims, bindReportClaims, citationProblems } from '../../server/research-report.ts';

const source = (url, locator, excerpt) => ({ title: '模拟样地调查', url, locator, excerpt, finding: excerpt });
const first = source('https://example.org/a#t1', '表 1', '甲地样本为 12 个。');
const second = source('https://example.org/a#t2', '表 2', '乙地样本为 8 个。');
const third = source('https://example.org/b', '表 3', '丙地样本为 4 个。');
const mirror = { ...first, url: 'https://mirror.example.org/a#t1' };
const register = (...sources) => researchRegister([{ scope: '模拟调查', evidence: readResearchEvidence({ sources }) }]);
const before = register(first, second, third);
const after = register(first, source(second.url, second.locator, '乙地样本更正为 6 个。'), third);
const body = '甲地样本为 12 个 [[S1]]。\n\n乙地样本为 8 个 [[S1]]。\n\n丙地样本为 4 个 [[S2]]。';
const precise = body.replace('S1', 'S1.1').replace('S1]]', 'S1.2]]');
const preciseChanges = affectedReportClaims(precise, bindReportClaims(precise, before.versions), after.versions);
const changed = affectedReportClaims(body, bindReportClaims(body, before.versions), after.versions);

const caveat = '不能外推至全国。';
const excerpt = '样本仅取自甲地。'.repeat(60) + caveat;
const saved = readResearchEvidence({ sources: [{ ...first, excerpt }] });
console.log(JSON.stringify({
  packet: { submitted: 4, retained: register(first, second, third, mirror).packets[0].records.length },
  excerpt: {
    submittedLength: excerpt.length, retainedLength: saved.sources[0]?.excerpt.length,
    retainedCaveat: saved.sources[0]?.excerpt.includes(caveat), gaps: saved.gaps,
  },
  sharedMaterial: register(first, mirror).packets[0].records[0].overlap,
  idsForOriginalAndMirror: register(first, mirror).sources.map(s => s.id),
  idsForThreeTables: before.packets[0].records.map(s => s.id),
  onlyTableTwoChanged: { expectedByContent: [2], legacyPage: changed.map(s => s.id), selectedForReview: preciseChanges.map(s => s.id) },
  // This runs the format check only. Model-based review is a separate step.
  citationFormatProblems: {
    unsupportedInference: citationProblems('全国所有样地均为 12 个样本 [[S1]]。', before.sources),
    unknownId: citationProblems('甲地样本为 12 个 [[S9]]。', before.sources),
  },
}, null, 2));
