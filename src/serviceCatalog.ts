import { PROVIDERS } from '../shared/provider-directory';
import { providerPresets } from '../shared/provider-endpoints';
import type { ProviderEndpoint } from '../shared/shared-providers';
import type { Translate } from './i18n';
import directory from './assets/provider-directory.json';

export type ServiceMethod = {
  key: string;
  label: string;
  routes: ProviderEndpoint[];
  docs?: string;
  plan?: string;
  agent?: 'codex' | 'claude';
  template?: string;
  external?: boolean;
};
export type ServiceBrand = {
  id: string;
  name: string;
  aliases: string;
  icon: string;
  logo?: string;
  section: 'china' | 'global' | 'local';
  methods: ServiceMethod[];
};

// New plan URLs are applied only when picked. Existing services keep their own routes.
// Never take an address from a search result, user label or model catalog.
function compatible(baseUrl: string, anthropic?: string, responses = false): ProviderEndpoint[] {
  const routes: ProviderEndpoint[] = [{ protocol: 'openai-chat-completions', authType: 'api-key', baseUrl }];
  if (anthropic) routes.push({ protocol: 'anthropic-messages', authType: 'bearer', baseUrl: anthropic });
  if (responses) routes.push({ protocol: 'openai-responses', authType: 'api-key', baseUrl });
  return routes;
}

const known = (key: string) => providerPresets.find(p => p.key === key)!.routes;
const byId = (id: string) => PROVIDERS.find(p => p.id === id)!;

