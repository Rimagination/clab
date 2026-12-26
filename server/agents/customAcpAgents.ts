/**
 * 搜索/添加的 ACP Agent（本地声明 + ACP Registry 受管安装）。
 *
 * ## 与另外两条自建链路的分工
 *
 * - A114 `custom-`：纯 HTTP 端点；
 * - A223 `customcli-`：本地 CLI（argv/stdin 协议）；
 * - 这里 `customacp-`：走标准 ACP（stdio JSON-RPC），可来自 ACP Registry
 *   的受管安装，也可由用户填写本地命令直接拉起。
 *
 * ## 存储
 *
 * 一条声明只描述「怎么启动」，不存注册表整份索引。来自 Registry 的条目
 * 额外记住 agentId/version/distribution，移除时才能只清理本应用装到
 * `data/acp-tools/` 下的那一份，而不是碰用户全局 npm/uv 目录。
 *
 * 本地 ACP 的环境变量可能含 API Key：列表接口不回传 `env`，定义里的
 * `acp.env` 只交给适配器进程。编辑本地 ACP 会回显密钥，所以产品上只提供
 * 移除后重建（与 T3 的 local ACP 设置一致）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDirPath } from '../paths.js';
import type { AgentDefinition } from './definitions.js';
import type { AgentDescriptor } from './types.js';
import { expandPath, findExecutable, userAgentBinDirs } from './probe.js';

export type AcpRegistryDistributionKind = 'binary' | 'npx' | 'uvx';

export interface CustomAcpRegistryMeta {
  /** ACP Registry 的 agent id（与 Clab 的 customacp- 本地 id 分开） */
  agentId: string;
  version: string;
  distribution: AcpRegistryDistributionKind;
  website?: string;
  repository?: string;
  authors?: string[];
  license?: string;
  /** 只接受 ACP Registry 官方图标 CDN，避免把任意远程地址写进名册 */
  icon?: string;
}

export interface CustomAcpSpec {
  /** `customacp-<uuid 前 8 位>` */
  id: string;
  name: string;
  source: 'registry' | 'local';
  /** 解析后的绝对可执行文件路径（进程不经 shell 拉起） */
  command: string;
  args: string[];
  /** 本地 ACP 或 Registry 发行声明可能带；列表接口不回传 */
  env?: Record<string, string>;
  description?: string;
  createdAt: number;
  /** source === 'registry' 时必填 */
  registry?: CustomAcpRegistryMeta;
}

export interface LocalAcpInput {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export type NormalizeLocalAcpResult =
  | { ok: true; value: LocalAcpInput }
  | { ok: false; error: string };

const STORE_PATH = path.join(dataDirPath, 'custom-acp-agents.json');

const MAX_NAME_LEN = 160;
const MAX_COMMAND_LEN = 460;
const MAX_ARGS = 64;
const MAX_ARG_LEN = 1024;
const MAX_ENV_KEYS = 64;
const MAX_ENV_KEY_LEN = 128;
const MAX_ENV_VALUE_LEN = 4096;
const MAX_DESCRIPTION_LEN = 1024;

export const ACP_REGISTRY_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const ACP_REGISTRY_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REGISTRY_ICON_PREFIX = 'https://cdn.agentclientprotocol.com/registry/';

/**
 * ACP Registry 里已经由 Clab 内置条目覆盖的 agent。
 *
 * 搜索时隐藏这些 id，避免同一个产品出现「内置 + 自建」两份；手动填
 * Registry ID 撞上时给出明确提示。被归档/旧 id 一并指向当前内置条目。
 */
export const REGISTRY_BUILTIN_AGENT_MAP: Readonly<Record<string, string>> = {
  'antigravity-acp': 'antigravity',
  'claude-acp': 'claude',
  'codebuddy-code': 'codebuddy-code',
  'codex-acp': 'codex',
  cursor: 'cursor',
  devin: 'devin-cli',
  gemini: 'gemini',
  'github-copilot-cli': 'github-copilot',
  'glm-acp-agent': 'glm-acp-agent',
  'grok-build': 'grok-build',
  // kimi 是已归档的 Kimi CLI (Legacy)，官方说明改用 Kimi Code
  kimi: 'kimicli',
  'kimi-code': 'kimicli',
  'minimax-code': 'minimax-code',
  'muse-code': 'muse-code',
  opencode: 'opencode',
  'opencode-v2': 'opencode',
  'pi-acp': 'pi',
  qoder: 'qoder',
  'qwen-code': 'qwen-code',
};

export function builtinAgentForRegistry(agentId: string): string | undefined {
  return REGISTRY_BUILTIN_AGENT_MAP[agentId.trim()];
}

function safeHttpsUrl(value: unknown, maxLen = 2048): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function safeEnvValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length > MAX_ENV_VALUE_LEN || value.includes('\0')) return undefined;
  return value;
}

