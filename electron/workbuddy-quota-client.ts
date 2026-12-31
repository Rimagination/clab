import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentQuotaGroup } from '../shared/agent-quota.js';

type Reply = (value: AgentQuotaGroup | null, error?: Error) => void;
let helper: Promise<Socket> | undefined;
let nextId = 0;
const replies = new Map<number, Reply>();

function startHelper(): Promise<Socket> {
  const dir = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'clab-wb-'));
  const address = dir ? join(dir, 'quota.sock') : `\\\\.\\pipe\\clab-workbuddy-${randomUUID()}`;
  const flag = '--clab-workbuddy-quota-helper';
  const args = app.isPackaged ? [flag] : [app.getAppPath(), flag];
  let child: ChildProcess | undefined;
  let socket: Socket | undefined;
  const server = createServer();

  return new Promise((resolve, reject) => {
    let failed = false;
    const timeout = setTimeout(() => fail(), 10_000);
    function fail() {
      if (failed) return;
      failed = true;
      clearTimeout(timeout);
      server.close();
      socket?.destroy();
      if (child && child.exitCode === null && !child.killed && !socket) child.kill();
      helper = undefined;
      const error = new Error('WorkBuddy website process disconnected');
      for (const reply of replies.values()) reply(null, error);
      replies.clear();
      reject(error);
    }
    server.on('close', () => { if (dir) try { rmdirSync(dir); } catch { /* already removed */ } });
    server.once('error', fail);
    server.once('connection', connection => {
      clearTimeout(timeout);
      socket = connection;
      server.close();
      connection.once('close', fail);
      connection.on('error', () => connection.destroy());
      createInterface({ input: connection }).on('line', line => {
        let response: { id: number; result: AgentQuotaGroup | null };
        try { response = JSON.parse(line); } catch { connection.destroy(); return; }
        const { id, result } = response;
        replies.get(id)?.(result);
        replies.delete(id);
      });
      resolve(connection);
    });
    server.listen(address, () => {
      child = spawn(process.execPath, args, {
        env: { ...process.env, CLAB_WORKBUDDY_QUOTA_SOCKET: address },
        // This is a GUI helper. Its BrowserWindows start hidden and explicitly
        // show on user request. SW_HIDE would swallow the first sign-in window.
        stdio: 'ignore',
      });
      child.once('error', fail);
      child.once('exit', () => { if (!socket) fail(); });
    });
  });
}

app.on('before-quit', () => { void helper?.then(socket => socket.end(), () => {}); });

export async function requestWebsiteQuota(site: 'workbuddy' | 'paratera', method: 'read' | 'open' | 'disconnect'): Promise<AgentQuotaGroup | null> {
  if (!helper && method === 'read' && !existsSync(join(app.getPath('userData'), 'workbuddy-quota-web'))) return null;
  const socket = await (helper ??= startHelper());
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timeout = method !== 'open' ? setTimeout(() => {
      replies.delete(id);
      reject(new Error('Website quota query timed out'));
    }, site === 'paratera' ? 25_000 : 12_000) : undefined;
    replies.set(id, (value, error) => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(value);
    });
    socket.write(JSON.stringify({ id, method, site }) + '\n');
  });
}
