import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AssistantModel, AssistantModelOption } from '../shared/wechat.js';
import { findDef } from './agents/definitions.js';
import { getDefaultModelForAgent } from './agents/modelCatalog.js';
import { registry } from './agents/registry.js';
import { dataDirPath } from './paths.js';
import { boundProvider, sharedModelValue } from './shared-providers.js';

const file = join(dataDirPath, 'assistant-model.json');
const initial: AssistantModel = { agentId: 'codex' };

export function loadAssistantDefault(): AssistantModel {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if ((value?.agentId === 'codex' || value?.agentId === 'antigravity') &&
      (value.model === undefined || typeof value.model === 'string')) return value;
  } catch { /* Existing profiles start with the Codex default. */ }
  return initial;
}

export function saveAssistantDefault(choice: AssistantModel): void {
  const temp = file + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(choice), { mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

export async function resolveAssistantModel(choice: AssistantModel): Promise<AssistantModel> {
  const { agentId } = choice;
  const provider = boundProvider(agentId);
  const model = provider ? sharedModelValue(agentId, provider) : choice.model ?? registry.runtimeDefaultModel(agentId)
    ?? (await getDefaultModelForAgent(agentId)) ?? findDef(agentId)?.defaultModel;
  return { agentId, model };
}

export function assistantModelLabel({ agentId, model }: AssistantModel, name?: string): string {
  if (agentId === 'antigravity') return `${name || model || 'Gemini'} Antigravity`;
  const agentName = registry.get(agentId)?.name ?? findDef(agentId)?.descriptor.name ?? agentId;
  return `${agentName} ${name || model || '默认模型'}`;
}

export async function assistantModelOptions(): Promise<AssistantModelOption[]> {
  const entries = await Promise.all((['codex', 'antigravity'] as const).map(async agentId => {
    const [defaultModel, listed] = await Promise.all([resolveAssistantModel({ agentId }), registry.modelsFor(agentId)]);
    const ids = [...new Set([defaultModel.model, ...listed.map(item => item.modelId)])]
      .filter(model => agentId === 'codex' || model?.startsWith('gemini-'));
    return ids.map(model => {
      const choice = { agentId, model };
      const name = listed.find(item => item.modelId === model)?.name;
      return { ...choice, label: assistantModelLabel(choice, name) };
    });
  }));
  return entries.flat();
}

export async function matchAssistantModel(name: string): Promise<AssistantModel | undefined> {
  const normalized = name.normalize('NFKC').trim().toLowerCase();
  if (/^(?:gemini|google|谷歌|antigravity|neon|gemini neon)$/.test(normalized)) {
    return resolveAssistantModel({ agentId: 'antigravity' });
  }
  if (/^(?:codex|gpt|openai)$/.test(normalized)) return resolveAssistantModel({ agentId: 'codex' });
  const compact = (value: string) => value.toLowerCase().replace(/[\s·_-]+/g, '');
  const match = (await assistantModelOptions()).find(option =>
    compact(option.model ?? '') === compact(normalized) || compact(option.label) === compact(normalized));
  return match && { agentId: match.agentId, model: match.model };
}
