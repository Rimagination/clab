/**
 * ACP Registry 的搜索与受管安装（对齐 T3 Code 的接入机制）。
 *
 * ## 边界
 *
 * - 只读 ACP 官方 Registry（HTTPS），搜索缓存 5 分钟、失败退避 60 秒，
 *   失败时回退内存或磁盘缓存；prepare 永远尝试拉最新索引，失败才回退。
 * - 运行组件只装进 `data/acp-tools/<agent>/<version>/...`，不碰用户全局
 *   npm/uv 全局目录；npm/uv 通过 `--prefix` / `UV_TOOL_DIR` 指向受管目录，
 *   并校验包管理器回报的路径确实是受管目录（防忽略参数的 shim）。
 * - 归档只接受 HTTPS；流式校验下载大小与声明的 SHA-256；先列目录验证
 *   每条路径安全，再解压到临时目录，最后校验可执行文件真实路径在安装根内
 *   才原子换入；同版本安装带文件锁。
 * - 卸载只删除本应用管理的 `acp-tools/<agent>` 与对应 package receipts。
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { dataDirPath } from '../paths.js';
import {
  expandPath,
  findExecutable,
  isUnresolvedShim,
  killProcessTree,
  resolveAnyLaunchTarget,
  userAgentBinDirs,
} from './probe.js';
import { REGISTRY_BUILTIN_AGENT_MAP } from './customAcpAgents.js';

export const ACP_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
export const ACP_REGISTRY_MAX_AGENTS = 512;
export const ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH = 120;
export const ACP_REGISTRY_DEFAULT_SEARCH_LIMIT = 20;

const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;
const MAX_COMMAND_ERROR_TAIL_CHARS = 1_000;
const MAX_ARCHIVE_LISTING_BYTES = 64 * 1024 * 1024;
const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;
const REGISTRY_REQUEST_TIMEOUT_MS = 30_000;
const ARCHIVE_REQUEST_TIMEOUT_MS = 20 * 60 * 1_000;
const PACKAGE_INSTALL_TIMEOUT_MS = 20 * 60 * 1_000;
const PACKAGE_QUERY_TIMEOUT_MS = 30_000;
const EXTRACT_TIMEOUT_MS = 5 * 60 * 1_000;
const REGISTRY_SEARCH_MAX_AGE_MS = 5 * 60 * 1_000;
const REGISTRY_FAILURE_BACKOFF_MS = 60 * 1_000;
const INSTALL_LOCK_RETRY_COUNT = 300;
const INSTALL_LOCK_RETRY_DELAY_MS = 100;
const INSTALL_LOCK_STALE_MS = 5 * 60 * 1_000;
const DEFAULT_SEARCH_LIMIT = ACP_REGISTRY_DEFAULT_SEARCH_LIMIT;
const REGISTRY_ICON_PREFIX = 'https://cdn.agentclientprotocol.com/registry/';

export type AcpRegistryDistributionKind = 'binary' | 'npx' | 'uvx';
export type AcpRegistryPlatformTarget =
  | 'darwin-aarch64'
  | 'darwin-x86_64'
  | 'linux-aarch64'
  | 'linux-x86_64'
  | 'linux-aarch64-musl'
  | 'linux-x86_64-musl'
  | 'windows-aarch64'
  | 'windows-x86_64';

export type AcpRegistryErrorReason =
  | 'invalid_input'
  | 'agent_not_found'
  | 'registry_unavailable'
  | 'unsupported_platform'
  | 'unsupported_distribution'
  | 'runner_unavailable'
  | 'download_failed'
  | 'checksum_mismatch'
  | 'archive_invalid'
  | 'install_failed';

export class AcpRegistryError extends Error {
  readonly reason: AcpRegistryErrorReason;

  constructor(reason: AcpRegistryErrorReason, detail: string) {
    super(detail);
    this.name = 'AcpRegistryError';
    this.reason = reason;
  }
}

export interface AcpBinaryTarget {
  archive: string;
  cmd: string;
  sha256?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpPackageDistribution {
  package: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpRegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  authors?: string[];
  license?: string;
  website?: string;
  repository?: string;
  icon?: string;
  distribution: {
    binary?: Record<string, AcpBinaryTarget>;
    npx?: AcpPackageDistribution;
    uvx?: AcpPackageDistribution;
  };
}

export interface AcpRegistryIndex {
  version: string;
  agents: AcpRegistryAgent[];
}

export interface ResolvedRegistryDistribution {
  kind: AcpRegistryDistributionKind;
  args: string[];
  env: Record<string, string>;
  binaryTarget?: AcpBinaryTarget;
  binaryPlatformTarget?: AcpRegistryPlatformTarget;
  packageName?: string;
}

export interface AcpSearchAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  authors: string[];
  license: string | null;
  website: string | null;
  repository: string | null;
  icon: string | null;
  distribution: AcpRegistryDistributionKind;
  integrity: 'sha256' | 'registry';
  added: boolean;
}

export interface AcpPrepareResult {
  agent: AcpRegistryAgent;
  distribution: AcpRegistryDistributionKind;
  executablePath: string;
  args: string[];
  env: Record<string, string>;
}

export interface AcpPackageInstallReceipt {
  agentId: string;
  agentVersion: string;
  distribution: 'npx' | 'uvx';
  packageSpec: string;
  managerPath: string;
  binDirectory: string;
  executablePath: string;
  packageRoot?: string;
  packageVersion?: string;
}

export interface AcpRegistryResponseLike {
  ok: boolean;
  status: number;
  url?: string;
  body?: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel?(): Promise<void>;
    };
  } | null;
}

export type AcpRegistryFetch = (
  url: string,
  init?: { redirect?: 'follow'; signal?: AbortSignal; headers?: Record<string, string> }
) => Promise<AcpRegistryResponseLike>;

export interface AcpRegistryOptions {
  /** Only used by dedicated, single-install clients, never by the shared index. */
  signal?: AbortSignal;
  onDownload?: (bytes: number) => void;
  /** Built-in npm packages declare the exact CLI they expose, even when a package ships several. */
  builtinNpmCommand?: string;
  /** Only the built-in Hermes adapter needs the optional ACP dependencies. */
  builtinHermes?: boolean;
  dataDir?: string;
  registryUrl?: string;
  fetchImpl?: AcpRegistryFetch;
  now?: () => number;
  platform?: NodeJS.Platform;
  arch?: string;
  linuxLibc?: 'gnu' | 'musl';
  resolveExecutable?: (command: string) => string | undefined;
  sleep?: (ms: number) => Promise<void>;
}

export interface AcpRegistryService {
  search(input: {
    query?: string;
    limit?: number;
    addedRegistryIds?: Readonly<Record<string, string>>;
  }): Promise<{ agents: AcpSearchAgent[] }>;
  prepare(agentId: string): Promise<AcpPrepareResult>;
  uninstall(agentId: string): Promise<{ agentId: string; removed: boolean }>;
  invalidateIndex(): void;
}

const AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const PACKAGE_COMMAND_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const EXACT_RUNNER_VERSION = 'v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?';
const EXACT_NPX_PACKAGE_RE = new RegExp(
  `^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${EXACT_RUNNER_VERSION}$`,
  'i'
);
const EXACT_UVX_PACKAGE_RE = new RegExp(
  `^[a-z0-9][a-z0-9._-]*(?:@|==)${EXACT_RUNNER_VERSION}$`,
  'i'
);

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function parseBoundedStringArray(raw: unknown, maxItems: number, maxLen: number): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > maxLen) return null;
    out.push(item);
  }
  return out;
}

function parseArgEnv(raw: Record<string, unknown>): { args: string[]; env: Record<string, string> } | null {
  const args = parseBoundedStringArray(raw.args, 64, 1024);
  if (args === null) return null;
  let env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) return null;
    const entries = Object.entries(raw.env);
    if (entries.length > 256) return null;
    for (const [key, value] of entries) {
      if (typeof key !== 'string' || !key || key.length > 256) return null;
      if (typeof value !== 'string' || value.length > 1024) return null;
      env[key] = value;
    }
  }
  return { args, env };
}

