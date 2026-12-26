import { AI_CROSS_DEFAULT_MEMBERS, AI_CROSS_SESSION_ID, AI_CROSS_SESSION_TITLE } from '../shared/ai-cross.js';
import { DISCUSSION_SESSION_ID, DISCUSSION_SESSION_TITLE, discussionCandidate } from '../shared/starter-group.js';
import { loadHiddenAgentIds } from './agents/hiddenAgents.js';
import { registry } from './agents/registry.js';
import db, { createSession, getSession, setSessionArchived, withTransaction } from './db.js';

const retired = AI_CROSS_SESSION_ID + ':retired';
let checked = false;

function retireUnusedGroup() {
  const old = getSession(AI_CROSS_SESSION_ID);
  if (!old || old.archived_at || old.kind !== 'group' || old.title !== AI_CROSS_SESSION_TITLE ||
      old.orchestration !== 'ai-cross' || old.permission_mode !== 'plan' || old.created_at !== old.updated_at ||
      old.pinned || old.sidebar_section || old.group_memory || old.group_reply_owner || old.cwd || old.project_id ||
      old.model || old.system_prompt || old.scenario_id || old.reasoning_effort ||
      ![JSON.stringify(AI_CROSS_DEFAULT_MEMBERS), JSON.stringify(['codex','claude','gemini'])].includes(old.agent_ids ?? '')) return;

  // Templates, memory and limits can be configured before the first message.
  for (const [table, column] of [
    ['messages','session_id'], ['group_state','session_id'], ['team_binding','session'], ['team_memory','session_id'],
    ['team_limits','session_id'], ['team_spaces','session_id'], ['team_lab','session'],
  ]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
        db.prepare('SELECT 1 FROM ' + table + ' WHERE ' + column + '=? LIMIT 1').get(old.id)) return;
  }
  setSessionArchived(old.id, true);
}

// Return true only when the initial roster probe has not supplied a usable pair yet.
export function ensureStarterGroup(isRunning: (id: string) => boolean): boolean {
  if (checked) return false;
  db.exec('CREATE TABLE IF NOT EXISTS applied_defaults (key TEXT PRIMARY KEY)');
  const applied = db.prepare('SELECT 1 FROM applied_defaults WHERE key=?');
  const mark = db.prepare('INSERT OR IGNORE INTO applied_defaults (key) VALUES (?)');
  const busy = isRunning(AI_CROSS_SESSION_ID);
  if (!busy && !applied.get(retired)) withTransaction(() => {
    if (mark.run(retired).changes && applied.get(AI_CROSS_SESSION_ID)) retireUnusedGroup();
  });
  if (!applied.get(DISCUSSION_SESSION_ID)) {
    const hidden = new Set(loadHiddenAgentIds());
    const members = registry.list().filter(a => discussionCandidate(a) && !hidden.has(a.id))
      .slice(0, 3).map(a => a.id);
    if (members.length < 2) return true;
    withTransaction(() => {
      if (!mark.run(DISCUSSION_SESSION_ID).changes || getSession(DISCUSSION_SESSION_ID)) return;
      const now = new Date().toISOString();
      createSession({
        id: DISCUSSION_SESSION_ID, title: DISCUSSION_SESSION_TITLE, kind: 'group',
        model: '', agent_id: null, sdk_session_id: null,
        agent_ids: JSON.stringify(members), orchestration: 'discussion',
        cwd: null, reasoning_effort: null, scenario_id: null, system_prompt: null,
        permission_mode: 'plan', created_at: now, updated_at: now,
      });
    });
  }
  checked = !busy;
  return false;
}

