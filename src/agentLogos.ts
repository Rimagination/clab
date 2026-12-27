import { AGENT_LOGOS, type AgentLogo } from './basicAgentLogos';
import { parseModelRouteValue } from '../shared/model-route';
import { parseZcodeModelId, ZCODE_NATIVE_MODEL } from '../shared/zcode-model';
import brandSources from './assets/brand-logos/sources.json';
export { AGENT_LOGOS, type AgentLogo } from './basicAgentLogos';

/** 按 key 取 logo。服务商头像来自各自官网，随应用离线加载。 */
const brandFiles = import.meta.glob<string>('./assets/brand-logos/*.{svg,png,ico,webp}', {
  eager: true, query: '?url', import: 'default',
});

interface BrandSourceEntry {
  file: string;
  source: string;
  tile?: AgentLogo['tile'];
  fit?: AgentLogo['fit'];
  inset?: number;
  mono?: boolean;
  hex?: string;
}

const brandLogos = new Map<string, AgentLogo>(
  Object.entries(brandSources as Record<string, BrandSourceEntry>).map(([key, { file, source, ...style }]) => [key, {
    src: brandFiles[`./assets/brand-logos/${file}`], tile: 'light', fit: 'contain', source, ...style,
  }]),
);

const agentBrands: Record<string, string> = {
  'qoder-cn': 'qoder', kimicli: 'kimicode', kimicode: 'kimi',
  'qwen-code': 'qwen', 'copilot-cli': 'github-copilot', 'kiro-cli': 'kiro',
  'grok-build': 'grok', 'codebuddy-code': 'codebuddy', 'comate-cli': 'comate',
  'mimo-code': 'mimo', 'minimax-code': 'minimax', 'devin-cli': 'devin',
  'glm-acp-agent': 'zhipu', 'muse-code': 'muse',
  'openai-api': 'openai', 'anthropic-api': 'anthropic', 'deepseek-api': 'deepseek',
  'alibaba-model-studio': 'aliyun', 'zhipu-api': 'zhipu', 'minimax-api': 'minimax',
  'tencent-tokenhub': 'tencentcloud', 'baidu-qianfan': 'baidu', 'xiaomi-mimo': 'mimo',
  'mistral-api': 'mistral', 'xai-api': 'grok', 'perplexity-api': 'perplexity',
  'together-ai': 'together', 'fireworks-ai': 'fireworks', 'nvidia-nim': 'nvidia',
  'huggingface-inference': 'huggingface', 'vercel-ai-gateway': 'vercel', 'nebius-token-factory': 'nebius',
};

function logoForKey(key?: string): AgentLogo | undefined {
  return key ? brandLogos.get(key) ?? (Object.prototype.hasOwnProperty.call(AGENT_LOGOS, key) ? AGENT_LOGOS[key] : undefined) : undefined;
}

export function getAgentLogo(id?: string, icon?: string): AgentLogo | undefined {
  return logoForKey(id && (agentBrands[id] ?? id)) ?? logoForKey(icon);
}

const modelFamilies: [brand: string, pattern: RegExp][] = [
  ['chatgpt', /^(?:chatgpt|gpt|o[134](?:[\s.-]|$))/],
  ['openai', /^(?:openai|dall[- ]?e|text-embedding|codex-(?:mini|spark))/],
  ['anthropic', /^(?:anthropic|claude|(?:opus|sonnet|haiku)(?:[\s.-]|$))/],
  ['gemini', /^(?:google|gemini|auto-gemini-|gemma|imagen|veo|nano[- ]banana)/],
  ['cursor-composer', /^(?:cursor[- ]+)?composer[- ]\d/],
  ['cognition', /^(?:cognition|swe[- ](?:\d|grep\b|check\b))/],
  ['nous-research', /^(?:nous[- ]?research|(?:nous[- ])?hermes[- ]\d)/],
  ['github-copilot', /^(?:github[- ])?copilot[- ]fusion\b/],
  ['deepseek', /^deep[- ]?seek/],
  ['qwen', /^(?:qwen|通义|千问)/],
  ['zhipu', /^(?:z[. -]?ai|zhipu|智谱|glm|chatglm|cogview)/],
  ['kimi', /^(?:kimi|moonshot|月之暗面)/],
  ['doubao', /^(?:doubao|豆包|seedream|seedance|seed[- ])/],
  ['minimax', /^(?:mini[- ]?max|abab)/],
  ['grok-model', /^grok(?:[- .\d]|$)/],
  ['grok', /^x[. -]?ai/],
  ['mimo', /^(?:xiaomi|小米|mimo)/],
  ['mistral', /^(?:mistral|mixtral|magistral|codestral|devstral|pixtral)/],
  ['perplexity', /^(?:perplexity|sonar)/],
  ['meta', /^(?:meta|llama|muse[- ](?:ember|spark|wonder))/],
  ['nvidia', /^(?:nvidia|nemotron)/],
  ['recursive', /^(?:recursive|flint(?:[- .]|$))/],
  ['bailing', /^(?:bailing|ling[- ]\d|ring[- ]\d)/],
  ['poolside', /^(?:poolside|laguna[- ])/],
  ['arcee', /^(?:arcee|trinity[- ])/],
  ['longcat', /^longcat/],
  ['subq', /^subq(?:[- ]|$)/],
  ['opencode-model', /^opencode(?:[- ]?(?:go|zen))?$/],
  ['baidu', /^(?:baidu|百度|ernie|文心)/],
  ['stepfun', /^(?:stepfun|阶跃|step[- ])/],
  ['sensenova', /^(?:sense(?:time|nova)|senssenova|商汤|日日新)/],
  ['amazon', /^(?:amazon|aws|nova[- .])/],
  ['cohere', /^(?:cohere|command[- ]|north[- ]mini)/],
  ['ai21', /^(?:ai21|jamba)/],
  ['liquid', /^(?:liquid|lfm)/],
  ['baichuan', /^(?:baichuan|百川)/],
  ['yi', /^(?:01-ai|lingyi|零一万物|yi[- ])/],
  ['hunyuan', /^(?:tencent[- ]?|腾讯)?(?:hunyuan|混元|hy[34](?:std|ctrl|dev|[\s.-]|$))/],
  ['tencentcloud', /^(?:tencent|腾讯)/],
];

