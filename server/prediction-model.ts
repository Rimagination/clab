import db from './db.js';
import { parseProviderReceipt } from './turn-records.js';
import { providerSettings } from './shared-providers.js';
import { activeModels, type ProviderView } from '../shared/shared-providers.js';

export type Candidate = Pick<ProviderView, 'id' | 'baseUrl' | 'protocol' | 'model' | 'authType'>;
type Observation = {
  host: string; model: string; ms?: number; unitCost?: number; failed?: boolean;
};

// Cold-start prior only. These weights are not prices or billing estimates.
function tier(model: string) {
  if (/(?:^|[-_.:/ ])(?:nano|mini|haiku|flash|lite|small|fast|turbo|instant|[1-9]b)(?:$|[-_.: /])/i.test(model)) return 1;
  if (/(?:^|[-_.:/ ])(?:max|pro|opus|ultra|reasoner|thinking|r1|o[13])(?:$|[-_.: /])/i.test(model)) return 4;
  return 2;
}

function median(values: number[]) {
  const sorted = values.slice(0, 9).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : undefined;
}

export function rankPredictors(providers: ProviderView[], recent: Observation[]): Candidate[] {
  const candidates = providers.flatMap(({ id, protocol, baseUrl, authType, ...p }) => {
    let url: URL;
    try { url = new URL(baseUrl); } catch { return []; }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return [];
    return [...new Set(activeModels(p))].flatMap(model => {
      if (!model || p.disabledModels?.includes(model) ||
          /embed|rerank|whisper|tts|transcri|moderation|image-gen|dall-e|stable-diffusion|text-to-(image|video)|(^|[-_.:/ ])(audio|image|video|speech|asr|realtime)([-_.: /]|$)/i.test(model)) return [];
      const history = recent.filter(row => row.host === url.host && row.model === model);
      if (history[0]?.failed) return [];
      const ms = median(history.flatMap(row => row.ms === undefined ? [] : [row.ms]));
      const price = median(history.flatMap(row => row.unitCost === undefined ? [] : [row.unitCost]));
      return [{ route: { id, model, protocol, baseUrl, authType }, ms, price }];
    });
  });
  const known = candidates.flatMap(c => c.price === undefined ? [] : [c.price]);
  const cheapest = Math.min(...known);
  function score({ route, ms, price }: typeof candidates[number]) {
    const prior = tier(route.model);
    // Compare like-for-like charges per token where available. Missing charges are not zero.
    const cost = price === 0 ? 0.5 : price !== undefined && known.length > 1
      ? Math.min(6, price / Math.max(cheapest, Number.EPSILON)) : prior;
    const latency = ms === undefined ? prior : Math.max(0.3, Math.min(8, ms / 1000));
    return cost + latency;
  }
  return candidates.sort((a, b) => score(a) - score(b)).map(c => c.route);
}

// Only local, already incurred usage. Never probe a service to populate this list.
export function automaticPredictors(): Candidate[] {
  try {
    const { providers } = providerSettings();
    if (!providers.length) return [];
    const now = Date.now();
    const rows = db.prepare("SELECT provider_receipt, model, phase, status, started, ended, first_text_ms, tokens, cost_usd FROM turn_usage WHERE started > ? ORDER BY started DESC LIMIT 512")
      .all(now - 30 * 86400000) as { provider_receipt: string | null; model: string; status: string; phase: string;
        started: number; ended: number; first_text_ms: number | null; tokens: number | null; cost_usd: number | null }[];
    const recent: Observation[] = [];
    for (const row of rows) {
      const receipt = parseProviderReceipt(row.provider_receipt);
      if (receipt?.source !== 'shared' || !receipt.providerHost || !row.model || !row.ended) continue;
      const target = { host: receipt.providerHost, model: row.model };
      const prediction = row.phase === 'prompt-suggestion';
      if (row.status === 'error' && now - row.ended < 300000 && (prediction || (receipt.failure && receipt.failure.kind !== 'unknown'))) {
        recent.push({ ...target, failed: true });
      } else if (row.status === 'ok') {
        recent.push({ ...target, ms: prediction ? row.ended - row.started : row.first_text_ms ?? undefined,
          unitCost: row.cost_usd != null && row.tokens ? row.cost_usd / row.tokens : undefined });
      }
    }
    return rankPredictors(providers, recent);
  } catch { return []; }
}
