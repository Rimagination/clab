import db from './db.js';
import type { TaskSource } from '../shared/project-task.js';

db.exec(`CREATE TABLE IF NOT EXISTS project_task_sources (
  session_id TEXT NOT NULL, round_id TEXT NOT NULL, citation TEXT NOT NULL, excerpt TEXT,
  PRIMARY KEY(session_id, round_id, citation),
  FOREIGN KEY(session_id, round_id) REFERENCES turn_file_reviews(session_id, round_id) ON DELETE CASCADE
)`);

// Only retain the cited lines in the pre-execution scan. Never open a path supplied by a model.
export function saveTaskSources(session: string, round: string, reply: string, before: Map<string, { text: string } | null>) {
  const insert = db.prepare('INSERT OR IGNORE INTO project_task_sources VALUES (?,?,?,?)');
  const rows = new Map<string, string[]>();
  let remaining = 40;
  for (const match of reply.slice(0, 32_000).matchAll(/\[来源[：:]\s*([^\r\n\[\]#]{1,240})#L([1-9]\d{0,6})(?:-L([1-9]\d{0,6}))?\]/gu)) {
    if (--remaining < 0) break;
    const name = match[1].trim().replaceAll('\\', '/').replace(/^\.\//, '');
    const start = Number(match[2]), end = Number(match[3] || match[2]);
    const file = before.get(name);
    let excerpt: string | null = null;
    if (file && /\.(?:csv|tsv|md|txt|jsonl?|rst)$/i.test(name) &&
        !/(?:credential|secret|password|token|private[_-]?key)/i.test(name) && end >= start && end - start < 12) {
      if (!rows.has(name)) rows.set(name, file.text.split(/\r?\n/));
      const lines = rows.get(name)!;
      if (end <= lines.length) {
        const text = lines.slice(start - 1, end).join('\n');
        excerpt = text.length > 2000 ? text.slice(0, 2000) + '…' : text;
      }
    }
    insert.run(session, round, match[0], excerpt);
  }
}

export function taskSources(session: string, round: string) {
  return db.prepare('SELECT citation, excerpt FROM project_task_sources WHERE session_id=? AND round_id=? ORDER BY rowid')
    .all(session, round) as unknown as TaskSource[];
}