// 档位沿用各自的产品名和闪电标记，不据此推断底层模型。
const WORKBUDDY_TIER_LOGOS: Record<string, string> = {
  'fast-model': 'workbuddy-model-fast',
  'balanced-model': 'workbuddy-model-balanced',
  'deep-model': 'workbuddy-model-deep',
  'space-bunny': 'workbuddy-model-bunny',
};

const QODER_TIER_LOGOS: Record<string, string> = {
  auto: 'qoder-model-auto',
  自动: 'qoder-model-auto',
  快速: 'qoder-model-performance',
  经济: 'qoder-model-efficient',
  极致: 'qoder-model-ultimate',
  fast: 'qoder-model-performance', // Qoder maps "fast" to QoderModelPerformanceLine.
  sonus: 'qoder-model-sonus',
  smodel: 'qoder-model-sonus',
  cantus: 'qoder-model-cantus',
  cmodel: 'qoder-model-cantus',
  efficient: 'qoder-model-efficient',
  performance: 'qoder-model-performance',
  lite: 'qoder-model-lite',
  ultimate: 'qoder-model-ultimate',
  qfmodel: 'qwen',
  dfmodel: 'deepseek',
  kmodel_latest: 'kimi',
};

export function modelLogoKey(id: string, name?: string, provider?: string, agentId?: string): string | undefined {
  if (id === ZCODE_NATIVE_MODEL) return 'zcode';
  const route = parseZcodeModelId(id) ?? parseModelRouteValue(id);
  // Prefer the model inside a gateway route, even for OpenRouter's :free suffix.
  const parts = (route?.modelId ?? id).toLowerCase().split('/');
  const leaf = parts.pop()?.trim().split(':')[0];
  const labels = [leaf, name?.trim().toLowerCase()];
  // 优先按模型本身认品牌。路由前缀只用于限定同名档位和最后的服务商回退。
  const scope = (parts[parts.length - 1] || route?.providerId || provider || agentId)?.trim().toLowerCase();
  const qoder = scope === 'qoder' || scope === 'qoder-cn' || scope === 'qoder cn';
  const workbuddy = scope === 'workbuddy';
  if (scope === 'openai' && leaf === 'chat-latest') return 'chatgpt';
  for (const value of labels) {
    if (!value) continue;
    // Auto / Fusion 等路由名会重名，只在来源明确时使用对应产品的标志。
    if (value === 'auto' && scope === 'gemini') return 'gemini';
    if (value === 'coder-model' && (scope === 'qwen-code' || scope === 'qwen-oauth')) return 'qwen';
    if ((value === 'auto' || value === 'composer') && scope === 'cursor') return 'cursor-composer';
    if (/^fusion(?:[- ](?:standard|high|max))?$/.test(value)) {
      if (scope === 'github-copilot' || scope === 'github copilot' || scope === 'copilot-cli') return 'github-copilot';
      if (scope === 'devin-cli' || scope === 'devin') return 'devin';
    }
    const tier = (qoder && QODER_TIER_LOGOS[value]) || (workbuddy && WORKBUDDY_TIER_LOGOS[value]);
    if (typeof tier === 'string') return tier;
  }
  for (const candidate of [...labels, ...parts.reverse(), route?.providerId?.toLowerCase(), provider?.toLowerCase()]) {
    if (!candidate?.trim()) continue;
    const value = candidate.trim().replace(/_/g, '-');
    const key = modelFamilies.find(([, pattern]) => pattern.test(value))?.[0]
      ?? agentBrands[value] ?? value;
    if (logoForKey(key)) return key;
  }
}

/** 无 logo 时的兜底底色，按 id 稳定取色，保证同一个 Agent 每次颜色一致 */
const FALLBACK_PALETTE = [
  '#0052D9', '#0594FA', '#834EC2', '#0E7A5F',
  '#D54941', '#E37318', '#4B5EAA', '#B23A6B',
];

export function fallbackColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTE[h % FALLBACK_PALETTE.length];
}