function parseEnvInput(raw: unknown): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  let entries: Array<[string, string]>;
  if (raw === undefined || raw === null || raw === '') {
    entries = [];
  } else if (typeof raw === 'string') {
    entries = [];
    for (const [index, line] of raw.split(/\r?\n/).entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) {
        return { ok: false, error: `环境变量第 ${index + 1} 行应为 KEY=VALUE` };
      }
      entries.push([trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim()]);
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    entries = Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]);
  } else {
    return { ok: false, error: '环境变量格式不正确' };
  }

  const env: Record<string, string> = {};
  let count = 0;
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim();
    if (!key) return { ok: false, error: '环境变量名不能为空' };
    if (key.length > MAX_ENV_KEY_LEN || !ENV_KEY_RE.test(key)) {
      return { ok: false, error: `环境变量名不合法：${key.slice(0, 40)}` };
    }
    if (rawValue.includes('\0')) return { ok: false, error: `环境变量 ${key} 的值包含非法字符` };
    if (rawValue.length > MAX_ENV_VALUE_LEN) {
      return { ok: false, error: `环境变量 ${key} 的值过长（上限 ${MAX_ENV_VALUE_LEN} 字符）` };
    }
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      return { ok: false, error: `环境变量重复：${key}` };
    }
    env[key] = rawValue;
    count += 1;
    if (count > MAX_ENV_KEYS) return { ok: false, error: `环境变量最多 ${MAX_ENV_KEYS} 个` };
  }
  return { ok: true, value: env };
}

function parseArgsInput(raw: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  let args: string[];
  if (raw === undefined || raw === null) {
    args = [];
  } else if (Array.isArray(raw)) {
    args = raw.map(a => String(a ?? ''));
  } else if (typeof raw === 'string') {
    args = raw.split(/\r?\n/);
  } else {
    return { ok: false, error: '参数格式不正确' };
  }
  const normalized: string[] = [];
  for (const item of args) {
    const arg = item.trim();
    if (!arg) continue;
    if (arg.length > MAX_ARG_LEN) {
      return { ok: false, error: `单个参数不能超过 ${MAX_ARG_LEN} 个字符` };
    }
    if (arg.includes('\0')) return { ok: false, error: '参数不能包含非法字符' };
    normalized.push(arg);
    if (normalized.length > MAX_ARGS) return { ok: false, error: `参数最多 ${MAX_ARGS} 个` };
  }
  return { ok: true, value: normalized };
}

/** 校验并归一化本地 ACP 表单。纯函数（不碰盘、不拉进程）。 */
export function normalizeLocalAcpInput(raw: unknown): NormalizeLocalAcpResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const name = String(r.name ?? '').trim();
  const command = String(r.command ?? '').trim();
  if (!name) return { ok: false, error: '请填写名称' };
  if (name.length > MAX_NAME_LEN) return { ok: false, error: `名称不能超过 ${MAX_NAME_LEN} 个字` };
  if (!command) return { ok: false, error: '请填写 ACP 启动命令' };
  if (command.length > MAX_COMMAND_LEN) {
    return { ok: false, error: `命令过长（上限 ${MAX_COMMAND_LEN} 字符）` };
  }
  if (/[\r\n\0]/.test(command)) return { ok: false, error: '命令不能包含换行' };

  const args = parseArgsInput(r.args);
  if (!args.ok) return { ok: false, error: args.error };
  const env = parseEnvInput(r.env);
  if (!env.ok) return { ok: false, error: env.error };

  return { ok: true, value: { name, command, args: args.value, env: env.value } };
}

export type LocalAcpErrorCode = 'empty_command' | 'batch_wrapper' | 'not_found' | 'not_executable';

export type LocalAcpValidation =
  | { ok: true; resolvedPath: string }
  | { ok: false; error: string; code: LocalAcpErrorCode };

/**
 * 解析本地 ACP 命令（展开 ~ / %VAR% 后按 PATH 或完整路径查找）。
 *
 * 安全边界：ACP 进程不经 shell 拉起（见 adapters/acp.ts），所以 Windows
 * 批处理包装必须拒绝，并提示改用底层可执行文件 + 脚本参数。
 */
