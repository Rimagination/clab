import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';

const PORT = 43117;
const METRICS_PORT = 43118;
const FRAME_LIMIT = 512_000;

export function clabTunnelConfig(dataDirectory: string) {
  const directory = join(dataDirectory, 'clab-connect');
  const token = join(directory, 'tunnel.token');
  const executable = join(directory, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  return existsSync(token) && existsSync(executable) ? { token, executable } : undefined;
}

export async function startClabTunnel({
  config, assetsDirectory, origin, hostId, receive, disconnect,
}: {
  config: NonNullable<ReturnType<typeof clabTunnelConfig>>;
  assetsDirectory: string;
  origin: string;
  hostId: string;
  receive(peer: string, data: string, reply: (data: string) => void): void;
  disconnect(peer: string): void;
}) {
  const url = new URL(origin);
  const feed = new RegExp('^/socket/' + hostId + '/([a-f0-9]{32})$');
  const files = new Map([
    ['/', { data: readFileSync(join(assetsDirectory, 'index.html')), type: 'text/html; charset=utf-8' }],
    ['/style.css', { data: readFileSync(join(assetsDirectory, 'style.css')), type: 'text/css; charset=utf-8' }],
    ['/clab-logo.svg', { data: readFileSync(join(assetsDirectory, 'clab-logo.svg')), type: 'image/svg+xml' }],
    ['/client.js', { data: readFileSync(join(assetsDirectory, 'client.js')), type: 'text/javascript; charset=utf-8' }],
    ['/sw.js', { data: readFileSync(join(assetsDirectory, 'sw.js')), type: 'text/javascript; charset=utf-8' }],
    ['/manifest.webmanifest', { data: readFileSync(join(assetsDirectory, 'manifest.webmanifest')), type: 'application/manifest+json' }],
    ['/app-icon.png', { data: readFileSync(join(assetsDirectory, 'app-icon.png')), type: 'image/png' }],
  ]);
  const server = createServer((req, res) => {
    if (req.headers.host !== url.host || !['GET', 'HEAD'].includes(req.method ?? '')) {
      res.writeHead(421).end();
      return;
    }
    const path = req.url?.split('?')[0] ?? '';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self' wss://${url.host}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
    if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"service":"Clab Connect","protocol":1}');
      return;
    }
    const file = files.get(path);
    if (file) res.writeHead(200, { 'Content-Type': file.type }).end(req.method === 'HEAD' ? undefined : file.data);
    else res.writeHead(404).end();
  });
  const websocket = new WebSocketServer({ noServer: true, maxPayload: FRAME_LIMIT, perMessageDeflate: false });
  const peers = new Map<string, WebSocket>();
  let stopped = false;
  server.on('upgrade', (req, socket, head) => {
    const peer = feed.exec(req.url ?? '')?.[1];
    if (stopped || !peer || req.headers.host !== url.host || req.headers.origin !== url.origin || peers.has(peer) || peers.size >= 12) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    websocket.handleUpgrade(req, socket, head, connection => {
      peers.set(peer, connection);
      connection.on('error', () => connection.terminate());
      connection.on('close', () => {
        if (peers.get(peer) !== connection) return;
        peers.delete(peer);
        disconnect(peer);
      });
      connection.on('message', (message, binary) => {
        if (stopped || peers.get(peer) !== connection) return;
        if (binary) { connection.close(1003); return; }
        receive(peer, message.toString(), data => {
          if (!stopped && peers.get(peer) === connection && connection.readyState === connection.OPEN) connection.send(data);
        });
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });

  let child: ChildProcess | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let online = false;
  function run() {
    if (stopped) return;
    const current = spawn(config.executable, [
      'tunnel', '--no-autoupdate', '--protocol', 'http2', '--metrics', `127.0.0.1:${METRICS_PORT}`,
      'run', '--token-file', config.token,
    ], { windowsHide: true, stdio: 'ignore' });
    child = current;
    current.once('error', () => {});
    current.once('close', () => {
      if (child !== current) return;
      child = undefined;
      online = false;
      // A restarted process cannot own the previous tunnel's connections.
      for (const [id, connection] of peers) {
        peers.delete(id);
        disconnect(id);
        connection.terminate();
      }
      if (!stopped) restart = setTimeout(run, 5000).unref();
    });
  }
  run();
  const monitor = setInterval(async () => {
    const current = child;
    if (!current?.pid || stopped) return;
    const ready = await fetch(`http://127.0.0.1:${METRICS_PORT}/ready`, {
      signal: AbortSignal.timeout(1000), redirect: 'error',
    }).then(response => response.ok, () => false);
    if (current === child && !stopped) online = ready;
  }, 2000).unref();
  return {
    get online() { return online; },
    stop() {
      if (stopped) return;
      stopped = true;
      online = false;
      clearTimeout(restart);
      clearInterval(monitor);
      child?.kill();
      for (const connection of peers.values()) connection.terminate();
      websocket.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
