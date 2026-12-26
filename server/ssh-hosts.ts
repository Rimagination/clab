import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import type { Express, Response } from 'express';
import { REMOTE_CHAT_LOCAL_ORIGIN, REMOTE_CHAT_PORT, type SshHost } from '../shared/remote-chat.js';
import { readConfigFile, writeConfigFile } from './config-file.js';
import { dataDirPath } from './paths.js';
import { workspacePayload } from './ssh-bundle.js';
import { createFleetTransport } from './fleet-transport.js';

type Profile = Pick<SshHost, 'id' | 'name' | 'destination' | 'port'> & { scheduleHost?: boolean; schedulePaused?: boolean };
type ManagedHost = { port: number; token: string };
type Forward = { port: number; close: () => void; onClose: (close: () => void) => void; managed?: ManagedHost };
const loopback = '127.0.0.1';
// Never offer a Clab tunnel or its local access bridge as a development site.
const sshAccessPorts = new Set<number>();
export function isSshAccessPort(port: number) {
  return sshAccessPorts.has(port);
}
const upstreamHost = new URL(REMOTE_CHAT_LOCAL_ORIGIN).host;
const endpoint = '/api/remote-access/ssh-hosts';
const storePath = join(dataDirPath, 'ssh-hosts.json');
const destinationPattern = /^(?:[a-z0-9_][a-z0-9_.-]*@)?(?:[a-z0-9_][a-z0-9_.-]*|\[[a-f0-9:]+\])$/i;

function isProfile(value: unknown): value is Profile {
  if (!value || typeof value !== 'object') return false;
  const { id, name, destination, port } = value as Partial<Profile>;
  return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && typeof name === 'string' &&
    typeof destination === 'string' && destinationPattern.test(destination) &&
    (port === undefined || (Number.isInteger(port) && port >= 1 && port <= 65535));
}

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('无法在本机分配 SSH 转发端口。');
  return address.port;
}

function sshOptions(profile: Pick<Profile, 'port'>) {
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'PreferredAuthentications=publickey', '-o', 'PubkeyAuthentication=yes',
    '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'GatewayPorts=no',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8', '-o', 'PermitLocalCommand=no',
    '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'Tunnel=no', '-o', 'ForkAfterAuthentication=no', '-o', 'ControlPersist=no',
    '-o', 'UpdateHostKeys=no', '-o', 'RemoteCommand=none', '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    ...(profile.port ? ['-p', String(profile.port)] : [])];
}

export function sshForwardArgs(profile: Pick<Profile, 'destination' | 'port'>, port: number, remotePort = REMOTE_CHAT_PORT) {
  return ['-N', ...sshOptions(profile), '-L', `${loopback}:${port}:${loopback}:${remotePort}`, '--', profile.destination];
}

export function sshBootstrapArgs(profile: Pick<Profile, 'destination' | 'port'>) {
  return [...sshOptions(profile), '-o', 'ClearAllForwardings=yes', '--', profile.destination];
}

// SSH SendEnv rules must not inherit local API keys or the harness token.
function sshEnvironment() {
  const keep = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|USERNAME|USER|LOGNAME|TMP|TEMP|TMPDIR|LOCALAPPDATA|APPDATA|PROGRAMDATA|SYSTEMDRIVE|SSH_AUTH_SOCK|LANG|LC_ALL)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
}

class SshError extends Error {}
function connectionError(stderr: string, fallback: string) {
  if (/host key verification failed|host identification has changed/i.test(stderr)) {
    return new SshError('主机密钥未受信任或已变更。请通过可信渠道核对指纹。');
  }
  if (/permission denied|no supported authentication/i.test(stderr)) return new SshError('公钥认证失败，请检查账号和授权密钥。');
  if (/timed out/i.test(stderr)) return new SshError('SSH 连接超时，请检查主机地址和网络。');
  return new SshError(fallback);
}

