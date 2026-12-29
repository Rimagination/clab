// Deterministic offline checks. Live answer quality is scored separately.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { assembleGroupTranscript, assembleHistory, recallHistory } from '../server/history.ts';
import { agentHandoffSummary, handoffForTurn } from '../server/handoff-attachments.ts';
import { estimateTokens } from '../server/context-tokens.ts';
import { historyBudget } from '../server/context-budget.ts';
import { foldRecords, recordKeys } from '../server/context-records.ts';

function fixture(name, hash) {
  const data = readFileSync(new URL('./fixtures/context-benchmark/' + name + '.json', import.meta.url));
  assert.equal(createHash('sha256').update(data).digest('hex'), hash);
  return JSON.parse(data.toString());
}
const dialogues = fixture('dialogue', 'cf5d014dfeb615adf7fa7bb327708e1fdcc4409174b141a79f00e000962e7d0c');
const lookups = fixture('lookup', '860c68f89bc3d49a007e86d389e371d8e694a9d2c48aa172a423bb7551ebb5da');
const modelCounts = { orders: 11488, field: 11238, build: 11310 }; // o200k_base on messages joined with LF
const source = pairs => pairs.map(([role, content], i) => ({ role, content, id: 'm' + i }));
const transcript = (rows, query, budget) => assembleGroupTranscript(rows, () => '成员', { query, tokenBudget: budget });
const http = (rows, query, budget) => {
  const { messages, stats } = assembleHistory(rows, { query, tokenBudget: budget });
  assert.equal(messages.length % 2, 0);
  messages.forEach((m, i) => assert.equal(m.role, i % 2 ? 'assistant' : 'user'));
  assert.ok(stats.tokens + messages.length * 5 <= budget);
  return messages.map(m => m.content).join('\n');
};
for (const [name, { rows: pairs, gold }] of Object.entries(dialogues)) {
  const rows = source(pairs);
  const original = pairs.map(([, s]) => s).join('\n');
  const estimate = estimateTokens(original);
  assert.ok(estimate >= modelCounts[name] && estimate <= 1.1 * modelCounts[name], name + ' token calibration');
  const { ids, ask, gold: values } = lookups[name];
  const matched = Object.entries(ids).map(([q, id]) => {
    const lines = original.split('\n').filter(l => l.startsWith(id + ','));
    assert.equal(lines.length, 1, name + ' must have a unique record for ' + id);
    assert.equal(lines[0].split(',')[3], values[q]);
    return lines[0];
  });
  const required = Object.values(gold).filter(a => /^[A-Z]+[-_]\d/.test(a));
  const budget = historyBudget(3200, {});
  const hit = (ctx, label) => {
    for (const line of matched) assert.ok(ctx.includes(line), name + ' missing ' + line + ' in ' + label);
  };
  for (const limit of [1600, budget, historyBudget(3200, { size: 32768 })]) {
    const coverage = {};
    const preview = agentHandoffSummary(rows, null, true, {}, '', limit, undefined, coverage);
    assert.equal(coverage.clipped, 15);
    assert.ok(estimateTokens(preview) <= limit);
    for (const fact of required) assert.ok(preview.includes(fact), name + ' missing ' + fact);
    const { handoff, recall } = handoffForTurn(preview, rows, ask, budget);
    const full = recall + '\n\n' + handoff;
    assert.ok(estimateTokens(full) <= budget);
    hit(full, 'handoff after question');
    assert.equal(handoffForTurn(preview, undefined, ask, budget).recall, '');
    assert.equal(handoffForTurn(preview, rows, '继续。', budget).recall, '');
  }
  hit(agentHandoffSummary(rows, null, true, {}, '', budget, ask), 'fresh session');
  hit(http(rows, ask, 2000), 'HTTP');
  hit(transcript(rows, ask, 2000), 'group');
  assert.deepEqual(rows, source(pairs));
  console.log('PASS', name, required.length, 'identifiers,', matched.length, 'unique source rows');
}

const list = (prefix, sep, n = 75) => ['ID' + sep + 'label' + sep + 'value',
  ...Array.from({ length: n }, (_, i) => [String(i).padStart(5, '0'), prefix, 2 * i].join(sep))].join('\n');
const query = '请查表中编号 00039 的第三列。';
const rows = source([['user', '分支 NORTH-804。必须保留原始记录。\n' + list('north', ',')],
  ['assistant', '已验证 PASS。'], ['user', '另一分支 SOUTH-713。'], ['assistant', list('south', '\t') + '\n验收单号 CHK-8871。']]);
