import type { Express, Request, Response } from 'express';
import { discoverProviders, bindProvider, changeBindings, cleanStalePiProviders, cleanStaleZcodeProviders, providerDraftConnection, providerSettings, providerSources, removeProvider, saveProvider, saveProviderFallback, sharedProviderForTest } from '../shared-providers.js';
import { listProviderModels, testProvider, type ProviderTestDialect } from '../agents/providerTest.js';
import { invalidateAllModelCaches } from '../model-cache.js';
import { registry } from '../agents/registry.js';
import { endpointForTest, providerEndpoints } from '../../shared/provider-endpoints.js';
import { saveProviderModels } from '../shared-providers.js';
import { activeModels, soleModel } from '../../shared/shared-providers.js';

function probeOptions(provider: ReturnType<typeof providerDraftConnection>, protocol = provider.protocol) {
  const route = endpointForTest(provider, protocol);
  const dialect: ProviderTestDialect = route.protocol === 'gemini' ? 'gemini' : route.protocol === 'anthropic-messages'
    ? 'anthropic' : route.protocol === 'openai-responses' ? 'openai-responses' : 'openai';
  return { baseUrl: route.baseUrl, dialect, apiKey: provider.key, authType: route.authType };
}

export function registerSharedProviderRoutes(app: Express, refreshContact?: (providerId: string) => void) {
  try { cleanStaleZcodeProviders(); } catch { console.warn('[shared-providers] 无法清理旧的 ZCode 临时配置'); }
  try { cleanStalePiProviders(); } catch { console.warn('[shared-providers] 无法清理旧的 Pi 临时配置'); }
  const run = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(fn(req)); } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '共享配置操作失败。' });
    }
  };
  const root = '/api/shared-providers';
  app.get(root, run(() => providerSettings()));
  app.get(root + '/sources', run(() => discoverProviders()));
  app.post(root + '/sources/file', run(req => discoverProviders({ content: req.body?.content, format: req.body?.format })));
  app.get(root + '/sources/:source', run(req => providerSources(req.params.source)));
  app.post(root, run(req => saveProvider(req.body ?? {})));
  app.post(root + '/models', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const provider = providerDraftConnection(req.body ?? {});
      // Some Messages gateways only publish the list on their OpenAI endpoint.
      // Only try approved routes for this connection, never a URL from a response.
      const tried = new Set<string>();
      let error: string | undefined;
      for (const route of providerEndpoints(provider)) {
        const options = probeOptions(provider, route.protocol);
        if (tried.has(options.baseUrl)) continue;
        tried.add(options.baseUrl);
        const result = await listProviderModels({ ...options, timeoutMs: 10000 });
        const models = result.models.filter(id => !id.includes(options.apiKey));
        if (models.length) { res.json({ ok: true, models }); return; }
        if (!result.ok) error ??= result.error?.replaceAll(options.apiKey, '[redacted]');
      }
      res.json({ ok: !error, models: [], error });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '无法读取模型清单。' });
    }
  });
  app.put(root + '/bindings', run(req => {
    const agents = changeBindings(req.body?.changes, req.body?.contact, req.body?.catalog);
    if (req.body?.contact) refreshContact?.(req.body.contact.providerId);
    invalidateAllModelCaches('sharedProviderBinding');
    for (const agent of agents) void registry.probeOne(agent, true).catch(() => {});
    return providerSettings();
  }));
  app.put(root + '/fallback', run(req => {
    saveProviderFallback(req.body?.providerId, req.body?.model);
    invalidateAllModelCaches('sharedProviderFallback');
    return providerSettings();
  }));
  app.put(root + '/bindings/:agent', run(req => {
    bindProvider(req.params.agent, req.body?.providerId, req.body?.model);
    invalidateAllModelCaches('sharedProviderBinding');
    void registry.probeOne(req.params.agent, true).catch(() => {});
    return providerSettings();
  }));
  app.post(root + '/:id/test', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const provider = sharedProviderForTest(req.params.id);
      if (!provider) { res.status(404).json({ error: '共享配置不存在。' }); return; }
      // The client may select a protocol but never supply a destination for a saved secret.
      const options = probeOptions(provider, req.body?.protocol);
      const model = req.body?.model ?? soleModel(provider);
      if (!activeModels(provider).includes(model)) throw new Error('请选择已启用的模型。');
      const result = await testProvider({ ...options, model });
      const chat = result.steps.find(step => step.step === 'chat');
      // Some gateways allow inference but restrict model discovery.
      res.json({ ok: chat?.ok ?? result.ok, steps: result.steps.map(({ step, ok, detail, latencyMs }) =>
        ({ step, ok, detail: detail.replaceAll(provider.key, '[redacted]'), latencyMs })) });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '连通性测试失败。' });
    }
  });
  app.put(root + '/:id/models', run(req => {
    const provider = saveProviderModels(req.params.id, req.body ?? {});
    if (provider.contactModels) refreshContact?.(provider.id);
    invalidateAllModelCaches('sharedProviderChanged');
    return req.query.settings === '1' ? providerSettings() : provider;
  }));
  app.put(root + '/:id', run(req => {
    const provider = saveProvider(req.body ?? {}, req.params.id);
    if (provider.contactModels) refreshContact?.(provider.id);
    invalidateAllModelCaches('sharedProviderChanged');
    return provider;
  }));
  app.delete(root + '/:id', run(req => { removeProvider(req.params.id); return providerSettings(); }));
}
