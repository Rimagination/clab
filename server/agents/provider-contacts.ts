import { chatUrlOf } from '../../shared/providerUrl.js';
import type { AgentDefinition, HttpSpec } from './definitions.js';

type ProviderContact = {
  id: string;
  name: string;
  keyEnv: string;
  baseUrl: string;
  models: readonly [string, ...string[]];
  docs: string;
  region?: 'cn';
  dialect?: HttpSpec['dialect'];
  vendor?: string;
  icon?: string;
};

// Keep the endpoint, credential and model identifiers together. Endpoints are
// release-time presets, so refreshing a third-party catalog cannot redirect a key.
const PROVIDERS: readonly ProviderContact[] = [
  {
    id: 'openai-api', name: 'OpenAI API', keyEnv: 'CLAB_OPENAI_API_KEY',
    baseUrl: 'https://api.openai.com/v1', models: ['gpt-4.1-mini', 'gpt-4.1'],
    docs: 'https://developers.openai.com/api/reference/resources/chat',
  },
  {
    id: 'anthropic-api', name: 'Claude API', keyEnv: 'CLAB_ANTHROPIC_API_KEY',
    baseUrl: 'https://api.anthropic.com/v1', models: ['claude-haiku-4-5', 'claude-sonnet-4-6'],
    docs: 'https://platform.claude.com/docs/en/api/messages', dialect: 'anthropic',
    vendor: 'Anthropic', icon: 'claude',
  },
  {
    id: 'deepseek-api', name: 'DeepSeek API', keyEnv: 'CLAB_DEEPSEEK_API_KEY',
    baseUrl: 'https://api.deepseek.com', models: ['deepseek-flash', 'deepseek-v4-pro'],
    docs: 'https://api-docs.deepseek.com/', vendor: 'DeepSeek', icon: 'deepseek-harness',
  },
  {
    id: 'alibaba-model-studio', name: '阿里云百炼', keyEnv: 'DASHSCOPE_API_KEY',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen3.8-flash', 'qwen3.8-max'],
    docs: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope', region: 'cn',
    vendor: '阿里云 Alibaba Cloud',
  },
  {
    id: 'zhipu-api', name: '智谱开放平台', keyEnv: 'CLAB_ZHIPU_API_KEY',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5', 'glm-4.7-flash'],
    docs: 'https://docs.bigmodel.cn/', region: 'cn', vendor: 'Zhipu BigModel GLM',
  },
  {
    id: 'minimax-api', name: 'MiniMax 开放平台', keyEnv: 'MINIMAX_CN_API_KEY',
    baseUrl: 'https://api.minimax.cn/v1', models: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
    docs: 'https://platform.minimax.cn/docs/api-reference/text-openai-api', region: 'cn',
  },
  {
    id: 'siliconflow', name: '硅基流动 SiliconFlow', keyEnv: 'SILICONFLOW_API_KEY',
    baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V3.2', 'Qwen/Qwen3-8B'],
    docs: 'https://docs.siliconflow.cn/docs/api/chat-completions-post', region: 'cn',
  },
  {
    id: 'tencent-tokenhub', name: '腾讯 TokenHub', keyEnv: 'TENCENT_TOKENHUB_API_KEY',
    baseUrl: 'https://tokenhub.tencentmaas.com/v1', models: ['hy4'],
    docs: 'https://cloud.tencent.com/document/product/1823/132252', region: 'cn',
  },
  {
    id: 'baidu-qianfan', name: '百度千帆', keyEnv: 'QIANFAN_API_KEY',
    baseUrl: 'https://qianfan.baidubce.com/v2', models: ['ernie-5.5-flash-preview'],
    docs: 'https://cloud.baidu.com/doc/qianfan/index.html', region: 'cn',
  },
  {
    id: 'xiaomi-mimo', name: '小米 MiMo', keyEnv: 'MIMO_API_KEY',
    baseUrl: 'https://api.xiaomimimo.com/v1', models: ['mimo-v2.6-flash', 'mimo-v2.6-pro'],
    docs: 'https://mimo.mi.com/docs/zh-CN/quick-start/summary/first-api-call', region: 'cn',
  },
  {
    id: 'openrouter', name: 'OpenRouter', keyEnv: 'OPENROUTER_API_KEY',
    baseUrl: 'https://openrouter.ai/api/v1', models: ['openrouter/auto', 'openrouter/free'],
    docs: 'https://openrouter.ai/docs/quickstart',
  },
  {
    id: 'mistral-api', name: 'Mistral AI', keyEnv: 'MISTRAL_API_KEY',
    baseUrl: 'https://api.mistral.ai/v1', models: ['mistral-small-latest', 'mistral-large-latest'],
    docs: 'https://docs.mistral.ai/api/endpoint/chat',
  },
  {
    id: 'xai-api', name: 'Grok API', keyEnv: 'XAI_API_KEY',
    baseUrl: 'https://api.x.ai/v1', models: ['grok-4', 'grok-4-1-fast-non-reasoning'],
    docs: 'https://docs.x.ai/developers/rest-api-reference/inference/chat-completions',
  },
  {
    id: 'perplexity-api', name: 'Perplexity Sonar', keyEnv: 'PERPLEXITY_API_KEY',
    baseUrl: 'https://api.perplexity.ai', models: ['sonar', 'sonar-pro'],
    docs: 'https://docs.perplexity.ai/docs/sonar/quickstart',
  },
  {
    id: 'groq', name: 'GroqCloud', keyEnv: 'GROQ_API_KEY',
    baseUrl: 'https://api.groq.com/openai/v1', models: ['llama-3.3-70b-versatile', 'openai/gpt-oss-20b'],
    docs: 'https://console.groq.com/docs/openai',
  },
  {
    id: 'cerebras', name: 'Cerebras Inference', keyEnv: 'CEREBRAS_API_KEY',
    baseUrl: 'https://api.cerebras.ai/v1', models: ['gpt-oss-120b'],
    docs: 'https://inference-docs.cerebras.ai/',
  },
  {
    id: 'together-ai', name: 'Together AI', keyEnv: 'TOGETHER_API_KEY',
    baseUrl: 'https://api.together.xyz/v1', models: ['openai/gpt-oss-20b'],
    docs: 'https://docs.together.ai/docs/inference/openai-compatibility',
  },
  {
    id: 'fireworks-ai', name: 'Fireworks AI', keyEnv: 'FIREWORKS_API_KEY',
    baseUrl: 'https://api.fireworks.ai/inference/v1', models: ['accounts/fireworks/models/llama-v3p1-8b-instruct'],
    docs: 'https://docs.fireworks.ai/tools-sdks/openai-compatibility',
  },
  {
    id: 'deepinfra', name: 'DeepInfra', keyEnv: 'DEEPINFRA_API_KEY',
    baseUrl: 'https://api.deepinfra.com/v1/openai', models: ['deepseek-ai/DeepSeek-V4-Flash-0731'],
    docs: 'https://docs.deepinfra.com/chat/overview',
  },
  {
    id: 'nvidia-nim', name: 'NVIDIA NIM', keyEnv: 'NVIDIA_API_KEY',
    baseUrl: 'https://integrate.api.nvidia.com/v1', models: ['meta/llama-3.1-8b-instruct'],
    docs: 'https://docs.api.nvidia.com/nim/reference/llm-apis',
  },
  {
    id: 'huggingface-inference', name: 'Hugging Face Inference', keyEnv: 'HF_TOKEN',
    baseUrl: 'https://router.huggingface.co/v1', models: ['deepseek-ai/DeepSeek-V4.1-Flash-1017'],
    docs: 'https://huggingface.co/docs/inference-providers/tasks/chat-completion',
  },
  {
    id: 'vercel-ai-gateway', name: 'Vercel AI Gateway', keyEnv: 'AI_GATEWAY_API_KEY',
    baseUrl: 'https://ai-gateway.vercel.sh/v1', models: ['openai/gpt-4.1-mini'],
    docs: 'https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions',
  },
  {
    id: 'sambanova', name: 'SambaNova Cloud', keyEnv: 'SAMBANOVA_API_KEY',
    baseUrl: 'https://api.sambanova.ai/v1', models: ['Meta-Llama-3.3-70B-Instruct'],
    docs: 'https://docs.sambanova.ai/docs/en/get-started/overview',
  },
  {
    id: 'nebius-token-factory', name: 'Nebius Token Factory', keyEnv: 'NEBIUS_API_KEY',
    baseUrl: 'https://api.tokenfactory.nebius.com/v1', models: ['deepseek-ai/DeepSeek-R1-0528'],
    docs: 'https://docs.tokenfactory.nebius.com/quickstart',
  },
];

