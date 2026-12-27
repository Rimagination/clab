import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { AgentEvent, SendContext } from '../server/agents/types.js';

// Use a disposable Codex profile and a loopback Responses server. A pre-existing
// user config selects the wrong provider so an accidentally ignored binding fails.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-codex-provider-'));
const nativeDir = path.join(dir, 'native');
fs.mkdirSync(nativeDir);
const childTemp = path.join(dir, 'temp');
fs.mkdirSync(childTemp);
Object.assign(process.env, {
  CODEX_SQLITE_HOME: nativeDir,
  CLAB_DATA_DIR: dir, CODEX_HOME: nativeDir, HOME: dir, USERPROFILE: dir, TEMP: childTemp, TMP: childTemp, TMPDIR: childTemp,
  HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: 'localhost,127.0.0.1,::1', OPENAI_API_KEY: 'wrong-fixture-key', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
});
fs.writeFileSync(path.join(nativeDir, 'config.toml'), [
  'model_provider="original"', 'model="original-model"', 'check_for_update_on_startup=false',
  '[model_providers.original]', 'name="Local fixture"', 'base_url="http://127.0.0.1:1/v1"',
  'env_key="OPENAI_API_KEY"', 'wire_api="responses"',
  // Measure submissions by Clab, not transport retries made by Codex itself.
  'request_max_retries=0', 'stream_max_retries=0',
].join('\n'));

