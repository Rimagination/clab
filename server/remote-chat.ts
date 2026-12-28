import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { writeConfigFile } from './config-file.js';
import { configuredNativePush, nativeNotifier, nativeTarget, type NativeProviders, type NativeTarget } from './native-push.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { isAbsolute, join } from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import { validate as isUuid } from 'uuid';
import { CLAB_TOKEN_HEADER } from '../shared/harness-protocol.js';
import { REMOTE_CHAT_LOCAL_ORIGIN, REMOTE_CHAT_PORT, type RemoteChatDevice, type RemoteChatStatus, type RemoteWorkspaceGrant } from '../shared/remote-chat.js';
import type { DbSession } from './db.js';
import type { mobileReview as reviewService } from './mobile-review.js';
import { dataDirPath } from './paths.js';
import { registerRemoteWorkspace } from './remote-workspace.js';
import { registerRemoteBrowser } from './remote-browser.js';
import { isSshAccessPort } from './ssh-hosts.js';
import { bridgePath, localAddress, projectRemoteResponse, publicDevice, sessionKey, stripRemoteHeaders, workspaceIdentity } from './remote-boundary.js';
import { localManagement } from './local-access.js';
import { runHub } from './run-hub.js';
import { connectClabRelay, relayConfig } from './remote-relay.js';
import { isLanAddress, lanCertificate, lanInterfaces, lanNetwork } from './remote-lan.js';

const PAIR_LIFETIME = 10 * 60_000;
const DEVICE_LIFETIME = 30 * 24 * 60 * 60_000;
const PREVIEW_LIFETIME = 60 * 60_000;
const DEVICE_LIMIT = 12;
const CONFIG_PATH = join(dataDirPath, 'remote-chat.json');
const SESSION_PATH = /^\/api\/sessions(?:\/[\w-]{1,120})?$/;
const TURN_USAGE_PATH = /^\/api\/sessions\/[\w-]{1,120}\/turn-records\/usage$/;
const PAGE_PATH = /^\/remote(?:\/chat\/[\w-]{1,120})?$/;
const READ_PATH = /^\/api\/(?:agents|user-profile|runs\/active|runs\/[\w-]{1,120}\/stream|(?:avatars|images|chat\/attachment-image)\/[\w.-]+|verify\/results)$/;
const WRITE_PATH = /^\/api\/(?:permission-response|runs\/[\w-]{1,120}\/stop)$/;
const HOSTED_TASK_ACTION = /^\/api\/tasks\/[\w-]{1,120}\/(?:run|runs\/[\w-]{1,120}\/accept)$/;
const HOSTED_SESSION_ACTION = /^\/api\/sessions\/([\w-]{1,120})(\/archive)?$/;
const RESEARCH_PATH = /^\/api\/research\/[\w-]{1,120}$/;
const ASSIGNMENT_PATH = /^\/api\/research\/[\w-]{1,120}\/assignments$/;
const ASSIGNMENT_DECISION_PATH = /^\/api\/research\/[\w-]{1,120}\/assignments\/[\w-]{1,120}\/(?:accept|dismiss)$/;
const RESEARCH_ACTION_PATH = /^\/api\/research\/[\w-]{1,120}\/(?:follow-up|resume|stop|task\/[\w-]{1,120}\/(?:continue|evidence|decision\/[\w-]{1,120}))$/;
const BOOK_DECISION_PATH = /^\/api\/research\/[\w-]{1,120}\/book\/[\w-]{1,120}\/decision\/[\w-]{1,120}$/;
const RESEARCH_ITEM_PATH = /^\/api\/research\/[\w-]{1,120}\/queue\/[\w-]{1,120}$/;
const TEAM_READ_PATH = /^\/api\/research\/[\w-]{1,120}\/team(?:\/batches\/[\w-]{1,120})?$/;
const TEAM_WRITE_PATH = /^\/api\/research\/[\w-]{1,120}\/team\/(?:draft|reset|batches(?:\/[\w-]{1,120}\/(?:stop|assess|learn|publish))?|versions\/(?:[1-9]\d*\/apply|rollback))$/;

type Device = RemoteChatDevice & { hash: string; workspaceIdentity?: string; reviewOnly?: boolean; push?: NativeTarget };
type Config = { enabled: boolean; origin: string; devices: Device[]; lanAddress?: string };
type HostListener = { server: Server | HttpsServer; address: string; fingerprint?: string };
const lanOrigin = (address: string, port: number) => `https://${address}:${port}`;

function originOf(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && url.origin !== REMOTE_CHAT_LOCAL_ORIGIN)) {
    throw new Error('请输入完整的 HTTPS 站点地址，或使用默认的 SSH 转发地址。');
  }
  return url.origin;
}

