import { effortLabel, effortValues } from '../shared/model-effort';
import { jimengAuto, jimengChoice } from '../shared/jimeng';
import { parseModelRouteValue } from '../shared/model-route';
import { parseZcodeModelId, ZCODE_NATIVE_MODEL } from '../shared/zcode-model';
import type { CliConfiguredModel, Model } from './types';

/** Compare only reversible provider/model representations. Never fold case or compare labels. */
export function modelListKey(id: string): string {
  if (!id || id.startsWith('{')) return id;
  const route = parseModelRouteValue(id);
  return route?.providerId ? JSON.stringify([route.providerId, route.modelId]) : id;
}

/** A disabled catalog entry must not reappear as a selectable local model. */
export function configuredModelExtras(models: Model[], configured: CliConfiguredModel[] = []) {
  const seen = new Set(models.map(m => modelListKey(m.modelId)));
  return configured.filter(({ id }) => {
    const key = modelListKey(id);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function uniqueCatalogModels(models: Model[]): Model[] {
  const seen = new Map<string, Model>();
  for (const model of models) {
    const key = modelListKey(model.modelId);
    const old = seen.get(key);
    if (!old || (old.enabled !== false && old.verified === false && model.verified !== false)) {
      seen.set(key, model);
    }
  }
  return [...seen.values()];
}

/** A saved route may use the other encoding. Resolve its presentation without changing the saved ID. */
export function findListedModel(models: Model[] | undefined, id?: string | null) {
  if (!id || !models) return;
  const exact = models.find(m => m.modelId === id);
  if (exact || (!id.startsWith('[') && !id.includes('/'))) return exact;
  const key = modelListKey(id);
  return models.find(m => modelListKey(m.modelId) === key);
}

/** Keep the service visible when two distinct routes have the same display name. */
export function modelSourceHints(models: Model[], configured: CliConfiguredModel[] = []) {
  const entries = [...models, ...configured.map(m => ({ modelId: m.id, name: m.label, providerName: undefined }))];
  const counts = new Map<string, number>();
  for (const { name } of entries) counts.set(name, (counts.get(name) ?? 0) + 1);
  const hints = new Map<string, string>();
  for (const { modelId, name, providerName } of entries) {
    if (counts.get(name) === 1) continue;
    const route = parseZcodeModelId(modelId) ?? parseModelRouteValue(modelId);
    const source = providerName || route?.providerId;
    if (source) hints.set(modelId, source === 'openrouter' ? 'OpenRouter' :
      Object.prototype.hasOwnProperty.call(families, source) ? families[source] : source);
  }
  return hints;
}

const families: Record<string, string> = {
  deepseek: 'DeepSeek', kimi: 'Kimi', minimax: 'MiniMax', glm: 'GLM', qwen: 'Qwen',
  mimo: 'MiMo', step: 'Step', ernie: 'ERNIE', hy: 'HY', doubao: 'Doubao',
  gpt: 'GPT', gemini: 'Gemini', grok: 'Grok', claude: 'Claude', mistral: 'Mistral',
  codestral: 'Codestral', llama: 'Llama', sonar: 'Sonar', hunyuan: 'Hunyuan',
  nemotron: 'Nemotron', command: 'Command', composer: 'Composer', hermes: 'Hermes',
  muse: 'Muse', ox: 'Ox', flint: 'Flint', iceman: 'Iceman', trinity: 'Trinity',
};

function modelWord(word: string) {
  if (/^(?:vl|api|oss|ai|[0-9]+[bv])$/i.test(word)) return word.toUpperCase();
  if (/^[a-z]\d|^[a-z]+$/i.test(word)) return word[0].toUpperCase() + word.slice(1);
  return word;
}

/** Only format a recognizable model ID. Keep custom labels, version numbers and SKU suffixes. */
export function modelName(id: string, label?: string): string {
  const name = label?.trim();
  if (id === jimengAuto) return '自动';
  const jimeng = jimengChoice(id);
  if (jimeng) return name && name !== id ? name : jimeng.id;
  if (id === ZCODE_NATIVE_MODEL) return name && name !== id ? name : 'ZCode';
  const route = parseZcodeModelId(id) ?? parseModelRouteValue(id);
  if (!route && id.startsWith('[')) return name && name !== id ? name : '模型不可用';
  const bare = route?.modelId || id;
  const full = route?.providerId && route.providerId + '/' + bare;
  const raw = !name || name === id || name === bare || name === full ? bare : name;
  if (raw !== bare && raw.includes('/')) return raw;
  const leaf = raw.slice(raw.lastIndexOf('/') + 1);
  if (/^coder-model$/i.test(leaf)) return 'Coder Model';
  const text = leaf.replace(/^meta-(?=llama-)/i, '').replace(/:free$/, '-free');
  if (/^gpt[- ]6\.3(?:[- ]astra)?(?: (?:低|中|高|极高|超高|最大|极限|持续|默认))?$/i.test(text)) return 'GPT-6.3 Astra';
  if (/^(auto|free|fast|efficient|ultimate|sonus|cantus|opus|sonnet|haiku|fusion|composer|balanced|lite|performance)$/i.test(text)) {
    return modelWord(text.toLowerCase());
  }
  if (/^chat-latest$/i.test(text) && route?.providerId === 'openai') return 'Chat Latest';

  const match = /^([a-z]+)(?=[- \d]|$)/i.exec(text);
  const key = match?.[1].toLowerCase();
  if (!key || !Object.prototype.hasOwnProperty.call(families, key)) return raw;
  const brand = families[key];
  const rest = text.slice(key.length);
  if (/\s/.test(rest)) return brand + rest.replace(/\b(flash|fast|lite|pro|free|paid)\b/g, modelWord);
  // Claude's version "4-5" is distinct from a dated suffix such as "4-20250514".
  let suffix = rest;
  if (key === 'claude') suffix = rest.replace(/^-(opus|sonnet|haiku)-(\d+)-(\d{1,2})(?=-|$)/i, '-$1-$2.$3');
  if (key === 'grok') suffix = rest.replace(/^-(\d+)-(\d{1,2})(?=-|$)/, '-$1.$2');
  if (key === 'llama') suffix = rest.replace(/^-v(\d+)p(\d+)(?=-|$)/i, '-$1.$2');
  const words = suffix.replace(/^-/, '').split('-').map(modelWord);
  if (!rest) return brand;
  if (key === 'gpt') return 'GPT-' + words.join(' ');
  if (/^(gemini|grok|claude|llama|sonar|mistral|codestral|composer|hermes|nemotron|command|ox|muse|flint|iceman|trinity)$/.test(key)) {
    return brand + ' ' + words.join(' ');
  }
  return brand + (rest.startsWith('-') ? '-' : '') + words.join('-');
}

/** A model's own list (including an explicit empty list) wins over the adapter defaults.
 * Only adapters with a native per-turn effort parameter supply fallback steps.
 */
export function modelReasoning(agent: string | undefined, id: string, models: Model[], english: boolean): Model['reasoning'] {
  if (!id) return;
  const model = findListedModel(models, id);
  if (model?.enabled === false || model?.supportsReasoning === false || /(?:^|[-_/])non-reasoning(?:$|[-_])/i.test(id)) return;
  const config = model?.reasoning;
  const key = agent === 'qoder-cn' ? 'qoder' : agent;
  const fallback = key && Object.prototype.hasOwnProperty.call(effortValues, key) ? effortValues[key as keyof typeof effortValues] : undefined;
  const values = config?.levels ?? fallback?.map(value => ({ value, label: value }));
  if (!values?.length) return;
  const levels = values.filter(level => level.value).map(level => ({
    ...level, label: effortLabel(level.value, level.label, english),
  }));
  return levels.length ? { levels, defaultLevel: config?.defaultLevel } : undefined;
}

export function displayModel(model: Model): Model {
  const name = modelName(model.modelId, model.name);
  return name === model.name ? model : { ...model, name };
}
