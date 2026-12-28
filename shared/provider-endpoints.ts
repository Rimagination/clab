import { acceptsProvider, type ProviderEndpoint, type ProviderProtocol, type SharedAgent } from './shared-providers.js';

type Connection = ProviderEndpoint & { endpoints?: ProviderEndpoint[] };
const chat = (baseUrl: string): ProviderEndpoint => ({ protocol: 'openai-chat-completions', baseUrl, authType: 'api-key' });
const responses = (baseUrl: string): ProviderEndpoint => ({ protocol: 'openai-responses', baseUrl, authType: 'api-key' });
const messages = (baseUrl: string, authType: ProviderEndpoint['authType'] = 'bearer'): ProviderEndpoint =>
  ({ protocol: 'anthropic-messages', baseUrl, authType });

// Only literal, same-origin API bases. Never infer trust from a provider's display name,
// substring, subdomain or a model ID. Coding subscriptions have their own presets.
export const providerPresets = [
  { key: 'paratera', label: 'Paratera', origin: 'https://llmapi.paratera.com', paths: ['/v1', '', '/v1'] },
  { key: 'openrouter', label: 'OpenRouter', origin: 'https://openrouter.ai', paths: ['/api/v1', '/api', '/api/v1'] },
  { key: 'qwen', label: 'Alibaba Cloud', origin: 'https://dashscope.aliyuncs.com', paths: ['/compatible-mode/v1', '/apps/anthropic', '/compatible-mode/v1'] },
  { key: 'bailian-plan', label: 'Alibaba Cloud Coding Plan', origin: 'https://coding.dashscope.aliyuncs.com', paths: ['/v1', '/apps/anthropic'] },
  { key: 'deepseek', label: 'DeepSeek', origin: 'https://api.deepseek.com', paths: ['/v1', '/anthropic', ''] },
  { key: 'siliconflow', label: 'SiliconFlow', origin: 'https://api.siliconflow.cn', paths: ['/v1', ''] },
  { key: 'kimi', label: 'Kimi', origin: 'https://api.moonshot.cn', paths: ['/v1', '/anthropic'] },
  { key: 'minimax', label: 'MiniMax', origin: 'https://api.minimax.cn', paths: ['/v1', '/anthropic'] },
  { key: 'zhipu', label: 'Zhipu', origin: 'https://open.bigmodel.cn', paths: ['/api/paas/v4', '/api/anthropic'] },
  { key: 'glm-plan', label: 'GLM Coding Plan', origin: 'https://open.bigmodel.cn', paths: ['/api/coding/paas/v4', '/api/anthropic', '/api/v1'] },
  { key: 'ark', label: 'Volcengine Ark', origin: 'https://ark.cn-beijing.volces.com', paths: ['/api/v3', '/api/compatible', '/api/v3'] },
  { key: 'ark-plan', label: 'Ark Coding Plan', origin: 'https://ark.cn-beijing.volces.com', paths: ['/api/coding/v3', '/api/coding', '/api/coding/v3'] },
  { key: 'ollama', label: 'Ollama', origin: 'http://localhost:11434', paths: ['/v1', '', '/v1'] },
].map(({key, label, origin, paths}) => ({
  key, label, origin,
  routes: [chat(origin + paths[0]), messages(origin + paths[1]), ...(paths[2] !== undefined ? [responses(origin + paths[2])] : [])],
})).concat([
  { key: 'openai', label: 'OpenAI', origin: 'https://api.openai.com', routes: [responses('https://api.openai.com/v1'), chat('https://api.openai.com/v1')] },
  { key: 'anthropic', label: 'Anthropic', origin: 'https://api.anthropic.com', routes: [messages('https://api.anthropic.com', 'api-key')] },
]);

function presetFor(p: ProviderEndpoint) {
  const base = p.baseUrl.replace(/\/+$/, '');
  return providerPresets.find(({ routes, origin }) => {
    if (base === origin && routes[0].baseUrl === origin + '/v1') return true;
    return routes.some(route => route.baseUrl === base ||
      (route.protocol === 'anthropic-messages' && route.baseUrl + '/v1' === base));
  });
}

/** The original route stays first so existing agents keep their protocol and auth. */
export function providerEndpoints(p: Connection): ProviderEndpoint[] {
  const preset = presetFor(p);
  const match = preset?.routes.find(r => r.protocol === p.protocol);
  const primary = { protocol: p.protocol, authType: p.authType, baseUrl: match?.baseUrl ?? p.baseUrl };
  const others = p.endpoints ?? preset?.routes ?? [];
  return [primary, ...others.filter(route => route.protocol !== p.protocol)];
}

export function endpointForAgent(agent: SharedAgent, p: Connection) {
  const route = providerEndpoints(p).find(r => acceptsProvider(agent, r.protocol, r.authType));
  // Harness supplies its own /v1 for the Paratera OpenAI endpoint.
  if (agent === 'deepseek-harness' && route?.protocol === 'openai-chat-completions' &&
      route.baseUrl === 'https://llmapi.paratera.com/v1') return { ...route, baseUrl: 'https://llmapi.paratera.com' };
  return route;
}

export function endpointForTest(p: Connection, protocol: ProviderProtocol = p.protocol) {
  const route = providerEndpoints(p).find(r => r.protocol === protocol);
  if (!route) throw new Error('此服务未启用所选协议。');
  if (protocol === 'anthropic-messages' && !/\/v1$/i.test(route.baseUrl))
    return { ...route, baseUrl: route.baseUrl + '/v1' };
  return route;
}

/** Direct HTTP chat uses the first dialect implemented by Clab's HTTP adapter. */
export function contactEndpoint(p: Connection) {
  const route = providerEndpoints(p).find(r => r.protocol !== 'openai-responses');
  if (!route) return;
  const dialect = route.protocol === 'anthropic-messages' ? 'anthropic' as const :
    route.protocol === 'gemini' ? 'gemini' as const : 'openai' as const;
  return { ...endpointForTest(p, route.protocol), dialect };
}
