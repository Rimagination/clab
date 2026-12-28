/**
 * 模型目录验证脚本（A57）。
 *
 * 要守的是**用户报的那个 bug**：接入的 opencode 只显示 4 个写死的模型，
 * 官方菜单有几十个、还带「免费 / 付费」角标。所以这里不只测「函数算得对」，
 * 还要钉住三件容易再次漏掉的事：
 *
 *   1. **目录真的接进了调用链** —— 源码契约段直接读 registry / index / 前端，
 *      少一行接线就红。上一次的形态正是「目录模块写好了，但没人调用它」。
 *   2. **免费/付费不许猜** —— 价格字段缺失时必须不标角标，而不是默认「付费」。
 *   3. **动态模型必须能被路由采用** —— 否则菜单里能选、发出去被静默换成默认模型，
 *      那是一个看起来能用、实际没生效的假控件。
 *
 * 全离线：不打网络、不起 CLI 子进程、不碰真实数据库。
 * 运行：npx tsx scripts/verify-model-catalog.ts
 */
// 必须先于所有 server/** import：把 CLAB_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  parseCliModelRefs,
  parseQoderModels,
  parseCodexModels,
  parseGeminiModels,
  parseCursorModels,
  parseCursorDefaultModel,
  buildListOptions,
  isFreeModel,
  describeModel,
  buildModelOptions,
  mergeModelOptions,
  providerLabel,
  QODER_REASONING_LEVELS,
  type RawProviderModel,
} from '../server/agents/modelCatalog.js';
import { parseCredits, mapSdkModels } from '../server/agents/sdk-models.js';
import { parseModelIds } from '../server/agents/providerTest.js';
import { qoderRates } from '../server/agents/qoder-rates.js';
import { qoderModelSettings } from '../server/agents/qoder-models.js';
import { configuredModelExtras, findListedModel, modelName, modelReasoning, uniqueCatalogModels } from '../src/modelPresentation.js';
import { httpEffortFields } from '../shared/model-effort.js';
import { mergeAcpModelOptions, reportedEffort } from '../server/agents/adapters/acp.js';
import { parseAcpModelConfigOptions, routeToValue } from '../shared/model-route.js';
import { OPENCODE_CATALOG_SNAPSHOT } from '../server/agents/opencodeCatalogSnapshot.js';
import { resolveModelForAgent, setCatalogModelLookup } from '../server/model-routing.js';
import { findDef, RETIRED_AGENT_IDS, agentAcceptsModel } from '../server/agents/definitions.js';
import {
  classifyProbe,
  mergeOfficialExtras,
  parseOfficialModelTexts,
  type AvailabilityRecord,
} from '../server/agents/modelAvailability.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const failures: string[] = [];
const checks = { total: 0 };

function eq<T>(actual: T, expected: T, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/* ── 源码契约工具（2026-11-10，`f6f0194` CI 红灯）────────────────────
 *
 * `ed2e8da` 把 SDK 缓存状态 + 失效逻辑从 `server/index.ts` 抽到
 * `server/model-cache.ts`：`index.ts` 里现在只剩注释提到 `invalidateCatalog()`，
 * 四条变更路径统一调 `invalidateAllModelCaches()`。旧断言钉
 * `invalidateCatalog()` / `cachedModels = []` 字面量 ⇒ 4 条假红。
 *
 * 判据改为两条不变量：
 *   ① 四条会改凭据/环境的路径都走统一入口，且没人绕过它半失效；
 *   ② 统一入口真的清干净三层 SDK 缓存并调用**真** `invalidateCatalog()`。
 * 只认代码不认注释：注释里的 `// invalidateCatalog()` 不能算接线。
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // `[^:]` 守卫 `http://` 这类字符串里的双斜杠，别把 URL 截断。
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/**
 * 取顶层函数体：从声明到「独占一行的 `}`」。
 *
 * 注意 `getCatalogSummary(): { fetchedAt: number; ... } {` 的返回类型块
 * 也以行首 `}` 收尾（`} {`）——只找 `\n}` 会把函数体截在类型块处，
 * 于是早返回断言永远看不见。这里只认整行只有一个 `}` 的位置。
 */
function topLevelFunctionBody(src: string, declaration: RegExp): string {
  const m = declaration.exec(src);
  if (!m) return '';
  const tail = src.slice(m.index);
  const close = /^\}[ \t]*$/m.exec(tail);
  return close ? src.slice(m.index, m.index + close.index) : '';
}

/** 取一条 Express 路由的处理体：从签名到下一个 `app.<verb>(` 定义为止。 */
function routeBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start < 0) return '';
  const rest = src.slice(start + signature.length);
  const m = /\n\s*app\.(?:get|post|put|delete|patch)\(/.exec(rest);
  return m ? src.slice(start, start + signature.length + m.index) : src.slice(start);
}

/** 会改变凭据 / 环境变量 / 缓存的四条路径，少一条就是「填完 Key 要等 24 小时」。 */
const CACHE_INVALIDATION_ROUTES = [
  'app.post("/api/save-env-config"',
  'app.post("/api/model-catalog/refresh"',
  'app.post("/api/agent-credentials"',
  'app.delete("/api/agent-credentials/:agentId"',
] as const;

