import { libraryDb, type LibraryMessage } from './store.js';

// One receipt per answered user turn. Never substitute the current Agent's
// configuration or infer a price from text length.
export interface LocalUsage {
  model?: string;
  input?: number;
  output?: number;
  cached?: number;
  tokens?: number;
  costUsd?: number;
  estimatedCostUsd?: number;
  qoderCredits?: number;
  workbuddyCredits?: number;
  durationMs?: number;
  durationKind?: 'api' | 'elapsed';
}

const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const charge = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const label = (v: unknown) => typeof v === 'string' && /^[\w./:@+-]{1,150}$/.test(v) && !/^sk-/i.test(v) ? v : undefined;
const sum = (a?: number, b?: number) => a == null || b == null ? undefined : a + b;
const metrics = ['input', 'output', 'tokens', 'cached', 'costUsd', 'qoderCredits', 'workbuddyCredits'] as const;

export class LocalReceipts {
  private readonly turns = new Map<number, LocalUsage>();
  private seq = -1;
  private readonly ids = new Set<string>();
  private readonly requests = new Map<string, number>();
  private readonly bills = new Map<number, string>();
  private readonly claudeMessages = new Map<string, { seq: number; usage: LocalUsage }>();
  private claudeState?: { start: number; cost?: number; api?: number };
  private pending = 0;
  private askedAt?: number;
  private previousQuestion?: number;
  private readonly continued = new Map<number, number>();
  private request?: string;
  private codexTurn?: string;
  private readonly codexSlots = new Map<string, number>();
  private codexModel?: string;
  private codexStart?: number;
  private lastTotal = 0;
  private lastSnapshot?: { turn: string; total: number; data: Record<string, unknown> };
  private snapshot = false;

  user(seq: number, at?: number | null, request?: string) {
    // A Codex turn may receive additional user instructions while running.
    // Its turn_token_usage covers the whole turn, including those updates.
    if (this.codexTurn) {
      const anchor = this.codexSlots.get(this.codexTurn);
      if (anchor != null) {
        this.seq = anchor;
        this.continued.set(seq, anchor);
        return;
      }
      this.codexSlots.set(this.codexTurn, seq);
    }
    if (request && this.requests.has(request)) {
      this.seq = this.requests.get(request)!;
      this.continued.set(seq, this.seq);
      return;
    }
    this.seq = seq;
    this.pending++;
    this.previousQuestion = this.askedAt;
    this.askedAt = at ?? undefined;
    this.request = request;
    this.snapshot = false;
    if (request) {
      this.requests.set(request, seq);
      this.bills.set(seq, request);
    }
  }

  // Claude cost-state is a cumulative snapshot, sometimes written more than
  // once. A delta spanning multiple questions cannot be attributed to one.
  claudeStateRow(row: any) {
    const start = count(row.startTime);
    if (start == null) return;
    const previous = this.claudeState;
    const cost = charge(row.totalCostUSD);
    const api = count(row.totalAPIDuration);
    const first = !previous || previous.start !== start;
    const single = this.pending === 1 || first && this.pending > 1 && this.previousQuestion != null && this.previousQuestion < start;
    this.claudeState = { start, cost, api };
    this.pending = 0;
    if (!single || this.askedAt == null || start > this.askedAt) return;
    const delta = charge((cost ?? NaN) - (first ? 0 : previous.cost ?? NaN));
    const ms = count((api ?? NaN) - (first ? 0 : previous.api ?? NaN));
    const data = this.turns.get(this.seq) ?? {};
    if (ms && data.durationMs == null) {
      data.durationMs = ms;
      data.durationKind = 'api';
    }
    if (delta && data.costUsd == null) {
      if (row.hasUnknownModelCost) data.estimatedCostUsd = delta;
      else data.costUsd = delta;
    }
    if (ms || delta) this.turns.set(this.seq, data);
  }

  workbuddy(row: any) {
    const provider = row.providerData;
    if (this.seq < 0 || !provider || !(row.message?.usage || provider.rawUsage || provider.usage)) return;
    const request = provider.conversationRequestId;
    if (request) {
      if (this.request && this.request !== request) return;
      if (this.requests.has(request) && this.requests.get(request) !== this.seq) return;
      this.request = request;
      this.requests.set(request, this.seq);
      this.bills.set(this.seq, request);
    }
    // A tool call may carry the only usage record for an assistant message.
    this.assistant('workbuddy', {
      ...row.message, id: provider.messageId || row.id, model: provider.model ?? provider.requestModelId,
      usage: row.message?.usage ?? provider.rawUsage ?? provider.usage, credit: provider.rawUsage?.credit,
    });
    const data = this.turns.get(this.seq);
    if (data && request && row.role === 'assistant' && row.status === 'completed' && this.askedAt != null) {
      const elapsed = count(row.timestamp - this.askedAt);
      if (elapsed) {
        data.durationMs = elapsed;
        data.durationKind = 'elapsed';
      }
    }
  }

