// node --import tsx scripts/verify-context-policy.mjs
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { assembleHistory, assembleGroupTranscript, historySummary, isFailedAssistantRow, recallHistory, visibleText } from '../server/history.ts';
import { historyBudget, reportedWindow, windowSize } from '../server/context-budget.ts';
import { agentHandoffSummary, fitHandoff, sessionHighlights } from '../server/handoff-attachments.ts';
import { estimateTokens } from '../server/context-tokens.ts';

function fixtures(n, pos) {
  const rows = [];
  const add = (role, content) => rows.push({ role, content, id: String(rows.length + 1) });
  for (let i = 1; i <= n; i++) {
    add('user', i === 1 ? '开发订单导出功能，必须输出 CSV。' : i === pos
      ? '更正，导出格式改为 XLSX，原方案作废。' : '请核对第' + i + '列的标题和宽度。');
    add('assistant', i === 1 || i === pos ? '收到。' : '已核对第' + i + '列，标题与示例一致，宽度适合当前样例。');
  }
  return rows;
}

const text = messages => messages.map(m => m.content).join('\n');
{
  // A streaming reply can be patched in place. Recheck the current blocks and
  // keep the visible partial answer separate from a completed history pair.
  const pair = fixtures(1, 1);
  const reply = pair[1];
  reply.blocks = JSON.stringify([{ type: 'tool', output: 'PRIVATE' }, { type: 'text', text: '初稿' }]);
  assert.equal(assembleHistory(pair).messages.at(-1).content, '初稿');
  reply.blocks = JSON.stringify([{ type: 'text', text: '修订稿' }, { type: 'error', message: 'PRIVATE' }]);
  assert.equal(isFailedAssistantRow(reply), true);
  assert.equal(visibleText(reply), '（回复中断）修订稿');
  assert.deepEqual(assembleHistory(pair).messages, []);
  reply.blocks = '{';
  assert.equal(visibleText(reply), reply.content);
  assert.equal(isFailedAssistantRow(reply), false);

  const note = { id: 'research-summary-1', role: 'assistant', content: '研究摘要',
    blocks: JSON.stringify([{ type: 'note', speaker: 'clab', text: '研究摘要' }]) };
  assert.equal(visibleText(note), '研究摘要');
  note.author_agent_id = 'codex';
  assert.equal(visibleText(note), '');
}
{
  const body = 'UNIQUE_LONG_ANSWER ' + '完整内容'.repeat(38);
  const same = fixtures(3,2);
  same[1].content = same[3].content = body;
  same[5].content = body + ' 已更正';
  const packed = assembleHistory(same, { query:'继续' }).messages;
  assert.equal(packed.length,6);
  assert.equal(packed[1].content,body);
  assert.match(packed[3].content,/第2条消息/);
  assert.equal(packed[5].content,body+' 已更正');
  assert.equal(assembleHistory(same,{query:'回查之前原文'}).messages[3].content,body);
}
function views(rows, query = '继续完成导出。') {
  return {
    http: text(assembleHistory(rows, { query }).messages),
    handoff: agentHandoffSummary(rows, null, true, {}),
    httpHandoff: agentHandoffSummary(rows, null, false, {}),
    group: assembleGroupTranscript([...rows, { role: 'user', content: query, id: 'next' }], () => '团队成员'),
  };
}

// Same request, correction and distractors, with only the correction position varied.
let failures = 0;
for (const rounds of [30, 160, 1000]) {
  const hits = { http: 0, handoff: 0, httpHandoff: 0, group: 0 };
  const positions = rounds === 1000 && !process.argv.includes('--full') ? [2, 5, 101, 333, 500, 777, 900, 990, 1000]
    : Array.from({ length: rounds - 1 }, (_, i) => i + 2);
  const start = performance.now();
  for (const pos of positions) {
    for (const [k, value] of Object.entries(views(fixtures(rounds, pos)))) {
      if (value.includes('XLSX')) hits[k]++;
      else failures++;
      assert.ok(estimateTokens(value) <= (k.startsWith('http') ? 2000 : 3200), k);
    }
  }
  console.log({ rounds, cases: positions.length, hits, ms: Math.round(performance.now() - start) });
}
assert.equal(failures, 0, 'user corrections missing from packed history');

