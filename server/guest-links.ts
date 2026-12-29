import express, { type Express, type Response, type Request } from 'express';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { validate as uuid } from 'uuid';
import type { GuestView, GuestShare, GuestUpload } from '../shared/guest.js';
import { CHAT_ATTACHMENT_IMAGE_DIRECTORY, CHAT_ATTACHMENT_SEPARATOR, splitChatAttachments } from '../shared/pasted-image.js';
import { guestEligible } from '../shared/guest.js';
import db, { getSession, getMessage, type DbSession } from './db.js';
import { dataDirPath } from './paths.js';
import { localManagement } from './local-access.js';
import { safeTransferText } from './transfer-workspace.js';
import { isSessionWorkActive } from './run-hub.js';
import { imageMatchesExtension } from './routes/pasted-image.js';
import { sessionMoving } from './workspace-activity.js';
import { sessionKey } from './remote-boundary.js';

const manage = '/api/remote-access/guests';
const path = '/api/guest/:id';
const limit = 10 * 1024 * 1024;
const hash = (text: string) => createHash('sha256').update(text).digest();
const secret = () => randomBytes(32).toString('base64url');
const validSecret = (value: unknown, expected?: Buffer) => typeof value === 'string' &&
  /^[\w-]{43}$/.test(value) && !!expected && timingSafeEqual(hash(value), expected);
const missing = (res: Response) => res.status(410).json({ error: '分享已结束或链接已被使用。' });
const blocked = (res: Response) => res.status(409).json({ error: '会话忙碌或状态已变化，请刷新后再试。' });
const unsafe = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const mime = new Map([['png','image/png'],['jpg','image/jpeg'],['gif','image/gif'],['webp','image/webp']]);
type File = { name: string; type: string; bytes: Buffer; extension: string };
type Proposal = { id: string; clientId: string; text: string; at: number; files: File[]; names: string[];
  status: 'pending' | 'sent' | 'dismissed'; sending?: boolean };
type Share = Omit<GuestShare, 'pending'> & { invite?: Buffer; cookie?: Buffer; from: number; requests: Proposal[];
  context: string; timer: ReturnType<typeof setTimeout> };

export function parseFiles(items: GuestUpload[]): File[] | undefined {
  if (!Array.isArray(items) || items.length > 4) return;
  let size = 0, textSize = 0;
  const files: File[] = [];
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || !/^[\p{L}\p{N}._ ()-]{1,96}$/u.test(item.name) ||
        typeof item.data !== 'string' || !item.data.length || !item.name.includes('.')) return;
    const bytes = Buffer.from(item.data, 'base64');
    if ((size += bytes.length) > limit || bytes.toString('base64') !== item.data) return;
    const extension = item.name.split('.').at(-1)!.toLowerCase().replace(/^jpeg$/, 'jpg');
    const type = mime.get(extension);
    if (type) {
      if (!imageMatchesExtension(bytes, extension)) return;
    } else {
      if (!['txt','md','csv','log','json'].includes(extension) || (textSize += bytes.length) > 65536) return;
      const text = bytes.toString('utf8');
      if (unsafe.test(text) || !Buffer.from(text).equals(bytes) || text.includes(CHAT_ATTACHMENT_SEPARATOR)) return;
    }
    files.push({ name: item.name, type: type ?? 'text/plain', bytes, extension });
  }
  return files;
}

// Only approved images are staged. Never interpret a visitor's name as a path.
export function materialize(proposal: Pick<Proposal, 'text' | 'files'>, created: string[], source = '访客') {
  const dir = join(dataDirPath, CHAT_ATTACHMENT_IMAGE_DIRECTORY);
  let text = proposal.text;
  for (const file of proposal.files) {
    if (file.type === 'text/plain') text += '\n\n[' + source + '文本附件 ' + file.name + ']\n' + file.bytes.toString();
    else {
      mkdirSync(dir, { recursive: true });
      const target = join(dir, randomBytes(16).toString('hex') + '.' + file.extension);
      writeFileSync(target, file.bytes, { flag: 'wx', mode: 0o600 });
      created.push(target);
    }
  }
  return text + (created.length ? CHAT_ATTACHMENT_SEPARATOR + created.map(file => '- ' + file).join('\n') : '');
}