// -L is additive. Inspect effective Host / Match rules before starting a remote command.
export async function checkSshForward(args: string[], port: number, remotePort: number, signal?: AbortSignal) {
  const { stdout } = await promisify(execFile)('ssh', ['-G', ...args], {
    timeout: 8000, windowsHide: true, encoding: 'utf8', env: sshEnvironment(), signal,
  }).catch(() => { throw new SshError('无法检查 SSH 的实际配置，请检查 OpenSSH 和主机别名。'); });
  const lines = stdout.trim().toLowerCase().split(/\r?\n/);
  const forwards = lines.filter(line => /^(local|remote|dynamic)forward\s/.test(line));
  if (forwards.length !== 1 || forwards[0].replace(/[\[\]]/g, '').trim().replace(/\s+/g, ' ') !==
      `localforward ${loopback}:${port} ${loopback}:${remotePort}`) {
    throw new SshError('SSH 配置包含额外转发或监听地址。请使用仅供 Clab 的主机别名并移除附加转发。');
  }
  const enabled = ['batchmode', 'pubkeyauthentication', 'stricthostkeychecking', 'exitonforwardfailure'];
  const disabled = ['passwordauthentication', 'kbdinteractiveauthentication', 'gatewayports', 'tunnel', 'forwardagent',
    'forwardx11', 'permitlocalcommand', 'controlmaster', 'forkafterauthentication'];
  if (!enabled.every(key => lines.includes(key + ' yes') || lines.includes(key + ' true')) ||
      !disabled.every(key => lines.includes(key + ' no') || lines.includes(key + ' false')) ||
      !lines.includes('preferredauthentications publickey')) {
    throw new SshError('SSH 实际配置未满足公钥认证、主机密钥检查或转发限制。');
  }
}