export function resolveLocalAcpCommand(command: string): LocalAcpValidation {
  const trimmed = String(command ?? '').trim();
  if (!trimmed) return { ok: false, error: '请填写 ACP 启动命令', code: 'empty_command' };
  const expanded = expandPath(trimmed);
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(expanded)) {
    return {
      ok: false,
      error: 'Windows 批处理包装无法不经 shell 启动：请填写底层可执行文件（例如 node.exe），把脚本路径放进参数',
      code: 'batch_wrapper',
    };
  }
  const resolvedPath = findExecutable(expanded, userAgentBinDirs());
  if (!resolvedPath) {
    return {
      ok: false,
      error: `检测不到命令：${trimmed}（不在 PATH 里，路径也不存在）`,
      code: 'not_found',
    };
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPath)) {
    return {
      ok: false,
      error: 'Windows 批处理包装无法不经 shell 启动：请填写底层可执行文件（例如 node.exe），把脚本路径放进参数',
      code: 'batch_wrapper',
    };
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(resolvedPath, fs.constants.X_OK);
    } catch {
      return { ok: false, error: `没有执行权限：${resolvedPath}`, code: 'not_executable' };
    }
  }
  return { ok: true, resolvedPath };
}

export function sanitizeRegistryMeta(raw: unknown): CustomAcpRegistryMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const agentId = String(r.agentId ?? '').trim();
  const version = String(r.version ?? '').trim();
  const distribution = String(r.distribution ?? '');
  if (!agentId || agentId.length > 128 || !ACP_REGISTRY_ID_RE.test(agentId)) return null;
  if (!version || version.length > 128 || !ACP_REGISTRY_VERSION_RE.test(version)) return null;
  if (distribution !== 'binary' && distribution !== 'npx' && distribution !== 'uvx') return null;
  const authors = Array.isArray(r.authors)
    ? r.authors
        .filter((a): a is string => typeof a === 'string' && a.trim().length > 0 && a.length <= 256)
        .slice(0, 16)
    : undefined;
  const website = safeHttpsUrl(r.website);
  const repository = safeHttpsUrl(r.repository);
  const license = typeof r.license === 'string' && r.license.length <= 128 ? r.license : undefined;
  const iconRaw = safeHttpsUrl(r.icon);
  const icon = iconRaw && iconRaw.startsWith(REGISTRY_ICON_PREFIX) ? iconRaw : undefined;
  return {
    agentId,
    version,
    distribution,
    ...(website ? { website } : {}),
    ...(repository ? { repository } : {}),
    ...(authors && authors.length ? { authors } : {}),
    ...(license ? { license } : {}),
    ...(icon ? { icon } : {}),
  };
}

function normalizeStoredSpec(raw: unknown): CustomAcpSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = String(r.id ?? '').trim();
  if (!/^customacp-[a-z0-9]{8}$/.test(id)) return null;
  const name = String(r.name ?? '').trim();
  if (!name || name.length > MAX_NAME_LEN) return null;
  const command = String(r.command ?? '').trim();
  if (!command || command.length > 1000 || !path.isAbsolute(command)) return null;
  const argsResult = parseArgsInput(r.args);
  if (!argsResult.ok) return null;
  const description =
    typeof r.description === 'string' && r.description.trim()
      ? r.description.trim().slice(0, MAX_DESCRIPTION_LEN)
      : undefined;

  if (r.source === 'registry') {
    const registry = sanitizeRegistryMeta(r.registry);
    if (!registry) return null;
    const env = parseEnvInput(r.env);
    if (!env.ok) return null;
    return {
      id,
      name,
      source: 'registry',
      command,
      args: argsResult.value,
      ...(Object.keys(env.value).length ? { env: env.value } : {}),
      ...(description ? { description } : {}),
      createdAt: Number(r.createdAt) || Date.now(),
      registry,
    };
  }
  if (r.source === 'local') {
    const env = parseEnvInput(r.env);
    if (!env.ok) return null;
    return {
      id,
      name,
      source: 'local',
      command,
      args: argsResult.value,
      ...(Object.keys(env.value).length ? { env: env.value } : {}),
      ...(description ? { description } : {}),
      createdAt: Number(r.createdAt) || Date.now(),
    };
  }
  return null;
}

