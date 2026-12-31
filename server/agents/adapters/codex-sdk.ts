/**
 * Codex SDK 适配器（`@openai/codex-sdk`）。
 *
 * 普通会话优先使用同一二进制的 app-server。预热只做进程握手；
 * 无法建立线程时才回退 SDK，发出 turn/start 后不重投。
 *
 * 原来走 `codex exec --json` 子进程：argv 自己拼、stdin/stdout 自己解析、
 * 续接靠 `exec resume` 子命令。官方 SDK 把这些包成 `Codex.startThread()` /
 * `resumeThread()` + `runStreamed()`，事件是 TypeScript 联合类型
 * （`ThreadEvent`），不需要再从 stdout 里猜行。
 *
 * ## 事件映射为什么复用 `createCodexLineageMapper`
 *
 * SDK 的 `item.started / item.updated / item.completed` 与 CLI 的
 * `--json` 输出是同一份 schema（Trae 同族也共用它）。**文本是累积值**，
 * 必须靠那个带状态的映射器算增量；另写一份只会多一处漏掉 delta。
 *
 * ## 权限：没有交互式审批，只有沙箱
 *
 * `ThreadOptions` 里没有 `canUseTool` 这类回调，只有 `sandboxMode` /
 * `approvalPolicy`。所以：
 *   - 权限模式落到沙箱（与 CLI 通道的 `codexSandboxFor` 同一矩阵）；
 *   - `approvalPolicy` 固定 `never` —— headless 进程没人能应答审批，
 *     用 `on-request` 只会把一轮对话挂死；
 *   - **没有**「本会话始终允许」与逐次门禁回调，这一点不假装支持。
 *
 * A176：`@openai/codex-sdk` 的 ThreadOptions 没有 `mcpServers`，但
 * `CodexOptions.config` 支持按轮写入 `mcp_servers`。知识库结果仍由宿主按本轮
 * 用户请求提供；仅「我的助理」轮次按需注入 Clab 受控 stdio MCP
 * （见 server/assistant-control.ts），独立审阅保持不注入任何 MCP。
 *
 * ## 二进制
 *
 * SDK 依赖 `@openai/codex`，后者按平台分发自带 `codex` 可执行文件；
 * 不需要用户另装 CLI。`CLAB_CODEX_SDK_BIN` 只给验收脚本指向桩进程。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ThreadEvent, ThreadOptions } from '@openai/codex-sdk';

/**
 * 惰性动态加载 SDK。
 *
 * 为什么不能静态 `import { Codex }`：这个包的 `exports` 只声明了 **import**
 * 条件，没有 require/default。开发态（tsx ESM）没事；打包态 esbuild 把外置
 * 依赖的静态导入降级成 `require()`，CJS 解析直接抛
 * ERR_PACKAGE_PATH_NOT_EXPORTED —— 进程**模块加载时**就崩，安装包打不开。
 * 动态 `import()` 走 import 条件（esbuild 对 node 目标原样保留 import()），
 * 两种形态都能解析；而且只有真正发消息才需要 SDK，顺带省启动耗时。
 */
type CodexSdkModule = typeof import('@openai/codex-sdk');
let sdkPromise: Promise<CodexSdkModule> | null = null;
function loadSdk(): Promise<CodexSdkModule> {
  sdkPromise ??= import('@openai/codex-sdk');
  return sdkPromise;
}
import { AsyncQueue, linkAbort } from '../channel.js';
import { MODEL_IDLE_TIMEOUT_MS } from '../../../shared/timing.js';
import { clabMcpServerSpec } from '../../assistant-control.js';
import { toUnpackedPath } from '../sdkRuntime.js';
import { resolveVendorComponentBinary } from '../vendorComponents.js';
import { findExecutable, resolveAnyLaunchTarget, runCapture, userAgentBinDirs } from '../probe.js';
import { createCodexLineageMapper } from '../definitions.js';
import { codexSandboxFor } from '../permissions.js';
import {
  inspectCodexCredentials,
  formatLocalMinute,
  type CredentialVerdict,
} from '../credentialStatus.js';
import { recoveryHintFor } from '../recovery.js';
import { withAnswerLanguagePrefix } from '../../answer-language.js';
import { boundProvider, providerForTurn } from '../../shared-providers.js';
import { readCodexTurnMetadata } from '../codexTurnReceipt.js';
import type { CallMeter } from '../../../shared/chat-meter.js';
import { sampleCodex } from '../codex-prompt-sample.js';
import { predictionPrompt } from '../prompt-sample.js';
import { branchBusy } from '../codex-branch.js';
import { CodexWorkerPool, codexBusyNote, codexMcpConfig, codexWriterConflict } from './codex-worker.js';
import { CodexImages } from './codex-images.js';
import { withoutNativeSession } from '../types.js';
import type {
  AgentDescriptor,
  AgentEvent,
  AgentProvider,
  AgentStatus,
  SendContext,
} from '../types.js';
import type { AgentDefinition } from '../definitions.js';