const both = recallHistory(rows, query, 500);
assert.match(both, /编号重复/);
assert.match(both, /第1轮 用户：[\s\S]*00039,north,78/);
assert.match(both, /第2轮 助手：[\s\S]*00039\tsouth\t78/);
assert.doesNotMatch(both, /00038|00040/);
const second = recallHistory(rows, '第二轮，' + query, 500);
assert.match(second, /00039\tsouth\t78/);
assert.doesNotMatch(second, /north/);
assert.doesNotMatch(recallHistory(rows.slice(2), query, 500), /north/);
assert.equal(recallHistory([], query, 500), '');
assert.equal(recallHistory(rows, '编号定为 00039。', 500), '');
const edited = rows.map(r => ({ ...r, content: r.content.replace('00039,north,78', '00039,north,42') }));
assert.doesNotMatch(recallHistory(edited, query, 500), /north,78/);
assert.match(recallHistory(edited, query, 500), /north,42/);
for (const budget of [0, 16, 80, 100, 160, 320, 640]) {
  const selected = recallHistory(rows, query, budget);
  assert.ok(estimateTokens(selected) <= budget);
  assert.equal(selected.includes('north'), selected.includes('south'), 'a duplicate may not silently win');
}
const hidden = source([['user', list('failed', ',')], ['assistant', 'failed'], ['user', 'ok'], ['assistant', list('hidden', ',')] ]);
hidden[1].blocks = JSON.stringify([{ type: 'error', text: 'failed' }]);
hidden[3].blocks = JSON.stringify([{ type: 'thinking', text: list('private', ',') },
  { type: 'tool', output: list('tool', ',') }, { type: 'text', text: list('visible', ',') }]);
const safe = recallHistory(hidden, query, 500);
assert.match(safe, /visible/);
assert.doesNotMatch(safe, /private|hidden|tool|failed/);
const sensitive = source([['user', '检查'], ['assistant', list('API_KEY=sk-test-private-' + '0'.repeat(10), ',')]]);
assert.doesNotMatch(recallHistory(sensitive, query, 500), /sk-test-private/);
const keys = recordKeys(query);
const csv = list('"west, coast"', ',');
assert.match(foldRecords(csv, keys, false).text, /00039,"west, coast",78/);
const markdown = list('east', '|').replace('ID|label|value', 'ID|label|value\n:---|---|---:');
assert.match(foldRecords(markdown, keys, false).text, /00039\|east\|78/);
const log = Array.from({ length: 100 }, (_, i) => i === 34 ? 'ERROR job-34 failed' : 'INFO job-' + i + ' ok').join('\n');
const packed = foldRecords(log, recordKeys('查询日志 job-72'), false).text;
assert.match(packed, /ERROR job-34 failed/);
assert.match(packed, /INFO job-72 ok/);
assert.doesNotMatch(packed, /job-71/);
assert.equal(http(source([['user', '清单'], ['assistant', csv]]), '继续。', 8192), '清单\n' + csv);
const code = Array.from({ length: 60 }, (_, i) => 'measure(' + i + ', 2, 3);').join('\n');
assert.equal(foldRecords(code, keys, false).text, code);
// Hold out other shapes and positions. No fixed four-digit key or answer column.
for (const sep of [',', '\t', '|']) {
  const data = Array.from({ length: 127 }, (_, i) => ['P-' + (80017 + i * 7), 'batch', i * 3, 'batch-' + i].join(sep));
  const base = ['code', 'source', 'score', 'reference'].join(sep) + '\n' + data.join('\n');
  for (const index of [0, 1, 9, 17, 54, 94, 125, 126]) {
    const key = data[index].split(sep)[0];
    const request = '查询编号 ' + key + ' 的记录';
    const history = source([['user', '另存分支 RUN-416。'], ['assistant', base + '\n批次号 REG-1783 已验证。']]);
    const snapshot = agentHandoffSummary(history, null, true, {}, '', 512);
    const turn = handoffForTurn(snapshot, history, request, 640);
    const prompt = [turn.handoff, turn.recall].join('\n\n');
    assert.ok(estimateTokens(prompt) <= 640 && prompt.includes(data[index]));
    assert.match(prompt, /REG-1783/);
    assert.ok(http(history, request, 512).includes(data[index]));
    assert.ok(transcript(history, request, 512).includes(data[index]));
  }
}
console.log('PASS duplicate keys, isolation, redaction, logs, quoted CSV, TSV and Markdown tables');
