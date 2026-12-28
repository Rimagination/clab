import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { parse as toml } from 'smol-toml';
import { parse as yaml } from 'yaml';
import JSON5 from 'json5';
import { parseEnv } from 'node:util';
import { endpoint } from './provider-validation.js';
import { savedProviderProfiles } from './agent-credentials.js';
import { loadCustomAcpSpecs } from './agents/customAcpAgents.js';
import { loadCustomSpecs } from './agents/customAgents.js';
import { findDef } from './agents/definitions.js';
import { effectiveWorkbuddyConfigRoot } from './agents/wbProductProfile.js';
import { providerEndpoints } from '../shared/provider-endpoints.js';
import type { ProviderDiscovery, ProviderProtocol, ProviderSource, ProviderView } from '../shared/shared-providers.js';

type Obj = Record<string, unknown>;
type Candidate = ProviderSource & { key: string };
const object = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const string = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const maxBytes = 1024 * 1024;
const salt = randomBytes(32);
const uploads = new Map<string, Candidate>();

function parse(text: string, format: string) {
  if (Buffer.byteLength(text) > maxBytes) throw new Error('配置文件过大。');
  text = text.replace(/^\uFEFF/, '');
  if (format === 'toml') return toml(text);
  if (format === 'yml' || format === 'yaml') return yaml(text, { maxAliasCount: 0, logLevel: 'silent' });
  if (format === 'env') return { env: parseEnv(text) };
  return JSON5.parse(text) as unknown;
}

function protocolOf(type: string, url: string): ProviderProtocol | undefined {
  const kind = type.toLowerCase();
  if (/gemini|google-generative/.test(kind)) return 'gemini';
  if (/anthropic|^messages$/.test(kind) || /\/(anthropic|messages)\/?$/i.test(url)) return 'anthropic-messages';
  if (/responses/.test(kind) || /\/responses\/?$/i.test(url)) return 'openai-responses';
  if (!kind || /openai|chat.completions|^chat$|^api[-_]?key$|^compatible$/.test(kind)) return 'openai-chat-completions';
}

function modelIds(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.map(m => string(m) || string(object(m).id ?? object(m).model));
  return Object.entries(object(value)).map(([id, m]) => string(object(m).modelID ?? object(m).model ?? object(m).id) || id);
}

