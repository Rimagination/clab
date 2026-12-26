import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { libraryDb } from './store.js';
import type { LocalUsage } from './local-usage.js';

// Keep the vendor connection short-lived. Closed, locked or older databases
// must never prevent reading a transcript.
function readNative<T>(file: string, read: (db: DatabaseSync) => T): T | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only=ON');
    return read(db);
  } catch { return undefined; }
  finally { db?.close(); }
}

const positive = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const amount = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

export interface NativeBill {
  version?: string;
  receipts?: Map<string, LocalUsage>;
}

export function nativeBill(agent: string, session: string, home = os.homedir(),
  appData = process.env.APPDATA || (process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || path.join(home, '.config')),
  workbuddyRoot = path.join(home, '.workbuddy')): NativeBill {
  if (agent === 'workbuddy') {
    return readNative(path.join(workbuddyRoot, 'workbuddy.db'), db => {
      const row = db.prepare('SELECT updated_at, credit_json FROM session_usage WHERE session_id=?').get(session);
      const receipts = new Map<string, LocalUsage>();
      if (typeof row?.credit_json === 'string') {
        for (const [id, value] of Object.entries(JSON.parse(row.credit_json))) {
          if (id && amount(value) != null) receipts.set(id, { workbuddyCredits: amount(value) });
        }
      }
      return { version: String(row?.updated_at ?? ''), receipts };
    }) ?? {};
  }
  if (agent !== 'qoder') return {};
  const file = path.join(appData, 'com.qoder.app.stable', 'main.sqlite');
  const version = readNative(file, db => db.prepare(`SELECT max(updated_at) AS modified, count(*) AS n,
    sum(turn_total_tokens) AS tokens, sum(turn_credits) AS credits
    FROM chat_session_messages WHERE session_id=? AND role='assistant'`).get(session));
  if (!version?.n) return {};
  return {
    version: JSON.stringify(version),
    // JSON payloads include tool results and can be large. Extract only the
    // receipt fields, and only when this session actually needs a refresh.
    get receipts() {
      return readNative(file, db => {
        const rows = db.prepare(`SELECT coalesce(nullif(turn_credits_request_set_id,''),
            json_extract(payload_json,'$.requestSetId'),turn_id) AS request,
          turn_total_tokens AS tokens, turn_credits AS credits,
          coalesce(json_extract(payload_json,'$.durationMs'),json_extract(payload_json,'$.turnMetrics.durationMs')) AS ms
          FROM chat_session_messages WHERE session_id=? AND role='assistant'
            AND status<>'streaming' AND json_valid(payload_json)`);
        const receipts = new Map<string, LocalUsage>();
        for (const r of rows.iterate(session)) {
          if (typeof r.request !== 'string' || !r.request) continue;
          const data = { tokens: positive(r.tokens), qoderCredits: amount(r.credits), durationMs: positive(r.ms) };
          const prior = receipts.get(r.request);
          // Some resumed turns have multiple assistant envelopes for one
          // request set. Never sum them or choose between conflicting values.
          if (prior) {
            for (const key of ['tokens', 'qoderCredits', 'durationMs'] as const) {
              if (prior[key] !== data[key]) delete data[key];
            }
          }
          receipts.set(r.request, data);
        }
        return receipts;
      });
    },
  };
}

// Older Codex installations can retain the turn index after a rollout is
// gone. Never divide threads.tokens_used among turns or join by proximity.
export function recoverCodexIndex(mirrors: Map<string, string>, home = process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  const db = libraryDb();
  const threads = new Map<string, string>();
  for (const [native, key] of mirrors) if (native.startsWith('codex:')) threads.set(native.slice(6), key);
  for (const r of db.prepare("SELECT conv_key,source_id FROM conv WHERE source='codex'").iterate()) {
    threads.set(String(r.source_id), String(r.conv_key));
  }
  if (!threads.size) return;
  const questions = db.prepare("SELECT seq,ts FROM msg WHERE conv_key=? AND role='user' AND ts>0");
  const cached = db.prepare('SELECT receipts FROM local_usage WHERE conv_key=?');
  const save = db.prepare(`INSERT INTO local_usage(conv_key,version,receipts) VALUES(?,'codex-index',?)
    ON CONFLICT(conv_key) DO UPDATE SET receipts=excluded.receipts`);
  readNative(path.join(home, 'thread_history_1.sqlite'), index => {
    // Thread totals are usable only for a single, completed, unbranched
    // turn with one matching user message on both sides.
    const totals = readNative(path.join(home, 'state_5.sqlite'), state =>
      new Map(state.prepare(`SELECT id,tokens_used FROM threads WHERE tokens_used>0
        AND source IN ('cli','vscode','exec') AND NOT EXISTS
          (SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id=threads.id)`)
        .all().map(r => [String(r.id), positive(r.tokens_used)])));
    const onlyTurn = index.prepare('SELECT count(*) AS n FROM thread_turns WHERE thread_id=?');
    const native = index.prepare(`SELECT i.created_at_ms AS ts, t.duration_ms AS ms FROM thread_turns t
      JOIN thread_items i ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id AND i.item_id=t.first_user_item_id
      WHERE t.thread_id=? AND t.status='completed' AND t.duration_ms>0 AND i.item_type='userMessage'`);
    for (const [id, key] of threads) {
      const seqs = new Map<number, number | null>();
      for (const m of questions.iterate(key)) {
        const ts = Number(m.ts);
        seqs.set(ts, seqs.has(ts) ? null : Number(m.seq));
      }
      if (!seqs.size) continue;
      const receipts: Record<string, LocalUsage> = JSON.parse(String(cached.get(key)?.receipts ?? '{}'));
      const single = seqs.size === 1 && totals?.get(id) && onlyTurn.get(id)?.n === 1;
      if ([...seqs.values()].every(seq => seq == null ||
        receipts[seq]?.durationMs != null && (!single || receipts[seq]?.tokens != null))) continue;
      const matches = new Map<number, number | undefined>();
      for (const row of native.iterate(id)) {
        const seq = seqs.get(Number(row.ts));
        if (seq != null) matches.set(seq, matches.has(seq) ? undefined : positive(row.ms));
      }
      let changed = false;
      for (const [seq, durationMs] of matches) {
        if (durationMs == null) continue;
        const receipt = receipts[seq] ??= {};
        if (receipt.durationMs == null) {
          receipt.durationMs = durationMs;
          changed = true;
        }
        if (single && receipt.tokens == null) {
          receipt.tokens = totals!.get(id);
          changed = true;
        }
      }
      if (changed) save.run(key, JSON.stringify(receipts));
    }
  });
}
