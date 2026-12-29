/**
 * 流式增量验收（P1）：
 *   1. Tencent SDK：`stream_event` 的 text/thinking 增量必须逐块推出；
 *      随后整条 assistant 到达时不能重复（否则正文翻倍）。
 *   2. 不认识的 stream_event subtype 仍走 raw 旁路。
 *   3. Claude SDK 走同一套增量/去重映射。
 *   4. 统一投影器把多段 text 拼成一个块，群聊/单聊/工作流共用这条链路。
 *
 * 跑法：npx tsx scripts/verify-stream-text.ts
 */
// 必须先于所有 server/** import：把 CLAB_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncQueue } from '../server/agents/channel.js';
import { configKeyOf, configDiff, directWorkbuddyMedia, mapSdkMessage, SdkAdapter, type TurnState } from '../server/agents/adapters/sdk.js';
import { restoreSdkMedia, sdkGeneratedMedia } from '../server/agents/adapters/sdkToolResults.js';
import { mapClaudeSdkMessage } from '../server/agents/adapters/claude-sdk.js';
import {
  createStreamTextState,
  isDuplicateWholeMessage,
  mapStreamTextEvent,
  takeStreamedText,
  wholeMessageTextKey,
  takeStreamedThinking,
  takeStreamedTotalText,
} from '../server/agents/adapters/streamText.js';
import { RunProjector } from '../server/agents/projector.js';
import type { AgentEvent, SendContext } from '../server/agents/types.js';
import type { AgentDefinition } from '../server/agents/definitions.js';

const root = fs.mkdtempSync(path.join(process.cwd(), '.tmp', 'stream-text-'));
const logPath = path.join(root, 'stub.log');
const stubPath = path.join(root, 'stub-cli.cjs');

let failed = 0;
function say(label: string, ok: boolean, detail?: string): void {
  if (!ok) failed += 1;
  console.log(`[STREAM] ${ok ? '✓' : '✗'} ${label}${detail ? ' — ' + detail : ''}`);
}

function ctx(overrides: Partial<SendContext> & { sessionId: string }): SendContext {
  return {
    sessionId: overrides.sessionId,
    prompt: overrides.prompt ?? 'P',
    model: overrides.model ?? null,
    permissionMode: overrides.permissionMode ?? 'default',
    allowedTools: overrides.allowedTools ?? [],
    cwd: overrides.cwd ?? process.cwd(),
    systemPrompt: overrides.systemPrompt ?? null,
    memoryCwd: overrides.memoryCwd ?? null,
    resumeToken: overrides.resumeToken ?? null,
    signal: overrides.signal ?? undefined,
  } as SendContext;
}