export function serviceCatalog(t: Translate): ServiceBrand[] {
  const plan = (key: string, label: string, routes: ProviderEndpoint[], docs: string, region?: string): ServiceMethod =>
    ({ key, label: region ? t('service.methodVariant', { label, variant: region }) : label, routes, docs, plan: label });
  const api = (key: string, docs?: string, routes = known(key)): ServiceMethod =>
    ({ key, label: t('service.apiKeyMethod'), routes, docs });
  const china = (id: string, name: string, icon: string, aliases: string, ...methods: ServiceMethod[]): ServiceBrand =>
    ({ id, name, icon, aliases, methods, section: 'china' });
  const mimo = byId('xiaomi-mimo');
  const tencent = byId('tencent-tokenhub');
  const chinaServices = [
    china('qwen', t('service.aliyun'), 'aliyun', 'Alibaba Cloud DashScope Bailian 通义千问 Qwen',
      api('qwen', byId('alibaba-model-studio').docs),
      plan('bailian-token', 'Token Plan', compatible('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'), 'https://help.aliyun.com/zh/model-studio/use-chat-client-or-development-tool/'),
      plan('bailian-plan', 'Coding Plan', known('bailian-plan'), 'https://help.aliyun.com/zh/model-studio/coding-plan-faq')),
    china('deepseek', 'DeepSeek', 'deepseek', '深度求索', api('deepseek', byId('deepseek-api').docs)),
    china('ark', t('service.ark'), 'volcengine', 'Volcengine Ark 火山引擎 豆包 Doubao',
      api('ark', 'https://www.volcengine.com/product/ark'),
      plan('ark-plan', 'Coding Plan', known('ark-plan'), 'https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-other-tools?lang=zh')),
    china('zhipu', t('settings.provider.preset.zhipu'), 'zhipu', 'Zhipu BigModel 智谱清言',
      api('zhipu', byId('zhipu-api').docs),
      plan('glm-plan', 'GLM Coding Plan', known('glm-plan'), 'https://docs.bigmodel.cn/cn/coding-plan/overview')),
    china('mimo', t('service.xiaomi'), 'mimo', '小米 Xiaomi',
      api('mimo', 'https://mimo.mi.com/platform/docs/zh-CN/quick-start/first-api-call',
        compatible(mimo.baseUrl, 'https://api.xiaomimimo.com/anthropic')),
      ...([['cn', t('service.china')], ['sgp', t('service.singapore')], ['ams', t('service.europe')]] as const)
        .map(([region, label]) => {
          const origin = 'https://token-plan-' + region + '.xiaomimimo.com';
          return plan('mimo-' + region, 'Token Plan', compatible(origin + '/v1', origin + '/anthropic'),
            'https://mimo.mi.com/docs/zh-CN/tokenplan', label);
        })),
    china('tencent', t('service.tencent'), 'tencentcloud', '腾讯云 Tencent TokenHub 混元 Hunyuan',
      api('tencent', tencent.docs, compatible(tencent.baseUrl)),
      plan('tencent-plan', 'Token Plan', compatible('https://tokenhub.tencentmaas.com/plan/v3',
        'https://tokenhub.tencentmaas.com/plan/anthropic', true), 'https://cloud.tencent.com/document/product/1823/130119')),
    china('kimi', 'Kimi', 'kimi', '月之暗面 Moonshot',
      api('kimi', 'https://platform.moonshot.cn/docs/overview'),
      plan('kimi-code', 'Kimi Code', compatible('https://api.kimi.com/coding/v1', 'https://api.kimi.com/coding', true),
        'https://www.kimi.com/code/docs/')),
    china('minimax', 'MiniMax', 'minimax', '稀宇科技',
      api('minimax', byId('minimax-api').docs),
      plan('minimax-plan', 'M Plan', known('minimax'), 'https://platform.minimax.cn/docs/m-plan/quickstart')),
    china('paratera', t('service.paratera'), 'paratera', '并行科技 Paratera', api('paratera')),
    china('siliconflow', t('service.siliconflow'), 'siliconflow', '硅基流动 SiliconFlow', api('siliconflow', byId('siliconflow').docs)),
    china('baidu', t('service.baidu'), 'baidu', '百度千帆 Baidu Qianfan 文心',
      api('baidu', byId('baidu-qianfan').docs, compatible(byId('baidu-qianfan').baseUrl))),
    china('sensenova', t('settings.provider.preset.sensenova') + ' SenseNova', 'sensenova', '商汤 日日新',
      api('sensenova', undefined, compatible('https://token.sensenova.cn/v1'))),
  ];
  const global: ServiceBrand[] = [
    { id: 'openai', name: 'OpenAI', icon: 'openai', section: 'global', aliases: 'ChatGPT GPT Codex', methods: [
      { key: 'codex', agent: 'codex', label: t('service.chatgptLogin'), routes: [] },
      api('openai', byId('openai-api').docs),
    ] },
    { id: 'anthropic', name: 'Anthropic', icon: 'anthropic', section: 'global', aliases: 'Claude Code', methods: [
      { key: 'claude', agent: 'claude', label: t('service.claudeLogin'), routes: [] },
      api('anthropic', byId('anthropic-api').docs),
    ] },
    { id: 'gemini', name: 'Google Gemini', icon: 'gemini', section: 'global', aliases: '谷歌 AI Studio', methods: [
      api('gemini', 'https://ai.google.dev/gemini-api/docs/api-key',
        [{ protocol: 'gemini', authType: 'api-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }]),
    ] },
    { id: 'openrouter', name: 'OpenRouter', icon: 'openrouter', section: 'global', aliases: '', methods: [
      api('openrouter', byId('openrouter').docs),
    ] },
  ];
  // Additional API providers share the built-in contacts' trusted base URL and logo ID.
  for (const p of PROVIDERS) {
    if (p.region === 'cn' || ['openai-api', 'anthropic-api', 'deepseek-api', 'openrouter'].includes(p.id)) continue;
    if (p.dialect && p.dialect !== 'openai') continue;
    global.push({ id: p.id, name: p.name, icon: p.id, section: 'global', aliases: p.id,
      methods: [api(p.id, p.docs, compatible(p.baseUrl))] });
  }
  const catalog: ServiceBrand[] = [...chinaServices, ...global, {
    id: 'ollama', name: 'Ollama', icon: 'ollama', section: 'local', aliases: 'localhost',
    methods: [{ ...api('ollama', 'https://docs.ollama.com/api/openai-chat-completions'), label: t('service.localMethod') }],
  }];
  const xai = catalog.find(p => p.id === 'xai-api')!.methods[0].routes;
  xai.push({ ...xai[0], protocol: 'openai-responses' });
  const index = new Map(catalog.map(p => [p.id, p]));
  for (const entry of directory as DirectoryEntry[]) {
    let brand = index.get(entry.id);
    if (!brand) {
      brand = { id: entry.id, name: entry.name!, icon: entry.id, logo: entry.logo,
        section: entry.methods?.some(m => m.chat?.startsWith('http://')) ? 'local' : 'global',
        aliases: '', methods: [] };
      catalog.push(brand);
    }
    brand.aliases = [brand.aliases, entry.aliases, ...entry.opencode ?? [], ...entry.cc ?? [],
      ...entry.zcode ?? []].filter(Boolean).join(' ');
    for (const spec of entry.methods ?? []) brand.methods.push(directoryMethod(spec, t));
  }
  return catalog;
}

// Local snapshot. Source ids are search aliases only, never credentials or runtime URLs.
interface DirectoryEntry {
  id: string; name?: string; logo?: string; aliases?: string;
  opencode?: string[]; cc?: string[]; zcode?: string[]; methods?: DirectoryMethod[];
}
interface DirectoryMethod {
  key: string; docs: string; plan?: string; variant?: string; template?: string; external?: boolean;
  chat?: string; responses?: string; messages?: string; anthropic?: string; gemini?: string;
}

function directoryMethod(spec: DirectoryMethod, t: Translate): ServiceMethod {
  const { key, docs, plan, variant, template, external, chat, responses, messages, anthropic, gemini } = spec;
  const routes: ProviderEndpoint[] = [];
  if (chat) routes.push({ protocol: 'openai-chat-completions', baseUrl: chat, authType: 'api-key' });
  if (messages || anthropic) routes.push({ protocol: 'anthropic-messages', baseUrl: (messages || anthropic)!,
    authType: messages ? 'bearer' : 'api-key' });
  if (responses) routes.push({ protocol: 'openai-responses', baseUrl: responses, authType: 'api-key' });
  if (gemini) routes.push({ protocol: 'gemini', baseUrl: gemini, authType: 'api-key' });
  const regions: Record<string, string> = { intl: t('service.intl'), eu: t('service.europe'),
    legacy: t('service.legacyRoute'), tbox: 'Tbox', cloud: 'Cloud' };
  const label = external ? t('service.nativeSetup') : template ? t('service.ownEndpoint') :
    plan || t('service.apiKeyMethod');
  return { key, docs, plan, routes, template, external,
    label: variant ? t('service.methodVariant', { label, variant: regions[variant] ?? variant }) : label };
}

export const popularServices = ['qwen', 'deepseek', 'ark', 'zhipu', 'kimi', 'minimax', 'tencent', 'mimo',
  'openai', 'anthropic', 'gemini', 'openrouter'];

export function planHint(method: ServiceMethod, t: Translate) {
  switch (method.key) {
    case 'bailian-plan': return t('service.aliCoding');
    case 'bailian-token': return t('service.aliToken');
    case 'tencent-plan': return t('service.tencentKey');
    case 'glm-plan': return t('service.glmTools');
    case 'minimax-plan': return t('service.minimaxKey');
    case 'kimi-code': return t('service.kimiKey');
    case 'ark-plan': return t('service.arkKey');
    case 'mimo-cn': case 'mimo-sgp': case 'mimo-ams': return t('service.mimoKey');
    default: return t('service.planHint', { plan: method.label });
  }
}

function serviceForUrl(catalog: ServiceBrand[], url: string) {
  const base = url.replace(/\/+$/, '');
  for (const brand of catalog) {
    const method = brand.methods.find(m => m.routes.some(r =>
      r.baseUrl === base || (r.protocol === 'anthropic-messages' && r.baseUrl + '/v1' === base) ||
      (r.baseUrl === base + '/v1' && new URL(r.baseUrl).origin === base)));
    if (method) return { brand, method };
  }
}

export function brandForUrl(catalog: ServiceBrand[], url: string) {
  return serviceForUrl(catalog, url)?.brand;
}

/** Presentation only. Never infer a brand from a model name or change the selected endpoint. */
export function discoveredService(catalog: ServiceBrand[], source: { name: string; baseUrl: string }) {
  const matched = serviceForUrl(catalog, source.baseUrl);
  if (!matched) return { name: source.name };
  const { brand, method } = matched;
  const name = method.plan ? brand.name + ' ' + method.plan : brand.name;
  const normalize = (s: string) => s.toLowerCase().replace(/[\s_.-]+/g, '');
  const generic = [new URL(source.baseUrl).hostname, brand.id, brand.name, method.key, name]
    .some(label => normalize(label) === normalize(source.name));
  return { brand, name, alias: generic ? undefined : source.name };
}
