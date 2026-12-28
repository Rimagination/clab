import { createHash, createHmac } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { QuotaReading } from '../../shared/agent-quota.js';
import { activeWorkbuddyProfile } from './wbProductProfile.js';
import { readQoderCliQuota } from './quota-cli.js';
import { quotaHttpFailure, quotaJson, quotaNumber, quotaRequest, quotaResult, quotaWindow, quotaWindows } from './quota-utils.js';

function workbuddyAuthDirectories(): string[] {
  const tail = ['CodeBuddyExtension', 'Data', 'Public', 'auth'];
  if (process.platform === 'darwin') return [join(homedir(), 'Library', 'Application Support', ...tail)];
  if (process.platform !== 'win32') return [];
  return [...new Set([process.env.LOCALAPPDATA, process.env.APPDATA])]
    .filter((root): root is string => Boolean(root)).map(root => join(root, ...tail));
}

function workbuddySession(filename: string) {
  for (const dir of workbuddyAuthDirectories()) {
    const path = join(dir, filename);
    if (existsSync(path + '.logged-out')) return null;
    if (!existsSync(path)) continue;
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= 1_048_576 ? quotaJson(path) : null;
  }
  return null;
}

export async function readWorkbuddyQuota(): Promise<QuotaReading> {
  const intl = activeWorkbuddyProfile()?.region === 'intl';
  const desktop = workbuddySession(intl ? 'workbuddy-desktop-ai.info' : 'workbuddy-desktop.info');
  const auth = desktop?.auth;
  const account = desktop?.account;
  if (auth?.accessToken?.$wbEncrypted) {
    return { state: 'credential-locked', detail: 'WorkBuddy 桌面版已登录。当前版本只允许应用自身读取这份凭据。' };
  }
  const token = auth?.accessToken;
  if (typeof token !== 'string' || !token || !account?.uid
    || (typeof auth?.expiresAt === 'number' && auth.expiresAt <= Date.now())) return { state: 'needs-login' };
  const domain = typeof auth.domain === 'string' ? auth.domain : '';
  if (!domain || (intl ? !/(?:^|[./])workbuddy\.ai(?:[/:]|$)/i.test(domain)
    : !/(?:^|[./])(?:codebuddy\.cn|tencent\.com)(?:[/:]|$)/i.test(domain))) {
    return { state: 'access-denied', detail: 'WorkBuddy 当前登录区域与额度来源不一致。' };
  }
  const enterprise = String(account.enterpriseId ?? '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json', Accept: 'application/json',
    Authorization: 'Bearer ' + token, 'X-User-Id': String(account.uid), 'X-Domain': domain,
  };
  if (enterprise) {
    headers['X-Enterprise-Id'] = enterprise;
    headers['X-Tenant-Id'] = enterprise;
  }
  const origin = intl ? 'https://www.workbuddy.ai' : 'https://copilot.tencent.com';
  const endpoint = enterprise ? 'get-enterprise-user-usage' : 'get-user-resource';
  const body = enterprise ? {} : { PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3] };
  const response = await quotaRequest(origin + '/v2/billing/meter/' + endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!response.ok) return quotaHttpFailure(response.status);
  const payload: any = await response.json();
  const result = payload?.data?.data ?? payload?.data ?? payload;
  if (enterprise) {
    const usage = result?.usage ?? result;
    const used = quotaNumber(usage?.usageNum ?? usage?.usedNum ?? usage?.used);
    const total = quotaNumber(usage?.limitNum);
    if (used === null || total === null || total <= 0) return { state: 'no-data' };
    return quotaResult('workbuddy', quotaWindows([
      quotaWindow(100 * (1 - used / total), null, usage?.cycleResetTime, '组织额度'),
    ]), String(Math.max(0, total - used)));
  }
  const resources = result?.Accounts ?? result?.Response?.Data?.Accounts;
  if (!Array.isArray(resources)) return { state: 'no-data' };
  let remaining = 0;
  let capacity = 0;
  for (const resource of resources) {
    if (quotaNumber(resource?.Status ?? resource?.status) !== 0) continue;
    const total = quotaNumber(resource?.CycleCapacitySizePrecise ?? resource?.cycleCapacitySizePrecise);
    const left = quotaNumber(resource?.CycleCapacityRemainPrecise ?? resource?.cycleCapacityRemainPrecise);
    if (total === null || left === null || total < 0 || left < 0) return { state: 'no-data' };
    capacity += total;
    remaining += Math.min(left, total);
  }
  return quotaResult('workbuddy', quotaWindows([
    capacity > 0 ? quotaWindow(remaining / capacity * 100, null, null, '套餐额度') : null,
  ]), String(remaining));
}

