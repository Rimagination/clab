import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, SendContext } from '../server/agents/types.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-pi-provider-'));
const nativeDir = path.join(dir, '.pi', 'agent');
const workDir = path.join(dir, 'work');
const childTemp = path.join(dir, 'temp');
fs.mkdirSync(nativeDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(childTemp, { recursive: true });
const settingsFile = path.join(nativeDir, 'settings.json');
const modelsFile = path.join(nativeDir, 'models.json');
const authFile = path.join(nativeDir, 'auth.json');
fs.writeFileSync(settingsFile, JSON.stringify({ defaultProvider: 'native-wrong', defaultModel: 'wrong' }));
fs.writeFileSync(modelsFile, JSON.stringify({ providers: { 'native-wrong': {
  baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'wrong-key', models: ['wrong'],
} } }));
fs.writeFileSync(authFile, '{}');
const nativeSnapshot = [settingsFile, modelsFile, authFile].map(file => fs.readFileSync(file, 'utf8'));

Object.assign(process.env, {
  CLAB_DATA_DIR: dir, HOME: dir, USERPROFILE: dir, TEMP: childTemp, TMP: childTemp, TMPDIR: childTemp,
  NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
});

const secret = 'pi-loopback-' + randomUUID();
type Seen = { method?: string; path: string; authorization?: string; xApiKey?: string; body: string };
const seen: Seen[] = [];
const sse = (res: http.ServerResponse, events: Array<{ event?: string; data: unknown }>) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const item of events) {
    if (item.event) res.write(`event: ${item.event}\n`);
    res.write(`data: ${typeof item.data === 'string' ? item.data : JSON.stringify(item.data)}\n\n`);
  }
  res.end();
};
const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  seen.push({
    method: req.method, path: pathname,
    authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
    xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
    body,
  });
  let parsed: { model?: string } = {};
  try { parsed = JSON.parse(body); } catch { /* Keep the fixture generic. */ }
  const model = parsed.model ?? 'fixture-model';
  if (req.method === 'POST' && pathname.endsWith('/chat/completions')) {
    const base = { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
    sse(res, [
      { data: { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'LOOPBACK_OK' }, finish_reason: null }] } },
      { data: { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } } },
      { data: '[DONE]' },
    ]);
    return;
  }
  if (req.method === 'POST' && pathname.endsWith('/responses')) {
    const output = { type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed',
      content: [{ type: 'output_text', text: 'LOOPBACK_OK', annotations: [] }] };
    const response = { id: 'resp_fixture', object: 'response', model, output: [output], status: 'completed',
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } };
    sse(res, [
      { event: 'response.created', data: { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } } },
      { event: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0,
        item: { ...output, status: 'in_progress', content: [] } } },
      { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 0, content_index: 0,
        item_id: output.id, delta: 'LOOPBACK_OK' } },
      { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: output } },
      { event: 'response.completed', data: { type: 'response.completed', response } },
    ]);
    return;
  }
  if (req.method === 'POST' && pathname.endsWith('/messages')) {
    sse(res, [
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_fixture', type: 'message',
        role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 4, output_tokens: 0 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'LOOPBACK_OK' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
const runtimeDir = path.join(dir, 'pi-runtime-providers');

try {
  const { bindProvider, saveProvider, removeProvider } = await import('../server/shared-providers.js');
  const { CliAdapter } = await import('../server/agents/adapters/cli.js');
  const { findDef } = await import('../server/agents/definitions.js');
  const adapter = new CliAdapter(findDef('pi')!);
  const send = async (extra: Partial<SendContext> = {}) => {
    const events: AgentEvent[] = [];
    const signal = AbortSignal.timeout(40_000);
    for await (const event of adapter.send({
      sessionId: randomUUID(), cwd: workDir, prompt: 'Reply with LOOPBACK_OK.', permissionMode: 'plan', signal, ...extra,
    })) events.push(event);
    assert.ok(!JSON.stringify(events).includes(secret), 'events never expose the provider key');
    assert.ok(!signal.aborted, 'Pi loopback turn timed out');
    return events;
  };
  const cases = [
    { name: 'Pi chat loopback', protocol: 'openai-chat-completions' as const, authType: 'api-key' as const,
      basePath: '/chat/v1', bindingModel: 'chat-bound', expectedPath: '/chat/v1/chat/completions' },
    { name: 'Pi responses loopback', protocol: 'openai-responses' as const, authType: 'api-key' as const,
      basePath: '/responses/v1', bindingModel: 'vendor/resp-bound', expectedPath: '/responses/v1/responses' },
    { name: 'Pi anthropic bearer loopback', protocol: 'anthropic-messages' as const, authType: 'bearer' as const,
      basePath: '/anthropic/v1', bindingModel: 'claude-bound', expectedPath: '/anthropic/v1/messages' },
    { name: 'Pi anthropic key loopback', protocol: 'anthropic-messages' as const, authType: 'api-key' as const,
      basePath: '/anthropic-key/v1', bindingModel: 'claude-key-bound', expectedPath: '/anthropic-key/v1/messages' },
  ];
  for (const [index, item] of cases.entries()) {
    const provider = saveProvider({ name: item.name, protocol: item.protocol, authType: item.authType,
      model: 'source-model', baseUrl: baseUrl + item.basePath, key: secret });
    bindProvider('pi', provider.id, item.bindingModel);
    try {
      if (index === 0) {
        const status = await adapter.probe();
        assert.equal(status.availability, 'ready', status.message);
        assert.ok(status.installed && status.binaryPath, 'Pi CLI is installed');
        assert.ok(status.message?.includes(`已绑定共享配置「${item.name}」`), status.message);
      }
      seen.length = 0;
      const events = await send({ model: 'stale-native-model' });
      const errors = events.filter(event => event.type === 'error').map(event => event.message);
      assert.deepEqual(errors, [], JSON.stringify(events));
      assert.ok(events.some(event => event.type === 'text' && event.content.includes('LOOPBACK_OK')), JSON.stringify(events));
      assert.equal(events.filter(event => event.type === 'done').length, 1);
      const init = events.find(event => event.type === 'init' && event.receipt);
      assert.ok(init?.type === 'init' && init.receipt?.source === 'shared', JSON.stringify(events));
      assert.equal(init.receipt.providerName, item.name);
      assert.equal(init.receipt.requestedModel, item.bindingModel);
      assert.equal(init.receipt.providerHost, new URL(baseUrl).host);
      const call = seen.find(entry => entry.method === 'POST');
      assert.ok(call, 'Pi sent a provider request');
      assert.equal(call.path, item.expectedPath);
      assert.equal(JSON.parse(call.body).model, item.bindingModel);
      if (item.protocol === 'anthropic-messages' && item.authType === 'bearer') {
        assert.equal(call.authorization, 'Bearer ' + secret);
        assert.equal(call.xApiKey, undefined, 'Anthropic bearer sends no x-api-key header');
      } else if (item.protocol === 'anthropic-messages') {
        assert.equal(call.xApiKey, secret);
        assert.equal(call.authorization, undefined, 'Anthropic api-key sends no bearer header');
      } else {
        assert.equal(call.authorization, 'Bearer ' + secret);
        assert.equal(call.xApiKey, undefined);
      }
      const files = fs.existsSync(runtimeDir) ? fs.readdirSync(runtimeDir) : [];
      assert.deepEqual(files, [], 'temporary Pi provider extension is cleaned after the turn');
    } finally {
      bindProvider('pi', null, '');
      removeProvider(provider.id);
    }
  }
  assert.deepEqual([settingsFile, modelsFile, authFile].map(file => fs.readFileSync(file, 'utf8')), nativeSnapshot,
    'shared provider injection leaves Pi native config untouched');
  console.log('Pi 共享模型服务回环通过：Chat / Responses / Anthropic（Bearer 与 api-key）、绑定模型覆盖、回执、密钥不泄漏、临时扩展清理。');
} catch (err) {
  console.error('Pi 共享模型服务回环验证失败。', err);
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
  (await import('../server/db.js')).default.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
