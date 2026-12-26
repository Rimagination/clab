import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_ANTIGRAVITY_PROXY, type AntigravityProxySettings, type AntigravityProxyTestResult } from '../../shared/antigravity-proxy.js';
import { dataDirPath } from '../paths.js';

const exec = promisify(execFile);
const GOOGLE_AUTH_URL = 'https://oauth2.googleapis.com/token';
const settingsPath = path.join(dataDirPath, 'antigravity-proxy.json');
const localBypass = ['localhost', '127.0.0.1', '::1'];
const proxyKeys = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];

export function parseAntigravityProxyAddress(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 512) return;
  try {
    const url = new URL(input.trim());
    if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* Invalid URL. */ }
}

export function parseAntigravityProxySettings(input: unknown):
  { settings: AntigravityProxySettings } | { error: 'invalid-mode' | 'invalid-address' | 'invalid-bypass' } {
  const { mode, address, bypass } = (input ?? {}) as Partial<AntigravityProxySettings>;
  if (mode !== 'auto' && mode !== 'direct' && mode !== 'custom') return { error: 'invalid-mode' };
  const proxy = address === '' || address === undefined ? '' : parseAntigravityProxyAddress(address);
  if (proxy === undefined || (mode === 'custom' && !proxy)) return { error: 'invalid-address' };
  if (typeof bypass !== 'string' || bypass.length > 1024) return { error: 'invalid-bypass' };
  const rules = bypass.split(/[\s,]+/).filter(Boolean);
  if (rules.some(rule => !/^[a-z\d.*:/[\]_-]+$/i.test(rule))) return { error: 'invalid-bypass' };
  return { settings: { mode, address: proxy, bypass: [...new Set(rules)].join(', ') } };
}

export function loadAntigravityProxySettings(): AntigravityProxySettings {
  try {
    const result = parseAntigravityProxySettings(JSON.parse(fs.readFileSync(settingsPath, 'utf8')));
    if ('settings' in result) return result.settings;
  } catch { /* The settings file is optional. */ }
  return { ...DEFAULT_ANTIGRAVITY_PROXY };
}

export function saveAntigravityProxySettings(settings: AntigravityProxySettings): void {
  fs.mkdirSync(dataDirPath, { recursive: true });
  const stage = `${settingsPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(stage, JSON.stringify(settings, null, 2), { mode: 0o600 });
    fs.renameSync(stage, settingsPath);
  } finally {
    try { fs.unlinkSync(stage); } catch { /* Renamed successfully or was never created. */ }
  }
}

/** Go 的 ACP 进程读取代理环境变量，Windows 浏览器则读取系统代理。 */
export async function antigravityNetworkEnv(env: NodeJS.ProcessEnv, settings = loadAntigravityProxySettings()): Promise<NodeJS.ProcessEnv> {
  const automatic = settings.mode === 'auto';
  const inherited = automatic ? await withSystemHttpsProxy(env, new URL(GOOGLE_AUTH_URL)) : env;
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

/** Curl reports the CONNECT response separately from the Google response, including on failure. */
async function probeGoogle(env: NodeJS.ProcessEnv, proxy?: string) {
  let output: string;
  try {
    const { stdout } = await exec(process.platform === 'win32' ? 'curl.exe' : 'curl', [
      '--disable', '--silent', '--head', '--max-time', '4', '--output', process.platform === 'win32' ? 'NUL' : '/dev/null',
      ...(proxy ? ['--proxy', proxy, '--noproxy', ''] : []),
      '--write-out', '%{http_connect} %{http_code}', GOOGLE_AUTH_URL,
    ], { env: { ...env, ALL_PROXY: undefined, all_proxy: undefined }, windowsHide: true, timeout: 5500, maxBuffer: 4096 });
    output = stdout;
  } catch (error) {
    const failure = error as { code?: number | string; killed?: boolean; stdout?: string };
    if (!failure.killed && typeof failure.code !== 'number') return null;
    output = failure.stdout ?? '';
  }
  const [connect = 0, status = 0] = (output.trim().match(/^(\d{3}) (\d{3})$/)?.slice(1) ?? []).map(Number);
  return { connect, googleReachable: status >= 200 && status < 500 && status !== 407 };
}

/** 匿名 HEAD 可以验证 Google 可达性，OAuth 不需要在这里实际登录。 */
export async function googleLoginUnreachable(env: NodeJS.ProcessEnv): Promise<boolean> {
  const result = await probeGoogle(env);
  return result !== null && !result.googleReachable;
}

export async function testAntigravityProxy(proxy: string): Promise<AntigravityProxyTestResult> {
  const result = await probeGoogle(process.env, proxy);
  if (!result) return 'test-unavailable';
  if (result.connect < 200 || result.connect === 401 || result.connect === 407) return 'proxy-unreachable';
  return result.connect < 300 && result.googleReachable ? 'connected' : 'google-unreachable';
}

export const ANTIGRAVITY_GOOGLE_CONNECTION_ERROR = 'Antigravity 连接 Google 登录服务超时或失败，请检查网络或代理后重试。';
