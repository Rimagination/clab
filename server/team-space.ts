import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import db, { getSession } from './db.js';
import { localManagement } from './local-access.js';
import { redactOrFail } from './kb/redact.js';
import {
  managesProject, managesRole, managesSpace, mayLead, mayWork, SPACE_ROLES,
  type SpaceAction, type SpaceAudit, type SpaceData, type SpacePerson, type SpaceRole, type TeamSpaceView,
} from '../shared/team-space.js';

const day = 86400000;
const ownerId = 'owner';
const localPath = '/api/team-spaces/:sessionId';
const memberPath = '/api/team-space/:id';
const secret = () => randomBytes(32).toString('base64url');
const digest = (token: string) => createHash('sha256').update(token).digest();
type Grant = {
  space: string; epoch: number; origin: string; expires: number; hash: Buffer;
  kind: 'invite' | 'browser'; inviter?: string;
};
type RecordRow = { id: string; session_id: string; data: string; epoch: number };
type Current = { space: SpaceData; epoch: number };
type Input = Record<string, unknown>;
class Refused extends Error { constructor(readonly status: number) { super(); } }
function requireThat(condition: unknown, status = 400): asserts condition {
  if (!condition) throw new Refused(status);
}
function field(value: unknown, max: number) {
  requireThat(typeof value === 'string' && !!value.trim() && value.length <= max &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value));
  // Only explicit, plain text input is shared. Reject detected credentials instead
  // of silently modifying the deliverable that will be reviewed.
  try {
    requireThat(!redactOrFail(value).redactedCount &&
      !/(?:密码|令牌|密钥|authorization|cookie|token|password|secret|api[-_ ]?key)\s*[:=]\s*\S|#invite=/i.test(value));
  } catch { throw new Refused(400); }
  return value.trim();
}
function label(value: unknown, max = 100) {
  const result = field(value, max);
  requireThat(!/[\r\n]/.test(result));
  return result;
}
function role(value: unknown): SpaceRole {
  requireThat(SPACE_ROLES.includes(value as SpaceRole));
  return value as SpaceRole;
}
function person(space: SpaceData, id: unknown) {
  const member = space.people.find(p => p.id === id && !p.revoked);
  requireThat(member, 404);
  return member;
}
function protect(handler: (req: Request, res: Response) => void) {
  return (req: Request, res: Response) => {
    try { handler(req, res); } catch (error) {
      // Do not expose SQL, paths or untrusted request details on the member listener.
      res.sendStatus(error instanceof Refused ? error.status : 500);
    }
  };
}

/** Group metadata is a local association only. Member routes never load messages,
 * files, model configuration, device credentials or direct chat capabilities. */
