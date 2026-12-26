import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express, { type Express, type Request, type Response } from 'express';
import { TerminalSession } from '../electron/terminal.js';
import type { RemoteChatDevice } from '../shared/remote-chat.js';
import { listDir, resolveInside } from './fs.js';
import { startSseHeartbeat } from './sse-heartbeat.js';
import { git } from './worktree.js';
import { registerWorkspaceGit } from './workspace-git.js';
import { registerWorkspaceTextEditor } from './workspace-files.js';

const PREFIX = '/api/remote/workspace';

// A development shell needs the user's runtime paths but not the host process's
// API keys, relay credentials, control tokens, or Node/Electron launch options.
export function terminalEnvironment(env: NodeJS.ProcessEnv) {
  const allowed = /^(?:path|pathext|comspec|systemroot|windir|systemdrive|programfiles(?:\(x86\))?|programw6432|commonprogramfiles(?:\(x86\))?|programdata|appdata|localappdata|psmodulepath|temp|tmp|tmpdir|home|userprofile|homedrive|homepath|username|user|logname|shell|lang|lc_[a-z]+|term|colorterm|tz)$/i;
  return Object.fromEntries(Object.entries(env).filter(([key]) => allowed.test(key)));
}

export function registerRemoteWorkspace(remote: Express, isAuthorized: (id: string) => boolean) {
  const terminals = new Map<string, TerminalSession>();
  const streams = new Map<string, Response>();
  let cleanup: ReturnType<typeof setInterval> | undefined;

  function close(id: string) {
    closeTerminal(id);
  }

  function watchResources() {
    cleanup ??= setInterval(() => {
      for (const id of new Set([...terminals.keys(), ...streams.keys()])) {
        if (!isAuthorized(id)) close(id);
      }
      if (!terminals.size && !streams.size) { clearInterval(cleanup); cleanup = undefined; }
    }, 5000).unref();
  }

  remote.use(PREFIX, (_req, res, next) => {
    const device = res.locals.device as RemoteChatDevice;
    if (!device.workspace || !isAuthorized(device.id)) return res.status(403).json({ error: '此设备使用续聊权限配对。请在原主机生成工作区配对链接。' });
    const root = resolveInside(device.workspace.root, '');
    if ('error' in root || root.abs !== device.workspace.root || !fs.statSync(root.abs, { throwIfNoEntry: false })?.isDirectory()) {
      return res.status(409).json({ error: '原主机的工作目录已变更，请重新配对。' });
    }
    next();
  });

  const device = (res: Response) => res.locals.device as RemoteChatDevice;
  const allowed = (res: Response) => !res.destroyed && isAuthorized(device(res).id);
  const rootOf = (res: Response) => {
    if (!allowed(res)) throw new Error('工作区授权已失效，请在原主机重新配对。');
    return device(res).workspace!.root;
  };
  const relative = (req: Request) => typeof req.query.path === 'string' ? req.query.path : '';
  registerWorkspaceGit(remote, PREFIX + '/git', rootOf, res => device(res).workspace!.sessionId);

  remote.get(`${PREFIX}/files`, (req, res) => {
    const list = listDir(rootOf(res), relative(req));
    if ('error' in list) return res.status(404).json({ error: '目录不存在或超出工作区。' });
    res.json({ path: list.path, truncated: list.truncated, entries: list.entries.map(({ abs: _, ...entry }) => entry) });
  });

  registerWorkspaceTextEditor(remote, `${PREFIX}/file`, rootOf);

  remote.get(`${PREFIX}/git`, async (_req, res) => {
    const root = rootOf(res);
    const [status, diff] = await Promise.all([
      git(['--no-optional-locks', 'status', '--short', '--branch'], root),
      git(['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--'], root),
    ]);
    if (!status.ok) return res.status(400).json({ error: '此目录无法读取 Git 状态。' });
    res.json({ status: status.stdout.slice(0, 24_000), diff: diff.stdout.slice(0, 180_000),
      truncated: diff.stdout.length > 180_000, diffAvailable: diff.ok });
  });

  remote.post(`${PREFIX}/terminal/start`, (_req, res) => {
    const id = device(res).id;
    const existing = terminals.get(id);
    if (existing?.getState().running) return res.json(existing.getState());
    closeTerminal(id);
    // On Windows the bundled backend closes its own console without racing an
    // asynchronous console-process lookup after device revocation.
    const terminal = new TerminalSession(terminalEnvironment(process.env), { preferBundledConpty: true });
    const result = terminal.start(rootOf(res));
    if (!result.ok) return res.status(500).json({ error: result.error });
    terminals.set(id, terminal);
    watchResources();
    res.json(terminal.getState());
  });

  remote.get(`${PREFIX}/terminal/events`, (_req, res) => {
    const id = device(res).id;
    const terminal = terminals.get(id);
    if (!terminal) return res.status(404).json({ error: '请先打开终端。' });
    streams.get(id)?.end();
    streams.set(id, res);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no' });
    startSseHeartbeat(res);
    const emit = (value: object) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.writableLength > 256 * 1024) { res.destroy(); return; }
      res.write(`data: ${JSON.stringify(value)}\n\n`);
    };
    emit({ kind: 'snapshot', text: terminal.getOutput(), state: terminal.getState() });
    const detachData = terminal.onData(text => emit({ kind: 'data', text }));
    const detachState = terminal.onState(state => emit({ kind: 'state', state }));
    res.on('close', () => {
      detachData();
      detachState();
      if (streams.get(id) === res) streams.delete(id);
    });
  });

  remote.post(`${PREFIX}/terminal/input`, express.json({ limit: '120kb' }), (req, res) => {
    if (!allowed(res)) return res.sendStatus(403);
    const terminal = terminals.get(device(res).id);
    if (!terminal?.getState().running) return res.status(409).json({ error: '终端已结束。' });
    const { text, cols, rows } = req.body ?? {};
    if (typeof text === 'string' && text.length <= 16_384) terminal.write(text);
    else if (Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && cols <= 500 && rows > 0 && rows <= 200) {
      terminal.resize(cols, rows);
    } else return res.status(400).json({ error: '无效的终端输入。' });
    res.json({ ok: true });
  });

  function closeTerminal(id: string) {
    streams.get(id)?.end();
    streams.delete(id);
    terminals.get(id)?.kill();
    terminals.delete(id);
  }
  remote.post(`${PREFIX}/terminal/stop`, (_req, res) => {
    closeTerminal(device(res).id);
    res.json({ ok: true });
  });

  return {
    close,
    closeAll: () => {
      clearInterval(cleanup);
      cleanup = undefined;
      for (const id of new Set([...terminals.keys(), ...streams.keys()])) close(id);
    },
  };
}
