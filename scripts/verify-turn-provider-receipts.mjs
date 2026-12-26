import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSession, getMessagesBySession } from '../server/db.ts';
import { registry } from '../server/agents/registry.ts';
import { createTurnRunner } from '../server/turn-runner.ts';
import { messageProviderReceipts } from '../server/turn-records.ts';
import { classifyProviderFailure } from '../shared/turn-provider-receipt.ts';
import { sumTurnUsage } from '../shared/turn-usage.ts';
import { ProviderReceipt } from '../src/components/ProviderReceipt.tsx';

const sessionId = 'provider-receipt-test';
const now = new Date().toISOString();
createSession({ id: sessionId, title: '回执测试', model: '', kind: 'group', created_at: now, updated_at: now });
const blocks = [];
const frames = [];
const runner = createTurnRunner({ session: { id: sessionId }, signal: new AbortController().signal,
  emitBlocks: events => blocks.push(...events), emitFrame: frame => frames.push(frame), roundId: 'round' });
const original = registry.stream;
let calls = 0;
registry.stream = (_id, ctx) => (async function* () {
  calls++;
  yield { type: 'init', sessionId: ctx.sessionId, model: 'legacy-model-field', receipt: {
    source: 'shared', providerName: 'fixture', providerHost: 'fixture.example', requestedModel: 'requested', key: 'secret-fixture',
  } };
  if (calls === 1) {
    yield { type: 'init', sessionId: ctx.sessionId, receipt: { reportedModel: 'reported', planName: 'fixture-plan' } };
    yield { type: 'text', content: 'fixture complete' };
  } else if (calls === 2) {
    yield { type: 'error', message: 'upstream refused', httpStatus: 403, providerCode: 'model_access_denied' };
    yield { type: 'error', message: 'CLI exited with code 1' };
  } else {
    throw Object.assign(new Error('upstream refused'), { statusCode: 402, code: 'insufficient_balance' });
  }
  yield { type: 'done', durationMs: 12 };
})();
try {
  const completed = await runner.runAgent('fixture-agent', 'sample', 'mention');
  const failed = await runner.runAgent('fixture-agent', 'sample', 'mention');
  const thrown = await runner.runAgent('fixture-agent', 'sample', 'mention');
  const skipped = await runner.skipAgent('fixture-agent', 'mention', '无法执行只读权限。');
  assert.equal(calls, 3);
  const stored = messageProviderReceipts(sessionId);
  assert.deepEqual(stored.get(completed.messageId), { source: 'shared', providerName: 'fixture', providerHost: 'fixture.example',
    requestedModel: 'requested', reportedModel: 'reported', planName: 'fixture-plan' });
  assert.deepEqual(stored.get(failed.messageId).failure, { kind: 'permission', httpStatus: 403, providerCode: 'model_access_denied' });
  assert.equal(stored.get(failed.messageId).reportedModel, undefined);
  assert.deepEqual(stored.get(thrown.messageId).failure, { kind: 'balance', httpStatus: 402, providerCode: 'insufficient_balance' });
  assert.deepEqual(stored.get(skipped.messageId), { notCalled: true });
  assert.equal(sumTurnUsage([{ status: 'skipped' }]).calls, 0);
  assert.equal(getMessagesBySession(sessionId).length, 4);
  assert.equal(blocks.filter(e => e.type === 'run_end').length, 4);
  for (const frame of frames) assert.deepEqual(frame.providerReceipt, stored.get(frame.messageId));
  assert.equal(JSON.stringify([...stored.values()]).includes('secret-fixture'), false);
  const render = id => renderToStaticMarkup(createElement(ProviderReceipt, { receipt: stored.get(id) }));
  assert.match(render(completed.messageId), /套餐 fixture-plan/);
  assert.match(render(failed.messageId), /没有调用权限 HTTP 403/);
  assert.match(render(failed.messageId), /回报模型 未回报/);
  assert.match(render(thrown.messageId), /余额不足 HTTP 402/);
  assert.match(render(skipped.messageId), /未发起模型调用/);
  for (const [message, kind] of [
    ['API Error: 402 Insufficient Balance', 'balance'], ['HTTP 402', 'payment'], ['403 Forbidden', 'permission'],
    ['unexpected status 401 Unauthorized', 'authentication'], ['HTTP 429', 'rate-limit'],
    ['429 {"error":{"code":"insufficient_quota"}}', 'quota'], ['Cannot reach 127.0.0.1:403', 'unknown'],
    ['EACCES: permission denied, open ./file', 'unknown'], ['unknown。请检查套餐余额不足或没有调用权限', 'unknown'],
  ]) assert.equal(classifyProviderFailure(message).kind, kind, message);
  console.log('通过：群聊成功、失败、跳过三种回执，实时帧与历史一致，模型不冒认，余额和权限证据分类。');
} finally { registry.stream = original; }
