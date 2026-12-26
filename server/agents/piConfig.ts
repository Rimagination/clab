/**
 * Pi 的本地配置读取：默认模型、models.json 里的 provider，以及配置指纹。
 *
 * Pi 自己把这些都放在 `~/.pi/agent`：`settings.json` 的
 * `defaultProvider` / `defaultModel` 决定不带 `--model` 时用哪个模型，
 * `models.json` 定义自定义 provider（含 apiKey / models），`auth.json`
 * 保存 `/login` 的结果。Clab 只读这些本地文件来判断默认模型、凭据是否
 * 已配置，以及模型目录是否需要重新枚举；从不输出任何 Key 的值。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** 与 definitions.ts 里 pi 的 authEnvs 保持一致（目录指纹只记录是否存在）。 */
export const PI_AUTH_ENV_KEYS = [
  'DEEPSEEK_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'XAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'NVIDIA_API_KEY',
  'AI_GATEWAY_API_KEY',
] as const;

/** 内置 provider 对应的环境变量（用于判断默认 provider 是否有凭据）。 */
const PI_BUILTIN_PROVIDER_ENVS: Record<string, readonly string[]> = {
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  xai: ['XAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  nvidia: ['NVIDIA_API_KEY'],
  'ai-gateway': ['AI_GATEWAY_API_KEY'],
};

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAuthValue(value: unknown): boolean {
  if (nonEmpty(value)) return true;
  return isObj(value) && Object.values(value).some(nonEmpty);
}

function agentDir(home: string): string {
  return path.join(home, '.pi', 'agent');
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function piConfigFiles(home = os.homedir()): string[] {
  return ['settings.json', 'models.json', 'auth.json'].map(name => path.join(agentDir(home), name));
}

export function hasPiConfigFiles(home = os.homedir()): boolean {
  return piConfigFiles(home).some(file => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/** Pi 设置里的默认模型，拼成 `--model` 接受的 `provider/model`。 */
export function readPiDefaultModel(home = os.homedir()): string | undefined {
  const settings = readJsonObject(path.join(agentDir(home), 'settings.json'));
  if (!settings) return undefined;
  const provider = nonEmpty(settings.defaultProvider) ? settings.defaultProvider.trim() : '';
  const model = nonEmpty(settings.defaultModel) ? settings.defaultModel.trim() : '';
  if (!model) return undefined;
  if (!provider) return model;
  return model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
}

/** 用户在 Pi 配置里明确声明过的 provider（models.json / auth.json / 默认 provider）。 */
export function readPiExplicitProviders(home = os.homedir()): Set<string> {
  const out = new Set<string>();
  const modelsConfig = readJsonObject(path.join(agentDir(home), 'models.json'));
  const providers = modelsConfig?.providers;
  if (isObj(providers)) {
    for (const provider of Object.keys(providers)) {
      if (nonEmpty(provider)) out.add(provider);
    }
  }
  const auth = readJsonObject(path.join(agentDir(home), 'auth.json'));
  if (auth) {
    for (const [provider, value] of Object.entries(auth)) {
      if (nonEmpty(provider) && hasAuthValue(value)) out.add(provider);
    }
  }
  const settings = readJsonObject(path.join(agentDir(home), 'settings.json'));
  if (settings && nonEmpty(settings.defaultProvider)) out.add(settings.defaultProvider.trim());
  return out;
}

/**
 * Pi 的模型清单按显式配置的 provider 收窄。
 *
 * Pi 会把环境里存在 Key 的内置 provider 也列进 `--list-models`，即使该 Key
 * 是其他工具遗留且已经失效。用户已通过 settings / models / auth 明确配置了
 * provider 时，只保留这些 provider 的模型；完全没有显式配置时才保留 Pi 的
 * 完整环境驱动清单。
 */
export function filterPiModelRefsForConfig(
  refs: readonly string[],
  home = os.homedir()
): string[] {
  const explicit = readPiExplicitProviders(home);
  if (explicit.size === 0) return [...refs];
  return refs.filter(ref => explicit.has(ref.split('/')[0] ?? ''));
}

/** `models.json` 里声明的全部模型引用（`provider/model`）。 */
export function readPiConfiguredModels(home = os.homedir()): string[] {
  const config = readJsonObject(path.join(agentDir(home), 'models.json'));
  const providers = config?.providers;
  if (!isObj(providers)) return [];
  const out: string[] = [];
  for (const [providerId, value] of Object.entries(providers)) {
    if (!isObj(value) || !Array.isArray(value.models)) continue;
    for (const model of value.models) {
      const id = nonEmpty(model) ? model : (isObj(model) && nonEmpty(model.id) ? model.id : '');
      if (!id) continue;
      out.push(id.startsWith(`${providerId}/`) ? id : `${providerId}/${id}`);
    }
  }
  return out;
}

/** apiKey 字段能否解析出非空值（支持字面量、$NAME/${NAME} 与 !command）。 */
function apiKeyConfigured(raw: string, env: NodeJS.ProcessEnv): boolean {
  const value = raw.trim();
  if (!value) return false;
  if (value.startsWith('!')) return true;
  const refs = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = refs.exec(value)) !== null) {
    matched = true;
    const name = m[1] ?? m[2];
    if (!name || !nonEmpty(env[name])) return false;
  }
  if (matched) return true;
  // `$` 只出现在 `$$` / `$!` 转义里时仍是字面量；其余字符非空即可。
  return value.replace(/\$\$/g, '').replace(/\$!/g, '').trim().length > 0;
}

export interface PiDefaultCredential {
  provider?: string;
  model?: string;
  configured: boolean;
  source?: 'auth.json' | 'models.json' | 'env';
  envKey?: string;
}

/** 判断 Pi 默认 provider 是否有可解析的凭据来源（不验证远端是否接受）。 */
export function inspectPiDefaultCredential(
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): PiDefaultCredential {
  const settings = readJsonObject(path.join(agentDir(home), 'settings.json'));
  const provider = settings && nonEmpty(settings.defaultProvider) ? settings.defaultProvider.trim() : '';
  const model = readPiDefaultModel(home);
  if (!provider) return { model, configured: false };

  const auth = readJsonObject(path.join(agentDir(home), 'auth.json'));
  if (auth && hasAuthValue(auth[provider])) {
    return { provider, model, configured: true, source: 'auth.json' };
  }

  const modelsConfig = readJsonObject(path.join(agentDir(home), 'models.json'));
  const providers = modelsConfig?.providers;
  const providerConfig = isObj(providers) && isObj(providers[provider]) ? providers[provider] as Record<string, unknown> : undefined;
  if (typeof providerConfig?.apiKey === 'string' && apiKeyConfigured(providerConfig.apiKey, env)) {
    return { provider, model, configured: true, source: 'models.json' };
  }

  const builtinKeys = PI_BUILTIN_PROVIDER_ENVS[provider] ?? [];
  const envKey = builtinKeys.find(key => nonEmpty(env[key]));
  if (envKey) return { provider, model, configured: true, source: 'env', envKey };

  return { provider, model, configured: false };
}

/**
 * 配置指纹：settings / models / auth 的 mtime+size，加上 Pi 相关环境变量
 * 是否存在。任一变化都可能让 `pi --list-models` 的输出不同（新增 provider、
 * 删除自定义模型、切换默认模型、配置或移除 Key），需要重新枚举目录。
 */
export function piConfigFingerprint(
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const files = ['settings.json', 'models.json', 'auth.json'].map(name => {
    try {
      const st = fs.statSync(path.join(agentDir(home), name));
      return `${name}:${st.size}:${Math.round(st.mtimeMs)}`;
    } catch {
      return `${name}:-`;
    }
  });
  const envState = PI_AUTH_ENV_KEYS.map(key => `${key}=${nonEmpty(env[key]) ? '1' : '0'}`);
  return [...files, ...envState].join('|');
}
