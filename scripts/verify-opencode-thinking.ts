/**
 * opencode 思考事件链路 —— L1 纯函数验收。
 *
 * ## 为什么要有这个脚本
 *
 * opencode v2.0.25 的 reasoning 是**默认关**的开关（`opencode run --help`：
 * `--thinking  Show thinking blocks`）。早期 `buildArgs` 只拼了
 * `['run', '--format', 'json']`，CLI 因此一条 reasoning 事件都不发，映射器里
 * 那条 `case 'reasoning'` 永远收不到东西 —— 表现就是 descriptor 声称
 * `eventCapabilities: ['thinking']`、前端却始终看不到思考面板：清单在撒谎。
 *
 * 起真 opencode 需要 provider 的 API Key + 外网，所以「CLI 会不会被要求思考」
 * 只能在这一层验：argv 是纯函数，跑一次就知道。协议形状（reasoning 事件的
 * part.text / part.reasoning）来自 opencode 的 NDJSON 流，映射器已按实测写法。
 *
 * ## 覆盖
 *   [1] buildArgs 带 --thinking（根因修复），且不传 opencode 不存在的参数
 *   [2] 映射器把 reasoning 归一成 { type: 'thinking' }
 *   [3] descriptor 的 eventCapabilities 与 [1][2] 自洽
 *   [4] 空 part / 空文本不产出思考事件 —— 「给什么展示什么」的「不给就不展示」
 *
 * 运行：npx tsx scripts/verify-opencode-thinking.ts
 */

