import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import type { HarnessTokenFile } from './token.js';

export type BackgroundHost = HarnessTokenFile & { port: number; controlPort: number };
const loopback = '127.0.0.1';

// The port in the private descriptor may already belong to another process.
// Prove possession of its key in both directions before reusing the API origin.
// Neither a caller nor a listener ever transmits the local API token here.
function proof(host: BackgroundHost, side: string, challenge: Buffer) {
  return createHmac('sha256', host.token)
    .update(JSON.stringify(['clab-background-v1', side, host.pid, host.port, host.controlPort]))
    .update(challenge).digest();
}

function receive(socket: Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      socket.off('readable', read);
      socket.off('close', fail);
    }
    function fail() {
      cleanup();
      reject(new Error('后台服务已断开。'));
    }
    function read() {
      const data = socket.read(length);
      if (data?.length === length) {
        cleanup();
        resolve(data);
      } else if (data || socket.destroyed || socket.readableEnded) fail();
    }
    socket.on('readable', read);
    socket.once('close', fail);
    read();
  });
}

function configure(socket: Socket) {
  socket.setTimeout(3000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.once('end', () => socket.destroy());
}

export async function reconnect(host: BackgroundHost) {
  const socket = createConnection(host.controlPort, loopback);
  configure(socket);
  try {
    const challenge = Buffer.concat([await receive(socket, 32), randomBytes(32)]);
    socket.write(Buffer.concat([challenge.subarray(32), proof(host, 'desktop', challenge)]));
    if (!timingSafeEqual(await receive(socket, 32), proof(host, 'service', challenge))) {
      throw new Error('后台服务身份核对失败。');
    }
    socket.setTimeout(0);
    socket.resume();
    return { socket, stop: () => socket.end(proof(host, 'stop', challenge)) };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

// The first desktop owns the inherited IPC channel. Later desktops acquire an
// exclusive control socket. Losing either channel never cancels active turns.
export async function hostBackground(
  service: HarnessTokenFile & { port: number },
  busy: () => boolean,
  stop: (reason: string) => void,
  power: (held: boolean) => void,
) {
  let owner: Socket | undefined;
  let stopping = false;
  let idleSince = 0;
  const listener = createServer(socket => {
    configure(socket);
    void accept(socket).catch(() => socket.destroy());
  });
  listener.maxConnections = 8;
  listener.listen(0, loopback);
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('后台服务没有可用的控制端口。');
  const host = { ...service, controlPort: address.port };

  function finish(reason: string) {
    if (stopping) return;
    stopping = true;
    listener.close();
    power(false);
    stop(reason);
  }
  function check() {
    if (stopping || process.connected || owner) return;
    const working = busy();
    power(working);
    if (working) idleSince = 0;
    else if (!idleSince) idleSince = Date.now();
    else if (Date.now() - idleSince >= 5000) finish('background-idle');
  }
  async function accept(socket: Socket) {
    const nonce = randomBytes(32);
    socket.write(nonce);
    const request = await receive(socket, 64);
    const challenge = Buffer.concat([nonce, request.subarray(0, 32)]);
    if (!timingSafeEqual(request.subarray(32), proof(host, 'desktop', challenge)) ||
        stopping || owner || process.connected || socket.destroyed) return socket.destroy();
    owner = socket;
    idleSince = 0;
    power(false);
    socket.once('close', () => {
      owner = undefined;
      check();
    });
    socket.setTimeout(0);
    socket.write(proof(host, 'service', challenge));
    if (timingSafeEqual(await receive(socket, 32), proof(host, 'stop', challenge))) finish('desktop-stop');
  }
  process.once('disconnect', check);
  process.on('message', message => {
    if (message === 'stop') finish('desktop-stop');
  });
  setInterval(check, 1000).unref();
  return host;
}
