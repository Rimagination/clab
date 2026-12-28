import { endpoint, field } from './provider-validation.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { scanProviders, resolveDiscoveredProvider } from './provider-discovery.js';
import { routeToValue } from '../shared/model-route.js';
import { dataDirPath } from './paths.js';
import { listProfiles, readSavedClaudeProfile } from './agent-credentials.js';
import { activeModels, modelSelection, sharedProviderProtocols, sharedProviderAgents, soleModel } from '../shared/shared-providers.js';
import { contactEndpoint, endpointForAgent, providerEndpoints } from '../shared/provider-endpoints.js';
import type { ProviderBinding, ProviderEndpoint, ProviderView, ProviderSource, ProviderSettings, ProviderProtocol, SharedAgent } from '../shared/shared-providers.js';

type PrivateProvider = ProviderView & { key: string; enabledModels?: string[] };
type Store = Omit<ProviderSettings, 'providers'> & { providers: PrivateProvider[] };
const file = path.join(dataDirPath, 'shared-providers.json');

function read(): Store {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    // Only new stores start with fallback disabled. An absent field in an existing file means auto.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { providers: [], bindings: {}, fallbackProviderId: null };
    throw new Error('无法读取共享配置。');
  }
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('共享配置文件格式错误。'); }
  if (!Array.isArray(data?.providers) || !data.bindings || typeof data.bindings !== 'object') throw new Error('共享配置文件格式错误。');
  return data;
}

