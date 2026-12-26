import { AGENT_LOGOS, type AgentLogo } from './basicAgentLogos';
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
  return key ? brandLogos.get(key) ?? AGENT_LOGOS[key] : undefined;
}

export function getAgentLogo(id?: string, icon?: string): AgentLogo | undefined {
  return logoForKey(id && (agentBrands[id] ?? id)) ?? logoForKey(icon);
}

const modelFamilies: [brand: string, pattern: RegExp][] = [
  ['openai', /^(?:openai|chatgpt|gpt|o[134](?:[\s.-]|$)|dall[- ]?e|text-embedding)/],
  ['anthropic', /^(?:anthropic|claude)/],
  ['gemini', /^(?:google|gemini|gemma|imagen|veo|nano[- ]banana)/],
  ['deepseek', /^deep[- ]?seek/],
  ['qwen', /^(?:qwen|通义|千问)/],
  ['zhipu', /^(?:z[. -]?ai|zhipu|智谱|glm|chatglm|cogview)/],
  ['kimi', /^(?:kimi|moonshot|月之暗面)/],
  ['doubao', /^(?:doubao|豆包|seedream|seedance|seed[- ])/],
  ['minimax', /^(?:mini[- ]?max|abab)/],
  ['grok', /^(?:grok|x[. -]?ai)/],
  ['mimo', /^(?:xiaomi|小米|mimo)/],
  ['mistral', /^(?:mistral|mixtral|magistral|codestral|devstral|pixtral)/],
  ['perplexity', /^(?:perplexity|sonar)/],
  ['meta', /^(?:meta|llama)/],
  ['baidu', /^(?:baidu|百度|ernie|文心)/],
  ['stepfun', /^(?:stepfun|阶跃|step[- ])/],
  ['sensenova', /^(?:sense(?:time|nova)|senssenova|商汤|日日新)/],
  ['amazon', /^(?:amazon|aws|nova[- .])/],
  ['cohere', /^(?:cohere|command[- ])/],
  ['ai21', /^(?:ai21|jamba)/],
  ['liquid', /^(?:liquid|lfm)/],
  ['baichuan', /^(?:baichuan|百川)/],
  ['yi', /^(?:01-ai|lingyi|零一万物|yi[- ])/],
  ['tencentcloud', /^(?:tencent|腾讯|hunyuan|混元|hy[34](?:[\s.-]|$))/],
];

/** WorkBuddy 三档模型的默认图标，取自 Qoder 对应档位：快速→轻量、均衡→性能、极致→旗舰 */
const MODEL_TIER_LOGOS: Record<string, string> = {
  'fast-model': 'qoder-model-lite',
  'balanced-model': 'qoder-model-performance',
  'deep-model': 'qoder-model-ultimate',
};

/** Qoder 自身档位模型使用官方图标；其他厂商同名 "Auto" 等不要误用，因此只在无 provider 时匹配 */
const QODER_TIER_LOGOS: Record<string, string> = {
  auto: 'qoder-model-auto',
  efficient: 'qoder-model-efficient',
  performance: 'qoder-model-performance',
  lite: 'qoder-model-lite',
  ultimate: 'qoder-model-ultimate',
};

export function modelLogoKey(id: string, name?: string, provider?: string): string | undefined {
  const candidates = [...id.toLowerCase().split('/').reverse(), name?.toLowerCase(), provider?.toLowerCase()];
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    const value = candidate.trim();
    const key = MODEL_TIER_LOGOS[value]
      ?? (!provider ? QODER_TIER_LOGOS[value] : undefined)
      ?? modelFamilies.find(([, pattern]) => pattern.test(value))?.[0]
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
