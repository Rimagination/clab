import { createRequire } from 'node:module';
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { QuotaPool, QuotaReading, QuotaWindow } from '../../shared/agent-quota.js';
import { quotaModels } from '../../shared/agent-quota.js';
import { dataDirPath } from '../paths.js';
import { bundledBinary as claudeSdkBinary } from './adapters/claude-sdk.js';
import { claudeProfileEnv } from './claudeCredentials.js';
import { expandPath, findAgentExecutable, findExecutable, resolveAnyLaunchTarget, runCapture, userAgentBinDirs } from './probe.js';
import { resolveVendorComponentBinary } from './vendorComponents.js';
import { agentNetworkEnv, googleLoginUnreachable, withSystemHttpsProxy } from './agentNetwork.js';
import { quotaHttpFailure, quotaJson, quotaNumber, quotaRequest, quotaResult, quotaTime, quotaWindow } from './quota-utils.js';

const claudeProbeFlags = [
  '--setting-sources', 'user',
  '--settings', '{"disableAllHooks":true,"disableDeepLinkRegistration":"disable"}',
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '',
];

export function parseClaudeQuota(output: string): QuotaReading {
  const lines = stripVTControlCharacters(output).split(/\r?\n/).map(line => line.trim());
  const windows: QuotaWindow[] = [];
  for (const index of lines.keys()) {
    const line = lines[index];
    const label = /^(?:current session|当前会话)/i.test(line) ? '本次额度'
      : /^(?:current week|本周)/i.test(line) ? (/\bsonnet\b/i.test(line) ? 'Sonnet 周额度' : /\bopus\b/i.test(line) ? 'Opus 周额度' : '每周额度')
      : null;
    if (!label) continue;
    const section = [line, ...lines.slice(index + 1, index + 4).filter(Boolean)].join(' ');
    const pct = /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|已用)?/i.exec(section)?.[1];
    if (pct === undefined) continue;
    // The native CLI can return localized relative dates. Keep the timestamp
    // unknown unless the response itself carries an absolute, zoned date.
    const reset = /\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)\b/.exec(section)?.[0];
    const window = quotaWindow(100 - Number(pct), label === '本次额度' ? 300 : 10080, reset, label);
    if (window) windows.push({ ...window, models: quotaModels(label) });
  }
  return quotaResult('claude', windows);
}

export function claudeQuotaEnv() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const settings = quotaJson(join(configDir, 'settings.json'));
  return {configDir,env:claudeProfileEnv({ ...settings?.env, ...process.env })};
}

export async function readClaudeQuota(passive = false) {
  const {configDir,env} = claudeQuotaEnv();
  const base = env.ANTHROPIC_BASE_URL;
  if (URL.parse(base ?? '')?.origin === 'https://api.deepseek.com') {
    const token = env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim();
    return { accountLabel: 'DeepSeek API', source: 'DeepSeek API 余额', reading: await readDeepSeekBalance(token) };
  }
  return readClaudeSubscriptionQuota(configDir, base, passive);
}

export async function readDeepSeekBalance(token: string | undefined): Promise<QuotaReading> {
  if (!token) return { state: 'needs-login', detail: 'Claude Code 未配置 DeepSeek API 密钥。' };
  try {
    const response = await quotaRequest('https://api.deepseek.com/user/balance', {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    });
    if (!response.ok) return quotaHttpFailure(response.status);
    const body = await response.json() as {
      balance_infos?: Array<{ currency?: unknown; total_balance?: unknown }>;
    };
    const pools = (Array.isArray(body.balance_infos) ? body.balance_infos : []).flatMap<QuotaPool>(entry => {
      const currency = entry?.currency;
      const total = entry?.total_balance;
      if ((currency !== 'CNY' && currency !== 'USD') || typeof total !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(total)) return [];
      const amount = Number(total);
      if (!Number.isFinite(amount)) return [];
      return [{ id: 'deepseek-' + currency, name: currency, balance: { amount, currency }, windows: [], credits: null }];
    });
    return pools.length ? { state: 'available', pools } : { state: 'no-data' };
  } catch {
    return { state: 'read-failed', detail: '暂时无法连接 DeepSeek 余额接口。' };
  }
}

