import { WebContentsView } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recordStartup, startupErrorFields } from './startup-log.js';

const draftKey = /^clab\.(conversationDraft|savedDrafts|draftFiles|draftSession|turnEdit)\.[\w-]{1,120}$/;
const storyboardKey = /^clab\.jimengBoard\.[\w-]{1,240}\.[\w-]{1,128}$/;
const legacyKey = /^clab\.(conversationDraft|savedDrafts)\.[\w-]{1,120}$/;

function previousPorts(dir: string): number[] {
  const ports = new Set<number>();
  for (const file of ['startup.log', 'startup.log.1']) {
    let lines: string[];
    try { lines = readFileSync(join(dir, 'logs', file), 'utf8').split('\n'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const line of lines.reverse()) {
      if (!line.includes('harness_ready')) continue;
      try {
        const { event, port } = JSON.parse(line);
        if (event === 'harness_ready' && Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
      } catch { /* A truncated log line is not a trusted origin. */ }
      if (ports.size === 64) return [...ports];
    }
  }
  return [...ports];
}

// A sandboxed, empty data document gives Chromium the old storage origin without
// making a request to a port which may now belong to another process.
async function readLegacy(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const ports = previousPorts(dir);
  if (!ports.length) return found;
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const page = view.webContents;
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-navigate', event => event.preventDefault());
  const emptyPage = 'data:text/html,' + encodeURIComponent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">');
  try {
    for (const port of ports) {
      await page.loadURL(emptyPage, { baseURLForDataURL: 'http://127.0.0.1:' + port + '/' });
      const entries: [string, string][] = await page.executeJavaScript(
        "Object.keys(localStorage).filter(k => k.startsWith('clab.conversationDraft.') || k.startsWith('clab.savedDrafts.')).map(k => [k, localStorage.getItem(k)])"
      );
      for (const [key, value] of entries) {
        // Newest wins, including an explicitly cleared or sent draft.
        if (legacyKey.test(key) && !found.has(key) && typeof value === 'string') found.set(key, value);
      }
    }
    return found;
  } finally {
    if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false });
  }
}

export async function openComposerDrafts(dir: string) {
  const db = new DatabaseSync(join(dir, 'composer-drafts.db'));
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS drafts (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    if (!db.prepare('PRAGMA user_version').get()?.user_version) {
      const legacy = await readLegacy(dir);
      db.exec('BEGIN IMMEDIATE');
      const insert = db.prepare('INSERT OR IGNORE INTO drafts (key, value) VALUES (?, ?)');
      for (const [key, value] of legacy) if (value) insert.run(key, value);
      // Keep this marker even when the last draft is deleted.
      db.exec('PRAGMA user_version=1; COMMIT');
    }
    const save = db.prepare('INSERT OR REPLACE INTO drafts (key, value) VALUES (?, ?)');
    const remove = db.prepare('DELETE FROM drafts WHERE key=?');
    return {
      entries: () => db.prepare('SELECT key, value FROM drafts').all().map(row => [row.key, row.value]),
      write(key: unknown, value: unknown) {
        if (typeof key !== 'string' || (!draftKey.test(key) && !storyboardKey.test(key) && key !== 'clab.skippedFailures.v1') || typeof value !== 'string') return false;
        try {
          if (value) save.run(key, value);
          else remove.run(key);
          return true;
        } catch (error) {
          recordStartup('draft_write_failed', startupErrorFields(error));
          return false;
        }
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
