import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_AGENT_PROXY, type AgentProxySettings, type AgentProxyTestResult, type ProxyAgentId } from '../../shared/agent-proxy.js';
import { dataDirPath } from '../paths.js';

const exec = promisify(execFile);
const loginUrls = {
  antigravity: 'https://oauth2.googleapis.com/token',
  'muse-code': 'https://auth.meta.com/oauth/device/',
} satisfies Record<ProxyAgentId, string>;
const settingsFile = (id: ProxyAgentId) => path.join(dataDirPath, `${id}-proxy.json`);
const localBypass = ['localhost', '127.0.0.1', '::1'];
const proxyKeys = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];

export function parseAgentProxyAddress(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 512) return;
  try {
    const url = new URL(input.trim());
    if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* Invalid URL. */ }
}

export function parseAgentProxySettings(input: unknown):
  { settings: AgentProxySettings } | { error: 'invalid-mode' | 'invalid-address' | 'invalid-bypass' } {
  const { mode, address, bypass } = (input ?? {}) as Partial<AgentProxySettings>;
  if (mode !== 'auto' && mode !== 'direct' && mode !== 'custom') return { error: 'invalid-mode' };
  const proxy = address === '' || address === undefined ? '' : parseAgentProxyAddress(address);
  if (proxy === undefined || (mode === 'custom' && !proxy)) return { error: 'invalid-address' };
  if (typeof bypass !== 'string' || bypass.length > 1024) return { error: 'invalid-bypass' };
  const rules = bypass.split(/[\s,]+/).filter(Boolean);
  if (rules.some(rule => !/^[a-z\d.*:/[\]_-]+$/i.test(rule))) return { error: 'invalid-bypass' };
  return { settings: { mode, address: proxy, bypass: [...new Set(rules)].join(', ') } };
}

export function loadAgentProxySettings(id: ProxyAgentId): AgentProxySettings {
  try {
    const result = parseAgentProxySettings(JSON.parse(fs.readFileSync(settingsFile(id), 'utf8')));
    if ('settings' in result) return result.settings;
  } catch { /* The settings file is optional. */ }
  return { ...DEFAULT_AGENT_PROXY };
}

export function saveAgentProxySettings(id: ProxyAgentId, settings: AgentProxySettings): void {
  fs.mkdirSync(dataDirPath, { recursive: true });
  const settingsPath = settingsFile(id);
  const stage = `${settingsPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(stage, JSON.stringify(settings, null, 2), { mode: 0o600 });
    fs.renameSync(stage, settingsPath);
  } finally {
    try { fs.unlinkSync(stage); } catch { /* Renamed successfully or was never created. */ }
  }
}

/** 只设置 CLI 子进程的环境，外部浏览器继续使用自己的网络配置。 */
export async function agentNetworkEnv(id: ProxyAgentId, env: NodeJS.ProcessEnv, settings = loadAgentProxySettings(id)): Promise<NodeJS.ProcessEnv> {
  const automatic = settings.mode === 'auto';
  const inherited = automatic ? await withSystemHttpsProxy(env, new URL(loginUrls[id])) : env;
  const next = { ...inherited };
  for (const key of Object.keys(next)) {
    if (automatic ? key.toLowerCase() === 'no_proxy' : proxyKeys.includes(key.toLowerCase())) delete next[key];
  }
  const rules = (automatic ? inherited.NO_PROXY ?? inherited.no_proxy ?? '' : settings.bypass).split(/[\s,]+/).filter(Boolean);
  const bypass = settings.mode === 'direct' || rules.includes('*') ? '*' : [...new Set([...localBypass, ...rules])].join(',');
  next.NO_PROXY = bypass;
  if (process.platform !== 'win32') next.no_proxy = bypass;
  if (settings.mode === 'custom') {
    next.HTTP_PROXY = next.HTTPS_PROXY = settings.address;
    if (process.platform !== 'win32') next.http_proxy = next.https_proxy = settings.address;
  }
  return next;
}

export async function withSystemHttpsProxy(env: NodeJS.ProcessEnv, target: URL): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'win32' || env.HTTPS_PROXY || env.https_proxy) return env;
  try {
    const url = (target.origin + target.pathname).replaceAll("'", "''");
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[Net.WebRequest]::DefaultWebProxy.GetProxy([uri]'${url}').AbsoluteUri`,
    ], { windowsHide: true, timeout: 2500, maxBuffer: 4096 });
    const proxy = new URL(stdout.trim());
    if (!['http:', 'https:'].includes(proxy.protocol) || proxy.username || proxy.password ||
      proxy.origin === target.origin) return env;
    return { ...env, HTTPS_PROXY: proxy.origin };
  } catch {
    return env;
  }
}

