import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { historySummary, recallHistory, assembleHistory } from '../server/history.ts';
import { estimateTokens } from '../server/context-tokens.ts';
import { handoffForTurn } from '../server/handoff-attachments.ts';
import { readCoreSnapshot, writeCoreMemory, assembleMemoryContext, MemoryConflict, searchMemory, projectScope } from '../server/memory.ts';

import { multiFactRequest } from '../server/context-evidence.ts';

assert.equal(multiFactRequest('QuartzCache 的默认值是多少？'), false);
assert.equal(multiFactRequest('比较 AuroraQueue、MicaCount 和 TopazLimit 的运行结果、版本门槛与默认设置分别是多少？'), true);
const rows = [];
function pair(content, answer = '收到') {
  rows.push({ role: 'user', content }, { role: 'assistant', content: answer });
}
pair('追踪仓库配置，禁止上传。');
pair('## 灰度甲\n负责人：沈遥\n依据：蓝鲸样机\n状态：暂停');
pair('## v3.4.1 (2025-05-14)\nDefault QuartzCache to 47 seconds.\n' + 'Fix minor spelling mistakes.\n'.repeat(20));
pair('## 故障复盘\n~~~txt\n## 9.8.7 (2011-06-02)\nEnable PhantomScope\n~~~\n附录');
for (let i = 0; i < 8; i++) {
  pair('请登记 ' + i + '。' + '临时说明'.repeat(350), '正在检查。');
  const handoff = historySummary(rows, { tokenBudget: 650, completedOnly: true });
  assert(estimateTokens(handoff) <= 650);
  assert.match(handoff, /灰度甲.*沈遥/);
  assert.match(handoff, /v3.4.1 2025-05-14.*QuartzCache.*47/);
  assert.match(handoff, /禁止上传/);
}
const q = 'QuartzCache 的默认值和对应版本是多少？';
const resumed = handoffForTurn('背景不完整', rows, q, 500);
assert.match(resumed.recall, /第3轮 用户：v3.4.1 2025-05-14 Default QuartzCache to 47 seconds/);
assert(estimateTokens(resumed.handoff + '\n\n' + resumed.recall) <= 500);
assert.equal(handoffForTurn('背景', undefined, q, 500).recall, '');
assert.equal(recallHistory(rows, '明天天气怎么样？', 500), '');
assert.equal(recallHistory(rows, '继续。', 500), '');
assert.equal(recallHistory(rows, q, 500, resumed.recall), '');
assert.equal(recallHistory(rows.slice(6), q, 500), '');
const http = assembleHistory(rows, { tokenBudget: 950, query: q });
assert(http.stats.tokens <= 950 && http.messages.length % 2 === 0);
assert(http.messages.some(m => /QuartzCache.*47/.test(m.content)));
pair('批次名为七月');
pair('批次名改为八月');
assert.doesNotMatch(recallHistory(rows, '批次名是什么？', 420), /七月/);
const live = rows[4].content;
rows[4].content = '已撤回';
assert.equal(recallHistory(rows, q, 640), '');
assert.doesNotMatch(historySummary(rows, { tokenBudget: 700 }), /QuartzCache/);
rows[4].content = live;
console.log('8 次交接、主动补缺、重复抑制、撤回、无权限、问答配对通过');

const root = process.env.CLAB_DATA_DIR;
const alpha = path.join(root, 'A');
const beta = path.join(root, 'B');
function context(cwd) { return assembleMemoryContext({ cwd, includeUser: false }); }
mock.timers.enable({ apis: ['Date'], now: Date.parse('2025-12-31T23:59:00Z') });
try {
  const start = readCoreSnapshot(alpha);
  const first = writeCoreMemory('dockmark amber', alpha, start.revision);
  writeCoreMemory('dockmark otherproject', beta);
  writeCoreMemory('global zone');
  assert.match(context(alpha), /amber/);
  assert.doesNotMatch(context(alpha), /otherproject/);
  assert.doesNotMatch(context(), /dockmark/);
  mock.timers.tick(3 * 86400000);
  const next = writeCoreMemory('dockmark green', alpha, first.revision);
  assert.match(next.updatedAt, /^2026-01-03/);
  assert.throws(() => writeCoreMemory('obsolete', alpha, first.revision), MemoryConflict);
  assert.throws(() => writeCoreMemory('wrong', beta, next.revision), MemoryConflict);
  assert.match(context(alpha), /green/);
  assert.doesNotMatch(context(alpha), /amber|obsolete|otherproject/);
  assert.equal(searchMemory('amber', 10, alpha).length, 0);
  assert.equal(searchMemory('dockmark', 10, alpha).length, 1);
  assert.match(context(beta), /otherproject/);
  const back = writeCoreMemory('dockmark amber', alpha, next.revision);
  assert.notEqual(back.revision, first.revision);
  assert.throws(() => writeCoreMemory('obsolete', alpha, first.revision), MemoryConflict);
  fs.writeFileSync(projectScope(alpha).corePath, 'edited outside');
  assert.throws(() => writeCoreMemory('lost edit', alpha, back.revision), MemoryConflict);
  const external = readCoreSnapshot(alpha);
  const cleared = writeCoreMemory('', alpha, external.revision);
  assert.notEqual(cleared.revision, start.revision);
  assert.throws(() => writeCoreMemory('resurrect', alpha, external.revision), MemoryConflict);
  assert.doesNotMatch(context(alpha), /dockmark|resurrect|edited outside/);
  assert.equal(searchMemory('dockmark', 10, alpha).length, 0);
} finally { mock.timers.reset(); }
console.log('模拟跨年三天、跨项目同名字段干扰、版本冲突、外部编辑、清空及索引通过');
