/**
 * HTTP 适配器：把「只有 HTTP API、没有 CLI」的模型接进来。
 *
 * ## 它解决什么问题
 *
 * 豆包、Kimi 这类 Agent 没有无头 CLI，但都有官方 HTTP API。没有这个适配器，
 * 它们只能待在 mock 里显示「本机未安装」—— 而实际情况是**装也没用**，
 * 因为它们从来不发布 CLI。这条路径填的是那个空。
 *
 * ## 三个必须说清的边界
 *
 * 1. **没有工具调用循环**。这是纯 chat completion，不实现 function calling。
 *    所以走这条路的 Agent 只能标 `chat` / `write` 能力，**不能**标 `code` /
 *    `tools` —— 标了就是谎称能读写文件、能跑命令。
 *    知识库结果由宿主按本轮用户请求提供；
 *    prompt 里也不得宣称「你可以调用 kb.search」，模型调不到的承诺
 *    只会让它编造检索结果。
 *
 * 2. **人设完全由我们给**。`systemPrompt` 由调用方传入（或留空即模型的
 *    公共助手人格）。这与 CLI 类「用人家原生人格」是两条路，UI 上必须
 *    区分开：这类 Agent 叫「模型直连」而不是「Agent」。
 *
 * 3. **上下文由上层装配**。这类接口没有 resume token，每次调用本来都是
 *    独立的一问一答。A208 起由服务端从 chat.db 取已完成的回合、按 token
 *    预算装配后经 `ctx.history` 传进来。适配器合并系统提示后复核剩余
 *    空间，必要时沿用同一规则缩减历史，再翻译成各家的 messages / contents。
 *
 * ## 为什么不用 fetch
 *
 * Node 内置 fetch（undici）**不读** HTTP_PROXY / HTTPS_PROXY 环境变量，
 * 必须显式配 EnvHttpProxyAgent。而这个项目的探测链路（probe.ts）是走代理的，
 * 若调用链路直连，就会出现「探测说通、真调用不通」的反常偏差
 * （agent Reminders 里明确记着这个坑）。所以这里用 node:https 手写，
 * 有代理就自己建 CONNECT 隧道，保证探测与调用走**同一条路**。
 */

import { httpEffortFields } from '../../../shared/model-effort.js';
import { ACTIVE_TURN_HARD_CAP_MS, MODEL_IDLE_TIMEOUT_MS } from '../../../shared/timing.js';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { AsyncQueue } from '../channel.js';
import type { AgentDefinition, HttpSpec } from '../definitions.js';
import { chatUrlOf } from '../../../shared/providerUrl.js';
import { usageValue } from '../../../shared/turn-usage.js';
import { openAiTextPrice } from '../../openai-token-price.js';
import type { CallMeter, WindowReading } from '../../../shared/chat-meter.js';
import { withMemoryContext } from '../../memory.js';
import { withAnswerLanguage } from '../../answer-language.js';
import { withExtensionsContext } from '../../extensions/inject.js';
import { historyBudget, httpWindow } from '../../context-budget.js';
import { HISTORY_TOKEN_BUDGET } from '../../history.js';
import { packContext } from '../../context-policy.js';
import { estimateTokens } from '../../context-tokens.js';
import { getRawCredentialKey } from '../../agent-credentials.js';
import { sharedProviderById } from '../../shared-providers.js';
import { activeModels } from '../../../shared/shared-providers.js';
import { contactEndpoint } from '../../../shared/provider-endpoints.js';
import { checkHostReachable } from '../probe.js';
import { appendFailureAdvice, recoveryHintFor } from '../recovery.js';
import type {
  AgentEvent,
  AgentProvider,
  AgentStatus,
  AgentDescriptor,
  SendContext,
} from '../types.js';

/** 取协议；url 畸形时返回空串而不是抛异常（探测不能因为配置写错而崩） */
function safeProtocol(url: string): string {
  try {
    return new URL(url).protocol;
  } catch {
    return '';
  }
}

/**
 * 读环境代理，规则与 probe.ts 的 proxyUrl 完全一致（否则两条链路会分叉）。
 *
 * 导出给 providerTest.ts：厂商连通性测试必须和真实调用走**同一条路**，
 * 否则又会出现「测试说通、对话不通」那个老坑。
 */
