import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { QuotaPool, QuotaReading, QuotaWindow } from '../../shared/agent-quota.js';
import { validateBalanceQuery, type SharedProviderWithSecret } from '../shared-providers.js';
import { quotaHttpFailure, quotaJson, quotaNumber, quotaRequest, quotaResult, quotaWindow } from './quota-utils.js';
import { readDeepSeekBalance } from './quota-cli.js';

// Per-process identities let the UI segregate samples without disclosing account identifiers.
const salt = randomBytes(32);
export const quotaIdentity = (...values: unknown[]) =>
  createHmac('sha256', salt).update(JSON.stringify(values)).digest('hex').slice(0, 24);

export function kimiUsage(body: any): QuotaReading {
  const windows: QuotaWindow[] = [];
  for (const [id, minutes, label] of [['limit_5h',300,'5 小时'],['limit_7d',10080,'每周额度'],
    ['limit_month_total',null,'月度额度']] as const) {
    const detail = body?.usages?.[id];
    const used = quotaNumber(detail?.used_ratio);
    if (used == null || used < 0) continue;
    windows.push({ ...quotaWindow(100 * (1 - Math.min(1,used)),minutes,detail.reset_time,label)!, id });
  }
  function counts(detail: any, minutes: number | null, label: string) {
    const limit = quotaNumber(detail?.limit), used = quotaNumber(detail?.used);
    if (!limit || limit < 0) return;
    const remaining = quotaNumber(detail.remaining) ?? (used == null ? null : limit - used);
    if (remaining == null || remaining < 0 || remaining > limit) return;
    const w = quotaWindow(100 * remaining / limit, minutes, detail.resetTime, label)!;
    const same = windows.find(old => old.resetsAt && old.resetsAt === w.resetsAt && (minutes == null || old.durationMinutes === minutes));
    if (same) {
      same.remainingPercent = Math.min(same.remainingPercent,w.remainingPercent);
      Object.assign(same, { remainingCount: remaining, limitCount: limit });
    } else windows.push({...w, remainingCount: remaining, limitCount: limit});
  }
  counts(body?.usage,null,'套餐额度');
  for (const item of Array.isArray(body?.limits) ? body.limits : []) {
    const factor = ({TIME_UNIT_MINUTE:1,TIME_UNIT_HOUR:60,TIME_UNIT_DAY:1440} as Record<string,number>)[item?.window?.timeUnit];
    const duration = quotaNumber(item?.window?.duration);
    if (factor && duration) counts(item.detail, duration * factor, duration * factor === 300 ? '5 小时' : '周期额度');
  }
  return quotaResult('kimi-code', windows);
}

export function miniMaxUsage(body: any): QuotaReading {
  const pools: QuotaPool[] = [];
  for (const row of Array.isArray(body?.model_remains) ? body.model_remains : []) {
    if (!row || typeof row.model_name !== 'string') continue;
    const name = row.model_name.slice(0,100);
    const windows: QuotaWindow[] = [];
    for (const [period, minutes, reset] of [['interval',300,row.end_time], ['weekly',10080,row.weekly_end_time]] as const) {
      const status = row['current_'+period+'_status'];
      if (status === 3) continue;
      const used = quotaNumber(String(row['current_'+period+'_used_percent']).replace(/%$/, ''));
      if (status !== 2 && (used == null || used < 0 || used > 100)) continue;
      const w = quotaWindow(status === 2 ? 0 : 100 - used!,minutes,reset,minutes === 300 ? '5 小时' : '每周额度');
      if (w) windows.push(w);
    }
    if (windows.length) pools.push({id:name, name, windows, credits:null, models:name === 'general' ? undefined : [name]});
  }
  return pools.length ? {state:'available',pools} : {state:'no-data'};
}

async function plan(url: string, key: string, parse: (body: unknown) => QuotaReading): Promise<QuotaReading> {
  const res = await quotaRequest(url, { headers: { Authorization: 'Bearer '+key, Accept:'application/json' } });
  return res.ok ? parse(await res.json()) : quotaHttpFailure(res.status);
}

export function kimiAccount() {
  const home = process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code');
  let region = '';
  try { region = readFileSync(join(home,'region'),'utf8').trim(); } catch { /* no CLI account */ }
  const env = process.env;
  const auth = quotaJson(join(home,'credentials','kimi-code.json'));
  const host = new URL('https://api.kimi.com');
  const key = env.KIMI_CODE_API_KEY || (region === 'mainland-cn' && !env.KIMI_CODE_OAUTH_HOST && !env.KIMI_OAUTH_HOST
    ? auth?.access_token : undefined);
  if (!key || typeof key !== 'string' || env.KIMI_CODE_BASE_URL && URL.parse(env.KIMI_CODE_BASE_URL)?.origin !== host.origin ||
      region === 'global') return;
  return {origin:host.origin,key};
}

export function miniMaxAccount() {
  const key = process.env.MINIMAX_CODING_API_KEY ||
    (process.env.MINIMAX_BASE_URL && process.env.MINIMAX_API_KEY?.startsWith('sk-cp-') ? process.env.MINIMAX_API_KEY : undefined);
  const origin = URL.parse(process.env.MINIMAX_BASE_URL || 'https://api.minimax.cn')?.origin;
  if (!key || !origin || key.startsWith('sk-api-') || !['https://api.minimax.io','https://api.minimax.cn'].includes(origin)) return;
  return {origin,key};
}

export function planReader(origin: string, key: string) {
  if (origin === 'https://api.kimi.com' || origin === 'https://api.kimi.ai')
    return () => plan(origin+'/coding/v1/usages',key,kimiUsage);
  if ((origin === 'https://api.minimax.cn' || origin === 'https://api.minimax.io') && !key.startsWith('sk-api-'))
    return () => plan(origin+'/backend/account/token_plan/remains_percent',key,miniMaxUsage);
}

export function balanceReading(body: unknown, field: string, currency: 'CNY' | 'USD'): QuotaReading {
  let value = body;
  for (const part of field.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value,part)) return {state:'no-data'};
    value = (value as Record<string,unknown>)[part];
  }
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim()))) return {state:'no-data'};
  const amount = Number(value);
  if (!Number.isFinite(amount)) return {state:'no-data'};
  return {state:'available', pools:[{id:'balance',name:currency,windows:[],credits:null,balance:{amount,currency}}]};
}

export function providerReader(p: SharedProviderWithSecret): () => Promise<QuotaReading> {
  const origin = new URL(p.baseUrl).origin;
  const query = validateBalanceQuery(p.baseUrl, p.balanceQuery);
  if (query) return async () => {
    const headers: Record<string,string> = p.protocol === 'anthropic-messages' && p.authType === 'api-key'
      ? {'x-api-key':p.key} : p.protocol === 'gemini' ? {'x-goog-api-key':p.key} : { Authorization:'Bearer '+p.key };
    const res = await quotaRequest(origin + query.path, {headers});
    return res.ok ? balanceReading(await res.json(),query.field,query.currency) : quotaHttpFailure(res.status);
  };
  if (origin === 'https://api.deepseek.com') return () => readDeepSeekBalance(p.key);
  return planReader(origin,p.key) ?? (async () => ({state:'external-provider',
    detail:'暂未提供余额。可在「API 服务商」中编辑该服务，打开「接口与协议」配置余额查询。'}));
}