  private add(data: LocalUsage, replace = false) {
    if (this.seq < 0) return;
    const existing = this.turns.get(this.seq);
    if (!existing || replace) this.turns.set(this.seq, data);
    else {
      if (data.model) existing.model = data.model;
      for (const key of metrics) if (data[key] != null) existing[key] = (existing[key] ?? 0) + data[key]!;
    }
  }

  // The transcript importers already parse these vendor-specific JSON shapes.
  codex(row: any) {
    const p = row.payload;
    if (!p) return;
    if (row.type === 'turn_context' && (!this.codexTurn || !p.turn_id || p.turn_id === this.codexTurn)) this.codexModel = label(p.model);
    if (row.type === 'event_msg' && p.type === 'task_started') {
      this.lastSnapshot = undefined;
      this.codexTurn = p.turn_id;
      this.seq = this.codexSlots.get(p.turn_id) ?? -1;
      this.snapshot = this.turns.get(this.seq)?.tokens != null;
      this.codexStart = Date.parse(row.timestamp);
    }
    if (p.turn_id && this.codexTurn && p.turn_id !== this.codexTurn) return;
    if (row.type === 'event_msg' && p.type === 'task_complete') {
      const durationMs = count(p.duration_ms) ?? count(Date.parse(row.timestamp) - (this.codexStart ?? NaN));
      if (!this.turns.has(this.seq)) this.add({ model: this.codexModel });
      const current = this.turns.get(this.seq);
      if (current && durationMs != null) current.durationMs = durationMs;
      this.codexStart = undefined;
      this.codexTurn = undefined;
      this.seq = -1;
      return;
    }
    // Newer Codex records replace the running turn total. The accompanying
    // token_count event reports the same work and may repeat on rate updates.
    const full = row.type === 'token_usage_record' && p.turn_token_usage;
    const legacy = row.type === 'event_msg' && p.type === 'token_count' && p.info;
    if (!full && !legacy) return;
    const total = count(legacy?.total_token_usage?.total_tokens);
    const previous = this.lastSnapshot;
    this.lastSnapshot = this.codexTurn && total != null
      ? { turn: this.codexTurn, total, data: legacy.total_token_usage } : undefined;
    const advanced = total != null && total > this.lastTotal;
    if (total != null) this.lastTotal = total;
    if (!full && (!advanced || this.snapshot)) return;
    let usage = full || legacy?.last_token_usage;
    if (!usage && previous && previous.turn === this.codexTurn && total != null && total > previous.total) {
      const delta: Record<string, number> = {};
      for (const field of ['input_tokens', 'output_tokens', 'cached_input_tokens', 'total_tokens']) {
        const old = count(previous.data[field]), next = count(legacy.total_token_usage[field]);
        if (old == null || next == null) continue;
        if (next < old) return;
        delta[field] = next - old;
      }
      usage = delta;
    }
    if (!usage || !count(usage.total_tokens)) return;
    if (full) this.snapshot = true;
    this.add({ model: label(p.model) ?? this.codexModel, tokens: count(usage.total_tokens),
      input: count(usage.input_tokens), output: count(usage.output_tokens), cached: count(usage.cached_input_tokens) }, !!full);
  }

  assistant(agent: string, message: any, requestId?: string) {
    if (this.seq < 0 || !message) return;
    const model = label(message.model ?? message.modelId ?? message.source?.model);
    const id = ((agent === 'qoder' || agent === 'qoder-cn') && message.usage?.request_id) || message.id ||
      (agent === 'claude' && typeof requestId === 'string' && requestId ? 'request:'+requestId : undefined);
    const stable = typeof id === 'string' && !!id;
    if (stable && agent !== 'claude') {
      if (this.ids.has(id)) return;
      this.ids.add(id);
    }
    const u = agent === 'antigravity' ? message : message.usage ?? message.tokens ?? {};
    const qoderCredits = (agent === 'qoder' || agent === 'qoder-cn') && stable ? charge(u.credits) : undefined;
    const workbuddyCredits = agent === 'workbuddy' ? charge(message.credit) : undefined;
    let input = count(u.input_tokens ?? u.input ?? u.inputTokens ?? u.prompt_tokens);
    const cached = count(u.cached_input_tokens ?? u.cache_read_tokens ?? u.cache_read_input_tokens ?? u.cacheRead ?? u.cacheReadTokens ?? u.cache?.read);
    const output = count(u.output_tokens ?? u.output ?? u.outputTokens ?? u.completion_tokens);
    // In Antigravity transcript_full and Harness step receipts, cached reads
    // are separate from new input. Codex and ZCode already include them.
    if (input != null && ['claude', 'pi', 'antigravity', 'deepseek-harness'].includes(agent)) {
      input += (cached ?? 0) + (count(u.cache_creation_input_tokens ?? u.cacheWrite ?? u.cacheWriteTokens) ?? 0);
    }
    const tokens = count(u.total_tokens ?? u.totalTokens ?? u.total) ?? sum(input, output);
    const costUsd = charge(message.costUSD ?? message.cost_usd ?? (agent === 'pi' ? u.cost?.total : undefined));
    const data: LocalUsage = { model, qoderCredits, workbuddyCredits, costUsd };
    if (tokens || input || output) Object.assign(data, { input, output, cached, tokens: tokens || sum(input, output) });
    if (Object.values(data).every(v => v == null)) return;
    if (agent === 'claude' && stable) {
      const prior = this.claudeMessages.get(id);
      if (!prior || prior.seq === this.seq && (data.tokens ?? 0) >= (prior.usage.tokens ?? 0)) {
        this.claudeMessages.set(id, { seq: this.seq, usage: data });
      }
    } else this.add(data);
  }