async function readClaudeSubscriptionQuota(configDir: string, base?: string, passive = false): Promise<QuotaReading> {
  if (typeof base === 'string' && base.trim() && !/^https:\/\/api\.anthropic\.com\/?$/i.test(base.trim())) {
    return { state: 'external-provider', detail: '本机 Claude Code 连接的是自定义服务，此账号的额度由该服务管理。' };
  }
  const oauth = quotaJson(join(configDir, '.credentials.json'))?.claudeAiOauth;
  if (typeof oauth?.accessToken === 'string' && oauth.accessToken && (!oauth.expiresAt || oauth.expiresAt > Date.now())) {
    const reading = await readClaudeSubscription(oauth.accessToken).catch(() => null);
    if (reading?.state === 'available') return reading;
    if (reading?.state === 'read-failed') return reading;
  }
  if (passive) return {state:'no-data'};
  const binary = claudeSdkBinary() ?? findExecutable('claude', [expandPath('~/.local/bin'), ...userAgentBinDirs()]);
  if (!binary) return { state: 'missing-cli' };
  const target = resolveAnyLaunchTarget(binary);
  const result = await runCapture(target, [...claudeProbeFlags, '--no-session-persistence', '-p', '--', '/usage'], {
    cwd: tmpdir(), timeoutMs: 9000,
  });
  const reading = parseClaudeQuota(result.stdout);
  if (reading.state === 'available') return reading;
  const output = result.stdout + '\n' + result.stderr;
  if (/not logged in|please (?:run )?\/login|sign in to (?:continue|claude)/i.test(output)) return { state: 'needs-login' };
  if (result.timedOut) return { state: 'read-failed', detail: 'Claude Code 的 /usage 查询超时。' };
  return { state: 'no-data', detail: 'Claude Code 的 /usage 未返回订阅额度。请核对当前登录方式和实际模型服务商。' };
}

