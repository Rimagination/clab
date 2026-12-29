import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-shared-providers-'));
process.env.CLAB_DATA_DIR = dir;
process.env.HOME = process.env.USERPROFILE = dir;
process.env.CLAUDE_CONFIG_DIR = path.join(dir, '.claude');
try {
  const { saveCredential } = await import('../server/agent-credentials.js');
  const { bindProvider, boundProvider, fallbackProvider, providerForTurn, providerSettings, providerSources, removeProvider,
    saveProvider, saveProviderFallback, sharedModelValue, sharedModelOptions, boundModelValue, dshProviderPatch, zcodeProviderFile, zcodePersonalProviderFile, sharedProviderForTest,
    changeBindings, providerDraftConnection, saveProviderModels, openCodeProviderModel,
    piProviderFile, cleanStalePiProviders } = await import('../server/shared-providers.js');
  const { readZcodeModels } = await import('../server/agents/agentConfigModels.js');
  const { encodeZcodeModelId, parseZcodeModelId, ZCODE_NATIVE_MODEL } = await import('../shared/zcode-model.js');
  const { acceptsProvider, sharedProviderProtocols } = await import('../shared/shared-providers.js');
  const { claudeProfileEnv } = await import('../server/agents/claudeCredentials.js');
  const secret = 'fixture-private-key';
  const { serviceCatalog, popularServices, discoveredService } = await import('../src/serviceCatalog.js');
  const brands = serviceCatalog(key => key);
  const display = (name: string, baseUrl: string) => discoveredService(brands, { name, baseUrl });
  for (const name of ['deepseek', 'api.deepseek.com']) {
    const result = display(name, 'https://api.deepseek.com/anthropic');
    assert.equal(result.name, 'DeepSeek');
    assert.equal(result.alias, undefined);
  }
  assert.equal(display('openrouter', 'https://openrouter.ai/api/v1').name, 'OpenRouter');
  assert.equal(display('minimax', 'https://api.minimaxi.com/anthropic').name, 'MiniMax');
  assert.equal(display('OpencodeGo', 'https://opencode.ai/zen/go/v1').name, 'OpenCode Go');
  assert.equal(display('个人账户', 'https://api.deepseek.com/anthropic').alias, '个人账户');
  assert.equal(display('my-gateway', 'https://api.deepseek.com.example/v1').name, 'my-gateway');
  const ids = new Set(brands.map(p => p.id));
  assert.equal(ids.size, brands.length);
  assert.ok(popularServices.length <= 12 && popularServices.every(id => ids.has(id)));
  const directory = JSON.parse(fs.readFileSync('src/assets/provider-directory.json', 'utf8'));
  for (const [field, count] of Object.entries({ opencode: 330, cc: 84, zcode: 37 })) {
    const entries = directory.flatMap((p: Record<string, string[]>) => p[field] ?? []);
    assert.equal(new Set(entries).size, count, field);
    assert.equal(entries.length, count, field);
  }
  for (const brand of brands) {
    if (brand.logo) assert.ok(fs.existsSync(path.join('public/provider-logos', brand.logo)), brand.id);
    assert.ok(brand.methods.length > 0);
    assert.equal(new Set(brand.methods.map(m => m.key)).size, brand.methods.length, brand.id);
    for (const method of brand.methods) {
      if (method.docs) assert.equal(new URL(method.docs).protocol, 'https:');
      if (method.agent || method.external || method.template) {
        assert.ok(method.agent || method.docs);
        assert.deepEqual(method.routes, []);
        continue;
      }
      const [primary, ...endpoints] = method.routes;
      const draft = providerDraftConnection({ ...primary, endpoints, key: secret });
      assert.deepEqual(draft.endpoints, endpoints, method.key);
    }
  }
  const { providerPresets, endpointForAgent, endpointForTest, providerEndpoints } = await import('../shared/provider-endpoints.js');
  for (const preset of providerPresets) {
    const first = preset.routes[0];
    assert.deepEqual(providerEndpoints(first), preset.routes, preset.key);
    assert.ok(preset.routes.every(r => new URL(r.baseUrl).origin === preset.origin));
    assert.equal(endpointForAgent('codex', first)?.protocol, preset.routes.find(r => r.protocol === 'openai-responses')?.protocol);
    assert.equal(endpointForAgent('claude', first)?.protocol, preset.routes.find(r => r.protocol === 'anthropic-messages')?.protocol);
  }
  const root = 'https://llmapi.paratera.com';
  const legacy = saveProvider({ name: 'Original', key: secret, baseUrl: root, protocol: 'openai-chat-completions', model: 'example' });
  const saved = path.join(dir, 'shared-providers.json');
  const unchanged = fs.readFileSync(saved, 'utf8');
  assert.equal(endpointForTest(legacy, 'anthropic-messages').baseUrl, root + '/v1');
  assert.equal(providerSettings().providers[0].baseUrl, root);
  assert.equal(fs.readFileSync(saved, 'utf8'), unchanged);
  assert.equal(providerEndpoints({ ...legacy, baseUrl: root + '.example' }).length, 1);
  assert.equal(providerEndpoints({ ...legacy, baseUrl: root + '/unrelated' }).length, 1);
  assert.throws(() => saveProvider({ ...legacy, endpoints: [{ protocol: 'anthropic-messages', baseUrl: root + '/other', authType: 'bearer' }] }, legacy.id));
  assert.throws(() => saveProvider({ ...legacy, key: secret, endpoints: [{ protocol: 'anthropic-messages', baseUrl: 'https://other.example', authType: 'bearer' }] }, legacy.id));
  bindProvider('pi', legacy.id, 'pi-model');
  bindProvider('claude', legacy.id, 'claude-model');
  bindProvider('codex', legacy.id, '');
  assert.equal(boundProvider('pi')?.baseUrl, root + '/v1');
  assert.equal(boundProvider('pi')?.protocol, 'openai-chat-completions');
  assert.equal(boundProvider('codex')?.protocol, 'openai-responses');
  assert.equal(boundProvider('codex')?.baseUrl, root + '/v1');
  assert.equal(claudeProfileEnv({}).ANTHROPIC_BASE_URL, root);
  assert.equal(claudeProfileEnv({}).ANTHROPIC_AUTH_TOKEN, secret);
  assert.throws(() => saveProvider({ ...legacy, endpoints: [] }, legacy.id));
  const bindings = providerSettings().bindings;
  saveProvider({ ...legacy, model: 'default-2' }, legacy.id);
  assert.deepEqual(providerSettings().bindings, bindings);
  assert.equal(boundProvider('pi')?.model, 'pi-model');
  assert.equal(boundProvider('claude')?.model, 'claude-model');
  assert.equal(boundProvider('codex')?.model, 'default-2');
  assert.ok(!JSON.stringify(providerSettings()).includes(secret));
  for (const agent of ['pi', 'claude', 'codex']) bindProvider(agent, null, '');
  saveProviderFallback(legacy.id);
  assert.equal(fallbackProvider('claude')?.protocol, 'anthropic-messages');
  assert.equal(fallbackProvider('codex')?.baseUrl, root + '/v1');
  removeProvider(legacy.id);
  const gateway = saveProvider({ ...legacy, baseUrl: 'https://example.org/openai/v1', key: secret, endpoints: [
    { baseUrl: 'https://example.org/claude', protocol: 'anthropic-messages', authType: 'api-key', key: secret },
  ] });
  assert.equal(endpointForAgent('claude', gateway)?.baseUrl, 'https://example.org/claude');
  assert.equal(endpointForAgent('codex', gateway), undefined);
  assert.ok(!JSON.stringify(gateway).includes(secret));
  assert.throws(() => saveProvider({ ...gateway, endpoints: [...gateway.endpoints!, ...gateway.endpoints!] }, gateway.id));
  removeProvider(gateway.id);
  const [primary, ...alternates] = brands.find(p => p.id === 'mimo')!.methods[0].routes;
  const mimo = saveProvider({ ...primary, endpoints: alternates, name: 'MiMo', key: secret, model: 'gateway/mimo' });
  assert.equal(endpointForAgent('codex', mimo), undefined);
  assert.equal(endpointForAgent('opencode', mimo)?.baseUrl, 'https://api.xiaomimimo.com/v1');
  const deepseek = brands.find(p => p.id === 'deepseek')!.methods[0].routes;
  assert.equal(endpointForAgent('codex', deepseek[0])?.baseUrl, 'https://api.deepseek.com');
  assert.equal(endpointForAgent('codex', { ...deepseek[0], endpoints: [] }), undefined);
  saveProviderFallback(mimo.id);
  assert.equal(fallbackProvider('opencode'), undefined);
  const original = { agent: 'opencode', previousId: null, previousModel: '', previousNativeOnly: false };
  changeBindings([{ ...original, providerId: mimo.id }]);
  const env: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: '{"providers":{"old":{}}}' };
  const [alias, modelAlias] = openCodeProviderModel(env, providerForTurn('opencode')!).split('/');
  const openCodeConfig = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(openCodeConfig.providers.old, {});
  assert.equal(openCodeConfig.providers[alias].models[modelAlias].modelID, 'gateway/mimo');
  assert.equal(openCodeConfig.providers[alias].settings.baseURL, primary.baseUrl);
  assert.equal(env[openCodeConfig.providers[alias].env[0]], secret);
  assert.ok(!env.OPENCODE_CONFIG_CONTENT!.includes(secret));
  assert.throws(() => openCodeProviderModel({ OPENCODE_CONFIG_CONTENT: '[' }, providerForTurn('opencode')!));
  changeBindings([{ ...original, previousId: mimo.id, providerId: null, nativeOnly: true }]);
  assert.equal(providerForTurn('opencode'), undefined);
  assert.throws(() => changeBindings([{ ...original, providerId: mimo.id }]), /来源已变更/);
  assert.equal(fallbackProvider('pi')?.id, mimo.id);
  const piSource = { agent: 'pi', providerId: null, previousId: null, previousModel: '' };
  changeBindings([{ ...piSource, nativeOnly: true }]);
  assert.equal(fallbackProvider('pi'), undefined);
  changeBindings([{ ...piSource, nativeOnly: false, previousNativeOnly: true }]);
  assert.equal(fallbackProvider('pi')?.id, mimo.id);
  saveProviderFallback(null);
  removeProvider(mimo.id);
  const address = 'https://fixture.example/anthropic';
  saveCredential('claude', { name: 'source', baseUrl: address, key: secret, model: 'alpha', authType: 'bearer' });
  const [source] = providerSources('claude');
  assert.ok(source);
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: address, ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_MODEL: 'native' } }));
  const local = providerSources('claude').find(p => p.source === 'claude-local')!;
  assert.ok(local && !JSON.stringify(local).includes(secret));
  assert.equal(providerSettings().fallbackProviderId, null, 'brand new users must opt in to automatic fallback');
  const fromLocal = saveProvider({ ...local });
  assert.equal(fallbackProvider('claude'), undefined);
  saveProviderFallback('auto');
  assert.equal(providerSettings().fallbackProviderId, undefined, 'existing stores with no fallback field keep auto');
  assert.equal(providerDraftConnection(fromLocal).key, secret);
  assert.throws(() => providerDraftConnection({ ...fromLocal, baseUrl: 'https://changed.example' }));
  assert.equal(fromLocal.authType, 'bearer');
  removeProvider(fromLocal.id);
  assert.throws(() => saveProvider({ ...source, baseUrl: 'https://other.example' }));
  const provider = saveProvider({ ...source, name: 'team' });
  assert.equal(sharedProviderForTest(provider.id)?.key, secret, 'server-side test helper can read the secret');
  assert.equal(sharedProviderForTest('missing-provider'), undefined);
  assert.equal(boundProvider('claude'), undefined);
  assert.equal(fallbackProvider('claude')?.id, provider.id);
  assert.equal(fallbackProvider('deepseek-harness'), undefined);
  const dsh = saveProvider({ name: 'DSH fixture', protocol: 'openai-chat-completions', model: 'fixture/model',
    baseUrl: 'https://gateway.example/v1', key: secret });
  assert.equal(fallbackProvider('zcode'), undefined, 'no arbitrary choice between compatible providers');
  saveProviderFallback(dsh.id);
  assert.equal(fallbackProvider('claude'), undefined, 'preferred but incompatible');
  const dshFallback = providerForTurn('deepseek-harness', dsh.id)!;
  const [providerId, modelId] = JSON.parse(sharedModelValue('deepseek-harness', dshFallback));
  assert.equal(modelId, dsh.model);
  const patch = dshProviderPatch(dshFallback);
  const patchText = fs.readFileSync(patch.filename, 'utf8');
  assert.ok(!patchText.includes(secret), 'DSH overlay only contains a credential reference');
  assert.equal(JSON.parse(patchText)[0].config.providers[providerId].api, 'openai-completions');
  assert.deepEqual(Object.values(patch.env), [secret]);
  patch.cleanup();
  assert.ok(!fs.existsSync(patch.filename));
  saveProviderFallback(null);
  assert.throws(() => providerForTurn('deepseek-harness', dsh.id));
  removeProvider(dsh.id);
  saveProviderFallback('auto');
  bindProvider('claude', provider.id, 'alpha');
  const add = { agent: 'pi', previousId: null, previousModel: '', providerId: provider.id };
  assert.throws(() => changeBindings([add, { ...add, agent: 'codex' }]));
  assert.equal(boundProvider('pi'), undefined, 'one incompatible assistant blocks the entire batch');
  changeBindings([add, { ...add, agent: 'zcode' }]);
  assert.equal(boundProvider('pi')?.id, provider.id);
  assert.equal(boundProvider('claude')?.model, 'alpha', 'unchanged overrides survive');
  assert.throws(() => changeBindings([add]), 'stale binding updates must not overwrite a later edit');
  assert.throws(() => removeProvider(provider.id));
  changeBindings(['pi', 'zcode'].map(agent => ({ agent, previousId: provider.id, previousModel: '', providerId: null })));
  assert.equal(fallbackProvider('claude'), undefined, 'explicit binding has priority');
  bindProvider('zcode', provider.id, 'beta');
  assert.equal(claudeProfileEnv({}).ANTHROPIC_AUTH_TOKEN, secret);
  const profile = boundProvider('zcode')!;
  const native = zcodeProviderFile(profile);
  const config = JSON.parse(fs.readFileSync(native.filename, 'utf8')).config;
  assert.equal(config.defaultModelSelection.modelId, 'beta');
  assert.equal(config.providerConfigRules.providerRules[0].config.access.apiKey, secret);
  native.cleanup();
  assert.ok(!fs.existsSync(native.filename));
  for (const protocol of sharedProviderProtocols) {
    for (const authType of ['api-key', 'bearer'] as const) assert.equal(acceptsProvider('pi', protocol, authType), protocol !== 'gemini');
  }
  bindProvider('pi', provider.id, 'gamma');
  const piProfile = boundProvider('pi')!;
  assert.equal(piProfile.model, 'gamma');
  assert.equal(sharedModelValue('pi', piProfile), 'gamma');
  const piNative = piProviderFile(piProfile);
  const piText = fs.readFileSync(piNative.filename, 'utf8');
  assert.ok(piNative.filename.endsWith('.mjs'));
  assert.ok(!piText.includes(secret), 'Pi runtime extension only contains a credential reference');
  assert.ok(piText.includes('anthropicMessagesApi'));
  assert.ok(piText.includes("authorization: 'Bearer '"));
  assert.ok(!piText.includes('x-api-key'));
  assert.ok(piText.includes('"model":"gamma"') || piText.includes('"id":"gamma"'));
  assert.deepEqual(Object.values(piNative.env), [secret]);
  piNative.cleanup();
  assert.ok(!fs.existsSync(piNative.filename));
  bindProvider('pi', null, '');
  const piAnthropic = saveProvider({ name: 'Pi anthropic', protocol: 'anthropic-messages', model: 'claude-pi',
    baseUrl: 'https://gateway.example/anthropic/v1', key: secret });
  bindProvider('pi', piAnthropic.id, '');
  const piAnthropicNative = piProviderFile(boundProvider('pi')!);
  const piAnthropicText = fs.readFileSync(piAnthropicNative.filename, 'utf8');
  assert.ok(piAnthropicText.includes('"baseUrl":"https://gateway.example/anthropic"'), 'Pi strips the version layer for Anthropic');
  assert.ok(!piAnthropicText.includes('https://gateway.example/anthropic/v1'));
  assert.ok(!piAnthropicText.includes("authorization: 'Bearer '"), 'Anthropic api-key auth does not add a bearer header');
  piAnthropicNative.cleanup();
  bindProvider('pi', null, '');
  removeProvider(piAnthropic.id);
  const piChat = saveProvider({ name: 'Pi chat', protocol: 'openai-chat-completions', model: 'chat-model',
    baseUrl: 'https://gateway.example/api/v1', key: secret });
  bindProvider('pi', piChat.id, '');
  const piChatNative = piProviderFile(boundProvider('pi')!);
  const piChatText = fs.readFileSync(piChatNative.filename, 'utf8');
  assert.ok(piChatText.includes('openAICompletionsApi'));
  assert.ok(piChatText.includes('"api":"openai-completions"'));
  assert.ok(piChatText.includes('"baseUrl":"https://gateway.example/api/v1"'), 'OpenAI base URL is preserved');
  piChatNative.cleanup();
  bindProvider('pi', null, '');
  removeProvider(piChat.id);
  const piDir = path.join(dir, 'pi-runtime-providers');
  const liveRuntime = path.join(piDir, process.pid + '-' + randomUUID() + '.mjs');
  const staleRuntime = path.join(piDir, '2147483647-' + randomUUID() + '.mjs');
  fs.writeFileSync(liveRuntime, '');
  fs.writeFileSync(staleRuntime, '');
  cleanStalePiProviders();
  assert.ok(fs.existsSync(liveRuntime), 'cleanup keeps live Pi runtime files');
  assert.ok(!fs.existsSync(staleRuntime), 'cleanup removes Pi runtime files from dead processes');
  fs.rmSync(liveRuntime, { force: true });
  assert.ok(!JSON.stringify([source, providerSettings(), provider]).includes(secret));
  assert.throws(() => saveProvider({ ...provider, baseUrl: 'https://other.example' }, provider.id));
  assert.throws(() => saveProvider({ ...provider, protocol: 'openai-responses' }, provider.id));
  assert.throws(() => removeProvider(provider.id));
  assert.throws(() => bindProvider('codex', provider.id, 'x'));
  saveProvider({ ...provider, key: 'fixture-rotated' }, provider.id);
  assert.equal(boundProvider('zcode')?.key, 'fixture-rotated');
  assert.equal(claudeProfileEnv({}).ANTHROPIC_MODEL, 'alpha');
  bindProvider('claude', null, '');
  assert.equal(claudeProfileEnv({}).ANTHROPIC_AUTH_TOKEN, secret);
  bindProvider('zcode', null, '');
  const zdir = path.join(dir, '.zcode', 'v2');
  fs.mkdirSync(zdir, { recursive: true });
  const rule = config.providerConfigRules.providerRules[0];
  rule.config.api.type = 'openai-responses';
  fs.writeFileSync(path.join(zdir, 'provider_config.json'), JSON.stringify({ config: { providerConfigRules: {
    providerRules: [rule, { ...rule, config: { ...rule.config, access: { type: 'zhipu-account' } } }] },
  } }));
  const sources = providerSources('zcode');
  assert.equal(sources.length, 1);
  assert.ok(!JSON.stringify(sources).includes(secret));
  const imported = saveProvider({ ...sources[0] });
  assert.throws(() => bindProvider('claude', imported.id, ''));
  bindProvider('codex', imported.id, 'codex-model');
  assert.equal(boundProvider('codex')?.model, 'codex-model');
  assert.throws(() => saveProvider({ ...imported, protocol: 'openai-chat-completions' }, imported.id));
  bindProvider('codex', null, '');
  bindProvider('zcode', imported.id, '');
  assert.equal(boundProvider('zcode')?.key, secret);
  removeProvider(provider.id);
  assert.equal(providerSettings().providers.length, 1);

  /* ZCode 自定义模型：配置读取层 + 每轮临时 personal overlay（不改写 ~/.zcode）。 */
  const keyA = 'fixture-zcode-key-a';
  const keyB = 'fixture-zcode-key-b';
  const zcodeConfig = {
    schemaVersion: 1,
    config: {
      defaultModelSelection: { providerId: 'fixture-a', modelId: 'dup' },
      modelConfigRules: {
        providerModelRules: [
          { providerId: 'fixture-a', modelId: 'only-a', config: {
            enabled: false, properties: { temperature: { default: 0.2 } }, optionSpecs: { topP: { type: 'number' } } } },
          { providerId: 'fixture-a', modelId: 'unselected', config: { enabled: false } },
        ],
        manualProviderModelRules: [
          { providerId: 'fixture-b', modelId: 'only-b', config: { enabled: false, optionSpecs: { thinking: { type: 'boolean' } } } },
        ],
      },
      providerConfigRules: {
        providerRules: [
          {
            providerId: 'fixture-a', providerName: 'Fixture A', enabled: false,
            config: {
              group: 'standard-personal',
              access: { type: 'api-key', apiKey: keyA },
              api: { type: 'openai-chat-completions', baseUrl: 'https://fixture-a.example/v1' },
              builtinModelIds: ['must-not-leak'],
              personalModelIds: ['dup', 'only-a'],
            },
          },
          {
            providerId: 'fixture-b', providerName: 'Fixture B', enabled: true,
            config: {
              group: 'standard-personal',
              access: { type: 'api-key', apiKey: keyB },
              api: { type: 'openai-chat-completions', baseUrl: 'https://fixture-b.example/v1' },
              personalModelIds: ['dup', 'only-b'],
            },
          },
          {
            providerId: 'account:fixture-plan', providerName: 'Fixture Plan',
            config: {
              access: { type: 'api-key', apiKey: 'fixture-account-key' },
              api: { type: 'openai-chat-completions', baseUrl: 'https://account.example/v1' },
              personalModelIds: ['plan-only'],
            },
          },
          {
            providerId: 'builtin:fixture-builtin', providerName: 'Fixture Builtin',
            config: {
              access: { type: 'api-key', apiKey: 'fixture-builtin-key' },
              api: { type: 'openai-chat-completions', baseUrl: 'https://builtin.example/v1' },
              personalModelIds: ['builtin-only'],
            },
          },
          {
            providerId: 'fixture-incomplete', providerName: 'No Base URL',
            config: {
              access: { type: 'api-key', apiKey: 'fixture-incomplete-key' },
              api: { type: 'openai-chat-completions' },
              personalModelIds: ['incomplete-model'],
            },
          },
        ],
      },
    },
  };
  const rolloutDir = path.join(dir, '.zcode', 'cli', 'rollout');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const writeRollout = (line: object | string) =>
    fs.writeFileSync(path.join(rolloutDir, 'model-io-fixture.jsonl'), typeof line === 'string' ? line : JSON.stringify(line));
  const providerConfigFile = path.join(zdir, 'provider_config.json');
  const zcodeRaw = JSON.stringify(zcodeConfig);
  fs.writeFileSync(path.join(zdir, 'config.json'), '{}');
  fs.writeFileSync(providerConfigFile, zcodeRaw);
  writeRollout({ model: { providerId: 'fixture-a', modelId: 'only-a' } });

  const list = readZcodeModels()!;
  assert.ok(list, 'ZCode config models are readable');
  assert.equal(list.selectable, true);
  assert.ok(list.note?.includes('不改写'));
  assert.equal(list.models[0].modelId, ZCODE_NATIVE_MODEL);
  assert.equal(list.models[0].name, '跟随 ZCode 设置');
  assert.equal(list.models.length, 5, 'native + four custom models; account/builtin/incomplete excluded');
  assert.ok(list.models.every(m => !/(account|builtin):/.test(m.provider ?? '')));
  assert.equal(list.currentModel, encodeZcodeModelId('fixture-a', 'only-a'));
  const dups = list.models.filter(m => m.name === 'dup');
  assert.equal(dups.length, 2);
  assert.notEqual(dups[0].modelId, dups[1].modelId);
  assert.deepEqual(new Set(dups.map(m => m.providerName)), new Set(['Fixture A', 'Fixture B']));
  assert.ok(!JSON.stringify(list).includes(keyA) && !JSON.stringify(list).includes(keyB), 'model list never exposes credentials');
  assert.equal(parseZcodeModelId(list.currentModel)?.providerId, 'fixture-a');
  assert.equal(parseZcodeModelId(list.currentModel)?.modelId, 'only-a');
  assert.equal(parseZcodeModelId(ZCODE_NATIVE_MODEL), null);
  assert.equal(parseZcodeModelId('zcode:nope'), null);
  const tricky = { providerId: 'p/with slash:and%percent', modelId: 'm/with:colon%中文' };
  assert.deepEqual(parseZcodeModelId(encodeZcodeModelId(tricky.providerId, tricky.modelId)), tricky);

  const overlayA = zcodePersonalProviderFile('fixture-a', 'only-a', dir)!;
  assert.ok(overlayA, 'personal overlay created for a disabled provider rule');
  if (process.platform !== 'win32') assert.equal(fs.statSync(overlayA.filename).mode & 0o777, 0o600);
  const overlayAConfig = JSON.parse(fs.readFileSync(overlayA.filename, 'utf8')).config;
  assert.deepEqual(overlayAConfig.defaultModelSelection, { providerId: 'fixture-a', modelId: 'only-a' });
  assert.equal(overlayAConfig.providerConfigRules.providerRules.length, 1);
  assert.equal(overlayAConfig.providerConfigRules.providerRules[0].providerId, 'fixture-a');
  assert.equal(overlayAConfig.providerConfigRules.providerRules[0].enabled, true);
  assert.equal(overlayAConfig.providerConfigRules.providerRules[0].config.access.apiKey, keyA);
  assert.equal(overlayAConfig.providerConfigRules.providerRules[0].config.builtinModelIds, undefined);
  assert.equal(overlayAConfig.modelConfigRules.providerModelRules.length, 1);
  assert.equal(overlayAConfig.modelConfigRules.providerModelRules[0].modelId, 'only-a');
  assert.equal(overlayAConfig.modelConfigRules.providerModelRules[0].config.enabled, true);
  assert.deepEqual(overlayAConfig.modelConfigRules.providerModelRules[0].config.properties, { temperature: { default: 0.2 } });
  assert.deepEqual(overlayAConfig.modelConfigRules.providerModelRules[0].config.optionSpecs, { topP: { type: 'number' } });
  assert.equal(overlayAConfig.modelConfigRules.manualProviderModelRules.length, 0);
  assert.ok(!fs.readFileSync(overlayA.filename, 'utf8').includes('fixture-b'));
  overlayA.cleanup();
  assert.ok(!fs.existsSync(overlayA.filename), 'temporary overlay is cleaned up');

  const overlayB = zcodePersonalProviderFile('fixture-b', 'only-b', dir)!;
  const overlayBConfig = JSON.parse(fs.readFileSync(overlayB.filename, 'utf8')).config;
  assert.equal(overlayBConfig.modelConfigRules.providerModelRules.length, 0);
  assert.equal(overlayBConfig.modelConfigRules.manualProviderModelRules.length, 1);
  assert.equal(overlayBConfig.modelConfigRules.manualProviderModelRules[0].modelId, 'only-b');
  assert.equal(overlayBConfig.modelConfigRules.manualProviderModelRules[0].config.enabled, true);
  assert.deepEqual(overlayBConfig.modelConfigRules.manualProviderModelRules[0].config.optionSpecs, { thinking: { type: 'boolean' } });
  overlayB.cleanup();

  assert.equal(zcodePersonalProviderFile('fixture-a', 'missing-model', dir), null, 'stale model has no overlay');
  assert.equal(zcodePersonalProviderFile('account:fixture-plan', 'plan-only', dir), null, 'account providers are not overridable');
  assert.equal(zcodePersonalProviderFile('builtin:fixture-builtin', 'builtin-only', dir), null, 'builtin providers are not overridable');
  assert.equal(zcodePersonalProviderFile('missing-provider', 'dup', dir), null);
  assert.equal(fs.readFileSync(providerConfigFile, 'utf8'), zcodeRaw, 'overlay building never rewrites the user config');

  writeRollout({ model: { modelId: 'dup' } });
  assert.equal(readZcodeModels()!.currentModel, ZCODE_NATIVE_MODEL, 'ambiguous model-only history falls back to native');
  writeRollout({ model: { providerId: 'account:fixture-plan', modelId: 'plan-only' } });
  assert.equal(readZcodeModels()!.currentModel, ZCODE_NATIVE_MODEL, 'unmatched/account history falls back to native');
  writeRollout({ model: { modelId: 'only-b' } });
  assert.equal(readZcodeModels()!.currentModel, encodeZcodeModelId('fixture-b', 'only-b'), 'unique model-only history maps to that provider');
  writeRollout({ model: { providerId: 'fixture-a', modelId: 'dup' } });
  assert.equal(readZcodeModels()!.currentModel, encodeZcodeModelId('fixture-a', 'dup'), 'providerId disambiguates duplicate model names');
  fs.rmSync(rolloutDir, { recursive: true, force: true });
  assert.equal(readZcodeModels()!.currentModel, encodeZcodeModelId('fixture-a', 'dup'), 'without rollout, configured default selection is used');
  fs.writeFileSync(providerConfigFile, zcodeRaw);
  assert.equal(fs.readFileSync(providerConfigFile, 'utf8'), zcodeRaw);

  const { codexTurnReceipt, readCodexTurnMetadata } = await import('../server/agents/codexTurnReceipt.js');
  process.env.CODEX_HOME = dir;
  process.env.CODEX_SQLITE_HOME = dir;
  const id = randomUUID();
  const started = Date.now();
  fs.mkdirSync(path.join(dir, 'sessions'));
  const rollout = path.join(dir, 'sessions', 'rollout-' + id + '.jsonl');
  const index = new DatabaseSync(path.join(dir, 'state_5.sqlite'));
  index.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, model_provider TEXT)');
  index.prepare('INSERT INTO threads VALUES(?,?,?)').run(id, rollout, 'test-native');
  index.close();
  fs.writeFileSync(rollout, [
    { type: 'turn_context', payload: { turn_id: 'one', model: 'asked' } },
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: { plan_type: 'plus' } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'one' } },
    { type: 'event_msg', payload: { type: 'token_count', rate_limits: { plan_type: 'unrelated' } } },
  ].map(record => JSON.stringify({ timestamp: new Date(started).toISOString(), ...record })).join('\n'));
  assert.deepEqual(codexTurnReceipt(id, started, true), { requestedModel: 'asked', planName: 'plus', providerName: 'test-native' });
  assert.deepEqual(codexTurnReceipt(id, started, false), { requestedModel: 'asked', planName: 'plus' });
  assert.equal(codexTurnReceipt(id, started + 1, true), undefined);

  const event = (time: number, payload: object, type = 'event_msg') =>
    ({ timestamp: new Date(started + time).toISOString(), type, payload });
  const item = (itemId: string, begin: number, end: number, tokens: number, type = 'AgentMessage', threadId = id) => ({
    type: 'item_completed', thread_id: threadId, turn_id: 'resumed',
    item: { type, id: itemId }, started_at_ms: started + begin, completed_at_ms: started + end, content_token_count: tokens,
  });
  const firstText = event(400, item('one', 100, 400, 12));
  const records = [
    event(2, { type: 'thread_settings_applied', thread_id: id, thread_settings: { model_provider_id: 'openai', model: 'native-model' } }),
    event(10, { type: 'task_started', turn_id: 'resumed' }),
    firstText, firstText,
    event(900, item('tool', 400, 900, 100, 'CommandExecution')),
    event(1000, item('other', 900, 1000, 100, 'AgentMessage', randomUUID())),
    event(1400, item('two', 1000, 1400, 16)),
    event(1450, { turn_id: 'resumed', thread_id: id, turn_token_usage: { total_tokens: 42, input_tokens: 10, output_tokens: 32,
      cached_input_tokens: 8 },
      thread_token_usage: { total_tokens: 1000 } }, 'token_usage_record'),
    event(1500, { type: 'task_complete', turn_id: 'resumed' }),
  ];
  const writeRecords = (rows: typeof records) => fs.writeFileSync(rollout, rows.map(row => JSON.stringify(row)).join('\n'));
  writeRecords([...records, event(2001, { type: 'task_started', turn_id: 'later' })]);
  const receipt = { providerName: 'OpenAI', requestedModel: 'native-model' };
  const tokenBreakdown = { input: 10, generated: 32, cachedInput: 8 };
  assert.deepEqual(readCodexTurnMetadata(id, started, false, started + 2000), { turnId: 'resumed', receipt, tokens: 42, tokenBreakdown, text: { tokens: 28, durationMs: 700 } });
  assert.equal(readCodexTurnMetadata(id, started, false, started + 2100), undefined);
  writeRecords([...records.slice(0, -1), event(1455, { type: 'context_compacted', turn_id: 'resumed' }),
    event(1460, { type: 'token_count', turn_id: 'resumed', info: { model_context_window: 200000,
      last_token_usage: { input_tokens: 7654 }, total_token_usage: { total_tokens: 999999 } } }), records.at(-1)!]);
  assert.deepEqual(readCodexTurnMetadata(id, started, false, started + 2000)?.meter,
    { compacted: true, window: { kind: 'request', used: 7654, size: 200000 } });
  writeRecords([...records.slice(0, -1), event(1499, item('unmeasured', 1450, 1450, 2)), records.at(-1)!]);
  assert.deepEqual(readCodexTurnMetadata(id, started, false, started + 2000), { turnId: 'resumed', receipt, tokens: 42, tokenBreakdown });
  assert.deepEqual(readCodexTurnMetadata(id, started, false, started + 1499), { receipt });
  writeRecords([...records.slice(0, 2), event(1500, { type: 'task_complete', turn_id: 'resumed',
    error: { codex_error_info: 'usage_limit_exceeded', message: 'private URL' } })]);
  const failed = readCodexTurnMetadata(id, started, false, started + 2000);
  assert.equal(failed?.failure?.providerCode, 'usage_limit_exceeded');
  assert.match(failed!.failure!.message, /额度已耗尽/);
  assert.ok(!JSON.stringify(failed).includes('private URL'));
  assert.equal(readCodexTurnMetadata(id, started + 15, false, started + 2000), undefined);
  const http = await import('node:http');
  const seen: Array<{ url?: string; authorization?: string; xApiKey?: string; body?: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      seen.push({
        url: req.url,
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        body,
      });
      res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/chat/completions') {
          res.end(JSON.stringify({ choices: [{ message: { content: 'DIRECT_OK' } }] }));
          return;
        }
      if (req.url === '/v1/models') res.end(JSON.stringify({ data: [{ id: 'gpt-test' }] }));
      else if (req.url === '/v1/responses' || req.url === '/v1/messages') res.end(JSON.stringify({ ok: true }));
      else { res.statusCode = 404; res.end('{}'); }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const { serviceContacts } = await import('../server/agents/serviceContacts.js');
  const { HttpAdapter } = await import('../server/agents/adapters/http.js');
  const combined = saveProvider({ name: 'Both', baseUrl: 'http://127.0.0.1:' + port + '/v1',
    protocol: 'openai-chat-completions', key: secret, model: 'primary', endpoints: [
      { protocol: 'anthropic-messages', authType: 'bearer', baseUrl: 'http://127.0.0.1:' + port },
    ] });
  const enable = { providerId: combined.id, previous: null, models: ['alt', 'primary', 'alt'] };
  const link = { agent: 'claude', previousId: null, previousModel: '', providerId: combined.id, model: 'override' };
  assert.throws(() => changeBindings([link], { ...enable, models: [''] }));
  assert.equal(boundProvider('claude'), undefined, 'invalid contact must not partially bind assistants');
  changeBindings([link], enable);
  const [def] = serviceContacts();
  assert.ok(def && !JSON.stringify(def).includes(secret) && !def.credential);
  assert.deepEqual(def.models, ['primary', 'alt']);
  assert.throws(() => changeBindings([], enable), 'stale contact update');
  const direct = new HttpAdapter(def);
  const sendDirect = async () => {
    const events = [];
    for await (const event of direct.send({ sessionId: randomUUID(), prompt: 'Test', model: 'alt', pureMode: true,
      signal: AbortSignal.timeout(8000), cwd: dir, permissionMode: 'plan' })) events.push(event);
    assert.ok(events.some(e => e.type === 'text' && e.content === 'DIRECT_OK'), JSON.stringify(events));
    assert.equal(JSON.parse(seen.at(-1)!.body!).model, 'alt');
  };
  await sendDirect();
  assert.equal(seen.at(-1)?.authorization, 'Bearer ' + secret);
  saveProvider({ ...combined, key: 'rotated' }, combined.id);
  assert.equal(boundProvider('claude')?.key, 'rotated');
  await sendDirect();
  assert.equal(seen.at(-1)?.authorization, 'Bearer rotated');
  assert.equal(boundProvider('claude')?.model, 'override');
  changeBindings([], { providerId: combined.id, previous: ['alt'], models: null });
  assert.equal(serviceContacts().length, 0);
  assert.deepEqual(sharedProviderForTest(combined.id)?.savedModels, ['alt']);
  assert.equal(boundProvider('claude')?.model, 'override');
  changeBindings([], enable);
  assert.equal(serviceContacts()[0].descriptor.id, def.descriptor.id);
  const previous = { active: ['primary', 'alt'], disabled: [] };
  const update = { previous, active: ['primary', 'two', 'three'], disabled: ['alt'] };
  for (const invalid of [['primary', 'primary'], ['alt'], ['  '], Array.from({ length: 51 }, (_, i) => String(i))])
    assert.throws(() => saveProviderModels(combined.id, { ...update, active: invalid }));
  const edited = saveProviderModels(combined.id, { ...update, key: 'ignored', baseUrl: 'https://other.invalid' });
  assert.ok(!('key' in edited));
  assert.equal(sharedProviderForTest(combined.id)?.key, 'rotated');
  assert.equal(edited.baseUrl, combined.baseUrl);
  assert.deepEqual(serviceContacts()[0].models, update.active);
  assert.throws(() => saveProviderModels(combined.id, update), 'reject stale edits');
  const beforeSelection = providerSettings().bindings;
  assert.deepEqual(sharedModelOptions('claude', boundProvider('claude')!).map(m => m.name), [...update.active, 'override']);
  for (const model of update.active) {
    assert.equal(boundModelValue('claude', model), model);
    assert.equal(providerForTurn('claude', undefined, model)?.model, model);
    assert.equal(claudeProfileEnv({}, model).ANTHROPIC_MODEL, model);
  }
  assert.equal(boundModelValue('claude', 'alt'), '');
  assert.throws(() => providerForTurn('claude', undefined, 'alt'), /对话框/);
  assert.throws(() => providerForTurn('claude', undefined, 'stale-native-model'), /对话框/);
  assert.deepEqual(providerSettings().bindings, beforeSelection);
  changeBindings([{ agent: 'claude', providerId: combined.id, previousId: combined.id, previousModel: 'override' }]);
  assert.equal(boundProvider('claude')?.model, '');
  assert.ok(claudeProfileEnv({}).ANTHROPIC_BASE_URL, 'connection checks work before choosing a chat model');
  assert.throws(() => providerForTurn('claude'), /对话框/);
  assert.equal(providerForTurn('claude', undefined, 'three')?.model, 'three');
  bindProvider('claude', combined.id, 'override');
  changeBindings([{ agent: 'deepseek-harness', providerId: combined.id, previousId: null, previousModel: '' }]);
  const harness = boundProvider('deepseek-harness')!;
  assert.equal(harness.model, '');
  const harnessModels = sharedModelOptions('deepseek-harness', harness);
  assert.deepEqual(harnessModels.map(m => m.name), update.active);
  for (const m of harnessModels) assert.equal(providerForTurn('deepseek-harness', undefined, m.modelId)?.model, m.name);
  assert.throws(() => providerForTurn('deepseek-harness', undefined, 'two'));
  bindProvider('deepseek-harness', null, '');
  assert.throws(() => bindProvider('pi', combined.id, 'alt'));
  const blocked = [];
  const beforeDisabled = seen.length;
  for await (const event of direct.send({ sessionId: randomUUID(), prompt: 'Test', model: 'alt', pureMode: true,
    signal: AbortSignal.timeout(8000), cwd: dir, permissionMode: 'plan' })) blocked.push(event);
  assert.ok(blocked.some(e => e.type === 'error'));
  assert.equal(seen.length, beforeDisabled, 'stale contacts cannot call a disabled model');
  // Removing a legacy selection must not silently retarget a consumer.
  bindProvider('pi', combined.id, '');
  bindProvider('zcode', combined.id, 'three');
  saveProviderFallback(combined.id, 'three');
  const snapshot = { active: update.active, disabled: update.disabled };
  const switched = { active: ['three', 'two'], disabled: ['alt', 'primary'] };
  saveProviderModels(combined.id, { previous: snapshot, ...switched });
  assert.equal(boundProvider('pi')?.model, '');
  assert.throws(() => providerForTurn('pi'), /对话框/);
  assert.equal(fallbackProvider('pi'), undefined);
  assert.equal(providerSettings().bindings.pi?.providerId, combined.id);
  assert.equal(providerSettings().fallbackModel, 'three');
  assert.equal(boundProvider('zcode')?.model, 'three');
  assert.equal(serviceContacts()[0].defaultModel, undefined);
  assert.throws(() => changeBindings([{ ...link, agent: 'pi', previousId: combined.id, model: 'primary' }],
    undefined, { id: combined.id, previous: snapshot }), /模型列表已变更/);
  assert.equal(boundProvider('claude')?.model, 'override');
  assert.deepEqual(serviceContacts()[0].models, switched.active);
  assert.throws(() => saveProvider({ ...edited, previous: snapshot }, combined.id), /模型列表已变更/);
  const removed = { active: ['two'], disabled: ['alt', 'primary'] };
  saveProviderModels(combined.id, { previous: switched, ...removed });
  assert.throws(() => providerForTurn('zcode'), /对话框/);
  assert.throws(() => providerForTurn('pi'), /对话框/);
  assert.equal(providerSettings().fallbackProviderId, null);
  assert.equal(providerSettings().fallbackModel, undefined);
  bindProvider('pi', combined.id, 'two');
  assert.equal(providerForTurn('pi')?.model, 'two');
  assert.deepEqual(serviceContacts()[0].models, removed.active);
  const empty = { active: [], disabled: [] };
  saveProviderModels(combined.id, { previous: removed, ...empty });
  assert.throws(() => providerForTurn('pi'), /对话框/);
  assert.equal(boundProvider('claude')?.model, 'override');
  assert.equal(serviceContacts().length, 0);
  assert.equal(sharedProviderForTest(combined.id)?.key, 'rotated');
  bindProvider('zcode', null, '');
  bindProvider('pi', null, '');
  saveProviderModels(combined.id, { previous: empty, ...snapshot });
  assert.equal(serviceContacts()[0].descriptor.id, def.descriptor.id);
  saveProviderModels(combined.id, { ...previous, previous: { active: update.active, disabled: update.disabled } });
  bindProvider('claude', null, '');
  assert.throws(() => removeProvider(combined.id), 'active contact prevents accidental deletion');
  changeBindings([], { providerId: combined.id, previous: previous.active, models: null });
  removeProvider(combined.id);
  const catalog = saveProvider({ name: 'Catalog', baseUrl: root, key: secret, protocol: 'openai-chat-completions',
    addModels: ['two', 'one', 'two'] });
  assert.equal(catalog.model, '');
  assert.deepEqual(catalog.savedModels, ['two', 'one']);
  saveProviderFallback('auto');
  assert.equal(fallbackProvider('pi'), undefined);
  saveProviderFallback(catalog.id, 'one');
  assert.equal(fallbackProvider('pi')?.model, 'one');
  removeProvider(catalog.id);
  seen.length = 0;
  const { testProvider } = await import('../server/agents/providerTest.js');
  const responsesResult = await testProvider({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    dialect: 'openai-responses',
    apiKey: 'fixture-test-key',
    authType: 'bearer',
    model: 'gpt-test',
  });
  assert.equal(responsesResult.ok, true);
  assert.equal(responsesResult.chatUrl, `http://127.0.0.1:${port}/v1/responses`);
  const responsesCall = seen.find(call => call.url === '/v1/responses');
  assert.ok(responsesCall, 'Responses protocol hits /responses');
  const responsesBody = JSON.parse(responsesCall.body ?? '{}');
  assert.equal(responsesBody.model, 'gpt-test');
  assert.equal(responsesBody.input, 'ping');
  assert.equal(responsesCall.authorization, 'Bearer fixture-test-key');
  seen.length = 0;
  const anthropicResult = await testProvider({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    dialect: 'anthropic',
    apiKey: 'fixture-test-key',
    authType: 'bearer',
    model: 'claude-test',
  });
  assert.equal(anthropicResult.ok, true);
  const anthropicCall = seen.find(call => call.url === '/v1/messages');
  assert.ok(anthropicCall, 'Anthropic protocol hits /messages');
  assert.equal(anthropicCall.authorization, 'Bearer fixture-test-key');
  assert.equal(anthropicCall.xApiKey, undefined);
  await new Promise<void>(resolve => server.close(() => resolve()));
  // Cross-agent discovery must work without calling any provider or reading the user's real profiles.
  const { discoverProviders } = await import('../server/shared-providers.js');
  for (const key of Object.keys(process.env)) if (key.endsWith('_BASE_URL')) delete process.env[key];
  Object.assign(process.env, {
    CODEX_HOME: path.join(dir, '.codex'), XDG_CONFIG_HOME: path.join(dir, '.config'), XDG_DATA_HOME: path.join(dir, '.local/share'),
    OPENCODE_CONFIG_DIR: path.join(dir, '.config/opencode'), OPENCODE_CONFIG: '', PI_CODING_AGENT_DIR: path.join(dir, '.pi/agent'),
    QWEN_HOME: path.join(dir, '.qwen'), QODER_CONFIG_DIR: path.join(dir, '.qoder'), TEST_PROVIDER_API_KEY: secret,
  });
  function configFile(file: string, value: unknown) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  }
  configFile('.codex/config.toml', [
    'model_provider = "other"', 'model = "other-coder"', '[model_providers.other]',
    'name = "DeepSeek"', 'base_url = "https://api.deepseek.com"', 'env_key = "TEST_PROVIDER_API_KEY"',
    'wire_api = "responses"', '[model_providers.official]', 'requires_openai_auth = true',
    'base_url = "https://subscription.invalid"', 'env_key = "TEST_PROVIDER_API_KEY"',
  ].join('\n'));
  const ocFile = '.config/opencode/opencode.jsonc';
  const ocData = {
    providers: {
      mimo: { package: '@opencode/ai/providers/openai-compatible', settings: {baseURL:'https://api.xiaomimimo.com/v1'},
        models: { alias: {modelID:'mimo-1'}, 'mimo-2': {} } },
      signIn: { settings: {baseURL:'https://oauth.invalid'}, models: { premium: {} } },
    },
    provider: { other: { npm:'@ai-sdk/anthropic', options: {baseURL:'https://other.example/anthropic', apiKey:secret}, models:{'claude-a':{}} } },
  };
  configFile(ocFile, '// fixture\n' + JSON.stringify(ocData));
  configFile('.local/share/opencode/auth.json', {mimo:{type:'api',key:secret},signIn:{type:'oauth',access:'private-login'}});
  configFile('.pi/agent/models.json',{providers:{
    backup:{baseUrl:'https://api.xiaomimimo.com/v1',api:'openai-completions',apiKey:secret,models:[{id:'mimo-3'}]},
    second:{baseUrl:'https://api.xiaomimimo.com/v1',api:'openai-completions',apiKey:'separate-key',models:[{id:'mimo-4'}]},
  }});
  configFile('.kimi/config.toml','[providers.x]\ntype="openai_legacy"\nbase_url="https://kimi.example/v1"\napi_key="fixture-private-key"\n[models.f]\nprovider="x"\nmodel="model-f"');
  configFile('.dsh/profiles/desktop/cordis.patch.yml','- id: llm-pi-ai\n  config:\n    providers:\n      mine:\n        api: openai-completions\n        baseURL: https://harness.example/v1\n        apiKeyEnv: TEST_PROVIDER_API_KEY\n        models: [{id: harness-test}]');
  configFile('.qoder/settings.json', '{invalid');
  configFile('.codebuddy/models.json', [{url:'https://buddy.example/v1/chat/completions',id:'custom-id',apiKey:secret}]);
  configFile('.gemini/.env','GEMINI_API_KEY=fixture-private-key\nGOOGLE_GEMINI_BASE_URL=https://gemini.example');
  const before = JSON.stringify(providerSettings());
  const discovery = discoverProviders();
  assert.equal(JSON.stringify(providerSettings()), before);
  assert(discovery.unreadable.includes('Qoder'));
  assert(!/private-login|fixture-private-key|separate-key|oauth.invalid|subscription.invalid/.test(JSON.stringify(discovery)));
  const named = (name: string) => discovery.sources.find(p => p.origins?.includes(name))!;
  assert.equal(named('Codex').protocol, 'openai-responses');
  assert.equal(named('Codex').model, 'other-coder');
  assert.equal(named('Kimi Code').model, 'model-f');
  assert.equal(named('DeepSeek Harness').model, 'harness-test');
  assert.equal(named('CodeBuddy').baseUrl, 'https://buddy.example/v1');
  assert.equal(named('Gemini').protocol, 'gemini');
  const found = discovery.sources.find(p => p.origins?.includes('OpenCode') && p.origins.includes('Pi'))!;
  assert.deepEqual([found.model,...found.savedModels!], ['mimo-1','mimo-2','mimo-3']);
  assert.equal(discovery.sources.filter(p => p.baseUrl === found.baseUrl).length, 2);
  assert.throws(() => providerDraftConnection({ ...found, baseUrl:'https://elsewhere.invalid' }));
  assert.equal(providerDraftConnection(found).key, secret);
  const fromDiscovery = saveProvider({ ...found, model: undefined, addModels: [found.model, ...found.savedModels!] });
  assert.equal(discoverProviders().sources.find(p=>p.sourceId===found.sourceId)?.existingId,fromDiscovery.id);
  configFile('.local/share/opencode/auth.json', {mimo:{type:'api',key:'updated-key'}});
  const changed = discoverProviders().sources.find(p => p.origins?.includes('OpenCode') && p.model === 'mimo-1')!;
  configFile('.local/share/opencode/auth.json', {mimo:{type:'api',key:'rotated-key'}});
  assert.throws(() => providerDraftConnection(changed), /不存在|变更/);
  const fileSources = discoverProviders({ format:'json', content:JSON.stringify({providers:{
    byok:{apiKey:secret,baseURL:'https://my.example/v1',models:['choose-me']},
    ref:{env_key:'TEST_PROVIDER_API_KEY',baseURL:'https://ref.example/v1'},
    cmd:{apiKey:'!never-run',baseUrl:'https://command.example/v1'},
  }})});
  assert.equal(fileSources.sources.length,3);
  assert.equal(providerDraftConnection(fileSources.sources[0]).key,secret);
  for(const ref of fileSources.sources.slice(1)) {
    assert(ref.needsKey);
    assert.throws(()=>providerDraftConnection(ref));
    assert.equal(providerDraftConnection({...ref,key:'provided-key'}).key,'provided-key');
  }
  assert(!JSON.stringify(fileSources).includes(secret));
  const aliases = discoverProviders({ format: 'json', content: JSON.stringify([
    { baseUrl: 'https://api.deepseek.com', apiKey: secret, model: 'one' },
    { baseUrl: 'https://api.deepseek.com/v1', apiKey: secret, model: 'two' },
    { baseUrl: 'https://private.example', apiKey: secret, model: 'three' },
    { baseUrl: 'https://private.example/v1', apiKey: secret, model: 'four' },
  ]) }).sources;
  assert.equal(aliases.length, 3);
  assert.deepEqual(aliases[0].savedModels, ['two']);
  const savedAlias = saveProvider({ ...aliases[0] });
  const again = discoverProviders({ format: 'env', content: 'OTHER_BASE_URL=https://api.deepseek.com\nOTHER_API_KEY=' + secret });
  assert.equal(again.sources[0].existingId, savedAlias.id);
  assert.throws(()=>discoverProviders({format:'json',content:'{"apiKey":"fixture-private-key",'}),e=>!String(e).includes(secret));
  console.log('通过：本机来源发现、跨 Agent 去重、密钥隔离、文件导入、原登录隔离、配置变更保护。');
  console.log('通过：双向来源导入、两个 Agent 共用、独立模型、轮换、掩码、协议限制、解除绑定、原账号恢复、临时文件清理和连接测试协议。');
} finally {
  (await import('../server/db.js')).default.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