function parseBinaryTarget(raw: unknown): AcpBinaryTarget | null {
  if (!isRecord(raw)) return null;
  const archive = assertHttpsUrl(raw.archive);
  if (!archive) return null;
  if (typeof raw.cmd !== 'string' || raw.cmd.length > 1024) return null;
  if (raw.sha256 !== undefined && (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256))) {
    return null;
  }
  const parsed = parseArgEnv(raw);
  if (!parsed) return null;
  return {
    archive,
    cmd: raw.cmd,
    ...(typeof raw.sha256 === 'string' ? { sha256: raw.sha256 } : {}),
    ...(raw.args !== undefined ? { args: parsed.args } : {}),
    ...(raw.env !== undefined ? { env: parsed.env } : {}),
  };
}

function parsePackageDistribution(raw: unknown, kind: 'npx' | 'uvx'): AcpPackageDistribution | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.package !== 'string' || raw.package.length > 256) return null;
  const ok = kind === 'npx' ? EXACT_NPX_PACKAGE_RE : EXACT_UVX_PACKAGE_RE;
  if (!ok.test(raw.package)) return null;
  const parsed = parseArgEnv(raw);
  if (!parsed) return null;
  return {
    package: raw.package,
    ...(raw.args !== undefined ? { args: parsed.args } : {}),
    ...(raw.env !== undefined ? { env: parsed.env } : {}),
  };
}

export function parseRegistryAgent(raw: unknown): AcpRegistryAgent | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!id || id.length > 128 || !AGENT_ID_RE.test(id)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 160) return null;
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!version || version.length > 128 || !VERSION_RE.test(version)) return null;
  if (typeof raw.description !== 'string' || raw.description.length > 1024) return null;

  let authors: string[] | undefined;
  if (raw.authors !== undefined) {
    if (!Array.isArray(raw.authors) || raw.authors.length > 16) return null;
    authors = [];
    for (const author of raw.authors) {
      if (typeof author !== 'string' || author.length > 256) return null;
      authors.push(author);
    }
  }
  if (raw.license !== undefined && (typeof raw.license !== 'string' || raw.license.length > 128)) {
    return null;
  }
  const website = raw.website !== undefined ? assertHttpsUrl(raw.website) : undefined;
  if (raw.website !== undefined && !website) return null;
  const repository = raw.repository !== undefined ? assertHttpsUrl(raw.repository) : undefined;
  if (raw.repository !== undefined && !repository) return null;
  const icon = raw.icon !== undefined ? assertHttpsUrl(raw.icon) : undefined;
  if (raw.icon !== undefined && !icon) return null;

  if (!isRecord(raw.distribution)) return null;
  const distRaw = raw.distribution;
  let binary: Record<string, AcpBinaryTarget> | undefined;
  if (distRaw.binary !== undefined) {
    if (!isRecord(distRaw.binary)) return null;
    binary = {};
    for (const [target, value] of Object.entries(distRaw.binary)) {
      const parsed = parseBinaryTarget(value);
      if (!parsed) return null;
      binary[target] = parsed;
    }
  }
  let npx: AcpPackageDistribution | undefined;
  if (distRaw.npx !== undefined) {
    const parsed = parsePackageDistribution(distRaw.npx, 'npx');
    if (!parsed) return null;
    npx = parsed;
  }
  let uvx: AcpPackageDistribution | undefined;
  if (distRaw.uvx !== undefined) {
    const parsed = parsePackageDistribution(distRaw.uvx, 'uvx');
    if (!parsed) return null;
    uvx = parsed;
  }

  return {
    id,
    name,
    version,
    description: raw.description,
    ...(authors !== undefined ? { authors } : {}),
    ...(typeof raw.license === 'string' ? { license: raw.license } : {}),
    ...(website ? { website } : {}),
    ...(repository ? { repository } : {}),
    ...(icon ? { icon } : {}),
    distribution: {
      ...(binary ? { binary } : {}),
      ...(npx ? { npx } : {}),
      ...(uvx ? { uvx } : {}),
    },
  };
}

export function parseRegistryIndex(raw: unknown): { index: AcpRegistryIndex; discarded: number } {
  if (!isRecord(raw)) {
    throw new AcpRegistryError('registry_unavailable', 'ACP Registry 返回了无效的索引结构');
  }
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!version || version.length > 128 || !VERSION_RE.test(version)) {
    throw new AcpRegistryError('registry_unavailable', 'ACP Registry 索引缺少有效版本号');
  }
  if (!Array.isArray(raw.agents) || raw.agents.length > ACP_REGISTRY_MAX_AGENTS) {
    throw new AcpRegistryError('registry_unavailable', 'ACP Registry 索引的 Agent 列表无效或超出上限');
  }
  const agents: AcpRegistryAgent[] = [];
  for (const candidate of raw.agents) {
    const parsed = parseRegistryAgent(candidate);
    if (parsed) agents.push(parsed);
  }
  return { index: { version, agents }, discarded: raw.agents.length - agents.length };
}

export function parseRegistryIndexText(text: string): { index: AcpRegistryIndex; discarded: number } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AcpRegistryError('registry_unavailable', 'ACP Registry 返回的索引不是合法 JSON');
  }
  return parseRegistryIndex(raw);
}

export function resolveRegistryPlatformTarget(
  platform: NodeJS.Platform | string,
  architecture: string,
  linuxLibc: 'gnu' | 'musl' | undefined
): AcpRegistryPlatformTarget | undefined {
  const os =
    platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : platform === 'win32' ? 'windows' : undefined;
  const arch = architecture === 'arm64' ? 'aarch64' : architecture === 'x64' ? 'x86_64' : undefined;
  if (!os || !arch) return undefined;
  const libc = os === 'linux' && linuxLibc === 'musl' ? '-musl' : '';
  return `${os}-${arch}${libc}` as AcpRegistryPlatformTarget;
}

export function resolvePlatformTargetCandidates(
  target: AcpRegistryPlatformTarget | undefined
): AcpRegistryPlatformTarget[] {
  if (!target) return [];
  // Windows 11 ARM 没有原生构建时可以回退到 x86_64
  if (target === 'windows-aarch64') return ['windows-aarch64', 'windows-x86_64'];
  return [target];
}

export function normalizeRegistryCommandPath(command: string): string[] | undefined {
  const normalized = command.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  const segments = normalized.split('/').filter(segment => segment.length > 0);
  if (
    segments.length === 0 ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    segments.some(segment => segment === '.' || segment === '..')
  ) {
    return undefined;
  }
  return segments;
}

export function validateArchiveEntries(output: string): boolean {
  return output
    .split(/\r?\n/)
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
    .every(entry => entry === './' || normalizeRegistryCommandPath(entry) !== undefined);
}

export type ArchiveKind = 'raw' | 'tar_bz2' | 'tar_gz' | 'zip';

export function archiveKind(url: string): ArchiveKind {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')) return 'tar_gz';
  if (pathname.endsWith('.tar.bz2') || pathname.endsWith('.tbz2')) return 'tar_bz2';
  if (pathname.endsWith('.zip')) return 'zip';
  return 'raw';
}

function archiveFileName(kind: ArchiveKind): string {
  switch (kind) {
    case 'tar_gz':
      return 'agent.tar.gz';
    case 'tar_bz2':
      return 'agent.tar.bz2';
    case 'zip':
      return 'agent.zip';
    case 'raw':
      return 'agent.bin';
  }
}

export function parseNpxPackageSpec(packageSpec: string): { name: string; version: string } {
  const separator = packageSpec.lastIndexOf('@');
  return {
    name: packageSpec.slice(0, separator),
    version: packageSpec.slice(separator + 1).replace(/^v/i, ''),
  };
}

export function parseUvxPackageSpec(packageSpec: string): { name: string; version: string } {
  const equalsSeparator = packageSpec.lastIndexOf('==');
  const separator = equalsSeparator >= 0 ? equalsSeparator : packageSpec.lastIndexOf('@');
  const separatorLength = equalsSeparator >= 0 ? 2 : 1;
  return {
    name: packageSpec.slice(0, separator),
    version: packageSpec.slice(separator + separatorLength).replace(/^v/i, ''),
  };
}

export function packageCommandCandidates(agentId: string, packageName: string): string[] {
  const unscoped = packageName.split('/').pop() ?? packageName;
  return Array.from(
    new Set(
      [agentId, unscoped, unscoped.replace(/-acp$/, '')].filter(name => PACKAGE_COMMAND_NAME_RE.test(name))
    )
  );
}

