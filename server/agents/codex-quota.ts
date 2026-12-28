import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import type { QuotaPool, QuotaReading, QuotaWindow } from '../../shared/agent-quota.js';
import { resolveCodexBinary } from './adapters/codex-sdk.js';
import { isUnresolvedShim, resolveAnyLaunchTarget } from './probe.js';

interface RateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface RateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null;
}

interface RateLimitResponse {
  rateLimits?: RateLimitSnapshot;
  rateLimitsByLimitId?: Record<string, RateLimitSnapshot> | null;
}

function normalizeWindow(raw?: RateLimitWindow | null): QuotaWindow | null {
  if (typeof raw?.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return null;
  const reset = typeof raw.resetsAt === 'number' && raw.resetsAt > 0
    ? new Date(raw.resetsAt * 1000)
    : null;
  return {
    remainingPercent: Math.max(0, Math.min(100, 100 - raw.usedPercent)),
    durationMinutes: typeof raw.windowDurationMins === 'number' && raw.windowDurationMins > 0
      ? raw.windowDurationMins
      : null,
    resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
  };
}

function normalizeLimits(result?: RateLimitResponse): QuotaReading {
  const snapshots = new Map(Object.entries(result?.rateLimitsByLimitId ?? {}));
  const main = result?.rateLimits;
  // Older Codex versions only return the primary bucket. Newer versions may return it twice.
  if (main && !snapshots.has(main.limitId ?? 'codex')) {
    snapshots.set(main.limitId ?? 'codex', main);
  }
  const pools: QuotaPool[] = [];
  for (const [id, snapshot] of snapshots) {
    const windows = [normalizeWindow(snapshot?.primary), normalizeWindow(snapshot?.secondary)]
      .filter((window): window is QuotaWindow => window !== null);
    const balance = snapshot?.credits?.balance;
    const credits = !snapshot?.credits?.unlimited && typeof balance === 'string' && /^\d+(\.\d+)?$/.test(balance)
      ? balance
      : null;
    if (windows.length || credits !== null) {
      pools.push({ id, name: snapshot?.limitName ?? null, windows, credits, independent: id !== 'codex',
        ...(id !== 'codex' && {models:[id]}) });
    }
  }
  return pools.length ? { state: 'available', pools } : { state: 'no-data' };
}

async function readRateLimits(): Promise<QuotaReading> {
  const binary = await resolveCodexBinary();
  if (!binary) return { state: 'missing-cli' };
  const target = resolveAnyLaunchTarget(binary);
  if (isUnresolvedShim(target, binary)) return { state: 'missing-cli' };

  return new Promise(resolve => {
    // Use the same runtime and auth environment as Clab's Codex adapter.
    const child = spawn(target.command, [...target.prefixArgs, 'app-server'], {
      cwd: tmpdir(),
      env: { ...process.env, ...target.env },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    const timeout = setTimeout(() => finish({ state: 'read-failed' }), 12_000);
    let finished = false;
    function finish(reading: QuotaReading) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.end();
      child.kill();
      resolve(reading);
    }
    function send(message: object) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }

    child.once('error', () => finish({ state: 'missing-cli' }));
    child.once('close', () => finish({ state: 'read-failed' }));
    child.stdin.on('error', () => finish({ state: 'read-failed' }));
    lines.on('line', line => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message?.id !== 1 && message?.id !== 2 && message?.id !== 3) return;
      if (message.error) {
        const state = message.error.code === -32601 ? 'outdated-cli'
          : /\b401\b|unauthori[sz]ed/i.test(message.error.message ?? '') ? 'needs-login'
          : 'read-failed';
        finish({ state });
      } else if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (message.id === 2) {
        const account = message.result?.account;
        if (account?.type === 'chatgpt') send({ id: 3, method: 'account/rateLimits/read' });
        else if (account?.type === 'apiKey') finish({ state: 'api-key' });
        else finish({ state: account ? 'no-data' : 'needs-login' });
      } else {
        finish(normalizeLimits(message.result));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'clab', version: '1' } } });
  });
}

interface CheckedQuota {
  checkedAt: string;
  reading: QuotaReading;
}

let cache: { value: CheckedQuota; expiresAt: number } | undefined;
let inFlight: Promise<CheckedQuota> | undefined;

let lastAccount = '';
export function readCodexQuota(refresh = false, accountId = ''): Promise<CheckedQuota> {
  if (accountId !== lastAccount) {
    cache = undefined;
    inFlight = undefined;
    lastAccount = accountId;
  }
  if (inFlight) return inFlight;
  if (!refresh && cache && cache.expiresAt > Date.now()) return Promise.resolve(cache.value);
  inFlight = readRateLimits().catch((): QuotaReading => ({ state: 'read-failed' })).then(reading => {
    const now = Date.now();
    const value = { checkedAt: new Date(now).toISOString(), reading };
    const ttl = reading.state === 'available' ? 45_000 : 5_000;
    if (inFlight === task) cache = { value, expiresAt: now + ttl };
    return value;
  }).finally(() => { if (inFlight === task) inFlight = undefined; });
  const task = inFlight;
  return task;
}