// 必须先于所有 server/** import：把 CLAB_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliAdapter } from '../server/agents/adapters/cli.js';
import { classifyFailure, appendFailureAdvice } from '../server/agents/recovery.js';
import { classifyErrorMessage } from '../shared/diagnostics.js';
import { openCodeFailure, openCodeRefusalOnly } from '../shared/failed-turn.js';
import { classifyProviderFailure } from '../shared/turn-provider-receipt.js';
import { permissionSupportFor } from '../server/agents/permissions.js';
import { findDef } from '../server/agents/definitions.js';
import { isOpenCodeQuotaQuestion, openCodeFreeLimitReader, readOpenCodeFreeLimit } from '../server/agents/opencode-free-limit.js';
import type { AgentEvent } from '../server/agents/types.js';

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown): void {
  total++;
  const d = detail === undefined ? '' : ` — ${String(detail)}`;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${d}`);
  if (!cond) failures.push(label);
}

const def = findDef('opencode');
ok(!!def, '[0] 找到 opencode 定义');
if (!def || !def.cli) process.exit(1);

console.log('\n[1] argv：--thinking 是根因');
const args = def.cli.buildArgs('你好', {});
console.log(`      opencode ${args.join(' ')}`);
ok(args.includes('--thinking'), 'argv 带 --thinking（reasoning 默认关，必须显式开）');
ok(
  args.includes('--format') && args[args.indexOf('--format') + 1] === 'json',
  '--format json 保留（事件流靠它）'
);
ok(args[args.length - 1] === '你好', 'prompt 仍是最后一个位置参数', args[args.length - 1]);

const args2 = def.cli.buildArgs('hi', { model: 'zai/glm-4.7', resumeToken: 'ses_123' } as any);
ok(args2.includes('--thinking'), '带 model / resume 时依然带 --thinking');
ok(
  args2.includes('--session') && args2[args2.indexOf('--session') + 1] === 'ses_123',
  '--session 续接不受影响'
);
ok(
  args2.includes('-m') && args2[args2.indexOf('-m') + 1] === 'zai/glm-4.7',
  '-m 模型参数不受影响'
);
// opencode 没有 reasoning-effort：传了会报未知参数（对比 qoder 的 --reasoning-effort）
ok(
  !args2.some(a => a === '--reasoning-effort' || a === '--effort'),
  '不传 opencode 不存在的 reasoning-effort 参数'
);

console.log('\n[2] 映射器：reasoning → thinking');
const map = def.cli.createMapper();
const ev = map({ type: 'reasoning', part: { text: '让我先确认盘符' } }) as AgentEvent;
ok(ev?.type === 'thinking', 'reasoning 事件 → type:thinking', JSON.stringify(ev));
ok(ev?.type === 'thinking' && ev.content === '让我先确认盘符', '正文原样透传，不改写不摘要');
const ev2 = map({ type: 'reasoning', part: { reasoning: '走兜底字段' } });
ok(ev2?.type === 'thinking' && (ev2 as AgentEvent).content === '走兜底字段', 'part.reasoning 兜底字段');
ok(map({ type: 'text', part: { text: '答案' } })?.type === 'text', 'text 事件不串味');

console.log('\n[4] 不给就不展示：不伪造思考');
ok(map({ type: 'reasoning', part: {} }) === null, '空 part → null');
ok(map({ type: 'reasoning', part: { text: '' } }) === null, '空文本 → null');
ok(map({ type: 'reasoning' }) === null, '没有 part → null');
ok(map({ type: 'session.created' }) === null, '未知事件 → null');

console.log('\n[3] 清单自洽');
const caps = def.descriptor.eventCapabilities ?? [];
ok(caps.includes('thinking'), 'descriptor 声明 thinking', caps.join(','));
ok(def.descriptor.kind === 'cli' && !!def.cli, 'kind=cli 且真的挂了 cli 规范');

console.log('\n[5] OpenCode 免费额度耗尽');
const freeModel = 'opencode/deepseek-v4.1-flash-free';
const freeArgs = def.cli.buildArgs('你好', { model: freeModel });
ok(freeArgs.includes('--print-logs') && freeArgs[freeArgs.indexOf('--log-level') + 1] === 'ERROR',
  '免费模型启用原生错误诊断，带版本点的模型名可识别');
ok(!args2.includes('--print-logs'), '其他模型保留原有 CLI 参数');
const stamp = '2026-11-29T10:30:16';
const logPrefix = `ERROR ${stamp} +843ms service=llm providerID=opencode modelID=deepseek-v4.1-flash-free `;
const request = { messages: [{ content: 'PRIVATE_PROMPT' }] };
const record = (errorType: string, statusCode = 429) => logPrefix + JSON.stringify({
  statusCode,
  responseHeaders: { date: 'Sun, 29 Nov 2026 10:30:11 GMT', 'retry-after': '48589' },
  responseBody: JSON.stringify({ error: { type: errorType } }),
  requestBodyValues: request,
}) + '\n';
const freeLimitLog = record('FreeUsageLimitError');
const limitReader = openCodeFreeLimitReader(freeModel);
const expectedRetry = Date.parse('2026-11-30T00:00:00Z');
ok(!limitReader(record('RateLimitError')) && !limitReader(record('FreeUsageLimitError', 503)),
  '普通 429 和服务故障不会被当作免费额度耗尽');
ok(!openCodeFreeLimitReader('opencode/other-free')(freeLimitLog), '诊断只用于本次模型');
ok(!limitReader(freeLimitLog.slice(0, 101)) && limitReader(freeLimitLog.slice(101))?.retryAt === expectedRetry,
  '跨块日志可读，Retry-After 以服务端 Date 为基准');
ok(isOpenCodeQuotaQuestion('你的额度有多少') && !isOpenCodeQuotaQuestion('写一段关于你的额度有多少的文案'),
  '只匹配单独的额度查询');

const oldError = appendFailureAdvice('opencode', 'OpenCode 退出码 1：CLI 未在 stderr 输出原因。');
ok(classifyFailure(oldError) === 'unknown' && classifyErrorMessage(oldError) === 'unknown',
  '恢复建议提到免费额度也不能判定额度不足');
ok(classifyFailure(appendFailureAdvice('opencode', 'HTTP 429')) === 'quota' &&
  classifyFailure(appendFailureAdvice('opencode', 'HTTP 401')) === 'auth', '保留真实的限流和登录错误');
ok(!permissionSupportFor('opencode', '1.2.0', false).enforced.includes('bypassPermissions') &&
  permissionSupportFor('opencode', '1.2.0', true).enforced.includes('bypassPermissions'), '按本机命令帮助判定旧版本的完全访问支持');
const usage = 'opencode run [message..]\nOptions:\n--model model to use\n--format default or json\n--thinking show thinking blocks';
const nativeErrors = new Map([
  ['free', { type: 'provider.free-limit', status: 429, message: 'Free usage limit reached. Connect a provider or switch models.' }],
  ['region', { type: 'provider.auth', status: 403, message: 'This model is not available in your country' }],
  ['rate', { type: 'provider.rate-limit', status: 429, message: 'Too many requests. Retry in 30 seconds.' }],
]);
const envelope = map({ type: 'error', error: { name: 'APIError', data: { statusCode: 403,
  message: 'Error: ' + JSON.stringify({ error: { message: 'This model is not available in your country' }, request }),
} } }) as AgentEvent;
ok(envelope?.type === 'error' && envelope.message === nativeErrors.get('region')?.message && envelope.httpStatus === 403 &&
  envelope.providerCode === 'APIError', '旧版 OpenCode 只提取 JSON 错误说明，忽略请求数据');
const oldFree = 'OpenCode 退出码 1（疑似上游限流/额度用尽）：\nCLI 未在 stderr 输出原因，最后一次结构化错误：\n' +
  nativeErrors.get('free')!.message + '\n可查看该 CLI 自己的日志：\nprivate-path\n怎么恢复：请登录';
ok(openCodeFailure(oldFree)?.kind === 'free-limit' && openCodeFailure(oldFree)?.reason === nativeErrors.get('free')!.message,
  '旧记录能从退出说明中取回免费额度错误');
const cli = new CliAdapter({
  ...def,
  backendHosts: undefined,
  cli: {
    ...def.cli,
    bin: process.execPath,
    buildArgs: prompt => ['--eval', nativeErrors.has(prompt)
      ? `console.log(JSON.stringify(${JSON.stringify({ type: 'error', error: { ...nativeErrors.get(prompt), response: { body: 'PRIVATE_PROMPT' } } })})); process.exitCode = 1;`
      : prompt === 'usage'
      ? `console.log(${JSON.stringify(usage)}); process.exitCode = 1;`
      : prompt === 'limit'
      ? `process.stderr.write(${JSON.stringify(freeLimitLog)}); setInterval(() => {}, 60_000);`
      : `process.stdout.write(${JSON.stringify(JSON.stringify({ type: 'text', part: { text: '正常回复' } }) + '\n')});`],
  },
});
for (const [id, error] of nativeErrors) {
  const result: AgentEvent[] = [];
  for await (const event of cli.send({
    sessionId: 'native-' + id, prompt: id, model: freeModel, signal: AbortSignal.timeout(10_000),
  })) result.push(event);
  const failures = result.filter(event => event.type === 'error');
  const failure = failures[0];
  ok(failures.length === 1 && failure.message === error.message && failure.httpStatus === error.status &&
    failure.providerCode === error.type && !JSON.stringify(result).includes('PRIVATE_PROMPT') &&
    result.at(-1)?.type === 'done', `${id} 只发一次原生错误，退出码不覆盖原因，不泄漏响应正文`);
  const receipt = classifyProviderFailure(error.message, error.status, error.type);
  ok(receipt.kind === (id === 'free' ? 'quota' : id === 'rate' ? 'rate-limit' : 'permission'),
    `${id} 回执区分额度、限流与地区限制`);
  const blocks = [{ type: 'error', message: error.message, providerCode: error.type }];
  ok(!!openCodeRefusalOnly(blocks) === (id !== 'rate') && !openCodeRefusalOnly([{type: 'tool'}, ...blocks]),
    `${id} 不隐藏工具操作或普通限流后的失败提醒`);
}
ok(openCodeFailure('HTTP 429') === undefined && !openCodeFailure(oldError) &&
  openCodeFailure('Limit reached', 'provider.free-limit')?.kind === 'free-limit',
  '只有明确的原生错误才判定免费额度用完');
ok(classifyFailure('HTTP 403 This model is not available in your country') !== 'auth' &&
  classifyErrorMessage('HTTP 403 This model is not available in your country') !== 'auth_expired',
  '模型地区限制不触发重新登录');
const helpEvents: AgentEvent[] = [];
for await (const event of cli.send({
  sessionId: 'usage', prompt: 'usage', model: freeModel, signal: AbortSignal.timeout(10_000),
})) helpEvents.push(event);
ok(helpEvents.every(e => e.type !== 'text') &&
  helpEvents.some(e => e.type === 'error' && e.message.includes(usage) && classifyFailure(e.message) === 'unknown'),
  '命令帮助只留在错误详情，不作为回答输出');
const started = Date.now();
const events: AgentEvent[] = [];
for await (const event of cli.send({
  sessionId: 'free-limit', prompt: 'limit', model: freeModel, signal: AbortSignal.timeout(10_000),
})) events.push(event);
const errors = events.filter(event => event.type === 'error');
ok(errors.length === 1 && /免费额度已用完/.test(errors[0].message) &&
  !JSON.stringify(events).includes('PRIVATE_PROMPT') && Date.now() - started < 10_000,
  '额度耗尽会终止 CLI 重试，且错误消息不包含原生请求内容');

process.env.XDG_DATA_HOME = process.env.CLAB_DATA_DIR;
const logDir = join(process.env.XDG_DATA_HOME!, 'opencode', 'log');
mkdirSync(logDir, { recursive: true });
writeFileSync(join(logDir, '2026-11-29T103004.log'), freeLimitLog.replaceAll('v4.1-flash-free', 'v4.1-test-free'));
const storedModel = 'opencode/deepseek-v4.1-test-free';
ok(readOpenCodeFreeLimit(storedModel, expectedRetry - 1)?.retryAt === expectedRetry,
  '重启后仍能从本机日志读取同一模型的有效记录');
ok(!readOpenCodeFreeLimit(storedModel, expectedRetry) && !readOpenCodeFreeLimit('opencode/other-free', expectedRetry - 1),
  '到达最早重试时间或切换模型后不再使用原记录');

const recovered: AgentEvent[] = [];
for await (const event of cli.send({
  sessionId: 'free-recovery', prompt: 'recovery', model: freeModel, signal: AbortSignal.timeout(10_000),
})) recovered.push(event);
ok(recovered.some(event => event.type === 'text' && event.content === '正常回复') &&
  recovered.every(event => event.type !== 'error'), '免费模型有正常响应时继续走原有结构化输出');

console.log(`\n${total - failures.length}/${total} 通过`);
if (failures.length > 0) {
  console.error(`\n失败：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
