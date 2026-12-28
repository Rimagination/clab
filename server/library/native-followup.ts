import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Express, Response } from 'express';
import { TerminalSession } from '../../electron/terminal.js';
import { canInspectNative, type NativeActivity, type NativeAgent } from '../../shared/native-activity.js';
import { resolveCodexBinary } from '../agents/adapters/codex-sdk.js';
import { bundledBinary as claudeBinary } from '../agents/adapters/claude-sdk.js';
import { expandPath, findExecutable, resolveAnyLaunchTarget, runCapture, userAgentBinDirs, type LaunchTarget } from '../agents/probe.js';
import { localManagement } from '../local-access.js';
import { terminalEnvironment } from '../remote-workspace.js';
import { startSseHeartbeat } from '../sse-heartbeat.js';

type Entry = { item: NativeActivity; filename: string; root: string; inode: number; generation: object; turn?: string };
type Action = { kind: 'queue'; target: LaunchTarget } |
  { kind: 'attach'; target: LaunchTarget; job: string; pid: number; startedAt: number };
type Check = (entry: Entry) => Promise<Action | undefined>;
type Ticket = { entry: Entry; action: Action; until: number };
const uuid = (item: NativeActivity) => item.id.slice(item.agent.length + 1);
const sameSession = (expected: Entry, actual: Entry) => expected.filename === actual.filename
  && expected.inode === actual.inode && expected.generation === actual.generation && expected.turn === actual.turn;

// An exact match in the local Codex index prevents forwarding a transcript
// imported from another machine to a different local thread.
export function indexedThread(entry: Entry) {
  let index: DatabaseSync | undefined;
  try {
    const base = process.env.CODEX_SQLITE_HOME || path.dirname(entry.root);
    index = new DatabaseSync(path.join(base, 'state_5.sqlite'), { readOnly: true });
    const row = index.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(uuid(entry.item));
    return typeof row?.rollout_path === 'string' && path.isAbsolute(row.rollout_path)
      && realpathSync(row.rollout_path) === realpathSync(entry.filename);
  } catch { return false; }
  finally { index?.close(); }
}

// "claude attach" accepts fuzzy names and can restart a stopped job.
// Only use a unique, live background job with an exact UUID and process.
export function backgroundJob(output: string, id: string, failedTurn = false) {
  const rows = JSON.parse(output);
  if (!Array.isArray(rows)) return;
  const matches = rows.filter(r => r?.sessionId === id);
  const job = matches[0];
  if (matches.length !== 1 || job.kind !== 'background' || typeof job.id !== 'string'
      || !/^[a-f0-9]{8,32}$/i.test(job.id) || rows.filter(r => r?.id === job.id).length !== 1
      || (failedTurn ? job.state !== 'failed' || job.status !== 'idle'
        : !['working', 'blocked'].includes(job.state) || !['waiting', 'busy'].includes(job.status))
      || !Number.isSafeInteger(job.pid) || job.pid <= 0
      || !Number.isSafeInteger(job.startedAt) || job.startedAt <= 0) return;
  return { job: String(job.id), pid: Number(job.pid), startedAt: Number(job.startedAt) };
}

async function discover(entry: Entry): ReturnType<Check> {
  const { item, root } = entry;
  if (item.agent === 'codex') {
    if (item.state === 'waiting' || !entry.turn || !indexedThread(entry)) return;
    const binary = findExecutable(process.platform === 'win32' ? 'codex.exe' : 'codex') ?? await resolveCodexBinary();
    if (!binary) return;
    const target = resolveAnyLaunchTarget(binary);
    // Don't pass a user's message through a shell shim.
    if (!path.isAbsolute(target.command) || (process.platform === 'win32' && !/\\codex\.exe$/i.test(target.command))) return;
    const help = await runCapture(target, ['queue', '--help'], { cwd: homedir(), timeoutMs: 4500 });
    if (help.code === 0 && help.stdout.includes('--thread') && help.stdout.includes('--message')) return { kind: 'queue', target };
    return;
  }
  const home = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'));
  if (realpathSync(root) !== realpathSync(path.join(home, 'projects'))) return;
  const cli = findExecutable('claude', [expandPath('~/.local/bin'), ...userAgentBinDirs()]) ?? claudeBinary();
  if (!cli) return;
  const target = resolveAnyLaunchTarget(cli);
  const list = await runCapture(target, ['agents', '--json'], { cwd: homedir(), timeoutMs: 5500 });
  if (list.code !== 0 || list.timedOut) return;
  const job = backgroundJob(list.stdout, uuid(item), item.state === 'failed');
  if (!job) return;
  // An exited process may still appear in the CLI snapshot. Signal 0 only
  // checks liveness. Never use attach as a way of starting a stopped job.
  try { process.kill(job.pid, 0); } catch { return; }
  return { kind: 'attach', target, ...job };
}