function context(s: DbSession) {
  return JSON.stringify([s.created_at, s.kind, s.agent_id, s.agent_ids, s.cwd, s.orchestration, s.permission_mode || 'default']);
}
function shareable(s?: DbSession): s is DbSession {
  return !!s && !s.archived_at && guestEligible(s.id, s.scenario_id, s.orchestration);
}
function project(share: Share, session: DbSession): GuestView {
  const clean = (text: string) => safeTransferText(text).text
    .replace(/#(?:invite|pair)=\S+/gi, '[链接已隐藏]')
    .replace(/(?:[A-Za-z]:[\\/]|\/(?:home|Users|root|private|var|mnt|tmp)\/)[^\s"<>]+/g, '[路径已隐藏]');
  const rows = db.prepare("SELECT rowid AS seq,role,substr(content,1,16001) AS content,created_at FROM messages " +
    "WHERE session_id=? AND rowid>? AND role IN ('user','assistant') ORDER BY rowid DESC LIMIT 100")
    .all(session.id, share.from);
  const messages: GuestView['messages'] = [];
  let remaining = 128_000;
  for (const row of rows) {
    if (remaining <= 0) break;
    const raw = String(row.content);
    const body = raw.length > 16000 ? '' : splitChatAttachments(raw)?.text ?? raw;
    const text = clean(body).slice(0, remaining) || '[附件或内容已省略]';
    remaining -= text.length;
    messages.push({ id: String(row.seq), role: row.role === 'user' ? 'user' : 'assistant', text, at: String(row.created_at) });
  }
  return { title: clean(session.title).slice(0, 160) || '共享会话', expiresAt: share.expiresAt,
    running: isSessionWorkActive(session.id), messages: messages.reverse(), allowRequests: share.allowRequests,
    requests: share.requests.map(({ id, text, at, status, names }) => ({ id, text, at, status, files: names })) };
}

export function registerGuestLinks(app: Express, origin: () => string | undefined) {
  const shares = new Map<string, Share>();
  // TEMP triggers invalidate even if a session is archived and immediately restored
  // between two polls. Neither the invitation nor pending content survives restart.
  db.exec("CREATE TEMP TABLE IF NOT EXISTS guest_sessions(id TEXT PRIMARY KEY, session_id TEXT UNIQUE);" +
    "CREATE TEMP TRIGGER IF NOT EXISTS guest_archive AFTER UPDATE OF archived_at ON sessions WHEN NEW.archived_at IS NOT NULL " +
    "BEGIN DELETE FROM guest_sessions WHERE session_id=NEW.id; END;" +
    "CREATE TEMP TRIGGER IF NOT EXISTS guest_delete AFTER DELETE ON sessions BEGIN DELETE FROM guest_sessions WHERE session_id=OLD.id; END;");
  function revoke(share: Share) {
    clearTimeout(share.timer);
    shares.delete(share.id);
    share.requests.length = 0;
    db.prepare('DELETE FROM guest_sessions WHERE id=?').run(share.id);
  }
  function find(id: string) {
    const share = shares.get(id);
    if (!share) return;
    const s = getSession(share.sessionId);
    if (share.expiresAt <= Date.now() || !shareable(s) || context(s) !== share.context ||
        !db.prepare('SELECT 1 FROM guest_sessions WHERE id=?').get(id)) {
      revoke(share);
      return;
    }
    return share;
  }
  const summary = (s: Share): GuestShare => ({ id: s.id, name: s.name, sessionId: s.sessionId, history: s.history,
    expiresAt: s.expiresAt, allowRequests: s.allowRequests, latestRequest: s.requests.at(-1)?.id,
    pending: s.requests.filter(r => r.status === 'pending').length });
  const reset = () => { for (const share of shares.values()) revoke(share); };
  app.use(manage, localManagement);
  app.get(manage, (_req, res) => res.json({ origin: origin(), shares: [...shares.values()].filter(s => find(s.id)).map(summary) }));
  app.post(manage, (req, res) => {
    const { sessionId, minutes, history, allowRequests, replace } = req.body ?? {};
    const base = origin();
    const session = typeof sessionId === 'string' && sessionKey.test(sessionId) ? getSession(sessionId) : undefined;
    if (!base || !shareable(session) || ![15, 60, 1440].includes(minutes) ||
        typeof history !== 'boolean' || typeof allowRequests !== 'boolean' || sessionMoving(sessionId)) return blocked(res);
    if (allowRequests && !['default','plan'].includes(session.permission_mode || 'default'))
      return res.status(409).json({ error: '请先将会话权限切回「默认模式」或「只读」，或改为只读分享。' });
    const existing = [...shares.values()].find(s => s.sessionId === sessionId && find(s.id));
    if (existing?.id !== replace || (!existing && shares.size >= 20)) return blocked(res);
    if (existing) revoke(existing);
    const id = randomUUID(), code = secret(), lifetime = minutes * 60_000;
    const from = history ? 0 : Number(db.prepare('SELECT coalesce(max(rowid),0) n FROM messages WHERE session_id=?').get(sessionId)?.n);
    const share: Share = { id, sessionId, expiresAt: Date.now() + lifetime, invite: hash(code), history, from,
      context: context(session), allowRequests, requests: [], timer: setTimeout(() => revoke(share), lifetime).unref() };
    db.prepare('INSERT INTO guest_sessions VALUES(?,?)').run(id, sessionId);
    shares.set(id, share);
    res.json({ share: summary(share), url: base + '/guest/' + id + '#invite=' + code });
  });
  app.delete(manage + '/:id', (req, res) => {
    const share = find(req.params.id);
    if (share) revoke(share);
    res.json({ ok: true });
  });
  app.get(manage + '/:id', (req, res) => {
    const share = find(req.params.id);
    if (!share) return missing(res);
    const requests = share.requests.filter(r => r.status === 'pending').map(r => ({
      id: r.id, text: r.text, at: r.at, sending: !!r.sending, files: r.files.map(f => ({
        name: f.name, bytes: f.bytes.length, type: f.type, data: f.bytes.toString('base64') })),
    }));
    res.json({ share: summary(share), requests });
  });
  // A desktop-only POST enters the ordinary chat handler in this same request.
  // Never let a visitor choose a tool policy, target, agent, directory or message id.
  app.post(manage + '/:id/:request/:decision', (req, res, next) => {
    const share = find(req.params.id);
    const proposal = share?.requests.find(r => r.id === req.params.request);
    if (!share || !proposal || proposal.sending || proposal.status !== 'pending') return blocked(res);
    if (req.params.decision === 'dismiss') {
      proposal.status = 'dismissed';
      proposal.files = [];
      return res.json({ ok: true });
    }
    const s = getSession(share.sessionId)!;
    if (req.params.decision !== 'send' || !share.allowRequests || !origin() || s.paused_message_id ||
        sessionMoving(s.id) || isSessionWorkActive(s.id) || !['default','plan'].includes(s.permission_mode || 'default')) return blocked(res);
    const files: string[] = [];
    const cleanup = () => {
      for (const file of files) try { unlinkSync(file); } catch { /* only this attempt's private copy */ }
    };
    try {
      const agentIds = s.kind === 'group' ? JSON.parse(s.agent_ids ?? '[]') : undefined;
      const message = materialize(proposal, files);
      req.body = { sessionId: s.id, message, clientMessageId: proposal.id, requireExistingSession: true,
        agentId: s.agent_id, agentIds, orchestration: s.orchestration, model: s.model, cwd: s.cwd,
        systemPrompt: s.system_prompt, scenarioId: s.scenario_id, permissionMode: s.permission_mode || 'default' };
    } catch { cleanup(); return blocked(res); }
    proposal.sending = true;
    res.once('close', () => {
      proposal.sending = false;
      const saved = getMessage(proposal.id);
      if (saved?.session_id === s.id) { proposal.status = 'sent'; proposal.files = []; }
      else cleanup();
    });
    req.url = s.kind === 'group' ? '/api/group-chat' : '/api/chat';
    next();
  });

  function mount(remote: Express, render: (res: Response) => void) {
    const cookie = (id: string) => (origin()?.startsWith('https:') ? '__Host-' : '') + 'clab_guest_' + id;
    const auth = (req: Request) => {
      const share = origin() && find(String(req.params.id));
      if (!share || !share.cookie) return;
      const key = cookie(share.id) + '=';
      const token = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(key))?.slice(key.length);
      if (validSecret(token, share.cookie)) return share;
    };
    remote.get(/^\/guest\/[a-f0-9-]{36}$/, (_req, res) => { res.set('Cache-Control','no-store'); render(res); });
    remote.post(path + '/join', express.json({ limit: '2kb', inflate: false }), (req, res) => {
      const share = find(req.params.id);
      const { invite, name } = req.body ?? {};
      if (!origin() || !share || !validSecret(invite, share.invite)) return missing(res);
      if (typeof name !== 'string' || !name.trim() || name.length > 32 || /[\r\n]/.test(name) || unsafe.test(name)) return res.sendStatus(400);
      const token = secret();
      share.invite = undefined;
      share.name = name.trim();
      share.cookie = hash(token);
      res.cookie(cookie(share.id), token, { httpOnly: true, secure: origin()!.startsWith('https:'), sameSite: 'strict',
        path: '/', expires: new Date(share.expiresAt) });
      res.json({ ok: true });
    });
    remote.get(path, (req, res) => {
      const share = auth(req);
      if (!share) return missing(res);
      res.json(project(share, getSession(share.sessionId)!));
    });
    remote.post(path + '/leave', (req, res) => {
      const share = auth(req);
      if (!share) return missing(res);
      revoke(share);
      res.clearCookie(cookie(share.id), { path: '/', httpOnly: true, sameSite: 'strict', secure: origin()?.startsWith('https:') });
      res.json({ ok: true });
    });
    let receiving = 0;
    remote.post(path + '/request', (req, res, next) => {
      const share = auth(req);
      if (!share?.allowRequests) return res.sendStatus(403);
      if (receiving >= 3) return res.sendStatus(429);
      receiving++;
      res.once('close', () => { receiving--; });
      next();
    }, express.json({ limit: '14mb', inflate: false }), (req, res) => {
      const share = auth(req);
      if (!share?.allowRequests) return missing(res);
      const { text, id, files = [] } = req.body ?? {};
      if (typeof text !== 'string' || !text.trim() || text.length > 6000 || unsafe.test(text) ||
          text.includes(CHAT_ATTACHMENT_SEPARATOR) || typeof id !== 'string' || !uuid(id)) return res.sendStatus(400);
      if (share.requests.some(r => r.clientId === id)) return res.json({ ok: true });
      if (share.requests.length >= 60 || summary(share).pending >= 5) return res.status(429).json({ error: '待审请求过多，请等待主人处理。' });
      const uploads = parseFiles(files);
      if (!uploads) return res.status(400).json({ error: '附件格式或大小不符合要求。' });
      let bytes = uploads.reduce((n, f) => n + f.bytes.length, 0);
      for (const link of shares.values()) for (const r of link.requests) for (const f of r.files) bytes += f.bytes.length;
      if (bytes > 2 * limit) return res.status(429).json({ error: '待审附件过多，请等待主人处理。' });
      share.requests.push({ id: randomUUID(), text: text.trim(), clientId: id, status: 'pending', at: Date.now(),
        names: uploads.map(f => f.name), files: uploads });
      res.json({ ok: true });
    });
    // Never fall through from a guest operation into paired-device routes.
    remote.use('/api/guest', (_req, res) => res.sendStatus(404));
  }
  return { mount, reset };
}
