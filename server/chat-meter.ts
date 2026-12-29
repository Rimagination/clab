import type { ChatMeter, CallMeter, UsageSum, MemberMeter } from '../shared/chat-meter.js';
import { measuredTps } from '../shared/output-speed.js';
import { usageValue } from '../shared/turn-usage.js';

export interface MeterRow {
  agent_id: string;
  model: string | null;
  provider_receipt: string | null;
  status: string;
  phase: string | null;
  tokens: number | null;
  tokens_omitted: number;
  input_tokens: number | null;
  generated_tokens: number | null;
  cached_input_tokens: number | null;
  cost_usd: number | null;
  qoder_credits: number | null;
  output_tokens: number | null;
  text_span_ms: number | null;
  call_meter: string | null;
}

function empty(): UsageSum {
  return { calls: 0, tokenReports: 0, priced: 0, compactions: 0 };
}

function add(sum: UsageSum, row: MeterRow, meter?: CallMeter) {
  sum.calls++;
  const input = usageValue(row.input_tokens);
  const cached = usageValue(row.cached_input_tokens);
  const output = usageValue(row.generated_tokens);
  const tokens = usageValue(row.tokens);
  if (!row.tokens_omitted && tokens !== null) {
    sum.tokens = (sum.tokens ?? 0) + tokens;
    sum.tokenReports++;
  }
  if (input !== null) sum.input = (sum.input ?? 0) + input;
  if (output !== null) sum.generated = (sum.generated ?? 0) + output;
  if (input !== null && cached !== null && cached <= input) {
    sum.cacheBase = (sum.cacheBase ?? 0) + input;
    sum.cached = (sum.cached ?? 0) + cached;
  }
  const cost = usageValue(row.cost_usd), estimate = usageValue(meter?.estimateUsd);
  if (cost !== null) {
    sum.cost = (sum.cost ?? 0) + cost;
    sum.priced++;
  } else if (estimate !== null) {
    sum.estimated = (sum.estimated ?? 0) + estimate;
    sum.priced++;
  }
  const credits = usageValue(row.qoder_credits);
  if (credits !== null) sum.credits = (sum.credits ?? 0) + credits;
  if (meter?.compacted) sum.compactions++;
}

// Chronological rows. Never expose a prompt, raw receipt or endpoint in the response.
export function summarizeChat(rows: Iterable<MeterRow>): ChatMeter {
  const result: ChatMeter = { total: empty(), members: [] };
  const members = new Map<string, MemberMeter>();
  for (const row of rows) {
    if (row.status === 'skipped' || row.status === 'running') continue;
    let meter: CallMeter | undefined;
    let reported: unknown;
    try {
      if (row.call_meter) meter = JSON.parse(row.call_meter);
      if (row.provider_receipt) reported = JSON.parse(row.provider_receipt)?.reportedModel;
    } catch { /* Older rows may have incomplete telemetry. */ }
    add(result.total, row, meter);
    if (row.phase === 'prompt-suggestion') {
      add(result.suggestions ??= empty(), row, meter);
      continue;
    }
    let member = members.get(row.agent_id);
    if (!member) {
      member = { ...empty(), id: row.agent_id, history: [] };
      members.set(row.agent_id, member);
    }
    add(member, row, meter);
    member.model = typeof reported === 'string' ? reported : row.model ?? undefined;
    member.requested = row.model ?? undefined;
    member.last = meter;
    member.speed = measuredTps(row.status, row.output_tokens, row.text_span_ms);
    member.history.push({ tokens: row.tokens_omitted ? undefined : row.tokens ?? undefined,
      used: meter?.window?.used, compacted: meter?.compacted, model: member.model });
    if (member.history.length > 24) member.history.shift();
    members.delete(row.agent_id);
    members.set(row.agent_id, member);
  }
  result.members = Array.from(members.values()).reverse();
  return result;
}