async function readClaudeSubscription(token: string): Promise<QuotaReading> {
  const response = await quotaRequest('https://api.anthropic.com/api/oauth/usage', {
    headers: { Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json' },
  });
  if (!response.ok) return quotaHttpFailure(response.status);
  const usage = await response.json() as Record<string, { utilization?: number; resets_at?: string } | null>;
  const periods = [['five_hour', '5 小时', 300], ['seven_day', '每周额度', 10080],
    ['seven_day_sonnet', 'Sonnet 周额度', 10080], ['seven_day_opus', 'Opus 周额度', 10080]] as const;
  return quotaResult('claude', periods.flatMap(([id, label, minutes]) => {
    const used = quotaNumber(usage?.[id]?.utilization);
    const window = quotaWindow(used === null ? null : 100 - used, minutes, usage?.[id]?.resets_at, label);
    return window ? [{ ...window, id, models: quotaModels(label) }] : [];
  }));
}

declare const __filename: string | undefined;
const require = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
const qoderTrustPrompt = /do\s*you\s*trust\s*the\s*files\s*in\s*this|是否信任此文件夹/i;

// Qoder remembers trust per folder. Never grant it to the system temp folder
// or to the user's project. Keep each CLI in its own empty Clab directory.
function qoderUsageDirectory(cn: boolean) {
  try {
    mkdirSync(dataDirPath, { recursive: true, mode: 0o700 });
    const cwd = join(realpathSync.native(dataDirPath), cn ? 'qoder-cn-usage' : 'qoder-usage');
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    if (lstatSync(cwd).isDirectory() && realpathSync.native(cwd) === cwd && !readdirSync(cwd).length) return cwd;
  } catch { /* An inaccessible or redirected directory must not be trusted. */ }
}

// ConPTY startup or teardown can block a Node process on Windows. The quota
// request owns a separate bounded process, so the Clab backend stays responsive.
const nativeUsageScript = String.raw`
const { stripVTControlCharacters } = require('node:util');
const fs = require('node:fs');
const [pty, command, argsText, cwd, trustText, readyText, stopText] = process.argv.slice(1);
function safeDirectory() {
  return process.cwd() === cwd && fs.lstatSync(cwd).isDirectory() &&
    fs.realpathSync.native(cwd) === cwd && fs.readdirSync(cwd).length === 0;
}
if (!safeDirectory()) process.exit(1);
const target = require(pty).spawn(command, JSON.parse(argsText), {
  name: 'xterm-256color', cols: Math.max(160, cwd.length * 2 + 40), rows: 42, cwd,
  env: { ...process.env, TERM: 'xterm-256color' },
});
const trust = new RegExp(trustText, 'i');
const ready = new RegExp(readyText, 'i');
const stop = new RegExp(stopText, 'i');
let output = '';
let confirmed = false;
let sent = false;
let finished = false;
let focused = false;
let idle;
const deadline = setTimeout(finish, 17_000);
function finish() {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  clearTimeout(idle);
  process.stdout.write(stripVTControlCharacters(output), () => process.exit(0));
}
target.onExit(finish);
target.onData(chunk => {
  output = (output + chunk).slice(-160000);
  if (!focused && output.includes('\x1b[?1004h')) {
    focused = true;
    setTimeout(() => { if (!finished) target.write('\x1b[I'); }, 300);
  }
  const text = stripVTControlCharacters(output).replace(/\r/g, '\n');
  if (!sent && trust.test(text)) {
    // Wait for the full menu, including the selected action. Do not submit
    // Enter to a different prompt, a different path, or a second request.
    const selected = /❯\s*1\.\s*Trust folder\s*2\.\s*Don['’]t trust and exit/i.exec(text);
    // ConPTY can concatenate the end of the explanatory paragraph and the path.
    const shown = selected && text.slice(0, selected.index).trimEnd().split(/\n|\)\./).pop().trim();
    clearTimeout(idle);
    if (!confirmed && shown === cwd && safeDirectory()) {
      confirmed = true;
      output = '';
      target.write('\r');
    } else {
      idle = setTimeout(finish, 1200);
    }
  } else if (sent && stop.test(text)) {
    clearTimeout(idle);
    idle = setTimeout(finish, 400);
  } else if (!sent && ready.test(text)) {
    sent = true;
    target.write('/usage\r');
  }
});
`;

async function qoderNativeUsage(binary: string, cn: boolean, cwd: string): Promise<string> {
  const target = resolveAnyLaunchTarget(binary);
  const helper = {
    command: process.execPath, prefixArgs: ['-e', nativeUsageScript], displayPath: binary,
    env: { ...target.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
  };
  const env = await withSystemHttpsProxy(process.env, new URL(cn ? 'https://qoder.com.cn' : 'https://qoder.com'));
  const ready = /(?:\?\s*for\s*shortcuts|Type\s*a\s*message|输入消息|Ask\s*anything)/i;
  const credits = /(?:Plan Credits Used|Add-on Credits Used|Org Resource Package|套餐额度使用|附加额度使用|组织资源包)[：:\s]+[\d,.]+\s*\/\s*[\d,.]+/i;
  const args = [...target.prefixArgs, '--setting-sources', 'user', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', '{"disableAllHooks":true}'];
  const result = await runCapture(helper, [
    require.resolve('node-pty'), target.command, JSON.stringify(args), cwd,
    qoderTrustPrompt.source, ready.source, credits.source,
  ], { cwd, env, timeoutMs: 19_000 });
  return result.stdout.replace(/\r/g, '\n');
}

export function parseQoderTerminal(output: string): QuotaReading {
  if (qoderTrustPrompt.test(output)) {
    return { state: 'needs-workspace-trust', detail: '未能确认 Qoder 提示的是 Clab 专用空目录。请重试，或直接到官网查看用量。' };
  }
  const expiry = /Plan Expires At:\s*([A-Za-z]{3} \d{1,2}, \d{4}, \d\d:\d\d:\d\d GMT[+-]\d{1,2}(?::\d\d)?)/i.exec(output)?.[1];
  const creditFields = [
    ['套餐额度', /(?:Plan Credits Used|套餐额度使用)[：:\s]+([\d,.]+)\s*\/\s*([\d,.]+)/i],
    ['附加额度', /(?:Add-on Credits Used|附加额度使用)[：:\s]+([\d,.]+)\s*\/\s*([\d,.]+)/i],
    ['组织额度', /(?:Org Resource Package|组织资源包)[：:\s]+([\d,.]+)\s*\/\s*([\d,.]+)/i],
  ] as const;
  const pools = creditFields.flatMap(([label, pattern], i) => {
    const match = pattern.exec(output);
    if (!match) return [];
    const [used, total] = match.slice(1).map(value => Number(value.replace(/,/g, '')));
    if (total <= 0 || !Number.isFinite(used) || !Number.isFinite(total)) return [];
    const window = quotaWindow(100 * (total - used) / total, null, i === 0 ? expiry : null, label);
    if (!window) return [];
    if (window.resetsAt) window.boundary = 'expires';
    window.limitCount = total;
    return [{ id: 'qoder-' + i, name: label, independent: true, windows: [window], credits: String(Math.max(0, total - used)) }];
  });
  return pools.length ? { state: 'available', pools } : {
    state: 'read-failed', detail: 'Qoder CLI 已登录，但这次没有读到额度。请重试，或直接到官网查看用量。',
  };
}

export async function readQoderCliQuota(cn: boolean): Promise<QuotaReading> {
  const command = cn ? 'qoderclicn' : 'qodercli';
  const dir = cn ? '~/.qoder-cn/bin' : '~/.qoder/bin';
  const binary = findAgentExecutable({ extraPaths: [dir + '/' + command, dir] }, command);
  if (!binary) return { state: 'missing-cli', detail: '可在对应版本的 Qoder CLI 登录后读取 /usage。' };
  const cwd = qoderUsageDirectory(cn);
  if (!cwd) return { state: 'read-failed', detail: 'Clab 无法使用专用空目录查询 Qoder 额度。请在官网查看用量。' };
  const target = resolveAnyLaunchTarget(binary);
  const status = await runCapture(target, ['status', '--output', 'json'], { cwd, timeoutMs: 12_000 });
  const signedIn = /"logged_in"\s*:\s*(true|false)/i.exec(status.stdout)?.[1]?.toLowerCase();
  if (signedIn === 'false') return { state: 'needs-login', detail: 'Qoder CLI 当前未登录。桌面版和 CLI 各自保存登录状态。' };
  if (signedIn !== 'true') return { state: 'read-failed', detail: '无法确认 Qoder CLI 的登录状态。' };
  const reading = parseQoderTerminal(await qoderNativeUsage(binary, cn, cwd));
  // During cold starts other CLI probes can delay the first interactive screen.
  // Retry an unreadable panel once, never an unrecognized trust prompt.
  if (reading.state !== 'read-failed' || qoderUsageDirectory(cn) !== cwd) return reading;
  return parseQoderTerminal(await qoderNativeUsage(binary, cn, cwd));
}

function agyModels(name: string) {
  return [...new Set(quotaModels(name).filter(token => ['gemini', 'claude', 'gpt'].includes(token)))];
}

export function parseAntigravityQuota(output: string): QuotaReading {
  const pools = new Map<string, QuotaPool>();
  if (output.trimStart().startsWith('{')) {
    let raw;
    try { raw = JSON.parse(output); } catch { return {state:'no-data'}; }
    const groups = raw?.command?.name === 'usage' ? raw.command.data?.groups : raw?.groups;
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!group?.name || !Array.isArray(group.buckets)) continue;
      const name = String(group.name).slice(0, 160);
      const models = agyModels(String(group.description ?? '').split(/Models within this group:/i)[1] || name);
      const windows: QuotaWindow[] = [];
      for (const b of group.buckets) {
        if (!b?.id || windows.some(w => w.id === b.id)) continue;
        const left = quotaNumber(b.remaining_fraction ?? b.remainingFraction);
        const count = quotaNumber(b.remaining_count ?? b.remainingCount);
        const limit = quotaNumber(b.limit_count ?? b.limitCount ?? b.total_count);
        const fraction = left ?? (count != null && limit && limit > 0 ? count / limit : null);
        if (fraction == null || fraction < 0 || fraction > 1) continue;
        const reset = quotaTime(b.reset_time ?? b.resetTime);
        const minutes = b.window === 'weekly' ? 10080 : b.window === '5h' ? 300 : null;
        const w = quotaWindow(100 * fraction, minutes, reset && Date.parse(reset) > 0 ? reset : null);
        if (w) windows.push({...w, id:String(b.id), remainingCount:count ?? undefined, limitCount:limit ?? undefined});
      }
      const id = 'agy:' + String(group.id ?? name);
      if (windows.length) pools.set(id, { id, name, windows, credits:null, models, independent:true });
    }
    if (!pools.size && typeof raw?.response === 'string' && !raw.response.trimStart().startsWith('{')) output = raw.response;
  }
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    const [group, period, percent, reset] = line.split('\t').map(field => field.trim());
    if (!group || !percent?.endsWith('%')) continue;
    const minutes = period === 'Weekly Limit Remaining' ? 10080 : period === 'Five Hour Limit Remaining' ? 300 : null;
    if (minutes === null) continue;
    // The CLI prints the Unix epoch when a bucket has no scheduled reset.
    const resetsAt = quotaTime(reset);
    const window = quotaWindow(percent.slice(0, -1), minutes,
      resetsAt && Date.parse(resetsAt) > 0 ? resetsAt : null);
    if (!window) continue;
    let pool = pools.get(group);
    if (!pool) {
      pool = { id: 'agy:' + group, name: group, models: agyModels(group), independent:true, windows: [], credits: null };
      pools.set(group, pool);
    }
    pool.windows.push(window);
  }
  return pools.size ? { state: 'available', pools: [...pools.values()] }
    : { state: 'no-data', detail: 'Antigravity CLI 的 /usage 未返回可读额度。' };
}

