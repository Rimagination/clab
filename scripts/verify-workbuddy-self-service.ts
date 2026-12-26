/**
 * WorkBuddy 自助恢复闸门：
 * 1. 原生会话不存在 → session-missing 分类、建议、投影器、前端识别，且不污染 Agent 健康。
 * 2. 预热/新建的占位 session id 不得被结构性重建当成 --resume 令牌。
 * 3. 服务端收到原生会话不存在时清掉失效令牌；「用新会话重试」直接新建并成功。
 * 4. `/api/models?refresh=1` 真正重新向 SDK 取清单（不命中旧缓存）。
 */
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { isNativeSessionMissingError, classifyErrorMessage } from '../shared/diagnostics.js';
import { classifyFailure, failureAdvice, appendFailureAdvice } from '../server/agents/recovery.js';
import { RunProjector } from '../server/agents/projector.js';
import { registry } from '../server/agents/registry.js';
import { SdkAdapter } from '../server/agents/adapters/sdk.js';
import type { AgentDefinition } from '../server/agents/definitions.js';
import type { SendContext } from '../server/agents/types.js';
import { chatFailureOf } from '../src/utils/chatFailure.js';

const ROOT = process.cwd();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-self-service-'));
const stubPath = path.join(TMP, 'stub-cli.cjs');
const stubLog = path.join(TMP, 'stub.log');
const modelCounterFile = path.join(TMP, 'model-counter.txt');
const RAW_MISSING = 'No conversation found with session ID: stale-native-id';

let pass = 0;
let fail = 0;
const failures: string[] = [];

