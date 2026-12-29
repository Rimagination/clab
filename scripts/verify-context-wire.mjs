// Offline. Verify the final provider payload, with all history sent over loopback.
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { HttpAdapter } from '../server/agents/adapters/http.ts';
import { listProviderModels } from '../server/agents/providerTest.ts';
import { agentHistoryBudget } from '../server/model-cache.ts';
import { assembleHistory } from '../server/history.ts';
import { estimateTokens } from '../server/context-tokens.ts';

const bodies = [];
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'small', context_length: 4096 }, { id: 'big', context_window: 64000 },
      { id: 'unknown' }] }));
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  bodies.push(JSON.parse(body));
  res.setHeader('content-type', 'text/event-stream');
  res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
const key = process.env.CLAB_TEST_WINDOW_KEY = 'fixture';
const adapter = new HttpAdapter({ descriptor: { id: 'window-test', name: 'test', kind: 'http' },
  authEnvs: ['CLAB_TEST_WINDOW_KEY'], http: { dialect: 'openai', baseUrl, url: baseUrl + '/chat/completions' } });
const rows = [];
for (let i = 0; i < 200; i++) {
  const content = i === 0 ? '制作清单，语言为法语。' : i === 12 ? '语言改为德语，API_KEY=sk-test-private-' + '0'.repeat(10) : '复查第' + i + '行。';
  rows.push({ id: 'u' + i, role: 'user', content }, { id: 'a' + i, role: 'assistant', content: '已经检查完这条记录，未发现遗漏。'.repeat(4) });
}
try {
  const result = await listProviderModels({ baseUrl, apiKey: key, dialect: 'openai' });
  assert.deepEqual(result.models, ['small', 'big', 'unknown']);
  assert.equal(adapter.contextWindow('small'), 4096);
  process.env.CLAB_TEST_WINDOW_KEY = 'other';
  assert.equal(adapter.contextWindow('small'), undefined);
  process.env.CLAB_TEST_WINDOW_KEY = key;
  const prompt = '汇总。';
  async function check(model, systemPrompt = '') {
    const budget = agentHistoryBudget('window-test', model, 2000, prompt, '', undefined, adapter);
    const { messages: history } = assembleHistory(rows, { tokenBudget: budget, query: prompt });
    for await (const event of adapter.send({ sessionId: 'test', prompt, model, pureMode: true, systemPrompt, history })) {
      assert.notEqual(event.type, 'error', event.message);
    }
    const messages = bodies.at(-1).messages;
    assert.deepEqual(messages.at(-1), { role: 'user', content: prompt });
    const previous = messages.slice(systemPrompt ? 1 : 0, -1);
    assert.equal(previous.length % 2, 0);
    previous.forEach((m, i) => assert.equal(m.role, i % 2 ? 'assistant' : 'user'));
    const raw = previous.map(m => m.content).join('\n');
    const remaining = agentHistoryBudget('window-test', model, 2000, prompt, systemPrompt, undefined, adapter);
    if (remaining) assert.match(raw, /语言改为德语/);
    else assert.equal(previous.length, 0);
    assert.doesNotMatch(raw, /sk-test-private/);
    assert.ok(estimateTokens(raw) <= remaining);
    assert.ok((raw.match(/历史值/g) ?? []).length <= 1, 'no duplicate supersession notices');
    console.log({ model, budget, rounds: previous.length / 2, tokens: estimateTokens(raw) });
    return previous.length;
  }
  const small = await check('small');
  const unknown = await check('unknown');
  const big = await check('big');
  assert.ok(small < unknown && unknown < big);
  const reduced = await check('small', '背景材料'.repeat(500));
  assert.ok(0 < reduced && reduced < small);
  assert.equal(await check('small', '背景材料'.repeat(755)), 0);
} finally {
  server.close();
  server.closeAllConnections();
}