export async function readAntigravityQuota(binaryPath?: string, passive = false): Promise<QuotaReading> {
  const binary = resolveVendorComponentBinary('antigravity') ?? binaryPath
    ?? findExecutable('agy', [expandPath('%LOCALAPPDATA%\\agy\\bin'), expandPath('~/.local/bin'), ...userAgentBinDirs()]);
  if (!binary) return { state: 'missing-cli', detail: '需要能运行的 Antigravity CLI 或已下载的 Clab 运行组件。' };
  const target = resolveAnyLaunchTarget(binary);
  const env = await agentNetworkEnv('antigravity', { ...process.env, ...target.env });
  const help = await runCapture(target, ['usage', '--help'], { cwd: tmpdir(), env, timeoutMs: 3000 });
  const json = /\busage \[flags\]/i.test(help.stdout + help.stderr) && /--json\b/.test(help.stdout + help.stderr);
  if (!json && passive) return {state:'no-data'};
  const args = json ? ['usage', '--json'] : ['--print-timeout', '10s', '--print', '/usage'];
  const result = await runCapture(target, args, { cwd: tmpdir(), env, timeoutMs: 14_000 });
  const reading = parseAntigravityQuota(result.stdout);
  if (reading.state === 'available') return reading;
  if (!result.timedOut && /not signed in|not logged in|sign in to antigravity|authentication required/i.test(result.stdout + '\n' + result.stderr)) {
    if (await googleLoginUnreachable(env)) return { state: 'read-failed', detail: '暂时无法连接 Google 登录服务。' };
    return { state: 'needs-login', detail: 'Antigravity CLI 当前未登录。' };
  }
  if (result.code === 0) return reading;
  return { state: 'read-failed', detail: result.timedOut ? 'Antigravity 额度查询超时。' : 'Antigravity CLI 暂时无法查询额度。' };
}
