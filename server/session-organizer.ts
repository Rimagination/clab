import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Express } from 'express';
import db, { getSession, setSessionArchived, withTransaction } from './db.js';
import { readConfigFile } from './config-file.js';
import { dataDirPath } from './paths.js';
import { activeResearchSessionIds, listResearchAttention, resumeArchivedResearch } from './research-queue.js';
import { isSessionWorkActive } from './run-hub.js';
import { sessionMoving } from './workspace-activity.js';
import { isProjectTaskSessionReserved } from './project-task-runs.js';
import { nativeDeletionInProgress } from './native-conversation-delete.js';
import { listPendingPermissionMeta } from './agents/permissionMeta.js';
import { pendingQuestionSenders, pendingQuestionsFrom } from './assistant/messaging.js';
import { tidyArchivedWorktrees } from './archived-worktrees.js';
import { systemSessionIds as systemIds } from '../shared/starter-group.js';
import type { FleetTransport } from './fleet-transport.js';
import { dayOptions, defaultRules, refKey, type LocalChange, type OrganizerRequest, type OrganizerRules,
  type OrganizerStatus, type OrganizerItem, type OrganizerReport } from '../shared/session-organizer.js';

const day = 86_400_000;
const base = '/api/session-organizer';
class InputError extends Error {}
function validate(condition: unknown, message = '请刷新会话列表后再试。'): asserts condition {
  if (!condition) throw new InputError(message);
}

