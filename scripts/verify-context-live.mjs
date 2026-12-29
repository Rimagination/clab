// Optional, uses the signed-in native Codex model. Synthetic data only.
// node --import tsx scripts/verify-context-live.mjs --live
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CodexSdkAdapter } from '../server/agents/adapters/codex-sdk.ts';
import { findDef } from '../server/agents/definitions.ts';
import { getCachedDefaultModelForAgent } from '../server/agents/modelCatalog.ts';
import { assembleHistory, assembleGroupTranscript } from '../server/history.ts';
import { agentHandoffSummary } from '../server/handoff-attachments.ts';

if (!process.argv.includes('--live')) throw new Error('Pass --live for three isolated model requests.');
const model = process.env.CLAB_TEST_MODEL || getCachedDefaultModelForAgent('codex');
assert.ok(model, 'Set CLAB_TEST_MODEL to an available native Codex model');
const adapter = new CodexSdkAdapter(findDef('codex'));
const cases = [
  { initial: '制作订单表，必须输出 CSV。保持前导零。', first: '更正，导出格式改为 XLSX，原方案作废。',
    second: '核对所有字段。', ask: '最终要求的文件格式和前导零处理分别是什么？', expected: ['XLSX', '保留|保持|不丢|不去|不删|原样'] },
  { initial: '封面配色为红色，字体为宋体。', first: '配色改为蓝色。', second: '配色改成绿色。字体改为楷体。',
    ask: '最终确定的配色和字体是哪两个？', expected: ['绿', '楷体'] },
  { initial: '整理样本清单。', first: '之前登记的材料代号是“湖岸”，编号为 LB-3951。', second: '本次只归档已签收的样本。',
    ask: '回忆之前提到的“湖岸”的编号，以及归档条件。', expected: ['LB-3951', '签收'] },
];
let passed = 0;
for (const [i, item] of cases.entries()) {
  const rows = [];
  for (let n = 1; n <= 160; n++) {
    const content = n === 1 ? item.initial : n === 5 ? item.first : n === 67 ? item.second : '核对第 ' + n + ' 个字段。';
    rows.push({ id: 'u' + n, role: 'user', content }, { id: 'a' + n, role: 'assistant',
      content: n === 1 || n === 5 || n === 67 ? '收到。' : '已核对这一项，名称和说明均与样例一致。' });
  }
  const history = i === 0 ? agentHandoffSummary(rows, null, true, {}) :
    i === 1 ? assembleHistory(rows, { query: item.ask }).messages.map(m => m.role + ' ' + m.content).join('\n')
      : assembleGroupTranscript([...rows, { id: 'q', role: 'user', content: item.ask }], () => '助手');
  const prompt = history + '\n\n【本次请求】\n' + item.ask + ' 只给最终答案，限一行。没有依据就说未知。';
  let answer = '';
  for await (const event of adapter.sendIsolatedReview({ sessionId: randomUUID(), model, isolatedReview: true,
    prompt, signal: AbortSignal.timeout(90000) })) {
    if (event.type === 'error') throw new Error(event.message.slice(0, 200));
    if (event.type === 'text') answer += event.content;
  }
  const ok = item.expected.every(re => new RegExp(re, 'i').test(answer));
  console.log(JSON.stringify({ model, test: ['handoff', 'http-transcript', 'group'][i], answer, ok }));
  if (ok) passed++;
}
assert.equal(passed, cases.length);