function qoderPool(id: string, name: string, payload: any, quota: any) {
  const summary = quota?.quotaSummary ?? quota?.quota_summary ?? quota;
  const total = quotaNumber(summary?.limitValue ?? summary?.limit_value);
  const used = quotaNumber(summary?.usedValue ?? summary?.used_value ?? summary?.usageValue ?? summary?.usage_value);
  const left = quotaNumber(summary?.remainingValue ?? summary?.remaining_value)
    ?? (used !== null && total !== null ? total - used : null);
  if (total === null || total <= 0 || left === null) return [];
  const window = quotaWindow(100 * left / total, null, payload?.nextResetAt ?? payload?.next_reset_at, name);
  return window ? [{ id, name, independent:true, windows: [window], credits: String(Math.max(0, Math.min(total, left))) }] : [];
}

export async function readQoderQuota(cn: boolean, passive = false): Promise<QuotaReading> {
  // Global and CN sessions are separate; never send a credential to the other realm.
  const cookie = cn ? process.env.QODER_CN_USAGE_COOKIE : process.env.QODER_USAGE_COOKIE;
  if (!cookie?.trim()) return passive ? {state:'no-data'} : readQoderCliQuota(cn);
  const origin = cn ? 'https://qoder.com.cn' : 'https://qoder.com';
  const headers = {
    Cookie: cookie.trim(), Accept: 'application/json', Origin: origin, Referer: origin + '/account/usage',
    'X-Requested-With': 'XMLHttpRequest',
  };
  const [personal, organization] = await Promise.allSettled([
    quotaRequest(origin + '/api/v2/me/usages/big_model_credits', { headers }),
    quotaRequest(origin + '/api/v1/me/organization-shared-usages/big_model_credits', { headers }),
  ]);
  if (personal.status === 'rejected') return { state: 'read-failed' };
  if (!personal.value.ok) return quotaHttpFailure(personal.value.status);
  const data: any = await personal.value.json();
  const plan = data?.data ?? data;
  const pools = qoderPool('qoder-personal', '个人额度', plan, plan?.totalQuota ?? plan?.total_quota);
  if (organization.status === 'fulfilled' && organization.value.ok) {
    const json: any = await organization.value.json().catch(() => null);
    const team = json?.data ?? json;
    pools.push(...qoderPool('qoder-organization', '共享组织额度', team, team?.sharedQuota ?? team?.shared_quota));
  }
  return pools.length ? { state: 'available', pools } : { state: 'no-data' };
}

function opencodeAuth() {
  if (process.env.OPENCODE_AUTH_CONTENT) {
    try { return JSON.parse(process.env.OPENCODE_AUTH_CONTENT); } catch { /* use the normal config file */ }
  }
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return quotaJson(join(data, 'opencode', 'auth.json'));
}