const startSsh = (args: string[]) => spawn('ssh', args, { env: sshEnvironment(), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
const startBootstrap = (args: string[]) => spawn('ssh', args, { env: sshEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

export function workspaceProof(token: string, nonce: string) {
  return createHmac('sha256', token).update('clab-workspace-v1:' + nonce).digest('hex');
}

function probeForward(port: number, signal: AbortSignal, managed?: ManagedHost) {
  return new Promise<boolean>(resolve => {
    // Prove ownership before sending any workspace credential to a new local port.
    const nonce = randomBytes(24).toString('hex');
    const probe = request({
      agent: false, signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      hostname: loopback, port, path: managed ? '/api/ssh-workspace/proof/' + nonce : '/api/remote/session',
      headers: managed ? {} : { Host: upstreamHost }, timeout: 500,
    }, reply => {
      let body = '';
      reply.setEncoding('utf8');
      reply.on('data', chunk => { body += chunk; if (body.length > 24_000) probe.destroy(); });
      reply.on('end', () => {
        try {
          const state = JSON.parse(body);
          resolve(reply.statusCode === 200 && (managed ? state?.proof === workspaceProof(managed.token, nonce) : typeof state?.paired === 'boolean'));
        }
        catch { resolve(false); }
      });
      reply.on('error', () => resolve(false));
    });
    probe.once('error', () => resolve(false));
    probe.once('close', () => resolve(false));
    probe.once('timeout', () => probe.destroy());
    probe.end();
  });
}

export async function openSshForward(profile: Profile, start = startSsh, managed?: ManagedHost, signal: AbortSignal = new AbortController().signal): Promise<Forward> {
  signal.throwIfAborted();
  const socket = createServer();
  const port = await listen(socket);
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const args = sshForwardArgs(profile, port, managed?.port);
  await checkSshForward(args, port, managed?.port ?? REMOTE_CHAT_PORT, signal);
  signal.throwIfAborted();
  const child = start(args);
  sshAccessPorts.add(port);
  child.once('close', () => sshAccessPorts.delete(port));
  let closed = false;
  const close = () => { if (!closed && !child.killed) child.kill(); };
  signal.addEventListener('abort', close, { once: true });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
  child.once('error', () => { closed = true; });
  child.once('close', () => { closed = true; signal.removeEventListener('abort', close); });
  const deadline = Date.now() + 11_000;
  try {
    while (!closed && Date.now() < deadline) {
      if (await probeForward(port, signal, managed) && !closed && !signal.aborted) return {
        port, managed, close,
        onClose: close => { if (closed) close(); else child.once('close', close); },
      };
      await delay(230, undefined, { signal });
    }
    throw connectionError(stderr, closed ? 'SSH 连接已关闭。'
      : managed ? '远程工作区已启动，但 SSH 转发未能连接。请重试。'
      : 'SSH 转发未找到 Clab。请在主机上启用跨设备连接并选择 SSH 转发。');
  } catch (error) {
    close();
    throw error;
  }
}

export async function openManagedSshWorkspace(profile: Profile, launch = startBootstrap, forward = startSsh, signal: AbortSignal = new AbortController().signal): Promise<Forward> {
  signal.throwIfAborted();
  await checkSshForward(sshForwardArgs(profile, 1, 1), 1, 1, signal);
  const build = join(process.env.CLAB_WEB_DIR ? dirname(process.env.CLAB_WEB_DIR) : process.cwd(), 'dist-electron');
  const [bootstrap, payload] = await Promise.all([
    readFile(join(build, 'ssh-workspace-bootstrap.cjs')),
    workspacePayload(build),
  ]).catch(() => { throw new SshError('此 Clab 构建缺少 SSH 工作区运行包。'); });
  signal.throwIfAborted();
  const command = `node -e "eval(require('node:zlib').gunzipSync(Buffer.from('${gzipSync(bootstrap).toString('base64')}','base64')).toString('utf8'))"`;
  const child = launch([...sshBootstrapArgs(profile), command]);
  const state = await new Promise<ManagedHost>((resolve, reject) => {
    let stdout = '', stderr = '';
    const abort = () => {
      clearTimeout(timer);
      if (!child.killed) child.kill();
      reject(new SshError(signal.aborted ? 'SSH 连接已取消。' : '启动远程 Clab 工作区超时，请重试。'));
    };
    const timer = setTimeout(abort, 250_000);
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-16_000); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1600); });
    child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timer); reject(new SshError('无法启动本机 OpenSSH。')); });
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
      const marker = 'CLAB_SSH_WORKSPACE ';
      const line = stdout.split(/\r?\n/).find(value => value.startsWith(marker));
      try {
        const result = line ? JSON.parse(line.slice(marker.length)) : undefined;
        if (result?.error === 'workspace-unverified') {
          return reject(new SshError('无法确认远程工作区身份。请先检查主机上的旧版服务或端口占用，确认无运行中任务后再重启远端工作区。'));
        }
        if (code !== 0 || result?.error || typeof result?.token !== 'string') throw new Error();
        if (Number.isInteger(result?.port) && result.port > 0 && result.port <= 65535 && /^[a-f0-9]{64}$/.test(result.token)) {
          return resolve({ port: result.port, token: result.token });
        }
      } catch { /* An incomplete handshake is treated as a startup error. */ }
      reject(connectionError(stderr, '无法启动远程 Clab。请确认 SSH 已信任此主机，且远端 PATH 中有 Node.js 22.13+、npm 和 Git。'));
    });
    child.stdin.end(payload);
  });
  return openSshForward(profile, forward, state, signal);
}