// 双形态解析基址：开发态是 tsx ESM，import.meta.url 可用；打包态被 esbuild
// 打成 CJS（paths.ts 里写过的约束），import.meta 在 CJS 输出里是空对象，
// 直接用会在进程启动时抛 ERR_INVALID_ARG_VALUE —— 安装包一打开就崩的元凶。
// 此时 Node 的 CJS 包装器提供 __filename（指向 dist-electron/main.cjs），
// 以它为基址 createRequire，node_modules 解析会向上走到 app.asar/node_modules。
// ESM 源码态没有 __filename，但 typeof 不抛异常；declare 只是类型层声明。
declare const __filename: string | undefined;
const require = createRequire(
  typeof __filename === 'string' ? __filename : import.meta.url,
);

/**
 * 找 SDK 自带的 codex 可执行文件（平台包里的 vendor/<triple>/bin/codex）。
 *
 * 为什么不 `require.resolve('@openai/codex-sdk')`：那个包的 `exports` 只声明了
 * `"."` 的 **import** 条件，`createRequire` 解析会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`
 * （实测 A157 第一版就红在这里）。但 `@openai/codex` 没有 exports 字段，
 * 它的 `package.json` 可以正常解析；从它所在的 `@openai` 目录扫同级平台包，
 * 与 SDK 自己的 `resolveCodexExecutable` 一样不依赖入口文件布局。
 */
function bundledBinary(): string | null {
  const override = process.env.CLAB_CODEX_SDK_BIN;
  if (override) {
    // 用户给的覆盖路径同样可能是 asar 内的：统一走 toUnpackedPath（见该函数注释）
    const p = toUnpackedPath(override);
    return fs.existsSync(p) ? p : null;
  }

  return npmCodexBinary(require) ?? resolveVendorComponentBinary('codex');
}

function npmCodexBinary(requireFrom: NodeJS.Require): string | null {
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  try {
    const codexPkgJson = requireFrom.resolve('@openai/codex/package.json');
    const parent = path.dirname(path.dirname(codexPkgJson)); // node_modules/@openai
    for (const name of fs.readdirSync(parent)) {
      if (!name.startsWith('codex-')) continue;
      const vendor = path.join(parent, name, 'vendor');
      if (!fs.existsSync(vendor)) continue;
      for (const triple of fs.readdirSync(vendor)) {
        const candidate = path.join(vendor, triple, 'bin', exe);
        // 打包态：平台包被 smartUnpack 解到 app.asar.unpacked，路径必须改写，
        // 否则 existsSync 为 true 而 spawn ENOENT（实测见 toUnpackedPath 注释）
        if (fs.existsSync(candidate)) return toUnpackedPath(candidate);
      }
    }
  } catch {
    // 打包态布局不同就往下走按需下载目录，不猜 node_modules 里的路径
  }
  return null;
}

class CodexRuntimeLookupError extends Error {
  constructor(message: string, readonly probeState: 'timeout' | 'probe-failed' = 'probe-failed') {
    super(message);
  }
}

