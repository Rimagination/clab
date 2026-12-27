import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session.js';
import db from '../db.js';
import { isPureModeAgentEnabled } from '../../shared/pure-mode.js';
import { readOptOutStore } from '../kb/optout.js';
import { getSessionState } from '../kb/store.js';
import { loadPrefs } from '../preferences.js';
import { isDelegationMember } from './session-links.js';

db.exec(
  'CREATE TABLE IF NOT EXISTS assistant_learning (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, since INTEGER NOT NULL);' +
  'CREATE TABLE IF NOT EXISTS assistant_ignored (id TEXT PRIMARY KEY, until_at INTEGER NOT NULL)');

export function settings() {
  const row = db.prepare('SELECT enabled,since FROM assistant_learning WHERE id=1').get();
  return { enabled: process.env.CLAB_AUTO_REFLECT !== '0' && row?.enabled !== 0, since: Number(row?.since ?? 0) };
}

export function eligible() {
  const excluded = new Set(readOptOutStore().sessions);
  const modes = loadPrefs().pureModeAgents;
  const allowed = new Map<string, boolean>();
  return (session: string, agent: string) => {
    if (session !== ASSISTANT_SESSION_ID && isPureModeAgentEnabled(agent, modes)) return false;
    if (!allowed.has(session)) {
      const state = getSessionState(session);
      allowed.set(session, !excluded.has(session) && state?.index_enabled !== 0 && state?.visibility !== 'source_only' &&
        (session === ASSISTANT_SESSION_ID || !isDelegationMember(session)));
    }
    return allowed.get(session);
  };
}
