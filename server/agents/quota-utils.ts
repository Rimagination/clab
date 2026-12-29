import { readFileSync } from 'node:fs';
import https from 'node:https';
import type { QuotaPool, QuotaReading, QuotaWindow } from '../../shared/agent-quota.js';
import { withSystemHttpsProxy } from './agentNetwork.js';

export function quotaJson(file: string) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function quotaNumber(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()))) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function quotaTime(value: unknown): string | null {
  const numeric = quotaNumber(value);
  const ms = numeric !== null && numeric >= 1e9 ? (numeric < 1e12 ? numeric * 1000 : numeric)
    : typeof value === 'string' && numeric === null ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return new Date(ms).toISOString();
}

export function quotaWindow(remaining: unknown, durationMinutes: number | null, reset: unknown, label?: string): QuotaWindow | null {
  const percent = quotaNumber(remaining);
  if (percent === null) return null;
  return { remainingPercent: Math.max(0, Math.min(100, percent)), durationMinutes, resetsAt: quotaTime(reset), ...(label ? { label } : {}) };
}

export function quotaWindows(windows: (QuotaWindow | null)[]): QuotaWindow[] {
  return windows.filter((window): window is QuotaWindow => window !== null);
}

export function quotaResult(id: string, windows: QuotaWindow[], credits: string | null = null): QuotaReading {
  const pool: QuotaPool = { id, name: null, windows, credits };
  return windows.length || credits !== null ? { state: 'available', pools: [pool] } : { state: 'no-data' };
}

export function quotaHttpFailure(status: number): QuotaReading {
  if (status === 401) return { state: 'needs-login', detail: '额度接口拒绝了当前登录凭据。' };
  if (status === 403) return { state: 'access-denied', detail: '当前账号没有此额度接口的权限。' };
  if (status === 429) return { state: 'read-failed', detail: '服务商暂时限制查询频率。' };
  return { state: 'read-failed', detail: '服务商暂时无法返回额度。' };
}

type QuotaRequestOptions = Pick<RequestInit, 'headers' | 'method'> & { body?: string };

export async function quotaRequest(url: string, options: QuotaRequestOptions = {}): Promise<Response> {
  const target = new URL(url);
  const env = await withSystemHttpsProxy(process.env, target);
  const signal = AbortSignal.timeout(8_000);
  if (!(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY)) {
    return fetch(target, { ...options, redirect: 'error', signal });
  }
  const agentOptions = { proxyEnv: env, keepAlive: false };
  const agent = new https.Agent(agentOptions);
  try {
    return await new Promise<Response>((resolve, reject) => {
      const headers = Object.fromEntries(new Headers(options.headers));
      const request = https.request(target, { headers, method: options.method, agent, signal }, async response => {
        try {
          const status = response.statusCode ?? 500;
          if (status >= 300 && status < 400) throw new Error('Unexpected quota redirect');
          let text = '';
          response.setEncoding('utf8');
          for await (const chunk of response) {
            text += chunk;
            if (text.length > 1_048_576) throw new Error('Quota response exceeds size limit');
          }
          resolve(new Response(status === 204 || status === 205 ? null : text, { status }));
        } catch (error) {
          response.destroy();
          reject(error);
        }
      });
      request.on('error', reject);
      request.end(options.body);
    });
  } finally {
    agent.destroy();
  }
}