function init() {
  const firstInstall = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='organizer_pr_events'").get();
  const terminal = (prefix: string) => `CASE WHEN ${prefix}failures=0 AND json_valid(${prefix}snapshot)
    THEN json_extract(${prefix}snapshot,'$.state') END`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizer_rules (
      id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_organization (
      id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      stage TEXT CHECK(stage IN ('later','done')), due INTEGER, since INTEGER,
      reason TEXT, exempt INTEGER NOT NULL DEFAULT 0, resumed INTEGER
    );
    CREATE TABLE IF NOT EXISTS organizer_remote (
      host TEXT NOT NULL, id TEXT NOT NULL, section TEXT NOT NULL, PRIMARY KEY(host,id)
    );
    -- Reading the final notification deletes its watch. Keep the pending decision
    -- independently so a read between two ticks cannot lose a merge.
    CREATE TABLE IF NOT EXISTS organizer_pr_events (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      watch_id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(session_id,watch_id)
    );
    ${firstInstall ? `INSERT INTO organizer_pr_events SELECT session_id,id,${terminal('')} FROM pull_request_watches
      WHERE ${terminal('')} IN ('CLOSED','MERGED');` : ''}
    ${['INSERT', 'UPDATE OF snapshot'].map((event, index) => `
      CREATE TRIGGER IF NOT EXISTS organizer_pr_${index} AFTER ${event} ON pull_request_watches
      WHEN ${terminal('NEW.')} IN ('CLOSED','MERGED') BEGIN
        INSERT OR IGNORE INTO organizer_pr_events VALUES(NEW.session_id, NEW.id, ${terminal('NEW.')});
      END;`).join('\n')}
    CREATE TRIGGER IF NOT EXISTS organizer_pr_read AFTER DELETE ON pull_request_watches
    WHEN NOT EXISTS (SELECT 1 FROM organizer_rules WHERE json_extract(value,'$.pr') IN ('merged','closed')) BEGIN
      DELETE FROM organizer_pr_events WHERE session_id=OLD.session_id AND watch_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS organizer_new_message AFTER INSERT ON messages BEGIN
      DELETE FROM organizer_pr_events WHERE session_id=NEW.session_id;
      UPDATE session_organization SET stage=NULL, due=NULL, reason=NULL, since=NULL,
        resumed=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE id=NEW.session_id;
    END;
    CREATE TRIGGER IF NOT EXISTS organizer_archive AFTER UPDATE OF archived_at ON sessions
    WHEN NEW.archived_at IS NOT OLD.archived_at BEGIN
      DELETE FROM organizer_pr_events WHERE session_id=NEW.id;
      INSERT INTO session_organization(id,resumed) VALUES(NEW.id,CAST(strftime('%s','now') AS INTEGER)*1000)
        ON CONFLICT(id) DO UPDATE SET stage=NULL, due=NULL, reason=NULL, since=NULL, resumed=excluded.resumed;
    END;
  `);
}

function parseRules(value: OrganizerRules): OrganizerRules {
  validate(value && ['off','merged','closed'].includes(value.pr) && typeof value.keepPr === 'boolean' &&
    [value.idleDays, value.archiveDays, value.cleanupDays].every(n => dayOptions.some(option => option === n)), '整理规则无效。');
  const { idleDays, archiveDays, cleanupDays, pr, keepPr } = value;
  return { idleDays, archiveDays, cleanupDays, pr, keepPr };
}
function rules() {
  const row = db.prepare('SELECT value FROM organizer_rules WHERE id=1').get();
  return row ? parseRules(JSON.parse(String(row.value))) : defaultRules;
}

function busy(id: string) {
  return sessionMoving(id) || isSessionWorkActive(id) || isProjectTaskSessionReserved(id) || nativeDeletionInProgress(id);
}

function pending() {
  const ids = new Set([...activeResearchSessionIds(), ...listPendingPermissionMeta().map(meta => meta.sessionId)]);
  for (const id of pendingQuestionSenders()) {
    ids.add(id);
    for (const item of pendingQuestionsFrom(id)) ids.add(item.toSessionId);
  }
  for (const item of listResearchAttention()) if (!item.decision.answer) ids.add(item.sessionId);
  const query = `SELECT session_id FROM chat_followups WHERE state!='sent'
    UNION SELECT r.session_id FROM runs r LEFT JOIN reviewed_runs v ON r.id=v.id
    WHERE v.id IS NULL AND r.status IN ('failed','interrupted') AND r.id=(
      SELECT id FROM runs WHERE session_id=r.session_id ORDER BY started_at DESC,rowid DESC LIMIT 1)`;
  for (const row of db.prepare(query).all()) ids.add(String(row.session_id));
  return ids;
}

function scheduled() {
  // Fail closed when the schedules file cannot be read. Never strand a scheduled run.
  const saved = readConfigFile(join(dataDirPath, 'schedules.json'));
  if (saved === undefined) return new Set<string>();
  validate(Array.isArray(saved) && saved.every(t => t && typeof t.sessionId === 'string'), '定时任务配置异常，未执行整理。');
  const ids = new Set<string>();
  for (const task of saved) {
    ids.add(task.sessionId);
    validate(task.runs === undefined || Array.isArray(task.runs), '定时任务历史异常，未执行整理。');
    for (const run of task.runs ?? []) if (typeof run?.sessionId === 'string') ids.add(run.sessionId);
  }
  return ids;
}

type Watch = { id: string; session_id: string; snapshot: string; failures: number };
function pullRequests() {
  const watches = new Map<string, { open: boolean; pending: boolean; closed: boolean }>();
  for (const w of db.prepare('SELECT id,session_id,snapshot,failures FROM pull_request_watches ORDER BY id').all() as Watch[]) {
    const pr = watches.get(w.session_id) ?? { open: false, pending: false, closed: false };
    let state: unknown;
    try { state = JSON.parse(w.snapshot).state; } catch { /* Unknown PRs stay open. */ }
    if (w.failures || (state !== 'MERGED' && state !== 'CLOSED')) pr.open = true;
    watches.set(w.session_id, pr);
  }
  for (const row of db.prepare('SELECT session_id,state FROM organizer_pr_events').all()) {
    const id = String(row.session_id);
    const pr = watches.get(id) ?? { open: false, pending: false, closed: false };
    pr.pending = true;
    if (row.state === 'CLOSED') pr.closed = true;
    watches.set(id, pr);
  }
  return watches;
}

function mark(id: string, stage: OrganizerItem['stage'], now: number, reason: OrganizerItem['reason'], due?: number) {
  db.prepare('DELETE FROM organizer_pr_events WHERE session_id=?').run(id);
  db.prepare(`INSERT INTO session_organization(id,stage,since,reason,due,resumed) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET stage=excluded.stage, since=excluded.since, reason=excluded.reason,
      due=excluded.due, resumed=coalesce(excluded.resumed,session_organization.resumed)`)
    .run(id, stage, stage ? now : null, reason, due ?? null, stage ? null : now);
}
function wakeDue(now: number, attention: Set<string>) {
  for (const row of db.prepare('SELECT id,stage,due FROM session_organization WHERE stage IS NOT NULL').all()) {
    const id = String(row.id);
    if ((row.stage === 'later' && Number(row.due) <= now) || attention.has(id) || busy(id)) mark(id, null, now, null);
  }
}

function sectionName(raw: unknown, empty = false) {
  validate(typeof raw === 'string' && !/[\u0000-\u001f\u007f]/.test(raw) && raw.trim().length <= 40 &&
    (empty || raw.trim().length > 0), '分区名需为 1 至 40 个字符。');
  return raw.trim();
}

function updateSelection(input: OrganizerRequest, fleet: FleetTransport, now: number) {
  const { action, refs } = input ?? {};
  if (action === 'rename' || action === 'dissolve') {
    const old = sectionName(input.from);
    const name = action === 'rename' ? sectionName(input.section) : '';
    validate(!name || !db.prepare('SELECT 1 FROM sessions WHERE sidebar_section=? UNION SELECT 1 FROM organizer_remote WHERE section=?').get(name, name),
      '分区名已存在。');
    const local = db.prepare('UPDATE sessions SET sidebar_section=? WHERE sidebar_section=?').run(name || null, old);
    const remote = name ? db.prepare('UPDATE organizer_remote SET section=? WHERE section=?').run(name, old)
      : db.prepare('DELETE FROM organizer_remote WHERE section=?').run(old);
    validate(local.changes || remote.changes);
    return;
  }
  validate(['move','done','later','wake','archive','restore','exempt','include'].includes(action));
  validate(Array.isArray(refs) && refs.length > 0 && refs.length <= 500, '一次请选择 1 至 500 个会话。');
  const section = action === 'move' ? sectionName(input.section, true) : '';
  if (action === 'later') validate(Number.isSafeInteger(input.due) && input.due! > now && input.due! <= now + 366 * day,
    '请设置未来一年内的提醒时间。');
  const hosts = new Set(fleet.hosts().map(h => h.id));
  const attention = ['done','later','archive'].includes(action) ? pending() : new Set<string>();
  const tasks = action === 'archive' ? scheduled() : new Set<string>();
  const seen = new Set<string>();
  const restored: string[] = [];
  for (const ref of refs) {
    validate(ref && typeof ref.id === 'string' && /^[\w.:-]{1,160}$/.test(ref.id) && !seen.has(refKey(ref)));
    seen.add(refKey(ref));
    const { id, host } = ref;
    if (host !== 'local') {
      validate(action === 'move' && hosts.has(host), '远程连接已断开或操作不支持远程会话。');
      if (section) db.prepare(`INSERT INTO organizer_remote(host,id,section) VALUES(?,?,?)
        ON CONFLICT(host,id) DO UPDATE SET section=excluded.section`).run(host, id, section);
      else db.prepare('DELETE FROM organizer_remote WHERE host=? AND id=?').run(host, id);
      continue;
    }
    const session = getSession(id);
    validate(session, '所选会话已变更，请刷新后重试。');
    if (action === 'move') {
      db.prepare('UPDATE sessions SET sidebar_section=? WHERE id=?').run(section || null, id);
      continue;
    }
    if (action === 'include' || action === 'exempt') {
      db.prepare(`INSERT INTO session_organization(id,exempt) VALUES(?,?)
        ON CONFLICT(id) DO UPDATE SET exempt=excluded.exempt`).run(id, Number(action === 'exempt'));
      continue;
    }
    if (action === 'restore') {
      validate(session.archived_at && !sessionMoving(id) && !nativeDeletionInProgress(id));
      setSessionArchived(id, false);
      if (session.orchestration === 'research') restored.push(id);
      continue;
    }
    validate(!session.archived_at && !systemIds.has(id), '系统会话或已归档会话不支持此操作。');
    if (action === 'wake') { mark(id, null, now, null); continue; }
    validate(!busy(id) && !session.paused_message_id && !attention.has(id), '所选会话中有进行中或待处理的任务。');
    if (action === 'archive') {
      validate(!tasks.has(id), '请先移除关联的定时任务。');
      setSessionArchived(id, true);
    } else mark(id, action === 'later' ? 'later' : 'done', now, 'manual', input.due);
  }
  return restored;
}

type Candidate = {
  id: string; updated_at: string; archived_at: string | null; pinned: number; paused_message_id: string | null;
  stage: string | null; since: number | null; resumed: number | null; exempt: number;
};

export function registerSessionOrganizer(app: Express, fleet: FleetTransport) {
  init();
  const windows = new Map<string, { until: number; ids: string[] }>();
  let revision = randomUUID();
  let scanning = false;
  let activeProtection: Set<string> | undefined;
  let stopped = false;

  function status(previous?: unknown): OrganizerStatus {
    const items = db.prepare(`SELECT id,stage,due,reason,exempt FROM session_organization
      WHERE exempt=1 OR stage IS NOT NULL`).all().map(row => ({ ...row, exempt: !!row.exempt })) as OrganizerItem[];
    const remote = db.prepare('SELECT * FROM organizer_remote').all() as OrganizerStatus['remote'];
    // Reconcile sidebar fields only. Re-fetching the entire chat list would clear the open transcript.
    const changes = revision === previous ? [] : db.prepare(`SELECT id, sidebar_section AS sidebarSection,
      archived_at AS archivedAt, cwd, project_id AS projectId FROM sessions`).all() as LocalChange[];
    return { items, remote, rules: rules(), changes, revision };
  }

  function protectedIds(now: number, attention: Set<string>) {
    const ids = new Set([...systemIds, ...attention, ...scheduled()]);
    if (db.prepare("SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='guest_sessions'").get())
      for (const row of db.prepare('SELECT session_id FROM guest_sessions').all()) ids.add(String(row.session_id));
    for (const [key, window] of windows) {
      if (window.until <= now) windows.delete(key);
      else for (const id of window.ids) ids.add(id);
    }
    for (const row of db.prepare('SELECT DISTINCT session_id FROM project_task_runs WHERE session_id IS NOT NULL').all())
      ids.add(String(row.session_id));
    return ids;
  }

  async function scan(preview = false, options = rules(), now = Date.now()): Promise<OrganizerReport> {
    validate(!scanning && !stopped, '正在整理，请稍后再试。');
    scanning = true;
    const report = { idle: 0, pr: 0, archive: 0, protected: 0, worktrees: { eligible: 0, cleaned: 0, kept: 0 } };
    try {
      const attention = pending();
      const protectedSet = protectedIds(now, attention);
      activeProtection = protectedSet;
      withTransaction(() => {
        if (!preview) wakeDue(now, attention);
        const prs = pullRequests();
        const rows = db.prepare(`SELECT s.id,s.updated_at,s.archived_at,s.pinned,s.paused_message_id,
          o.stage,o.since,o.resumed,o.exempt FROM sessions s LEFT JOIN session_organization o ON s.id=o.id`).all() as Candidate[];
        for (const row of rows) {
          const { id } = row;
          const pr = prs.get(id);
          const age = now - Math.max(Date.parse(row.updated_at), row.resumed ?? 0);
          if (row.pinned || row.exempt || row.paused_message_id || protectedSet.has(id) || busy(id) ||
              !Number.isFinite(age) || age < 0 || pr?.open || row.stage === 'later') {
            protectedSet.add(id);
            report.protected++;
            continue;
          }
          if (row.archived_at) continue;
          if (row.stage === 'done') {
            if (options.archiveDays && row.since && Math.min(age, now - row.since) >= options.archiveDays * day) {
              report.archive++;
              if (!preview) setSessionArchived(id, true);
            }
            continue;
          }
          // A consumed PR event must not put a newly re-opened conversation back to sleep.
          const finish = pr?.pending && (options.pr === 'closed' ||
            (options.pr === 'merged' && !pr.closed));
          if (finish) {
            report.pr++;
            if (!preview) mark(id, 'done', now, pr.closed ? 'closed' : 'merged');
          } else if (options.idleDays && age >= options.idleDays * day && !(pr && options.keepPr)) {
            report.idle++;
            if (!preview) mark(id, 'done', now, 'idle');
          }
        }
      });
      if (!preview && report.archive) revision = randomUUID();
      if (options.cleanupDays) {
        report.worktrees = await tidyArchivedWorktrees(options.cleanupDays, preview, protectedSet);
        if (!preview && report.worktrees.cleaned) revision = randomUUID();
      }
      return report;
    } finally { activeProtection = undefined; scanning = false; }
  }

  function fail(res: import('express').Response, error: unknown) {
    res.status(error instanceof InputError ? 409 : 503).json({
      error: error instanceof InputError ? error.message : '整理暂时不可用，请检查本机配置和存储。',
    });
  }
  app.use(base, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.post(base + '/sync', (req, res) => {
    try {
      const { client, ids, previous } = req.body ?? {};
      validate(typeof client === 'string' && /^[a-z0-9-]{8,64}$/i.test(client) && Array.isArray(ids) &&
        ids.length <= 1000 && ids.every(id => typeof id === 'string' && id.length <= 160));
      const now = Date.now();
      for (const [key, value] of windows) if (value.until <= now) windows.delete(key);
      validate(windows.size < 200 || windows.has(client));
      windows.set(client, { until: now + 90_000, ids });
      // A window may open a workspace while Git is checking its files.
      if (activeProtection) for (const id of ids) activeProtection.add(id);
      if (db.prepare('SELECT 1 FROM session_organization WHERE stage IS NOT NULL LIMIT 1').get()) wakeDue(now, pending());
      res.json(status(previous));
    } catch (error) { fail(res, error); }
  });
  app.post(base + '/action', (req, res) => {
    try {
      validate(!scanning, '正在整理，请稍后再试。');
      const restored = withTransaction(() => updateSelection(req.body, fleet, Date.now()));
      for (const id of restored ?? []) resumeArchivedResearch(id);
      revision = randomUUID();
      res.json(status());
    } catch (error) { fail(res, error); }
  });
  app.get(base + '/rules', (_req, res) => {
    try { res.json(rules()); } catch (error) { fail(res, error); }
  });
  app.put(base + '/rules', (req, res) => {
    try {
      validate(!scanning, '正在整理，请稍后再试。');
      const value = parseRules(req.body);
      withTransaction(() => {
        db.prepare('INSERT OR REPLACE INTO organizer_rules(id,value) VALUES(1,?)').run(JSON.stringify(value));
        if (value.pr === 'off') db.exec(`DELETE FROM organizer_pr_events
          WHERE watch_id NOT IN (SELECT id FROM pull_request_watches)`);
      });
      res.json(value);
    } catch (error) { fail(res, error); }
  });
  app.post(base + '/preview', async (req, res) => {
    try { res.json(await scan(true, parseRules(req.body))); } catch (error) { fail(res, error); }
  });
  app.post(base + '/run', async (_req, res) => {
    try { res.json(await scan()); } catch (error) { fail(res, error); }
  });
  return {
    scan,
    start() {
      const tick = () => {
        if (stopped || scanning) return;
        void (async () => {
          const config = rules();
          if (config.idleDays || config.archiveDays || config.pr !== 'off' || config.cleanupDays) await scan(false, config);
        })().catch(() => console.warn('[Organizer] 本次自动整理未完成，将在下个周期重试。'));
      };
      // Let windows announce open sessions, terminals and drafts before the first pass.
      const initial = setTimeout(tick, 60_000).unref();
      const timer = setInterval(tick, 15 * 60_000).unref();
      return () => { stopped = true; clearTimeout(initial); clearInterval(timer); };
    },
  };
}