async function drain(gen: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

// ============= 桩 CLI =============

const STUB_CODE = `
const readline = require('node:readline');
const fs = require('node:fs');
const LOG = process.env.STUB_LOG;
const log = (o) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(o) + '\\n'); };
const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i+1] : undefined; };
const sessionId = argOf('--session-id') || ('stub-' + process.pid);
const model = argOf('--model');
const mode = process.env.STUB_MODE || 'plain';

log({ event: 'start', pid: process.pid, sessionId, model, argv, mode, defer: process.env.CODEBUDDY_DEFER_TOOL_LOADING });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
send({ type: 'system', subtype: 'init', session_id: sessionId, model: model || 'stub-model', cwd: process.cwd(), tools: [] });

const raw = (event) => send({ type: 'stream_event', session_id: sessionId, event });
const rawSub = (event, parent) => send({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: parent, event });
const delta = (index, d) => raw({ type: 'content_block_delta', index, delta: d });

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
    } else {
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    }
    return;
  }
  if (m.type !== 'user') return;
  const full = 'stub-reply-你好';
  if (mode === 'delta') {
    raw({ type: 'message_start', message: {} });
    raw({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    delta(0, { type: 'text_delta', text: 'stub-' });
    delta(0, { type: 'text_delta', text: 'reply-' });
    delta(0, { type: 'text_delta', text: '你好' });
    raw({ type: 'content_block_stop', index: 0 });
    raw({ type: 'message_stop' });
    send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: full }] } });
  } else if (mode === 'thinking') {
    raw({ type: 'message_start', message: {} });
    raw({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    delta(0, { type: 'thinking_delta', thinking: '先想' });
    delta(0, { type: 'thinking_delta', thinking: '一下' });
    raw({ type: 'content_block_stop', index: 0 });
    raw({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    delta(1, { type: 'text_delta', text: '答案是 42' });
    raw({ type: 'content_block_stop', index: 1 });
    raw({ type: 'message_stop' });
    send({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: '先想一下' },
      { type: 'text', text: '答案是 42' },
    ] } });
  } else if (mode === 'subagent') {
    // 主回答的增量
    raw({ type: 'message_start', message: {} });
    delta(0, { type: 'text_delta', text: '主回答' });
    raw({ type: 'message_stop' });
    // 子 Agent 的流（parent_tool_use_id 非空）夹在中间：不能碰主回答的缓存
    rawSub({ type: 'message_start', message: {} }, 'toolu_1');
    rawSub({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '子任务' } }, 'toolu_1');
    rawSub({ type: 'message_stop' }, 'toolu_1');
    send({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { role: 'assistant', content: [{ type: 'text', text: '子任务' }] } });
    // 主回答整条随后到达：应被完全剪掉
    send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '主回答' }] } });
  } else if (mode === 'unknown') {
    raw({ type: 'ping', nonce: 7 });
    send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: full }] } });
  } else {
    send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: full }] } });
  }
  send({ type: 'result', subtype: 'success', is_error: false, duration_ms: 3, session_id: sessionId, cost: 0 });
});
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;

function clearLog(): void {
  try { fs.unlinkSync(logPath); } catch { /* ignore */ }
}

// ============= L1：纯函数 =============

function l1(): void {
  console.log('\n=== L1 增量映射/去重 ===');
  const state = createStreamTextState();
  const ev1 = mapStreamTextEvent(
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'AB' } } },
    state
  );
  say('1-1 text_delta 产出 text 事件', !!ev1 && ev1[0]?.type === 'text' && ev1[0].content === 'AB');
  say('1-1 整条等于增量时不再重复', takeStreamedText(state, 0, 'AB') === '');
  say('1-2 整条比增量长时只补后缀', takeStreamedText(state, 0, 'ABC') === 'C');
  say('1-3 前缀不一致时也不整段重发', takeStreamedText(state, 0, 'XY') === '');

  const s2 = createStreamTextState();
  mapStreamTextEvent({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想' } } }, s2);
  say('1-4 thinking_delta 产出 thinking', takeStreamedThinking(s2, 0, '想到了') === '到了');

  const s3 = createStreamTextState();
  mapStreamTextEvent({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'XYZ' } } }, s3);
  say('1-5 字符串正文走总量去重', takeStreamedTotalText(s3, 'XYZ') === '');
  say('1-6 不认识的事件交给 raw 旁路', mapStreamTextEvent({ type: 'stream_event', event: { type: 'ping' } }, s3) === null);

  // 1-8~1-10：同一条 assistant 消息被重复下发（WorkBuddy 实测），
  // 即使中间夹了一条 message_start 把增量缓存清空，也不能再追加一遍。
  const s4 = createStreamTextState();
  const dup = '大帅，你好！刚才聊到深圳今天的APEC峰会，需要继续深挖哪一条吗？';
  say('1-8 首次整条下发正常', takeStreamedText(s4, 0, dup) === dup);
  mapStreamTextEvent({ type: 'stream_event', event: { type: 'message_start', message: {} } }, s4);
  say('1-9 重置后重复下发同一段被抑制', takeStreamedText(s4, 0, dup) === '');
  say('1-10 之后的另一段正文不受影响', takeStreamedText(s4, 0, '另一段完全不同的正文') === '另一段完全不同的正文');
  const s5 = createStreamTextState();
  takeStreamedThinking(s5, 1, '先想一下');
  mapStreamTextEvent({ type: 'stream_event', event: { type: 'message_start', message: {} } }, s5);
  say('1-11 thinking 同样挡住重复下发', takeStreamedThinking(s5, 1, '先想一下') === '');

  // 1-12~1-16：整条消息签名去重——WorkBuddy 会换形状 / 换 block index 重发。
  const answer = '同一段天气结论，跨字符串与数组两种形状完全一致';
  say(
    '1-12 字符串与 text 块数组归一成同一签名',
    wholeMessageTextKey(answer) === wholeMessageTextKey([{ type: 'text', text: answer }])
  );
  const s6 = createStreamTextState();
  say('1-13 首次整条消息不拦', isDuplicateWholeMessage(s6, answer) === false);
  say(
    '1-14 换形状重发同一段被拦',
    isDuplicateWholeMessage(s6, [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: answer }]) === true
  );
  say('1-15 不同正文不受影响', isDuplicateWholeMessage(s6, '另一段正文') === false);
  say('1-16 纯工具消息不参与去重', isDuplicateWholeMessage(s6, [{ type: 'tool_use', name: 'x' }]) === false);

  const p = new RunProjector({
    runId: 'r1',
    sessionId: 's1',
    messageId: 'm1',
    agentId: 'workbuddy',
  });
  p.push({ type: 'text', content: 'AB' });
  p.push({ type: 'text', content: 'CD' });
  p.finish('done', { durationMs: 1 });
  const blocks = (p.snapshot() as { blocks: Array<Record<string, unknown>> }).blocks;
  const texts = blocks.filter((b) => b.type === 'text') as Array<{ text?: string }>;
  say('1-7 投影器只拼一个 text 块', texts.length === 1 && texts[0]?.text === 'ABCD', `blocks=${texts.length}`);

  const p2 = new RunProjector({
    runId: 'r2',
    sessionId: 's2',
    messageId: 'm2',
    agentId: 'workbuddy',
  });
  p2.push({ type: 'text', content: '整条正文' , fullMessage: true });
  p2.push({ type: 'text', content: '整条正文' , fullMessage: true });
  p2.push({ type: 'text', content: '整条正文' });
  p2.finish('done', { durationMs: 1 });
  const p2Blocks = (p2.snapshot() as { blocks: Array<Record<string, unknown>> }).blocks;
  const p2Text = p2Blocks.filter((b) => b.type === 'text') as Array<{ text?: string }>;
  say('1-17 投影器丢弃整条重发、保留未标记的增量', p2Text.length === 1 && p2Text[0]?.text === '整条正文整条正文', `blocks=${p2Text.length}`);
}

// ============= L2：Tencent SDK 集成（桩 CLI） =============

function writeStub(): void {
  fs.writeFileSync(stubPath, STUB_CODE, 'utf8');
}

async function sendWithMode(adapter: SdkAdapter, sessionId: string, mode: string): Promise<AgentEvent[]> {
  process.env.STUB_MODE = mode;
  clearLog();
  return drain(adapter.send(ctx({ sessionId, prompt: 'hi' })));
}

async function l2(): Promise<void> {
  console.log('\n=== L2 Tencent SDK（桩 CLI + 真适配器） ===');
  writeStub();
  process.env.CLAB_CODEBUDDY_CLI = stubPath;
  process.env.STUB_LOG = logPath;
  process.env.ELECTRON_RUN_AS_NODE = '';
  const log = (): Array<Record<string, unknown>> => {
    try {
      return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch { return []; }
  };

  const adapter = new SdkAdapter({
    descriptor: { id: 'workbuddy', name: 'WorkBuddy' },
  } as AgentDefinition);

  const evDelta = await sendWithMode(adapter, 'p1-delta', 'delta');
  const texts = evDelta.filter((e) => e.type === 'text') as Array<{ content: string }>;
  say('2-1 增量按块到达（不是一条整段）', texts.length >= 3, `n=${texts.length}`);
  say('2-2 拼接结果只出现一次', texts.map((t) => t.content).join('') === 'stub-reply-你好', texts.map((t) => t.content).join(''));
  say('2-3 没有整段重复', texts.every((t) => t.content !== 'stub-reply-你好'));
  say('2-4 识别事件不进 raw', !evDelta.some((e) => e.type === 'raw'));
  say('2-4b CLI 收到 include-partial-messages', log().some((l) => (l.argv as string[] | undefined)?.includes('--include-partial-messages')));

  const evThink = await sendWithMode(adapter, 'p1-think', 'thinking');
  const thinks = evThink.filter((e) => e.type === 'thinking') as Array<{ content: string }>;
  const thinkTexts = evThink.filter((e) => e.type === 'text') as Array<{ content: string }>;
  say('2-5 thinking 增量按块到达', thinks.map((t) => t.content).join('') === '先想一下' && thinks.length >= 2, `n=${thinks.length}`);
  say('2-6 思考后的正文只出现一次', thinkTexts.map((t) => t.content).join('') === '答案是 42' && thinkTexts.length === 1, `n=${thinkTexts.length}`);

  const evUnknown = await sendWithMode(adapter, 'p1-unknown', 'unknown');
  const raws = evUnknown.filter((e) => e.type === 'raw') as Array<{ channel: string }>;
  say('2-7 未知 subtype 仍进 raw', raws.some((r) => r.channel === 'sdk:stream_event'), raws.map((r) => r.channel).join(','));

  const evPlain = await sendWithMode(adapter, 'p1-plain', 'plain');
  const plainTexts = evPlain.filter((e) => e.type === 'text') as Array<{ content: string }>;
  say('2-8 无增量时行为不变', plainTexts.map((t) => t.content).join('') === 'stub-reply-你好' && plainTexts.length === 1);

  const evSub = await sendWithMode(adapter, 'p1-subagent', 'subagent');
  const subTexts = evSub.filter((e) => e.type === 'text') as Array<{ content: string }>;
  const mainTimes = subTexts.filter((t) => t.content === '主回答').length;
  say(
    '2-9 子 Agent 流不破坏主回答去重',
    mainTimes === 1 && subTexts.map((t) => t.content).join('') === '主回答子任务',
    `主回答出现 ${mainTimes} 次 / 拼接=${subTexts.map((t) => t.content).join('')}`
  );

  const prevDefer = process.env.CODEBUDDY_DEFER_TOOL_LOADING;
  delete process.env.CODEBUDDY_DEFER_TOOL_LOADING;
  clearLog();
  const chat = { ...ctx({ sessionId: 'media-switch' }), allowedTools: undefined };
  await drain(adapter.send(chat));
  await drain(adapter.send({ ...chat, prompt: '画一只猫' }));
  await drain(adapter.send({ ...chat, prompt: '生成一个短视频' }));
  await drain(adapter.send({ ...chat, prompt: '总结报告' }));
  const starts = log().filter(row => row.event === 'start');
  say('2-9b 只在媒体回合关闭延迟加载，连续媒体请求复用进程',
    starts.length === 3 && starts[0].defer === undefined && starts[1].defer === 'false' && starts[2].defer === undefined);
  adapter.dispose();

  const queue = new AsyncQueue<AgentEvent>();
  const turn: TurnState = { currentToolId: null, openTools: [], started: Date.now() };
  const context = ctx({ sessionId: 'workbuddy-image' });
  const push = (message: Record<string, unknown>) => mapSdkMessage(message, context, queue, turn);
  const entry = (id: string) => ({ 'codebuddy.ai/messageId': id });
  const delta = (id: string, text: string) => push({ type: 'stream_event', _meta: entry(id),
    event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } } });
  const assistant = (id: string, text: string) => push({ type: 'assistant', _meta: entry(id),
    message: { content: [{ type: 'text', text }] } });
  delta('entry-1', '已生成');
  assistant('entry-1', '已生成图片');
  assistant('entry-1', '已生成图片');
  assistant('entry-2', '已生成图片');
  delta('entry-2', '已生成');
  delta('entry-2', '图片');
  const uri = path.join(root, '生成的图片.png');
  const imageResult = { type: 'image_gen_tool_result', status: 'completed', images: [{ localPath: uri }] };
  const nested = { type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'failed', is_error: true, content: [{ type: 'text', text: '工具失败' }] },
    { type: 'tool_result', tool_use_id: 'generated', _meta: { rawResponse: imageResult } },
  ] } };
  push(nested);
  push({ type: 'result' });
  queue.close();
  const events = await drain(queue);
  say('2-10 WorkBuddy 按原生消息 ID 合并不同位置和顺序的正文', events.filter(e => e.type === 'text')
    .map(e => e.content).join('') === '已生成图片已生成图片');
  say('2-11 工具回传的错误与图片只处理一次', events.some(e => e.type === 'tool_result' && e.isError && e.toolId === 'failed')
    && events.filter(e => e.type === 'artifact' && e.uri === uri).length === 1);
  const archived = [{ type: 'raw', entries: [{ channel: 'sdk:user', payload: nested }] }];
  const recovered = restoreSdkMedia(archived, `已保存到 \`${uri}\``) as Array<{ uri?: string }>;
  say('2-12 历史工具回传可恢复图片，已有 Markdown 图片不再添加', recovered.at(-1)?.uri === uri &&
    restoreSdkMedia(archived, `![图](<${uri}>)`) === archived);

  const video = path.join(root, '短片.mp4');
  const result = { type: 'video_gen_tool_result', status: 'completed', videos: [
    { localPath: video }, { localPath: video }, { localPath: 'https://example.com/private.mp4' }, { localPath: uri },
  ] };
  const tool = { type: 'tool_result', tool_use_id: 'movie', content: [{ type: 'text', text: JSON.stringify(result) }] };
  const saved = [{ type: 'raw', entries: [{ channel: 'sdk:user', payload: tool }] }];
  const restored = restoreSdkMedia(saved, '') as Array<{ uri?: string; mediaType?: string }>;
  say('2-13 视频只接受本地成片并去重，已有视频链接不重复展示',
    restored.length === 2 && restored[1].uri === video && restored[1].mediaType === 'video/mp4' &&
    restoreSdkMedia(saved, `[查看](<${video}>)`) === saved && restoreSdkMedia(restored, '') === restored &&
    !sdkGeneratedMedia({ ...tool, is_error: true }, 'err').length &&
    !sdkGeneratedMedia({ _meta: { rawResponse: { ...result, status: 'running' } } }, 'pending').length);
  const regular = { ...context, allowedTools: undefined, prompt: '总结报告' };
  const media = { ...regular, prompt: '帮我生成一个五秒视频' };
  say('2-14 媒体请求更换 WorkBuddy 工具加载方式，保留普通会话和工具限制',
    directWorkbuddyMedia(media, 'workbuddy') && !directWorkbuddyMedia(regular, 'workbuddy') &&
    !directWorkbuddyMedia(media, 'claude') && !directWorkbuddyMedia({ ...media, allowedTools: [] }, 'workbuddy') &&
    configDiff(configKeyOf(regular, 'workbuddy'), configKeyOf(media, 'workbuddy')) === 'structural');
  process.env.CODEBUDDY_DEFER_TOOL_LOADING = 'true';
  say('2-15 尊重已有的延迟加载设置', !directWorkbuddyMedia(media, 'workbuddy'));
  if (prevDefer === undefined) delete process.env.CODEBUDDY_DEFER_TOOL_LOADING;
  else process.env.CODEBUDDY_DEFER_TOOL_LOADING = prevDefer;
}