export function npmCommandName(
  agentId: string,
  packageName: string,
  bin: string | Record<string, string>
): string | undefined {
  const packageBaseName = packageName.split('/').pop() ?? packageName;
  if (typeof bin === 'string') {
    return PACKAGE_COMMAND_NAME_RE.test(packageBaseName) ? packageBaseName : undefined;
  }
  const entries = Object.entries(bin).sort(([left], [right]) => compareText(left, right));
  if (entries.length === 0) return undefined;
  if (entries.length === 1) {
    const only = entries[0]![0];
    return PACKAGE_COMMAND_NAME_RE.test(only) ? only : undefined;
  }
  if (bin[packageBaseName] !== undefined && PACKAGE_COMMAND_NAME_RE.test(packageBaseName)) {
    return packageBaseName;
  }
  if (bin[agentId] !== undefined && PACKAGE_COMMAND_NAME_RE.test(agentId)) return agentId;
  return new Set(entries.map(([, commandPath]) => commandPath)).size === 1 &&
    PACKAGE_COMMAND_NAME_RE.test(entries[0]![0])
    ? entries[0]![0]
    : undefined;
}

export function searchRank(agent: AcpRegistryAgent, query: string): number | undefined {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return 100;

  const id = agent.id.toLowerCase();
  const name = agent.name.toLowerCase();
  const authors = (agent.authors ?? []).join(' ').toLowerCase();
  const description = agent.description.toLowerCase();
  const terms = normalized.split(/\s+/);
  if (id === normalized || name === normalized) return 0;
  if (id.startsWith(normalized) || name.startsWith(normalized)) return 10;

  const identityTokens = `${id} ${name}`.split(/[^a-z0-9]+/).filter(Boolean);
  if (terms.every(term => identityTokens.some(token => token.startsWith(term)))) return 20;
  if (terms.every(term => id.includes(term) || name.includes(term))) return 30;
  if (terms.every(term => authors.includes(term))) return 40;
  if (terms.every(term => `${id} ${name} ${authors} ${description}`.includes(term))) return 50;
  return undefined;
}

export function rankRegistryAgents(
  agents: readonly AcpRegistryAgent[],
  query: string
): Array<{ agent: AcpRegistryAgent; rank: number }> {
  const ranked: Array<{ agent: AcpRegistryAgent; rank: number }> = [];
  for (const agent of agents) {
    const rank = searchRank(agent, query);
    if (rank !== undefined) ranked.push({ agent, rank });
  }
  ranked.sort(
    (left, right) =>
      left.rank - right.rank ||
      compareText(left.agent.name.toLowerCase(), right.agent.name.toLowerCase()) ||
      compareText(left.agent.id, right.agent.id)
  );
  return ranked;
}

export function resolveRegistryDistribution(input: {
  agent: AcpRegistryAgent;
  platformTarget: AcpRegistryPlatformTarget | undefined;
  preference?: 'auto' | AcpRegistryDistributionKind;
}): ResolvedRegistryDistribution | undefined {
  const { agent, platformTarget } = input;
  let binary: AcpBinaryTarget | undefined;
  let binaryPlatformTarget: AcpRegistryPlatformTarget | undefined;
  for (const candidate of resolvePlatformTargetCandidates(platformTarget)) {
    const target = agent.distribution.binary?.[candidate];
    if (target) {
      binary = target;
      binaryPlatformTarget = candidate;
      break;
    }
  }
  const preference = input.preference ?? 'auto';
  const candidates: AcpRegistryDistributionKind[] =
    preference === 'auto' ? ['binary', 'npx', 'uvx'] : [preference];
  for (const kind of candidates) {
    if (kind === 'binary' && binary) {
      return {
        kind,
        args: binary.args ?? [],
        env: binary.env ?? {},
        binaryTarget: binary,
        binaryPlatformTarget,
      };
    }
    if (kind === 'npx' && agent.distribution.npx) {
      return {
        kind,
        args: agent.distribution.npx.args ?? [],
        env: agent.distribution.npx.env ?? {},
        packageName: agent.distribution.npx.package,
      };
    }
    if (kind === 'uvx' && agent.distribution.uvx) {
      return {
        kind,
        args: agent.distribution.uvx.args ?? [],
        env: agent.distribution.uvx.env ?? {},
        packageName: agent.distribution.uvx.package,
      };
    }
  }
  return undefined;
}

function detectLinuxLibc(): 'gnu' | 'musl' | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    if (fs.existsSync('/etc/alpine-release')) return 'musl';
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    if (report?.header?.glibcVersionRuntime) return 'gnu';
    if (fs.existsSync('/lib/ld-musl-x86_64.so.1') || fs.existsSync('/lib/ld-musl-aarch64.so.1')) {
      return 'musl';
    }
  } catch {
    /* 探测失败按 glibc 处理 */
  }
  return 'gnu';
}

function isPathInside(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(normalize(parent), normalize(child));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function samePathSync(left: string, right: string, platform: NodeJS.Platform): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  if (normalize(left) === normalize(right)) return true;
  try {
    return normalize(fs.realpathSync(left)) === normalize(fs.realpathSync(right));
  } catch {
    return false;
  }
}

function getPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env.PATH;
  return env.PATH ?? Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1];
}

function setEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform
): void {
  if (platform === 'win32') {
    for (const existing of Object.keys(env)) {
      if (existing.toLowerCase() === key.toLowerCase()) delete env[existing];
    }
  }
  env[key] = value;
}

function prependPath(
  env: NodeJS.ProcessEnv,
  directory: string,
  platform: NodeJS.Platform
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  const existing = getPathValue(env, platform) ?? '';
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const entry of [directory, ...existing.split(path.delimiter)]) {
    if (!entry) continue;
    const dedupeKey = platform === 'win32' ? entry.toLowerCase() : entry;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    parts.push(entry);
  }
  setEnvValue(next, 'PATH', parts.join(path.delimiter), platform);
  return next;
}

function stripEnvKeyCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform
): NodeJS.ProcessEnv {
  if (platform !== 'win32') return { ...env };
  return Object.fromEntries(
    Object.entries(env).filter(([existing]) => existing.toLowerCase() !== key.toLowerCase())
  );
}

function defaultResolveExecutable(command: string): string | undefined {
  return findExecutable(expandPath(command), userAgentBinDirs()) ?? undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function safeFileReadText(filePath: string, maxBytes: number): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function encodeNpmManifestBinValue(value: unknown): string | Record<string, string> | undefined {
  if (typeof value === 'string') return value.length <= 1024 ? value : undefined;
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, command] of Object.entries(value)) {
    if (!key || key.length > 128 || !PACKAGE_COMMAND_NAME_RE.test(key)) return undefined;
    if (typeof command !== 'string' || command.length > 1024) return undefined;
    out[key] = command;
  }
  return out;
}

function parseNpmManifest(text: string): { name: string; version: string; bin: string | Record<string, string> } | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  if (typeof raw.name !== 'string' || typeof raw.version !== 'string') return undefined;
  const bin = encodeNpmManifestBinValue(raw.bin);
  if (bin === undefined) return undefined;
  return { name: raw.name, version: raw.version, bin };
}

function parsePackageInstallReceipt(text: string): AcpPackageInstallReceipt | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  if (typeof raw.agentId !== 'string' || typeof raw.agentVersion !== 'string') return undefined;
  if (raw.distribution !== 'npx' && raw.distribution !== 'uvx') return undefined;
  if (typeof raw.packageSpec !== 'string' || typeof raw.managerPath !== 'string') return undefined;
  if (typeof raw.binDirectory !== 'string' || typeof raw.executablePath !== 'string') return undefined;
  if (raw.packageRoot !== undefined && typeof raw.packageRoot !== 'string') return undefined;
  if (raw.packageVersion !== undefined && typeof raw.packageVersion !== 'string') return undefined;
  return {
    agentId: raw.agentId,
    agentVersion: raw.agentVersion,
    distribution: raw.distribution,
    packageSpec: raw.packageSpec,
    managerPath: raw.managerPath,
    binDirectory: raw.binDirectory,
    executablePath: raw.executablePath,
    ...(raw.packageRoot !== undefined ? { packageRoot: raw.packageRoot } : {}),
    ...(raw.packageVersion !== undefined ? { packageVersion: raw.packageVersion } : {}),
  };
}