// Only resolve explicit API key variables in local, user-level configuration.
// Uploaded files cannot read the host environment, run a command or reference another file.
function keyValue(raw: unknown, env: NodeJS.ProcessEnv) {
  const value = string(raw);
  if (!value || /^[!@]|^\{file:|^file:|^<|^\*+|^sk-ant-oat|^Bearer\s/i.test(value)) return '';
  const ref = /^(?:\{env:|\$\{|\$)?([A-Z][A-Z0-9_]+)\}?$/.exec(value)?.[1];
  if (ref && /(?:_API_KEY|_APIKEY|_AUTH_TOKEN|_API_TOKEN)$/.test(ref)) return env[ref]?.trim() || '';
  if (ref && /_KEY$/.test(ref)) return '';
  if (/^\$|^\{|\$\{|\$\(|[\r\n]/.test(value) || /^(?:undefined|null|none|placeholder|your[-_].*)$/i.test(value)) return '';
  return value;
}

function collect(file?: { content: unknown; format: unknown }) {
  const candidates = new Map<string, Candidate>();
  const unreadable = new Set<string>();
  function add(origin: string, name: string, rawUrl: unknown, rawKey: string, type: string, models: string[],
               authType: 'api-key' | 'bearer' = 'api-key') {
    const url = string(rawUrl);
    if (/\$\{|\{env:|\{file:|[?&#]/i.test(url)) return;
    const protocol = protocolOf(type, url);
    if (!url || !protocol || candidates.size >= 100) return;
    let baseUrl: string;
    try { baseUrl = endpoint(url).replace(/\/(?:chat\/completions|messages|responses)$/i, ''); }
    catch { return; }
    const key = string(rawKey);
    if (key.length > 16384 || /[\u0000-\u001f\u007f]|^sk-ant-oat|^Bearer\s/i.test(key) || key && baseUrl.includes(key)) return;
    const safe = (s: string) => !/[\u0000-\u001f\u007f]/.test(s) && !(key && s.includes(key));
    const label = safe(name) && name.trim() ? name.trim().slice(0, 80) : new URL(baseUrl).hostname;
    const source = safe(origin) ? origin : 'API';
    // Only collapse aliases already recognized by the same-origin provider presets.
    const route = providerEndpoints({ baseUrl, protocol, authType })[0];
    const id = JSON.stringify([route.baseUrl, protocol, authType, key, key ? '' : source + label]);
    const prev = candidates.get(id);
    const ids = [...new Set([prev?.model ?? '', ...(prev?.savedModels ?? []), ...models.map(string)]
      .filter(m => m && m.length <= 256 && safe(m) && !/^\$|^\{/.test(m)))].slice(0, 50);
    candidates.set(id, {
      source: 'discovered', sourceId: '', name: prev?.name ?? label, baseUrl: prev?.baseUrl ?? baseUrl, key, protocol, authType,
      origins: [...new Set([...(prev?.origins ?? []), source])], model: ids[0] ?? '',
      ...(ids.length > 1 && { savedModels: ids.slice(1) }), ...(!key && { needsKey: true }),
    });
  }

  function scan(origin: string, input: unknown, env: NodeJS.ProcessEnv, auth: Obj = {}) {
    const root = object(input);
    const vars = { ...root, ...object(root.env) };
    // Standard environment pairs. Never pair a newly found URL with an unrelated ambient key.
    for (const [prop, url] of Object.entries(vars)) {
      const prefix = /^(.+?)_(?:BASE_URL|API_BASE|API_BASE_URL)$/.exec(prop)?.[1];
      if (!prefix) continue;
      const token = prefix === 'ANTHROPIC' && vars.ANTHROPIC_AUTH_TOKEN;
      const keyName = prefix === 'GOOGLE_GEMINI' ? vars.GEMINI_API_KEY ?? vars.GOOGLE_API_KEY : vars[prefix + '_API_KEY'];
      if (!token && !keyName) continue;
      const kind = prefix === 'ANTHROPIC' ? 'anthropic' : prefix.includes('GEMINI') ? 'gemini' : 'openai';
      add(origin, '', url, keyValue(token || keyName, env), kind,
        [string(vars[prefix + '_MODEL']), string(root.model)], token ? 'bearer' : 'api-key');
    }
    const aliases = object(root.models);
    function provider(id: string, input: unknown, kind = '', extra: string[] = []) {
      const cfg = object(input);
      const access = object(cfg.access);
      const api = object(cfg.api);
      const opts = { ...object(cfg.options), ...object(cfg.settings) };
      const url = cfg.baseURL ?? cfg.baseUrl ?? cfg.base_url ?? cfg.api_base ?? cfg.apiBase ??
        opts.baseURL ?? opts.baseUrl ?? api.baseUrl ?? cfg.url ?? cfg.endpoint;
      if (!url || cfg.requires_openai_auth || cfg.oauth || /oauth|subscription|login/i.test(string(cfg.type)) ||
          (access.type && access.type !== 'api-key')) return;
      const stored = Object.hasOwn(auth, id) ? object(auth[id]) : {};
      const authKey = ['api', 'api_key'].includes(string(stored.type)) ? stored.key : '';
      const ref = string(cfg.env_key ?? cfg.apiKeyEnv ?? cfg.envKey ?? list(cfg.env)[0]);
      const raw = cfg.apiKey ?? cfg.api_key ?? opts.apiKey ?? access.apiKey ?? cfg.experimental_bearer_token;
      const key = raw ? keyValue(raw, env) : string(authKey) || (ref ? keyValue('$' + ref, env) : '');
      if (!raw && !ref && !authKey && !kind && !cfg.models && !cfg.model && !api.type && !cfg.npm && !cfg.package) return;
      if (!key && stored.type === 'oauth' && !raw && !ref) return;
      const type = string(cfg.wire_api ?? api.type ?? cfg.api ?? cfg.protocol ?? cfg.dialect ?? cfg.npm ?? cfg.package ?? cfg.type) || kind;
      const models = [...extra, ...modelIds(cfg.models), ...modelIds(cfg.personalModelIds), string(cfg.model)];
      if (id) for (const m of Object.values(aliases)) {
        if (object(m).provider === id) models.push(string(object(m).model));
      }
      if (id && root.model_provider === id) models.push(string(root.model));
      if (id && string(root.model).startsWith(id + '/') && !cfg.models) models.push(string(root.model).slice(id.length + 1));
      add(origin, string(cfg.name ?? cfg.displayName ?? cfg.vendor) || id, url, key, type, models,
        cfg.authType === 'bearer' || cfg.experimental_bearer_token ? 'bearer' : 'api-key');
    }
    for (const [id, v] of Object.entries(object(root.model_providers))) {
      const profileModels = Object.values(object(root.profiles)).filter(p => object(p).model_provider === id).map(p => string(object(p).model));
      provider(id, v, 'responses', profileModels);
    }
    for (const table of [root.provider, root.providers, object(root.config).providers]) {
      for (const [id, v] of Object.entries(object(table))) provider(id, v);
      for (const v of list(table)) provider(string(object(v).id), v);
    }
    for (const rule of list(object(object(root.config).providerConfigRules).providerRules)) {
      provider(string(object(rule).providerName ?? object(rule).providerId), object(rule).config);
    }
    for (const [kind, models] of Object.entries(object(root.modelProviders))) {
      for (const m of list(models)) provider('', m, kind, [string(object(m).id)]);
    }
    for (const entry of [...list(input), ...list(root.models)]) {
      const item = object(entry);
      if (item.id === 'llm-pi-ai') {
        for (const [id, v] of Object.entries(object(object(item.config).providers))) provider(id, v);
      } else provider('', entry, '', [string(item.id ?? item.modelId)]);
    }
    // Also accept a plain BYOK record or a list of records from another agent.
    provider('', root);
    for (const [name, item] of Object.entries(root)) {
      if (['env','settings','provider','providers','model_providers','models','modelProviders','config'].includes(name)) continue;
      const entry = object(item);
      if (entry.apiKey || entry.api_key) provider(name, entry);
    }
  }

  if (file) {
    if (typeof file.content !== 'string' || !['json','jsonc','json5','toml','yaml','yml','env'].includes(string(file.format)))
      throw new Error('请选择 JSON、JSONC、JSON5、TOML、YAML 或 .env 配置文件。');
    try { scan('File', parse(file.content, string(file.format)), {}); }
    catch { throw new Error('无法解析配置，请检查文件格式和大小（最多 1 MB）。'); }
  } else {
    function read(agent: string, file: string) {
      try {
        if (!fs.existsSync(file)) return;
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > maxBytes) throw new Error();
        return parse(fs.readFileSync(file, 'utf8'), path.basename(file).split('.').pop()!);
      } catch { unreadable.add(agent); }
    }
    const home = os.homedir();
    const env = process.env;
    const config = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const opencode = env.OPENCODE_CONFIG_DIR || path.join(config, 'opencode');
    const pi = env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
    const files: [string, string, string[]][] = [
      ['Claude Code', env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), ['settings.json']],
      ['Codex', env.CODEX_HOME || path.join(home, '.codex'), ['config.toml']],
      ['OpenCode', opencode, ['opencode.json', 'opencode.jsonc', 'config.json']],
      ['Pi', pi, ['models.json']],
      ['Kimi Code', path.join(home, '.kimi'), ['config.toml']],
      ['Kimi Code', path.join(home, '.kimi-code'), ['config.toml']],
      ['CodeBuddy', path.join(home, '.codebuddy'), ['models.json', 'settings.json']],
      ['WorkBuddy', effectiveWorkbuddyConfigRoot(), ['models.json', 'settings.json']],
      ['Gemini', path.join(home, '.gemini'), ['settings.json', '.env']],
      ['Antigravity', path.join(home, '.gemini', 'antigravity-cli'), ['settings.json']],
      ['Qwen Code', env.QWEN_HOME || path.join(home, '.qwen'), ['settings.json', '.env']],
      ['Qoder', env.QODER_CONFIG_DIR || path.join(home, '.qoder'), ['settings.json']],
      ['Qoder CN', path.join(home, '.qoder-cn'), ['settings.json']],
      ['ZCode', path.join(home, '.zcode', 'v2'), ['provider_config.json']],
      ['DeepSeek Harness', path.join(home, '.dsh', 'profiles', 'desktop'), ['cordis.patch.yml', 'cordis.yml']],
    ];
    const openCodeAuth = path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'auth.json');
    for (const [agent, dir, names] of files) {
      const paths = names.map(n => path.join(dir, n));
      if (agent === 'OpenCode' && env.OPENCODE_CONFIG) paths.push(env.OPENCODE_CONFIG);
      for (const filename of new Set(paths)) {
        const data = read(agent, filename);
        if (!data) continue;
        try {
          const authFile = agent === 'Pi' ? path.join(pi, 'auth.json') : agent === 'OpenCode' ? openCodeAuth : undefined;
          scan(agent, data, env, authFile ? object(read(agent, authFile)) : {});
        } catch { unreadable.add(agent); }
      }
    }
    for (const acp of loadCustomAcpSpecs()) {
      if (acp.env) scan('Clab · ' + acp.name, { env: acp.env }, {});
    }
    // Only known matching base/key pairs are read from the running process.
    for (const [agent, prefix] of [['Claude Code','ANTHROPIC'], ['OpenAI','OPENAI'], ['CodeBuddy','CODEBUDDY'], ['DeepSeek','DEEPSEEK'], ['Gemini','GOOGLE_GEMINI']]) {
      if (!env[prefix + '_BASE_URL']) continue;
      const apiKey = prefix === 'GOOGLE_GEMINI' ? env.GEMINI_API_KEY || env.GOOGLE_API_KEY : env[prefix + '_API_KEY'];
      const token = prefix === 'ANTHROPIC' ? env.ANTHROPIC_AUTH_TOKEN : undefined;
      if (!apiKey && !token) continue;
      const kind = prefix === 'ANTHROPIC' ? 'anthropic' : prefix === 'GOOGLE_GEMINI' ? 'gemini' : 'openai';
      add(agent, '', env[prefix + '_BASE_URL'], keyValue(token || apiKey, {}), kind,
        [string(env[prefix + '_MODEL'])], token ? 'bearer' : 'api-key');
    }
    const custom = loadCustomSpecs();
    for (const p of savedProviderProfiles()) {
      const spec = custom.find(c => c.id === p.agentId);
      const agent = spec?.name ?? findDef(p.agentId)?.descriptor.name ?? p.agentId;
      const type = spec?.dialect ?? (p.agentId === 'gemini' ? 'gemini' : p.agentId === 'claude' ? 'anthropic' : 'openai');
      add('Clab · ' + agent, p.name === 'default' ? spec?.name || '' : p.name, p.baseUrl || spec?.baseUrl, p.key,
        type, [string(p.model), ...(spec?.models ?? [])], p.authType);
    }
  }
  // The review must cover the same origins and models even when a duplicate is removed.
  const snapshots = new Map<string, Candidate>();
  for (const candidate of candidates.values()) {
    const sourceId = createHmac('sha256', salt).update(JSON.stringify(candidate)).digest('hex');
    snapshots.set(sourceId, { ...candidate, sourceId });
  }
  return { candidates: snapshots, unreadable: [...unreadable] };
}

// File uploads live only in the host, for one short review session. Local selections
// are resolved again at save time, so edited files cannot substitute a different key.
export function scanProviders(existing: (ProviderView & { key: string })[], file?: { content: unknown; format: unknown }): ProviderDiscovery {
  const { candidates, unreadable } = collect(file);
  const sources = [...candidates.values()].map(candidate => {
    const { key, ...view } = candidate;
    const route = providerEndpoints(candidate)[0];
    const match = existing.find(p => p.key === key && providerEndpoints(p).some(e =>
      e.baseUrl === route.baseUrl && e.protocol === route.protocol && e.authType === route.authType));
    if (match) view.existingId = match.id;
    if (file) {
      const id = 'file-' + randomUUID();
      while (uploads.size >= 200) uploads.delete(uploads.keys().next().value!);
      uploads.set(id, candidate);
      setTimeout(() => uploads.delete(id), 15 * 60_000).unref();
      view.sourceId = id;
    }
    return view;
  });
  return { sources, unreadable };
}

export function resolveDiscoveredProvider(id: string) {
  return id.startsWith('file-') ? uploads.get(id) : collect().candidates.get(id);
}