function ok(cond: boolean, name: string, extra = ''): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`);
  }
}

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const STUB_CODE = String.raw`
const readline = require('node:readline');
const fs = require('node:fs');
const LOG = process.env.STUB_LOG;
const COUNTER = process.env.MODEL_COUNTER_FILE;
const log = (o) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); };
const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const sessionId = argOf('--session-id') || ('stub-' + process.pid);
const resumeId = argOf('--resume');
const model = argOf('--model');
log({ event: 'start', pid: process.pid, sessionId, resumeId, model });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
send({ type: 'system', subtype: 'init', session_id: sessionId, model: model || 'stub-model', cwd: process.cwd(), tools: [] });
let msgCount = 0;
function nextModel() {
  let n = 0;
  try { n = Number(fs.readFileSync(COUNTER, 'utf8')) || 0; } catch { n = 0; }
  n += 1;
  if (COUNTER) fs.writeFileSync(COUNTER, String(n));
  return n;
}
const rl = readline.createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const r = m.request;
    if (r.subtype === 'initialize') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { session_id: sessionId, currentModelId: model || 'stub-model' } } });
    } else if (r.subtype === 'interrupt') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      send({ type: 'result', subtype: 'success', is_error: false, duration_ms: 0, session_id: sessionId, cost: 0, interrupted: true });
    } else if (r.subtype === 'set_model' || r.subtype === 'set_permission_mode') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    } else if (r.subtype === 'get_available_models') {
      const n = nextModel();
      log({ event: 'models', n });
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
        availableModels: [{ modelId: 'stub-model-' + n, name: 'Stub Model ' + n }],
        rawModels: [{ id: 'stub-model-' + n, name: 'Stub Model ' + n, credits: 'x0.00', isDefault: true }],
      } } });
    } else {
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    }
    return;
  }
  if (m.type === 'user') {
    msgCount += 1;
    log({ event: 'user', n: msgCount, resumeId });
    if (resumeId) {
      log({ event: 'missing', resumeId });
      send({ type: 'error', error: 'No conversation found with session ID: ' + resumeId });
      return;
    }
    send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'stub-reply-' + msgCount }] } });
    send({ type: 'result', subtype: 'success', is_error: false, duration_ms: 3, session_id: sessionId, cost: 0 });
  }
});
rl.on('close', () => { log({ event: 'stdin-closed' }); process.exit(0); });
process.on('SIGTERM', () => { log({ event: 'sigterm' }); process.exit(0); });
`;

function writeStub(): void {
  fs.writeFileSync(stubPath, STUB_CODE);
  fs.writeFileSync(modelCounterFile, '0');
}

function readLog(): Array<Record<string, any>> {
  if (!fs.existsSync(stubLog)) return [];
  return fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function clearLog(): void {
  if (fs.existsSync(stubLog)) fs.writeFileSync(stubLog, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function ctx(overrides: Partial<SendContext> & { sessionId: string }): SendContext {
  return {
    sessionId: overrides.sessionId,
    prompt: overrides.prompt ?? 'hello',
    model: overrides.model ?? null,
    permissionMode: overrides.permissionMode ?? 'default',
    allowedTools: overrides.allowedTools ?? [],
    cwd: overrides.cwd ?? ROOT,
    systemPrompt: overrides.systemPrompt ?? null,
    memoryCwd: overrides.memoryCwd ?? null,
    resumeToken: overrides.resumeToken ?? null,
    signal: overrides.signal ?? undefined,
    ...overrides,
  } as SendContext;
}

async function drain(gen: AsyncIterable<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for await (const e of gen) out.push(e);
  return out;
}

function pureAndProjector(): void {
  console.log('\n[1] 分类 / 建议 / 投影器 / 前端失败卡识别');
  const positives = [
    RAW_MISSING,
    'Session not found',
    'SessionNotFoundError: gone',
    'Unknown session id: abc',
    "The conversation doesn't exist",
    '该会话不存在',
    '未找到该对话',
  ];
  const negatives = [
    '401 Authentication required',
    '429 rate limit exceeded',
    'ECONNREFUSED 127.0.0.1:443',
    'CLI 进程提前结束，本轮未返回结果',
    'No such file or directory',
  ];
  ok(positives.every(isNativeSessionMissingError), '原生会话不存在文本全部识别');
  ok(negatives.every(text => !isNativeSessionMissingError(text)), '登录/额度/网络/其他错误不误判为 session-missing');
  ok(classifyErrorMessage(RAW_MISSING) === 'unknown', 'shared 诊断分类不把它算成登录/额度/网络');
  ok(classifyFailure(RAW_MISSING) === 'session-missing', 'recovery 分类为 session-missing');
  const advice = failureAdvice('workbuddy', RAW_MISSING);
  ok(!!advice && advice.includes('用新会话重试') && advice.includes('凭据本身没有问题'),
    '建议文案说明不是凭据问题并提供新会话重试');
  const appended = appendFailureAdvice('workbuddy', RAW_MISSING);
  ok(appended.startsWith(RAW_MISSING) && appended.includes('怎么恢复') &&
    appendFailureAdvice('workbuddy', appended) === appended, '建议追加以原文开头且幂等');

  const projector = new RunProjector({
    runId: 'run-self-service',
    sessionId: 'sess-self-service',
    messageId: 'msg-self-service',
    agentId: 'workbuddy',
  } as any);
  const events = projector.push({ type: 'error', message: RAW_MISSING } as any);
  const errorEvent = events.find(e => e.type === 'error') as any;
  const errorBlock = events.find(e => e.type === 'block_open')?.block as any;
  ok(errorEvent?.errorKind === 'session-missing', '投影器 error 事件盖 errorKind=session-missing',
    String(errorEvent?.errorKind));
  ok(typeof errorEvent?.message === 'string' && errorEvent.message.includes(RAW_MISSING) &&
    errorEvent.message.includes('用新会话重试'), '投影器 error 事件保留原文并追加建议');
  ok(errorBlock?.type === 'error' && errorBlock.errorKind === 'session-missing' &&
    errorBlock.message === errorEvent?.message, '错误块同步带 errorKind/建议（刷新后仍在）');
  const eventsAgain = projector.push({ type: 'error', message: RAW_MISSING } as any);
  const errorAgain = eventsAgain.find(e => e.type === 'error') as any;
  ok(((errorAgain?.message.match(/怎么恢复/g) ?? []).length) === 1, '同一轮重复报错建议只留一层');

  const oldSaved = {
    id: 'm-old',
    role: 'assistant',
    content: '',
    timestamp: new Date(),
    blocks: [{ id: 'b', type: 'error', message: appended }],
  } as any;
  const savedFailure = chatFailureOf(oldSaved);
  ok(savedFailure?.kind === 'session-missing' && savedFailure.reason.includes('No conversation found'),
    '旧落库消息（无 errorKind）也能从文本识别为 session-missing', String(savedFailure?.kind));

  const internal = registry as unknown as { statuses: Map<string, any> };
  const previous = internal.statuses.get('workbuddy');
  internal.statuses.set('workbuddy', { availability: 'ready', installed: true, probedAt: new Date().toISOString() });
  const healthBefore = JSON.stringify(internal.statuses.get('workbuddy'));
  registry.recordError('workbuddy', RAW_MISSING);
  const healthAfterState = internal.statuses.get('workbuddy');
  ok(healthBefore === JSON.stringify(healthAfterState) && !healthAfterState?.lastError,
    '会话不存在不写回 Agent 健康状态');
  if (previous) internal.statuses.set('workbuddy', previous);
  else internal.statuses.delete('workbuddy');
}

async function adapterPrewarm(): Promise<void> {
  console.log('\n[2] SDK 池：预热占位 id 不得当真会话续接');
  process.env.CLAB_CODEBUDDY_CLI = stubPath;
  process.env.STUB_LOG = stubLog;
  process.env.ELECTRON_RUN_AS_NODE = '';
  const adapter = new SdkAdapter({
    descriptor: { id: 'workbuddy', name: 'WorkBuddy' },
  } as AgentDefinition);
  try {
    clearLog();
    adapter.prewarm(ctx({ sessionId: 'l2-prewarm', prompt: '', clabTools: false }));
    for (let i = 0; i < 60 && !readLog().some(l => l.event === 'start'); i++) await sleep(100);
    const before = readLog().filter(l => l.event === 'start');
    ok(before.length === 1 && !before[0].resumeId, '预热起进程且没有 --resume',
      `starts=${before.length}`);

    const events = await drain(adapter.send(ctx({ sessionId: 'l2-prewarm', prompt: 'hi', clabTools: true })) as any);
    const starts = readLog().filter(l => l.event === 'start');
    const text = events.map(e => String(e.content ?? '')).join('');
    ok(text.includes('stub-reply-1') && events.some(e => e.type === 'done'),
      '预热后配置结构性变化的首轮仍能成功回复（旧实现会拿占位 id --resume 失败）');
    ok(starts.length === 2 && !starts[1].resumeId,
      '重建请求没有把预热生成的占位 session id 传给 --resume',
      `resume=${String(starts[1]?.resumeId)}`);
  } finally {
    adapter.dispose();
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function killTree(child: ReturnType<typeof spawn> | null): void {
  if (!child || child.exitCode != null || !child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

async function serverE2E(): Promise<void> {
  console.log('\n[3] 隔离服务端：模型强制刷新 + 失效会话令牌自动清理');
  const dataDir = path.join(TMP, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const env = {
    ...process.env,
    CLAB_DATA_DIR: dataDir,
    PORT: String(port),
    CLAB_CODEBUDDY_CLI: stubPath,
    STUB_LOG: stubLog,
    MODEL_COUNTER_FILE: modelCounterFile,
    NODE_ENV: 'test',
  };
  const server = spawn(process.execPath, [
    '--require', path.resolve('node_modules/tsx/dist/preflight.cjs'),
    '--import', 'file:///' + path.resolve('node_modules/tsx/dist/loader.mjs'),
    path.resolve('server/index.ts'),
  ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  server.stderr?.on('data', chunk => { stderr += String(chunk); });
  const base = `http://127.0.0.1:${port}`;
  const waitReady = async () => {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (server.exitCode != null) throw new Error(`server exited ${server.exitCode}: ${stderr.slice(-300)}`);
      try {
        const res = await fetch(`${base}/api/sessions`);
        if (res.ok) return;
      } catch { /* starting */ }
      await sleep(300);
    }
    throw new Error('server start timeout: ' + stderr.slice(-300));
  };
  try {
    await waitReady();
    const json = async (res: Response) => {
      const text = await res.text();
      try { return JSON.parse(text); } catch { return { _raw: text.slice(0, 300) }; }
    };
    const postJson = async (url: string, body: unknown) => {
      const res = await fetch(`${base}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { res, data: await json(res) };
    };
    const chat = async (body: unknown) => {
      const res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`chat HTTP ${res.status}: ${await res.text()}`);
      const text = await res.text();
      const events: Array<Record<string, any>> = [];
      for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try { events.push(JSON.parse(line.slice(5).trim())); } catch { /* ignore */ }
      }
      return events;
    };
    const textOf = (events: Array<Record<string, any>>) => events.map(event => {
      if (event.type === 'block_delta' && typeof event.delta === 'string') return event.delta;
      if (event.type === 'block_open' && typeof event.block?.text === 'string') return event.block.text;
      return '';
    }).join('');
    const dbPath = path.join(dataDir, 'chat.db');

    // ── 模型强制刷新：每次都重新问 SDK，不能只读缓存 ──
    const first = await json(await fetch(`${base}/api/models?refresh=1`));
    const firstModel = Array.isArray(first.models) ? first.models.find((m: any) => String(m.modelId).startsWith('stub-model-')) : null;
    ok(!!firstModel && !first.error, '聊天刷新接口从 SDK 取到模型清单',
      String(firstModel?.modelId ?? first.error ?? 'empty'));
    const modelsCallsAfterFirst = readLog().filter(l => l.event === 'models').length;
    const cached = await json(await fetch(`${base}/api/models`));
    const cachedModel = Array.isArray(cached.models) ? cached.models.find((m: any) => String(m.modelId).startsWith('stub-model-')) : null;
    ok(cachedModel?.modelId === firstModel?.modelId &&
      readLog().filter(l => l.event === 'models').length === modelsCallsAfterFirst,
      '非强制读取复用刚拿到的缓存，不额外打 SDK');
    const second = await json(await fetch(`${base}/api/models?refresh=1`));
    const secondModel = Array.isArray(second.models) ? second.models.find((m: any) => String(m.modelId).startsWith('stub-model-')) : null;
    ok(!!secondModel && secondModel.modelId !== firstModel?.modelId &&
      readLog().filter(l => l.event === 'models').length > modelsCallsAfterFirst,
      '再次强制刷新真的重新询问 SDK（拿到新清单）',
      `${String(firstModel?.modelId)} → ${String(secondModel?.modelId)}`);

    // ── 正常新建会话（会触发预热）：第一条消息仍应成功且不 --resume 占位 id ──
    const mirror = await postJson('/api/sessions', { agentId: 'workbuddy', title: 'prewarm placeholder' });
    const mirrorId = mirror.data.session?.id;
    ok(typeof mirrorId === 'string' && !!mirrorId, '创建预热镜像会话');
    clearLog();
    for (let i = 0; i < 40 && !readLog().some(l => l.event === 'start'); i++) await sleep(100);
    const mirrorReply = await chat({ sessionId: mirrorId, message: '预热后的第一条', agentId: 'workbuddy' });
    const mirrorStarts = readLog().filter(l => l.event === 'start');
    ok(/stub-reply-\d+/.test(textOf(mirrorReply)) && mirrorReply.some(e => e.type === 'run_end' && e.status === 'ok'),
      '预热后第一条消息成功回复');
    ok(mirrorStarts.length > 0 && mirrorStarts.every(l => !l.resumeId),
      '预热过的会话首次发送不拿占位 session id 去 --resume');

    // ── 失效原生会话：报错分类 + 清令牌；下一条恢复 ──
    const seedStale = async (title: string) => {
      // archived 创建跳过预热，再把归档解除并写入失效令牌，模拟“重启后带旧令牌”的状态
      const created = await postJson('/api/sessions', { agentId: 'workbuddy', title, archived: true });
      const sessionId = created.data.session?.id;
      if (typeof sessionId !== 'string' || !sessionId) return null;
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('UPDATE sessions SET sdk_session_id = ?, archived_at = NULL WHERE id = ?')
        .run('stale-native-id', sessionId);
      db.close();
      return sessionId;
    };

    const sessionId = await seedStale('self-service stale token');
    ok(!!sessionId, '创建隔离测试会话');

    clearLog();
    const broken = await chat({ sessionId, message: '这条会撞上失效会话', agentId: 'workbuddy' });
    const errorEvent = broken.find(e => e.type === 'error');
    const errorBlock = broken.find(e => e.type === 'block_open' && e.block?.type === 'error');
    ok(errorEvent?.errorKind === 'session-missing', 'SSE error 事件带 errorKind=session-missing',
      String(errorEvent?.errorKind));
    ok(typeof errorEvent?.message === 'string' && errorEvent.message.includes(RAW_MISSING) &&
      errorEvent.message.includes('用新会话重试'), 'SSE error 保留原始原因并追加新会话建议');
    ok(errorBlock?.block?.errorKind === 'session-missing', '错误块带 errorKind=session-missing');
    ok(readLog().some(l => l.event === 'start' && l.resumeId === 'stale-native-id') &&
      readLog().some(l => l.event === 'missing'), '首次请求确实尝试续接失效会话并收到原生会话不存在错误');

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    const afterBroken = checkDb.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').get(sessionId) as any;
    ok(afterBroken?.sdk_session_id == null, '失效续接令牌已从数据库清除', String(afterBroken?.sdk_session_id));
    checkDb.close();

    clearLog();
    const next = await chat({ sessionId, message: '清除后直接再发', agentId: 'workbuddy' });
    const nextStarts = readLog().filter(l => l.event === 'start');
    ok(/stub-reply-\d+/.test(textOf(next)) && next.some(e => e.type === 'run_end' && e.status === 'ok') &&
      !next.some(e => e.type === 'error'), '令牌清除后下一条消息自动新建原生会话并成功回复');
    ok(nextStarts.length > 0 && nextStarts.every(l => !l.resumeId), '恢复请求没有再拿旧令牌去 --resume',
      `starts=${nextStarts.length}, resume=${String(nextStarts[0]?.resumeId)}`);

    const checkDb2 = new DatabaseSync(dbPath, { readOnly: true });
    const messages = checkDb2.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY rowid')
      .all(sessionId) as Array<{ role: string; content: string }>;
    const afterNext = checkDb2.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').get(sessionId) as any;
    checkDb2.close();
    ok(messages.filter(m => m.role === 'user').length >= 2 &&
      messages.some(m => m.role === 'user' && m.content.includes('这条会撞上失效会话')),
      'Clab 聊天记录保留（失败前的提问仍在）');
    ok(typeof afterNext?.sdk_session_id === 'string' && afterNext.sdk_session_id.length > 0 &&
      afterNext.sdk_session_id !== 'stale-native-id', '新建的原生会话令牌已保存');

    // ── 「用新会话重试」：显式 fresh 跳过失效令牌直接新建 ──
    const sessionId2 = await seedStale('self-service fresh retry');
    ok(!!sessionId2, '创建 fresh 重试测试会话');
    clearLog();
    const fresh = await chat({
      sessionId: sessionId2,
      message: '这条一开始就用新会话重试',
      agentId: 'workbuddy',
      resumeChoice: 'fresh',
    });
    const freshStarts = readLog().filter(l => l.event === 'start');
    ok(/stub-reply-\d+/.test(textOf(fresh)) && fresh.some(e => e.type === 'run_end' && e.status === 'ok'),
      '显式「用新会话重试」一次成功，不先撞失效会话');
    ok(freshStarts.length > 0 && freshStarts.every(l => !l.resumeId), 'fresh 请求直接新建，不 --resume 旧令牌');
    ok(!fresh.some(e => e.type === 'error'), 'fresh 路径没有产生错误事件');
  } finally {
    killTree(server);
    await sleep(400);
  }
}

function sourceContracts(): void {
  console.log('\n[4] 前端与路由源码契约');
  const chatMessages = readSrc('src/components/ChatMessages.tsx');
  const useChat = readSrc('src/hooks/useChat.ts');
  const app = readSrc('src/App.tsx');
  const useModels = readSrc('src/hooks/useModels.ts');
  const index = readSrc('server/index.ts');
  const zh = readSrc('src/i18n/zh.ts');
  const en = readSrc('src/i18n/en.ts');

  ok(chatMessages.includes('data-chat-failure-new-session') &&
    chatMessages.includes('onRegenerate(message, { freshNative: true })') &&
    chatMessages.includes("sessionMissing ? t('chat.error.sessionMissingTitle')") &&
    chatMessages.includes("t('chat.error.sessionMissingAction')"),
    '失败卡有自助「用新会话重试」按钮与 session-missing 文案分支');
  ok(useChat.includes("action?.freshNative ? 'fresh' : undefined"),
    '重试按钮通过 regenerate 把 fresh 选项传给发送请求');
  ok(index.includes("invalidateSdkModelCache('手动刷新模型清单')") &&
    index.includes('await loadSdkModels(true)') &&
    index.includes("const force = req.query.refresh === '1'") &&
    index.includes('...(cliOverride() ? { pathToCodebuddyCode: cliOverride() } : {})'),
    'GET /api/models?refresh=1 清 SDK 缓存并强制向 SDK 取数');
  ok(index.includes('error: error?.message') && index.includes('workbuddyModelUnavailableMessage'),
    '模型接口在取不到清单时返回诚实原因（不假装清单完整）');
  ok(useModels.includes("force ? '/api/models?refresh=1' : '/api/models'") &&
    useModels.includes('setModelsLoading(true)') && useModels.includes('setModelsError('),
    'useModels 支持强制刷新并维护 loading/error');
  ok(app.includes('platformModelSource') &&
    app.includes("t('chat.input.modelsUnavailable', { error: modelsError })") &&
    app.includes('if (usesPlatformModels) void fetchModels(true);') &&
    app.includes('platformAutoRefreshRef'),
    'App 在 Agent 就绪后自动刷新平台模型，并在菜单里显示读取中/失败原因');
  for (const key of ['chat.error.sessionMissingTitle', 'chat.error.sessionMissingHint', 'chat.error.sessionMissingAction', 'chat.input.modelsUnavailable']) {
    ok(zh.includes(`'${key}'`) && en.includes(`'${key}'`), `中英文文案齐全：${key}`);
  }
}

(async () => {
  console.log('WorkBuddy 自助恢复闸门（模型刷新 / 失效会话重试 / 预热占位保护）');
  console.log(`[verify] 临时目录：${TMP}`);
  try {
    writeStub();
    pureAndProjector();
    await adapterPrewarm();
    await serverE2E();
    sourceContracts();
  } catch (error) {
    fail++;
    failures.push(error instanceof Error ? error.message : String(error));
    console.error('\n[verify] 未捕获异常：', error);
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 文件仍被占用时交给系统清理 */ }
  }
  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
  if (fail) {
    console.log('✗ 失败项：');
    for (const name of failures) console.log(`  · ${name}`);
    process.exit(1);
  }
  process.exit(0);
})();
