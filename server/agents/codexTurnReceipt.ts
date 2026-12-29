import fs from 'node:fs';
import { requestWindow, type CallMeter } from '../../shared/chat-meter.js';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TurnProviderReceipt } from '../../shared/turn-provider-receipt.js';
import { usageValue, type TokenBreakdown } from '../../shared/turn-usage.js';

interface CodexTurnMetadata {
  turnId?: string;
  failure?: { providerCode: 'usage_limit_exceeded'; message: string };
  receipt: Partial<TurnProviderReceipt>;
  tokens?: number;
  tokenBreakdown?: TokenBreakdown;
  meter?: CallMeter;
  text?: { tokens: number; durationMs: number };
}

/** Read only this invocation's native records. Missing/incompatible history leaves the initial receipt intact. */
export function readCodexTurnMetadata(threadId: string, started: number, newNativeThread: boolean, ended = Date.now()): CodexTurnMetadata | undefined {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) return;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  let db: DatabaseSync | undefined;
  let fd: number | undefined;
  try {
    db = new DatabaseSync(path.join(process.env.CODEX_SQLITE_HOME || home, 'state_5.sqlite'), { readOnly: true });
    const row = db.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?').get(threadId);
    if (typeof row?.rollout_path !== 'string') return;
    // On Windows the home directory may be a junction pointing to another drive.
    const file = fs.realpathSync.native(row.rollout_path);
    const relative = path.relative(fs.realpathSync.native(path.join(home, 'sessions')), file);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !file.endsWith(threadId + '.jsonl')) return;
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, 1024 * 1024);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (size > length) lines.shift(); // A partial first line cannot establish the turn identity.
    let turnId: string | undefined;
    let active = false;
    let sawStart = false;
    let completed = false;
    let failure: CodexTurnMetadata['failure'];
    let totalTokens: number | undefined;
    let tokenBreakdown: TokenBreakdown | undefined;
    let settingsModel: string | undefined;
    const meter: CallMeter = {};
    const textItems = new Map<string, { tokens: number; start: number; end: number }>();
    let missingTextTiming = false;
    const receipt: Partial<TurnProviderReceipt> = {};
    for (const line of lines) {
      if (!/"(?:turn_context|thread_settings_applied|task_started|token_count|item_completed|token_usage_record|task_complete|turn_aborted|context_compacted|compacted)"/.test(line)) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const timestamp = Date.parse(record?.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < started || timestamp > ended) continue;
      const payload = record.payload;
      if (!payload || (payload.thread_id !== undefined && payload.thread_id !== threadId)) continue;
      const event = record.type === 'event_msg' ? payload.type : undefined;
      if (event === 'thread_settings_applied' && payload.thread_id === threadId && !completed) {
        const settings = payload.thread_settings;
        if (typeof settings?.model === 'string') settingsModel = settings.model;
        if (typeof settings?.model_provider_id === 'string') receipt.providerName = settings.model_provider_id;
      }
      if ((record.type === 'turn_context' || event === 'task_started') && typeof payload.turn_id === 'string') {
        if (turnId && turnId !== payload.turn_id) return; // Concurrent callers cannot be disambiguated here.
        turnId = payload.turn_id;
        if (!completed) active = true;
        if (event === 'task_started') sawStart = true;
        if (record.type === 'turn_context' && typeof payload.model === 'string') receipt.requestedModel = payload.model;
      }
      if (!active) continue;
      if (event === 'token_count' && (payload.turn_id === undefined || payload.turn_id === turnId)) {
        const info = payload.info;
        if (info?.last_token_usage) {
          meter.window = requestWindow(info.last_token_usage.input_tokens, info.model_context_window);
        }
        const plan = payload.rate_limits?.plan_type;
        if (typeof plan === 'string' && /^[a-z0-9_ -]{1,64}$/i.test(plan)) receipt.planName = plan;
      }
      if ((event === 'context_compacted' || record.type === 'compacted') && (!payload.turn_id || payload.turn_id === turnId)) {
        meter.compacted = true;
        delete meter.window;
      }
      if (payload.turn_id !== turnId) continue;
      if (event === 'task_complete' || event === 'turn_aborted') {
        completed = event === 'task_complete';
        // Some CLI versions only expose the failure here. Never copy arbitrary
        // rollout text (which can include private URLs) into the chat or logs.
        if (completed && payload.error?.codex_error_info === 'usage_limit_exceeded') {
          failure = { providerCode: 'usage_limit_exceeded', message: 'Codex 当前周期的使用额度已耗尽。' };
        }
        active = false;
      }
      if (payload.thread_id !== threadId) continue;
      if (record.type === 'token_usage_record') {
        const usage = payload.turn_token_usage;
        const total = usage?.total_tokens;
        if (Number.isSafeInteger(total) && total > 0) {
          totalTokens = total;
          const input = usageValue(usage.input_tokens) ?? undefined;
          const generated = usageValue(usage.output_tokens) ?? undefined;
          const cachedInput = usageValue(usage.cached_input_tokens) ?? undefined;
          tokenBreakdown = input !== undefined || generated !== undefined || cachedInput !== undefined
            ? { input, generated, cachedInput } : undefined;
        }
      }
      if (event === 'item_completed' && payload.item?.type === 'AgentMessage') {
        const { id } = payload.item;
        const { content_token_count: tokens, started_at_ms: start, completed_at_ms: end } = payload;
        if (typeof id !== 'string' || !Number.isSafeInteger(tokens) || tokens < 0) missingTextTiming = true;
        else if (tokens > 0) {
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < started || end > ended || start >= end) missingTextTiming = true;
          else textItems.set(id, { tokens, start, end });
        }
      }
    }
    if (!turnId) return;
    if (!receipt.requestedModel && settingsModel) receipt.requestedModel = settingsModel;
    if (!receipt.providerName && newNativeThread && typeof row.model_provider === 'string') receipt.providerName = row.model_provider;
    if (receipt.providerName === 'openai') receipt.providerName = 'OpenAI';
    const result: CodexTurnMetadata = { receipt, ...(completed && totalTokens !== undefined ? { tokens: totalTokens } : {}) };
    if (failure) result.failure = failure;
    if (completed) result.turnId = turnId;
    if (completed && (meter.window || meter.compacted)) result.meter = meter;
    if (completed && tokenBreakdown) result.tokenBreakdown = tokenBreakdown;
    if (sawStart && completed && !missingTextTiming && textItems.size) {
      let tokens = 0;
      let durationMs = 0;
      let previousEnd = started;
      // Each text item supplies its own interval, so tool calls between items do not count.
      for (const item of [...textItems.values()].sort((a, b) => a.start - b.start)) {
        if (item.start < previousEnd) return result;
        tokens += item.tokens;
        durationMs += item.end - item.start;
        previousEnd = item.end;
      }
      result.text = { tokens, durationMs };
    }
    return result;
  } catch { return; }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    db?.close();
  }
}

export function codexTurnReceipt(threadId: string, started: number, newNativeThread: boolean): Partial<TurnProviderReceipt> | undefined {
  const metadata = readCodexTurnMetadata(threadId, started, newNativeThread);
  return metadata && Object.keys(metadata.receipt).length ? metadata.receipt : undefined;
}