// Many replacements of one property must not evict another still-binding rule.
const churn = fixtures(300, 5);
churn[4].content = '不要删除主键 ORIGINAL_FIELD。';
churn[6].content = '输出语言改为西班牙语。';
for (let i = 6; i < 100; i++) {
  churn[2 * i].content = '颜色改为样式' + i + '号。';
  churn[2 * i + 1].content = '已核对样例。'.repeat(12);
}
for (const [name, value] of Object.entries(views(churn))) {
  for (const wanted of ['ORIGINAL_FIELD', '西班牙语', '样式99号', 'XLSX']) {
    assert.ok(value.includes(wanted), name + ' lost a live constraint ' + wanted);
  }
  assert.doesNotMatch(value, /样式57号/);
}

const rows = fixtures(1000, 5);
rows[10].content = '标题颜色为蓝色，必须保留编号中的前导零。';
rows[28].content = '标题颜色改成紫色。';
rows[44].content = '标题颜色改为绿色。';
rows[46].content = '如果标题颜色改成橙色，效果如何？';
rows[62].content = '导出格式改成 ODS。';
rows[64].content = '资料。'.repeat(800) + '禁止编辑 INPUT_SHEET。' + '补充材料。'.repeat(800);
rows[83].content = '代码检查阻塞，先处理文件锁 LOCK_FINDING_17。';
rows[95].content = '登记“蓝鸟”批次，编号 BLUE_4390。';
rows[135].content = '已完成验证，基础用例通过 EARLY_CHECKPOINT。';
rows[173].blocks = JSON.stringify([{ type: 'thinking', text: 'HIDDEN_THOUGHT' },
  { type: 'tool', output: 'RAW_OUTPUT'.repeat(8000) }, { type: 'text', text: '查询标记“海星”编号 SEA_472。' }]);
rows[175].blocks = JSON.stringify([{ type: 'error', text: 'INTERNAL_ERROR' }]);
rows[175].content = '隐藏错误信息 BAD_REPLY。';
rows[183].content = 'API_KEY=sk-test-private-' + '0'.repeat(10);
const original = JSON.stringify(rows);
for (const [name, packed] of Object.entries(views(rows, '回忆之前的“蓝鸟”编号。'))) {
  for (const expected of ['绿色', 'ODS', '前导零', 'INPUT_SHEET', 'EARLY_CHECKPOINT']) {
    assert.ok(packed.includes(expected), name + ' lost ' + expected);
  }
  assert.doesNotMatch(packed, /HIDDEN_THOUGHT|RAW_OUTPUT|INTERNAL_ERROR|BAD_REPLY|sk-test-private/);
  assert.doesNotMatch(packed, /历史值，标题颜色以后续更正为准〕标题颜色改为绿色/);
}
assert.equal(JSON.stringify(rows), original);
const request = '查找之前“蓝鸟”的编号。';
assert.match(recallHistory(rows, request, 500), /BLUE_4390/);
assert.match(recallHistory(rows, '之前卡住的原因？', 500), /LOCK_FINDING_17/);
assert.match(recallHistory(rows, '之前“海星”的编号？', 500), /SEA_472/);
assert.doesNotMatch(recallHistory(rows, '查找之前“海星”的编号', 500), /HIDDEN_THOUGHT|RAW_OUTPUT/);
assert.equal(recallHistory(rows, '继续', 500), '');
assert.doesNotMatch(recallHistory(rows.slice(100), request, 500), /BLUE_4390/);
assert.match(historySummary(rows, { query: request }), /BLUE_4390/);
const latest = rows.at(-1);
latest.content = '进展'.repeat(4000) + '。验证登录页失败。' + '详情'.repeat(4000) + '待办：检查登录页。';
const long = historySummary(rows);
const resized = fitHandoff('【附件交接】\n可引用 "table.csv"\n\n' + long, 480, '继续');
assert.ok(estimateTokens(resized) <= 480);
assert.match(resized, /ODS/);
assert.match(resized, /table\.csv/);
assert.match(long, /验证登录页失败/);
assert.match(long, /待办：检查登录页/);
assert.match(long, /历史值，输出格式/);
const filtered = rows.map((row, i) => i === 62 ? { ...row, content: '已删除' } : row);
assert.doesNotMatch(historySummary(filtered), /ODS/);
assert.match(historySummary(filtered), /XLSX/);
for (const tokenBudget of [0, 8, 48, 128, 300, 512, 1024, 4096, 16384]) {
  const { messages, stats } = assembleHistory(rows, { tokenBudget, query: request });
  assert.ok(stats.tokens <= tokenBudget);
  assert.equal(messages.length % 2, 0);
  messages.forEach((m, i) => assert.equal(m.role, i % 2 ? 'assistant' : 'user'));
  const summary = historySummary(rows, { tokenBudget, paths: ['input.data'], checks: ['fixture passed'] });
  const group = assembleGroupTranscript(rows, () => '助手', { tokenBudget, query: request });
  for (const content of [summary, group]) assert.ok(!content || estimateTokens(content) <= tokenBudget);
}
assert.equal(windowSize(-4, 10000, 5000, NaN), 5000);
assert.equal(historyBudget(2000, {}), 2000);
assert.equal(historyBudget(2000, { size: 8192, used: 8100 }), 0);
assert.ok(historyBudget(2000, { size: 32000 }) > historyBudget(2000, { size: 8192 }));
const report = (used, truncated) => ({ blocks: JSON.stringify([{ type: 'raw', entries: [
  { channel: 'acp:usage_update', payload: { used, size: 8192 }, truncated },
] }]) });
assert.deepEqual(reportedWindow(report(1200, false)), { used: 1200, size: 8192 });
assert.equal(reportedWindow(report(1200, true)), undefined);
assert.equal(reportedWindow(report(-1, false)), undefined);
console.log('PASS revisions, checkpoints, look-back, filtered history, redaction and bounded packets');