async function readArkAgentPlan(): Promise<QuotaReading> {
  const agentKey = process.env.VOLCENGINE_AGENT_ACCESS_KEY_ID?.trim();
  const agentSecret = process.env.VOLCENGINE_AGENT_SECRET_ACCESS_KEY?.trim();
  const key = agentKey || agentSecret ? agentKey : process.env.VOLCENGINE_ACCESS_KEY_ID?.trim();
  const secret = agentKey || agentSecret ? agentSecret : process.env.VOLCENGINE_SECRET_ACCESS_KEY?.trim();
  if (!key || !secret) return {
    state: 'access-denied',
    detail: '火山方舟 Agent Plan 的额度查询需要同一账号的 OpenAPI AK/SK。现有推理 API Key 可用于聊天。',
  };

  const host = 'ark.cn-beijing.volcengineapi.com';
  const query = 'Action=GetAFPUsage&Version=2024-01-01';
  const timestamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = timestamp.slice(0, 8);
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
  const hmac = (signingKey: string | Buffer, value: string) =>
    createHmac('sha256', signingKey).update(value).digest();
  const headers: Record<string, string> = {
    'content-type': 'application/json', host, 'x-content-sha256': sha256(''), 'x-date': timestamp,
  };
  const signed = Object.keys(headers).join(';');
  const canonicalHeaders = Object.entries(headers).map(([name, value]) => name + ':' + value + '\n').join('');
  const scope = date + '/cn-beijing/ark/request';
  const canonical = ['POST', '/', query, canonicalHeaders, signed, headers['x-content-sha256']].join('\n');
  const stringToSign = ['HMAC-SHA256', timestamp, scope, sha256(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(secret, date), 'cn-beijing'), 'ark'), 'request');
  headers.Authorization = 'HMAC-SHA256 Credential=' + key + '/' + scope
    + ', SignedHeaders=' + signed + ', Signature=' + hmac(signingKey, stringToSign).toString('hex');

  const response = await quotaRequest('https://' + host + '/?' + query, { method: 'POST', headers });
  if (!response.ok) return quotaHttpFailure(response.status);
  const payload = await response.json() as {
    Result?: Record<string, { Quota?: string; Used?: string; ResetTime?: number }>;
    ResponseMetadata?: { Error?: { Code?: string } };
  };
  if (payload.ResponseMetadata?.Error) return { state: 'access-denied', detail: '方舟未授权查询此 Agent Plan。' };
  const periods = [['AFPFiveHour', 300, '5 小时'], ['AFPDaily', 1440, '每日额度'], ['AFPWeekly', 10080, '每周额度'],
    ['AFPMonthly', null, '月度额度']] as const;
  return quotaResult('ark-agent-plan', periods.flatMap(([field, minutes, label]) => {
    const entry = payload.Result?.[field];
    const capacity = quotaNumber(entry?.Quota);
    const used = quotaNumber(entry?.Used);
    const window = quotaWindow(capacity && capacity > 0 && used !== null ? 100 * (1 - used / capacity) : null,
      minutes, entry?.ResetTime, label);
    return window ? [window] : [];
  }));
}

export async function readOpenCodeQuota(): Promise<{ accountLabel: string; reading: QuotaReading }> {
  const config = quotaJson(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'opencode.json'));
  const provider = typeof config?.model === 'string' ? config.model.split('/')[0] : '';
  if (provider && provider !== 'opencode-go') {
    if (provider === 'volcengine-agent-plan') {
      return { accountLabel: '火山方舟 Agent Plan', reading: await readArkAgentPlan() };
    }
    return {
      accountLabel: 'OpenCode 配置的服务商',
      reading: { state: 'external-provider', detail: '当前模型使用其他服务商账号。请查看该服务商的额度。' },
    };
  }
  const credential = opencodeAuth()?.['opencode-go'];
  const accountLabel = 'OpenCode Go';
  if (credential?.type !== 'api' || typeof credential.key !== 'string' || !credential.key) {
    return { accountLabel, reading: { state: 'needs-login', detail: '未连接 OpenCode Go 套餐账号。' } };
  }
  const response = await quotaRequest('https://opencode.ai/inference/go/v1/usage', {
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + credential.key },
  });
  if (!response.ok) return { accountLabel, reading: quotaHttpFailure(response.status) };
  const result = await response.json() as {
    usage?: Partial<Record<'rolling' | 'weekly' | 'monthly', { percent?: number; resetsAt?: string }>>;
  };
  const quota = result?.usage;
  const windows = quotaWindows([
    quotaWindow(quota?.rolling?.percent === undefined ? null : 100 - Number(quota.rolling.percent), 300, quota?.rolling?.resetsAt),
    quotaWindow(quota?.weekly?.percent === undefined ? null : 100 - Number(quota.weekly.percent), 10080, quota?.weekly?.resetsAt),
    quotaWindow(quota?.monthly?.percent === undefined ? null : 100 - Number(quota.monthly.percent), null, quota?.monthly?.resetsAt, '月度额度'),
  ]);
  return { accountLabel, reading: quotaResult('opencode-go', windows) };
}
