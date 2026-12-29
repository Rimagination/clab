import { findDef } from './definitions.js';
import type { AgentKind } from './types.js';

// A transport accepting a caller-supplied session ID must also return its
// actual binding. ACP negotiates resume/load with each process at dispatch.
export function nativeDirectAgent(agent: string, kind?: AgentKind) {
  if (kind === 'sdk' || kind === 'acp') return true;
  const def = findDef(agent);
  if (kind === 'mcp') return !!def?.localHistory?.targeted;
  return kind === 'cli' && !!def?.cli?.extractResumeToken;
}

// External IDs come from local records, never from the composer. Apply stricter
// product-specific formats before allowing an ID to become a CLI argument.
export function validArchiveId(agent: string, id: string) {
  const def = findDef(agent);
  if (!def || !nativeDirectAgent(agent, def.descriptor.kind)) return false;
  const format = def.localHistory?.id;
  if (format) return format.test(id);
  if (def.descriptor.custom) return safeCliSessionId(id);
  return safeCliSessionId(id, 8);
}

export function safeCliSessionId(id: string, min = 1) {
  return typeof id === 'string' && id.length >= min && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id) && !/^(?:continue|previous|latest|last|current|default)$/i.test(id);
}
