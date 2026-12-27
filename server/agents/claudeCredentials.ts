import { getRawCredential, listProfiles } from '../agent-credentials.js';
import { boundProvider } from '../shared-providers.js';

// Probes need the connection even before a model has been chosen in chat.
// Send and prewarm pass the provider already validated for that turn.
export function effectiveClaudeCredential(shared: ReturnType<typeof boundProvider>) {
  if (!shared) {
    const p = getRawCredential('claude');
    return { ...p, shared: false, profileName: (p.key || p.baseUrl) ? listProfiles('claude').active : undefined };
  }
  return { key: shared.key, baseUrl: shared.baseUrl, model: shared.model, shared: true, profileName: shared.name,
    authType: shared.authType === 'bearer' ? 'bearer' as const : undefined };
}

export function claudeProfileEnv(env: NodeJS.ProcessEnv, model?: string,
  credential: ReturnType<typeof getRawCredential> = effectiveClaudeCredential(boundProvider('claude'))): NodeJS.ProcessEnv {
  const { key, baseUrl, model: profileModel, authType } = credential;
  if (!key && !baseUrl) return env;
  const next = { ...env };
  for (const name of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
    'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  ]) delete next[name];
  if (key) next[authType === 'bearer' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'] = key;
  if (baseUrl) {
    next.ANTHROPIC_BASE_URL = baseUrl.replace(/\/+$/, '');
    next.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    const selectedModel = model || profileModel;
    if (selectedModel) {
      next.ANTHROPIC_MODEL = selectedModel;
      next.ANTHROPIC_DEFAULT_HAIKU_MODEL = selectedModel;
      next.ANTHROPIC_DEFAULT_SONNET_MODEL = selectedModel;
      next.ANTHROPIC_DEFAULT_OPUS_MODEL = selectedModel;
    }
  }
  return next;
}
