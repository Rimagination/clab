import { createHash } from 'node:crypto';
import db from './db.js';
import { batchSize, branchNote, formatPairs, readLink, type CodexSync } from './agents/codex-branch.js';
import { visibleText } from './history.js';

export function codexSyncFor(session: string, token?: string | null, raw?: string | null): CodexSync {
  const link = readLink(raw, token);
  if (link || !token || raw) return { link };
  return {
    legacyFirst() {
      const row = db.prepare(`SELECT m.id FROM messages m, json_each(CASE WHEN json_valid(m.blocks) THEN m.blocks END) b
        WHERE m.session_id=? AND m.role='assistant' AND m.author_agent_id='codex'
        AND json_extract(b.value,'$.type')='note' AND json_extract(b.value,'$.text')=?
        ORDER BY m.rowid DESC LIMIT 1`).get(session, branchNote);
      return row?.id as string | undefined;
    },
  };
}

// The renderer never receives native IDs. Rebuild an identical batch before
// acknowledging it, including its start position and the exact preview text.
export function codexHandoff(session: string, acknowledge?: string) {
  const saved = db.prepare(`SELECT token,codex_sync FROM group_member_sessions
    WHERE session_id=? AND agent_id='codex' AND fallback_id IS NULL`).get(session) as
    { token: string; codex_sync: string | null } | undefined;
  const link = readLink(saved?.codex_sync, saved?.token);
  if (!link?.first) return;
  const rows = db.prepare(`SELECT m.id, p.content AS prompt, m.content, m.blocks
    FROM turn_usage u JOIN messages m ON m.id=u.message_id AND m.session_id=u.session_id
    JOIN messages p ON p.id=u.prompt_id AND p.session_id=u.session_id
    WHERE u.session_id=? AND u.agent_id='codex' AND u.status='ok' AND p.role='user'
    AND m.role='assistant' AND m.author_agent_id='codex'
    AND m.rowid >= (SELECT rowid FROM messages WHERE id=? AND session_id=?)
    AND (? IS NULL OR m.rowid > (SELECT rowid FROM messages WHERE id=? AND session_id=?))
    ORDER BY m.rowid LIMIT ?`).all(session, link.first, session, link.exported ?? null, link.exported ?? null, session,
      batchSize + 1) as unknown as { id: string; prompt: string; content: string; blocks: string | null }[];
  const batch = rows.slice(0, batchSize);
  if (!batch.length) return acknowledge ? undefined : { count: 0 };
  const text = formatPairs(batch.map(row => ({
    question: visibleText({ id: row.id, role: 'user', content: row.prompt }),
    answer: visibleText({ ...row, role: 'assistant' }),
  })), true);
  const receipt = createHash('sha256').update(JSON.stringify([session, link.branch, link.exported,
    batch.map(row => row.id), text])).digest('hex');
  if (acknowledge !== undefined) {
    if (acknowledge !== receipt) return;
    const result = db.prepare(`UPDATE group_member_sessions SET codex_sync=?
      WHERE session_id=? AND agent_id='codex' AND token=? AND codex_sync=?`)
      .run(JSON.stringify({ ...link, exported: batch.at(-1)!.id }), session, link.branch, saved!.codex_sync);
    if (!result.changes) return;
  }
  return { text, receipt, count: batch.length, more: rows.length > batchSize };
}
