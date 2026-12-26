import { loadPrefs } from '../preferences.js';

// Qoder International's published reference factors. The newer announcements take precedence.
// https://docs.qoder.com/user-guide/chat/model-tier-selector
// https://docs.qoder.com/release-notes/model-consumption-reference-update
// Cross-checked against Qoder CLI 1.2.1 /model on 2026-12-26.
const referenceFactors: Readonly<Record<string, number>> = {
  auto: 0.3,
  efficient: 0.1,
  fast: 0.6,
  performance: 1.1,
  ultimate: 2,
  sonus: 8,
  cantus: 4,
  'qwen4-max': 0.4,
  'qwen3.8-max': 0.5,
  'qwen3.8-flash': 0.1,
  'qwen3.7-max': 0.5,
  'qwen3.7-plus': 0.1,
  'deepseek-v4-pro': 0.5,
  'deepseek-flash': 0.1,
  // Step 5 normally costs 0.3x. https://docs.qoder.com/events/step-5-discount
  'step-5': 0.18,
  'glm-5.4': 0.8,
  'glm-5.3': 0.8,
  'glm-5.3-flash': 0.1,
  'kimi-k3.2-flash': 0.1,
  'kimi-k3.1-pro': 1,
  'kimi-k3': 1.4,
  'kimi-k2.8-preview': 0.8,
  'minimax-m4': 0.2,
  'minimax-m3.1-flash': 0.1,
  'minimax-m3': 0.2,
  'mimo-v2.6-pro': 0.1,
};

// Qoder also uses these IDs for the same named models.
const modelAliases: Readonly<Record<string, string>> = {
  smodel: 'sonus',
  cmodel: 'cantus',
  kmodel_latest: 'kimi-k3.1-pro',
  qfmodel: 'qwen3.8-flash',
  dfmodel: 'deepseek-flash',
};

export function qoderModelSettings(modelId: string): { enabled: boolean; multiplier?: string } {
  const id = modelId.trim().toLowerCase();
  const name = Object.hasOwn(modelAliases, id) ? modelAliases[id] : id;
  const factor = Object.hasOwn(referenceFactors, name) ? referenceFactors[name] : undefined;
  const overrides = loadPrefs().qoderModelOverrides;
  const override = overrides && (Object.hasOwn(overrides, name)
    ? overrides[name]
    : Object.hasOwn(overrides, id) ? overrides[id] : undefined);
  return {
    enabled: override ?? (factor === undefined || factor <= 1),
    ...(factor === undefined ? {} : { multiplier: `${factor}x` }),
  };
}