function write(store: Store) {
  fs.mkdirSync(dataDirPath, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function publicProvider({ id, name, baseUrl, protocol, model, authType, endpoints, contactModels, savedModels, disabledModels, balanceQuery }: PrivateProvider): ProviderView {
  return { id, name, baseUrl, protocol, model, authType, ...(balanceQuery && {balanceQuery}), ...(endpoints && { endpoints }), ...(contactModels && { contactModels }),
    ...(savedModels && { savedModels }), ...(disabledModels && { disabledModels }) };
}

export type SharedProviderWithSecret = PrivateProvider;

/**
 * 仅服务端按配置 ID 读取明文配置（连通性测试、用户选定的建议服务）。
 * 调用方绝不能把它直接序列化给前端（API 一律走 publicProvider）。
 */
export function sharedProviderById(id: string): SharedProviderWithSecret | undefined {
  return read().providers.find(p => p.id === id);
}
export const sharedProviderForTest = sharedProviderById;

export function providerSettings(): ProviderSettings {
  const store = read();
  return { providers: store.providers.map(publicProvider), bindings: store.bindings, fallbackProviderId: store.fallbackProviderId,
    fallbackModel: store.fallbackModel, nativeOnly: store.nativeOnly };
}

function nativeClaudeSource(): (ProviderSource & { key: string }) | undefined {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  let env;
  try { env = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')).env; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('无法读取 Claude Code 用户设置。');
  }
  const token = env?.ANTHROPIC_AUTH_TOKEN;
  const key = token || env?.ANTHROPIC_API_KEY;
  if (typeof key !== 'string' || !key.trim() || /\$\{|^\$\w+/.test(key) || !env.ANTHROPIC_BASE_URL) return;
  let baseUrl: string;
  try { baseUrl = endpoint(env.ANTHROPIC_BASE_URL); } catch { return; }
  return { source: 'claude-local', sourceId: 'user-settings', name: '本机 Claude Code', key, baseUrl,
    model: typeof env.ANTHROPIC_MODEL === 'string' ? env.ANTHROPIC_MODEL : '', protocol: 'anthropic-messages',
    authType: token ? 'bearer' : 'api-key' };
}

function zcodeSources() {
  const source = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
  let raw: string;
  try { raw = fs.readFileSync(source, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('无法读取 ZCode 的第三方配置。');
  }
  let rules;
  try { rules = JSON.parse(raw.replace(/^\uFEFF/, '')).config?.providerConfigRules?.providerRules; }
  catch { throw new Error('ZCode 的第三方配置文件格式错误。'); }
  const results: (ProviderSource & { key: string })[] = [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    const cfg = rule?.config;
    if (cfg?.access?.type !== 'api-key' || !cfg.access.apiKey || cfg.api?.type === 'gemini' || !sharedProviderProtocols.includes(cfg.api?.type)
      || !cfg.api?.baseUrl || typeof rule.providerId !== 'string') continue;
    let baseUrl: string;
    try { baseUrl = endpoint(cfg.api.baseUrl); } catch { continue; }
    const ids = Array.isArray(cfg.personalModelIds) ? [...new Set<string>(cfg.personalModelIds
      .filter((m: unknown) => typeof m === 'string' && m.trim().length && m.length <= 256)
      .map((m: string) => m.trim()))] : [];
    results.push({ source: 'zcode', sourceId: rule.providerId, name: rule.providerName || rule.providerId,
      key: cfg.access.apiKey, baseUrl, protocol: cfg.api.type, authType: 'api-key',
      model: ids[0] || '', ...(ids.length > 1 && { savedModels: ids.slice(1, 50) }) });
  }
  return results;
}

export function discoverProviders(file?: { content: unknown; format: unknown }) {
  return scanProviders(read().providers, file);
}

export function providerSources(source: unknown): ProviderSource[] {
  if (source === 'claude') {
    const saved: ProviderSource[] = listProfiles('claude').profiles.flatMap(p => {
      if (!p.configured || !p.baseUrl) return [];
      let baseUrl: string;
      try { baseUrl = endpoint(p.baseUrl); } catch { return []; }
      return [{ source: 'claude' as const, sourceId: p.name, name: p.name, model: p.defaultModel ?? '', baseUrl,
        protocol: 'anthropic-messages' as const, authType: readSavedClaudeProfile(p.name).authType ?? 'api-key' }];
    });
    const local = nativeClaudeSource();
    if (local) { const { key, ...view } = local; saved.push(view); }
    return saved;
  }
  if (source === 'zcode') return zcodeSources().map(({ key, ...view }) => view);
  throw new Error('未知配置来源。');
}

function extraEndpoints(value: unknown, primary: ProviderEndpoint, existing?: ProviderEndpoint[]) {
  if (!Array.isArray(value) || value.length >= sharedProviderProtocols.length) throw new Error('无效的接口列表。');
  const seen = new Set([primary.protocol]);
  return value.map((entry): ProviderEndpoint => {
    const protocol = entry?.protocol;
    const authType = entry?.authType;
    if (!sharedProviderProtocols.includes(protocol) || seen.has(protocol)) throw new Error('接口协议无效或重复。');
    if (authType !== 'api-key' && authType !== 'bearer') throw new Error('未知鉴权方式。');
    const baseUrl = endpoint(entry.baseUrl);
    if (new URL(baseUrl).origin !== new URL(primary.baseUrl).origin)
      throw new Error('共享同一密钥的接口必须同源。其他域名请单独添加服务。');
    if (existing && !existing.some(r => r.baseUrl === baseUrl && r.protocol === protocol))
      throw new Error('自定义接口地址已变更，请重新输入密钥。');
    seen.add(protocol);
    return { protocol, baseUrl, authType };
  });
}

function connection(input: Record<string, unknown>, old?: PrivateProvider): Omit<PrivateProvider, 'id' | 'model' | 'name'> {
  let source;
  if (!old && input.source) {
    if (input.source === 'discovered') {
      source = resolveDiscoveredProvider(field(input.sourceId, '来源'));
      if (source && (source.authType !== input.authType || source.key && input.key)) throw new Error('来源已变更，请重新选择。');
    } else if (input.source === 'claude') {
      const p = readSavedClaudeProfile(field(input.sourceId, '来源'));
      source = { ...p, authType: p.authType ?? 'api-key', protocol: 'anthropic-messages' };
    } else if (input.source === 'claude-local' && input.sourceId === 'user-settings') {
      source = nativeClaudeSource();
    } else if (input.source === 'zcode') {
      source = zcodeSources().find(p => p.sourceId === input.sourceId);
    }
    if (!source) throw new Error('所选来源已不存在。');
    if (endpoint(source.baseUrl) !== endpoint(input.baseUrl) || source.protocol !== input.protocol)
      throw new Error('来源已变更，请重新选择。');
  }
  const baseUrl = endpoint(source?.baseUrl ?? input.baseUrl);
  const protocol = (source?.protocol ?? input.protocol) as ProviderProtocol;
  if (!sharedProviderProtocols.includes(protocol)) throw new Error('不支持该接口协议。');
  const authType = source?.authType ?? input.authType ?? 'api-key';
  if (authType !== 'api-key' && authType !== 'bearer') throw new Error('未知鉴权方式。');
  const key = field(source?.key || input.key || (old?.baseUrl === baseUrl ? old.key : undefined), '密钥', 16384);
  const primary: ProviderEndpoint = { protocol, baseUrl, authType };
  const unchanged = old && old.baseUrl === baseUrl && old.protocol === protocol;
  const requested = Object.hasOwn(input, 'endpoints') ? input.endpoints : unchanged ? old.endpoints : undefined;
  const approved = !source && input.key ? undefined : [...providerEndpoints(primary), ...(unchanged ? old.endpoints ?? [] : [])];
  const endpoints = requested == null ? undefined : extraEndpoints(requested, primary, approved);
  return { key, ...primary, endpoints };
}

/** Server only. Resolve a draft without saving it or returning credentials to the client. */
export function providerDraftConnection(input: Record<string, unknown>) {
  const old = input.id ? read().providers.find(p => p.id === input.id) : undefined;
  if (input.id && !old) throw new Error('共享配置不存在。');
  return connection(input, old);
}

function checkedModels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error('每个服务最多添加 50 个模型。');
  return value.map(m => field(m, '模型'));
}

// Store each enabled ID once, preserving the legacy contactModels representation.
function setModels(provider: PrivateProvider, active: string[], disabled: string[], direct: boolean) {
  const all = [...active, ...disabled];
  if (all.length > 50) throw new Error('每个服务最多添加 50 个模型。');
  if (new Set(all).size !== all.length) throw new Error('模型 ID 重复。');
  if (!active.includes(provider.model)) provider.model = '';
  const listed = active.filter(id => id !== provider.model);
  delete provider.contactModels;
  delete provider.savedModels;
  delete provider.disabledModels;
  if (direct) provider.contactModels = listed;
  else if (listed.length) provider.savedModels = listed;
  if (disabled.length) provider.disabledModels = disabled;
}

export function saveProviderModels(id: string, input: Record<string, unknown>) {
  const store = read();
  const provider = store.providers.find(p => p.id === id);
  if (!provider) throw new Error('模型服务不存在。');
  const current = modelSelection(provider);
  if (JSON.stringify(input.previous) !== JSON.stringify(current)) throw new Error('模型列表已变更，请重新打开模型服务。');
  const active = checkedModels(input.active);
  const disabled = checkedModels(input.disabled);
  // Retain the service link. Never substitute another model or the agent's own credentials.
  for (const binding of Object.values(store.bindings)) {
    if (binding?.providerId !== id) continue;
    const selected = binding.model ?? provider.model;
    if (selected && !active.includes(selected) && (current.active.includes(selected) || disabled.includes(selected)))
      binding.model = '';
  }
  if (store.fallbackProviderId === id && !active.includes(store.fallbackModel || provider.model)) {
    store.fallbackProviderId = null;
    delete store.fallbackModel;
  }
  setModels(provider, active, disabled, !!provider.contactModels);
  write(store);
  return publicProvider(provider);
}

export function validateBalanceQuery(base: string, value: unknown): ProviderView['balanceQuery'] {
  if (value == null) return;
  const { path, field, currency } = value as Record<string, unknown>;
  if (typeof path !== 'string' || typeof field !== 'string' || !path.trim() && !field.trim()) {
    if (path === '' && field === '') return;
    throw new Error('请填写余额查询路径和数值字段。');
  }
  const origin = new URL(base);
  if (origin.protocol !== 'https:' || path.length > 180 || !/^\/[\w.-]+(?:\/[\w.-]+)*\/?$/.test(path) ||
      new URL(path, origin).pathname !== path || !/^[\w-]+(?:\.[\w-]+){0,9}$/.test(field) ||
      field.length > 160 || (currency !== 'CNY' && currency !== 'USD')) {
    throw new Error('余额查询仅支持同一 HTTPS 服务的绝对路径和以点分隔的 JSON 字段。');
  }
  return { path, field, currency };
}

export function saveProvider(input: Record<string, unknown>, id?: string) {
  const store = read();
  const old = id ? store.providers.find(p => p.id === id) : undefined;
  if (id && !old) throw new Error('共享配置不存在。');
  if (old && input.previous !== undefined && JSON.stringify(input.previous) !== JSON.stringify(modelSelection(old)))
    throw new Error('模型列表已变更，请重新打开模型服务。');
  const config = connection(input, old);
  const name = field(input.name, '名称', 80);
  const model = input.model === undefined || input.model === '' ? old?.model ?? '' : field(input.model, '模型');
  const provider: PrivateProvider = { id: old?.id ?? randomUUID(), name, ...config, model };
  provider.balanceQuery = validateBalanceQuery(config.baseUrl, input.balanceQuery === undefined
    ? (old?.baseUrl === config.baseUrl ? old.balanceQuery : undefined) : input.balanceQuery);
  if (old?.contactModels && !contactEndpoint(provider)) throw new Error('请先关闭直接对话，或保留一个兼容的接口。');
  const added = checkedModels(input.addModels ?? []);
  const active = [...new Set([model, ...(old ? activeModels(old) : []), ...added].filter(Boolean))];
  setModels(provider, active, (old?.disabledModels ?? []).filter(m => !active.includes(m)), !!old?.contactModels);
  for (const agent of Object.keys(sharedProviderAgents) as SharedAgent[]) {
    if (id && store.bindings[agent]?.providerId === id && !endpointForAgent(agent, provider)) throw new Error('请先解除不兼容的 Agent 绑定。');
  }
  if (old) store.providers[store.providers.indexOf(old)] = provider;
  else store.providers.push(provider);
  write(store);
  return publicProvider(provider);
}

export function removeProvider(id: string) {
  const store = read();
  if (store.providers.find(p => p.id === id)?.contactModels) throw new Error('请先关闭此服务的直接对话。');
  if (Object.values(store.bindings).some(b => b?.providerId === id)) throw new Error('请先解除使用此配置的 Agent。');
  if (store.fallbackProviderId === id) {
    store.fallbackProviderId = null;
    delete store.fallbackModel;
  }
  store.providers = store.providers.filter(p => p.id !== id);
  write(store);
}

function setBinding(store: Store, agent: string, providerId: unknown, model: unknown, nativeOnly = false) {
  if (!Object.hasOwn(sharedProviderAgents, agent)) throw new Error('此 Agent 尚未接入共享配置。');
  const id = agent as SharedAgent;
  if (store.nativeOnly?.includes(id)) store.nativeOnly = store.nativeOnly.filter(a => a !== id);
  if (providerId === null && nativeOnly === true) (store.nativeOnly ??= []).push(id);
  if (providerId === null) delete store.bindings[id];
  else {
    const provider = store.providers.find(p => p.id === providerId);
    if (!provider || !endpointForAgent(id, provider)) throw new Error('该 Agent 与所选配置不兼容。');
    const binding: ProviderBinding = { providerId: provider.id };
    if (model) {
      binding.model = field(model, '模型');
      if (provider.disabledModels?.includes(binding.model)) throw new Error('请先在模型列表中启用此模型。');
    } else if (model === undefined && provider.model && !soleModel(provider)) {
      // A new link must not inherit a multi-model service's legacy first pick.
      binding.model = '';
    }
    store.bindings[id] = binding;
  }
}

export function bindProvider(agent: string, providerId: unknown, model: unknown) {
  const store = read();
  setBinding(store, agent, providerId, model);
  write(store);
}

// Validate the full selection against the values shown to the user, then write once.
export function changeBindings(changes: unknown, contact?: unknown, catalog?: { id: string; previous: unknown }): SharedAgent[] {
  if (!Array.isArray(changes) || (!changes.length && !contact) || changes.length > Object.keys(sharedProviderAgents).length)
    throw new Error('请选择要修改的助手。');
  const store = read();
  if (catalog) {
    const provider = store.providers.find(p => p.id === catalog.id);
    if (!provider || JSON.stringify(modelSelection(provider)) !== JSON.stringify(catalog.previous))
      throw new Error('模型列表已变更，请重新打开模型服务。');
  }
  if (contact !== undefined) {
    if (!contact || typeof contact !== 'object') throw new Error('联系人配置无效。');
    const { providerId, previous, models } = contact as Record<string, unknown>;
    const provider = store.providers.find(p => p.id === providerId);
    if (!provider || JSON.stringify(previous) !== JSON.stringify(provider.contactModels ?? null))
      throw new Error('联系人配置已变更，请重新打开模型服务。');
    if (models === null) setModels(provider, activeModels(provider), provider.disabledModels ?? [], false);
    else {
      if (!contactEndpoint(provider)) throw new Error('直接对话需要 Chat Completions、Messages 或 Gemini 接口。');
      const active = [...new Set([provider.model, ...checkedModels(models)].filter(Boolean))];
      setModels(provider, active, provider.disabledModels ?? [], true);
    }
  }
  const agents = new Set<SharedAgent>();
  for (const change of changes) {
    const agent = change?.agent as SharedAgent;
    if (typeof agent !== 'string' || !Object.hasOwn(sharedProviderAgents, agent) || agents.has(agent))
      throw new Error('助手无效。');
    const previous = store.bindings[agent];
    if ((previous?.providerId ?? null) !== change.previousId || (previous?.model ?? '') !== change.previousModel)
      throw new Error('绑定已变更，请重新打开模型服务后再试。');
    if (change.previousNativeOnly !== undefined && change.previousNativeOnly !== !!store.nativeOnly?.includes(agent))
      throw new Error('模型来源已变更，请重新打开后再试。');
    setBinding(store, agent, change.providerId, change.model, change.nativeOnly);
    agents.add(agent);
  }
  write(store);
  return [...agents];
}

/** Only call in the host. Never serialize the result in an HTTP response. */
export function boundProvider(agent: string): PrivateProvider | undefined {
  if (!Object.hasOwn(sharedProviderAgents, agent)) return;
  const store = read();
  const binding = store.bindings[agent as SharedAgent];
  if (!binding) return;
  const provider = store.providers.find(p => p.id === binding.providerId);
  const route = provider && endpointForAgent(agent as SharedAgent, provider);
  if (!provider || !route) throw new Error('共享配置不可用，请检查绑定。');
  // Snapshot the catalog before applying the legacy preference. Older bindings
  // may have a private, manually entered model that other agents must not see.
  const enabledModels = activeModels(provider);
  if (binding.model && !enabledModels.includes(binding.model) && !provider.disabledModels?.includes(binding.model))
    enabledModels.push(binding.model);
  return { ...provider, ...route, enabledModels, model: binding.model ?? (provider.model || soleModel(provider)) };
}

export function saveProviderFallback(value: unknown, selected?: unknown) {
  const store = read();
  delete store.fallbackModel;
  if (value === 'auto') delete store.fallbackProviderId;
  else if (value === null) store.fallbackProviderId = null;
  else {
    const provider = store.providers.find(p => p.id === value);
    if (!provider || typeof value !== 'string') throw new Error('请选择有效的备用配置。');
    const model = selected === undefined ? provider.model || soleModel(provider) : field(selected, '备用模型');
    if (!activeModels(provider).includes(model)) throw new Error('请选择已启用的备用模型。');
    store.fallbackProviderId = value;
    store.fallbackModel = model;
  }
  write(store);
}

export function fallbackProvider(agent: string): PrivateProvider | undefined {
  if (!Object.hasOwn(sharedProviderAgents, agent)) return;
  const store = read();
  const id = agent as SharedAgent;
  // OpenCode only uses external keys after an explicit binding. Old fallback rules
  // must not silently enroll it when this adapter becomes available.
  if (id === 'opencode' || store.nativeOnly?.includes(id) || store.bindings[id] || store.fallbackProviderId === null) return;
  const compatible = store.providers.flatMap(provider => {
    const route = endpointForAgent(id, provider);
    return route ? [{ ...provider, ...route }] : [];
  });
  const selected = store.fallbackProviderId ? compatible.find(p => p.id === store.fallbackProviderId)
    : compatible.length === 1 ? compatible[0] : undefined;
  if (!selected) return;
  const model = store.fallbackModel || selected.model || soleModel(selected);
  if (activeModels(selected).includes(model)) return { ...selected, model };
}

export function providerForTurn(agent: string, fallbackId?: string, requested?: string): PrivateProvider | undefined {
  if (!fallbackId) {
    const provider = boundProvider(agent);
    if (!provider) return;
    const value = requested || sharedModelValue(agent, provider);
    const selected = sharedModelOptions(agent, provider).find(m => m.modelId === value);
    if (!selected) throw new Error('请在对话框中重新选择「' + provider.name + '」已启用的模型。');
    return { ...provider, model: selected.name };
  }
  const provider = fallbackProvider(agent);
  if (provider?.id !== fallbackId) throw new Error('备用模型配置已变更，请重新选择模型后再试。');
  return provider;
}

export function sharedModelValue(agent: string, provider: ProviderView): string {
  if (!provider.model) return '';
  return agent === 'deepseek-harness'
    ? routeToValue({ providerId: dshProviderId(provider.id), modelId: provider.model, origin: 'user' })
    : provider.model;
}

export function sharedModelOptions(agent: string, provider: PrivateProvider) {
  return (provider.enabledModels ?? [provider.model]).filter(Boolean).map(name => ({
    modelId: sharedModelValue(agent, { ...provider, model: name }), name, providerName: provider.name,
  }));
}

/** Give just this standalone OpenCode process its own provider. The model alias
 * keeps gateway IDs (including slashes) out of OpenCode's provider/model parser. */
export function openCodeProviderModel(env: NodeJS.ProcessEnv, provider: SharedProviderWithSecret) {
  if (provider.protocol !== 'openai-chat-completions') throw new Error('OpenCode 需要 Chat Completions 接口。');
  let config;
  try { config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}'); }
  catch { throw new Error('无法读取 OpenCode 的临时配置，请检查 OPENCODE_CONFIG_CONTENT。'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('OpenCode 临时配置无效。');
  const id = 'clab-' + randomUUID();
  const keyEnv = 'CLAB_OPENCODE_PROVIDER_KEY';
  config.providers = { ...config.providers, [id]: {
    name: 'Clab', env: [keyEnv], package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: provider.baseUrl },
    models: { selected: { name: 'Clab', modelID: provider.model } },
  } };
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  env[keyEnv] = provider.key;
  return id + '/selected';
}

export function boundModelValue(agent: string, requested?: string) {
  const provider = boundProvider(agent);
  if (!provider) return;
  const value = requested || sharedModelValue(agent, provider);
  return sharedModelOptions(agent, provider).some(m => m.modelId === value) ? value : '';
}

function dshProviderId(id: string) { return 'clab-' + id.replaceAll('-', ''); }

/** The patch file carries a credential reference; the key goes only to the ACP child. */
export function dshProviderPatch(provider: PrivateProvider) {
  const filename = path.join(dataDirPath, 'dsh-provider-' + process.pid + '-' + randomUUID() + '.json');
  const api = provider.protocol === 'openai-chat-completions' ? 'openai-completions' : provider.protocol;
  const apiKeyEnv = 'CLAB_DSH_PROVIDER_KEY';
  const config = { providers: { [dshProviderId(provider.id)]: {
    displayName: provider.name, apiKeyEnv, api, baseURL: provider.baseUrl,
    models: (provider.enabledModels ?? [provider.model]).filter(Boolean).map(id => ({ id })),
  } } };
  fs.mkdirSync(dataDirPath, { recursive: true, mode: 0o700 });
  fs.writeFileSync(filename, JSON.stringify([{ id: 'llm-pi-ai', config }]), { mode: 0o600, flag: 'wx' });
  return { filename, env: { [apiKeyEnv]: provider.key }, cleanup: () => {
    try { fs.rmSync(filename, { force: true }); } catch { /* The overlay contains no credential. */ }
  } };
}

/** ZCode reads a native provider file. Give each running child only its selected credential. */
export function zcodeProviderFile(p: PrivateProvider) {
  const dir = path.join(dataDirPath, 'zcode-runtime-providers');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = path.join(dir, process.pid + '-' + randomUUID() + '.json');
  const native = { schemaVersion: 1, config: {
    defaultModelSelection: { providerId: p.id, modelId: p.model },
    modelConfigRules: { providerModelRules: [{ providerId: p.id, modelId: p.model, config: { enabled: true } }], manualProviderModelRules: [] },
    providerConfigRules: { providerRules: [{ providerId: p.id, providerName: p.name, enabled: true,
      config: { group: 'standard-personal', access: { type: 'api-key', apiKey: p.key },
        api: { type: p.protocol, baseUrl: p.baseUrl }, personalModelIds: [p.model] } }] },
  } };
  const cleanup = () => { try { fs.rmSync(filename, { force: true }); } catch { /* Retry at host startup. */ } };
  try { fs.writeFileSync(filename, JSON.stringify(native), { mode: 0o600, flag: 'wx' }); }
  catch (e) { cleanup(); throw e; }
  return { filename, cleanup };
}

/** ZCode personal provider overlay：只复制选中的 provider 与模型，按轮传给子进程。 */
export function zcodePersonalProviderFile(providerId: string, modelId: string, home = os.homedir()) {
  if (!providerId || !modelId || providerId.startsWith('account:') || providerId.startsWith('builtin:')) return null;
  const source = path.join(home, '.zcode', 'v2', 'provider_config.json');
  let raw: string;
  try { raw = fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; }
  let providerConfig: any;
  try { providerConfig = JSON.parse(raw); } catch { return null; }
  const rules = providerConfig?.config?.providerConfigRules?.providerRules;
  const rule = Array.isArray(rules)
    ? rules.find((item: any) => item?.providerId === providerId)
    : undefined;
  const cfg = rule?.config;
  if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.personalModelIds) || !cfg.personalModelIds.includes(modelId)) return null;
  if (typeof cfg.api?.type !== 'string' || !cfg.api.type || typeof cfg.api?.baseUrl !== 'string' || !cfg.api.baseUrl.trim()) return null;
  if (typeof cfg.access?.type !== 'string' || !cfg.access.type) return null;
  if (cfg.access.type === 'api-key' && (typeof cfg.access.apiKey !== 'string' || !cfg.access.apiKey.trim())) return null;

  const providerRule = JSON.parse(JSON.stringify(rule));
  delete providerRule.config.builtinModelIds;
  providerRule.enabled = true;
  const modelConfigRules = providerConfig?.config?.modelConfigRules;
  const providerRules = Array.isArray(modelConfigRules?.providerModelRules) ? modelConfigRules.providerModelRules : [];
  const manualRules = Array.isArray(modelConfigRules?.manualProviderModelRules) ? modelConfigRules.manualProviderModelRules : [];
  const matches = (item: any) => item?.providerId === providerId && item?.modelId === modelId;
  const existingProviderRule = providerRules.find(matches);
  const existingManualRule = manualRules.find(matches);
  const existing = existingProviderRule ?? existingManualRule;
  const selectedRule = {
    providerId,
    modelId,
    config: existing?.config && typeof existing.config === 'object'
      ? { ...JSON.parse(JSON.stringify(existing.config)), enabled: true }
      : { enabled: true },
  };
  const native = { schemaVersion: 1, config: {
    defaultModelSelection: { providerId, modelId },
    modelConfigRules: {
      providerModelRules: existingProviderRule ? [selectedRule] : (existingManualRule ? [] : [selectedRule]),
      manualProviderModelRules: existingManualRule && !existingProviderRule ? [selectedRule] : [],
    },
    providerConfigRules: { providerRules: [providerRule] },
  } };
  const dir = path.join(dataDirPath, 'zcode-runtime-providers');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = path.join(dir, process.pid + '-' + randomUUID() + '.json');
  const cleanup = () => { try { fs.rmSync(filename, { force: true }); } catch { /* Retry at host startup. */ } };
  try { fs.writeFileSync(filename, JSON.stringify(native), { mode: 0o600, flag: 'wx' }); }
  catch (e) { cleanup(); throw e; }
  return { filename, cleanup };
}

/** Pi 运行时临时扩展：不含密钥，只通过环境变量引用。 */
export function piProviderFile(p: PrivateProvider) {
  const dir = path.join(dataDirPath, 'pi-runtime-providers');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = path.join(dir, process.pid + '-' + randomUUID() + '.mjs');
  const providerId = 'clab-pi-' + p.id.replaceAll('-', '');
  const api = p.protocol === 'openai-chat-completions' ? 'openai-completions' : p.protocol;
  const baseUrl = p.protocol === 'anthropic-messages' ? p.baseUrl.replace(/\/v1$/i, '') : p.baseUrl;
  const factory = p.protocol === 'anthropic-messages'
    ? 'anthropicMessagesApi'
    : p.protocol === 'openai-responses' ? 'openAIResponsesApi' : 'openAICompletionsApi';
  const keyEnv = 'CLAB_PI_PROVIDER_KEY';
  const auth = p.protocol === 'anthropic-messages' && p.authType === 'bearer'
    ? `return key ? { auth: { headers: { authorization: 'Bearer ' + key } }, source: 'Clab shared provider' } : undefined;`
    : `return key ? { auth: { apiKey: key }, source: 'Clab shared provider' } : undefined;`;
  const model = {
    id: p.model, name: p.model, api, provider: providerId, baseUrl,
    reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000, maxTokens: 16384,
  };
  const source = `import { createProvider, ${factory} } from "@earendil-works/pi-ai/compat";
const provider = createProvider({
  id: ${JSON.stringify(providerId)},
  name: ${JSON.stringify(p.name)},
  baseUrl: ${JSON.stringify(baseUrl)},
  auth: { apiKey: { name: 'Clab shared provider', async resolve({ ctx }) {
    const key = await ctx.env(${JSON.stringify(keyEnv)});
    ${auth}
  } } },
  models: [${JSON.stringify(model)}],
  api: ${factory}(),
});
export default function (pi) { pi.registerProvider(provider); }
`;
  const cleanup = () => { try { fs.rmSync(filename, { force: true }); } catch { /* Retry at host startup. */ } };
  try { fs.writeFileSync(filename, source, { mode: 0o600, flag: 'wx' }); }
  catch (e) { cleanup(); throw e; }
  return { filename, providerId, env: { [keyEnv]: p.key }, cleanup };
}

export function cleanStaleZcodeProviders() {
  const dir = path.join(dataDirPath, 'zcode-runtime-providers');
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    const match = /^(\d+)-[a-f0-9-]{36}\.json$/.exec(entry);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') fs.rmSync(path.join(dir, entry), { force: true });
    }
  }
}

export function cleanStalePiProviders() {
  const dir = path.join(dataDirPath, 'pi-runtime-providers');
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    const match = /^(\d+)-[a-f0-9-]{36}\.mjs$/.exec(entry);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') fs.rmSync(path.join(dir, entry), { force: true });
    }
  }
}