function browserBridge(profile: Profile, forward: Forward) {
  // Cookies are shared across ports. Use a separate name for each host and only pass its cookie through.
  const cookieName = 'clab_ssh_' + profile.id.replace(/-/g, '');
  const tickets = new Map<string, { expires: number; target: string }>();
  let closed = false;
  const browserToken = forward.managed && randomBytes(32).toString('base64url');
  let host = '';
  const server = createServer((incoming, outgoing) => {
    const url = incoming.url || '/';
    const method = incoming.method || 'GET';
    const mutation = !['GET', 'HEAD'].includes(method);
    const entryPage = method === 'GET' && (forward.managed
      ? url === '/clab-ssh/open' : /^\/remote(?:\/chat\/[\w-]{1,120})?$/.test(url));
    outgoing.setHeader('Cache-Control', 'no-store');
    outgoing.setHeader('Referrer-Policy', 'no-referrer');
    if (closed || incoming.headers.host !== host || !url.startsWith('/') || /^\/[/\\]/.test(url) ||
      (mutation && incoming.headers.origin !== `http://${host}`) ||
      (incoming.headers.origin && incoming.headers.origin !== `http://${host}`) ||
      (!entryPage && ['same-site', 'cross-site'].includes(String(incoming.headers['sec-fetch-site'])))) {
      outgoing.writeHead(403).end();
      return;
    }
    const token = incoming.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${cookieName}=([A-Za-z0-9_-]{43})(?:;|$)`))?.[1];
    const managed = forward.managed;
    const origin = managed ? `http://${loopback}:${managed.port}` : REMOTE_CHAT_LOCAL_ORIGIN;
    if (managed) {
      if (entryPage) {
        const nonce = randomBytes(18).toString('base64url');
        outgoing.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'` })
          .end(`<!doctype html><meta charset=utf-8><title>Clab SSH</title>
            <p>正在打开工作区…</p><script nonce="${nonce}">
            const ticket = location.hash.slice(1);
            history.replaceState(null, '', location.pathname);
            fetch('/clab-ssh/redeem', { method: 'POST', headers: { 'X-Clab-Ticket': ticket } })
              .then(r => r.json()).then(({ target }) => location.replace(target))
              .catch(() => document.querySelector('p').textContent = '链接已失效，请从 Clab 重新打开。');
            </script>`);
        return;
      }
      if (url === '/clab-ssh/redeem') {
        const code = incoming.headers['x-clab-ticket'];
        const entry = typeof code === 'string' && method === 'POST' && tickets.get(code);
        if (!entry || entry.expires <= Date.now()) return outgoing.writeHead(403).end();
        tickets.delete(code as string);
        outgoing.writeHead(200, { 'content-type': 'application/json',
          'set-cookie': `${cookieName}=${browserToken}; Path=/; HttpOnly; SameSite=Strict` })
          .end(JSON.stringify({ target: entry.target }));
        return;
      }
      if (token !== browserToken) {
        outgoing.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('请从 Clab 的 SSH 主机列表重新打开工作区。');
        return;
      }
    }
    const headers: Record<string, string> = { host: managed ? `${loopback}:${managed.port}` : upstreamHost };
    for (const key of ['accept', 'content-type', 'content-length', 'content-encoding', 'if-none-match', 'last-event-id']) {
      const value = incoming.headers[key];
      if (typeof value === 'string') headers[key] = value;
    }
    if (mutation) headers.origin = origin;
    if (managed) headers['x-clab-token'] = managed.token;
    else if (token) headers.cookie = 'clab_remote=' + token;
    const upstream = request({ hostname: loopback, port: forward.port, path: url, method, headers, agent: false }, reply => {
      const responseHeaders = { ...reply.headers };
      delete responseHeaders['set-cookie'];
      delete responseHeaders['access-control-allow-origin'];
      delete responseHeaders['access-control-allow-credentials'];
      const cookies = reply.headers['set-cookie']?.flatMap(cookie => {
        const value = cookie.match(/^clab_remote=([A-Za-z0-9_-]{43}|)(?:;|$)/)?.[1];
        if (value === undefined) return [];
        const expiry = Date.parse(cookie.match(/;\s*Expires=([^;]+)/i)?.[1] ?? '');
        const expires = !value ? '; Max-Age=0' : Number.isFinite(expiry) ? '; Expires=' + new Date(expiry).toUTCString() : '';
        return [`${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict${expires}`];
      });
      if (!managed && cookies?.length) responseHeaders['set-cookie'] = cookies;
      responseHeaders['referrer-policy'] = 'no-referrer';
      responseHeaders['cross-origin-resource-policy'] = 'same-origin';
      responseHeaders['cache-control'] = 'no-store';
      if (responseHeaders.location && !/^\/(?![/\\])/.test(responseHeaders.location)) delete responseHeaders.location;
      delete responseHeaders.connection;
      outgoing.writeHead(reply.statusCode ?? 502, responseHeaders);
      reply.on('error', () => outgoing.destroy());
      reply.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end('Clab SSH 主机已断开。');
    });
    outgoing.on('close', () => upstream.destroy());
    incoming.on('aborted', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  return {
    async start() {
      const port = await listen(server);
      sshAccessPorts.add(port);
      server.once('close', () => sshAccessPorts.delete(port));
      if (closed) { server.close(); throw new SshError('连接已关闭。'); }
      const alias = forward.managed ? randomBytes(12).toString('hex') : 'chat-' + profile.id;
      host = `clab-${alias}.localhost:${port}`;
      return `http://${host}${forward.managed ? '/clab-ssh/open' : '/remote'}`;
    },
    issue(target: string) {
      const code = randomBytes(24).toString('base64url');
      for (const [id, entry] of tickets) if (entry.expires <= Date.now() || tickets.size >= 16) tickets.delete(id);
      tickets.set(code, { target, expires: Date.now() + 30_000 });
      return code;
    },
    close() { closed = true; tickets.clear(); server.close(); server.closeAllConnections(); },
  };
}

type Connector = (profile: Profile, signal: AbortSignal) => Promise<Forward>;
export function registerSshHosts(app: Express, file = storePath,
  connect: Connector = (profile, signal) => openSshForward(profile, undefined, undefined, signal),
  connectWorkspace: Connector = (profile, signal) => openManagedSshWorkspace(profile, undefined, undefined, signal)) {
  type Connection = { profile: Profile; controller: AbortController; bridge?: ReturnType<typeof browserBridge>;
    url?: string; managed: boolean; forward?: Forward };
  type ScheduleLink = { forward?: Forward; pending: Promise<Forward>; retryAt?: number; controller: AbortController };
  const paused = new Set<string>();
  let stopped = false;
  const connections = new Map<string, Connection>();
  const scheduleLinks = new Map<string, ScheduleLink>();
  function savedRecords(): unknown[] {
    const stored = readConfigFile(file);
    if (stored !== undefined && !Array.isArray(stored)) throw new Error('无法读取已保存的 SSH 主机');
    return stored ?? [];
  }
  const syncing = (profile: Profile) => profile.scheduleHost === true && !profile.schedulePaused && !paused.has(profile.id);
  const scheduleHosts = () => savedRecords().filter(isProfile).map(profile =>
    ({ id: profile.id, name: profile.name, scheduleHost: syncing(profile) }));
  function setScheduleSync(id: string, enable: boolean, enroll = false) {
    if (!enable && (connections.has(id) || scheduleLinks.has(id))) paused.add(id);
    const records = savedRecords();
    const profile = records.filter(isProfile).find(entry => entry.id === id);
    if (!profile) return;
    if (!enable) paused.add(id);
    if ((enroll && !profile.scheduleHost) || (profile.scheduleHost && !!profile.schedulePaused === enable)) {
      const updated = { ...profile, scheduleHost: true, schedulePaused: enable ? undefined : true };
      writeConfigFile(file, records.map(entry => entry === profile ? updated : entry));
    }
    if (enable) paused.delete(id);
  }
  const closeScheduleLink = (id: string) => {
    const link = scheduleLinks.get(id);
    scheduleLinks.delete(id);
    link?.controller.abort();
    link?.forward?.close();
  };
  async function scheduleForward(id: string) {
    const profile = savedRecords().filter(isProfile).find(entry => entry.id === id);
    if (!profile || stopped) throw new SshError('SSH 主机不可用。');
    if (profile.schedulePaused || paused.has(id)) throw new SshError('同步已暂停，请在远程访问中重新连接完整工作区。');
    const active = connections.get(id);
    if (active?.forward?.managed && active.url) return { forward: active.forward, signal: active.controller.signal };
    const prior = scheduleLinks.get(id);
    if (prior && (!prior.retryAt || prior.retryAt > Date.now())) {
      return { forward: await prior.pending, signal: prior.controller.signal };
    }
    const controller = new AbortController();
    const entry: ScheduleLink = {
      controller,
      pending: connectWorkspace(profile, controller.signal).then(forward => {
        if (scheduleLinks.get(id) !== entry || !forward.managed) {
          forward.close();
          throw new SshError('SSH 工作区连接已关闭。');
        }
        entry.forward = forward;
        forward.onClose(() => {
          if (scheduleLinks.get(id) === entry) { scheduleLinks.delete(id); controller.abort(); }
        });
        return forward;
      }).catch(error => { entry.retryAt = Date.now() + 12_000; throw error; }),
    };
    scheduleLinks.set(id, entry);
    return { forward: await entry.pending, signal: controller.signal };
  }
  const view = (profile: Profile): SshHost => {
    const connection = connections.get(profile.id);
    const { id, name, destination, port } = connection?.profile ?? profile;
    return { id, name, destination, port, url: connection?.url, managed: connection?.managed,
      background: syncing(profile) || scheduleLinks.has(id), connecting: !!connection && !connection.url };
  };
  const disconnect = (id: string) => {
    const connection = connections.get(id);
    connections.delete(id);
    connection?.controller.abort();
    connection?.bridge?.close();
    connection?.forward?.close();
  };
  app.post(endpoint + '/:id/disconnect', (req, res) => {
    const id = req.params.id;
    try { setScheduleSync(id, false); }
    catch { return res.status(503).json({ error: '已断开，但未能保存暂停同步设置，请检查 SSH 主机配置文件。' }); }
    finally { disconnect(id); closeScheduleLink(id); }
    res.sendStatus(204);
  });
  // Read the document before editing. Profiles introduced by another version stay on disk.
  app.use(endpoint, (_req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.locals.sshProfileRecords = savedRecords();
    } catch {
      return res.status(503).json({ error: '无法读取已保存的 SSH 主机，已保留原文件。' });
    }
    next();
  });
  const records = (res: Response): unknown[] => res.locals.sshProfileRecords;
  const profiles = (res: Response) => records(res).filter(isProfile);
  const save = (res: Response, next: unknown[]) => {
    try {
      writeConfigFile(file, next);
      return true;
    } catch {
      res.status(500).json({ error: '无法保存 SSH 主机设置。' });
      return false;
    }
  };
  app.get(endpoint, (_req, res) => res.json({ hosts: profiles(res).map(view) }));
  app.post(endpoint, (req, res) => {
    const { name, port, destination } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60 ||
      typeof destination !== 'string' || destination.length > 200 || !destinationPattern.test(destination) ||
      (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))) {
      return res.status(400).json({ error: '请输入主机名称、有效的 SSH 地址或别名，以及正确的端口。' });
    }
    if (profiles(res).some(profile => profile.destination === destination && profile.port === port)) {
      return res.status(409).json({ error: '这台 SSH 主机已在列表里。' });
    }
    const profile = { id: randomUUID(), name: name.trim(), destination, port };
    if (!save(res, [...records(res), profile])) return;
    res.status(201).json(view(profile));
  });
  app.post(endpoint + '/:id/connect', async (req, res) => {
    const profile = profiles(res).find(entry => entry.id === req.params.id);
    if (!profile) return res.sendStatus(404);
    if (stopped) return res.sendStatus(503);
    const mode = req.body?.mode ?? 'chat';
    if (mode !== 'workspace' && mode !== 'chat') return res.status(400).json({ error: '不支持的 SSH 连接方式。' });
    const managed = mode === 'workspace';
    const present = connections.get(profile.id);
    if (present) {
      if (present.managed !== managed) return res.status(409).json({ error: '切换连接方式前，请先断开这台主机。' });
      return res.status(present.url ? 200 : 409).json(present.url ? view(profile) : { error: '正在连接这台主机。' });
    }
    const controller = new AbortController();
    const connection: Connection = { profile, controller, managed };
    connections.set(profile.id, connection);
    const retire = () => { if (connections.get(profile.id) === connection) disconnect(profile.id); };
    res.once('close', () => { if (!res.writableEnded) retire(); });
    try {
      const forward = await (managed ? connectWorkspace : connect)(profile, controller.signal);
      if (controller.signal.aborted || !!forward.managed !== managed) {
        forward.close();
        throw new SshError('SSH 连接已取消或连接方式不符。');
      }
      connection.forward = forward;
      connection.bridge = browserBridge(profile, forward);
      forward.onClose(retire);
      controller.signal.throwIfAborted();
      connection.url = await connection.bridge.start();
      controller.signal.throwIfAborted();
      if (managed) setScheduleSync(profile.id, true);
      res.json(view(profile));
    } catch (error) {
      const message = controller.signal.aborted ? 'SSH 连接已取消。' : error instanceof SshError ? error.message : 'SSH 连接失败，请检查配置和网络。';
      retire();
      if (!res.destroyed) res.status(409).json({ error: message });
    }
  });
  app.post(endpoint + '/:id/open', (req, res) => {
    const connection = connections.get(req.params.id);
    const { url, sessionId, agentId } = req.body ?? {};
    if (!connection?.managed || !connection.bridge || !connection.url || url !== connection.url) {
      return res.status(409).json({ error: '连接已变更，请重新打开工作区。' });
    }
    const valid = (id: unknown) => typeof id === 'string' && /^[\w.:-]{1,160}$/.test(id) && id !== '..' && id !== '.';
    if ((sessionId !== undefined && !valid(sessionId)) || (agentId !== undefined && !valid(agentId)) || (agentId && sessionId)) {
      return res.sendStatus(400);
    }
    const target = sessionId ? '/chat/' + encodeURIComponent(sessionId)
      : agentId ? '/contacts?agent=' + encodeURIComponent(agentId) : '/projects';
    res.json({ url: connection.url + '#' + connection.bridge.issue(target) });
  });
  app.delete(endpoint + '/:id', (req, res) => {
    const profile = profiles(res).find(entry => entry.id === req.params.id);
    if (!profile) return res.sendStatus(404);
    if (!save(res, records(res).filter(entry => entry !== profile))) return;
    disconnect(req.params.id);
    closeScheduleLink(req.params.id);
    paused.delete(req.params.id);
    res.sendStatus(204);
  });
  return {
    fleet: createFleetTransport(() => {
      // Bind the displayed destination to the profile that actually established
      // this connection. A later edit to the profile file cannot relabel a live tunnel.
      const active = [...connections.values()].filter(link => link.managed && link.url && link.forward?.managed);
      return active.map(({ profile, url, forward, controller }) => {
        const { id, name, destination, port } = profile;
        const duplicate = /^(本机|this device|全部机器|all devices)$/i.test(name) ||
          active.some(other => other.profile.id !== id && other.profile.name === name);
        const label = duplicate ? `${name} (${destination}${port ? ':' + port : ''})` : name;
        return { id, name: label, url: url!, port: forward!.port, token: forward!.managed!.token, signal: controller.signal };
      });
    }),
    scheduleHosts,
    syncPaused: (id: string) => paused.has(id) || savedRecords().filter(isProfile).some(p => p.id === id && p.schedulePaused),
    async requestScheduleHost(id: string, route: string, method = 'GET', body?: unknown) {
      const { forward, signal } = await scheduleForward(id);
      const reply = await fetch(`http://${loopback}:${forward.port}${route}`, {
        method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
        headers: { 'x-clab-token': forward.managed!.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      signal.throwIfAborted();
      if (method === 'POST' && route === '/api/schedules' && reply.ok) setScheduleSync(id, true, true);
      return reply;
    },
    close() {
      stopped = true;
      for (const id of connections.keys()) disconnect(id);
      for (const id of scheduleLinks.keys()) closeScheduleLink(id);
    },
  };
}