/** 统一失效入口的完整接线判据（纯函数，反向探针直接复用）。 */
function cacheInvalidationContract(indexSrc: string, cacheSrc: string): boolean {
  const idx = stripComments(indexSrc);
  const cache = stripComments(cacheSrc);
  const entry = topLevelFunctionBody(cache, /export function invalidateAllModelCaches\(/);
  const clearsAll =
    /^\s*cachedModels = \[\];/m.test(entry) &&
    /^\s*sdkDefaultModel = undefined;/m.test(entry) &&
    /^\s*sdkModelsProbedAt = 0;/m.test(entry) &&
    /^\s*invalidateCatalog\(\);/m.test(entry);
  const realCatalogCall = /import\s*\{[^}]*invalidateCatalog[^}]*\}\s*from\s*["']\.\/agents\/modelCatalog\.js["']/.test(cache);
  const imported = /import\s*\{[^}]*invalidateAllModelCaches[^}]*\}\s*from\s*["']\.{1,2}\/model-cache\.js["']/.test(idx);
  const everyRouteWired = CACHE_INVALIDATION_ROUTES.every(sig => {
    const body = routeBody(idx, sig);
    return body.length > 0 && /^\s*invalidateAllModelCaches\(/m.test(body);
  });
  // 不许谁绕过统一入口直接调 invalidateCatalog()：那正是「半失效」的原形。
  const noBypass = !/^\s*invalidateCatalog\(/m.test(idx);
  return clearsAll && realCatalogCall && imported && everyRouteWired && noBypass;
}

/** 目录未加载时概况必须如实返回零值，且绝不偷偷触发枚举。 */
function honestEmptySummary(catalogSrc: string): boolean {
  const body = topLevelFunctionBody(stripComments(catalogSrc), /export function getCatalogSummary\(/);
  if (!body) return false;
  return /if\s*\(!state\)\s*return\s*\{\s*fetchedAt:\s*0,\s*counts:\s*\{\}/.test(body) &&
    !/\b(?:loadCatalog|refreshCatalog|parseCliModelRefs)\s*\(/.test(body);
}

// ── 1. CLI 输出解析：宁可少列，不可把报错当模型名 ─────────────────
{
  const stdout = [
    '\u001b[32mopencode/glm-5.3-flash-free\u001b[0m',
    '',
    '  zai/glm-4.7  ',
    'github-copilot/gpt-5.4',
    'Error: not logged in',
    'Reconnecting... waiting for network',
    'opencode/glm-5.3-flash-free', // 重复
    'no-slash-model',
    'trailing/',
    '/leading',
  ].join('\n');

  eq(
    parseCliModelRefs(stdout),
    [
      'opencode/glm-5.3-flash-free',
      'zai/glm-4.7',
      'github-copilot/gpt-5.4',
    ],
    '解析：只保留合法的 provider/model，去重、去色、丢掉报错行'
  );

  eq(parseCliModelRefs(''), [], '解析：空输出返回空数组');
  eq(
    parseCliModelRefs('opencode/a\nopencode/b'),
    ['opencode/a', 'opencode/b'],
    '解析：保持 CLI 给出的顺序'
  );
}

// ── 2. 免费 / 付费判定：拿不到价格就不标 ─────────────────────────
{
  eq(isFreeModel({ cost: { input: 0, output: 0 } }), true, '判定：input/output 都为 0 才算免费');
  eq(isFreeModel({ cost: { input: 0, output: 0.1 } }), false, '判定：只有 input 为 0 不算免费');
  eq(isFreeModel({ cost: { input: 0.6, output: 2.2 } }), false, '判定：有价格即付费');
  eq(isFreeModel({ cost: { input: 0 } }), null, '判定：缺少输出价格时不能当作免费');
  eq(isFreeModel({}), null, '判定：没有 cost 字段时返回 null（不猜）');
  eq(isFreeModel(undefined), null, '判定：条目缺失时返回 null（不猜）');

  const opts = buildModelOptions(
    ['x/unknown', 'x/free', 'x/paid'],
    {
      x: {
        free: { name: 'Free One', cost: { input: 0, output: 0 } },
        paid: { name: 'Paid One', cost: { input: 1, output: 2 } },
      },
    }
  );
  const unknown = opts.find(o => o.modelId === 'x/unknown');
  eq(unknown?.tag, undefined, '列表：元数据缺失的模型不标角标（而不是默认「付费」）');
  eq(unknown?.name, 'unknown', '列表：没有显示名时退回模型 id');
}

// ── 3. 第二行说明 ────────────────────────────────────────────────
{
  eq(
    describeModel({ cost: { input: 0, output: 0 }, limit: { context: 200000 }, modalities: { input: ['text'] }, reasoning: true }),
    '上下文 200K，文本，支持推理',
    '说明：免费模型不带价格段（角标已写明免费）'
  );
  eq(
    describeModel({ cost: { input: 0.44819, output: 2.09153 }, limit: { context: 205000 } }),
    '$0.448/2.092/M，上下文 205K',
    '说明：单价最多三位小数，不留一长串尾数'
  );
  eq(
    describeModel({ modalities: { input: ['pdf', 'image', 'text'] } }),
    '文本/图像/PDF',
    '说明：模态按固定顺序，不随数据顺序抖动'
  );
  eq(describeModel({}), undefined, '说明：什么元数据都没有时返回 undefined（不产出空串）');
}

// ── 4. 排序：provider 分组 + 免费在前 ────────────────────────────
{
  const providers: Record<string, Record<string, RawProviderModel>> = {
    zai: {
      'glm-4.7': { name: 'GLM-4.7', cost: { input: 0.6, output: 2.2 } },
      'glm-4.5-flash': { name: 'GLM-4.5 Flash', cost: { input: 0, output: 0 } },
    },
    opencode: {
      'glm-5.3-flash-free': { name: 'GLM-5.3-Flash Free', cost: { input: 0, output: 0 } },
      'big-pickle': { name: 'Big Pickle', cost: { input: 0, output: 0 } },
    },
  };
  const opts = buildModelOptions(
    ['zai/glm-4.7', 'zai/glm-4.5-flash', 'opencode/glm-5.3-flash-free', 'opencode/big-pickle'],
    providers
  );
  eq(
    opts.map(o => o.modelId),
    ['opencode/big-pickle', 'opencode/glm-5.3-flash-free', 'zai/glm-4.5-flash', 'zai/glm-4.7'],
    '排序：OpenCode 组在前，组内免费在前，再按显示名'
  );
  eq(opts[0].providerName, 'OpenCode', '分组：provider 展示名');
  eq(providerLabel('github-copilot'), 'GitHub Copilot', '分组：常见 provider 的中文/官方展示名');
  eq(providerLabel('some-new-provider'), 'some-new-provider', '分组：不认识的 provider 用原始键，不编造名字');

  const deduped = buildModelOptions(['zai/glm-4.7', 'zai/glm-4.7'], providers);
  eq(deduped.length, 1, '排序：重复引用只保留一条');
}

// ── 5. 与静态白名单合并 ──────────────────────────────────────────
{
  const catalog = buildModelOptions(
    ['opencode/a', 'opencode/b'],
    { opencode: { a: { name: 'A' }, b: { name: 'B' } } }
  );
  eq(
    mergeModelOptions(['zai/glm-4.7', 'opencode/a'], catalog).map(m => m.modelId),
    ['zai/glm-4.7', 'opencode/a', 'opencode/b'],
    '合并：目录里没有的白名单项插到最前，其余保持目录顺序'
  );
  eq(
    mergeModelOptions(['opencode/a'], catalog).map(m => m.modelId),
    ['opencode/a', 'opencode/b'],
    '合并：白名单项已在目录里时不重复插入'
  );
}

// ── 6. 内置快照：断网兜底也不该是「4 个」 ────────────────────────
{
  const entries = Object.entries(OPENCODE_CATALOG_SNAPSHOT);
  ok(entries.length >= 100, '快照：应覆盖官方目录的全部模型', `实际 ${entries.length} 条`);
  const free = entries.filter(([, raw]) => isFreeModel(raw) === true);
  ok(free.length >= 30, '快照：应包含足够多的免费模型', `实际 ${free.length} 条`);

  const opts = buildModelOptions(
    entries.map(([id]) => `opencode/${id}`),
    { opencode: OPENCODE_CATALOG_SNAPSHOT }
  );
  ok(
    opts.every(o => o.tag === '免费' || o.tag === '付费'),
    '快照：每一条都能标出免费/付费（用户要的就是这个角标）'
  );
  ok(
    opts.every(o => !!o.description),
    '快照：每一条都有上下文/模态说明'
  );
  ok(
    opts.slice(0, free.length).every(o => o.tag === '免费'),
    '快照：免费模型排在付费模型前面'
  );
}

// ── 7. WorkBuddy（SDK）：raw 元数据 → 角标 / 说明 / 默认模型 ────────
{
  eq(parseCredits('x0.34 credits'), 0.34, 'SDK：倍率解析（带 credits 后缀）');
  eq(parseCredits('x0.00'), 0, 'SDK：倍率 0 视为免费');
  eq(parseCredits('x6.67'), 6.67, 'SDK：倍率无后缀也能解析');
  eq(parseCredits(''), null, 'SDK：空串 = 未标价（不猜）');
  eq(parseCredits(undefined), null, 'SDK：缺字段 = 未标价（不猜）');
  eq(parseCredits('0.15× credits'), 0.15, 'SDK：倍率单位也可放在末尾');
  eq(parseCredits('×0.5'), 0.5, 'SDK：支持乘号前缀');
  for (const text of ['2x speed', 'max 10 credits', 'x1.2.3', '2', '-1x']) {
    eq(parseCredits(text), null, 'SDK：排除非倍率或错误数值 ' + text);
  }
  const snapshot = {
    declared: ['a', 'b', 'd'],
    byId: new Map([
      ['a', { id: 'a', credits: 'x0.10' }], ['b', { id: 'b', credits: 'x1' }],
      ['c', { id: 'c', credits: 'x0' }], ['d', { id: 'd', credits: 'x0', disabled: true }],
    ]),
  };
  const recovered = mapSdkModels([
    { id: 'a', name: 'Shared name' }, { id: 'b', name: 'B', credits: 'x0.00' },
    { id: 'c', name: 'Shared name' }, { id: 'd' }, { id: 'e', credits: '0.003x' },
  ], snapshot);
  eq(recovered.models.map(m => m.multiplier), ['0.10x', '0.00x', undefined, undefined, '0.003x'],
    'WorkBuddy：只补同 ID 缺失倍率，保留实时零倍率，排除内部模型和禁用项，不舍入成免费');
  eq(mapSdkModels([{ id: 'a' }], null).models[0].multiplier, undefined,
    'WorkBuddy：官方快照不可用时不伪造倍率');

  for (const id of ['gpt-6.3', 'GPT-6.3-Astra', 'openai/gpt-6.3-astra', '["openai","gpt-6.3"]']) {
    eq(modelName(id), 'GPT-6.3 Astra', '同一型号跨入口显示一致 ' + id);
  }
  eq(modelName('gpt-6.2-sol'), 'GPT-6.2 Sol', '其他系列不会错误合并为 Astra');
  eq(modelName('gpt-6.3', '我的自选模型'), '我的自选模型', '保留自定义名称');
  for (const [id, display] of [
    ['zcode:default-openrouter/anthropic%2Fclaude-sonnet-4.6', 'Claude Sonnet 4.6'],
    ['zcode:another/openai%2Fgpt-6.2-astra-fast', 'GPT-6.2 Astra Fast'],
    ['openrouter/auto', 'Auto'], ['openrouter/google/gemini-3.1-flash-lite', 'Gemini 3.1 Flash Lite'],
    ['deepseek-v4-flash', 'DeepSeek-V4-Flash'], ['mimo-v2.6-pro', 'MiMo-V2.6-Pro'],
    ['glm-5v-turbo', 'GLM-5V-Turbo'], ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash'],
    ['grok-4-1-fast-non-reasoning', 'Grok 4.1 Fast Non Reasoning'],
    ['accounts/fireworks/models/llama-v3p1-8b-instruct', 'Llama 3.1 8B Instruct'],
    ['mistral-small-latest', 'Mistral Small Latest'], ['sonar-pro', 'Sonar Pro'],
    ['qwen3.8-flash', 'Qwen3.8-Flash'], ['hy4.1-flash', 'HY4.1-Flash'], ['ernie-5.5-flash-preview', 'ERNIE-5.5-Flash-Preview'],
  ]) eq(modelName(id), display, '模型名称 ' + id);
  const same = '["gateway","openai/gpt-4o"]';
  const entry = { modelId: 'gateway/openai/gpt-4o', name: 'Gateway GPT', multiplier: '0.4x' };
  const list = uniqueCatalogModels([{ ...entry, modelId: same, verified: false }, entry, entry]);
  eq(list, [entry], '重复项保留目录元数据和原始 ID');
  eq(findListedModel(list, same), entry, '旧会话按完整路由匹配模型');
  const extras = [same, 'different/openai/gpt-4o', 'gateway/openai/GPT-4o', 'new', 'new', 'off']
    .map(id => ({ id, label: id, source: 'CLI', agentIds: ['opencode'] }));
  eq(configuredModelExtras([...list, { modelId: 'off', name: 'off', enabled: false }], extras).map(m => m.id),
    ['different/openai/gpt-4o', 'gateway/openai/GPT-4o', 'new'], '仅去重相同路由，保留不同服务商和大小写敏感的 ID，禁用项不回流');
  const explicit = mapSdkModels([{ id: 'a', reasoning: { supportedEfforts: ['low', 'xhigh'] } },
    { id: 'b', supportsReasoning: false }], null).models;
  eq(modelReasoning('workbuddy', 'a', explicit, false)?.levels.map(l => l.label), ['低', '极高'], 'SDK 档位优先于通用档位');
  eq(modelReasoning('workbuddy', 'b', explicit, false), undefined, '不支持推理的型号没有滑块');
  eq(modelReasoning('pi', 'a', [{ modelId: 'a', name: 'A', reasoning: { levels: [] } }], false), undefined, '明确空档位不套用通用档位');
  eq(modelReasoning('pi', 'a', [], true)?.levels[0].label, 'Off', '未逐项声明时使用 Agent 原生档位');
  eq(httpEffortFields('openai', 'gpt-6.3', 'high'), { reasoning_effort: 'high' }, '兼容接口传原生值');
  eq(httpEffortFields('anthropic', 'claude-opus-4-6', undefined), {}, '默认时请求不增加推理参数');
  eq(httpEffortFields('openai', 'grok-4-1-fast-non-reasoning', 'high'), {}, '不向明确非推理型号发送额外参数');
  eq(reportedEffort([{ id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }])?.levels.map(l => l.value),
    ['low', 'high'], 'ACP 仅采用运行时可选的原生值');
  eq(reportedEffort([{ id: 'mode', currentValue: 'low', options: [{ value: 'low' }] }]), undefined, '不把其他 ACP 配置误作推理档位');

  const { models, defaultModel } = mapSdkModels([
    {
      id: 'default-model', name: 'Auto', credits: '', isDefault: true,
      maxAllowedSize: 200000, descriptionZh: '优秀的编码模型，适合日常使用',
      supportsImages: true, supportsReasoning: false,
    },
    {
      id: 'hy3', name: 'Hy3', credits: 'x0.00', maxAllowedSize: 192000,
      descriptionZh: '混元思考模型', supportsReasoning: true,
    },
    {
      id: 'fast-model', name: 'Fast', credits: 'x0.34 credits', maxAllowedSize: 200000,
      descriptionZh: '响应快，适合简单任务',
    },
    { id: 'gone', name: 'Gone', credits: 'x1.00', disabled: true },
    { id: 'hy3', name: 'Hy3 重复', credits: 'x0.00' },
  ]);

  eq(defaultModel, 'default-model', 'SDK：默认模型取 isDefault，而不是平台常量');
  eq(
    models.map(m => m.modelId),
    ['default-model', 'hy3', 'fast-model'],
    'SDK：保持 SDK 顺序、去重、跳过 disabled'
  );
  eq(models[0].tag, undefined, 'SDK：credits 为空时不标角标（Auto 未标价）');
  eq(models[1].tag, '限时免费', 'SDK：credits 0 → 限时免费（对齐官方 "Free now"）');
  eq(models[2].tag, '付费', 'SDK：credits > 0 → 付费');
  eq(models[0].multiplier, undefined, 'SDK：未标价时没有倍率');
  eq(models[1].multiplier, '0.00x', 'SDK：倍率右对齐显示 0.00x（官方同款）');
  eq(models[2].multiplier, '0.34x', 'SDK：倍率右对齐显示 0.34x（不是美元）');
  eq(
    models[1].description,
    '混元思考模型，上下文 192K',
    'SDK：说明 = 中文简介 + 上下文（倍率单独右对齐，不再混进说明里）'
  );
  eq(models[0].name, 'Auto', 'SDK：显示名取 SDK 的 name');
  // 官方还有一档 "Pro Only"（如 GPT-6-Astra 6.67x）：SDK 的模型清单里**没有**
  // 任何套餐/权限字段（已逐条扫过 plan/tier/pro/access/locked），那是官方客户端
  // 按账号订阅状态贴的标。拿不到就不猜 —— 高倍率模型仍然只标「付费」。
  const high = mapSdkModels([{ id: 'gpt-6-astra', name: 'GPT-6-Astra', credits: 'x6.67' }]);
  eq(high.models[0].tag, '付费', 'SDK：高倍率模型仍标「付费」，不臆测成「Pro 专属」');
  eq(high.models[0].multiplier, '6.67x', 'SDK：高倍率也照实显示 6.67x');

  // 真实清单里有两条同名（`deepseek-v4.1-flash` 0.00x / `deepseek-v4.1-flash-sg` 0.03x），
  // 菜单里两行一样名字没法选。消歧只取 id 里**真实存在**的差异片段，不翻译、不推断。
  const dup = mapSdkModels([
    { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', credits: 'x0.00' },
    { id: 'deepseek-v4.1-flash-sg', name: 'Deepseek-V4.1-Flash', credits: 'x0.03' },
  ]);
  eq(dup.models[0].name, 'Deepseek-V4.1-Flash', 'SDK：重名时 id 无差异片段的那条保持原名');
  eq(dup.models[1].name, 'Deepseek-V4.1-Flash (sg)', 'SDK：重名用 id 差异片段消歧（不推断含义）');
  eq(dup.models[1].modelId, 'deepseek-v4.1-flash-sg', 'SDK：消歧只改显示名，modelId 原样');
  eq(dup.models[0].multiplier, '0.00x', 'SDK：消歧不影响倍率');
  const uniq = mapSdkModels([
    { id: 'hy3', name: 'Hy3', credits: 'x0.00' },
    { id: 'fast-model', name: 'Fast', credits: 'x0.34' },
  ]);
  eq(uniq.models.map(m => m.name), ['Hy3', 'Fast'], 'SDK：不重名时显示名一个字都不动');
}

// ── 7b. Qoder / Codex：CLI 自己的枚举输出 ─────────────────────────
// 这两条是用户报「qoder 也是这种情况」之后补的。它们的共同点是：
// 有枚举命令，但**没有价格数据** → 只出清单与说明，不标免费/付费。
{
  // qoder `--list-models` 的真实输出（1.1.73 实测）
  const QODER_OUT = [
    'MODEL',
    'Qwen3.8-Flash',
    'DeepSeek-Flash',
    'sensenova-6.8-flash-lite (qoder-custom-efc0bc4d-c735-45db-b2a4-02…)',
    '',
  ].join('\n');

  const q = parseQoderModels(QODER_OUT);
  eq(q.map(m => m.id), [
    'Qwen3.8-Flash',
    'DeepSeek-Flash',
    'sensenova-6.8-flash-lite',
  ], 'Qoder：跳过表头 MODEL；自定义模型取括号前的名字（括号里是 provider，-m 不认）');
  eq(q[2].name, 'sensenova-6.8-flash-lite', 'Qoder：显示名 = 括号前的部分');
  eq(q[0].name, 'Qwen3.8-Flash', 'Qoder：裸名字直接当显示名');
  ok(
    !q.some(m => m.id.includes('qoder-custom')),
    'Qoder：绝不能把括号里的 provider id 当 modelId（实测 -m 会被静默换成 qfmodel）'
  );

  eq(
    parseQoderModels('error: not logged in\nModel is not available right now').length,
    0,
    'Qoder：带空格的报错文本不会被当成模型名'
  );
  eq(parseQoderModels('MODEL\n').length, 0, 'Qoder：只有表头 → 空列表');
  eq(
    parseQoderModels('Qwen3.8-Flash\nQwen3.8-Flash').length,
    1,
    'Qoder：重复行去重'
  );

  const rates = qoderRates([
    { value: 'jmodel', displayName: 'Step-5', priceFactor: 0.3, promotion: { active: true, discount_factor: 0.18 } },
    { displayName: 'Zero', priceFactor: 1, promotion: { active: true, discount_factor: 0 } },
    { displayName: 'Inactive', priceFactor: 0.8, promotion: { active: false, discount_factor: 0.4 } },
    { displayName: 'Missing' }, { displayName: 'Invalid', priceFactor: -1 },
    { displayName: 'Text', priceFactor: '1' }, { displayName: 'Broken', priceFactor: NaN }, null,
  ]);
  eq([...rates], [['step-5', '0.18x'], ['jmodel', '0.18x'], ['zero', '0x'], ['inactive', '0.8x']],
    'Qoder：显示名和内部 ID 共用倍率，识别生效优惠和零倍率，忽略无效数据');
  const offline = ['Step-5', 'GLM-5.4', 'Kimi-K3.2-Flash', 'MiniMax-M4', 'MiMo-V2.6-Pro'];
  eq(offline.map(id => qoderModelSettings(id).multiplier), ['0.18x', '0.8x', '0.1x', '0.2x', '0.1x'],
    'Qoder：旧 CLI 或离线时仍显示已核实的参考倍率');
  eq(qoderModelSettings('Future-model').multiplier, undefined, 'Qoder：不为新模型捏造倍率');
  eq(buildListOptions(['Step-5'], { 'Step-5': { multiplier: '0.27x' } })[0].multiplier, '0.27x',
    'Qoder：目录缓存的实时倍率能传到模型菜单');

  // codex `debug models` 的 JSON（截取真实条目，含一条 hide）
  const CODEX_JSON = JSON.stringify({
    models: [
      { slug: 'gpt-6-sol', display_name: 'GPT-6-Sol', visibility: 'list', priority: 3, context_window: 272000, input_modalities: ['text', 'image'], description: 'Previous generation workhorse model.' },
      { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', visibility: 'list', priority: 1, context_window: 272000, input_modalities: ['text', 'image'], description: 'Latest workhorse model.' },
      { slug: 'gpt-daybreak-blue-latest', display_name: 'Daybreak Blue', visibility: 'hide', priority: 11 },
    ],
  });
  const c = parseCodexModels(CODEX_JSON);
  eq(c.map(m => m.id), ['gpt-6.1-sol', 'gpt-6-sol'], 'Codex：只取 visibility=list，并按 priority 排序（不是字母序）');
  eq(
    c[0].description,
    '上下文 272K，文本/图像，Latest workhorse model.',
    'Codex：第二行 = 上下文、模态、官方描述（硬事实在前，弹层截断时先丢描述）'
  );
  eq(parseCodexModels('not json').length, 0, 'Codex：JSON 解析失败 → 空列表（不抛异常）');
  eq(parseCodexModels('{"models":[]}').length, 0, 'Codex：空目录 → 空列表');

  // 这两个源的列表拼装：保持来源顺序、不标角标
  const opts = buildListOptions(['b-model', 'a-model'], { 'b-model': { name: 'B', description: '说明' } });
  eq(opts.map(m => m.modelId), ['b-model', 'a-model'], '列表：保持来源顺序（那是它自己的推荐顺序）');
  eq(opts[0].name, 'B', '列表：显示名取 details');
  eq(opts[1].name, 'a-model', '列表：没有 details 时退回 id（不编造名字）');
  eq(opts[0].tag, undefined, '列表：没有价格数据 → 不标免费/付费');
  eq(opts[1].description, undefined, '列表：没有描述就不写第二行');
}

// ── 7c. 推理 / 思考强度档位（A62）─────────────────────────────────
// 输入形状全部取自实测：codex 的字段来自 `codex debug models` 的 JSON
// （本机 gpt-6-astra 有 6 档），qoder 的 8 个合法值来自 CLI 报错原文。
{
  // 1) codex：per-model 档位
  const withLevels = parseCodexModels(JSON.stringify({
    models: [{
      slug: 'gpt-6-astra', display_name: 'GPT-6 Astra', visibility: 'list', priority: 1,
      supported_reasoning_levels: [
        { effort: 'low', description: 'Quick answers with light reasoning.' },
        { effort: 'medium', description: 'Balances speed and depth.' },
        { effort: 'high', description: 'Deep reasoning for hard problems.' },
      ],
      default_reasoning_level: 'medium',
    }],
  }))[0];
  eq(withLevels.reasoning?.levels.map(l => l.value), ['low', 'medium', 'high'],
    'Codex：档位按 CLI 给的顺序透传，不排序（那是官方自己的顺序）');
  eq(withLevels.reasoning?.levels[1].label, '中',
    'Codex：中文标签来自官方文案表的同一套译法（低/中/高），不是我们翻译的');
  eq(withLevels.reasoning?.levels[0].description, 'Quick answers with light reasoning.',
    'Codex：官方对档位的说明原样带上');
  eq(withLevels.reasoning?.defaultLevel, 'medium', 'Codex：默认档取 CLI 自己声明的那个');

  // 模型没有上报档位时保留缺省值，交给适配器提供可用档位
  const noLevels = parseCodexModels(JSON.stringify({
    models: [{ slug: 'gpt-6-sol', display_name: 'GPT-6-Sol', visibility: 'list', priority: 3 }],
  }))[0];
  eq(noLevels.reasoning, undefined,
    'Codex：模型没给 supported_reasoning_levels → reasoning 整个缺省');

  // 默认档声明了但不在 supported 列表里 → 宁可没有默认档，也不让前端预设一个
  // 「看起来设了、实际被 CLI 悄悄忽略」的值。
  const badDefault = parseCodexModels(JSON.stringify({
    models: [{
      slug: 'gpt-6-x', display_name: 'GPT-6-X', visibility: 'list', priority: 1,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      default_reasoning_level: 'ultra',
    }],
  }))[0];
  eq(badDefault.reasoning?.levels.map(l => l.value), ['low', 'high'],
    'Codex：default 与 supported 不一致时，档位表仍然只用 supported');
  eq(badDefault.reasoning?.defaultLevel, undefined,
    'Codex：声明的默认档不在 supported 里 → 不预设（假控件的另一种形态）');

  // 空 levels 数组与非法条目都不能产出一个空壳控件
  const emptyLevels = parseCodexModels(JSON.stringify({
    models: [{
      slug: 'gpt-6-y', display_name: 'GPT-6-Y', visibility: 'list', priority: 1,
      supported_reasoning_levels: [{ effort: '' }, null, { description: 'no effort' }],
      default_reasoning_level: 'low',
    }],
  }))[0];
  eq(emptyLevels.reasoning, undefined,
    'Codex：supported_reasoning_levels 里没有一条合法 effort → reasoning 缺省');

  // 未覆盖的 effort 值保留英文原文，不硬造中文
  const exotic = parseCodexModels(JSON.stringify({
    models: [{
      slug: 'gpt-6-z', display_name: 'GPT-6-Z', visibility: 'list', priority: 1,
      supported_reasoning_levels: [{ effort: 'banana' }],
    }],
  }))[0];
  eq(exotic.reasoning?.levels[0].label, 'banana',
    'Codex：没见过的 effort 值保留原文（编一个中文名比显示英文更糟）');

  // 2) qoder：全局一套 8 档，值域 = CLI 报错原文
  eq(QODER_REASONING_LEVELS.levels.map(l => l.value),
    ['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    'Qoder：8 档合法值必须与 CLI 报错原文逐字一致（顺序也算）');
  eq(QODER_REASONING_LEVELS.defaultLevel, undefined,
    'Qoder：不设默认档（不传 --reasoning-effort 就是走 CLI 自己的默认）');
  eq(QODER_REASONING_LEVELS.levels.filter(l => !l.label).length, 0,
    'Qoder：每一档都要有展示名（空标签 = 下拉里出现一项空白）');
  // ultracode 在官方文案表里没有中文译名 → 保留原文；其余 7 档都该是官方中文标签
  eq(QODER_REASONING_LEVELS.levels.filter(l => l.value === l.label).map(l => l.value), ['ultracode'],
    'Qoder：只有官方没有译名的 ultracode 保留原文，其余必须用官方中文标签');
  eq(QODER_REASONING_LEVELS.levels.filter(l => l.value !== l.label).map(l => l.label),
    ['自动', '无', '低', '中', '高', '超高', '最大'],
    'Qoder：中文标签与官方文案表 modelSelector.runtimeLabel.* 逐字一致');

  // 3) 透传：buildListOptions 必须把 reasoning 带进 ModelOption
  const r = buildListOptions(['m-1'], {
    'm-1': { name: 'M-1', reasoning: { levels: [{ value: 'low', label: '低' }] } },
  });
  eq(r[0].reasoning?.levels.map(l => l.value), ['low'],
    '列表：reasoning 必须从 details 透传进 ModelOption（丢在这一环 = 前端永远没有控件）');
  eq(buildListOptions(['m-2'], {})[0].reasoning, undefined,
    '列表：details 没给档位 → ModelOption.reasoning 缺省');
}

// ── 8. 动态模型必须能被路由采用（否则就是假控件） ────────────────
{
  const oc = findDef('opencode')!;
  const dynamic = 'opencode/glm-5.3-flash-free';
  ok(!oc.models!.includes(dynamic), '路由前置：这个模型确实不在静态白名单里（否则本段没意义）');

  setCatalogModelLookup((agentId, modelId) => agentId === 'opencode' && modelId === dynamic);
  eq(
    resolveModelForAgent('opencode', dynamic),
    dynamic,
    '路由：目录里存在的模型应被采用（不能被静默换成默认模型）'
  );
  eq(
    resolveModelForAgent('opencode', 'gpt-5.4'),
    oc.defaultModel!,
    '路由：目录里也没有的模型仍然回退默认（不认识的照旧拦下）'
  );
  eq(
    resolveModelForAgent('opencode', 'claude-sonnet-4'),
    oc.defaultModel!,
    '路由：平台默认模型仍然被拦下（原修复不回退）'
  );

  // 目录未加载 / 查表未注册时 fail-closed：宁可回退默认，也不塞来路不明的模型
  setCatalogModelLookup(null);
  eq(
    resolveModelForAgent('opencode', dynamic),
    oc.defaultModel!,
    '路由：查表未注册时回退默认（fail-closed）'
  );

  // qoder / codex 没有静态白名单，模型名是裸的（`Qwen3.8-Flash` / `gpt-6-sol`）。
  // 这类 Agent 走「只拦平台默认模型」那条分支：请求值必须原样透传，
  // 不能被换成任何默认值 —— 否则菜单里选的模型等于没生效。
  eq(
    resolveModelForAgent('qoder', 'Qwen3.8-Flash'),
    'Qwen3.8-Flash',
    '路由：qoder 的裸模型名原样透传'
  );
  eq(
    resolveModelForAgent('codex', 'gpt-6-sol'),
    'gpt-6-sol',
    '路由：codex 的裸模型名原样透传'
  );
  eq(
    resolveModelForAgent('qoder', 'claude-sonnet-4'),
    undefined,
    '路由：qoder 仍然拦下平台默认模型（那是历史遗留的错值）'
  );
}

// ── 9. 源码契约：目录必须真的接在调用链上 ───────────────────────
{
  const registrySrc = read('server/agents/registry.ts');
  ok(
    registrySrc.includes('getModelsForAgent(') && registrySrc.includes('mergeModelOptions('),
    '接线：registry.modelsFor 必须合并动态目录（否则列表又只剩白名单 4 条）'
  );
  ok(
    /async\s+modelsFor\(/.test(registrySrc),
    '接线：modelsFor 必须是异步的（目录加载要等 CLI/网络）'
  );

  const indexSrc = read('server/index.ts');
  // F0-02②：模型清单 / 凭据三端点已迁到 server/routes/*，接线判据改在
  // 「index + 分区文件」的合并源上跑 —— 否则路由一搬家，接线契约就整片假红。
  // 模型路由后来又从分区文件搬到了 custom-agents.ts，所以这里一并并入。
  const modelsRouteSrc = [indexSrc, read('server/routes/custom-agents.ts')].join('\n');
  const wiringSrc = [
    indexSrc,
    read('server/routes/model-catalog.ts'),
    read('server/routes/agent-credentials.ts'),
  ].join('\n');
  ok(
    modelsRouteSrc.includes('await registry.modelsFor('),
    '接线：/api/agents/:id/models 必须 await（漏了 await 会返回 Promise 序列化后的空对象）'
  );
  ok(
    indexSrc.includes('setCatalogModelLookup(isCatalogModel)'),
    '接线：启动时必须把目录查表注册进 model-routing'
  );
  ok(
    indexSrc.includes('ensureCatalogLoaded()'),
    '接线：启动时必须预热目录（否则首次打开菜单要等 2 秒 CLI）'
  );
  ok(
    /const definition = findDef\(agentId\)/.test(modelsRouteSrc) &&
      modelsRouteSrc.includes('definition?.defaultModel ?? (await getDefaultModelForAgent(agentId))'),
    '接口：默认模型 = 定义表里的（opencode）优先，其次是 CLI 自己声明的（codex 的 config.toml）'
  );
  const cacheSrc = read('server/model-cache.ts');
  const idxCode = stripComments(wiringSrc);
  const cacheEntry = topLevelFunctionBody(stripComments(cacheSrc), /export function invalidateAllModelCaches\(/);
  ok(
    cacheInvalidationContract(wiringSrc, cacheSrc),
    '接线：保存/清除凭据后必须作废目录（否则填完 Key 要等 24 小时才看见新模型）',
    '四条变更路径必须都走统一入口，且入口要清干净 catalog + 三层 SDK 缓存'
  );
  // 上面一条红了要能一眼看出断在哪一环，所以把同一判据拆细报出来。
  ok(/export function invalidateAllModelCaches\(/.test(cacheSrc),
    '接线：统一失效入口必须导出（ed2e8da 后不再内联在 index.ts）');
  ok(/^\s*invalidateCatalog\(\);/m.test(cacheEntry),
    '接线：统一入口必须作废 catalog 磁盘+内存缓存');
  ok(
    /^\s*cachedModels = \[\];/m.test(cacheEntry) &&
      /^\s*sdkDefaultModel = undefined;/m.test(cacheEntry) &&
      /^\s*sdkModelsProbedAt = 0;/m.test(cacheEntry),
    '接线：统一入口必须同时清三层 SDK 缓存（清单 / 默认模型 / 取数时刻）'
  );
  ok(/import\s*\{[^}]*invalidateAllModelCaches[^}]*\}\s*from\s*["']\.{1,2}\/model-cache\.js["']/.test(idxCode),
    '接线：index.ts / 分区路由必须从 model-cache.js 导入统一入口');
  for (const sig of CACHE_INVALIDATION_ROUTES) {
    ok(/^\s*invalidateAllModelCaches\(/m.test(routeBody(idxCode, sig)),
      `接线：${sig} 走统一失效入口（不是各清一半）`);
  }
  ok(!/^\s*invalidateCatalog\(/m.test(idxCode),
    '接线：index.ts / 分区路由不许绕过统一入口直接调 invalidateCatalog（会半失效）');

  // ★ 反向探针：把实现逐项改坏，判据必须变红，否则这条绿是放水放出来的。
  const brokenPairs: Array<[string, string, string]> = [
    ['统一入口不再作废 catalog', wiringSrc,
      cacheSrc.replace('  invalidateCatalog();', '  // 故意省略：半失效')],
    ['统一入口不清 SDK 清单', wiringSrc,
      cacheSrc.replace('  cachedModels = [];', '  cachedModels = cachedModels;')],
    ['统一入口不清 SDK 取数时刻', wiringSrc,
      cacheSrc.replace('  sdkModelsProbedAt = 0;', '  sdkModelsProbedAt = sdkModelsProbedAt;')],
    ['model-cache 没 import 真 invalidateCatalog', wiringSrc,
      cacheSrc.replace('import { invalidateCatalog } from "./agents/modelCatalog.js";', '')],
    ['分区路由没 import 统一入口',
      wiringSrc.replace(/import\s*\{[^}]*invalidateAllModelCaches[^}]*\}\s*from\s*["'][^"']*model-cache\.js["'];?/g, ''), cacheSrc],
    ['env 路径把调用注释掉（注释不能算接线）',
      wiringSrc.replace(
        "  invalidateAllModelCaches('POST /api/env 环境变量变更');",
        "  // invalidateAllModelCaches('POST /api/env 环境变量变更');"
      ), cacheSrc],
    ['保存凭据绕过统一入口',
      wiringSrc.replace('invalidateAllModelCaches(`saveCredential(${agentId})`);', 'invalidateCatalog();'), cacheSrc],
    ['刷新路由被改名（少一条路径）',
      wiringSrc.replace('app.post("/api/model-catalog/refresh"', 'app.post("/api/model-catalog/refresh-disabled"'), cacheSrc],
  ];
  // 探针自身也要自证：`String.replace` 找不到目标时会静默返回原文，
  // 那时「坏样本」其实是好样本，绿得毫无意义。
  ok(
    brokenPairs.every(([, i, c]) => i !== wiringSrc || c !== cacheSrc),
    '★ 反向探针有效性：8 份坏样本都真的改动过源码（replace 不许空转）'
  );
  const leaks = brokenPairs.filter(([, i, c]) => cacheInvalidationContract(i, c)).map(([label]) => label);
  ok(
    cacheInvalidationContract(wiringSrc, cacheSrc) && leaks.length === 0,
    '★ 反向探针：8 种半失效 / 注释冒充 / 绕过统一入口的坏实现都必须判红',
    `漏判：${leaks.join('、') || '无'}`
  );

  const routingSrc = read('server/model-routing.ts');
  ok(
    routingSrc.includes('catalogLookup?.('),
    '接线：模型路由必须查动态目录'
  );

  const catalogSrc = read('server/agents/modelCatalog.ts');
  ok(
    catalogSrc.includes("from '../paths.js'") && !catalogSrc.includes("from '../db.js'"),
    '隔离：目录模块不得 import db.js（否则离线验证会顺带打开真实数据库）'
  );

  // 三条 CLI 枚举源必须都在表里，且形态各自正确 —— 少一条就等于那个 Agent
  // 又退回「模型由 Agent 决定」，用户看到的就是「模型不全」。
  ok(
    catalogSrc.includes("cli: { bin: 'opencode', args: ['models'] }"),
    '来源：opencode 必须用 `opencode models` 枚举'
  );
  ok(
    catalogSrc.includes("cli: { bin: 'qodercli', args: ['--list-models'] }") &&
      catalogSrc.includes("format: 'qoder'"),
    '来源：qoder 必须用 `qodercli --list-models`（隐藏命令，光看 --help 发现不了）'
  );
  ok(
    catalogSrc.includes("cli: { bin: 'codex', args: ['debug', 'models'] }") &&
      catalogSrc.includes("format: 'codex-json'"),
    '来源：codex 必须用 `codex debug models`（藏在 debug 子命令下）'
  );
  ok(
    catalogSrc.includes('extraDirs:') && catalogSrc.includes('%USERPROFILE%\\\\.qoder\\\\bin\\\\qodercli'),
    '来源：qodercli 不在 PATH 里，必须给额外搜索目录（否则服务器进程里枚举直接失败）'
  );
  ok(
    catalogSrc.includes("(src.format ?? 'provider-model') !== 'provider-model'"),
    '分派：非 provider-model 形态必须走 buildListOptions（不拿 models.dev 硬拼元数据）'
  );
  ok(
    catalogSrc.includes('version: CACHE_VERSION') && catalogSrc.includes('parsed.version !== CACHE_VERSION'),
    '缓存：结构版本必须参与读写校验（否则旧缓存会让菜单缺显示名）'
  );

  // A74 之后模型菜单从 ChatInput 里搬进了独立组件（弹窗要自己管宽度与回显），
  // 断言必须跟着走 —— 指着 ChatInput 的话这两条会**永远通过**（因为文件里
  // 根本没有那个字符串），等于守卫失效。这正是「借界面文案当标志物」的变种：
  // 不是文案变了，是宿主文件变了。
  const modelPopupSrc = read('src/components/ModelSelectPopup.tsx');
  ok(
    modelPopupSrc.includes('m.tag') && modelPopupSrc.includes('tagStyle'),
    'UI：模型菜单必须渲染免费/付费角标'
  );
  ok(
    modelPopupSrc.includes('m.providerName'),
    'UI：模型菜单第二行必须标出 provider（97 条没有分组控件，靠它分辨来源）'
  );

  const appSrc = read('src/App.tsx');
  ok(appSrc.includes('data.defaultModel'), 'UI：初始模型必须取后端给的 defaultModel，而不是列表第一条');

  // WorkBuddy（SDK）走的是另一条链路：/api/models。它必须用 raw 接口，
  // 否则 credits / 中文简介 / 上下文又会被丢掉 —— 这就是 A57 的第二处同类缺陷。
  ok(
    indexSrc.includes('getAvailableModelsRaw()'),
    'SDK：/api/models 必须用 getAvailableModelsRaw（thin 接口只有 modelId+name）'
  );
  ok(
    indexSrc.includes('mapSdkModels('),
    'SDK：raw 清单必须经 mapSdkModels 映射出角标与说明'
  );
  ok(
    indexSrc.includes('sdkDefaultModel'),
    'SDK：默认模型应取 SDK 的 isDefault，而不是平台常量 claude-sonnet-4'
  );
}

{
  const routes = parseAcpModelConfigOptions([{ id: 'model', options: [
    { value: 'alpha', multiplier: '0.25×' },
    { value: 'beta', _meta: { creditMultiplier: 0 } },
    { value: 'gamma', billingMultiplier: '0.7x' },
  ] }]);
  const merged = mergeAcpModelOptions([
    { modelId: 'alpha', name: 'A' },
    { modelId: 'beta', name: 'B', multiplier: 1.5 },
    { modelId: 'delta', _meta: { billingMultiplier: 0 } },
    { modelId: 'epsilon', description: '2x speed', price: 3, multiplier: '2x speed' },
  ], routes);
  eq(merged.map(m => m.multiplier), ['0.25x', '1.5x', '0x', undefined, '0.7x'],
    'ACP：两种模型清单合并只补缺失倍率，保留零值，不猜速度或单价');
  eq(routes.map(routeToValue), ['alpha', 'beta', 'gamma'], 'ACP：倍率不影响模型路由值');
  const providerHints = mergeAcpModelOptions([
    { modelId: 'opaque', _meta: { providerId: 'Qwen' } },
    { modelId: 'other', providerName: 'DeepSeek', icon: 'https://example.invalid/icon' },
    { modelId: 'third', providerName: 'https://example.invalid/a' },
    { modelId: '  ' },
  ], []);
  eq(providerHints.map(m => [m.modelId, m.providerName]), [
    ['opaque', 'Qwen'], ['other', 'DeepSeek'], ['third', undefined],
  ], 'ACP：仅传入显式的服务商名称，过滤空 ID、URL，保留原始路由');
}

// ── 10. 源码契约：刷新入口（A59）────────────────────────────────
//
// 这一段的重点是「两套缓存都要作废」。只清 catalog 不清 cachedModels，
// 用户点完刷新会发现 opencode 变了、WorkBuddy 没变 —— 半截刷新比没有更糟。
{
  const catalogSrc = read('server/agents/modelCatalog.ts');
  ok(
    /export\s+function\s+getCatalogSummary/.test(catalogSrc),
    '刷新：必须导出 getCatalogSummary（设置页要知道各 Agent 枚举到几条）'
  );
  // P0 给早返回加了 `provenance: null`，旧断言钉整条字面量 ⇒ 假红。
  // 判据改成读函数体：零值早返回必须在，且函数体里不许有枚举调用。
  ok(
    honestEmptySummary(catalogSrc),
    '刷新：目录未加载时概况必须如实返回空，不能触发枚举',
    '读 getCatalogSummary 函数体，不钉会随字段增减而失效的整行字面量'
  );
  const summaryBody = topLevelFunctionBody(stripComments(catalogSrc), /export function getCatalogSummary\(/);
  ok(summaryBody.length > 0, '刷新：getCatalogSummary 函数体可定位（判据不是空跑）');
  ok(!/\b(?:loadCatalog|refreshCatalog)\s*\(/.test(summaryBody),
    '刷新：概况只读 state，绝不触发 CLI 枚举');
  const badSummaries: Array<[string, string]> = [
    ['早返回偷偷枚举', catalogSrc.replace(
      'if (!state) return { fetchedAt: 0, counts: {}, provenance: null };',
      'if (!state) { loadCatalog(false); return { fetchedAt: Date.now(), counts: {}, provenance: null }; }'
    )],
    ['早返回谎报时间', catalogSrc.replace('if (!state) return { fetchedAt: 0,', 'if (!state) return { fetchedAt: Date.now(),')],
    ['函数声明被摘掉', catalogSrc.replace('export function getCatalogSummary', 'function getCatalogSummary')],
  ];
  ok(badSummaries.every(([, s]) => s !== catalogSrc),
    '★ 反向探针有效性：3 份坏样本都真的改动过源码（replace 不许空转）');
  const summaryLeaks = badSummaries.filter(([, s]) => honestEmptySummary(s)).map(([label]) => label);
  ok(
    honestEmptySummary(catalogSrc) && summaryLeaks.length === 0,
    '★ 反向探针：偷偷枚举 / 谎报时间 / 声明被摘掉都必须判红',
    `漏判：${summaryLeaks.join('、') || '无'}`
  );

  const indexSrc = read('server/index.ts');
  // F0-02②：两个模型清单路由已迁到 server/routes/model-catalog.ts。
  const catalogRouteSrc = read('server/routes/model-catalog.ts');
  ok(
    /app\.get\("\/api\/model-catalog"/.test(catalogRouteSrc),
    '刷新：必须有 GET /api/model-catalog（读概况，不跑 CLI）'
  );
  ok(
    /app\.post\("\/api\/model-catalog\/refresh"/.test(catalogRouteSrc),
    '刷新：必须有 POST /api/model-catalog/refresh'
  );
  ok(
    /async function loadSdkModels\(/.test(indexSrc),
    '刷新：SDK 清单必须抽成 loadSdkModels，GET 与刷新共用同一条路径'
  );

  // 抓 refresh 处理体：从 POST 路由到下一个 app. 定义为止
  const refreshBody = catalogRouteSrc.slice(
    catalogRouteSrc.indexOf('app.post("/api/model-catalog/refresh"'),
    catalogRouteSrc.indexOf('app.post("/api/model-catalog/refresh"') + 1800
  );
  // `ed2e8da` 之后两套缓存的清理归统一入口：刷新路由必须调到它，且
  // `model-cache.ts` 里那个入口必须真清干净（不是只把函数名换掉）。
  ok(
    /^\s*invalidateAllModelCaches\(/m.test(refreshBody),
    '刷新：必须作废 catalog 磁盘+内存缓存（走统一失效入口）'
  );
  const refreshCacheEntry = topLevelFunctionBody(
    stripComments(read('server/model-cache.ts')), /export function invalidateAllModelCaches\(/
  );
  ok(
    /^\s*cachedModels = \[\];/m.test(refreshCacheEntry) &&
      /^\s*sdkDefaultModel = undefined;/m.test(refreshCacheEntry) &&
      /^\s*sdkModelsProbedAt = 0;/m.test(refreshCacheEntry) &&
      /^\s*invalidateCatalog\(\);/m.test(refreshCacheEntry),
    '刷新：必须同时作废 SDK 清单缓存（否则 WorkBuddy 不刷新）'
  );
  ok(refreshBody.includes('loadSdkModels(true)'), '刷新：SDK 清单必须以 force 重取');
  ok(refreshBody.includes('loadCatalog(true)'), '刷新：目录必须以 force 重枚举');
  ok(refreshBody.includes('tookMs'), '刷新：必须回报耗时（前端据此判断这是慢操作）');

  const settingsSrc = read('src/components/SettingsPage.tsx');
  ok(
    read('src/components/SettingsNavigation.tsx').includes("'[data-model-catalog]'") &&
      settingsSrc.includes("raw === 'models'") && settingsSrc.includes('data-native-models-tab') &&
      settingsSrc.includes('nativeModels && (') && settingsSrc.includes('<ModelCatalogSettings'),
    '刷新：账号与模型须提供本机模型页并支持原有链接'
  );
  ok(
    settingsSrc.includes('onModelsRefreshed'),
    '刷新：设置页必须把刷新结果往上传（否则菜单不会重取）'
  );

  const panelSrc = read('src/components/ModelCatalogSettings.tsx');
  ok(
    /api\.post\(\s*['"]\/api\/model-catalog\/refresh['"]/.test(panelSrc),
    '刷新：按钮必须真的 POST（长个按钮不算）'
  );
  ok(
    panelSrc.includes('workbuddy') && panelSrc.includes('workbuddyCount'),
    '刷新：两个接口的 WorkBuddy 字段名不同，必须都认（否则刷新后那行变「—」）'
  );
  ok(
    panelSrc.includes('data-model-catalog-refresh'),
    '刷新：按钮需要稳定的测试钩子'
  );
  // T6-1 后续：CLI 类行展开也要能看到真实模型名，不再只给条数。
  // 钉行为：① 走与聊天菜单同源的 /api/agents/:id/models（WorkBuddy 例外走 /api/models）；
  // ② 名字列表有稳定钩子；③ 刷新后展开区缓存被作废，不能拿旧名字冒充新结果。
  ok(
    /\/api\/agents\/\$\{encodeURIComponent\(agentId\)\}\/models/.test(panelSrc) &&
      panelSrc.includes("models?catalog=native") && panelSrc.includes("'/api/models'"),
    '展开：CLI 与 WorkBuddy 两条模型名接口都要接（与聊天菜单同源）'
  );
  ok(
    panelSrc.includes('data-catalog-model'),
    '展开：模型名列表需要稳定的测试钩子'
  );
  ok(
    /id:\s*['"]qoder-cn['"]/.test(panelSrc),
    '目录：qoder-cn 必须出现在设置页模型清单里（独立账号，不能只列国际版）'
  );
  ok(
    /detailEpoch\.current\s*\+=\s*1/.test(panelSrc) && /setDetails\(\{\}\)/.test(panelSrc),
    '刷新：展开区模型名缓存必须作废（否则刷新后还是旧名字）'
  );
  const catalogHeaderSrc = panelSrc.slice(0, panelSrc.indexOf('{rows.map'));
  ok(
    catalogHeaderSrc.includes('data-catalog-header') &&
      !/t\(\s*['"]settings\.models\.colSource['"]\s*\)/.test(catalogHeaderSrc),
    '列表：主表只有 Agent 名与模型数，不再显示枚举来源列'
  );
  ok(
    panelSrc.includes('data-catalog-source={row.id}') && panelSrc.includes('t(row.sourceKey)'),
    '来源：折进展开明细而不是彻底丢失（命令原文仍留在悬停 title）'
  );
  const zhI18n = read('src/i18n/zh.ts');
  const enI18n = read('src/i18n/en.ts');
  ok(
    zhI18n.includes("'settings.models.unverified'") && enI18n.includes("'settings.models.unverified'"),
    '展开：未验证角标中英文案都必须存在'
  );

  const appSrc = read('src/App.tsx');
  /* 认「这个 effect 的依赖数组里同时有 currentAgentId 与 modelsEpoch」，
     **不绑死字面写法**。
     A162 给这个 effect 补了 `setSelectedModel` 依赖（切 Agent 时要一并清掉
     上一个 Agent 的选中值），实际是 `[currentAgentId, modelsEpoch, setSelectedModel]`。
     旧断言写死了 `[currentAgentId, modelsEpoch]` 的精确文本，于是从 `e452f38`
     起这条一直是红的 —— 链路是通的，红的是断言绑死了形式。
     （同类问题在 A162 修过一次：`verify:a132` 只认 `expiresAt: Date.now() + …`
      这一种写法，改走桥接后就红。） */
  const modelEffectDeps =
    (appSrc.match(/\},\s*\[[^\]]*modelsEpoch[^\]]*\]\s*\)/g) ?? []).join('\n');
  ok(
    /currentAgentId/.test(modelEffectDeps),
    '刷新：模型列表 effect 必须依赖 modelsEpoch（否则刷完回到会话菜单还是旧的）'
  );
  ok(
    appSrc.includes('onModelsRefreshed') && appSrc.includes('fetchModels()'),
    '刷新：App 必须同时重取 SDK 清单（WorkBuddy 走 useModels 那份）'
  );
}

// ── 11. 源码契约：qoder 只补「实测路由通过」的模型（A61）──────────────────
//
// CLI 的 `--list-models` 只吐 Default + Custom（3 条），官方 IDE 选择器有 15 条。
// 补齐的准入标准必须是**实测 `-m <name>` 路由通过**，不是把 GUI 的表搬过来 ——
// 那张表里混着 CLI 明确不认的历史/预览条目，塞进去就是「点了就报错」的假控件。
{
  const catalogSrc = read('server/agents/modelCatalog.ts');
  const extraBlock = catalogSrc.slice(
    catalogSrc.indexOf('const QODER_VERIFIED_EXTRA'),
    catalogSrc.indexOf('function mergeQoderVerifiedExtras')
  );

  ok(
    /QODER_VERIFIED_EXTRA/.test(catalogSrc) && catalogSrc.includes('mergeQoderVerifiedExtras'),
    'qoder：必须存在「实测补充清单」常量与合并函数'
  );
  // 判定依据写在常量上方的注释里（后人要能复核这些名字为什么在名单里）
  const rationaleBlock = catalogSrc.slice(
    catalogSrc.indexOf('Qoder：CLI 只吐 3 条'),
    catalogSrc.indexOf('const QODER_VERIFIED_EXTRA')
  );
  ok(
    rationaleBlock.includes('You\'ve reached your credit usage limit'),
    'qoder：必须记录判定依据的原文（否则后人无法复核这些名字为什么在名单里）'
  );
  ok(
    rationaleBlock.includes('is not available right now') && rationaleBlock.includes('GLM-5.2'),
    'qoder：必须记录 CLI 明确不认的名字（防止有人顺手把全表补进来）'
  );
  ok(
    extraBlock.includes('Qwen3.8-Max') && extraBlock.includes('GLM-5.3'),
    'qoder：补充清单应包含两个已实测可路由的模型'
  );

  // 四个「CLI 明确不认」的名字绝不允许出现在补充清单里
  for (const bad of ['GLM-5.2', 'Qwen3.5-Plus', 'Qwen3.8-Max-Preview', 'Qwen3.7-Max']) {
    ok(
      !new RegExp(`id:\\s*'${bad}'`).test(extraBlock),
      `qoder：${bad} 实测不可路由，不许进补充清单（点了就是报错的假控件）`
    );
  }

  const qoderMerge = catalogSrc.slice(
    catalogSrc.indexOf('function mergeQoderVerifiedExtras'),
    catalogSrc.indexOf('function mergeQoderVerifiedExtras') + 700
  );
  ok(
    /entries\.some\(e => e\.id === extra\.id\)/.test(qoderMerge),
    'qoder：合并时必须去重（官方哪天自己吐了就会出现两条同名）'
  );
  ok(
    /entries\.push\(\{ \.\.\.extra \}\)/.test(qoderMerge),
    'qoder：补充项追加在尾部（CLI 给的三条是账号自己的，应排前面）'
  );

  // 合并必须只发生在**国际版 qoder** 分支里。写成「允许块体」而不是钉死一行代码：
  // qoder 分支现在还要顺手给全部条目挂档位（A62），代码形状早晚会变，
  // 断言该守的是「谁调、在哪调」，不是「调用的那一行长什么样」。
  //
  // A76 之后条件多了一个 `agentId === 'qoder'`：`qoder-cn` 用同一个解析器，
  // 但它是**独立账号体系**，那几个「实测路由通过」的结论是在国际版账号上得到的，
  // 搬到 CN 上就是编数据。所以这里同时守住「必须收窄到 agentId」。
  ok(
    /if \(format === 'qoder' && agentId === 'qoder'\) \{[\s\S]{0,200}?mergeQoderVerifiedExtras\(entries\);/.test(
      catalogSrc
    ),
    'qoder：合并只发生在国际版 qoder 分支（qoder-cn 是独立账号，不能搬实测结论）'
  );
  ok(
    !/format === 'codex-json'\)[\s\S]{0,160}?mergeQoderVerifiedExtras/.test(catalogSrc) &&
    !/format === 'provider-model'[\s\S]{0,160}?mergeQoderVerifiedExtras/.test(catalogSrc),
    'qoder：合并绝不能泄漏到 codex / opencode 分支'
  );
  ok(
    !/tag:|multiplier:/.test(catalogSrc.slice(catalogSrc.indexOf('const QODER_VERIFIED_EXTRA'), catalogSrc.indexOf('function mergeQoderVerifiedExtras'))),
    'qoder：补充模型不标价格/角标（倍率在私有 catalog-v7 里，拿不到就不猜）'
  );

  // 行为契约：常量挂着不调用等于没做。只数 refreshCatalog 体内的调用次数，
  // 不规定那一行的写法（同上）。
  const refreshBody = catalogSrc.slice(
    catalogSrc.indexOf('async function enumerateSource'),
    catalogSrc.indexOf('function readSource(')
  );
  ok(
    (refreshBody.match(/mergeQoderVerifiedExtras\(entries\)/g) ?? []).length === 1,
    'qoder：单成员与整目录共用的枚举逻辑必须调用合并函数'
  );
}

// ── 12. 源码契约：思考强度档位（A62）────────────────────────────
// 这一节盯三件事，都是用户明令的「不能造假」：
//   ① 档位只能来自官方（CLI 报错原文 / CLI JSON / 官方文案表），不能有我们编的值；
//   ② 拿不到档位的模型必须没有 `reasoning`（没有 = 前端不摆控件）；
//   ③ 前端只在模型真有档位表时渲染下拉 —— 摆一个传不下去的选择器就是假控件。
{
  // ① 值域与来源
  const catalogSrc = read('server/agents/modelCatalog.ts');
  ok(
    /QODER_REASONING_LEVELS[\s\S]{0,900}?ultracode/.test(catalogSrc),
    'A62：qoder 档位表必须含 ultracode（CLI 报错原文里的第 8 档，漏一个就是残缺表）'
  );
  ok(
    /default_reasoning_level/.test(catalogSrc) && /supported_reasoning_levels/.test(catalogSrc),
    'A62：codex 档位必须取自 CLI JSON 的官方字段，不是我们拍的'
  );
  ok(
    /levels\.some\(l => l\.value === declared\)/.test(catalogSrc),
    'A62：codex 默认档必须校验在 supported 列表内（否则前端预设一个不支持的档位）'
  );
  ok(
    /CODEX_REASONING_LABEL\[item\.effort\] \?\? item\.effort/.test(catalogSrc),
    'A62：没见过的 effort 值保留英文原文，不硬造中文'
  );

  // ② 没有档位 → 没有字段（而不是空数组 / 猜一个）
  ok(
    /return undefined;/.test(catalogSrc) && /levels\.length === 0\) return undefined/.test(catalogSrc),
    'A62：档位列表为空时必须返回 undefined（空数组会让前端摆一个空下拉）'
  );
  ok(
    /if \(!Array\.isArray\(m\.supported_reasoning_levels\)/.test(catalogSrc),
    'A62：模型没给 supported_reasoning_levels 时整个 reasoning 缺省'
  );
  ok(
    /e\.reasoning \?\?= qoderReasoning\(\)/.test(catalogSrc),
    'A62：qoder 分支必须给全部条目挂上全局档位表（用 ??= 让解析器优先）'
  );

  // ③ 前端的渲染纪律
  const chatInputSrc = read('src/components/ChatInput.tsx');
  ok(
    /reasoning=\{reasoning\?\.levels\.length && onReasoningEffortChange \? \{/.test(chatInputSrc),
    'A62：ChatInput 的下拉必须挂在 reasoning.levels 上（没有档位表就不渲染）'
  );
  ok(
    /const reasoning = !isGroup && onReasoningEffortChange/.test(chatInputSrc),
    'A62：群聊没有单一模型，不能摆档位下拉（每个成员的档位表不同）'
  );
  ok(
    /const activeEffort = reasoning\?\.levels\.find\(level => level\.value === reasoningEffort\)/.test(chatInputSrc) &&
      chatInputSrc.includes('label={activeEffort?.label}') &&
      read('src/components/ModelSelectPopup.tsx').includes("const text = label ?? t('chat.input.default')"),
    'A62：档位表里没有的已存值显示成「默认」，不谎报一个其实不在表里的档位'
  );

  ok(
    read('src/pages/ChatPage.tsx').includes('onReasoningEffortChange(currentSession.id, v)'),
    'A62：新会话的推理档位沿用输入框控件和会话设置'
  );

  // 落库：列必须真实存在，否则前端存了也白存
  const dbSrc = read('server/db.ts');
  ok(
    /ensureColumn\('sessions', 'reasoning_effort', 'reasoning_effort TEXT'\)/.test(dbSrc),
    'A62：sessions.reasoning_effort 必须有迁移（老库不给迁移，档位刷新后就丢）'
  );
  ok(
    /reasoning_effort: bind\?/.test(dbSrc) || /bind\(session\.reasoning_effort\)/.test(dbSrc),
    'A62：createSession 必须把档位真的写进库'
  );
  ok(
    /updates\.reasoning_effort !== undefined/.test(dbSrc),
    'A62：updateSession 必须能改档位（null = 清空，与 undefined 不同语义）'
  );
}

{
  const models = parseGeminiModels(JSON.stringify([
    { modelId: 'auto', displayName: 'Auto', description: 'Choose automatically' },
    { id: 'gemini-3.5-flash', name: 'Flash' }, { modelId: 'auto' }, null, { id: 12 }, {},
  ]));
  eq(models.map(m => m.id).join(','), 'auto,gemini-3.5-flash', 'Gemini 枚举保留顺序，兼容 id 并去重');
  eq(models[0]?.name, 'Auto', 'Gemini 使用 CLI 的显示名称');
  eq(parseGeminiModels('login required').length, 0, 'Gemini 异常输出不能被当成模型');
  const response = JSON.stringify({ data: [
    { id: 'doubao-text', domain: 'VLM', task_type: ['TextGeneration'], modalities: { output_modalities: ['text'] } },
    { id: 'doubao-text' }, { id: 'kimi-chat' }, { id: 'vector', domain: 'Embedding' },
    { id: 'image', modalities: { output_modalities: ['image'] } }, { id: 'seedance-2' },
  ] });
  eq(parseModelIds(response, 'openai', true).join(','), 'doubao-text,kimi-chat', '内置 HTTP 清单去重，只保留对话模型');
  eq(parseModelIds(response, 'openai').length, 5, '不改变通用服务商的模型清单');
}

// ── 6. cursor 枚举（A151）：行尾括号不一定是状态 ──────────────────
{
  const stdout = [
    'Available models',
    '',
    'auto - Auto (current, default)',
    'gpt-5.3-codex-low - Codex 5.3 Low',
    'claude-fable-5-thinking-high - Claude Fable 5 1M Thinking (NO ZDR)',
    'gpt-5.2 - GPT-5.2 (current)',
    'gpt-5.2 - GPT-5.2', // 重复 id
    'Error: not logged in',
    'Tip: use --model <id> (or /model <id> in interactive mode) to switch.',
  ].join('\n');

  const entries = parseCursorModels(stdout);
  eq(entries.map(e => e.id), ['auto', 'gpt-5.3-codex-low', 'claude-fable-5-thinking-high', 'gpt-5.2'], 'A151：cursor 解析只留真模型（表头/Tip/报错行全丢）');
  eq(entries[0]?.name, 'Auto', 'A151：行尾 (current, default) 是状态标记，从显示名里剥掉');
  eq(
    entries[2]?.name,
    'Claude Fable 5 1M Thinking (NO ZDR)',
    'A151：(NO ZDR) 是显示名的一部分，不能被当成状态剥掉'
  );
  eq(entries[3]?.name, 'GPT-5.2', 'A151：只带 (current) 的行同样剥状态');
  eq(parseCursorDefaultModel(stdout), 'auto', 'A151：标 default 的那条就是 CLI 自己的默认模型');
  eq(parseCursorDefaultModel('Available models\n\nauto - Auto (current)\n'), undefined, 'A151：没有 default 标记时不猜默认模型');
  eq(parseCursorModels('').length, 0, 'A151：空输出不产生条目');

  /* 路由采纳：cursor 没有静态白名单，走「非平台默认模型就透传」那条分支。
     钉住它，是因为「菜单能选、发出去被换成默认」正是这类目录最典型的假控件。 */
  setCatalogModelLookup((agentId, modelId) => agentId === 'cursor' && modelId === 'gpt-5.3-codex-low');
  eq(resolveModelForAgent('cursor', 'gpt-5.3-codex-low'), 'gpt-5.3-codex-low', 'A151：cursor 目录里的模型必须被路由采纳');
  setCatalogModelLookup(null);
}

// ── 7. 目录覆盖契约：有 ctx.model 的 CLI Agent 必须被显式处置 ──────
//
// 这条是 A151 的根因闸门。cursor 官方一直有 `cursor-agent models`
// （本机实测 270 条），但 `CATALOG_SOURCES` 是手写的，没人加就永远显示
// 「模型由 Agent 决定」—— 与当初 opencode 那个 bug 同一个形态。
//
// 判据不是「记住加 cursor」，而是「**每个**会传模型的 Agent 都得有一个去处」：
// 要么接进目录，要么在下面这张表里写明为什么不接。新增 Agent 时漏了这一步，
// 这条就会红。
{
  const catalogSrc = read('server/agents/modelCatalog.ts');
  const defsSrc = read('server/agents/definitions.ts');

  // CATALOG_SOURCES 的键：形如 `  opencode: {`（缩进两格、单引号或裸标识符）
  const sourcesBlock = catalogSrc.slice(
    catalogSrc.indexOf('const CATALOG_SOURCES'),
    catalogSrc.indexOf('const QODER_VERIFIED_EXTRA')
  );
  const inCatalog = new Set(
    [...sourcesBlock.matchAll(/^ {2}'?([a-z][a-z0-9-]*)'?: \{/gm)].map(m => m[1] as string)
  );
  ok(inCatalog.has('cursor'), 'A151：cursor 已接进 CATALOG_SOURCES', [...inCatalog].join(','));
  ok(inCatalog.has('gemini'), 'Gemini 优先读取 CLI 的 JSON 清单');
  ok(inCatalog.has('pi'), 'pi 已接进 CATALOG_SOURCES（--list-models 实测可用）');
  ok(inCatalog.has('opencode') && inCatalog.has('qoder') && inCatalog.has('codex'), '既有三个来源仍在');

  /* 有意不接目录的，必须写明原因。**这张表本身就是文档** ——
     P3 之后，凡是「接受 --model 但没有枚举命令」的都在界面上走**手动填名字**
     （见 agentAcceptsModel），所以这里写的是「为什么枚举不出来」，
     不是「为什么界面上什么都没有」。 */
  const NO_ENUMERATION: Record<string, string> = {
    claude: 'claude 无枚举命令；且本机 native binary 缺失，CLI 直接报错 ⇒ 走手动填',
    antigravity: '模型由官方 ACP session/new 的 configOptions 发现，不走静态目录',
    kimicli: 'kimi 只有 -m，无枚举命令；默认模型从 ~/.kimi-code/config.toml 只读（2026-11-15 实测）',
    hermes: 'hermes 没有 cli 通道（走 ACP），无法传 --model',
    kimicode: 'kimicode 没有 cli 通道，无法传 --model',
    'deepseek-harness': 'DSH 没有 cli 通道（走 ACP）；模型来自 session/new 的 configOptions 现发现（session-config source）+ 用户自定义路由，不走静态目录',
    zcode: 'zcode 无 --model、无枚举命令；自定义 provider 模型从 ~/.zcode/v2/provider_config.json 读，按轮临时 overlay 切换，账号套餐与登录仍在 ZCode 管理',
    workbuddy: 'SDK 清单（sdk-models + 官方产品配置），不走 CLI 枚举',
    doubao: 'http 通道，模型由用户在设置里填',
    deveco: '模型是 CLI 内置的 deveco/* 两条（GLM-5.3 / DeepSeek-V4.1-Flash-1017），没有列表枚举命令 ⇒ 走定义里的 models',
    'grok-build': 'grok 接受 -m，但未找到模型枚举命令（2026-12-01 调研）⇒ 走手动填',
    'devin-cli': '模型来自 ACP session/new 的 configOptions 现发现，不走静态目录',
    'codebuddy-code': '模型来自 ACP session/new 的 configOptions 现发现，不走静态目录',
    'mimo-desktop': '桌面会话控制模型，MCP 网关不提供模型清单或按轮切换。',
    'mimo-code': '模型来自 ACP session/new 的 configOptions 现发现，不走静态目录',
    'minimax-code': '模型来自 ACP session/new 的 configOptions 现发现，不走静态目录',
    'glm-acp-agent': '模型来自 ACP session/new 的 configOptions 现发现，不走静态目录',
    'muse-code': '模型来自 ACP session/new；尚未实测客户端切换模型是否生效，模型选择权先留在 Agent 侧',
  };

  const declared = [...defsSrc.matchAll(/^ {6}id: '([a-z][a-z0-9-]*)',$/gm)].map(m => m[1] as string);
  ok(declared.length >= 15, '定义表里数得出 Agent 清单', `${declared.length} 条`);

  for (const id of declared) {
    if (RETIRED_AGENT_IDS.includes(id)) continue;
    const handled = inCatalog.has(id) || id in NO_ENUMERATION;
    ok(handled, `A151：${id} 既没接目录、也没在 NO_ENUMERATION 里说明原因`);
  }
  /* 反向：NO_ENUMERATION 里不许留已经接进目录的（否则两份事实会分叉） */
  for (const id of Object.keys(NO_ENUMERATION)) {
    ok(!inCatalog.has(id), `A151：${id} 已接目录，不该再留在 NO_ENUMERATION`);
  }
}

// ── 8. 配置清单（A151）：读配置 → 接口透出 → 界面按次切换 ──────────
//
// zcode 那条路有三段，任何一段断了都表现为「界面还是那句话」：
//   ① `agentConfigModels.ts` 读它自己的配置（只读，一个字都不写回）；
//   ② `/api/agents/:id/models` 把来源、可切换性与说明原样透出去（可切换性缺省 false）；
//   ③ `ChatInput` / `ModelSelectPopup` 据此决定行能否点击。
// 单测只钉得住 ①，所以 ②③ 用源码契约钉。
{
  const routeSrc = [read('server/index.ts'), read('server/routes/custom-agents.ts')].join('\n');
  const inputSrc = read('src/components/ChatInput.tsx');
  const popupSrc = read('src/components/ModelSelectPopup.tsx');
  const cfgSrc = read('server/agents/agentConfigModels.ts');

  ok(/readAgentConfigModels/.test(routeSrc), 'A151：模型接口要问一次 Agent 自己的配置');
  /* 可切换性由配置读取层自己声明：缺省 false；
     ZCode（按轮临时 overlay）与 Kimi Code（--model）才显式给 true。 */
  ok(/fromConfig\.selectable\s*\?\?\s*false/.test(routeSrc) && /selectable[,:]/.test(routeSrc),
    'A151：清单可切换性由配置读取层声明（缺省只读）');
  ok(/source:\s*"agent-config"/.test(routeSrc), 'A151：配置清单的来源标记为 agent-config');
  ok(/note:\s*fromConfig\.note/.test(routeSrc), 'A151：配置清单的切换边界说明要原样透出');

  ok(/modelSource\?\.selectable\s*\?\?\s*true/.test(inputSrc), 'A151：ChatInput 认 selectable（不传按可选处理）');
  /* P3 之后这条多了条件：手动模式没有列表但**能改**，不能被判成只读；
     本机配置里发现的可选组（configuredModels）同样不该把浮层判成只读。 */
  ok(/readonly=\{!canPickModel && !canPickConfigured && !manualModel\}/.test(inputSrc),
    'A151：不可选清单才传给浮层 readonly（手动与配置可选组除外）');
  ok(/data-model-popup-note/.test(popupSrc), 'A151：不可选浮层底部要有一句解释');
  ok(/onClick=\{readonly \? undefined/.test(popupSrc), 'A151：不可选行不许绑定点击');
  ok(/data-model-current/.test(popupSrc), 'A151：不可选清单要标出「当前用的是哪条」');

  ok(/\.zcode/.test(cfgSrc) && /provider_config\.json/.test(cfgSrc), 'A151：zcode 读的是它自己的配置目录');
  ok(!/apiKey/.test(cfgSrc.replace(/\/\*[\s\S]*?\*\//g, '')), 'A151：读配置时不许碰 apiKey 字段');

  /* 只读纪律（用户明确要求：不代写第三方配置文件）：
     ① 这个模块一个字都不许写回 `~/.zcode` / `~/.kimi-code`；
     ② ZCode 显式声明 selectable:true —— 切换靠 `shared-providers.ts` 的临时
        personal overlay 按轮传给子进程，不改写 ZCode 自己的配置；
     ③ Kimi 显式 true —— 它的 `--model` 真生效，只读的只是「默认值」。 */
  ok(!/writeFile|appendFile|createWriteStream|renameSync|unlinkSync/.test(cfgSrc),
    'A151：读配置的模块不许写回第三方配置（只读）');
  const zcodeBody = cfgSrc.slice(
    cfgSrc.indexOf('export function readZcodeModels'),
    cfgSrc.indexOf('export function readKimiModels')
  );
  ok(zcodeBody.length > 0 && /selectable:\s*true/.test(zcodeBody),
    'A151：zcode 声明 selectable:true（按次临时 overlay 切换）');
  ok(/ZCODE_NATIVE_MODEL/.test(zcodeBody) && /encodeZcodeModelId/.test(zcodeBody),
    'A151：zcode 清单保留「跟随 ZCode 设置」并用复合键区分同名模型');
  ok(/不改写/.test(zcodeBody), 'A151：zcode 说明切换不改写自己的设置');
  ok(/selectable:\s*true/.test(cfgSrc.slice(cfgSrc.indexOf('export function readKimiModels'))),
    'A151：kimi 声明 selectable:true（--model 生效，只读的是配置里的默认值）');
}

// ── 9. 可用性标定（A151 / P2）：判据只认 CLI 原文 ──────────────────
//
// 这一段守的是「别把不能用的模型摆进菜单」。三档判定的**顺序**本身就是
// 一条约束：被静默替换的那次调用退出码也是 0、也有回复（回复来自被换上的
// 模型），先判 `ok` 就会把假控件判成可用。
{
  // ① 静默替换：名字无效。这条必须压过「退出码 0 + 有回复」
  eq(
    classifyProbe('已经帮你回答了', 'Warning: Model "Qwen3.7-Plus" is not available right now; using "qfmodel" instead.', 0, false).verdict,
    'invalid',
    'A151：被静默替换的模型判 invalid（哪怕退出码是 0、也有回复）'
  );
  // ② 没额度 ≠ 名字无效：路由通了，只是账号额度用完 —— 该显示
  eq(
    classifyProbe('', "You've reached your credit usage limit", 1, false).verdict,
    'routed',
    'A151：额度用尽判 routed（名字有效、路由已通过，菜单里该有它）'
  );
  // ③ 真跑通
  eq(classifyProbe('OK', '', 0, false).verdict, 'ok', 'A151：退出码 0 且有回复判 ok');
  // ④ 超时 / 认不出的输出：不猜
  eq(classifyProbe('', '', null, true).verdict, 'unknown', 'A151：超时判 unknown（不猜成可用）');
  eq(classifyProbe('some noise', '', 1, false).verdict, 'unknown', 'A151：认不出的输出判 unknown');
  // ⑤ 证据要留原文（用户要能自己判断是账号问题还是名字问题）
  const inv = classifyProbe('', 'Model "X" is not available right now; using "Y" instead.', 0, false);
  ok(!!inv.evidence && inv.evidence.includes('not available right now'),
    'A151：invalid 的 evidence 是 CLI 原文', String(inv.evidence));

  // ⑥ 合并：三档处置各一条，且 CLI 自己列的那几条永远 verified:true
  const now = 1_700_000_000_000;
  const base = [{ modelId: 'Default', name: 'Default' }, { modelId: 'Custom', name: 'Custom' }];
  const extras = [
    { modelId: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash' },
    { modelId: 'Qwen3.7-Plus', name: 'Qwen3.7-Plus' },
    { modelId: 'Never-Probed', name: 'Never-Probed' },
  ];
  const verdicts: Record<string, AvailabilityRecord> = {
    'GLM-5.3-Flash': { verdict: 'routed', at: now - 1000 },
    'Qwen3.7-Plus': { verdict: 'invalid', at: now - 1000 },
  };
  const merged = mergeOfficialExtras(base, extras, verdicts, now);
  eq(merged.models.map(m => m.modelId), ['Default', 'Custom', 'GLM-5.3-Flash', 'Never-Probed'],
    'A151：invalid 的模型不进菜单，routed / 未标定的进');
  eq(merged.dropped, ['Qwen3.7-Plus'], 'A151：被丢掉的要能说清是哪一条');
  eq(merged.unverified, ['Never-Probed'], 'A151：没标过的单独列出来（界面据此标「未验证」）');
  ok(merged.models.find(m => m.modelId === 'GLM-5.3-Flash')?.verified === true,
    'A151：标定通过的 verified:true（「未验证」角标要消失）');
  ok(merged.models.find(m => m.modelId === 'Never-Probed')?.verified === false,
    'A151：没标过的 verified:false');
  // ⑦ 过期的判定不算数：账号套餐会变，结论不能永久有效
  const stale = mergeOfficialExtras(base, extras, {
    'Qwen3.7-Plus': { verdict: 'invalid', at: now - 8 * 24 * 3600 * 1000 },
  }, now);
  ok(stale.models.some(m => m.modelId === 'Qwen3.7-Plus'),
    'A151：超过 7 天的判定作废，模型回到「未验证」而不是继续被藏起来');
  ok(stale.unverified.includes('Qwen3.7-Plus'), 'A151：作废后要重新标成未验证');

  // ⑧ 官方文案表：档位词不是模型
  //
  // 真实数据里**元数据键一律带点**（`.description` / `.markdownDescription` /
  // `.teams.markdownDescription` / `.functionSwitch.highspeed.description`），
  // 裸的 `modelSelector.item.<slug>` 才是显示名 —— 所以夹具按真实形状写，
  // 别用现实里不存在的 `item.note` 去测（那测的是我自己编的契约）。
  const texts = parseOfficialModelTexts({
    'modelSelector.item.efficient': '经济',
    'modelSelector.item.fast': '快速',
    'modelSelector.item.auto': 'Auto',
    'modelSelector.item.glm': 'GLM-5.3-Flash',
    'modelSelector.item.glm.description': '智谱旗舰',
    'modelSelector.item.glm.markdownDescription': '智谱旗舰（md）',
    'modelSelector.item.glm.functionSwitch.highspeed.description': '速度提升 6x',
  });
  eq(texts.map(m => m.modelId), ['GLM-5.3-Flash'], 'A151：官方文案表里档位词被过滤，只留真模型');
  eq(texts[0]?.description, '智谱旗舰', 'A151：官方文案表的 description 一并取到');

  // ⑨ 源码契约：三段接线少一段，界面就还是「模型由 Agent 决定」
  const routeSrc2 = [read('server/index.ts'), read('server/routes/custom-agents.ts')].join('\n');
  const popupSrc2 = read('src/components/ModelSelectPopup.tsx');
  const inputSrc2 = read('src/components/ChatInput.tsx');
  const chatSrc = read('src/pages/ChatPage.tsx');
  const appSrc = read('src/App.tsx');
  ok(/\/api\/agents\/:agentId\/models\/probe/.test(routeSrc2), 'A151：标定接口存在');
  ok(/mergeOfficialExtras/.test(routeSrc2), 'A151：模型接口按标定结果过滤官方清单');
  ok(/\(agentId === "qoder" \|\| agentId === "qoder-cn"\)\s*&&\s*models\.length === 0/.test(routeSrc2),
    'A151：Qoder CLI 已返回实时清单时，不再把官方历史文案表叠加进来');
  ok(/onSelectUnverified/.test(popupSrc2) && /verified === false/.test(popupSrc2),
    'A151：浮层对「未验证」行先标定再选中');
  ok(/onSelectUnverified/.test(inputSrc2) && /onSelectUnverified/.test(chatSrc),
    'A151：标定回调要从 ChatPage 透到浮层（少一跳就永远不触发）');
  ok(/models\/probe/.test(read('src/agentModels.ts')) && /await probeAgentModel/.test(appSrc) && /if \(result.ok\) setModelsEpoch/.test(appSrc),
    'A151：标定成功后要重取清单（只改本地 state，刷新一次角标又回来）');
}

// ── 10. 手动填模型名（A151 / P3）：判据来自 buildArgs 本身 ────────────
//
// 这一档存在的前提是「应用真的能把模型名传下去」。所以判据不能是
// 另一张手写表 —— 那正是 cursor 漏接的成因。这里直接拿两个不同的
// 模型名各构造一次 argv，看它变不变。
{
  ok(agentAcceptsModel('gemini'), 'A151：gemini 接受 --model（枚举失败时保留手填）');
  ok(agentAcceptsModel('claude'), 'A151：claude 接受 --model（走手动填）');
  ok(agentAcceptsModel('pi'), 'A151：pi 接受 --model（走手动填）');
  ok(!agentAcceptsModel('antigravity'), 'A151：Antigravity 由 ACP 提供模型菜单，不使用 CLI 手填');
  ok(agentAcceptsModel('kimicli'), 'A151：kimicli 接受 --model（走手动填）');
  /* 反面对照 —— 少一条，手动输入框就会出现在「填了也传不下去」的 Agent 上，
     那是比不显示更糟的假控件。 */
  ok(!agentAcceptsModel('zcode'), 'A151：zcode 不接受 --model（不许给它输入框）');
  ok(!agentAcceptsModel('doubao'), 'A151：doubao 没有 cli 通道（不许给它输入框）');
  ok(!agentAcceptsModel('hermes'), 'A151：hermes 没有 cli 通道（不许给它输入框）');
  ok(!agentAcceptsModel('kimicode'), 'A151：kimicode 没有 cli 通道（不许给它输入框）');
  ok(!agentAcceptsModel('这个-id-不存在'), 'A151：未知 id 返回 false（不抛错）');

  const routeSrc3 = [read('server/index.ts'), read('server/routes/custom-agents.ts')].join('\n');
  const popupSrc3 = read('src/components/ModelSelectPopup.tsx');
  const inputSrc3 = read('src/components/ChatInput.tsx');
  const appSrc3 = read('src/App.tsx');
  ok(/agentAcceptsModel\(agentId\)/.test(routeSrc3), 'A151：模型接口用 agentAcceptsModel 判「能不能手动填」');
  ok(/source:\s*"manual"/.test(routeSrc3), 'A151：手动模式的来源标记为 manual');
  ok(/data-model-manual-input/.test(popupSrc3) && /data-model-manual-confirm/.test(popupSrc3),
    'A151：手动模式要有输入框和确认键');
  ok(/data-model-manual-force/.test(popupSrc3),
    'A151：unknown 时要有「仍然使用」（否则缺二进制的 Agent 永远填不进去）');
  const manualFormTag = /<div\b[^>]*data-model-manual-form[^>]*>/.exec(popupSrc3)?.[0] ?? '';
  const manualInputTag = /<input\b[^>]*data-model-manual-input[^>]*>/.exec(popupSrc3)?.[0] ?? '';
  ok(!!manualFormTag && !!manualInputTag && !/onPointerDown/.test(manualFormTag + manualInputTag),
    'A151：手动模式不许拦 pointerdown（拦了输入框拿不到焦点）');
  ok(/manualModel/.test(inputSrc3) && /manual=\{manualModel\}/.test(inputSrc3),
    'A151：ChatInput 要把 manual 透给浮层');
  ok(/if \(manualModel\) return;/.test(appSrc3),
    'A151：手动模式不许被「列表为空就清空选中」抹掉');
}

// ── 汇总 ─────────────────────────────────────────────────────────
console.log(`模型目录断言：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 模型目录的解析 / 免费判定 / 排序 / 合并 / 路由 / 接线均符合预期');