export const PROVIDER_CONTACT_HOSTS = [...new Set(PROVIDERS.map(provider => new URL(provider.docs).hostname))];

export const PROVIDER_CONTACT_DEFS: AgentDefinition[] = PROVIDERS.map(provider => {
  const { id, name, keyEnv, baseUrl, models, docs, region, vendor, icon, dialect = 'openai' } = provider;
  const defaultModel = models[0];
  const host = new URL(baseUrl).host;
  const hint = '使用该平台控制台签发的 API Key。';
  return {
    descriptor: {
      id, name, kind: 'http', surface: 'http',
      family: id,
      familyName: name,
      vendor,
      region: region ?? 'any',
      regionName: region === 'cn' ? '中国站' : '标准 API',
      authScope: id,
      authScopeName: `${name} API Key`,
      apiKeyOnly: true,
      capabilities: ['chat', 'write'],
      eventCapabilities: [],
      command: 'API',
      installHint: hint,
      icon,
      install: { method: 'key', url: docs, requires: 'none', note: hint, checkedAt: '2026-11-29', checkedFrom: docs },
    },
    http: { dialect, url: chatUrlOf(baseUrl, dialect, defaultModel), host, defaultModel },
    defaultModel,
    models: [...models],
    authEnvs: [keyEnv],
    backendHosts: [host],
    credential: { keyEnv: [keyEnv], injectEnv: false, hint },
  };
});
