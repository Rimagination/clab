import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AssistantModel, AssistantModelOption } from '../shared/wechat.js';
import { findDef } from './agents/definitions.js';
import { getDefaultModelForAgent } from './agents/modelCatalog.js';
import { loadHiddenAgentIds } from './agents/hiddenAgents.js';
import { registry } from './agents/registry.js';
import { dataDirPath } from './paths.js';
import { boundProvider, sharedModelOptions, sharedModelValue } from './shared-providers.js';

const file = join(dataDirPath, 'assistant-model.json');
function chatAgents() {
  const hidden = new Set(loadHiddenAgentIds());
  return registry.list().filter(a=>a.capabilities.includes('chat') && !hidden.has(a.id));
}

export function loadAssistantDefault(): AssistantModel {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof value?.agentId==='string' && registry.get(value.agentId)?.capabilities.includes('chat') &&
      (value.model === undefined || typeof value.model === 'string')) return value;
  } catch { /* No saved model preference. */ }
  const candidates = chatAgents().filter(a=>a.kind!=='http' && !boundProvider(a.id));
  const ready = candidates.filter(a=>a.status.availability==='ready');
  if (!ready.length) ready.push(...candidates.filter(a=>a.status.onDemand));
  const first=ready.find(a=>registry.canEnforce(a.id,'plan')) ?? ready[0] ?? candidates.find(a=>registry.canEnforce(a.id,'plan')) ?? candidates[0];
  return {agentId:first?.id ?? ''};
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
  const model = provider ? choice.model || sharedModelValue(agentId, provider) : choice.model ?? registry.runtimeDefaultModel(agentId)
    ?? (await getDefaultModelForAgent(agentId)) ?? findDef(agentId)?.defaultModel;
  return { agentId, model };
}

export function assistantModelLabel({ agentId, model }: AssistantModel, name?: string): string {
  if (agentId === 'antigravity') return `${name || model || 'Gemini'} Antigravity`;
  const agentName = registry.get(agentId)?.name ?? findDef(agentId)?.descriptor.name ?? agentId;
  return `${agentName} ${name || model || '默认模型'}`;
}

export async function assistantModelOptions(): Promise<AssistantModelOption[]> {
  const entries = await Promise.all(chatAgents().filter(a=>a.status.availability==='ready' || a.status.onDemand).map(async ({id:agentId}) => {
    const provider = boundProvider(agentId);
    const [defaultModel, listed] = await Promise.all([resolveAssistantModel({ agentId }),
      provider ? sharedModelOptions(agentId, provider) : registry.modelsFor(agentId).catch(()=>[])]);
    if (provider && !listed.length) return [];
    const ids = [...new Set([defaultModel.model, ...listed.map(item => item.modelId)])]
      .filter(model => model || !listed.length);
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
  const exact=chatAgents().find(a=>a.id===normalized || a.name.toLowerCase()===normalized);
  if (exact) return resolveAssistantModel({agentId:exact.id});
  if (/^(?:gemini|google|谷歌|antigravity|neon|gemini neon)$/.test(normalized)) {
    return resolveAssistantModel({ agentId: 'antigravity' });
  }
  if (/^(?:codex|gpt|openai)$/.test(normalized)) return resolveAssistantModel({ agentId: 'codex' });
  const compact = (value: string) => value.toLowerCase().replace(/[\s·_-]+/g, '');
  const match = (await assistantModelOptions()).find(option =>
    compact(option.model ?? '') === compact(normalized) || compact(option.label) === compact(normalized));
  return match && { agentId: match.agentId, model: match.model };
}