function abortReasonError(reason: 'registry_unavailable' | 'download_failed', message: string): AcpRegistryError {
  return new AcpRegistryError(reason, message);
}

function withAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  makeError: () => AcpRegistryError
): Promise<T> {
  if (signal.aborted) return Promise.reject(makeError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export function createAcpRegistry(options: AcpRegistryOptions = {}): AcpRegistryService & {
  resolveBuiltin: (id: string) => Promise<AcpRegistryAgent>;
  stageBuiltin: (agent: AcpRegistryAgent) => Promise<AcpPrepareResult>;
} {
  const dataDir = options.dataDir ?? dataDirPath;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const resolveExecutable = options.resolveExecutable ?? defaultResolveExecutable;
  const fetchImpl: AcpRegistryFetch =
    options.fetchImpl ??
    ((url, init) =>
      fetch(url, init as never) as unknown as Promise<AcpRegistryResponseLike>);
  const registryUrl = options.registryUrl ?? ACP_REGISTRY_URL;

  const registryDirectory = path.join(dataDir, 'acp-registry');
  const registryCachePath = path.join(registryDirectory, 'registry.json');
  const packageReceiptsDirectory = path.join(registryDirectory, 'package-installs');
  const toolsDir = path.join(dataDir, 'acp-tools');
  const platformTarget = resolveRegistryPlatformTarget(
    platform,
    arch,
    platform === 'linux' ? options.linuxLibc ?? detectLinuxLibc() : undefined
  );

  let index: AcpRegistryIndex | undefined;
  let fetchedAtMs: number | undefined;
  let failedAtMs: number | undefined;
  let inflight: Promise<{ index: AcpRegistryIndex; changed: boolean }> | null = null;
  let diskCacheLoaded = false;
  let diskCache: AcpRegistryIndex | undefined;

  const agentLocks = new Map<string, Promise<void>>();

  const withAgentLock = async <T>(agentId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = agentLocks.get(agentId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(fn);
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    agentLocks.set(agentId, tail);
    try {
      return await result;
    } finally {
      if (agentLocks.get(agentId) === tail) agentLocks.delete(agentId);
    }
  };

  const agentInstallRoot = (agent: AcpRegistryAgent): string =>
    path.join(toolsDir, agent.id, encodeURIComponent(agent.version));

  const packageInstallRoot = (agent: AcpRegistryAgent, distribution: 'npx' | 'uvx'): string =>
    path.join(agentInstallRoot(agent), distribution === 'npx' ? 'npm' : 'python');

  const packageBinDirectory = (agent: AcpRegistryAgent, distribution: 'npx' | 'uvx'): string =>
    distribution === 'npx' && platform === 'win32'
      ? packageInstallRoot(agent, distribution)
      : path.join(packageInstallRoot(agent, distribution), 'bin');

  const packageReceiptPath = (
    agentId: string,
    distribution: 'npx' | 'uvx',
    managerPath: string
  ): string => {
    const digest = createHash('sha256')
      .update(`${distribution}\0${managerPath}`)
      .digest('hex');
    return path.join(packageReceiptsDirectory, `${agentId}-${digest.slice(0, 16)}.json`);
  };

  const readDiskCache = (): AcpRegistryIndex | undefined => {
    if (diskCacheLoaded) return diskCache;
    diskCacheLoaded = true;
    try {
      const text = fs.readFileSync(registryCachePath, 'utf8');
      diskCache = parseRegistryIndexText(text).index;
    } catch {
      diskCache = undefined;
    }
    return diskCache;
  };

  const writeDiskCache = (text: string): void => {
    try {
      fs.mkdirSync(registryDirectory, { recursive: true });
      const tmp = `${registryCachePath}.${process.pid}-${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, registryCachePath);
    } catch {
      /* 缓存写不进去不影响本次结果 */
    }
  };

  const assertRegistryUrl = (): void => {
    if (!assertHttpsUrl(registryUrl)) {
      throw new AcpRegistryError('registry_unavailable', 'ACP Registry 地址必须使用 HTTPS');
    }
  };

  const readResponseBytes = async (
    response: AcpRegistryResponseLike,
    maxBytes: number,
    signal: AbortSignal,
    timeoutError: () => AcpRegistryError,
    tooLargeError: () => AcpRegistryError
  ): Promise<Uint8Array> => {
    if (response.url && !assertHttpsUrl(response.url)) {
      throw new AcpRegistryError('registry_unavailable', 'ACP Registry 重定向到了非 HTTPS 地址');
    }
    const reader = response.body?.getReader();
    if (!reader) {
      throw new AcpRegistryError('registry_unavailable', 'ACP Registry 返回了空响应体');
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await withAbort(reader.read(), signal, timeoutError);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) throw tooLargeError();
        chunks.push(value);
      }
    } finally {
      if (signal.aborted) {
        await reader.cancel?.().catch(() => undefined);
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };

  const fetchRegistry = async (): Promise<{ index: AcpRegistryIndex; text: string }> => {
    assertRegistryUrl();
    options.signal?.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REGISTRY_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    const timeoutError = () =>
      abortReasonError(
        'registry_unavailable',
        timedOut ? '读取 ACP Registry 索引超时' : '读取 ACP Registry 索引被中止'
      );
    try {
      let response: AcpRegistryResponseLike;
      try {
        response = await withAbort(
          fetchImpl(registryUrl, {
            redirect: 'follow',
            signal: controller.signal,
            headers: { accept: 'application/json' },
          }),
          controller.signal,
          timeoutError
        );
      } catch (error) {
        if (error instanceof AcpRegistryError) throw error;
        throw new AcpRegistryError(
          'registry_unavailable',
          `无法连接 ACP Registry：${(error as Error)?.message || String(error)}`
        );
      }
      if (!response.ok) {
        throw new AcpRegistryError(
          'registry_unavailable',
          `ACP Registry 返回 HTTP ${response.status}`
        );
      }
      const bytes = await readResponseBytes(
        response,
        MAX_REGISTRY_BYTES,
        controller.signal,
        timeoutError,
        () => new AcpRegistryError('registry_unavailable', 'ACP Registry 索引超过大小上限')
      );
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new AcpRegistryError('registry_unavailable', 'ACP Registry 索引不是合法 UTF-8');
      }
      const decoded = parseRegistryIndexText(text);
      if (decoded.discarded > 0) {
        console.warn(`[AcpRegistry] 忽略了 ${decoded.discarded} 条无效 Registry 条目`);
      }
      return { index: decoded.index, text };
    } finally {
      options.signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
    }
  };

  const refreshIndex = async (): Promise<{ index: AcpRegistryIndex; changed: boolean }> => {
    if (inflight) return inflight;
    const run = (async () => {
      try {
        const fetched = await fetchRegistry();
        const changed = index !== undefined && JSON.stringify(index) !== JSON.stringify(fetched.index);
        index = fetched.index;
        diskCache = fetched.index;
        diskCacheLoaded = true;
        writeDiskCache(fetched.text);
        fetchedAtMs = now();
        failedAtMs = undefined;
        return { index: fetched.index, changed };
      } catch (error) {
        const failure =
          error instanceof AcpRegistryError
            ? error
            : new AcpRegistryError(
                'registry_unavailable',
                `读取 ACP Registry 失败：${(error as Error)?.message || String(error)}`
              );
        failedAtMs = now();
        throw failure;
      } finally {
        inflight = null;
      }
    })();
    inflight = run;
    return run;
  };

  const recentIndex = async (): Promise<AcpRegistryIndex> => {
    const current = now();
    if (
      index &&
      fetchedAtMs !== undefined &&
      current >= fetchedAtMs &&
      current - fetchedAtMs < REGISTRY_SEARCH_MAX_AGE_MS
    ) {
      return index;
    }
    if (
      index &&
      failedAtMs !== undefined &&
      current >= failedAtMs &&
      current - failedAtMs < REGISTRY_FAILURE_BACKOFF_MS
    ) {
      return index;
    }
    try {
      return (await refreshIndex()).index;
    } catch (error) {
      if (index) return index;
      const cached = readDiskCache();
      if (cached) {
        index = cached;
        return cached;
      }
      throw error;
    }
  };

  const latestIndex = async (): Promise<AcpRegistryIndex> => {
    try {
      return (await refreshIndex()).index;
    } catch (error) {
      if (index) return index;
      const cached = readDiskCache();
      if (cached) {
        index = cached;
        return cached;
      }
      throw error;
    }
  };

  const runCommand = (
    executable: string,
    args: string[],
    opts: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
      maxStdoutBytes?: number;
      truncatedReason?: AcpRegistryErrorReason;
    } = {}
  ): Promise<string> => {
    options.signal?.throwIfAborted();
    const target = resolveAnyLaunchTarget(executable);
    if (isUnresolvedShim(target, executable)) {
      return Promise.reject(
        new AcpRegistryError('install_failed', `无法解析命令垫片：${executable}`)
      );
    }
    const env: NodeJS.ProcessEnv = {
      ...(opts.env ?? process.env),
      ...(target.env ?? {}),
    };
    const maxStdout = opts.maxStdoutBytes ?? MAX_COMMAND_OUTPUT_BYTES;
    return new Promise<string>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(target.command, [...target.prefixArgs, ...args], {
          cwd: opts.cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(
          new AcpRegistryError(
            'install_failed',
            `无法运行命令 ${executable}：${(error as Error)?.message || String(error)}`
          )
        );
        return;
      }
      let settled = false;
      let timedOut = false;
      let truncated = false;
      let stdoutBytes = 0;
      const stdoutChunks: Buffer[] = [];
      let stderr = '';
      let spawnError: Error | undefined;
      let timer: NodeJS.Timeout | undefined;
      const abort = () => killProcessTree(child.pid);
      options.signal?.addEventListener('abort', abort, { once: true });

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', abort);
        if (timer) clearTimeout(timer);
        if (options.signal?.aborted) {
          reject(options.signal.reason);
          return;
        }
        if (spawnError) {
          reject(
            new AcpRegistryError(
              'install_failed',
              `无法运行命令 ${executable}：${spawnError.message}`
            )
          );
          return;
        }
        if (timedOut) {
          reject(
            new AcpRegistryError(
              'install_failed',
              `运行命令 ${executable} 超时（${Math.round((opts.timeoutMs ?? 0) / 1000)} 秒）`
            )
          );
          return;
        }
        if (truncated) {
          reject(
            new AcpRegistryError(
              opts.truncatedReason ?? 'archive_invalid',
              `命令 ${executable} 的输出超过上限`
            )
          );
          return;
        }
        if (code !== 0) {
          reject(
            new AcpRegistryError(
              'install_failed',
              `命令 ${executable} 退出码 ${code ?? '未知'}：${stderr.trim()}`
            )
          );
          return;
        }
        resolve(Buffer.concat(stdoutChunks).toString('utf8'));
      };

      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child.pid);
        }, opts.timeoutMs);
        timer.unref?.();
      }
      child.stdout?.on('data', (chunk: Buffer) => {
        if (truncated || timedOut) return;
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxStdout) {
          truncated = true;
          killProcessTree(child.pid);
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-MAX_COMMAND_ERROR_TAIL_CHARS);
      });
      child.on('error', error => {
        spawnError = error;
      });
      child.on('close', code => finish(code));
    });
  };

  const downloadToFile = async (
    url: string,
    destination: string,
    expectedSha256: string | undefined
  ): Promise<void> => {
    if (!assertHttpsUrl(url)) {
      throw new AcpRegistryError('download_failed', '下载地址必须使用 HTTPS');
    }
    options.signal?.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ARCHIVE_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    const timeoutError = () =>
      new AcpRegistryError('download_failed', timedOut ? '下载 Agent 归档超时' : '下载 Agent 归档被中止');
    let handle: FileHandle | undefined;
    try {
      let response: AcpRegistryResponseLike;
      try {
        response = await withAbort(
          fetchImpl(url, { redirect: 'follow', signal: controller.signal }),
          controller.signal,
          timeoutError
        );
      } catch (error) {
        if (error instanceof AcpRegistryError) throw error;
        throw new AcpRegistryError(
          'download_failed',
          `无法下载 Agent 归档：${(error as Error)?.message || String(error)}`
        );
      }
      if (!response.ok) {
        throw new AcpRegistryError('download_failed', `下载 Agent 归档失败：HTTP ${response.status}`);
      }
      if (response.url && !assertHttpsUrl(response.url)) {
        throw new AcpRegistryError('download_failed', '下载被重定向到了非 HTTPS 地址');
      }
      const reader = response.body?.getReader();
      if (!reader) throw new AcpRegistryError('download_failed', '下载响应没有内容');
      handle = await fsp.open(destination, 'w');
      const hash = createHash('sha256');
      let downloadedBytes = 0;
      try {
        for (;;) {
          const { done, value } = await withAbort(reader.read(), controller.signal, timeoutError);
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          downloadedBytes += value.byteLength;
          options.onDownload?.(downloadedBytes);
          if (downloadedBytes > MAX_ARCHIVE_BYTES) {
            throw new AcpRegistryError(
              'archive_invalid',
              `Agent 归档超过大小上限（${MAX_ARCHIVE_BYTES} 字节）`
            );
          }
          hash.update(value);
          await handle.write(value);
        }
      } finally {
        await reader.cancel?.().catch(() => undefined);
      }
      if (expectedSha256 !== undefined) {
        const actual = hash.digest('hex');
        if (actual !== expectedSha256.toLowerCase()) {
          throw new AcpRegistryError(
            'checksum_mismatch',
            '下载的 Agent 归档与 Registry 声明的 SHA-256 不一致'
          );
        }
      }
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      await handle?.close().catch(() => undefined);
    }
  };

  const assertExecutableInRoot = async (
    root: string,
    executablePath: string,
    opts: { makeExecutable?: boolean } = {}
  ): Promise<string> => {
    let rootReal: string;
    let executableReal: string;
    try {
      rootReal = await fsp.realpath(root);
      executableReal = await fsp.realpath(executablePath);
    } catch {
      throw new AcpRegistryError('archive_invalid', 'Agent 归档缺少声明的可执行文件');
    }
    const relative = path.relative(rootReal, executableReal);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new AcpRegistryError('archive_invalid', '可执行文件解析到了安装目录之外');
    }
    if (opts.makeExecutable && platform !== 'win32') {
      await fsp.chmod(executableReal, 0o755);
    }
    const info = await fsp.stat(executableReal);
    const executableMode = platform === 'win32' || (info.mode & 0o111) !== 0;
    if (!info.isFile() || !executableMode) {
      throw new AcpRegistryError('archive_invalid', '声明的可执行文件不是常规可执行文件');
    }
    return executableReal;
  };

  const acquireInstallLock = async (lockPath: string): Promise<() => Promise<void>> => {
    for (let attempt = 0; attempt < INSTALL_LOCK_RETRY_COUNT; attempt += 1) {
      try {
        const handle = await fsp.open(lockPath, 'wx');
        await handle.close();
        return async () => {
          await fsp.rm(lockPath, { force: true }).catch(() => undefined);
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new AcpRegistryError('install_failed', `无法创建安装锁：${lockPath}`);
        }
      }
      const stat = await fsp.stat(lockPath).catch(() => undefined);
      if (stat && now() - stat.mtimeMs > INSTALL_LOCK_STALE_MS) {
        await fsp.rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }
      await sleep(INSTALL_LOCK_RETRY_DELAY_MS);
    }
    throw new AcpRegistryError('install_failed', `等待安装锁超时：${lockPath}`);
  };

  const systemTar = (): string => {
    if (platform === 'win32') {
      const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
      const candidate = path.join(sysRoot, 'System32', 'tar.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    const resolved = resolveExecutable('tar');
    if (!resolved) {
      throw new AcpRegistryError('install_failed', '系统缺少 tar，无法解压 Agent 归档');
    }
    return resolved;
  };

  const extractArchive = async (
    kind: Exclude<ArchiveKind, 'raw'>,
    archivePath: string,
    extractionRoot: string
  ): Promise<void> => {
    if (kind === 'tar_gz' || kind === 'tar_bz2') {
      const tar = systemTar();
      const listArgs = kind === 'tar_gz' ? ['-tzf', archivePath] : ['-tjf', archivePath];
      const listing = await runCommand(tar, listArgs, {
        maxStdoutBytes: MAX_ARCHIVE_LISTING_BYTES,
        truncatedReason: 'archive_invalid',
        timeoutMs: EXTRACT_TIMEOUT_MS,
      });
      if (!validateArchiveEntries(listing)) {
        throw new AcpRegistryError('archive_invalid', 'Agent 归档包含不安全的路径');
      }
      const extractArgs =
        kind === 'tar_gz'
          ? ['-xzf', archivePath, '-C', extractionRoot]
          : ['-xjf', archivePath, '-C', extractionRoot];
      await runCommand(tar, extractArgs, { timeoutMs: EXTRACT_TIMEOUT_MS });
      return;
    }

    if (platform === 'win32') {
      const tar = systemTar();
      const listing = await runCommand(tar, ['-tf', archivePath], {
        maxStdoutBytes: MAX_ARCHIVE_LISTING_BYTES,
        truncatedReason: 'archive_invalid',
        timeoutMs: EXTRACT_TIMEOUT_MS,
      });
      if (!validateArchiveEntries(listing)) {
        throw new AcpRegistryError('archive_invalid', 'Agent 归档包含不安全的路径');
      }
      await runCommand(tar, ['-xf', archivePath, '-C', extractionRoot], {
        timeoutMs: EXTRACT_TIMEOUT_MS,
      });
      return;
    }

    const unzip = resolveExecutable('unzip');
    if (!unzip) {
      throw new AcpRegistryError('install_failed', '系统缺少 unzip，无法解压 Agent 归档');
    }
    const listing = await runCommand(unzip, ['-Z1', archivePath], {
      maxStdoutBytes: MAX_ARCHIVE_LISTING_BYTES,
      truncatedReason: 'archive_invalid',
      timeoutMs: EXTRACT_TIMEOUT_MS,
    });
    if (!validateArchiveEntries(listing)) {
      throw new AcpRegistryError('archive_invalid', 'Agent 归档包含不安全的路径');
    }
    await runCommand(unzip, ['-q', archivePath, '-d', extractionRoot], {
      timeoutMs: EXTRACT_TIMEOUT_MS,
    });
  };

  const installBinary = async (
    agent: AcpRegistryAgent,
    target: AcpBinaryTarget,
    matchedPlatformTarget: AcpRegistryPlatformTarget | undefined
  ): Promise<string> => {
    if (!platformTarget || !matchedPlatformTarget) {
      throw new AcpRegistryError(
        'unsupported_platform',
        `ACP Registry 不支持当前平台 ${platform}-${arch}`
      );
    }
    const commandSegments = normalizeRegistryCommandPath(target.cmd);
    if (!commandSegments) {
      throw new AcpRegistryError('archive_invalid', `Agent ${agent.id} 声明了不安全的命令路径`);
    }
    const installRoot = path.join(agentInstallRoot(agent), matchedPlatformTarget);
    const executablePath = path.join(installRoot, ...commandSegments);
    const exists = (filePath: string) =>
      fsp
        .stat(filePath)
        .then(() => true)
        .catch(() => false);

    if (await exists(executablePath)) {
      return assertExecutableInRoot(installRoot, executablePath);
    }

    const parent = path.dirname(installRoot);
    await fsp.mkdir(parent, { recursive: true }).catch(error => {
      throw new AcpRegistryError(
        'install_failed',
        `无法创建 Agent ${agent.id} 的受管目录：${(error as Error).message}`
      );
    });
    const lockPath = `${installRoot}.lock`;
    const releaseLock = await acquireInstallLock(lockPath);
    let temporaryRoot: string | undefined;
    try {
      if (await exists(executablePath)) {
        return await assertExecutableInRoot(installRoot, executablePath);
      }
      temporaryRoot = await fsp.mkdtemp(path.join(parent, `.${agent.id}-install-`));
      const extractionRoot = path.join(temporaryRoot, 'extracted');
      await fsp.mkdir(extractionRoot, { recursive: true });
      const kind = archiveKind(target.archive);
      const archivePath = path.join(temporaryRoot, archiveFileName(kind));
      await downloadToFile(target.archive, archivePath, target.sha256);

      if (kind === 'raw') {
        const staged = path.join(extractionRoot, ...commandSegments);
        await fsp.mkdir(path.dirname(staged), { recursive: true });
        await fsp.rename(archivePath, staged);
      } else {
        await extractArchive(kind, archivePath, extractionRoot);
      }

      const stagedExecutable = path.join(extractionRoot, ...commandSegments);
      if (!(await exists(stagedExecutable))) {
        throw new AcpRegistryError(
          'archive_invalid',
          `Agent ${agent.id} 的归档里没有找到 ${target.cmd}`
        );
      }
      await assertExecutableInRoot(extractionRoot, stagedExecutable, { makeExecutable: true });
      await fsp.rm(installRoot, { recursive: true, force: true });
      await fsp.rename(extractionRoot, installRoot);
      return await assertExecutableInRoot(installRoot, executablePath);
    } catch (error) {
      if (error instanceof AcpRegistryError) throw error;
      throw new AcpRegistryError(
        'install_failed',
        `安装 Agent ${agent.id} 失败：${(error as Error)?.message || String(error)}`
      );
    } finally {
      if (temporaryRoot) {
        await fsp.rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
      }
      await releaseLock();
    }
  };

  const parsePackageManagerPath = (managerPath: string, output: string): string => {
    const lines = output
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0);
    if (lines.length !== 1 || !path.isAbsolute(lines[0]!)) {
      throw new AcpRegistryError(
        'install_failed',
        `包管理器 ${managerPath} 返回了无效的全局路径`
      );
    }
    return lines[0]!;
  };

  const readPackageReceipt = async (
    agent: AcpRegistryAgent,
    distribution: 'npx' | 'uvx',
    packageSpec: string,
    managerPath: string
  ): Promise<AcpPackageInstallReceipt | undefined> => {
    const receiptPath = packageReceiptPath(agent.id, distribution, managerPath);
    const text = safeFileReadText(receiptPath, MAX_PACKAGE_MANIFEST_BYTES);
    if (!text) return undefined;
    const receipt = parsePackageInstallReceipt(text);
    if (!receipt) return undefined;
    if (
      receipt.agentId !== agent.id ||
      receipt.agentVersion !== agent.version ||
      receipt.distribution !== distribution ||
      receipt.packageSpec !== packageSpec ||
      receipt.managerPath !== managerPath ||
      receipt.binDirectory !== packageBinDirectory(agent, distribution) ||
      path.dirname(receipt.executablePath) !== receipt.binDirectory
    ) {
      return undefined;
    }
    try {
      const stat = await fsp.stat(receipt.executablePath);
      if (!stat.isFile()) return undefined;
    } catch {
      return undefined;
    }
    if (distribution === 'npx') {
      const identity = parseNpxPackageSpec(packageSpec);
      if (!receipt.packageRoot || !receipt.packageVersion) return undefined;
      if (!isPathInside(packageInstallRoot(agent, 'npx'), receipt.packageRoot, platform)) return undefined;
      const manifestText = safeFileReadText(
        path.join(receipt.packageRoot, 'package.json'),
        MAX_PACKAGE_MANIFEST_BYTES
      );
      const manifest = manifestText ? parseNpmManifest(manifestText) : undefined;
      if (
        !manifest ||
        manifest.name !== identity.name ||
        manifest.version !== identity.version ||
        receipt.packageVersion !== identity.version
      ) {
        return undefined;
      }
    }
    return receipt;
  };

  const writePackageReceipt = async (receipt: AcpPackageInstallReceipt): Promise<void> => {
    const receiptPath = packageReceiptPath(receipt.agentId, receipt.distribution, receipt.managerPath);
    const tmp = `${receiptPath}.${process.pid}.tmp`;
    try {
      await fsp.mkdir(packageReceiptsDirectory, { recursive: true });
      await fsp.rm(tmp, { force: true });
      await fsp.writeFile(tmp, `${JSON.stringify(receipt)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fsp.rm(receiptPath, { force: true });
      await fsp.rename(tmp, receiptPath);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw new AcpRegistryError(
        'install_failed',
        `无法记录 Agent ${receipt.agentId} 的受管安装：${(error as Error).message}`
      );
    }
  };

  const discoverNpmGlobalPackage = async (
    agent: AcpRegistryAgent,
    packageSpec: string,
    managerPath: string,
    managedPrefix: string,
    environment: NodeJS.ProcessEnv
  ): Promise<AcpPackageInstallReceipt | undefined> => {
    const identity = parseNpxPackageSpec(packageSpec);
    const commandOptions = {
      env: environment,
      timeoutMs: PACKAGE_QUERY_TIMEOUT_MS,
      truncatedReason: 'install_failed' as const,
    };
    const prefixArgs = ['--prefix', managedPrefix];
    const globalRoot = parsePackageManagerPath(
      managerPath,
      await runCommand(managerPath, ['root', '--global', ...prefixArgs], commandOptions)
    );
    const globalPrefix = parsePackageManagerPath(
      managerPath,
      await runCommand(managerPath, ['prefix', '--global', ...prefixArgs], commandOptions)
    );
    if (!samePathSync(globalPrefix, managedPrefix, platform)) {
      throw new AcpRegistryError(
        'install_failed',
        `包管理器 ${managerPath} 回报的全局前缀是 ${globalPrefix}，不是受管目录 ${managedPrefix}；它可能是忽略 --prefix 的垫片`
      );
    }
    const packageRoot = path.join(globalRoot, ...identity.name.split('/'));
    if (
      !isPathInside(globalRoot, packageRoot, platform) ||
      !isPathInside(managedPrefix, globalRoot, platform)
    ) {
      return undefined;
    }
    const manifestText = safeFileReadText(
      path.join(packageRoot, 'package.json'),
      MAX_PACKAGE_MANIFEST_BYTES
    );
    const manifest = manifestText ? parseNpmManifest(manifestText) : undefined;
    if (!manifest || manifest.name !== identity.name || manifest.version !== identity.version) {
      return undefined;
    }
    const requested = options.builtinNpmCommand;
    const commandName = requested && typeof manifest.bin === 'object' && Object.hasOwn(manifest.bin, requested)
      ? requested : npmCommandName(agent.id, identity.name, manifest.bin);
    if (!commandName) return undefined;
    const binDirectory = platform === 'win32' ? globalPrefix : path.join(globalPrefix, 'bin');
    const executablePath = resolveExecutable(path.join(binDirectory, commandName));
    if (!executablePath) return undefined;
    if (!isPathInside(binDirectory, executablePath, platform)) return undefined;
    return {
      agentId: agent.id,
      agentVersion: agent.version,
      distribution: 'npx',
      packageSpec,
      managerPath,
      binDirectory,
      executablePath,
      packageRoot,
      packageVersion: manifest.version,
    };
  };

  const discoverUvGlobalPackage = async (
    agent: AcpRegistryAgent,
    packageSpec: string,
    managerPath: string,
    environment: NodeJS.ProcessEnv
  ): Promise<AcpPackageInstallReceipt | undefined> => {
    const identity = parseUvxPackageSpec(packageSpec);
    const installedTools = await runCommand(managerPath, ['tool', 'list'], {
      env: environment,
      timeoutMs: PACKAGE_QUERY_TIMEOUT_MS,
      truncatedReason: 'install_failed',
    });
    const normalizeName = (name: string) => name.toLowerCase().replace(/[._-]+/g, '-');
    const expectedName = normalizeName(identity.name);
    const exactVersionInstalled = installedTools.split(/\r?\n/).some(line => {
      const match = /^(\S+) v(\S+)(?:\s|$)/.exec(line);
      return Boolean(match) && normalizeName(match![1]!) === expectedName && match![2] === identity.version;
    });
    if (!exactVersionInstalled) return undefined;
    const binDirectory = parsePackageManagerPath(
      managerPath,
      await runCommand(managerPath, ['tool', 'dir', '--bin'], {
        env: environment,
        timeoutMs: PACKAGE_QUERY_TIMEOUT_MS,
        truncatedReason: 'install_failed',
      })
    );
    const expectedBinDirectory = packageBinDirectory(agent, 'uvx');
    if (!samePathSync(binDirectory, expectedBinDirectory, platform)) {
      throw new AcpRegistryError(
        'install_failed',
        `uv 回报的命令目录是 ${binDirectory}，不是受管目录 ${expectedBinDirectory}`
      );
    }
    let executablePath: string | undefined;
    const commands = options.builtinHermes ? ['hermes-acp'] : packageCommandCandidates(agent.id, identity.name);
    for (const candidate of commands) {
      const found = resolveExecutable(path.join(binDirectory, candidate));
      if (found) {
        executablePath = found;
        break;
      }
    }
    if (!executablePath) return undefined;
    if (!isPathInside(binDirectory, executablePath, platform)) return undefined;
    return {
      agentId: agent.id,
      agentVersion: agent.version,
      distribution: 'uvx',
      packageSpec,
      managerPath,
      binDirectory,
      executablePath,
      packageVersion: identity.version,
    };
  };

  const managerBinDirectory = (managerPath: string): string => {
    try {
      const linked = fs.readlinkSync(managerPath);
      const target = path.isAbsolute(linked)
        ? linked
        : path.resolve(path.dirname(managerPath), linked);
      return path.basename(target) === path.basename(managerPath)
        ? path.dirname(target)
        : path.dirname(managerPath);
    } catch {
      return path.dirname(managerPath);
    }
  };

  const ensureGlobalPackage = async (
    agent: AcpRegistryAgent,
    distribution: 'npx' | 'uvx',
    packageSpec: string
  ): Promise<AcpPackageInstallReceipt> => {
    const managerName = distribution === 'npx' ? 'npm' : 'uv';
    const managerPath = resolveExecutable(managerName);
    if (!managerPath) {
      throw new AcpRegistryError(
        'runner_unavailable',
        `Agent ${agent.id} 需要 ${managerName}，但当前环境找不到它`
      );
    }
    const existingReceipt = await readPackageReceipt(agent, distribution, packageSpec, managerPath);
    if (existingReceipt) return existingReceipt;

    const packageRoot = packageInstallRoot(agent, distribution);
    await fsp.mkdir(packageRoot, { recursive: true }).catch(error => {
      throw new AcpRegistryError(
        'install_failed',
        `无法创建 Agent ${agent.id} 的受管安装目录：${(error as Error).message}`
      );
    });

    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    if (options.builtinNpmCommand || options.builtinHermes) {
      for (const key of Object.keys(baseEnv)) {
        if (/token|secret|password|api_?key|auth|^npm_|^node_options$|^node_path$|^electron_run_as_node$|^uv_|^pip_|^pythonpath$/i.test(key)) delete baseEnv[key];
      }
      baseEnv.npm_config_userconfig = path.join(packageRoot, '.clab-npmrc');
      baseEnv.npm_config_cache = path.join(dataDir, 'npm-cache');
    }
    let packageEnv: NodeJS.ProcessEnv;
    if (distribution === 'npx') {
      const stripped = stripEnvKeyCaseInsensitive(prependPath(baseEnv, managerBinDirectory(managerPath), platform), 'npm_config_prefix', platform);
      const normalized: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(stripped)) {
        if (platform === 'win32' && key.toLowerCase() === 'path') {
          setEnvValue(normalized, 'PATH', value ?? '', platform);
        } else {
          normalized[key] = value;
        }
      }
      setEnvValue(normalized, 'npm_config_prefix', packageRoot, platform);
      packageEnv = normalized;
    } else {
      packageEnv = baseEnv;
      setEnvValue(packageEnv, 'UV_TOOL_DIR', packageRoot, platform);
      setEnvValue(packageEnv, 'UV_TOOL_BIN_DIR', packageBinDirectory(agent, distribution), platform);
      if (options.builtinHermes) {
        packageEnv.UV_NO_CONFIG = '1';
        packageEnv.UV_CACHE_DIR = path.join(dataDir, 'uv-cache');
        packageEnv.UV_PYTHON_INSTALL_DIR = path.join(dataDir, 'uv-python');
        packageEnv.UV_PYTHON_BIN_DIR = path.join(dataDir, 'uv-bin');
      }
    }

    const discover = () =>
      distribution === 'npx'
        ? discoverNpmGlobalPackage(agent, packageSpec, managerPath, packageRoot, packageEnv)
        : discoverUvGlobalPackage(agent, packageSpec, managerPath, packageEnv);

    const existing = await discover();
    if (existing) {
      await writePackageReceipt(existing);
      return existing;
    }

    const managerDir = managerBinDirectory(managerPath);
    const installEnv = prependPath(packageEnv, managerDir, platform);
    if (distribution === 'npx') {
      await runCommand(
        managerPath,
        ['install', '--global', packageSpec, '--prefix', packageRoot,
          ...(options.builtinNpmCommand ? ['--registry=https://registry.npmjs.org/', '--no-fund', '--no-audit'] : [])],
        {
          env: installEnv,
          timeoutMs: PACKAGE_INSTALL_TIMEOUT_MS,
          truncatedReason: 'install_failed',
        }
      );
    } else {
      const installArgs = options.builtinHermes
        ? ['--python', '3.11', '--default-index', 'https://pypi.org/simple', packageSpec.replace('hermes-agent==', 'hermes-agent[acp]==')]
        : [packageSpec];
      await runCommand(managerPath, ['tool', 'install', '--force', ...installArgs], {
        env: installEnv,
        timeoutMs: PACKAGE_INSTALL_TIMEOUT_MS,
        truncatedReason: 'install_failed',
      });
    }

    const installed = await discover();
    if (!installed) {
      throw new AcpRegistryError(
        'install_failed',
        `已安装 ${packageSpec}，但无法解析它的受管命令入口`
      );
    }
    await writePackageReceipt(installed);
    return installed;
  };

  const search: AcpRegistryService['search'] = async input => {
    const query = (input.query ?? '').trim();
    if (query.length > ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH) {
      throw new AcpRegistryError(
        'invalid_input',
        `搜索词不能超过 ${ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH} 个字符`
      );
    }
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > ACP_REGISTRY_MAX_AGENTS) {
      throw new AcpRegistryError('invalid_input', '搜索条数必须在 1 到 512 之间');
    }
    const registry = await recentIndex();
    const ranked = rankRegistryAgents(registry.agents, query);
    const managerAvailability = new Map<string, boolean>();
    const agents: AcpSearchAgent[] = [];

    for (const { agent } of ranked) {
      if (REGISTRY_BUILTIN_AGENT_MAP[agent.id]) continue;
      const distribution = resolveRegistryDistribution({ agent, platformTarget });
      if (!distribution) continue;
      const manager = distribution.kind === 'npx' ? 'npm' : distribution.kind === 'uvx' ? 'uv' : undefined;
      if (manager) {
        let available = managerAvailability.get(manager);
        if (available === undefined) {
          available = Boolean(resolveExecutable(manager));
          managerAvailability.set(manager, available);
        }
        if (!available) continue;
      }
      const added = Boolean(input.addedRegistryIds?.[agent.id]);
      agents.push({
        id: agent.id,
        name: agent.name,
        version: agent.version,
        description: agent.description,
        authors: agent.authors ?? [],
        license: agent.license ?? null,
        website: agent.website ?? null,
        repository: agent.repository ?? null,
        icon:
          agent.icon && agent.icon.startsWith(REGISTRY_ICON_PREFIX) ? agent.icon : null,
        distribution: distribution.kind,
        integrity:
          distribution.kind === 'binary' && distribution.binaryTarget?.sha256 !== undefined
            ? 'sha256'
            : 'registry',
        added,
      });
      if (agents.length >= limit) break;
    }
    return { agents };
  };

  const prepare: AcpRegistryService['prepare'] = async rawAgentId => {
    const agentId = String(rawAgentId ?? '').trim();
    if (!agentId || agentId.length > 128 || !AGENT_ID_RE.test(agentId)) {
      throw new AcpRegistryError('invalid_input', 'Registry Agent ID 不合法');
    }
    if (REGISTRY_BUILTIN_AGENT_MAP[agentId]) {
      throw new AcpRegistryError(
        'agent_not_found',
        `Agent ${agentId} 已由 Clab 内置条目提供，无需从 Registry 再安装一份`
      );
    }
    return stage(await resolveBuiltin(agentId));
  };

  const resolveBuiltin = async (agentId: string) => {
    const registry = await latestIndex();
    const agent = registry.agents.find(candidate => candidate.id === agentId);
    if (!agent) {
      throw new AcpRegistryError('agent_not_found', `ACP Registry 中没有 Agent ${agentId}`);
    }
    return agent;
  };

  const stage = async (agent: AcpRegistryAgent): Promise<AcpPrepareResult> => {
    options.signal?.throwIfAborted();
    const distribution = resolveRegistryDistribution({ agent, platformTarget });
    if (!distribution) {
      throw new AcpRegistryError(
        platformTarget ? 'unsupported_distribution' : 'unsupported_platform',
        `Agent ${agent.id} 没有适用于当前平台的发行方式`
      );
    }
    if (distribution.kind === 'binary') {
      const executablePath = await withAgentLock(agent.id, () =>
        installBinary(agent, distribution.binaryTarget!, distribution.binaryPlatformTarget)
      );
      return {
        agent,
        distribution: 'binary',
        executablePath,
        args: distribution.args,
        env: distribution.env,
      };
    }
    const receipt = await withAgentLock(agent.id, () =>
      ensureGlobalPackage(agent, distribution.kind as 'npx' | 'uvx', distribution.packageName!)
    );
    return {
      agent,
      distribution: distribution.kind,
      executablePath: receipt.executablePath,
      args: distribution.args,
      env: distribution.env,
    };
  };

  const uninstall: AcpRegistryService['uninstall'] = async rawAgentId => {
    const agentId = String(rawAgentId ?? '').trim();
    if (!agentId || agentId.length > 128 || !AGENT_ID_RE.test(agentId)) {
      throw new AcpRegistryError('invalid_input', 'Registry Agent ID 不合法');
    }
    return withAgentLock(agentId, async () => {
      const root = path.join(toolsDir, agentId);
      if (path.dirname(root) !== toolsDir) {
        throw new AcpRegistryError('install_failed', '受管目录校验失败');
      }
      let removed = false;
      try {
        const stat = await fsp.lstat(root);
        if (stat.isSymbolicLink()) {
          await fsp.unlink(root);
          removed = true;
        } else if (stat.isDirectory()) {
          await fsp.rm(root, { recursive: true, force: true });
          removed = true;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new AcpRegistryError(
            'install_failed',
            `清理 Agent ${agentId} 的受管运行组件失败：${(error as Error).message}`
          );
        }
      }
      try {
        const files = await fsp.readdir(packageReceiptsDirectory);
        const pattern = new RegExp(`^${agentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[a-f0-9]{16}\\.json$`);
        for (const file of files) {
          if (!pattern.test(file)) continue;
          const receiptText = safeFileReadText(
            path.join(packageReceiptsDirectory, file),
            MAX_PACKAGE_MANIFEST_BYTES
          );
          const receipt = receiptText ? parsePackageInstallReceipt(receiptText) : undefined;
          if (receipt && receipt.agentId !== agentId) continue;
          await fsp.rm(path.join(packageReceiptsDirectory, file), { force: true }).catch(() => undefined);
          removed = true;
        }
      } catch {
        /* 没有 receipts 目录 */
      }
      return { agentId, removed };
    });
  };

  return {
    search,
    prepare,
    resolveBuiltin,
    stageBuiltin: stage,
    uninstall,
    invalidateIndex: () => {
      fetchedAtMs = undefined;
      failedAtMs = undefined;
    },
  };
}

let cachedService: AcpRegistryService | undefined;
let cachedServiceSignature = '';

/** 默认单例（测试用 createAcpRegistry 注入临时目录与假 fetch） */
export function getAcpRegistry(): AcpRegistryService {
  const signature = `${dataDirPath}\0${process.platform}\0${process.arch}`;
  if (!cachedService || cachedServiceSignature !== signature) {
    cachedService = createAcpRegistry();
    cachedServiceSignature = signature;
  }
  return cachedService;
}
