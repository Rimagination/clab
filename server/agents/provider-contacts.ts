import { chatUrlOf } from '../../shared/providerUrl.js';
import type { AgentDefinition } from './definitions.js';
import { PROVIDERS } from '../../shared/provider-directory.js';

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
