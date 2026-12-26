import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeProviderReceipt, type TurnProviderReceipt } from '../shared/turn-provider-receipt.js';
import { readCodexTurnMetadata } from './agents/codexTurnReceipt.js';
import { readAntigravityTurnModel } from './agents/antigravity-turn-model.js';
import { openCodeRouteReceipt, workBuddyMessageReceipt } from './agents/provider-receipt.js';

interface UsageAttributionRow {
  id: string;
  agent_id: string;
  started: number;
  ended: number | null;
  model: string | null;
  message_model: string | null;
  native_id: string | null;
}

const workBuddyProjects = ['.workbuddy/projects', '.workbuddy/clab-profile/projects', '.workbuddy-ai/projects', '.workbuddy-ai/clab-profile/projects'];
const historyCache = new Map<string, Partial<TurnProviderReceipt>>();
const HISTORY_CACHE_LIMIT = 512;
const HISTORY_RETRY_MS = 60_000;
const historyMisses = new Map<string, number>();
const transcriptSizeLimit = 8 * 1024 * 1024;
const nativeAgents = new Set(['codex', 'workbuddy', 'antigravity']);

function workBuddyHistory(id: string, started: number, ended: number): Partial<TurnProviderReceipt> | undefined {
  for (const directory of workBuddyProjects) {
    try {
      const root = fs.realpathSync(path.join(os.homedir(), directory));
      for (const project of fs.readdirSync(root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const file = path.join(root, project.name, id + '.jsonl');
        const stats = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stats?.isFile() || stats.size > transcriptSizeLimit) continue;
        let requestId: string | undefined;
        let latest = started;
        let receipt: TurnProviderReceipt | undefined;
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line.includes('"providerData"')) continue;
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (entry?.sessionId !== id) continue;
          const at = typeof entry.timestamp === 'number' ? entry.timestamp : Date.parse(entry.timestamp);
          if (!Number.isFinite(at) || at < started || at > ended) continue;
          const current = workBuddyMessageReceipt(entry);
          const currentId = entry.providerData?.conversationRequestId;
          if (!current || typeof currentId !== 'string' || !currentId) continue;
          if (requestId && currentId !== requestId) return;
          requestId = currentId;
          if (at < latest) continue;
          receipt = mergeProviderReceipt(receipt ?? {}, current);
          latest = at;
        }
        return receipt;
      }
    } catch { /* A profile may not have a readable native history. */ }
  }
}

function historicalReceipt(row: UsageAttributionRow): Partial<TurnProviderReceipt> | undefined {
  if (!row.native_id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.native_id) ||
      row.ended === null || !nativeAgents.has(row.agent_id)) return;
  const key = `${row.id}:${row.native_id}`;
  const cached = historyCache.get(key);
  if (cached) return cached;
  const now = Date.now();
  if (now - (historyMisses.get(key) ?? 0) < HISTORY_RETRY_MS) return;
  let found: Partial<TurnProviderReceipt> | undefined;
  switch (row.agent_id) {
    case 'codex':
      found = readCodexTurnMetadata(row.native_id, row.started, false, row.ended)?.receipt;
      break;
    case 'workbuddy':
      found = workBuddyHistory(row.native_id, row.started, row.ended);
      break;
    case 'antigravity':
      found = { reportedModel: readAntigravityTurnModel(row.native_id, row.started, row.ended) };
      break;
  }
  if (found && (found.requestedModel || found.reportedModel || found.providerName || found.providerHost)) {
    if (historyCache.size >= HISTORY_CACHE_LIMIT) historyCache.delete(historyCache.keys().next().value!);
    historyCache.set(key, found);
    historyMisses.delete(key);
    return found;
  }
  if (historyMisses.size >= HISTORY_CACHE_LIMIT) historyMisses.delete(historyMisses.keys().next().value!);
  historyMisses.set(key, now);
}

/** Prefer the stored receipt. Native history only fills gaps in an exact, completed call. */
export function attributeUsage(row: UsageAttributionRow, recorded?: TurnProviderReceipt | null): TurnProviderReceipt {
  const requestedModel = recorded?.requestedModel || row.model || row.message_model || undefined;
  const configured = row.agent_id === 'opencode' ? openCodeRouteReceipt(requestedModel) : undefined;
  const native = !recorded?.reportedModel || (!recorded.providerName && !recorded.providerHost)
    ? historicalReceipt(row) : undefined;
  const metadata = mergeProviderReceipt(mergeProviderReceipt(configured ?? {}, native ?? {}), recorded ?? {});
  // A recorded host and name describe one route. Do not combine a recorded host with a fallback label.
  const route = recorded?.providerName || recorded?.providerHost ? recorded
    : native?.providerName || native?.providerHost ? native : configured;
  const receipt = { ...recorded, ...metadata, providerName: undefined, providerHost: undefined };
  return mergeProviderReceipt(receipt, { providerName: route?.providerName, providerHost: route?.providerHost,
    requestedModel: receipt.requestedModel ?? requestedModel });
}