export function registerTeamSpaceRoutes(app: Express) {
  db.exec('CREATE TABLE IF NOT EXISTS team_spaces(id TEXT PRIMARY KEY, session_id TEXT UNIQUE NOT NULL ' +
    'REFERENCES sessions(id) ON DELETE CASCADE, epoch INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS team_space_audit(space_id TEXT NOT NULL REFERENCES team_spaces(id) ON DELETE CASCADE,' +
    'version INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY(space_id, version));' +
    'CREATE TRIGGER IF NOT EXISTS team_space_archive AFTER UPDATE OF archived_at ON sessions ' +
    'WHEN NEW.archived_at IS NOT NULL BEGIN UPDATE team_spaces SET epoch=epoch+1 WHERE session_id=NEW.id; END;');

  // The database retains membership and decisions, never invitation or browser credentials.
  const grants = new Map<string, Grant>();
  let origin: () => string | undefined = () => undefined;
  const group = (id: string) => {
    const session = getSession(id);
    requireThat(session?.kind === 'group' && !session.archived_at, 404);
  };
  function load(key: 'id' | 'session_id', id: string): Current | null {
    const row = db.prepare('SELECT * FROM team_spaces WHERE ' + key + '=?').get(id) as RecordRow | undefined;
    if (!row) return null;
    group(row.session_id);
    return { space: JSON.parse(row.data), epoch: row.epoch };
  }
  function grantFor(ctx: Current, id: string) {
    const grant = grants.get(id);
    if (!grant || grant.space !== ctx.space.id) return;
    if (grant.epoch !== ctx.epoch || grant.expires <= Date.now()) {
      grants.delete(id);
      return;
    }
    if (grant.origin === origin()) return grant;
  }
  function save(ctx: Current, actor: SpacePerson, action: SpaceAction, target: string,
    changedRole?: SpaceRole, createSession?: string) {
    const { space } = ctx;
    space.version++;
    const event: SpaceAudit = { at: Date.now(), actor: actor.id, action, target, role: changedRole };
    if (action === 'project' || action === 'lead') event.assignee = space.projects.find(p => p.id === target)?.lead;
    if (action === 'task' || action === 'assign') event.assignee = space.tasks.find(t => t.id === target)?.assignee;
    if (action === 'submit' || action === 'accept' || action === 'return') {
      event.delivery = space.deliveries.filter(item => item.task === target).at(-1)?.id;
    }
    db.exec('SAVEPOINT space_update');
    try {
      const data = JSON.stringify(space);
      if (createSession) {
        db.prepare('INSERT INTO team_spaces(id,session_id,data) VALUES(?,?,?)').run(space.id, createSession, data);
      } else {
        requireThat(db.prepare('UPDATE team_spaces SET data=? WHERE id=? AND epoch=?').run(data, space.id, ctx.epoch).changes, 409);
      }
      db.prepare('INSERT INTO team_space_audit(space_id,version,entry) VALUES(?,?,?)').run(space.id, space.version, JSON.stringify(event));
      db.exec('RELEASE space_update');
    } catch (error) {
      db.exec('ROLLBACK TO space_update; RELEASE space_update');
      throw error;
    }
  }
  function project(ctx: Current, me: SpacePerson): TeamSpaceView {
    const { space } = ctx;
    const manager = managesSpace(me);
    const people = space.people.map(p => ({
      ...p, access: !manager || p.revoked || p.id === ownerId ? undefined :
        grantFor(ctx, p.id)?.kind === 'invite' ? 'invited' as const :
          grantFor(ctx, p.id)?.kind === 'browser' ? 'connected' as const : 'inactive' as const,
    }));
    const mine = new Set(space.projects.filter(p => managesProject(me, p)).map(p => p.id));
    const visible = new Set(space.tasks.filter(t => mine.has(t.project) ||
      (mayWork(me) && t.assignee === me.id)).map(t => t.id));
    const deliveries = space.deliveries.filter(d => visible.has(d.task) || d.review?.accepted);
    const audit = manager ? db.prepare('SELECT entry FROM team_space_audit WHERE space_id=? ORDER BY version DESC LIMIT 100')
      .all(space.id).map(row => JSON.parse(String(row.entry))) : [];
    return { ...space, people: people.filter(p => manager || p.joined), me: me.id, deliveries,
      canInvite: manager && !!origin(), audit };
  }

  function change(ctx: Current, me: SpacePerson, input: Input): string | undefined {
    const { space } = ctx;
    requireThat(input?.version === space.version, 409);
    const manager = managesSpace(me);
    switch (input.action) {
      case 'invite':
      case 'reinvite': {
        requireThat(manager, 403);
        const base = origin();
        requireThat(base, 409);
        let target: SpacePerson;
        if (input.action === 'invite') {
          const next = role(input.role);
          requireThat(managesRole(me, next), 403);
          const name = label(input.name, 32);
          requireThat(space.people.length < 100 && !space.people.some(p => !p.revoked && p.name === name), 409);
          target = { id: randomUUID(), name, role: next, joined: false, revoked: false };
          space.people.push(target);
        } else {
          target = person(space, input.person);
          requireThat(managesRole(me, target.role), 403);
        }
        const token = secret();
        save(ctx, me, input.action, target.id, target.role);
        grants.set(target.id, { space: space.id, epoch: ctx.epoch, origin: base, expires: Date.now() + day,
          kind: 'invite', inviter: me.id, hash: digest(token) });
        return base + '/team/' + space.id + '#invite=' + token;
      }
      case 'role':
      case 'revoke': {
        requireThat(manager, 403);
        const target = person(space, input.person);
        requireThat(managesRole(me, target.role), 403);
        if (input.action === 'role') {
          const next = role(input.role);
          requireThat(managesRole(me, next), 403);
          requireThat(target.role !== next && target.joined, 409);
          target.role = next;
        } else target.revoked = true;
        save(ctx, me, input.action, target.id, target.role);
        if (target.revoked || grants.get(target.id)?.kind === 'invite') grants.delete(target.id);
        for (const [id, grant] of grants) if (grant.inviter === target.id) grants.delete(id);
        return;
      }
      case 'project':
      case 'lead': {
        requireThat(manager, 403);
        const lead = person(space, input.lead);
        requireThat(mayLead(lead));
        if (input.action === 'project') {
          requireThat(space.projects.length < 40, 409);
          const entry = { id: randomUUID(), title: label(input.title), lead: lead.id };
          space.projects.push(entry);
          save(ctx, me, 'project', entry.id);
        } else {
          const entry = space.projects.find(p => p.id === input.project);
          requireThat(entry, 404);
          entry.lead = lead.id;
          save(ctx, me, 'lead', entry.id);
        }
        return;
      }
      case 'task': {
        const entry = space.projects.find(p => p.id === input.project);
        requireThat(entry, 404);
        requireThat(managesProject(me, entry), 403);
        const assignee = person(space, input.assignee);
        requireThat(mayWork(assignee));
        requireThat(space.tasks.length < 300, 409);
        const id = randomUUID();
        space.tasks.push({ id, project: entry.id, title: label(input.title), acceptance: field(input.acceptance, 700),
          status: 'todo', assignee: assignee.id });
        save(ctx, me, 'task', id);
        return;
      }
      case 'assign':
      case 'start':
      case 'submit':
      case 'accept':
      case 'return': {
        const task = space.tasks.find(t => t.id === input.task);
        requireThat(task, 404);
        const entry = space.projects.find(p => p.id === task.project)!;
        const manage = managesProject(me, entry);
        if (input.action === 'assign') {
          requireThat(manage, 403);
          requireThat(task.status !== 'accepted' && task.status !== 'submitted', 409);
          const assigned = person(space, input.assignee);
          requireThat(mayWork(assigned));
          task.assignee = assigned.id;
          task.status = 'todo';
        } else if (input.action === 'start' || input.action === 'submit') {
          requireThat(mayWork(me) && task.assignee === me.id, 403);
          requireThat(task.status !== 'submitted' && task.status !== 'accepted', 409);
          if (input.action === 'start') task.status = 'working';
          else {
            requireThat(space.deliveries.length < 600, 409);
            space.deliveries.push({ id: randomUUID(), task: task.id, author: me.id, at: Date.now(), text: field(input.text, 4000) });
            task.status = 'submitted';
          }
        } else {
          requireThat(manage, 403);
          const delivery = space.deliveries.find(d => d.id === input.delivery && d.task === task.id);
          requireThat(delivery && !delivery.review && task.status === 'submitted', 409);
          requireThat(delivery.author !== me.id, 403);
          const accepted = input.action === 'accept';
          delivery.review = { reviewer: me.id, at: Date.now(), accepted, note: field(input.note, 700) };
          task.status = accepted ? 'accepted' : 'changes';
        }
        save(ctx, me, input.action, task.id);
        return;
      }
      default: throw new Refused(400);
    }
  }

  app.use(localPath, localManagement);
  app.get(localPath, protect((req, res) => {
    group(req.params.sessionId);
    const ctx = load('session_id', req.params.sessionId);
    res.json({ view: ctx ? project(ctx, person(ctx.space, ownerId)) : null });
  }));
  app.post(localPath, protect((req, res) => {
    const id = req.params.sessionId;
    group(id);
    let ctx = load('session_id', id);
    let inviteUrl: string | undefined;
    if (!ctx) {
      requireThat(req.body?.action === 'create', 409);
      const owner: SpacePerson = { id: ownerId, name: label(req.body.name, 32), role: 'owner', joined: true, revoked: false };
      ctx = { epoch: 0, space: { id: randomUUID(), title: label(req.body.title), people: [owner],
        projects: [], tasks: [], deliveries: [], version: 0 } };
      save(ctx, owner, 'create', ownerId, 'owner', id);
    } else inviteUrl = change(ctx, person(ctx.space, ownerId), req.body);
    res.json({ view: project(ctx, person(ctx.space, ownerId)), inviteUrl });
  }));

  function mount(remote: Express, render: (res: Response) => void, getOrigin: typeof origin) {
    origin = getOrigin;
    const path = (id: string) => '/api/team-space/' + id;
    const secure = () => !!origin()?.startsWith('https:');
    const cookie = (id: string) => (secure() ? '__Secure-' : '') + 'clab_team_' + id;
    const options = (id: string) => ({ path: path(id), httpOnly: true, secure: secure(), sameSite: 'strict' as const });
    function authenticate(req: Request, joining = false) {
      const { id } = req.params;
      const ctx = load('id', id);
      const base = origin();
      requireThat(ctx && base, 410);
      const key = cookie(id) + '=';
      const token = joining ? req.body?.invite :
        req.headers.cookie?.split(';').map(x => x.trim()).find(x => x.startsWith(key))?.slice(key.length);
      requireThat(typeof token === 'string' && /^[\w-]{43}$/.test(token), 401);
      const hash = digest(token);
      const me = ctx.space.people.find(p => {
        const grant = grantFor(ctx, p.id);
        return p.role !== 'owner' && !p.revoked && grant?.kind === (joining ? 'invite' : 'browser') &&
          timingSafeEqual(hash, grant.hash);
      });
      requireThat(me && (joining || me.joined), 401);
      return { ctx, me, base };
    }
    remote.get(/^\/team\/[a-f0-9-]{36}$/, (_req, res) => { res.set('Cache-Control', 'no-store'); render(res); });
    remote.use('/api/team-space', (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (!origin() || (req.method !== 'GET' && req.get('origin') !== origin()) ||
          ['cross-site', 'same-site'].includes(req.get('sec-fetch-site') ?? '')) return res.sendStatus(403);
      next();
    }, express.json({ limit: '28kb', inflate: false }));
    remote.post(memberPath + '/join', protect((req, res) => {
      const { ctx, me, base } = authenticate(req, true);
      const token = secret();
      me.joined = true;
      save(ctx, me, 'join', me.id);
      grants.set(me.id, { space: ctx.space.id, epoch: ctx.epoch, origin: base, hash: digest(token),
        kind: 'browser', expires: Date.now() + day });
      res.cookie(cookie(ctx.space.id), token, { ...options(ctx.space.id), maxAge: day });
      res.json({ view: project(ctx, me) });
    }));
    remote.get(memberPath, protect((req, res) => {
      const { ctx, me } = authenticate(req);
      res.json({ view: project(ctx, me) });
    }));
    remote.post(memberPath + '/leave', protect((req, res) => {
      const { ctx, me } = authenticate(req);
      save(ctx, me, 'leave', me.id);
      grants.delete(me.id);
      res.clearCookie(cookie(ctx.space.id), options(ctx.space.id));
      res.json({ view: null });
    }));
    remote.post(memberPath, protect((req, res) => {
      const { ctx, me } = authenticate(req);
      const inviteUrl = change(ctx, me, req.body);
      res.json({ view: project(ctx, me), inviteUrl });
    }));
    remote.use('/api/team-space', (_req, res) => res.sendStatus(404));
  }
  return { mount, reset: () => grants.clear() };
}
