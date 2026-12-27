export const sharedProviderProtocols = ['anthropic-messages', 'openai-chat-completions', 'openai-responses', 'gemini'] as const;
export type ProviderProtocol = typeof sharedProviderProtocols[number];
export const sharedProviderAgents = { claude: 'Claude Code', zcode: 'ZCode', codex: 'Codex', 'deepseek-harness': 'DeepSeek Harness', pi: 'Pi' } as const;
export type SharedAgent = keyof typeof sharedProviderAgents;
export type ProviderEndpoint = {
  baseUrl: string; protocol: ProviderProtocol; authType: 'api-key' | 'bearer';
};
export type ProviderView = ProviderEndpoint & {
  id: string; name: string;
  /** Legacy selection. New services keep all IDs in the list and leave this empty. */
  model: string;
  /** Omitted = infer from the trusted preset. [] = only use the original endpoint. */
  endpoints?: ProviderEndpoint[];
  /** Enabled IDs other than the legacy selection, while direct chat is on. */
  contactModels?: string[];
  /** Keep the same additional models while direct chat is turned off. */
  savedModels?: string[];
  disabledModels?: string[];
};
export function activeModels(p: Pick<ProviderView, 'model' | 'contactModels' | 'savedModels'>) {
  const listed = p.contactModels ?? p.savedModels ?? [];
  return p.model ? [p.model, ...listed] : [...listed];
}
export function soleModel(p: ProviderView) {
  const models = activeModels(p);
  return models.length === 1 ? models[0] : '';
}
export function modelSelection(p: ProviderView) {
  return { active: activeModels(p), disabled: p.disabledModels ?? [] };
}
export type ContactChange = { providerId: string; previous: string[] | null; models: string[] | null };
export const contactAgentId = (providerId: string) => 'custom-shared-' + providerId;
/** Omitted model inherits a legacy selection. An empty string requires a new choice. */
export type ProviderBinding = { providerId: string; model?: string };
export type ProviderSettings = {
  providers: ProviderView[];
  bindings: Partial<Record<SharedAgent, ProviderBinding>>;
  /** Missing: use a sole compatible provider. Null: disable automatic fallback. */
  fallbackProviderId?: string | null;
  fallbackModel?: string;
};
export type ProviderSource = Omit<ProviderView, 'id'> & { source: 'claude' | 'claude-local' | 'zcode'; sourceId: string };
export function acceptsProvider(agent: SharedAgent, protocol: ProviderProtocol, authType: ProviderView['authType'] = 'api-key') {
  if (protocol === 'gemini') return false; // Native Gemini is handled by Clab's direct HTTP adapter.
  if (agent === 'pi') return true;
  if (agent === 'codex') return protocol === 'openai-responses';
  if (agent === 'deepseek-harness') return protocol !== 'anthropic-messages' || authType === 'api-key';
  return agent === 'zcode' || protocol === 'anthropic-messages';
}