function loadConfig(file: string, port: number): Config {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Config;
    const origin = originOf(saved.origin);
    const lanAddress = typeof saved.lanAddress === 'string' && isLanAddress(saved.lanAddress) &&
      origin === lanOrigin(saved.lanAddress, port) ? saved.lanAddress : undefined;
    if (saved.lanAddress && !lanAddress) throw new Error('Invalid LAN binding');
    return { enabled: saved.enabled === true, origin, lanAddress, devices: saved.devices.filter(device =>
      isUuid(device.id) && typeof device.name === 'string' && Number.isSafeInteger(device.pairedAt) &&
      Number.isSafeInteger(device.expiresAt) && device.pairedAt <= Date.now() && device.expiresAt > device.pairedAt &&
      device.expiresAt <= device.pairedAt + (device.previewPort === undefined ? DEVICE_LIFETIME : PREVIEW_LIFETIME) &&
      (device.previewPort === undefined || (!device.workspace && !device.reviewOnly && Number.isInteger(device.previewPort))) &&
      /^[a-f0-9]{64}$/.test(device.hash) && device.expiresAt > Date.now()).slice(0, DEVICE_LIMIT)
      .map(device => ({ ...device, push: device.reviewOnly === true ? nativeTarget(device.push) : undefined })) };
  } catch {
    return { enabled: false, origin: REMOTE_CHAT_LOCAL_ORIGIN, devices: [] };
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function configuredRelay() {
  const { CLAB_RELAY_ORIGIN, CLAB_RELAY_TOKEN } = process.env;
  if (!CLAB_RELAY_ORIGIN && !CLAB_RELAY_TOKEN) return;
  try {
    return relayConfig(CLAB_RELAY_ORIGIN ?? '', CLAB_RELAY_TOKEN ?? '');
  } catch (error) {
    console.warn('[Clab Relay]', (error as Error).message);
  }
}

interface RemoteChatOptions {
  nativeProviders?: NativeProviders;
  teamSpaces?: ReturnType<typeof import('./team-space.js').registerTeamSpaceRoutes>;
  guestLinks?: typeof import('./guest-links.js').registerGuestLinks;
  mobileReview?: typeof reviewService;
  app: Express;
  localToken?: string;
  render: (res: Response) => void;
  webReady: () => boolean;
  getSession: (id: string) => DbSession | null | undefined;
  hasActiveRun: (id: string) => boolean;
  mainPort?: () => number | null;
  configPath?: string;
  remotePort?: number;
}

export function createRemoteChat({ app, localToken, render, webReady, getSession, hasActiveRun, mobileReview, guestLinks, teamSpaces, mainPort, configPath = CONFIG_PATH, remotePort = REMOTE_CHAT_PORT, nativeProviders = configuredNativePush() }: RemoteChatOptions) {
  let config = loadConfig(configPath, remotePort);
  const relaySettings = configuredRelay();
  const relay = relaySettings && connectClabRelay(relaySettings, remotePort);
  let listener: HostListener | undefined;
  const notifier = mobileReview && nativeNotifier(nativeProviders,
    () => config.enabled && listener?.server.listening ? config.devices : [],
    mobileReview.inbox, (id, push) => {
      if (config.devices.some(d => d.id === id && d.push === push)) {
        save({ ...config, devices: config.devices.map(d => d.id === id ? { ...d, push: undefined } : d) });
      }
    });
  let generation = 0;
  let changing = false;
  let ticket: { id: string; hash: string; expiresAt: number; workspace?: RemoteWorkspaceGrant; workspaceIdentity?: string; previewPort?: number } | undefined;
  let lastPairing: RemoteChatStatus['lastPairing'];
  const remote = express();
  const responses = new Map<string, Set<ServerResponse>>();
  const expirations = new Map<string, ReturnType<typeof setTimeout>>();
  const visible = (id: unknown) => {
    if (typeof id !== 'string' || !sessionKey.test(id)) return false;
    const session = getSession(id);
    return !!session && !session.archived_at;
  };
  const remoteSends = new WeakSet<Request>();
  const remoteTurns = new Set<string>();
  const localTurns = new Map<string, number>();
  let phone: {
    assets: string;
    request(device: RemoteChatDevice, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
    revoke(id: string): void;
  } | undefined;
  function usePhone(handler: NonNullable<typeof phone>) { phone = handler; }
  const hostedRequests = new WeakMap<IncomingMessage, RemoteChatDevice>();

  async function openHostedBridge() {
    const requests = new Map<string, RemoteChatDevice>();
    const internal = createServer((req, res) => {
      const grant = req.headers['x-clab-connect-request'];
      const device = typeof grant === 'string' ? requests.get(grant) : undefined;
      if (!device || typeof grant !== 'string' || device.expiresAt <= Date.now()) {
        res.writeHead(403).end();
        return;
      }
      requests.delete(grant);
      delete req.headers['x-clab-connect-request'];
      hostedRequests.set(req, device);
      remote(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      internal.once('error', reject);
      internal.listen(0, '127.0.0.1', resolve);
    });
    // This loopback transport should not keep the process alive after the host stops.
    internal.unref();
    const address = internal.address();
    if (!address || typeof address === 'string') throw new Error('Clab Connect bridge unavailable');
    return {
      async request(device: RemoteChatDevice, path: string, body?: object, method?: 'PATCH' | 'DELETE', signal?: AbortSignal) {
        const verb = method ?? (body ? 'POST' : 'GET');
        if (!bridgePath(path, verb)) return new Response(null, { status: 403 });
        if (device.expiresAt <= Date.now()) return new Response(null, { status: 401 });
        signal?.throwIfAborted();
        const pending = new AbortController();
        const abort = () => pending.abort();
        signal?.addEventListener('abort', abort, { once: true });
        const grant = randomBytes(32).toString('hex');
        requests.set(grant, publicDevice(device));
        try {
          return await fetch(`http://127.0.0.1:${address.port}${path}`, {
            method: verb, signal: pending.signal,
            headers: { 'x-clab-connect-request': grant, 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body),
            redirect: 'error',
          });
        } finally {
          signal?.removeEventListener('abort', abort);
          requests.delete(grant);
        }
      },
      revoke(id: string) {
        for (const [grant, device] of requests) if (device.id === id) requests.delete(grant);
        closeDeviceConnections(id, true);
      },
      close() { requests.clear(); internal.close(); internal.closeAllConnections(); },
    };
  }

  function save(next: Config) {
    try { writeConfigFile(configPath, next); }
    catch { throw new Error('无法保存远程访问设置，请检查磁盘空间和权限。'); }
    config = next;
  }

  function status(): RemoteChatStatus {
    return {
      enabled: config.enabled, running: listener?.server.listening === true, origin: config.origin,
      devices: config.devices.filter(device => device.expiresAt > Date.now()).map(device => ({
        ...publicDevice(device), workspace: device.reviewOnly ? undefined : validWorkspace(device), previewPort: device.previewPort,
      })),
      lastPairing,
      ...(relay && relaySettings ? { relay: { origin: relaySettings.origin, online: relay.online } } : {}),
      lan: { interfaces: lanInterfaces(), address: config.lanAddress, fingerprint: listener?.fingerprint },
    };
  }

  function cookieName() {
    return config.origin.startsWith('https:') ? '__Host-clab_remote' : 'clab_remote';
  }

  function cookieOptions() {
    return { secure: config.origin.startsWith('https:'), httpOnly: true, sameSite: 'strict' as const, path: '/' };
  }

  function pairedDevice(req: Request): Device | undefined {
    const key = `${cookieName()}=`;
    const token = req.headers.cookie?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith(key))?.slice(key.length);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
    const tokenHash = hash(token);
    return config.devices.find(device => device.expiresAt > Date.now() && device.hash === tokenHash);
  }

  function revoke(id: string) {
    save({ ...config, devices: config.devices.filter(device => device.id !== id) });
    closeDeviceConnections(id);
  }

  function validPreviewPort(port: unknown): port is number {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535 ||
        port === mainPort?.() || isSshAccessPort(port) ||
        [remotePort, REMOTE_CHAT_PORT, 2222, 2375, 2376, 3389, 5900, 9222, 9229].includes(port)) return false;
    try {
      return JSON.parse(readFileSync(join(dataDirPath, 'cdp.json'), 'utf8')).port !== port;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  function validWorkspace(device: Device) {
    const grant = device.workspace;
    if (!grant) return;
    const port = grant.previewPort;
    const identity = typeof grant.sessionId === 'string' && sessionKey.test(grant.sessionId) &&
      workspaceIdentity(grant, getSession(grant.sessionId));
    if (identity && (!device.workspaceIdentity || device.workspaceIdentity === identity) &&
        (port === undefined || validPreviewPort(port))) {
      // Bind existing grants to the current directory identity on their first use.
      if (!device.workspaceIdentity) {
        device.workspaceIdentity = identity;
        try { save(config); } catch { /* Still bound for this process. */ }
      }
      return { sessionId: grant.sessionId, root: grant.root, previewPort: port };
    }
    delete device.workspace;
    delete device.workspaceIdentity;
    workspaceRoutes.close(device.id);
    browserRoutes.close(device.id);
    try { save(config); } catch { console.warn('[Remote] 无法保存已失效的工作区授权'); }
  }

  function closeDeviceConnections(id: string, hosted = false) {
    const key = hosted ? 'hosted:' + id : id;
    clearTimeout(expirations.get(key));
    expirations.delete(key);
    if (!hosted) {
      phone?.revoke(id);
      workspaceRoutes.close(id);
      browserRoutes.close(id);
    }
    for (const response of responses.get(key) ?? []) response.destroy();
    responses.delete(key);
  }

  function track(device: RemoteChatDevice, res: Response, hosted: boolean) {
    const key = hosted ? 'hosted:' + device.id : device.id;
    const active = responses.get(key) ?? new Set<ServerResponse>();
    responses.set(key, active);
    active.add(res);
    const expire = () => {
      const remaining = device.expiresAt - Date.now();
      if (remaining <= 0) return closeDeviceConnections(device.id, hosted);
      expirations.set(key, setTimeout(expire, Math.min(remaining, 2_147_483_647)).unref());
    };
    if (!expirations.has(key) && Number.isFinite(device.expiresAt)) expire();
    res.once('close', () => {
      active.delete(res);
      if (active.size || responses.get(key) !== active) return;
      responses.delete(key);
      if (!device.workspace) {
        clearTimeout(expirations.get(key));
        expirations.delete(key);
      }
    });
  }

  function closeDirectConnections() {
    guests?.reset();
    teamSpaces?.reset();
    for (const key of new Set([...responses.keys(), ...expirations.keys()])) {
      if (!key.startsWith('hosted:')) closeDeviceConnections(key);
    }
    workspaceRoutes.closeAll();
    browserRoutes.closeAll();
  }

  async function prepareListener(lanAddress?: string): Promise<HostListener> {
    const current = generation;
    if (!webReady()) throw new Error('请先构建 Clab 前端，或在桌面版中启用跨电脑续聊。');
    const address = lanAddress ?? '127.0.0.1';
    const network = lanAddress ? lanInterfaces().find(entry => entry.address === lanAddress) : undefined;
    if (lanAddress && !network) throw new Error('该局域网地址当前不可用，请重新选择。');
    const tls = network && await lanCertificate(configPath, address);
    const next = tls ? createHttpsServer(tls, remote) : createServer(remote);
    if (network) {
      const subnet = lanNetwork(network);
      next.on('connection', socket => {
        if (!socket.remoteAddress || !subnet.check(socket.remoteAddress)) socket.destroy();
      });
    }
    await new Promise<void>((resolve, reject) => {
      next.once('error', reject);
      next.listen(remotePort, address, () => {
        next.removeListener('error', reject);
        resolve();
      });
    });
    if (current !== generation) {
      closeListener({ server: next, address });
      throw new Error('远程访问已关闭。');
    }
    return { server: next, address, fingerprint: tls?.fingerprint };
  }

  function closeListener(entry: HostListener | undefined) {
    entry?.server.close();
    entry?.server.closeAllConnections();
  }

  function stop() {
    notifier?.stop();
    generation++;
    relay?.stop();
    ticket = undefined;
    lastPairing = undefined;
    closeDirectConnections();
    closeListener(listener);
    listener = undefined;
  }

  function syncRelay() {
    notifier?.sync();
    if (config.enabled && !config.lanAddress && config.origin === relaySettings?.origin && listener?.server.listening) relay?.start();
    else relay?.stop();
  }

  const directOrigin = () => config.enabled && !changing && listener?.server.listening &&
    (config.origin !== relaySettings?.origin || relay?.online) ? config.origin : undefined;
  const guests = guestLinks?.(app, directOrigin);
  // 主机的桌面端仍按原方式鉴权。只协调本机与远端对同一条会话的写入。
  app.use((req, res, next) => {
    if (req.method !== 'POST' || !['/api/chat', '/api/group-chat'].includes(req.path.toLowerCase().replace(/\/$/, '')) || remoteSends.has(req)) return next();
    const id: unknown = req.body?.sessionId;
    if (typeof id !== 'string' || !id) return next();
    if (remoteTurns.has(id)) return res.status(409).json({ error: '这条会话正在另一台电脑上回复，请稍后再发。' });
    localTurns.set(id, (localTurns.get(id) ?? 0) + 1);
    res.once('close', () => {
      const count = (localTurns.get(id) ?? 1) - 1;
      if (count) localTurns.set(id, count);
      else localTurns.delete(id);
    });
    next();
  });

  // 管理接口只在原主机的正常应用里开放，远端入口不转发这些路径。
  app.use('/api/remote-access', localManagement);
  app.get('/api/remote-access', (_req, res) => res.json(status()));
  app.put('/api/remote-access', async (req, res) => {
    if (changing) return res.status(409).json({ error: '设置正在更新，请稍后再试。' });
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: '无效的设置。' });
    changing = true;
    let prepared: HostListener | undefined;
    try {
      const enabled: boolean = req.body.enabled;
      const requested: unknown = req.body?.lanAddress;
      if (enabled && requested !== undefined && (typeof requested !== 'string' || !isLanAddress(requested))) {
        return res.status(400).json({ error: '请选择原主机的局域网地址。' });
      }
      const lanAddress = !enabled || (requested === undefined && req.body.origin === undefined)
        ? config.lanAddress : requested as string | undefined;
      const origin = !enabled ? config.origin : lanAddress
        ? lanOrigin(lanAddress, remotePort) : originOf(String(req.body.origin ?? config.origin).trim());
      const changedOrigin = origin !== config.origin || lanAddress !== config.lanAddress;
      if (enabled && (!listener?.server.listening || listener.address !== (lanAddress ?? '127.0.0.1'))) {
        prepared = await prepareListener(lanAddress);
      }
      save({ enabled, origin, lanAddress, devices: changedOrigin ? [] : config.devices });
      if (prepared) {
        closeListener(listener);
        listener = prepared;
        prepared = undefined;
      }
      if (changedOrigin) {
        ticket = undefined;
        lastPairing = undefined;
        closeDirectConnections();
      }
      if (!enabled) stop();
      else syncRelay();
      res.json(status());
    } catch (error) {
      closeListener(prepared);
      res.status(400).json({ error: (error as Error).message });
    } finally {
      changing = false;
    }
  });
  app.post('/api/remote-access/pair', (req, res) => {
    if (!config.enabled || !listener?.server.listening) return res.status(409).json({ error: '请先启用跨电脑续聊。' });
    if (!config.lanAddress && config.origin === relaySettings?.origin && !relay?.online) {
      return res.status(409).json({ error: 'Clab 原主机正在连接中继，请稍后再试。' });
    }
    const id: unknown = req.body?.sessionId;
    const session = typeof id === 'string' && /^[\w-]{1,120}$/.test(id) ? getSession(id) : undefined;
    if (id && (!session || session.archived_at)) return res.status(404).json({ error: '请选择未归档的已有会话。' });
    if (req.body?.previewOnly !== undefined && typeof req.body.previewOnly !== 'boolean') return res.sendStatus(400);
    const previewPort = req.body?.previewOnly === true ? req.body.previewPort : undefined;
    if (req.body?.previewOnly === true && (id || req.body.workspace || previewPort === req.socket.localPort || !validPreviewPort(previewPort))) {
      return res.status(400).json({ error: '仅浏览器配对需要单独指定可用的开发服务端口。' });
    }
    let workspace: RemoteWorkspaceGrant | undefined;
    if (req.body?.workspace === true) {
      const root = session?.cwd;
      const port = req.body?.previewPort;
      if (port !== undefined && (port === req.socket.localPort || !validPreviewPort(port))) {
        return res.status(400).json({ error: '请填写有效的开发服务端口。' });
      }
      try {
        if (!session || !root || !isAbsolute(root) || !statSync(root).isDirectory()) throw new Error();
        workspace = { sessionId: session.id, root: realpathSync(root), previewPort: port };
      } catch {
        return res.status(400).json({ error: '请在原主机选择绑定了有效工作目录的会话。' });
      }
    }
    const value = randomBytes(24).toString('base64url');
    const identity = workspace && workspaceIdentity(workspace, session);
    if (workspace && !identity) return res.status(409).json({ error: '工作区已变更，请重新选择。' });
    ticket = { id: randomUUID(), hash: hash(value), expiresAt: Date.now() + PAIR_LIFETIME, workspace, workspaceIdentity: identity, previewPort };
    const path = session ? `/remote/chat/${session.id}` : '/remote';
    const pin = config.lanAddress && listener.fingerprint ? '&sha256=' + listener.fingerprint.replaceAll(':', '') : '';
    const scope = previewPort ? '&browser=1' : '';
    res.json({ id: ticket.id, url: `${config.origin}${path}#pair=${value}${pin}${scope}`, expiresAt: ticket.expiresAt });
  });

  app.delete('/api/remote-access/pair/:id', (req, res) => {
    if (ticket?.id === req.params.id) ticket = undefined;
    res.json({ ok: true });
  });
  app.delete('/api/remote-access/devices/:id', (req, res) => {
    revoke(req.params.id);
    res.json(status());
  });

  remote.disable('x-powered-by');
  remote.use((req, res, next) => {
    if (hostedRequests.has(req)) return next();
    if (!config.enabled) return res.sendStatus(503);
    const expected = new URL(config.origin);
    const host = req.get('host')?.toLowerCase();
    const forwarded = expected.protocol === 'https:' && !config.lanAddress && localAddress(req.socket.remoteAddress) &&
      host === new URL(REMOTE_CHAT_LOCAL_ORIGIN).host &&
      (!req.get('x-forwarded-proto') || req.get('x-forwarded-proto') === 'https') &&
      req.get('x-forwarded-host')?.toLowerCase() === expected.host;
    if (host !== expected.host && !forwarded) return res.sendStatus(421);
    if (!['GET', 'HEAD'].includes(req.method) && req.get('origin') !== expected.origin) return res.sendStatus(403);
    if (/^\/api(?:\/|$)/i.test(req.path) && ((req.get('origin') && req.get('origin') !== expected.origin) ||
        ['same-site', 'cross-site'].includes(req.get('sec-fetch-site') ?? ''))) return res.sendStatus(403);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  remote.get('/', (_req, res) => res.redirect('/remote'));
  // A direct pairing retains its HttpOnly cookie. No Connect key is minted or exchanged.
  remote.get(PAGE_PATH, (req, res) => {
    const device = pairedDevice(req);
    if (req.query.phone !== '1' || !phone || !device || device.previewPort || device.reviewOnly) return render(res);
    try {
      const html = readFileSync(join(phone.assets, 'index.html'), 'utf8')
        .replace('<html ', '<html data-direct="true" ')
        .replaceAll('href="/', 'href="/phone/').replaceAll('src="/', 'src="/phone/');
      res.set('Cache-Control', 'no-store').set('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'").type('html').send(html);
    } catch { render(res); }
  });
  remote.get(/^\/(?:phone\/(?:client\.js|style\.css|clab-logo\.svg|manifest\.webmanifest|app-icon\.png)|clab-logo\.svg)$/, (req, res) => {
    if (!phone) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').sendFile(req.path.split('/').at(-1)!, { root: phone.assets });
  });
  guests?.mount(remote, render);
  teamSpaces?.mount(remote, render, directOrigin);
  remote.get(/^\/(?:assets\/[\w.-]+|favicon(?:-16)?\.png)$/, (req, res) => app(req, res));
  remote.get('/api/remote/session', (req, res) => {
    const device = pairedDevice(req);
    res.json({ paired: !!device, phone: !!phone && !!device && !device.reviewOnly && !device.previewPort, workspace: device && !device.reviewOnly ? validWorkspace(device) : undefined, previewPort: device?.previewPort });
  });
  remote.post('/api/remote/pair', express.json({ limit: '2kb' }), (req, res) => {
    const value: unknown = req.body?.code;
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(value) || !ticket || ticket.expiresAt <= Date.now() ||
        !timingSafeEqual(Buffer.from(hash(value), 'hex'), Buffer.from(ticket.hash, 'hex'))) {
      return res.status(401).json({ error: '配对链接已失效，请在原主机生成新链接。' });
    }
    if (ticket.previewPort && (req.body?.client === 'mobile' || !validPreviewPort(ticket.previewPort))) return res.sendStatus(403);
    if (ticket.workspace && workspaceIdentity(ticket.workspace, getSession(ticket.workspace.sessionId)) !== ticket.workspaceIdentity) {
      ticket = undefined;
      return res.status(409).json({ error: '工作区已变更，请在原主机重新配对。' });
    }
    const devices = config.devices.filter(device => device.expiresAt > Date.now());
    const previous = pairedDevice(req);
    if (!previous && devices.length >= DEVICE_LIMIT) return res.status(409).json({ error: '设备已达上限，请在原主机移除旧设备。' });
    const token = randomBytes(32).toString('base64url');
    const pairedAt = Date.now();
    const name = String(req.body?.name ?? '').trim().slice(0, 50) || '远程浏览器';
    const device = { id: randomUUID(), name, pairedAt, expiresAt: pairedAt + (ticket.previewPort ? PREVIEW_LIFETIME : DEVICE_LIFETIME),
      hash: hash(token), previewPort: ticket.previewPort,
      workspace: ticket.workspace, workspaceIdentity: ticket.workspaceIdentity, reviewOnly: req.body?.client === 'mobile' };
    save({ ...config, devices: [...devices.filter(item => item.id !== previous?.id), device] });
    if (previous) closeDeviceConnections(previous.id);
    lastPairing = { id: ticket.id, deviceName: name };
    ticket = undefined;
    res.cookie(cookieName(), token, { ...cookieOptions(), expires: new Date(device.expiresAt) });
    res.json({ paired: true, phone: !!phone && !device.reviewOnly && !device.previewPort, workspace: device.reviewOnly ? undefined : device.workspace, previewPort: device.previewPort });
  });

  remote.use('/api', (req, res, next) => {
    const hosted = hostedRequests.get(req);
    const direct = hosted ? undefined : pairedDevice(req);
    const device = hosted ?? direct;
    if (!device || device.expiresAt <= Date.now()) return res.status(401).json({ error: '设备尚未配对，请重新打开配对链接。' });
    if (hosted && req.path.toLowerCase().startsWith('/remote/workspace')) return res.sendStatus(403);
    if (direct?.previewPort !== undefined && !['/remote/logout', '/remote/workspace/preview/action',
      '/remote/workspace/preview/frame', '/remote/workspace/preview/stream'].includes(req.path)) return res.sendStatus(403);
    // Native clients can review a granted task diff without receiving a
    // development shell, preview, file browser or write permissions.
    res.locals.reviewGrant = direct && validWorkspace(direct);
    res.locals.device = { ...publicDevice(device), workspace: direct?.reviewOnly ? undefined : res.locals.reviewGrant };
    if (req.path !== '/remote/logout') track(res.locals.device, res, !!hosted);
    if (res.destroyed) return;
    next();
  });
  remote.post('/api/remote/logout', (req, res) => {
    revoke((res.locals.device as Device).id);
    res.clearCookie(cookieName(), cookieOptions()).json({ paired: false });
  });

  const browserRoutes = registerRemoteBrowser(remote, id => {
    const device = config.devices.find(item => item.id === id && item.expiresAt > Date.now());
    if (!config.enabled || !device || device.reviewOnly) return;
    if (device.previewPort !== undefined) return validPreviewPort(device.previewPort) ? device.previewPort : undefined;
    return validWorkspace(device)?.previewPort;
  });
  const workspaceRoutes = registerRemoteWorkspace(remote, id => {
    const device = config.devices.find(item => item.id === id && item.expiresAt > Date.now());
    return config.enabled && !!device && !device.reviewOnly && !!validWorkspace(device);
  });
  remote.post('/api/remote/phone', express.json({ limit: '128kb' }), async (req, res) => {
    const device = config.enabled && pairedDevice(req);
    if (!phone || !device || device.id !== res.locals.device.id || device.reviewOnly || device.previewPort ||
        hostedRequests.has(req) || !req.body || typeof req.body.action !== 'string') return res.sendStatus(403);
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const result = await phone.request({ ...publicDevice(device), workspace: validWorkspace(device) }, req.body, abort.signal);
      if (!res.destroyed) res.json(result);
    } catch { if (!res.destroyed) res.status(503).json({ error: '原主机暂时无法执行，请稍后重试。' }); }
  });
  const parseBridge = express.json({ limit: '256kb' });
  const parseRemote = express.json();
  remote.use((req, res, next) => (hostedRequests.has(req) ? parseBridge : parseRemote)(req, res, next));
  remote.use('/api', (req, res, next) => {
    if (res.destroyed) return;
    const device = hostedRequests.get(req) ?? (config.enabled && pairedDevice(req));
    if (!device || device.id !== res.locals.device.id || device.expiresAt <= Date.now()) return res.sendStatus(401);
    next();
  });
  if (mobileReview) {
    remote.post('/api/remote/review/push', (req, res) => {
      const device = pairedDevice(req);
      if (hostedRequests.has(req) || !device?.reviewOnly || device.id !== res.locals.device.id) return res.sendStatus(403);
      const remove = req.body?.action === 'unsubscribe';
      const push = remove ? undefined : nativeTarget(req.body);
      if (!remove && !push) return res.sendStatus(400);
      if (push && !nativeProviders[push.platform]) return res.status(503).json({ error: '原主机未配置实时通知。' });
      if (remove && device.push && device.push.binding !== req.body?.binding) return res.sendStatus(409);
      if (push?.binding !== device.push?.binding || push?.token !== device.push?.token || push?.platform !== device.push?.platform) {
        save({ ...config, devices: config.devices.map(d => d.id === device.id ? { ...d, push } : d) });
        notifier?.sync();
      }
      res.json({ enabled: !!push });
    });
    remote.get('/api/remote/review', (_req, res) => res.json(mobileReview.inbox()));
    remote.get('/api/remote/review/summary', (_req, res) => res.json({ count: mobileReview.inbox().count }));
    remote.get('/api/remote/review/reports', (_req, res) => res.json(mobileReview.reports()));
    remote.get('/api/remote/review/tasks/:id', (req, res) => {
      const version = req.query.runId;
      if (version !== undefined && typeof version !== 'string') return res.sendStatus(400);
      const task = mobileReview.task(req.params.id, res.locals.reviewGrant, version);
      if (!task) return res.status(404).json({ error: '任务已不可用。' });
      res.json(task);
    });
    remote.get('/api/remote/review/tasks/:id/runs/:runId/files/:fileId', (req, res) => {
      const { id, runId, fileId } = req.params;
      const file = mobileReview.file(id, runId, fileId, res.locals.reviewGrant);
      if (!file) return res.status(404).json({ error: '无法读取此版本，请核对原主机和授权。' });
      res.set('X-Content-Type-Options', 'nosniff').json(file);
    });
  }
  remote.use((req, res) => {
    // A plan can only come from a current, host-owned inbox entry. Rebuild the
    // route and body, then retain the normal chat guard and device revocation.
    const reviewing = req.method === 'POST' && req.path === '/api/remote/review' && !!mobileReview;
    if (reviewing) {
      const plan = mobileReview.resolve(req.body ?? {});
      if (!plan) return res.status(409).json({ error: '事项已变化或不支持此操作，请刷新后重试。' });
      req.url = plan.path;
      req.body = plan.body;
      // The normal task routes can return absolute workspace paths and previous
      // runs. Paired devices read a separate, scoped projection after a write.
      if (plan.path !== '/api/chat') {
        const json = res.json.bind(res);
        res.json = value => json(res.statusCode >= 400
          ? { error: typeof value?.error === 'string' ? value.error : '操作未完成，请刷新后重试。' }
          : { ok: true });
      }
      if (plan.finish) res.once('close', plan.finish);
    } else if (req.path === '/api/permission-response' && !hostedRequests.has(req)) {
      return res.status(403).json({ error: '请在待处理里选择本次审批。' });
    }
    const path = req.path;
    const reading = req.method === 'GET' && (SESSION_PATH.test(path) || TURN_USAGE_PATH.test(path) || READ_PATH.test(path) || RESEARCH_PATH.test(path) || TEAM_READ_PATH.test(path) || ASSIGNMENT_PATH.test(path));
    const sending = req.method === 'POST' && (path === '/api/chat' || path === '/api/group-chat');
    const researchControl = (req.method === 'POST' && (RESEARCH_ACTION_PATH.test(path) || BOOK_DECISION_PATH.test(path) || TEAM_WRITE_PATH.test(path) || ASSIGNMENT_DECISION_PATH.test(path))) ||
      (req.method === 'DELETE' && RESEARCH_ITEM_PATH.test(path));
    const phoneControl = req.method === 'POST' && hostedRequests.has(req) &&
      /^\/api\/(?:runs\/[\w-]{1,120}\/pause|sessions\/[\w-]{1,120}\/followups)$/.test(path);
    const hostedTask = req.method === 'POST' && hostedRequests.has(req) && HOSTED_TASK_ACTION.test(path);
    const managedSession = hostedRequests.has(req) ? HOSTED_SESSION_ACTION.exec(path) : null;
    const hostedSession = managedSession && (req.method === 'PATCH' || (req.method === 'DELETE' && !managedSession[2]));
    if (!phoneControl && !reviewing && !reading && !sending && !researchControl && !hostedTask && !hostedSession &&
        !(req.method === 'POST' && WRITE_PATH.test(path))) return res.sendStatus(404);
    const target = /^\/api\/(?:sessions|research)\/([\w-]+)/.exec(path)?.[1];
    const run = /^\/api\/runs\/([\w-]+)\/(?:stream|pause|stop)$/.exec(path)?.[1];
    if ((target && !visible(target)) || (run && !visible(runHub.sessionOf(run))) ||
        (path === '/api/verify/results' && !visible(req.query.sessionId))) return res.sendStatus(404);
    if (target && path.startsWith('/api/research/') && getSession(target)?.orchestration !== 'research') {
      return res.sendStatus(404);
    }
    if (hostedSession && managedSession) {
      if (req.method === 'PATCH') {
        const patch = req.body;
        const valid = patch && Object.keys(patch).length === 1 && (managedSession[2] ? patch.archived === true :
          typeof patch.pinned === 'boolean' || (typeof patch.title === 'string' && patch.title.trim().length > 0 && patch.title.length <= 180));
        if (!valid) return res.sendStatus(400);
      }
      const id = managedSession[1];
      if ((req.method === 'DELETE' || managedSession[2]) &&
          (remoteTurns.has(id) || localTurns.has(id) || hasActiveRun(id))) {
        return res.status(409).json({ error: '请先停止此会话中正在运行的任务' });
      }
    }

    if (sending) {
      // Never downgrade a targeted revision into a normal group message.
      if (req.body?.childRevision !== undefined) return res.sendStatus(403);
      const { sessionId, message, resumeChoice, clientMessageId } = req.body ?? {};
      if (typeof sessionId !== 'string' || !/^[\w-]{1,120}$/.test(sessionId) || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: '请选择已有会话并输入消息。' });
      }
      const session = getSession(sessionId);
      const starting = path === '/api/chat' && hostedRequests.has(req) && req.body.connectNewChat === true;
      const agentId = req.body.agentId;
      if (starting) {
        if (!isUuid(sessionId) || typeof agentId !== 'string' || !agentId) return res.sendStatus(400);
        if (session) return res.status(409).json({ error: '会话已存在。' });
      } else if (!session || session.archived_at || (session.kind === 'group') !== (path === '/api/group-chat')) return res.sendStatus(404);
      if (session?.scenario_id === 'image') return res.status(400).json({ error: '请在原主机继续生图会话。' });
      if (localTurns.has(sessionId) || remoteTurns.has(sessionId) || hasActiveRun(sessionId)) {
        return res.status(409).json({ error: '这条会话正在回复，请等本轮结束。' });
      }
      let agents: unknown;
      if (session?.kind === 'group') {
        try { agents = JSON.parse(session.agent_ids ?? '[]'); } catch { agents = []; }
      }
      // 来自浏览器的目录、Agent 和权限档位均不参与执行决策。
      // Only the internal bridge can supply host-resolved model, directory and group choices.
      const choices = hostedRequests.has(req) ? req.body.phoneChoices : undefined;
      req.body = starting ? { sessionId, message, agentId, clientMessageId: sessionId,
        ...(choices?.cwd && { cwd: choices.cwd }), ...(choices?.model && { model: choices.model }) } : {
        sessionId, message, clientMessageId,
        requireExistingSession: true,
        agentId: session?.agent_id ?? undefined,
        agentIds: agents,
        ...(choices?.member && { replyTarget: { agentId: choices.member } }),
        orchestration: session?.orchestration ?? undefined,
        cwd: session?.cwd ?? undefined,
        model: choices?.model || session?.model || undefined,
        scenarioId: session?.scenario_id ?? undefined,
        systemPrompt: session?.system_prompt ?? undefined,
        resumeChoice: ['continue', 'fresh', 'skip'].includes(resumeChoice) ? resumeChoice : undefined,
      };
      remoteTurns.add(sessionId);
      remoteSends.add(req);
      res.once('close', () => remoteTurns.delete(sessionId));
    }

    if (path === '/api/sessions' || path === '/api/agents') req.url = path;
    if (reading) projectRemoteResponse(path, res, visible);
    stripRemoteHeaders(req);
    if (localToken) req.headers[CLAB_TOKEN_HEADER] = localToken;
    app(req, res);
  });
  remote.use((error: { status?: number }, _req: Request, res: Response, _next: unknown) => {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    const status = error?.status;
    res.status(status && status >= 400 && status < 500 ? status : 500)
      .json({ error: '请求无法完成，请检查输入或重新连接原主机。' });
  });

  let startup: Promise<void> | undefined;
  function startIfEnabled() {
    if (startup) return startup;
    if (changing || !config.enabled || listener?.server.listening) return Promise.resolve();
    changing = true;
    startup = prepareListener(config.lanAddress).then(next => {
      listener = next;
      syncRelay();
    }).finally(() => { changing = false; startup = undefined; });
    return startup;
  }
  return { startIfEnabled, stop, openHostedBridge, usePhone };
}
