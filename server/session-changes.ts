import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Request } from 'express';

export type ClientSource = 'Codex' | 'Claude Code' | 'API' | 'A2A' | 'Clab MCP';
type Action = 'create' | 'message' | 'update' | 'branch' | 'handoff' | 'workflow' | 'archive' | 'restore';

// Display metadata only. A caller's self-reported name never grants permissions.
export function clientSource(req: Request): ClientSource | undefined {
  switch (req.get('x-clab-client')?.trim().toLowerCase()) {
    case 'codex': return 'Codex';
    case 'claude':
    case 'claude-code': return 'Claude Code';
    case 'api': return 'API';
    case 'clab-mcp': return 'Clab MCP';
  }
}

export function createSessionChanges(db: DatabaseSync) {
  // Keep the actor alongside the ordinary history. No prompts, tool payloads or
  // credentials in this table. Removing a conversation also removes its receipts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_client_actions (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      action TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_client_actions_session ON session_client_actions(session_id, id);
    CREATE INDEX IF NOT EXISTS idx_client_actions_message ON session_client_actions(message_id) WHERE message_id IS NOT NULL;

    -- One bounded, connection-local cursor. A rolled-back change never wakes
    -- the UI. Reopening the DB invalidates old cursors and prompts a full sync.
    CREATE TEMP TABLE sidebar_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL);
    CREATE TEMP TRIGGER trim_sidebar_changes AFTER INSERT ON sidebar_changes WHEN NEW.seq % 128 = 0
    BEGIN DELETE FROM sidebar_changes WHERE seq <= NEW.seq - 512; END;
    CREATE TEMP TRIGGER sidebar_session_create AFTER INSERT ON main.sessions
    BEGIN INSERT INTO sidebar_changes(sid) VALUES(NEW.id); END;
    CREATE TEMP TRIGGER sidebar_session_update AFTER UPDATE ON main.sessions
    BEGIN INSERT INTO sidebar_changes(sid) VALUES(NEW.id); END;
    CREATE TEMP TRIGGER sidebar_session_delete AFTER DELETE ON main.sessions
    BEGIN INSERT INTO sidebar_changes(sid) VALUES(OLD.id); END;
    CREATE TEMP TRIGGER sidebar_message_create AFTER INSERT ON main.messages
    BEGIN INSERT INTO sidebar_changes(sid) VALUES(NEW.session_id); END;
    CREATE TEMP TRIGGER sidebar_message_update AFTER UPDATE ON main.messages
    BEGIN INSERT INTO sidebar_changes(sid) VALUES(NEW.session_id); END;
    CREATE TEMP TRIGGER sidebar_message_delete AFTER DELETE ON main.messages
    BEGIN INSERT INTO sidebar_changes(sid) VALUES(OLD.session_id); END;
    CREATE TEMP TRIGGER sidebar_action AFTER INSERT ON main.session_client_actions
    BEGIN INSERT INTO sidebar_changes(sid) VALUES(NEW.session_id); END;
  `);
  const prefix = randomUUID() + ':';
  const head = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sidebar_changes');
  const first = db.prepare('SELECT MIN(seq) AS seq FROM sidebar_changes');
  const changes = db.prepare('SELECT DISTINCT sid FROM sidebar_changes WHERE seq > ?');
  const insert = db.prepare('INSERT INTO session_client_actions(session_id, message_id, source, action, created_at) VALUES(?,?,?,?,?)');
  return {
    revision: () => prefix + head.get()!.seq,
    since(cursor: string): string[] | undefined {
      if (!cursor.startsWith(prefix)) return;
      const seq = Number(cursor.slice(prefix.length));
      if (!Number.isSafeInteger(seq) || seq < 0 || seq > Number(head.get()!.seq) || seq + 1 < Number(first.get()!.seq)) return;
      return changes.all(seq).map(row => String(row.sid));
    },
    record(id: string, source: ClientSource | undefined, action: Action, messageId?: string) {
      if (source) insert.run(id, messageId ?? null, source, action, new Date().toISOString());
    },
    actions(id: string) {
      return db.prepare(`SELECT source, action, message_id, created_at FROM session_client_actions
        WHERE session_id = ? ORDER BY id`).all(id);
    },
  };
}
