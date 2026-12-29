import { createHash } from 'node:crypto';
import { normalizeBaseUrl } from '../shared/providerUrl.js';
import { estimateTokens } from './context-tokens.js';

export function windowSize(...limits: unknown[]): number | undefined {
  const valid = limits.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0);
  return valid.length ? Math.min(...valid) : undefined;
}

// Use only a context report from the verified native checkpoint. Token usage
// on a completed request is a billing figure, never the live context size.
export function reportedWindow(row?: { blocks?: string | null }) {
  if (!row?.blocks?.includes('acp:usage_update')) return;
  try {
    const blocks = JSON.parse(row.blocks);
    if (!Array.isArray(blocks)) return;
    for (const block of blocks.reverse()) {
      if (block?.type !== 'raw' || !Array.isArray(block.entries)) continue;
      const report = block.entries.findLast((e: any) => e?.channel === 'acp:usage_update' && !e.truncated);
      if (!report) continue;
      const { size, used } = report.payload ?? {};
      if (windowSize(size) && Number.isSafeInteger(used) && used >= 0) return { size, used };
      return;
    }
  } catch { /* Ignore malformed diagnostic blocks. */ }
}

export interface ContextCapacity {
  size?: number;
  used?: number;
  output?: number;
}

// Estimate only the Clab-supplied part. Leave space for native tools, unseen
// system prompts, tokenizer differences and generation. Never trim the request.
export function historyBudget(fallback: number, capacity: ContextCapacity, prompt = '', system = '') {
  const size = windowSize(capacity.size);
  if (!size) return fallback;
  const fixed = estimateTokens(prompt) + estimateTokens(system);
  const reserve = Math.max(capacity.output ?? 0, Math.min(8192, Math.ceil(size * 0.18)));
  const available = size - (capacity.used ?? 0) - reserve - Math.ceil(fixed * 1.3) - 256;
  const target = Math.min(12288, Math.floor(size * 0.16));
  return Math.max(0, Math.min(target, Math.floor(available * 0.72)));
}

// Retain only numeric limits from existing model discovery. No extra network
// calls. A different endpoint or credential must never inherit the old limits.
const windows = new Map<string, { expires: number; values: Map<string, number> }>();
function endpointKey(url: string, key: string) {
  return createHash('sha256').update(JSON.stringify([normalizeBaseUrl(url), key])).digest('hex');
}

export function rememberHttpWindows(url: string, key: string, values: Map<string, number>) {
  const id = endpointKey(url, key);
  windows.delete(id);
  if (!values.size) return;
  if (windows.size >= 64) windows.delete(windows.keys().next().value!);
  windows.set(id, { expires: Date.now() + 3600_000, values });
}

export function httpWindow(url: string, key: string, model: string) {
  const hit = windows.get(endpointKey(url, key));
  return hit && hit.expires > Date.now() ? hit.values.get(model) : undefined;
}