const secret = 'loopback-' + randomUUID();
const seen: { path: string; model: string; matchedKey: boolean }[] = [];
const withHistory: boolean[] = [];
const { PREDICT_PROMPT } = await import('../server/agents/prompt-sample.js');
let sampleInput = '';
let rejectStatus = 0;
let onSubmitted: (() => void) | undefined;
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url?.endsWith('/responses')) { res.writeHead(404).end(); return; }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const sampling = JSON.stringify(body.input).includes(PREDICT_PROMPT);
  if (sampling) sampleInput = JSON.stringify(body.input);
  const text = sampling ? '比较两个版本的差异' : 'LOOPBACK_OK';
  withHistory.push(JSON.stringify(body.input).includes('GROUP_FIRST_MARKER'));
  seen.push({ path: req.url, model: body.model, matchedKey: req.headers.authorization === 'Bearer ' + secret });
  if (onSubmitted) {
    const notify = onSubmitted;
    onSubmitted = undefined;
    notify();
    return;
  }
  if (rejectStatus) {
    const code = rejectStatus === 402 ? 'insufficient_balance' : 'permission_denied';
    res.writeHead(rejectStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code, message: code } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const output = { type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  const response = { id: 'resp_fixture', object: 'response', model: 'backend-test-id', output: [output], status: 'completed', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } };
  for (const event of [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: output.id, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: output },
    { type: 'response.completed', response },
  ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  res.end();
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const { bindProvider, saveProvider } = await import('../server/shared-providers.js');
  const { CodexSdkAdapter, resolveCodexBinary } = await import('../server/agents/adapters/codex-sdk.js');
  const { codexTurnReceipt } = await import('../server/agents/codexTurnReceipt.js');
  const { findDef } = await import('../server/agents/definitions.js');
  const { classifyProviderFailure } = await import('../shared/turn-provider-receipt.js');
  const binary = await resolveCodexBinary();
  assert.ok(binary, '安装 Codex CLI 或 SDK 运行组件后可运行本机回环验证。');
  const adapter = new CodexSdkAdapter(findDef('codex')!, async () => binary);
  const baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const a = saveProvider({ name: 'First fixture', protocol: 'openai-responses', model: 'first-model', key: secret, baseUrl: baseUrl + '/first/v1' });
  const b = saveProvider({ name: 'Second fixture', protocol: 'openai-responses', model: 'second-model', key: secret, baseUrl: baseUrl + '/second/v1' });
  async function send(extra: Partial<SendContext> = {}) {
    const events: AgentEvent[] = [];
    const signal = AbortSignal.timeout(40_000);
    for await (const e of adapter.send({ sessionId: randomUUID(), cwd: dir, prompt: 'Reply OK.', permissionMode: 'plan', conversationOnly: true, signal, ...extra })) events.push(e);
    assert.ok(!JSON.stringify(events).includes(secret));
    assert.ok(!signal.aborted, 'Codex 回环请求超时。');
    return events;
  }
  function checkSuccess(events: AgentEvent[]) {
    const errors = events.filter(e => e.type === 'error').map(e => e.message);
    assert.deepEqual(errors, []);
    assert.ok(events.some(e => e.type === 'text' && e.content.includes('LOOPBACK_OK')));
    assert.equal(events.filter(e => e.type === 'done').length, 1);
  }
  bindProvider('codex', a.id, 'binding-model');
  assert.equal((await adapter.probe()).availability, 'ready');
  const first = await send();
  checkSuccess(first);
  const init = first.find(e => e.type === 'init' && e.receipt);
  assert.ok(init?.type === 'init' && init.receipt?.providerName === a.name && init.receipt.requestedModel === 'binding-model');
  assert.deepEqual(seen.at(-1), { path: '/first/v1/responses', model: 'binding-model', matchedKey: true });
  checkSuccess(await send({ model: 'first-model' }));
  assert.deepEqual(seen.at(-1), { path: '/first/v1/responses', model: 'first-model', matchedKey: true });
  const thread = first.find(e => e.type === 'init' && e.resumeToken);
  assert.ok(thread?.type === 'init' && thread.resumeToken);
  bindProvider('codex', b.id, '');
  checkSuccess(await send({ resumeToken: thread.resumeToken }));
  assert.deepEqual(seen.at(-1), { path: '/second/v1/responses', model: 'second-model', matchedKey: true });
  checkSuccess(await send({ isolatedReview: true }));
  assert.deepEqual(seen.at(-1), { path: '/second/v1/responses', model: 'second-model', matchedKey: true });
  const temporary = await send({ chatKind: 'group', conversationOnly: false });
  checkSuccess(temporary);
  assert.deepEqual(seen.at(-1), { path: '/second/v1/responses', model: 'second-model', matchedKey: true });
  for (const [status, kind] of [[402, 'balance'], [403, 'permission']] as const) {
    rejectStatus = status;
    const events = await send({ isolatedReview: status === 403 });
    assert.ok(events.some(e => e.type === 'error' && classifyProviderFailure(e.message, e.httpStatus, e.providerCode).kind === kind), JSON.stringify(events.filter(e => e.type === 'error')));
  }
  rejectStatus = 0;
  bindProvider('codex', null, '');
  process.env.OPENAI_API_KEY = secret;
  const configFile = path.join(nativeDir, 'config.toml');
  fs.writeFileSync(configFile, fs.readFileSync(configFile, 'utf8').replace('http://127.0.0.1:1/v1', baseUrl + '/native/v1'));
  const started = Date.now();
  const { SuggestionSource } = await import('../server/prompt-suggestions.js');
  const sdkSource = new SuggestionSource();
  const native = await send({ model: 'native-model', promptSuggestion: sdkSource });
  checkSuccess(native);
  assert.deepEqual(seen.at(-1), { path: '/native/v1/responses', model: 'native-model', matchedKey: true });
  const actual = native.find(e => e.type === 'init' && e.receipt?.providerName === 'original');
  assert.ok(actual?.type === 'init' && actual.receipt?.requestedModel === 'native-model', JSON.stringify(native.filter(e => e.type === 'init')));
  assert.equal(actual.receipt.reportedModel, undefined);
  const nativeThread = native.find(e => e.type === 'init' && e.resumeToken);
  assert.ok(nativeThread?.type === 'init' && nativeThread.resumeToken);
  assert.equal(codexTurnReceipt(nativeThread.resumeToken, started + 86_400_000, true), undefined);
  assert.ok(sdkSource.sample, 'SDK exec must capture the completed turn');
  const sdkPrediction = await sdkSource.sample(AbortSignal.timeout(15_000), 'Reply OK.', 'LOOPBACK_OK');
  assert.equal(sdkPrediction.text, '比较两个版本的差异');
  sdkSource.controller.abort();
  console.log('PASS Codex thread/sample via SDK');
  try {
    const group = { chatKind: 'group', sessionId: randomUUID(), conversationOnly: false, textOnlyRequest: true } as const;
    const direct = { chatKind: 'direct', sessionId: randomUUID(), conversationOnly: false, model: 'first-model' } as const;
    for (const ctx of [direct, { ...group, groupMember: { fullPrompt: 'GROUP_RECOVERY' } }]) {
      const source = new SuggestionSource();
      const start = seen.length;
      const events = await send({ ...ctx, model: 'first-model', promptSuggestion: source });
      checkSuccess(events);
      assert.equal(seen.length, start + 1, 'no extra request before the composer asks');
      assert.ok(source.sample);
      const discussion = ctx.chatKind === 'group' ? [
        { speaker: 1, text: 'MEMBER_OPINION\nAPI_KEY=secret_speaker_value\n' + '晚间读书会📚'.repeat(500) },
        { speaker: 0, text: '另一个成员的意见' },
      ] : undefined;
      const result = await source.sample(AbortSignal.timeout(12_000), 'Reply OK.', 'LOOPBACK_OK', discussion);
      assert.equal(result.text, '比较两个版本的差异');
      assert.equal(sampleInput.includes('MEMBER_OPINION'), !!discussion);
      assert.equal(sampleInput.includes('另一个成员的意见'), !!discussion);
      assert.equal(sampleInput.includes('finalSummary'), !!discussion);
      assert(!sampleInput.includes('secret_speaker_value'));
      assert.equal(seen.length, start + 2);
      assert.equal(seen.at(-1)?.model, 'first-model');
      source.controller.abort();
      console.log('PASS Codex thread/sample', ctx.chatKind);
    }
    adapter.prewarm({ ...direct, cwd: dir, permissionMode: 'plan', prompt: '' });
    const count = seen.length;
    const ephemeralSource = new SuggestionSource();
    const first = await send({ ...group, model: 'first-model', prompt: 'GROUP_FIRST_MARKER', promptSuggestion: ephemeralSource });
    assert.equal(ephemeralSource.sample, undefined, 'temporary threads do not support thread/sample');
    ephemeralSource.controller.abort();
    const next = await send({ ...group, model: 'second-model', prompt: 'Second question' });
    for (const events of [first, next]) {
      checkSuccess(events);
      assert.equal(events.map(e => e.type === 'text' ? e.content : '').join(''), 'LOOPBACK_OK');
    }
    const threadOf = (events: AgentEvent[]) => events.flatMap(e => e.type === 'init' && e.resumeToken ? [e.resumeToken] : [])[0];
    assert.ok(threadOf(first) && threadOf(next) && threadOf(first) !== threadOf(next));
    assert.deepEqual(seen.slice(-2).map(r => r.model), ['first-model', 'second-model']);
    assert.equal(seen.length, count + 2, 'opening the chat must not send a request');
    assert.deepEqual(withHistory.slice(-2), [true, false]);
    const member = { ...group, groupMember: { fullPrompt: 'GROUP_RECOVERY' } };
    const named = await send({ ...member, model: 'first-model', prompt: 'GROUP_FIRST_MARKER' });
    checkSuccess(named);
    const switched = await send({ ...member, model: 'second-model', resumeToken: threadOf(named), prompt: 'Continue' });
    checkSuccess(switched);
    assert.equal(threadOf(switched), threadOf(named));
    assert.equal(seen.at(-1)?.model, 'second-model');
    assert.equal(withHistory.at(-1), true);
    const cold = await send({ ...member, model: 'second-model', textOnlyRequest: false, resumeToken: threadOf(named) });
    checkSuccess(cold);
    assert.equal(threadOf(cold), threadOf(named));
    assert.equal(withHistory.at(-1), true);
    const restored = await send({ ...member, model: undefined, textOnlyRequest: false, resumeToken: threadOf(named),
      groupMember: { ...member.groupMember, restoreDefault: true } });
    checkSuccess(restored);
    assert.equal(threadOf(restored), threadOf(named));
    assert.equal(seen.at(-1)?.model, 'original-model');
    assert.equal(withHistory.at(-1), true);
    const state = new DatabaseSync(path.join(nativeDir, 'state_5.sqlite'), { readOnly: true });
    try {
      const present = state.prepare('SELECT count(*) AS n FROM threads WHERE id=?');
      assert.equal(present.get(threadOf(named))?.n, 1, 'the regular group thread must be durable');
      for (const ephemeral of [first, next, temporary]) {
        assert.ok(threadOf(ephemeral));
        assert.equal(present.get(threadOf(ephemeral))?.n, 0, 'isolated steps must not enter the native thread list');
      }
    } finally { state.close(); }
    const initial = await send({ ...direct, prompt: 'GROUP_FIRST_MARKER' });
    checkSuccess(initial);
    const continued = await send({ ...direct, resumeToken: threadOf(initial) });
    checkSuccess(continued);
    assert.equal(threadOf(continued), threadOf(initial));
    assert.equal(withHistory.at(-1), true);
    const before = seen.length;
    rejectStatus = 403;
    const rejected = await send({ ...group, model: 'first-model' });
    assert.ok(rejected.some(e => e.type === 'error'));
    assert.equal(seen.length, before + 1, 'a rejected turn must not be resubmitted via exec');
    rejectStatus = 0;
    onSubmitted = () => adapter.abort(direct.sessionId);
    const stopped = await send({ ...direct, resumeToken: threadOf(initial) });
    assert.ok(!stopped.some(e => e.type === 'text'));
    assert.equal(seen.length, before + 2);
    checkSuccess(await send({ ...direct, resumeToken: threadOf(initial) }));
    const { CodexWorkerPool } = await import('../server/agents/adapters/codex-worker.js');
    const pool = new CodexWorkerPool();
    onSubmitted = () => pool.dispose();
    const n = seen.length;
    await assert.rejects(pool.run(binary, { ...group, cwd: dir, prompt: 'Stop.', permissionMode: 'plan', model: 'first-model' },
      'Stop.', AbortSignal.timeout(20_000), () => {}), /退出/);
    assert.equal(seen.length, n + 1, 'a lost connection after submission must not retry');
  } finally {
    adapter.dispose();
  }
  // Exercise the actual group route and persistence, not just adapter calls
  // wired together by the test. No user profile or remote model is involved.
  const { default: express } = await import('express');
  const { registerChatRoutes } = await import('../server/routes/chat.js');
  const { registry } = await import('../server/agents/registry.js');
  const { default: chat } = await import('../server/db.js');
  const app = express();
  app.use(express.json());
  registerChatRoutes(app, { serverPort: null, port: 0 });
  const api = app.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const origin = 'http://127.0.0.1:' + (api.address() as { port: number }).port;
  const profileDb = new DatabaseSync(path.join(nativeDir, 'state_5.sqlite'), { readOnly: true });
  try {
    const sessionId = randomUUID();
    const total = () => Number(profileDb.prepare('SELECT count(*) AS n FROM threads').get()?.n);
    const before = total();
    let token: string | undefined;
    for (const [i, modelId] of [undefined, 'gpt-6.2-sol', undefined, undefined].entries()) {
      if (i === 2) {
        registry.replaceProvider('codex');
        fs.appendFileSync(configFile, '\n# worker restart\n');
      }
      const clientMessageId = randomUUID();
      const response = await fetch(origin + '/api/group-chat', {
        method: 'POST', headers: { origin, 'content-type': 'application/json' }, signal: AbortSignal.timeout(45_000),
        body: JSON.stringify({ sessionId, clientMessageId, controlId: randomUUID(), agentIds: ['codex', 'pi'],
          cwd: dir, permissionMode: 'plan', orchestration: 'dispatch', worktree: false, promptSuggestions: true,
          requireExistingSession: i > 0, replyTarget: { agentId: 'codex', modelId },
          message: ['@Codex GROUP_FIRST_MARKER', '@Codex Continue, no tools.', '@Codex Continue', '@Codex Finish'][i] }),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body.slice(-300));
      const saved = chat.prepare('SELECT token,reply_id FROM group_member_sessions WHERE session_id=? AND prompt_id=?')
        .get(sessionId, clientMessageId);
      assert.ok(saved?.reply_id && typeof saved.token === 'string', 'missing member checkpoint on turn ' + i);
      token ??= saved.token;
      assert.equal(saved.token, token);
      const done = body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
        .find(frame => frame.type === 'done');
      assert.ok(done?.suggestionRunId);
      const suggestion = await fetch(origin + '/api/sessions/' + sessionId + '/prompt-suggestion/' + done.suggestionRunId,
        { method: 'POST', headers: { origin }, signal: AbortSignal.timeout(20_000) });
      assert.deepEqual(await suggestion.json(), { text: '比较两个版本的差异' });
      assert.equal(seen.at(-1)?.model, modelId || 'original-model');
      assert.equal(withHistory.at(-1), true);
      assert.equal(total() - before, 1);
    }
    console.log('PASS Clab group route: 4 replies, 1 native thread across model changes and process restart');
  } finally {
    profileDb.close();
    registry.disposeAll();
    api.closeAllConnections();
    api.close();
  }
  console.log('Codex 回环通过，覆盖套餐切换、隔离审阅、模型切换、单聊续接、群聊隔离、预热、停止与断线。');
} catch (err) {
  console.error('Codex 回环验证失败。', err);
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
  if (fs.existsSync(path.join(dir, 'memory.db'))) (await import('../server/memstore/store.js')).memDb().close();
  (await import('../server/db.js')).default.close();
  try { await fs.promises.rm(dir, { recursive: true, force: true }); }
  catch (err) {
    if (!['EPERM', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    console.warn('Codex 仍持有隔离临时文件：' + dir);
  }
}