type Attachment = { id: string; terminal: TerminalSession; close: () => void };
export function registerNativeFollowup(app: Express, base: string, current: (id: string) => Promise<Entry | undefined>,
  check: Check = discover, run = runCapture) {
  const tickets = new Map<string, Ticket>();
  const sent = new Map<string, number>();
  const attached = new Map<string, Attachment>();
  const valid = (entry?: Entry): entry is Entry => !!entry && canInspectNative(entry.item);
  const stale = (res: Response) => res.status(409).json({ error: 'changed' });
  function cleanup() {
    for (const [key, ticket] of tickets) if (ticket.until <= Date.now()) tickets.delete(key);
    for (const [key, until] of sent) if (until <= Date.now()) sent.delete(key);
  }

  app.post(base + '/inspect', localManagement, async (req, res) => {
    const entry = await current(req.body?.id);
    if (!valid(entry)) return stale(res);
    const action = await check(entry).catch(() => undefined);
    if (!action) return res.json({ kind: 'readonly' });
    cleanup();
    if (tickets.size >= 128) return res.status(429).end();
    const ticket = randomUUID();
    tickets.set(ticket, { action, entry, until: Date.now() + 180000 });
    res.json({ ticket, kind: action.kind, pid: action.kind === 'attach' ? action.pid : undefined });
  });

  // Consume before the first await. Lost responses never replay an action.
  async function take(key: string, kind: Action['kind']) {
    const ticket = tickets.get(key);
    if (!ticket || ticket.action.kind !== kind) return;
    tickets.delete(key);
    if (ticket.until <= Date.now()) return;
    const { entry, action } = ticket;
    const fresh = await current(entry.item.id);
    if (!valid(fresh) || !sameSession(entry, fresh)) return;
    const latest = await check(fresh).catch(() => undefined);
    if (!latest || latest.kind !== action.kind || latest.target.command !== action.target.command ||
        JSON.stringify(latest.target.prefixArgs) !== JSON.stringify(action.target.prefixArgs)) return;
    if (action.kind === 'attach' && latest.kind === 'attach' &&
        (action.job !== latest.job || action.pid !== latest.pid || action.startedAt !== latest.startedAt)) return;
    const final = await current(entry.item.id);
    if (!valid(final) || !sameSession(entry, final)) return;
    if ((entry.item.state === 'failed') !== (final.item.state === 'failed')) return;
    if (kind === 'queue' && final.item.state === 'waiting') return;
    return { action, item: final.item };
  }

  app.post(base + '/queue', localManagement, async (req, res) => {
    const { text, ticket } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 || text.includes('\0')) return res.sendStatus(400);
    const request = await take(ticket, 'queue');
    if (!request || request.action.kind !== 'queue') return stale(res);
    const { item, action } = request;
    const digest = createHash('sha256').update(item.id).update(text.trim()).digest('hex');
    if ((sent.get(digest) ?? 0) > Date.now()) return res.status(409).json({ error: 'duplicate' });
    sent.set(digest, Date.now() + 180000);
    const result = await run(action.target, ['queue', '--thread', uuid(item), '--message', text],
      { timeoutMs: 12000, cwd: homedir() }).catch(() => undefined);
    if (!result || result.code !== 0 || result.timedOut) return res.status(502).json({ error: 'uncertain' });
    res.json({ queued: true });
  });

  app.post(base + '/attach', localManagement, async (req, res) => {
    const request = await take(req.body?.ticket, 'attach');
    if (!request || request.action.kind !== 'attach' || res.destroyed) return stale(res);
    const { item, action } = request;
    if (attached.size >= 4 || [...attached.values()].some(a => a.id === item.id)) return stale(res);
    const env = terminalEnvironment(process.env);
    if (process.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
    const terminal = new TerminalSession({ ...env, ...action.target.env }, { preferBundledConpty: true });
    if (!terminal.attachClaude(homedir(), action.target.command, action.target.prefixArgs, action.job)) return res.sendStatus(503);
    const token = randomUUID();
    const close = () => {
      if (!attached.delete(token)) return;
      terminal.kill();
      res.end();
    };
    attached.set(token, { id: item.id, terminal, close });
    res.once('close', close);
    res.set('Content-Type', 'text/event-stream');
    const emit = (payload: object) => {
      if (!res.destroyed && !res.writableEnded) res.write('data: ' + JSON.stringify(payload) + '\n\n');
    };
    startSseHeartbeat(res);
    emit({ token, text: terminal.getOutput() });
    terminal.onData(text => emit({ text }));
    terminal.onState(state => { if (!state.running) close(); });
  });

  app.post(base + '/input', localManagement, (req, res) => {
    const { token, text, cols, rows } = req.body ?? {};
    const target = attached.get(token);
    if (!target?.terminal.getState().running) return stale(res);
    if (typeof text === 'string' && text.length && text.length <= 16384) target.terminal.write(text);
    else if (Number.isInteger(cols) && Number.isInteger(rows)) target.terminal.resize(cols, rows);
    else return res.sendStatus(400);
    res.sendStatus(204);
  });

  return (agent: NativeAgent) => {
    for (const [key, ticket] of tickets) if (ticket.entry.item.agent === agent) tickets.delete(key);
    if (agent === 'claude') for (const target of attached.values()) target.close();
  };
}