const paper = [
  { id: 'q1', role: 'user', content: '研究论文作者识别。必须保护受试者隐私。' },
  { id: 'a1', role: 'assistant', author_agent_id: 'opencode', content: '作者验证的基本想法。' +
    '背景。'.repeat(1100) + '验收时核对作者验证指标“云杉”，唯一编号 CS_1479。' + '方法。'.repeat(1500) },
  { id: 'q2', role: 'user', content: '更正，输出格式改为 XLSX。' },
  { id: 'a2', role: 'assistant', author_agent_id: 'other', content: '另外一个“云杉”的编号 CS_8012。' +
    '背景。'.repeat(2300) + '已通过检查。' },
];
const coverage = {};
const preview = agentHandoffSummary(paper, null, true, {}, '', 1600, undefined, coverage);
assert.deepEqual(coverage, { available: 4, included: 4, clipped: 2 });
assert.ok(estimateTokens(preview) <= 1600);
assert.match(preview, /CS_1479/);
const question = '第一轮的作者验证指标“云杉”编号是什么？';
// A previous version could have saved a snapshot missing the middle fact.
const older = preview.replace(/验收时核对[^。]+CS_1479。/, '…');
assert.doesNotMatch(older, /CS_1479/);
const passages = recallHistory(paper, question, 640, older);
assert.match(passages, /第1轮 opencode：.*CS_1479/);
assert.doesNotMatch(passages, /CS_8012|作者验证的基本想法/);
assert.ok(estimateTokens(passages) <= 640);
assert.equal(recallHistory(paper, question, 640, preview + passages), '');
assert.equal(recallHistory(paper, '回查第99轮的云杉编号', 640), '');
const groupRecall = assembleGroupTranscript([...paper, { id: 'now', role: 'user', content: question }],
  id => id, { since: { cursor: 2, replyId: 'a2' }, tokenBudget: 600 });
assert.match(groupRecall, /opencode：.*CS_1479/);
assert.doesNotMatch(groupRecall, /CS_8012/);
const highlights = sessionHighlights(paper);
assert.ok(highlights.some(h => h.kind === 'correction' && h.messageId === 'q2' && h.text.includes('XLSX')));
assert.ok(highlights.some(h => h.kind === 'progress' && h.messageId === 'a2'));
assert.ok(!sessionHighlights(paper.slice(0, 2)).some(h => h.messageId === 'q2'));
assert.doesNotMatch(JSON.stringify(sessionHighlights(rows)), /HIDDEN_THOUGHT|RAW_OUTPUT|BAD_REPLY|sk-test-private/);
console.log('PASS compact coverage, attributed original passage, ordinal lookup, deduplication, group and task sources');