/** 分开判断代理 CONNECT 和目标服务的匿名 HEAD 响应。401 也能证明服务可达。 */
async function probeService(url: string, env: NodeJS.ProcessEnv, proxy?: string) {
  let output: string;
  try {
    const { stdout } = await exec(process.platform === 'win32' ? 'curl.exe' : 'curl', [
      '--disable', '--silent', '--head', '--max-time', '4', '--output', process.platform === 'win32' ? 'NUL' : '/dev/null',
      ...(proxy ? ['--proxy', proxy, '--noproxy', ''] : []),
      '--write-out', '%{http_connect} %{http_code} %{redirect_url}', url,
    ], { env: { ...env, ALL_PROXY: undefined, all_proxy: undefined }, windowsHide: true, timeout: 5500, maxBuffer: 4096 });
    output = stdout;
  } catch (error) {
    const failure = error as { code?: number | string; killed?: boolean; stdout?: string };
    if (!failure.killed && typeof failure.code !== 'number') return null;
    output = failure.stdout ?? '';
  }
  const [, connect, status, redirect] = output.trim().match(/^(\d{3}) (\d{3})(?: (.*))?$/) ?? [];
  return { connect: Number(connect ?? 0), status: Number(status ?? 0), redirect };
}

function googleReachable(status: number) {
  return status >= 200 && status < 500 && status !== 407;
}

/** 匿名 HEAD 可以验证 Google 可达性，OAuth 不需要在这里实际登录。 */
export async function googleLoginUnreachable(env: NodeJS.ProcessEnv): Promise<boolean> {
  const result = await probeService(loginUrls.antigravity, env);
  return result !== null && !googleReachable(result.status);
}

type ServiceFailure = 'google-unreachable' | 'meta-login-unreachable' | 'meta-portal-unreachable' | 'meta-api-unreachable';

export function classifyProxyTest(result: Awaited<ReturnType<typeof probeService>>, failure: ServiceFailure): AgentProxyTestResult {
  if (!result) return 'test-unavailable';
  const { connect, status, redirect } = result;
  if (connect < 200 || connect === 401 || connect === 407) return 'proxy-unreachable';
  if (connect >= 300) return failure;
  if (failure === 'google-unreachable') return googleReachable(status) ? 'connected' : failure;
  // 仅明确的地区跳转能说明原因。门户也可能只返回 403，不能据此断定账号或地区。
  if (status >= 300 && status < 400 && redirect && URL.canParse(redirect)) {
    const target = new URL(redirect);
    if (target.hostname === 'dev.meta.ai' && target.pathname === '/unavailable' &&
        target.searchParams.get('reason') === 'geo') return 'meta-region-unavailable';
  }
  if (status === 403) return 'meta-access-denied';
  if (failure === 'meta-api-unreachable' && status === 401) return 'connected';
  return status >= 200 && status < 400 ? 'connected' : failure;
}

async function testService(url: string, proxy: string, failure: ServiceFailure) {
  return classifyProxyTest(await probeService(url, process.env, proxy), failure);
}

export async function testAgentProxy(id: ProxyAgentId, proxy: string): Promise<AgentProxyTestResult> {
  if (id === 'antigravity') return testService(loginUrls[id], proxy, 'google-unreachable');
  const results = await Promise.all([
    testService(loginUrls[id], proxy, 'meta-login-unreachable'),
    testService('https://dev.meta.ai/', proxy, 'meta-portal-unreachable'),
    testService('https://api.meta.ai/v1/models', proxy, 'meta-api-unreachable'),
  ]);
  if (results.includes('meta-region-unavailable')) return 'meta-region-unavailable';
  return results.find(result => result !== 'connected') ?? 'connected';
}

export const ANTIGRAVITY_GOOGLE_CONNECTION_ERROR = 'Antigravity 连接 Google 登录服务超时或失败，请检查网络或代理后重试。';