export function createCodexBinaryResolver({
  platform = process.platform,
  findBundled = bundledBinary,
  find = findExecutable,
  run = runCapture,
} = {}) {
  let desktopBinary: string | null = null;
  let desktopLookup: Promise<string | null> | undefined;

  return async function resolve(): Promise<string | null> {
    const bundled = findBundled();
    if (bundled) return bundled;
    if (process.env.CLAB_CODEX_SDK_BIN) throw new CodexRuntimeLookupError('无法读取指定的 Codex 运行组件');
    const dirs = userAgentBinDirs();
    if (platform === 'darwin') {
      for (const root of ['/Applications', path.join(os.homedir(), 'Applications')]) {
        dirs.push(path.join(root, 'ChatGPT.app/Contents/Resources/codex-cli/bin'),
          path.join(root, 'ChatGPT.app/Contents/Resources'), path.join(root, 'Codex.app/Contents/Resources'));
      }
    }
    if (platform !== 'win32') return find('codex', dirs);
    const native = find('codex.exe', dirs);
    if (native) return native;

    // The SDK needs the native binary behind npm's Windows shim.
    const shim = find('codex', dirs);
    const entry = shim && resolveAnyLaunchTarget(shim).prefixArgs[0];
    const npmBinary = entry && path.isAbsolute(entry) ? npmCodexBinary(createRequire(entry)) : null;
    if (npmBinary) return npmBinary;

    const resourcesBinary = (root: string) => find(path.join(root, 'codex-cli/bin/codex.exe')) ?? find(path.join(root, 'codex.exe'));
    for (const root of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]) {
      if (!root || !path.isAbsolute(root)) continue;
      const desktop = resourcesBinary(path.join(root, 'Codex/resources'));
      if (desktop) return desktop;
    }

    // The Microsoft Store executable may be absent from Clab's PATH.
    if (desktopBinary && find(desktopBinary)) return desktopBinary;
    desktopLookup ??= run(resolveAnyLaunchTarget('powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation',
    ], { timeoutMs: 4000 }).then(result => {
      if (result.timedOut) throw new CodexRuntimeLookupError('查询 Microsoft Store 版 Codex 超时', 'timeout');
      if (result.code !== 0 || result.stderr.trim()) {
        throw new CodexRuntimeLookupError('无法查询 Microsoft Store 版 Codex 的安装状态');
      }
      const root = result.stdout.trim();
      if (!root) return null;

      const binary = resourcesBinary(path.join(root, 'app', 'resources'));
      if (!binary) throw new CodexRuntimeLookupError('已检测到 Microsoft Store 版 Codex，但无法定位运行组件');
      desktopBinary = binary;
      return binary;
    }).finally(() => { desktopLookup = undefined; });
    return desktopLookup;
  };
}

/** The same native executable drives the status probe, chat and quota reads. */
export const resolveCodexBinary = createCodexBinaryResolver();

type SharedCodexProvider = NonNullable<ReturnType<typeof boundProvider>>;
const providerKeyEnv = 'CLAB_CODEX_PROVIDER_API_KEY';

function sharedConfigOverrides(provider: SharedCodexProvider): string[] {
  // Replace the entire provider table so a similarly named user configuration
  // cannot add credential headers or redirect this binding elsewhere.
  return [
    'model_provider="clab_shared"',
    'model_providers.clab_shared={name="Clab", wire_api="responses", requires_openai_auth=false, env_key="'
      + providerKeyEnv + '", base_url=' + JSON.stringify(provider.baseUrl) + '}',
  ];
}

function codexChildEnv(provider: SharedCodexProvider | undefined, extra?: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (provider && ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY'].includes(key.toUpperCase())) continue;
    env[key] = value;
  }
  if (provider) env[providerKeyEnv] = provider.key;
  if (extra) Object.assign(env, extra);
  return env;
}

// Codex executes its own commands. Give it the Windows shell constraint before
// tool selection, including when a busy thread is retried with rebuilt history.
export function codexTurnPrompt(ctx: SendContext, platform = process.platform): string {
  const prompt = withAnswerLanguagePrefix(ctx.prompt, ctx.answerLanguage);
  if (platform !== 'win32' || ctx.pureMode || ctx.conversationOnly ||
      codexSandboxFor(ctx.permissionMode) === 'danger-full-access') return prompt;
  return '[Windows shell] PowerShell may run in ConstrainedLanguage. For file reads use Get-Content -LiteralPath $path -Raw. ' +
    'For exact bytes or line endings add -AsByteStream (PowerShell 6+) or -Encoding Byte (5.1). ' +
    'Avoid .NET file, encoding and BitConverter methods in this shell.\n\n' + prompt;
}

