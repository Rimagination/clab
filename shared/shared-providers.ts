export const sharedProviderProtocols = ['anthropic-messages', 'openai-chat-completions', 'openai-responses', 'gemini'] as const;
export type ProviderProtocol = typeof sharedProviderProtocols[number];
export const sharedProviderAgents = { claude: 'Claude Code', zcode: 'ZCode', codex: 'Codex', 'deepseek-harness': 'DeepSeek Harness', pi: 'Pi' } as const;
export type SharedAgent = keyof typeof sharedProviderAgents;
export type ProviderEndpoint = {
  baseUrl: string; protocol: ProviderProtocol; authType: 'api-key' | 'bearer';
};
export type ProviderView = ProviderEndpoint & {
  id: string; name: string; model: string;
  /** Omitted = infer from the trusted preset. [] = only use the original endpoint. */
  endpoints?: ProviderEndpoint[];
  /** Present when a contact is enabled. The default model is always first. */
  contactModels?: string[];
};
export type ContactChange = { providerId: string; previous: string[] | null; models: string[] | null };
export const contactAgentId = (providerId: string) => 'custom-shared-' + providerId;
export type ProviderBinding = { providerId: string; model?: string };
export type ProviderSettings = {
  providers: ProviderView[];
  bindings: Partial<Record<SharedAgent, ProviderBinding>>;
  /** Missing: use a sole compatible provider. Null: disable automatic fallback. */
  fallbackProviderId?: string | null;
};
export type ProviderSource = Omit<ProviderView, 'id'> & { source: 'claude' | 'claude-local' | 'zcode'; sourceId: string };
export function acceptsProvider(agent: SharedAgent, protocol: ProviderProtocol, authType: ProviderView['authType'] = 'api-key') {
  if (protocol === 'gemini') return false; // Native Gemini is handled by Clab's direct HTTP adapter.
  if (agent === 'pi') return true;
  if (agent === 'codex') return protocol === 'openai-responses';
  if (agent === 'deepseek-harness') return protocol !== 'anthropic-messages' || authType === 'api-key';
  return agent === 'zcode' || protocol === 'anthropic-messages';
}