  // Older archives may have filtered system prompts differently. Only join
  // on matching sequence and timestamps or a unique question timestamp.
  save(key: string, messages: LibraryMessage[], version: string, native?: Map<string, LocalUsage>) {
    for (const { seq, usage } of this.claudeMessages.values()) {
      this.seq = seq;
      this.add(usage);
    }
    this.claudeMessages.clear();
    // A database receipt replaces the corresponding log measure. Never
    // add both the request charge and its per-step breakdown.
    for (const [seq, id] of this.bills) {
      const bill = native?.get(id);
      if (!bill) continue;
      const data = this.turns.get(seq) ?? {};
      for (const k of ['tokens', 'qoderCredits', 'workbuddyCredits', 'durationMs'] as const) {
        if (bill[k] != null) data[k] = bill[k];
      }
      if (Object.values(data).some(v => v != null)) this.turns.set(seq, data);
    }
    const db = libraryDb();
    const questions = messages.filter(m => m.role === 'user');
    const existing = db.prepare("SELECT seq, ts FROM msg WHERE conv_key=? AND role='user' ORDER BY seq").all(key);
    if (!existing.length) return;
    const byTime = new Map<number, number | null>();
    for (const r of existing) {
      if (typeof r.ts === 'number') byTime.set(r.ts, byTime.has(r.ts) ? null : Number(r.seq));
    }
    const exact = questions.length === existing.length && existing.every((r, i) => r.seq === questions[i].seq && r.ts === questions[i].ts);
    const unique = new Set<number>();
    const repeated = new Set<number>();
    for (const { ts } of questions) if (ts != null) {
      if (unique.has(ts)) repeated.add(ts);
      unique.add(ts);
    }
    const matched = new Map<number, LocalUsage>();
    const targetOf = (seq: number) => {
      const ts = messages[seq]?.ts;
      return exact ? seq : ts == null || repeated.has(ts) ? null : byTime.get(ts);
    };
    const superseded = new Set<number>();
    for (const [original, data] of this.turns) {
      // When internal prompts precede the first visible reply the dashboard
      // keys that reply to the last adjacent prompt, not the first one.
      let seq = original;
      while (this.continued.get(seq + 1) === original) seq++;
      const target = targetOf(seq);
      if (target == null) continue;
      matched.set(target, data);
      if (data.tokens != null && this.codexSlots.size) {
        const first = targetOf(original);
        if (first != null && first !== target) superseded.add(first);
        for (const [other, parent] of this.continued) {
          const slot = targetOf(other);
          if (parent === original && slot != null && slot !== target) superseded.add(slot);
        }
      }
    }
    // A missing log segment or an unavailable vendor DB cannot erase a
    // previously verified receipt. Replacing a conversation clears the cache.
    const prior = db.prepare('SELECT receipts FROM local_usage WHERE conv_key=?').get(key);
    if (typeof prior?.receipts === 'string') {
      for (const [seq, old] of Object.entries(JSON.parse(prior.receipts) as Record<string, LocalUsage>)) {
        if (superseded.has(Number(seq))) continue;
        const data = matched.get(Number(seq));
        const merged = { ...old };
        if (data) for (const [k, value] of Object.entries(data)) if (value != null) Object.assign(merged, { [k]: value });
        if (merged.costUsd != null) delete merged.estimatedCostUsd;
        matched.set(Number(seq), merged);
      }
    }
    db.prepare('INSERT OR REPLACE INTO local_usage(conv_key, version, receipts) VALUES(?,?,?)')
      .run(key, version, JSON.stringify(Object.fromEntries(matched)));
  }
}

export function receiptsCurrent(key: string, version: string) {
  return !!libraryDb().prepare('SELECT 1 FROM local_usage WHERE conv_key=? AND version=?').get(key, version);
}