function readStore(): CustomAcpSpec[] {
  let raw: string;
  try {
    raw = fs.readFileSync(STORE_PATH, 'utf8');
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error('[CustomAcp] custom-acp-agents.json 解析失败，按「没有自定义 ACP」处理');
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: CustomAcpSpec[] = [];
  for (const item of parsed) {
    const spec = normalizeStoredSpec(item);
    if (spec) out.push(spec);
  }
  return out;
}

function writeStore(list: CustomAcpSpec[]): void {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
  try {
    fs.chmodSync(STORE_PATH, 0o600);
  } catch {
    /* Windows 上 chmod 语义有限，失败不影响功能 */
  }
}

export function loadCustomAcpSpecs(): CustomAcpSpec[] {
  return readStore();
}

/** 列表接口用：本地 ACP 的 env 可能含密钥，不回传 */
export type CustomAcpPublicSpec = Omit<CustomAcpSpec, 'env'>;

export function publicCustomAcpSpec(spec: CustomAcpSpec): CustomAcpPublicSpec {
  const { env: _env, ...rest } = spec;
  return rest;
}

export function findCustomAcpSpecsByRegistryAgent(agentId: string): CustomAcpSpec[] {
  return readStore().filter(spec => spec.source === 'registry' && spec.registry?.agentId === agentId);
}

export function createCustomAcpRegistrySpec(input: {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  description?: string;
  registry: CustomAcpRegistryMeta;
}): CustomAcpSpec {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (!ENV_KEY_RE.test(key) || key.length > MAX_ENV_KEY_LEN) continue;
    const safeValue = safeEnvValue(value);
    if (safeValue === undefined) continue;
    env[key] = safeValue;
  }
  const spec: CustomAcpSpec = {
    id: `customacp-${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    name: input.name.trim().slice(0, MAX_NAME_LEN),
    source: 'registry',
    command: input.command,
    args: [...input.args],
    ...(Object.keys(env).length ? { env } : {}),
    ...(input.description ? { description: input.description.slice(0, MAX_DESCRIPTION_LEN) } : {}),
    createdAt: Date.now(),
    registry: input.registry,
  };
  const list = readStore();
  list.push(spec);
  writeStore(list);
  return spec;
}

export function createCustomAcpLocalSpec(input: LocalAcpInput & { resolvedPath: string }): CustomAcpSpec {
  const spec: CustomAcpSpec = {
    id: `customacp-${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    name: input.name,
    source: 'local',
    command: input.resolvedPath,
    args: [...input.args],
    ...(Object.keys(input.env).length ? { env: { ...input.env } } : {}),
    createdAt: Date.now(),
  };
  const list = readStore();
  list.push(spec);
  writeStore(list);
  return spec;
}

/** 删除一条声明并返回被删的 spec（路由据此判断要不要清理受管运行组件） */
export function deleteCustomAcpSpec(id: string): CustomAcpSpec | null {
  const list = readStore();
  const removed = list.find(spec => spec.id === id);
  if (!removed) return null;
  writeStore(list.filter(spec => spec.id !== id));
  return removed;
}

export function customAcpSpecToDefinition(spec: CustomAcpSpec): AgentDefinition {
  const customAcp: NonNullable<AgentDescriptor['customAcp']> = spec.source === 'registry' && spec.registry
    ? {
        source: 'registry',
        registryAgentId: spec.registry.agentId,
        registryVersion: spec.registry.version,
        distribution: spec.registry.distribution,
      }
    : { source: 'local' };
  return {
    descriptor: {
      id: spec.id,
      name: spec.name,
      vendor: spec.source === 'registry' ? 'ACP Registry' : '自建',
      kind: 'acp',
      custom: true,
      customAcp,
      capabilities: ['chat', 'code', 'write', 'tools'],
      eventCapabilities: ['tool', 'permission'],
      description:
        spec.description ||
        (spec.source === 'local' ? `本地 ACP Agent：${spec.command}` : '通过 ACP Registry 添加的 Agent'),
      color: '#6C8CFF',
      command: spec.command,
      installHint:
        spec.source === 'registry'
          ? '在通讯录「搜索 Agent」的已添加列表中移除，同时清理本应用管理的运行组件'
          : '在通讯录中移除这条本地 ACP 接入声明；本机文件不受影响',
    },
    acp: {
      args: [...spec.args],
      ...(spec.env && Object.keys(spec.env).length ? { env: { ...spec.env } } : {}),
      probeSession: true,
    },
  };
}
