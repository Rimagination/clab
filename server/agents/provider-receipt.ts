import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { TurnProviderReceipt } from '../../shared/turn-provider-receipt.js';

function label(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)) return value.trim();
}

/** OpenCode accepts provider/model when Clab passes -m. The provider is the configured route. */
export function openCodeRouteReceipt(model: unknown): Partial<TurnProviderReceipt> | undefined {
  const requestedModel = label(model);
  const match = requestedModel?.match(/^([a-z0-9][a-z0-9._-]*)\/.+$/i);
  if (!match) return;
  return { source: 'agent', providerName: match[1] === 'opencode' ? 'OpenCode' : match[1], requestedModel };
}

export function workBuddyMessageReceipt(input: unknown): Partial<TurnProviderReceipt> | undefined {
  const packet = input as { type?: string; role?: string; isSidechain?: boolean; parent_tool_use_id?: string;
    providerData?: { model?: unknown; requestModelId?: unknown; skipRun?: boolean } } | null;
  if (!packet || packet.isSidechain || packet.parent_tool_use_id || packet.providerData?.skipRun) return;
  if (packet.type !== 'assistant' && (packet.type !== 'message' || packet.role !== 'assistant')) return;
  const requestedModel = label(packet.providerData?.requestModelId);
  const reportedModel = label(packet.providerData?.model);
  if (requestedModel || reportedModel) return { requestedModel, reportedModel };
}

function zcodeRoute(home: string, id: string): Partial<TurnProviderReceipt> {
  let providerName = id;
  let providerHost: string | undefined;
  try {
    const file = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || path.join(home, '.zcode', 'v2', 'provider_config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).config;
    const rule = config?.providerConfigRules?.providerRules?.find((r: {providerId?: string}) => r?.providerId === id);
    providerName = label(rule?.providerName) || label(rule?.templateId) || id;
    if (typeof rule?.config?.api?.baseUrl === 'string') providerHost = new URL(rule.config.api.baseUrl).host;
  } catch { /* Some providers are registered only in ZCode's native registry. */ }
  return { source: 'agent', providerName, ...(providerHost ? { providerHost } : {}) };
}

export function zcodeSelectionReceipt(input: unknown, sharedId?: string, home = process.env.ZCODE_DATA_BASE_DIR || os.homedir()): Partial<TurnProviderReceipt> | undefined {
  const event = input as { type?: string; payload?: { intent?: { modelSelection?: { providerId?: unknown; modelId?: unknown } } } } | null;
  if (event?.type !== 'turn.started') return;
  const selection = event.payload?.intent?.modelSelection;
  const provider = label(selection?.providerId);
  const requestedModel = label(selection?.modelId);
  if (!provider || !requestedModel) return;
  return { ...(provider !== sharedId ? zcodeRoute(home, provider) : {}), requestedModel };
}

/** Claude's initialization names the selected model. Only a main-turn assistant message can identify a returned model. */
export function claudeMessageReceipt(input: unknown): Partial<TurnProviderReceipt> | undefined {
  const packet = input as { type?: string; subtype?: string; parent_tool_use_id?: string; model?: string; error?: unknown;
    message?: { model?: unknown }; event?: { type?: string; message?: { model?: unknown } } } | null;
  if (!packet || packet.parent_tool_use_id || packet.error) return;
  if (packet.type === 'system' && packet.subtype === 'init' && label(packet.model)) return { requestedModel: packet.model };
  const msg = packet.type === 'assistant' ? packet.message :
    packet.type === 'stream_event' && packet.event?.type === 'message_start' ? packet.event.message : undefined;
  const model = label(msg?.model);
  if (model && !/^<.*>$|^synthetic$/i.test(model)) return { reportedModel: model };
}

/** Match a native ZCode rollout to this process's session AND turn. Never expose headers, prompts, or other sessions. */
export function zcodeTurnReceipt(sessionId: string, started: number, sharedId?: string, home = process.env.ZCODE_DATA_BASE_DIR || os.homedir()): Partial<TurnProviderReceipt> | undefined {
  if (!/^sess_[a-zA-Z0-9_-]{1,100}$/.test(sessionId)) return;
  const file = path.join(home, '.zcode', 'cli', 'rollout', 'model-io-' + sessionId + '.jsonl');
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - 1024 * 1024);
    const buf = Buffer.alloc(size - start);
    const bytes = fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8', 0, bytes).split('\n');
    if (start) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const time = Date.parse(row.startedAt);
      if (row.type !== 'model_io' || row.querySource !== 'main_turn' || row.sessionId !== sessionId || !Number.isFinite(time) || time < started) continue;
      const provider = label(row.model?.providerId);
      const requestedModel = label(row.model?.modelId);
      const reportedModel = label(row.response?.modelId);
      return { ...(provider && provider !== sharedId ? zcodeRoute(home, provider) : {}),
        ...(requestedModel ? { requestedModel } : {}), ...(reportedModel ? { reportedModel } : {}) };
    }
  } catch { /* Some versions and failed requests produce no rollout. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