// ============= L3：Claude SDK 映射（同一套去重） =============

async function l3(): Promise<void> {
  console.log('\n=== L3 Claude SDK 映射 ===');
  const queue = new AsyncQueue<AgentEvent>();
  const stream = createStreamTextState();
  const c = ctx({ sessionId: 'c1' }) as unknown as SendContext;

  mapClaudeSdkMessage({ type: 'stream_event', event: { type: 'message_start', message: {} } } as never, c, queue, stream);
  mapClaudeSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Cla' } } } as never, c, queue, stream);
  mapClaudeSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ude' } } } as never, c, queue, stream);
  mapClaudeSdkMessage({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Claude' }] } } as never, c, queue, stream);
  queue.close();

  const events: AgentEvent[] = [];
  for await (const e of queue) events.push(e);
  const texts = events.filter((e) => e.type === 'text') as Array<{ content: string }>;
  say('3-1 Claude 增量按块到达', texts.length === 2 && texts.map((t) => t.content).join('') === 'Claude', `n=${texts.length}`);
  say('3-2 Claude 整条不重复', texts.every((t) => t.content !== 'Claude'));

  // 子 Agent 流夹在主回答中间：子流按原样整条下发，主回答仍只出现一次
  const queue2 = new AsyncQueue<AgentEvent>();
  const stream2 = createStreamTextState();
  mapClaudeSdkMessage({ type: 'stream_event', event: { type: 'message_start', message: {} } } as never, c, queue2, stream2);
  mapClaudeSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Ma' } } } as never, c, queue2, stream2);
  mapClaudeSdkMessage({ type: 'stream_event', parent_tool_use_id: 'toolu_1', event: { type: 'message_start', message: {} } } as never, c, queue2, stream2);
  mapClaudeSdkMessage({ type: 'stream_event', parent_tool_use_id: 'toolu_1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Sub' } } } as never, c, queue2, stream2);
  mapClaudeSdkMessage({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { role: 'assistant', content: [{ type: 'text', text: 'Sub' }] } } as never, c, queue2, stream2);
  mapClaudeSdkMessage({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Main' }] } } as never, c, queue2, stream2);
  queue2.close();
  const events2: AgentEvent[] = [];
  for await (const e of queue2) events2.push(e);
  const texts2 = events2.filter((e) => e.type === 'text') as Array<{ content: string }>;
  say(
    '3-3 Claude 子 Agent 流不污染主回答去重',
    texts2.map((t) => t.content).join('') === 'MaSubin' && texts2.filter((t) => t.content === 'Main').length === 0,
    `拼接=${texts2.map((t) => t.content).join('')}`
  );
}

async function main(): Promise<void> {
  l1();
  await l2();
  await l3();
  console.log(`\n[STREAM] ${failed === 0 ? '全部通过' : `失败 ${failed} 项`}`);
  if (failed > 0) process.exitCode = 1;
}

void main();