// The SDK has no ephemeral ThreadOption. Use the same JSON event protocol
// for isolated steps on providers that cannot use the regular worker.
async function* temporaryGroupEvents(binary: string | null, prompt: string, options: ThreadOptions,
  signal: AbortSignal, shared?: SharedCodexProvider, mcp?: ReturnType<typeof clabMcpServerSpec>): AsyncGenerator<ThreadEvent> {
  if (!binary) throw new Error('未找到支持临时会话的 Codex 组件。');
  const { command, prefixArgs } = resolveAnyLaunchTarget(binary);
  const config = ['approval_policy="never"', ...(shared ? sharedConfigOverrides(shared) : [])];
  if (options.modelReasoningEffort) config.push('model_reasoning_effort=' + JSON.stringify(options.modelReasoningEffort));
  if (options.webSearchMode) config.push('web_search=' + JSON.stringify(options.webSearchMode));
  if (options.networkAccessEnabled === false) config.push('sandbox_workspace_write.network_access=false');
  if (mcp) config.push(...codexMcpConfig(mcp));
  const child = spawn(command, [...prefixArgs, 'exec', '--ephemeral', '--json', '--skip-git-repo-check',
    ...(options.sandboxMode ? ['--sandbox', options.sandboxMode] : []),
    ...(options.model ? ['--model', options.model] : []),
    ...config.flatMap(value => ['-c', value]), '-'], {
    cwd: options.workingDirectory, env: codexChildEnv(shared, mcp?.secretEnv), windowsHide: true, signal,
  });
  let failure: Error | undefined;
  child.on('error', err => { failure = err; });
  child.stdin.on('error', err => { failure = err; });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  try {
    child.stdin.end(prompt);
    for await (const line of lines) if (line.trim()) yield JSON.parse(line) as ThreadEvent;
    if (!signal.aborted) throw failure ?? new Error('Codex 临时会话在回复完成前退出。');
  } finally {
    lines.close();
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

function currentCredential(): Pick<AgentStatus, 'availability' | 'message' | 'probeState' | 'statusSummary' | 'statusDetail'> {
  const shared = boundProvider('codex');
  if (shared) {
    const summary = `已绑定共享配置「${shared.name}」`;
    return { availability: 'ready', message: summary + '（未校验）', statusSummary: summary, statusDetail: '未校验' };
  }
  // The native CLI prefers ~/.codex/auth.json over an ambient OPENAI_API_KEY;
  // report the credential it will actually use instead of the stale env key.
  const native = inspectCodexCredentials();
  if (native.state === 'present' || native.state === 'expired-refreshable') {
    return resolveCodexCredential(native);
  }
  if (process.env.OPENAI_API_KEY) {
    return { availability: 'ready', message: '已通过环境变量配置凭据（未校验）', statusSummary: '已通过环境变量配置凭据', statusDetail: '未校验' };
  }
  return resolveCodexCredential(native);
}

/**
 * 凭据检测结论 → 名册状态。
 *
 * 三条口径写死在这里，供 probe 与「用前校验」共用：
 *   - 过期但有 refresh_token：**仍是可用**，文案写「首次使用会尝试刷新」；
 *   - 过期且没有 refresh_token：`needs-auth`，文案写「需要重新登录」；
 *   - 文件在但读不懂：不假装已登录，也不直接判未登录 —— 让用户重新登录一次。
 */
export function resolveCodexCredential(
  verdict: CredentialVerdict
): Pick<AgentStatus, 'availability' | 'message' | 'probeState'> {
  switch (verdict.state) {
    case 'absent':
      return {
        availability: 'needs-auth',
        message: `未检测到 OpenAI 登录凭据。怎么恢复：${recoveryHintFor('codex')}`,
      };
    case 'unreadable':
      return {
        availability: 'needs-auth',
        message: `OpenAI 凭据文件无法解析（${verdict.reason}），请重新登录。怎么恢复：${recoveryHintFor('codex')}`,
        probeState: 'credential-invalid',
      };
    case 'expired-needs-login':
      return {
        availability: 'needs-auth',
        message: `OpenAI 登录态已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}），且没有可用的刷新令牌，需要重新登录。怎么恢复：${recoveryHintFor('codex')}`,
        probeState: 'credential-invalid',
      };
    case 'expired-refreshable':
      return {
        // 硬要求：有 refresh_token 就不判不可用，宁可显示「过期待刷新」
        availability: 'ready',
        message: `已检测到 OpenAI 登录态，但已过期（${formatLocalMinute(
          new Date(verdict.expiresAt).toISOString()
        )}）；首次使用会尝试刷新（未校验）`,
      };
    case 'present':
      return {
        availability: 'ready',
        message: verdict.expiresAt
          ? `已检测到 OpenAI 凭据（未校验，有效期至 ${formatLocalMinute(
              new Date(verdict.expiresAt).toISOString()
            )}）`
          : '已检测到 OpenAI 凭据（未校验）',
      };
  }
}

// exec has no fork API. Only a confirmed initialization failure before
// the first event can be replaced; the replacement itself is never retried.
export async function* codexExecEvents(ctx: SendContext, signal: AbortSignal,
  open: (ctx: SendContext) => Promise<AsyncIterable<ThreadEvent>>, busy: boolean,
  notify: () => void): AsyncGenerator<ThreadEvent> {
  if (!busy) {
    let received = false;
    try {
      for await (const event of await open(ctx)) {
        received = true;
        yield event;
      }
      return;
    } catch (error) {
      if (received || !ctx.resumeToken || !codexWriterConflict(error, ctx.resumeToken, 'exec')) throw error;
    }
  }
  signal.throwIfAborted();
  if (ctx.codexSync?.link || ctx.codexSync?.legacyFirst?.()) throw new Error(branchBusy);
  if (ctx.requireNativeResume || ctx.localThread || !(ctx.groupMember || ctx.directSession)) {
    throw new Error('原 Codex 会话正在其他进程中使用。已保留原会话，请在该进程释放会话后重试。');
  }
  const recovered = withoutNativeSession(ctx);
  let announced = false;
  for await (const event of await open(recovered)) {
    yield event;
    if (!announced && event.type === 'thread.started') { announced = true; notify(); }
  }
}

export class CodexSdkAdapter implements AgentProvider {
  private readonly workers = new CodexWorkerPool();
  readonly descriptor: AgentDescriptor;
  private status: AgentStatus | null = null;
  private active = new Map<string, { abort: () => void }>();

  constructor(def: AgentDefinition, private readonly locateBinary = resolveCodexBinary) {
    this.descriptor = def.descriptor;
  }

  prewarm(ctx: SendContext): void {
    if (!ctx.chatKind || process.env.CLAB_CODEX_WORKERS === '0' || boundProvider('codex')) return;
    void this.locateBinary().then(binary => {
      if (binary) this.workers.prewarm(binary, ctx);
    }).catch(() => { /* Optional warmup must not block opening the session. */ });
  }

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();
    let binary: string | null;
    try {
      binary = await this.locateBinary();
    } catch (err) {
      if (!(err instanceof CodexRuntimeLookupError)) throw err;
      this.status = {
        availability: 'unknown',
        installed: false,
        message: err.message,
        probeState: err.probeState,
        probedAt: now,
      };
      return this.status;
    }
    if (!binary) {
      this.status = {
        availability: 'not-installed',
        installed: false,
        message: '运行组件未下载（约 479MB）。在 Agent 详情里下载后即可使用',
        probedAt: now,
      };
      return this.status;
    }
    this.status = {
      ...currentCredential(),
      installed: true,
      binaryPath: binary,
      probedAt: now,
    };
    return this.status;
  }

  /**
   * 用前校验：只读凭据文件，不发任何网络请求。
   *
   * 由注册表在「本会话第一次发消息」时调一次；过期且有 refresh_token 时
   * 只更新文案，不撤回可用状态。
   */
  refreshCredential(): AgentStatus | null {
    if (!this.status?.installed) return null;
    const now = new Date().toISOString();
    const resolved = currentCredential();
    const next: AgentStatus = {
      ...this.status,
      availability: resolved.availability,
      message: resolved.message,
      statusSummary: resolved.statusSummary,
      statusDetail: resolved.statusDetail,
      probedAt: now,
    };
    if (resolved.probeState) next.probeState = resolved.probeState;
    else delete next.probeState;
    if (!resolved.statusSummary) {
      delete next.statusSummary;
      delete next.statusDetail;
    }
    // 绿点回来了就顺手清掉上一次的失败原因；仍失败则保留并补建议
    if (resolved.availability === 'ready') delete next.lastError;
    this.status = next;
    return next;
  }

  // Personal reviews pin the native Codex account and do not use service fallback.
  async *sendIsolatedReview(ctx: SendContext, shared?: SharedCodexProvider): AsyncIterable<AgentEvent> {
    const binary = await this.locateBinary();
    if (!binary || !ctx.model || (!shared && !/^(?:gpt-|o[134](?:-|$))/.test(ctx.model))) {
      yield { type: 'error', message: '独立审阅需要支持临时会话的 Codex，以及已绑定的 Responses 模型或可识别的 OpenAI 模型。' };
      return;
    }
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-isolated-review-'));
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.active.set(ctx.sessionId, { abort });
    const unlink = linkAbort(ctx.signal, abort);
    const started = Date.now();
    try {
      if (controller.signal.aborted) return;
      const result = await runCapture(resolveAnyLaunchTarget(binary), [
        'exec', '--json', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '-s', 'read-only',
        '-c', 'approval_policy="never"', '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
        ...(shared ? sharedConfigOverrides(shared).flatMap(value => ['-c', value]) : ['-c', 'model_provider="openai"']),
        '-c', 'mcp_servers={}', '-m', ctx.model, '-c', 'model_reasoning_effort="low"',
        '--disable', 'shell_tool', '--disable', 'view_image', '--disable', 'image_generation',
        '--disable', 'apps', '--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'memories',
        '--disable', 'skill_search', '--disable', 'tool_suggest', '-',
      ], { cwd, input: ctx.prompt, timeoutMs: MODEL_IDLE_TIMEOUT_MS, signal: controller.signal,
        env: shared ? { OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined, OPENAI_BASE_URL: undefined, [providerKeyEnv]: shared.key }
          : { OPENAI_BASE_URL: undefined } });
      if (controller.signal.aborted) return;
      if (result.code !== 0) {
        let detail = '';
        for (const line of result.stdout.split(/\r?\n/)) {
          try {
            const event = JSON.parse(line) as ThreadEvent;
            if (event.type === 'turn.failed') detail = event.error.message;
            else if (event.type === 'error') detail = event.message;
          } catch { /* Other diagnostics may be plain text. */ }
        }
        if (shared && detail) detail = detail.replaceAll(shared.key, '[redacted]');
        yield { type: 'error', message: result.timedOut ? 'Codex 独立审阅超时。' : detail || 'Codex 独立审阅未完成，请检查连接和运行组件。' };
        return;
      }
      const events = result.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as ThreadEvent);
      const items = events.flatMap(event => event.type === 'item.completed' ? [event.item] : []);
      if (items.some(item => item.type !== 'agent_message' && item.type !== 'reasoning' && item.type !== 'error')) {
        yield { type: 'error', message: 'Codex 返回了工具活动，无法确认本路隔离审阅。' };
        return;
      }
      const reply = items.filter(item => item.type === 'agent_message').at(-1)?.text;
      if (!reply?.trim()) {
        yield { type: 'error', message: 'Codex 没有返回审阅正文。' };
        return;
      }
      yield { type: 'init', sessionId: ctx.sessionId, model: ctx.model, source: 'native' };
      yield { type: 'text', content: reply };
      const completed = events.find(event => event.type === 'turn.completed');
      const u = completed?.type === 'turn.completed' ? completed.usage : undefined;
      yield { type: 'done', durationMs: Date.now() - started, ...(u && {
        tokens: u.input_tokens + u.output_tokens, outputTokens: u.output_tokens,
        tokenBreakdown: { input: u.input_tokens, generated: u.output_tokens, cachedInput: u.cached_input_tokens },
      }) };
    } finally {
      unlink();
      this.active.delete(ctx.sessionId);
      try { fs.rmdirSync(cwd); } catch { /* Some CLI versions create local state. */ }
    }
  }

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    const shared = providerForTurn('codex', ctx.sharedProviderFallbackId, ctx.model);
    if (shared) ctx = { ...ctx, model: shared.model };
    yield { type: 'init', sessionId: ctx.sessionId, source: 'native', receipt: shared
      ? { source: 'shared', providerName: shared.name, providerHost: new URL(shared.baseUrl).host, requestedModel: shared.model }
      : { source: 'agent', requestedModel: ctx.model } };
    if (shared && ctx.promptSuggestion) ctx.promptSuggestion.shared = shared;
    // Never resume a failed thread for prediction. The isolated command uses
    // OpenAI, so only use it when this same route has been verified.
    const attachRecovery = () => {
      const source = ctx.promptSuggestion;
      if (shared || !source) return;
      const model = ctx.model;
      source.recoverySample = async (signal, user, answer, discussion) => {
        const prompt = predictionPrompt(user, answer, discussion);
        let text = '';
        for await (const event of this.sendIsolatedReview({ sessionId: randomUUID(), model, prompt, signal, isolatedReview: true })) {
          if (event.type === 'text') text += event.content;
          if (event.type === 'done') return { text, usage: event };
        }
        throw new Error('Codex prediction unavailable');
      };
      if (ctx.isolatedReview && source.summarizer) source.sample = source.recoverySample;
    };
    if (ctx.isolatedReview) {
      attachRecovery();
      yield* this.sendIsolatedReview(ctx, shared);
      return;
    }
    const queue = new AsyncQueue<AgentEvent>();
    const sessionId = ctx.sessionId;
    let aborted = false;
    const controller = new AbortController();

    const abort = () => {
      aborted = true;
      controller.abort();
      queue.close();
    };
    this.active.set(sessionId, { abort });
    const unlinkAbort = linkAbort(ctx.signal, abort);

    const started = Date.now();
    // P5 修1：done 是否已随 turn.completed 推送（防双推）
    let doneSent = false;
    // The SDK throws "Codex Exec exited with code 1: <stderr>" after a
    // turn.failed event already carried the real reason (quota, auth, ...).
    let reportedError: string | undefined;
    let exitError: string | undefined;
    // 每轮新建映射器：累积文本的游标不能跨会话串味
    const mapper = createCodexLineageMapper('Codex');
    const images = new CodexImages();
    let threadId: string | undefined;
    const emitNativeReceipt = () => {
      if (!threadId) return;
      const metadata = readCodexTurnMetadata(threadId, started, !shared && !ctx.resumeToken);
      if (!metadata) return;
      const { providerName, ...receipt } = metadata.receipt;
      if (providerName === 'OpenAI') attachRecovery();
      queue.push({ type: 'init', sessionId, receipt: shared ? receipt : { ...receipt, providerName } });
      return metadata;
    };

    void (async () => {
      try {
        const binary = await this.locateBinary();
        const clabSpec = ctx.clabTools && !ctx.conversationOnly ? clabMcpServerSpec(ctx.sessionId) : undefined;
        const prompt = codexTurnPrompt(ctx);
        const complete = (total: number, turnId?: string, breakdown?: { input: number; generated: number; cachedInput?: number },
          meter?: CallMeter) => {
          doneSent = true;
          const native = emitNativeReceipt();
          if (ctx.promptSuggestion) {
            const thread = threadId;
            const turn = native?.turnId ?? turnId;
            if (shared) ctx.promptSuggestion.shared = shared;
            else if (!turnId && binary && thread && turn && (ctx.chatKind !== 'group' || ctx.groupMember || ctx.resumeToken)) {
              const cwd = ctx.cwd || process.cwd();
              ctx.promptSuggestion.sample = (...args) => sampleCodex(binary, cwd, thread, turn, ...args);
            }
          }
          const tokens = native?.tokens ?? total;
          queue.push({ type: 'done', durationMs: Date.now() - started,
            ...(tokens > 0 ? { tokens } : {}),
            outputTokens: native?.text?.tokens, textSpanMs: native?.text?.durationMs,
            meter: meter ?? native?.meter, tokenBreakdown: native?.tokenBreakdown ?? breakdown });
        };
        let writerBusy = false;
        // Scoped assistant tools use a fresh app-server so the active turn can receive steering.
        if (ctx.chatKind && binary && !shared && (!clabSpec || ctx.chatKind === 'direct') && !ctx.pureMode && !ctx.conversationOnly &&
            !ctx.liveWebSearch && !ctx.requireNativeResume && process.env.CLAB_CODEX_WORKERS !== '0') {
          const completed = await this.workers.run(binary, ctx, prompt, controller.signal, event => {
            if (event.type === 'init') threadId = event.resumeToken ?? undefined;
            queue.push(event);
          }, clabSpec);
          if (completed === 'writer-busy') writerBusy = true;
          else if (completed) {
            const u = completed.usage;
            complete(u ? u.inputTokens + u.outputTokens : 0, completed.turnId,
              u && { input: u.inputTokens, generated: u.outputTokens, cachedInput: u.cachedInputTokens }, completed.meter);
            return;
          }
        }
        // A generic transport failure cannot authorize changing the thread.
        if (!writerBusy && ctx.groupMember?.restoreDefault && ctx.resumeToken) {
          throw new Error('无法确认 Codex 默认模型，已保留原会话。请指定模型后再试。');
        }
        controller.signal.throwIfAborted();
        const { Codex } = await loadSdk();
        const codexEnv = shared || clabSpec ? codexChildEnv(shared, clabSpec?.secretEnv) : undefined;
        const codex = new Codex({
          ...(binary ? { codexPathOverride: binary } : {}),
          ...(codexEnv ? { env: codexEnv } : {}),
          ...(shared ? { configOverrides: sharedConfigOverrides(shared) } : {}),
          ...(clabSpec
            ? {
                // 敏感值在 Codex 子进程环境里，这里只写变量名，避免令牌进命令行
                config: {
                  mcp_servers: {
                    clab: {
                      command: clabSpec.command,
                      args: clabSpec.args,
                      env: clabSpec.env,
                      env_vars: Object.keys(clabSpec.secretEnv),
                    },
                  },
                },
              }
            : {}),
        });
        // The SDK places --sandbox on exec before the resume subcommand.
        // Omitting it on resume may restore a more permissive machine default.
        // The unattended runtime cannot ask before writes. Never inherit a
        // machine-wide full-access setting for a managed default-mode turn.
        const sandboxMode = codexSandboxFor(ctx.permissionMode) ?? (ctx.noProviderFallback ? 'read-only' : null);
        const threadOptions: ThreadOptions = {
          workingDirectory: ctx.cwd || process.cwd(),
          // headless 没人能应答审批；沙箱才是真正的约束
          approvalPolicy: 'never',
          skipGitRepoCheck: true,
          ...(ctx.conversationOnly
            ? { webSearchMode: 'disabled' as const, networkAccessEnabled: false }
            : ctx.liveWebSearch ? { webSearchMode: 'live' as const } : {}),
          ...(ctx.model ? { model: ctx.model } : {}),
          ...(ctx.reasoningEffort
            ? { modelReasoningEffort: ctx.reasoningEffort as ThreadOptions['modelReasoningEffort'] }
            : {}),
          ...(sandboxMode ? { sandboxMode } : {}),
        };

        let events: AsyncIterable<ThreadEvent>;
        if (ctx.chatKind === 'group' && !ctx.groupMember && !ctx.resumeToken) {
          events = temporaryGroupEvents(binary, prompt, threadOptions, controller.signal, shared, clabSpec);
        } else {
          events = codexExecEvents(ctx, controller.signal, async ctx => {
            const thread = ctx.resumeToken
              ? codex.resumeThread(ctx.resumeToken, threadOptions)
              : codex.startThread(threadOptions);
            const input = codexTurnPrompt(ctx);
            return (await thread.runStreamed(input, { signal: controller.signal })).events;
          }, writerBusy, () => queue.push({ type: 'note', level: 'info', text: codexBusyNote }));
        }

        for await (const event of events) {
          if (aborted) break;
          if (event.type === 'thread.started') {
            threadId = event.thread_id;
            queue.push({
              type: 'init',
              sessionId: ctx.sessionId,
              model: ctx.model,
              resumeToken: event.thread_id,
              source: 'native',
            });
            continue;
          }
          /**
           * Codex 的 ThreadEvent 没有 token 级正文增量：`turn.started` 之后
           * 要等到整段 `item.completed` 才有正文（实测首正文 22.5 秒）。
           *
           * 这段时间**不推任何占位文案**（2026-11-15）：界面已有「正在处理」
           * 的运行态，再补一条「此通道不流式输出」的灰色胶囊，只是把等待
           * 解释了一遍，既占版面又像故障提示。等待由组件自身的运行态表达。
           */
          if (event.type === 'turn.started') {
            continue;
          }
          if (event.type === 'turn.completed') {
            const u = event.usage;
            await images.deliver(event => queue.push(event));
            // P5 修1：turn.completed = 语义整轮结束（usage 已在手）——done
            // **在这里推**，不等事件流排干。实测网关拖着不关流时，正文已
            // 显示、计时还在虚跑 10 秒+。turn 之后的事件（如果有）丢弃。
            complete(Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0), undefined,
              { input: u.input_tokens, generated: u.output_tokens, cachedInput: u.cached_input_tokens });
            break;
          }
          // 未知事件走原生旁路，保证「不折损」
          if (shared && (event.type === 'error' || event.type === 'turn.failed')) {
            const error = event.type === 'turn.failed' ? event.error : event;
            const message = error.message.replaceAll(shared.key, '[redacted]');
            if (message !== reportedError) {
              reportedError = message;
              queue.push({ type: 'error', message });
            }
            continue;
          }
          if (event.type === 'item.completed') images.collect(event.item);
          const mapped = mapper(event as unknown);
          if (Array.isArray(mapped)) {
            for (const ev of mapped) {
              if (ev.type === 'error') {
                if (ev.message === reportedError) continue;
                reportedError = ev.message;
              }
              queue.push(ev);
            }
          } else if (mapped) {
            if (mapped.type === 'error') {
              if (mapped.message === reportedError) continue;
              reportedError = mapped.message;
            }
            queue.push(mapped);
          } else if (
            event.type !== 'item.started' &&
            event.type !== 'item.updated' &&
            event.type !== 'item.completed'
          ) {
            queue.push({
              type: 'raw',
              channel: `sdk:${String((event as ThreadEvent).type)}`,
              payload: event,
            });
          }
        }

      } catch (err) {
        if (!aborted && !reportedError) {
          const message = (err as Error)?.message || String(err);
          exitError = shared ? message.replaceAll(shared.key, '[redacted]') : message;
        }
      } finally {
        // P5 修1：done 已在 turn.completed 语义结束时推过（doneSent），
        // 这里只为「流异常结束且没到过 turn.completed」的路径兜底。
        if (!aborted && !doneSent) {
          const native = emitNativeReceipt();
          if (!reportedError && native?.failure) queue.push({ type: 'error', ...native.failure });
          else if (exitError) queue.push({ type: 'error', message: exitError });
          queue.push({ type: 'done', durationMs: Date.now() - started });
        }
        queue.close();
      }
    })();

    try {
      for await (const ev of queue) yield ev;
    } catch (err) {
      yield { type: 'error', message: (err as Error).message || String(err) };
    } finally {
      unlinkAbort();
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId);
    }
  }

  abort(sessionId: string): void {
    this.active.get(sessionId)?.abort();
    this.active.delete(sessionId);
  }

  dispose(): void {
    this.workers.dispose();
    for (const entry of this.active.values()) entry.abort();
    this.active.clear();
  }
}

export { bundledBinary };
