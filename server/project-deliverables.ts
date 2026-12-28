import path from 'node:path';
import type { DeliveryChange, DeliveryFile } from '../shared/mobile-review.js';
import { compareTurnFiles } from '../shared/turn-review-diff.js';
import db from './db.js';
import { deliveryFileLimit, deliveryMime } from './project-media.js';
import { readTurnChange, turnFiles } from './turn-files.js';

// A task run id and a chat round id have different lifetimes. Resolve their
// relationship on every read, including reads of already displayed versions.
function deliveryRound(taskId: string, runId: string) {
  return db.prepare(`SELECT r.session_id AS session, r.run_id AS round, r.workspace, r.rowid AS ordinal
    FROM project_task_runs r JOIN sessions s ON s.id=r.session_id
    JOIN turn_file_reviews f ON f.session_id=s.id AND f.round_id=r.run_id
    WHERE r.id=? AND r.task_id=? AND r.status IN ('review','accepted','failed')
      AND s.archived_at IS NULL AND s.cwd=r.workspace AND r.workspace=f.root
      AND f.status IN ('ready','partial')`).get(runId, taskId) as
    { session: string; round: string; workspace: string; ordinal: number } | undefined;
}

export function projectDeliveryCount(sessionId: string, roundId: string) {
  return Number(db.prepare('SELECT count(*) AS count FROM project_delivery_files WHERE session_id=? AND round_id=?')
    .get(sessionId, roundId)?.count ?? 0);
}

export function projectDeliveryFile(taskId: string, runId: string, fileId: string): DeliveryFile | undefined {
  if (!/^[a-f0-9-]{36}$/.test(fileId)) return;
  const source = deliveryRound(taskId, runId);
  if (!source) return;
  const file = db.prepare(`SELECT path, data FROM project_delivery_files WHERE session_id=? AND round_id=? AND id=?
    AND size BETWEEN 1 AND ? AND length(data)=size AND kind!='deleted'`)
    .get(source.session, source.round, fileId, deliveryFileLimit) as { path: string; data: Uint8Array } | undefined;
  const mime = file && deliveryMime(file.path);
  if (!file || !mime) return;
  return { name: path.basename(file.path), mime, data: Buffer.from(file.data).toString('base64') };
}

const reportText = /\.(?:md|markdown|txt|csv|tsv|rst|html?)$/i;

// A single minified HTML line may consume the entire preview before the
// changed number. Keep both sides near the edit visible within the same cap.
function compactDiff(before: string | null, after: string | null, limit: number) {
  const parts: string[] = [];
  let limited = false, remaining = limit;
  for (const row of compareTurnFiles(before, after).rows) {
    if (!row.changed) continue;
    if (remaining < 12) { limited = true; break; }
    const left = row.before?.text, right = row.after?.text;
    const paired = left !== undefined && right !== undefined;
    const width = Math.floor(remaining / (paired ? 2 : 1)) - 3;
    let start = 0;
    if (paired && Math.max(left.length, right.length) > width) {
      let common = 0;
      while (common < Math.min(left.length, right.length) && left[common] === right[common]) ++common;
      start = Math.max(0, common - Math.min(100, Math.floor(width / 3)));
    }
    for (const [prefix, value] of [['- ', left], ['+ ', right]] as const) {
      if (value === undefined) continue;
      const end = start + width - 2;
      const part = prefix + (start ? '…' : '') + value.slice(start, end) + (end < value.length ? '…' : '');
      if (start || end < value.length) limited = true;
      remaining -= part.length + 1;
      parts.push(part);
    }
  }
  return { diff: parts.join('\n'), limited };
}

export function projectDeliverables(taskId: string, runId: string) {
  const source = deliveryRound(taskId, runId);
  if (!source) return;
  const { session, round, workspace, ordinal } = source;
  const previous = db.prepare(`SELECT r.id, r.run_id AS round FROM project_task_runs r
    JOIN turn_file_reviews f ON f.session_id=r.session_id AND f.round_id=r.run_id AND f.root=r.workspace
    WHERE r.task_id=? AND r.rowid<? AND r.session_id=? AND r.workspace=? AND r.status IN ('review','accepted','failed')
      AND f.status IN ('ready','partial') ORDER BY r.rowid DESC LIMIT 1`)
    .get(taskId, ordinal, session, workspace) as { id: string; round: string } | undefined;
  const previousText = db.prepare(`SELECT after_text FROM turn_file_changes
    WHERE session_id=? AND round_id=? AND path=? AND reverted_at IS NULL`);
  const media = db.prepare(`SELECT id,path,kind,size,data IS NOT NULL AS available FROM project_delivery_files
    WHERE session_id=? AND round_id=? ORDER BY available DESC,path`).all(session, round) as
    { id: string; path: string; kind: DeliveryChange['kind']; size: number; available: number }[];
  const text = turnFiles(session, round).changes;
  const changes: DeliveryChange[] = [];
  let diffBudget = 12_000;
  let previewBudget = 24_000;
  const addText = (change: typeof text[number]) => {
    const item: DeliveryChange = { path: change.path, kind: change.kind, reverted: !!change.revertedAt };
    changes.push(item);
    if (item.reverted) return;
    const data = readTurnChange(session, change.id);
    if (!data) { item.limited = true; return; }
    const before = previous && previousText.get(session, previous.round, change.path);
    const prior = before ? before.after_text as string | null : data.before;
    if (diffBudget > 0 && (prior?.length ?? 0) + (data.after?.length ?? 0) <= 180_000) {
      const { diff, limited } = compactDiff(prior, data.after, Math.min(diffBudget, 3500));
      if (diff) item.diff = diff;
      diffBudget -= diff.length;
      if (limited) item.limited = true;
    } else item.limited = true;
    // Stored UTF-8 only. HTML must always render as plain text on clients.
    if (data.after && reportText.test(change.path)) {
      const size = Math.min(previewBudget, 8000);
      if (size) item.preview = data.after.slice(0, size) + (data.after.length > size ? '\n…' : '');
      previewBudget -= Math.min(size, data.after.length);
      if (data.after.length > size) item.limited = true;
    }
  };
  // Keep previews of reports and images ahead of incidental source changes.
  for (const file of text.filter(file => reportText.test(file.path)).slice(0, 40)) addText(file);
  for (const file of media.slice(0, 40 - changes.length)) {
    changes.push({ path: file.path, kind: file.kind, reverted: false, mime: deliveryMime(file.path), size: file.size,
      fileId: file.available ? file.id : undefined, limited: !file.available && file.kind !== 'deleted' });
  }
  for (const file of text.filter(file => !reportText.test(file.path)).slice(0, 40 - changes.length)) addText(file);
  return { changes, previousRunId: previous?.id, total: media.length + text.length };
}
