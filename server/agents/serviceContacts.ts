import { activeModels, contactAgentId, soleModel, type ProviderView } from '../../shared/shared-providers.js';
import { contactEndpoint } from '../../shared/provider-endpoints.js';
import { providerSettings } from '../shared-providers.js';
import { customSpecToDefinition } from './customAgents.js';
import type { AgentDefinition } from './definitions.js';

/** Derive a stable contact from its service. No second spec or credential is persisted. */
export function serviceContact(provider: ProviderView): AgentDefinition | undefined {
  const route = provider.contactModels && contactEndpoint(provider);
  const models = activeModels(provider);
  if (!route || !models.length) return;
  const def = customSpecToDefinition({
    id: contactAgentId(provider.id), name: provider.name, dialect: route.dialect,
    baseUrl: route.baseUrl, models, createdAt: 0,
  });
  delete def.credential;
  def.authEnvs = [];
  def.defaultModel = provider.model || soleModel(provider) || undefined;
  def.http = { ...def.http!, defaultModel: def.defaultModel, sharedProviderId: provider.id, authType: route.authType };
  def.descriptor.installHint = '在「设置 → API 服务商」里管理此联系人。';
  return def;
}

export function serviceContacts() {
  try {
    return providerSettings().providers.map(serviceContact).filter((d): d is AgentDefinition => !!d);
  } catch {
    // A corrupt settings file must not prevent loading unrelated agents at startup.
    console.warn('[Model services] Failed to load linked contacts.');
    return [];
  }
}