export function proxyUrl(): URL | null {
  const raw =
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.HTTP_PROXY;
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * 经代理建立到目标的 TLS 连接（CONNECT 隧道 + TLS 握手）。
 *
 * 复用 probe.ts `reachViaProxy` 的相同做法：先 CONNECT 拿裸 socket，
 * 再在上面包 TLS。返回可直接交给 https.request 的 TLSSocket。
 */
export function tunneledTls(
  proxy: URL,
  host: string,
  port: number,
  timeoutMs: number
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { Host: `${host}:${port}` },
      timeout: timeoutMs,
    });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理服务器拒绝连接（${res.statusCode}）`));
        return;
      }
      const tlsSock = tls.connect({ socket, servername: host });
      tlsSock.once('secureConnect', () => resolve(tlsSock));
      tlsSock.once('error', reject);
    });
    req.once('timeout', () => {
      req.destroy();
      reject(new Error('代理连接超时'));
    });
    req.once('error', reject);
    req.end();
  });
}

/** SSE 事件处理器：吃进一段已解码的 data 载荷， yield 出统一事件 */
type SseHandler = (payload: unknown, emit: (ev: AgentEvent) => void) => void;

/** 把 OpenAI 风格的 choices[].delta.content 抽出来 */
function openaiSse(payload: unknown, emit: (ev: AgentEvent) => void): void {
  const o = payload as {
    choices?: Array<{ delta?: { content?: string | null }; finish_reason?: string | null }>;
    error?: { message?: string };
  };
  if (o.error) {
    emit({ type: 'error', message: o.error.message || '模型返回错误' });
    return;
  }
  const content = o.choices?.[0]?.delta?.content;
  if (typeof content === 'string' && content) emit({ type: 'text', content });
}

/** Anthropic 的 event/data 两行式：只顺着 data 行解析，type 字段在 data 里 */
function anthropicSse(payload: unknown, emit: (ev: AgentEvent) => void): void {
  const o = payload as {
    type?: string;
    delta?: { type?: string; text?: string };
    usage?: { output_tokens?: number };
    error?: { message?: string };
  };
  if (o.type === 'error') {
    emit({ type: 'error', message: o.error?.message || '模型返回错误' });
    return;
  }
  if (o.type === 'content_block_delta' && o.delta?.type === 'text_delta' && o.delta.text) {
    emit({ type: 'text', content: o.delta.text });
  }
}

/** Gemini：candidates[].content.parts[].text；出错时顶层是 error */
function geminiSse(payload: unknown, emit: (ev: AgentEvent) => void): void {
  const o = payload as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    error?: { message?: string; status?: string };
  };
  if (o.error) {
    emit({ type: 'error', message: o.error.message || o.error.status || '模型返回错误' });
    return;
  }
  const text = (o.candidates?.[0]?.content?.parts ?? [])
    .map(p => p.text)
    .filter((t): t is string => typeof t === 'string' && t.length > 0)
    .join('');
  if (text) emit({ type: 'text', content: text });
}

/**
 * 从**非流式**响应体里抽出正文。
 *
 * 为什么需要：有的兼容网关（自建中转、部分 Ollama / vLLM 版本）收到
 * `stream:true` 仍返回一整段 `application/json`。原来只按 SSE 行解析，
 * 结果是一段合法回复被静默吞掉 —— 界面上表现为「调用成功但没有任何输出」，
 * 比报错更难查。这里对三种方言各取一次完整回复。
 */
export function extractWholeText(payload: unknown, dialect: HttpSpec['dialect']): string {
  const o = payload as {
    choices?: Array<{ message?: { content?: string | null } }>;
    content?: Array<{ type?: string; text?: string }>;
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    error?: { message?: string };
  };
  if (o?.error?.message) throw new Error(o.error.message);
  if (dialect === 'openai') {
    const c = o.choices?.[0]?.message?.content;
    return typeof c === 'string' ? c : '';
  }
  if (dialect === 'anthropic') {
    return (o.content ?? [])
      .filter(b => b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text!)
      .join('');
  }
  return (o.candidates?.[0]?.content?.parts ?? [])
    .map(p => p.text)
    .filter((t): t is string => typeof t === 'string')
    .join('');
}

function emitReviewReply(emit: (event: AgentEvent) => void) {
  // Some compatible gateways put reasoning in the text channel, across arbitrary SSE boundaries.
  const openingTag = '<think>';
  const closingTag = '</think>';
  let reading: 'start' | 'reasoning' | 'reply' = 'start';
  let buffer = '';
  return (event: AgentEvent) => {
    if (event.type !== 'text' || reading === 'reply') {
      emit(event);
      return;
    }
    buffer += event.content;
    if (reading === 'start') {
      const start = buffer.trimStart();
      if (start.length < openingTag.length && openingTag.startsWith(start)) return;
      if (start.startsWith(openingTag)) {
        buffer = start.slice(openingTag.length);
        reading = 'reasoning';
      }
    }
    if (reading === 'reasoning') {
      const end = buffer.indexOf(closingTag);
      if (end < 0) {
        buffer = buffer.slice(1 - closingTag.length);
        return;
      }
      buffer = buffer.slice(end + closingTag.length);
    }
    reading = 'reply';
    if (buffer) emit({ ...event, content: buffer });
    buffer = '';
  };
}

export class HttpAdapter implements AgentProvider {
  readonly descriptor: AgentDescriptor;

  private readonly def: AgentDefinition;
  private readonly spec: HttpSpec;
  private status: AgentStatus | null = null;
  /** 中止在途请求，同时取消等待中的重试。 */
  private running = new Map<string, AbortController>();

  constructor(def: AgentDefinition) {
    if (!def.http) throw new Error(`HttpAdapter 需要 http 规格: ${def.descriptor.id}`);
    this.def = def;
    this.descriptor = def.descriptor;
    this.spec = def.http;
  }

  contextWindow(model?: string) {
    const key = this.credential()?.key;
    return key ? httpWindow(this.spec.baseUrl ?? this.spec.url, key, model ?? this.spec.defaultModel ?? '') : undefined;
  }

  hasLocalCredential(): boolean {
    return !!this.credential();
  }

  private credential() {
    if (this.spec.sharedProviderId) {
      const p = sharedProviderById(this.spec.sharedProviderId);
      const target = p?.contactModels && contactEndpoint(p);
      if (!p || !target || target.baseUrl !== this.spec.baseUrl || target.dialect !== this.spec.dialect ||
          target.authType !== this.spec.authType) return null;
      return { key: p.key, source: '模型服务 ' + p.name, enabledModels: activeModels(p) };
    }
    if (this.def.credential?.injectEnv === false) {
      const saved = getRawCredentialKey(this.descriptor.id);
      if (saved) return { key: saved, source: 'Clab 保存的密钥' };
    }
    for (const name of this.def.authEnvs ?? []) {
      const key = process.env[name]?.trim();
      if (key) return { key, source: `环境变量 ${name}` };
    }
    return null;
  }

  // ============= 探测 =============

  async probe(): Promise<AgentStatus> {
    const now = new Date().toISOString();

    if (this.def.unsupportedReason) {
      this.status = {
        availability: 'unsupported',
        installed: false,
        message: this.def.unsupportedReason,
        probedAt: now,
      };
      return this.status;
    }

    // 密钥只从环境变量取。不落盘、不进 db —— 一个要用户到处粘贴的密钥
    // 一旦写进本地数据库，泄露面就从「环境变量」扩大到「整个应用数据」。
    //
    // A30：设置页填的 Key 由 server/agent-credentials.ts 注入 process.env，
    // 所以这里读到的仍然是「环境变量」—— 适配器不需要知道它从哪来。
    const credential = this.credential();
    if (!credential) {
      const how = this.def.credential
        ? `请在「设置 → Agent 账号」填入 ${this.def.credential.keyEnv.join(' 或 ')}（也支持环境变量）`
        : `请设置环境变量 ${this.def.authEnvs?.join(' 或 ') ?? '(未声明)'}，然后重启应用`;
      this.status = {
        availability: 'needs-auth',
        installed: false,
        message: `未配置 API 密钥：${how}。怎么恢复：${recoveryHintFor(this.descriptor.id)}`,
        statusSummary: '未配置 API 密钥',
        statusDetail: how,
        probedAt: now,
      };
      return this.status;
    }

    // 后端可达性。**只对 https 目标做**，且必须是 send 真正会走的那条链路：
    // send 里「有代理」只在 `protocol === 'https:'` 时才建隧道（http 走直连），
    // 所以对 http 目标做带代理的可达性检查，就会出现代理不可用时
    // 「探测说不通、调用却通」的反常偏差 —— 这正是 probe.ts 明令避免的。
    // 顺带也避开了「代理 CONNECT 到 127.0.0.1」这种没有意义的检查。
    const protocol = safeProtocol(this.spec.url);
    const host = this.spec.host;
    if (host && protocol === 'https:') {
      const ok = await checkHostReachable(host);
      if (!ok) {
        this.status = {
          availability: 'unreachable',
          installed: true,
          message: `后端网络不可达：${host}（本机与代理均连不上）。该模型无法调用，请检查网络或代理设置。`,
          statusSummary: `后端网络不可达：${host}`,
          statusDetail: '本机与代理均连不上；请检查网络或代理设置',
          probedAt: now,
        };
        return this.status;
      }
    }

    this.status = {
      availability: 'ready',
      installed: true,
      // 只确认「环境变量里有 Key」+ 后端 TCP 可达；没有发过一次带 Key 的请求，
      // 所以不能说「已登录/就绪」，只能说「已检测到凭据（未校验）」。
      message: `已检测到凭据（未校验）：${credential.source}`,
      statusSummary: '已检测到凭据',
      statusDetail: `未校验；来源：${credential.source}`,
      probedAt: now,
    };
    return this.status;
  }

  // ============= 调用 =============

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    if (!this.status) await this.probe();

    const credential = this.credential();
    if (!credential) {
      yield { type: 'error', message: this.status?.message || '未配置 API 密钥' };
      return;
    }
    const { key } = credential;

    // 本次请求用的模型。Gemini 的模型名在路径里，所以模型必须在拼 URL 之前定下来。
    // 也必须先于 init 事件声明：init 要把本轮实际使用的模型报给前端。
    const model = ctx.model ?? this.spec.defaultModel ?? '';
    if (credential.enabledModels && !model) {
      yield { type: 'error', message: '请先在输入框下方选择对话模型。' };
      return;
    }
    if (credential.enabledModels && !credential.enabledModels.includes(model)) {
      yield { type: 'error', message: '此模型已停用或移除，请重新选择模型。' };
      return;
    }
    if (!model && (this.descriptor.id === 'doubao' || this.descriptor.id === 'kimicode')) {
      yield { type: 'error', message: '请先在输入框下方选择对话模型。若列表为空，请检查 API 密钥后刷新模型。' };
      return;
    }
    if (ctx.promptSuggestion && model) {
      ctx.promptSuggestion.http = { key, model, dialect: this.spec.dialect, authType: this.spec.authType,
        url: this.spec.baseUrl ? chatUrlOf(this.spec.baseUrl, this.spec.dialect, model) : this.spec.url };
    }

    yield { type: 'init', sessionId: ctx.sessionId, model: ctx.isolatedReview ? undefined : model || undefined, source: 'native' };

    const queue = new AsyncQueue<AgentEvent>();
    const started = Date.now();
    const timeoutMs = this.spec.timeoutMs ?? ACTIVE_TURN_HARD_CAP_MS;
    const idleMs = this.spec.idleTimeoutMs ?? MODEL_IDLE_TIMEOUT_MS;
    /**
     * 请求地址。有 `baseUrl` 就按**当前模型**重拼（自建厂商切换模型时，
     * 模型名可能同时出现在路径里）；否则用定义里那条固定地址（内置条目）。
     */
    const requestUrl = this.spec.baseUrl
      ? chatUrlOf(this.spec.baseUrl, this.spec.dialect, model, true)
      : this.spec.url;

    const emit = (ev: AgentEvent) => queue.push(ev);
    const emitReply = ctx.isolatedReview ? emitReviewReply(emit) : emit;
    let observedModel: string | undefined;
    let tier: string | undefined;
    let capacity: number | undefined;
    let parts: WindowReading['parts'];
    let trimmed = false;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let totalTokens: number | null = null;
    let cachedInputTokens: number | null = null;
    let cacheCreationTokens: number | null = null;
    let generatedTokens: number | null = null;
    let reasoning = false;
    let lastThinkingAt: number | undefined;
    const observeResponse = (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      type Usage = { input_tokens?: number; output_tokens?: number; total_tokens?: number; completion_tokens?: number;
        prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
      const response = payload as { model?: unknown; modelVersion?: unknown; usage?: Usage; message?: { model?: unknown; usage?: Usage };
        usageMetadata?: { totalTokenCount?: number; candidatesTokenCount?: number; promptTokenCount?: number;
          cachedContentTokenCount?: number }; delta?: { type?: string } };
      if ('service_tier' in response && typeof response.service_tier === 'string') tier = response.service_tier;
      const value = response.model ?? response.message?.model ?? response.modelVersion;
      if (typeof value === 'string' && value && value !== observedModel) {
        observedModel = value;
        emit({ type: 'init', sessionId: ctx.sessionId, ...(ctx.isolatedReview && { model: value }), source: 'native',
          receipt: { reportedModel: value } });
      }
      const usage = response.usage ?? response.message?.usage;
      const metadata = response.usageMetadata;
      inputTokens = usageValue(usage?.input_tokens ?? usage?.prompt_tokens ?? metadata?.promptTokenCount) ?? inputTokens;
      totalTokens = usageValue(usage?.total_tokens ?? metadata?.totalTokenCount) ?? totalTokens;
      cachedInputTokens = usageValue(usage?.cache_read_input_tokens ?? usage?.prompt_tokens_details?.cached_tokens
        ?? metadata?.cachedContentTokenCount) ?? cachedInputTokens;
      cacheCreationTokens = usageValue(usage?.cache_creation_input_tokens) ?? cacheCreationTokens;
      const completion = usageValue(usage?.completion_tokens);
      const hidden = usageValue(usage?.completion_tokens_details?.reasoning_tokens) ?? 0;
      generatedTokens = completion ?? usageValue(usage?.output_tokens ?? metadata?.candidatesTokenCount) ?? generatedTokens;
      outputTokens = (completion !== null ? usageValue(completion - hidden)
        : usageValue(usage?.output_tokens ?? metadata?.candidatesTokenCount)) ?? outputTokens;
      reasoning ||= response.delta?.type === 'thinking_delta';
    };
    const handler: SseHandler =
      this.spec.dialect === 'openai'
        ? openaiSse
        : this.spec.dialect === 'anthropic'
          ? anthropicSse
          : geminiSse;

    const controller = new AbortController();
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    this.running.set(ctx.sessionId, controller);
    let responseStatus: number | undefined;
    let trafficBytes: number | undefined;

    const finish = (errMessage?: string) => {
      if (errMessage) {
        emit({ type: 'error', message: errMessage, httpStatus: responseStatus && responseStatus >= 400 ? responseStatus : undefined });
      }
      const input = inputTokens === null ? undefined : this.spec.dialect === 'anthropic'
        ? inputTokens + (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0) : inputTokens;
      const tokens = totalTokens ?? (input === undefined || generatedTokens === null ? undefined : input + generatedTokens);
      const price = !errMessage && this.spec.dialect === 'openai' && input !== undefined
        ? openAiTextPrice(requestUrl, observedModel ?? model, input, cachedInputTokens, generatedTokens, tier) : undefined;
      const meter: CallMeter | undefined = input !== undefined && !errMessage ? {
        window: { kind: 'request', used: input, size: capacity ?? price?.size, parts },
        trimmed: trimmed || undefined, estimateUsd: price?.estimateUsd,
      } : undefined;
      emit({ type: 'done', durationMs: Date.now() - started, tokens, trafficBytes, meter,
        outputTokens: reasoning ? undefined : outputTokens ?? undefined,
        tokenBreakdown: {
          input,
          generated: generatedTokens ?? undefined,
          cachedInput: cachedInputTokens ?? undefined,
        } });
      queue.close();
    };

    // 请求在后台跑，结果通过 finish() 汇入 queue；主协程只负责把 queue
    // 逐条 yield 出去。**不要写成 `await new Promise(...)` 再 yield** ——
    // 那样所有事件都会堆在 queue 里没人消费，前端只看到 init 就结束了
    // （verify-agent-access 第一次跑就是这么挂的）。
    void (async () => {
      try {
        const parsed = new URL(requestUrl);
        emit({ type: 'init', sessionId: ctx.sessionId, receipt: { source: 'agent', providerName: this.descriptor.name,
          providerHost: parsed.host, requestedModel: model } });
        const isHttps = parsed.protocol === 'https:';
        const port = Number(parsed.port) || (isHttps ? 443 : 80);

        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          // User-Agent 按Node的默认，不伪装成浏览器（也没必要）
        };
        let body: Record<string, unknown> = {};
        // A38：模型直连这条路的系统提示**完全由我们给**（见文件头边界说明），
        // 所以它是记忆层最自然的注入点。CLI/ACP 类的提示词在人家 harness 里，
        // 塞不进去也不该塞。
        // A98：带上 cwd，让记忆层把「当前项目」那一层也注入进来
        // A167：技能清单叠在记忆之后。HTTP 型 Agent 没有本地技能目录，
        // 清单里走的是「正文内联」那条路（见 extensions/inject.ts）。
        // A209：回答语言追加在最末（自动档原样返回，不产生 system 消息）
        const systemPrompt = ctx.isolatedReview
          ? ''
          : ctx.pureMode
            ? ctx.systemPrompt
            : withAnswerLanguage(
                withExtensionsContext(
                  withMemoryContext(ctx.systemPrompt, ctx.memoryCwd),
                  ctx.textOnlyRequest ? null : this.descriptor.id
                ),
                ctx.answerLanguage
              );
        let history = ctx.isolatedReview ? [] : ctx.history ?? [];
        const size = httpWindow(this.spec.baseUrl ?? this.spec.url, key, model);
        capacity = size;
        if (size && history.length) {
          // Recheck against the actual assembled system prompt, including skills.
          const output = this.spec.dialect === 'anthropic' ? this.spec.maxTokens ?? 8192 : undefined;
          const tokenBudget = historyBudget(HISTORY_TOKEN_BUDGET, { size, output }, ctx.prompt, systemPrompt);
          if (history.reduce((sum, m) => sum + estimateTokens(m.content) + 5, 0) > tokenBudget) {
            trimmed = true;
            const lines = history.map((m, index) => ({ index, role: m.role, label: '', text: m.content }));
            history = packContext(lines, { budget: tokenBudget, paired: true, query: ctx.prompt.slice(-800) })
              .map(({ role, text }) => ({ role, content: text }));
          }
        }

        parts = { system: estimateTokens(systemPrompt ?? ''), prompt: estimateTokens(ctx.prompt),
          history: history.reduce((n, m) => n + estimateTokens(m.content), 0) };
        if (this.spec.dialect === 'openai') {
          headers.authorization = `Bearer ${key}`;
          // A208：历史在前、本轮提问在后；顺序必须保持时间正序
          const messages: Array<{ role: string; content: string }> = [
            ...history.map(h => ({ role: h.role, content: h.content })),
            { role: 'user', content: ctx.prompt },
          ];
          if (systemPrompt) messages.unshift({ role: 'system', content: systemPrompt });
          body = {
            model,
            messages,
            stream: true,
          };
          if (this.spec.temperature !== undefined) body.temperature = this.spec.temperature;
        } else if (this.spec.dialect === 'anthropic') {
          if (this.spec.authType === 'bearer') headers.authorization = 'Bearer ' + key;
          else headers['x-api-key'] = key;
          headers['anthropic-version'] = '2023-06-01';
          body = {
            model,
            max_tokens: this.spec.maxTokens ?? 8192,
            messages: [
              ...history.map(h => ({ role: h.role, content: h.content })),
              { role: 'user', content: ctx.prompt },
            ],
            stream: true,
          };
          if (systemPrompt) body.system = systemPrompt;
        } else {
          headers['x-goog-api-key'] = key;
          // Gemini 用 'model' 而不是 'assistant' 来表示自己说过的话
          body = {
            contents: [
              ...history.map(h => ({
                role: h.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: h.content }],
              })),
              { role: 'user', parts: [{ text: ctx.prompt }] },
            ],
          };
          if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };
        }

        Object.assign(body, httpEffortFields(this.spec.dialect, model, ctx.reasoningEffort));
        const payload = JSON.stringify(body);
        const requestBytes = Buffer.byteLength(payload);
        headers['content-length'] = String(requestBytes);

        const proxy = proxyUrl();
        const useTunnel = !!proxy && isHttps;
        let retryAfter: string | undefined;
        let permanent = false;
        const requestOnce = () => new Promise<void>((resolve, reject) => {
          const opts: https.RequestOptions & { createConnection?: unknown } = {
            signal,
            hostname: parsed.hostname,
            port,
            path: `${parsed.pathname}${parsed.search}`,
            method: 'POST',
            headers,
          };
          let agent: https.Agent | http.Agent;
          if (useTunnel && proxy && isHttps) {
            agent = new https.Agent({ keepAlive: false });
            (agent as unknown as { createConnection: (o: unknown, cb: (e: Error | null, s?: tls.TLSSocket) => void) => void }).createConnection =
              (_options, cb) => {
                tunneledTls(proxy, parsed.hostname, port, Math.min(idleMs, timeoutMs, 15000))
                  .then(sock => cb(null, sock))
                  .catch(err => cb(err as Error));
              };
          } else {
            agent = isHttps ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
          }
          (opts as { agent: http.Agent | https.Agent }).agent = agent;

          const transport = isHttps ? https : http;
          const req = transport.request(opts, res => {
            res.on('error', reject);
            const decoder = new StringDecoder('utf8');
            const readBody = (consume: (text: string) => void) => {
              res.on('data', (chunk: Buffer) => {
                trafficBytes = (trafficBytes ?? 0) + chunk.length;
                consume(decoder.write(chunk));
              });
              res.on('end', () => consume(decoder.end()));
            };
            const code = res.statusCode ?? 0;
            responseStatus = code;
            retryAfter = res.headers['retry-after'];
            if (code < 200 || code >= 300) {
              // 非 2xx：读完整 body 当错误信息。各家把真正的理由放在 body 里
              // （限流、模型名写错、key 无效……），只看状态码等于浪费一次排查。
              let buf = '';
              readBody(chunk => { buf += chunk; });
              res.on('end', () => {
                permanent = /insufficient[_ -]?(quota|balance)|quota[_ -]?exceeded|billing|余额不足|额度用尽|配额耗尽/i.test(buf);
                const detail = buf.slice(0, 400) || res.statusMessage;
                const message = appendFailureAdvice(
                  this.descriptor.id,
                  code === 401 || code === 403
                    ? `HTTP ${code}（API 密钥被拒绝，需要更新凭据）：${detail}`
                    : `HTTP ${code}：${detail}`
                );
                if (code === 401 || code === 403) {
                  this.status = {
                    ...(this.status as AgentStatus),
                    availability: 'needs-auth',
                    message,
                    lastError: message,
                  };
                }
                reject(new Error(message));
              });
              return;
            }

            const onLine = (line: string) => {
              const s = line.trim();
              if (!s.startsWith('data:')) return;
              const data = s.slice(5).trim();
              if (!data || data === '[DONE]') return;
              try {
                const payload = JSON.parse(data);
                observeResponse(payload);
                // Reasoning and partial tool arguments do not always produce visible text.
                const delta = payload?.choices?.[0]?.delta ?? payload?.delta;
                const thinking = [delta?.reasoning_content, delta?.reasoning, delta?.thinking]
                  .some(value => typeof value === 'string' && value.trim());
                if (thinking && (lastThinkingAt === undefined || Date.now() - lastThinkingAt >= 60_000)) {
                  // 让首字护栏知道模型已开始工作，不把供应商的隐藏推理内容传给界面。
                  lastThinkingAt = Date.now();
                  emit({ type: 'thinking', content: '', redacted: true });
                }
                if (thinking || delta?.partial_json ||
                    (Array.isArray(delta?.tool_calls) && delta.tool_calls.some(
                      (call: { function?: { arguments?: string } }) => call?.function?.arguments))) {
                  idle.refresh();
                }
                handler(payload, event => {
                  if (event.type === 'text' && event.content) idle.refresh();
                  emitReply(event);
                });
              } catch {
                // 单行解析失败不该中断整条流：SSE 里常见心跳/注释行
              }
            };

            // 非 SSE 响应：部分网关无视 `stream: true`，直接回一整段 JSON。
            // 不认这种响应的话，回复会被逐行当 SSE 丢掉，表现为「成功但无输出」。
            if (!String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
              let raw = '';
              readBody(chunk => { if (chunk) idle.refresh(); raw += chunk; });
              res.on('end', () => {
                try {
                  const payload = JSON.parse(raw);
                  observeResponse(payload);
                  const text = extractWholeText(payload, this.spec.dialect);
                  if (text) emitReply({ type: 'text', content: text });
                  resolve();
                } catch (err) {
                  reject(err instanceof Error ? err : new Error(String(err)));
                }
              });
              return;
            }

            let lineBuf = '';
            readBody(chunk => {
              lineBuf += chunk;
              const lines = lineBuf.split(/\r?\n/);
              lineBuf = lines.pop() ?? '';
              for (const l of lines) onLine(l);
            });
            res.on('end', () => {
              if (lineBuf.trim()) onLine(lineBuf);
              resolve();
            });
          });

          const expire = (message: string) => {
            req.destroy(new Error(message));
          };
          const idle = setTimeout(expire, idleMs, '模型长时间没有返回进度，请求超时。');
          const total = setTimeout(expire, Math.max(1, timeoutMs - (Date.now() - started)), '已达到单轮运行时限，请求超时。');
          idle.unref();
          total.unref();
          req.once('close', () => {
            clearTimeout(idle);
            clearTimeout(total);
          });

          req.on('error', (err: Error) => reject(err));
          req.once('finish', () => { trafficBytes = (trafficBytes ?? 0) + requestBytes; });
          req.end(payload);
        });
        // Retry only rejected requests or failures before establishing a connection.
        // Never replay a lost response, partial stream, tool call or an exhausted account.
        for (let attempt = 0; ; attempt++) {
          responseStatus = undefined;
          retryAfter = undefined;
          try {
            await requestOnce();
            break;
          } catch (err) {
            const wait = retryDelay(responseStatus, (err as NodeJS.ErrnoException).code, retryAfter, attempt);
            if (permanent || signal.aborted || ctx.sessionId?.startsWith('canary:') || wait === undefined ||
                Date.now() - started + wait >= Math.min(idleMs, timeoutMs)) throw err;
            await delay(wait, undefined, { signal });
          }
        }
        // 正常走完（没有异常）也要 finish()：它负责 emit done 并 close queue。
        // 少了这一句，stream-json 全收完了但队列永不关闭，前端会一直等。
        // （重构时漏过一次，症状是"只有 init、然后永久挂住"。）
        finish();
      } catch (err) {
        const msg = (err as Error).message || String(err);
        // 主动取消不当作错误播报：调用方已经走了，没人听
        if (signal.aborted) {
          queue.close();
          return;
        }
        this.status = this.status
          ? { ...this.status, lastError: msg.slice(0, 400) }
          : this.status;
        finish(msg);
      }
    })().catch((err: Error) => {
      // 兜底：后台协程的异常绝不能变成 unhandled rejection
      finish(err?.message || '请求失败');
    });
    try {
      for await (const ev of queue) yield ev;
    } finally {
      controller.abort();
      if (this.running.get(ctx.sessionId) === controller) this.running.delete(ctx.sessionId);
    }
  }

  abort(sessionId: string): void {
    this.running.get(sessionId)?.abort();
  }
}

function retryDelay(status: number | undefined, code: string | undefined, after: string | undefined, attempt: number) {
  if (attempt >= 2) return;
  if (status !== 429 && status !== 503 && !(status === undefined &&
    ['ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code ?? ''))) return;
  if (!after) return 1000 * 2 ** attempt;
  const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
  if (Number.isFinite(ms) && ms <= 5 * 60_000) return Math.max(250, ms);
}
