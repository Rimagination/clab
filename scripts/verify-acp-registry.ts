/**
 * ACP Registry 搜索 / 受管安装 / 本地 ACP 声明 离线验证闸门。
 *
 * 全部使用临时数据目录、内存 fixture 与假 fetch / 假可执行文件解析器：
 * 不访问真实 ACP Registry，不下载未知归档，不执行任何外部包管理器命令。
 * 覆盖：
 *   - Registry 索引 / 平台目标 / 路径 / 排序 / 发行方式等纯函数边界
 *   - 搜索过滤（内置隐藏、平台不兼容隐藏、包管理器缺失隐藏、added 标记、缓存回退）
 *   - 二进制受管安装（原始归档、SHA-256 校验、路径越界、缺失可执行文件、并发锁）
 *   - npx / uvx 安装回执复用与失效回退、runner 缺失、Windows ARM 回退 x64
 *   - 卸载只清理受管目录与匹配回执，不碰兄弟目录 / 其他 Agent 回执
 *   - 本地 ACP 表单归一化、命令解析（拒绝 Windows 批处理包装）、存储与定义转换
 */

// 必须是第一个 import：把 CLAB_DATA_DIR 指到临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH,
  ACP_REGISTRY_URL,
  AcpRegistryError,
  archiveKind,
  createAcpRegistry,
  normalizeRegistryCommandPath,
  npmCommandName,
  packageCommandCandidates,
  parseNpxPackageSpec,
  parseRegistryIndex,
  parseRegistryIndexText,
  parseUvxPackageSpec,
  rankRegistryAgents,
  resolvePlatformTargetCandidates,
  resolveRegistryDistribution,
  resolveRegistryPlatformTarget,
  searchRank,
  validateArchiveEntries,
  type AcpRegistryAgent,
  type AcpRegistryFetch,
  type AcpRegistryPlatformTarget,
  type AcpRegistryResponseLike,
} from '../server/agents/acpRegistry.js';
import {
  REGISTRY_BUILTIN_AGENT_MAP,
  builtinAgentForRegistry,
  createCustomAcpLocalSpec,
  createCustomAcpRegistrySpec,
  customAcpSpecToDefinition,
  deleteCustomAcpSpec,
  findCustomAcpSpecsByRegistryAgent,
  loadCustomAcpSpecs,
  normalizeLocalAcpInput,
  publicCustomAcpSpec,
  resolveLocalAcpCommand,
  sanitizeRegistryMeta,
} from '../server/agents/customAcpAgents.js';

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    failures.push(`${name}: ${(error as Error).message}`);
    console.log(`  ✗ ${name}\n    ${(error as Error).message}`);
  }
}

const hostPlatform = process.platform;
const hostArch = process.arch;
const hostTarget = resolveRegistryPlatformTarget(
  hostPlatform,
  hostArch,
  hostPlatform === 'linux' ? 'gnu' : undefined
);
const testRoot = path.join(process.env.CLAB_DATA_DIR!, 'acp-registry-suite');
let serviceCounter = 0;

function nextDir(label: string): string {
  serviceCounter += 1;
  const dir = path.join(testRoot, `${serviceCounter}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeResponse(
  bytes: Uint8Array,
  init: { ok?: boolean; status?: number; url?: string } = {}
): AcpRegistryResponseLike {
  const chunkSize = Math.max(1, Math.ceil(bytes.byteLength / 3));
  let offset = 0;
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    ...(init.url ? { url: init.url } : {}),
    body: {
      getReader() {
        return {
          async read() {
            if (offset >= bytes.byteLength) return { done: true as const };
            const value = bytes.slice(offset, offset + chunkSize);
            offset += value.byteLength;
            return { done: false as const, value };
          },
          async cancel() {},
        };
      },
    },
  };
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const ALPHA_ARCHIVE = 'https://cdn.example.test/alpha.bin';
const BAD_SHA_ARCHIVE = 'https://cdn.example.test/bad-sha.bin';
const ESCAPE_ARCHIVE = 'https://cdn.example.test/escape.bin';
const MISSING_CMD_ARCHIVE = 'https://cdn.example.test/missing-cmd.tar.gz';
const FALLBACK_ARCHIVE = 'https://cdn.example.test/fallback.bin';
const OTHER_ARCHIVE = 'https://cdn.example.test/other.bin';
const CDN_ICON = 'https://cdn.agentclientprotocol.com/registry/alpha/icon.svg';

const alphaBytes = Buffer.from('#!/bin/sh\necho alpha-binary\n');
const badShaBytes = Buffer.from('bad-sha-payload');

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
  header.write('        ', 148, 8);
  header.write('0', 156, 1);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

function buildTarGz(files: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  for (const file of files) {
    chunks.push(tarHeader(file.name, file.data.length), file.data);
    const pad = (512 - (file.data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

const missingCmdArchive = buildTarGz([{ name: 'other.exe', data: Buffer.from('not-declared-executable') }]);

function locateSystemTar(): string | undefined {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidates = process.platform === 'win32' ? ['tar.exe', 'tar'] : ['tar'];
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        /* 继续找 */
      }
    }
  }
  return undefined;
}
const fallbackBytes = Buffer.from('fallback-payload');

const hostTargetSafe = hostTarget ?? 'linux-x86_64';
const otherTarget: AcpRegistryPlatformTarget =
  hostTargetSafe === 'darwin-aarch64' ? 'linux-x86_64' : 'darwin-aarch64';

const REGISTRY_FIXTURE = {
  version: '1.0.0',
  agents: [
    {
      id: 'alpha',
      name: 'Alpha Agent',
      version: '1.2.3',
      description: 'Alpha coding agent',
      authors: ['Acme'],
      license: 'MIT',
      website: 'https://alpha.example.test',
      repository: 'https://github.com/acme/alpha',
      icon: CDN_ICON,
      distribution: {
        binary: {
          [hostTargetSafe]: {
            archive: ALPHA_ARCHIVE,
            cmd: 'bin/alpha.exe',
            sha256: sha256Hex(alphaBytes),
            args: ['--stdio'],
            env: { ALPHA_MODE: 'stdio' },
          },
        },
      },
    },
    {
      id: 'beta',
      name: 'Beta Agent',
      version: '2.0.0',
      description: 'Beta npm agent',
      authors: ['BetaLabs'],
      icon: 'https://evil.example.test/icon.svg',
      distribution: {
        npx: {
          package: '@test/beta-acp@2.0.0',
          args: ['--stdio'],
          env: { BETA_KEY: 'beta' },
        },
      },
    },
    {
      id: 'gamma',
      name: 'Gamma Agent',
      version: '3.1.0',
      description: 'Gamma python agent',
      authors: ['GammaOrg'],
      distribution: {
        uvx: {
          package: 'gamma-acp==3.1.0',
          args: ['--stdio'],
          env: { GAMMA_KEY: 'gamma' },
        },
      },
    },
    {
      id: 'claude-acp',
      name: 'Claude Builtin Duplicate',
      version: '0.1.0',
      description: 'Should be hidden by builtin mapping',
      distribution: { npx: { package: 'claude-acp@0.1.0' } },
    },
    {
      id: 'muse-code',
      name: 'Muse Builtin Duplicate',
      version: '1.5.5',
      description: 'Should be hidden by builtin mapping',
      distribution: { npx: { package: 'muse-code@1.5.5' } },
    },
    {
      id: 'bad-sha',
      name: 'Bad Checksum',
      version: '1.0.0',
      description: 'Checksum mismatch fixture',
      distribution: {
        binary: {
          [hostTargetSafe]: {
            archive: BAD_SHA_ARCHIVE,
            cmd: 'bad-sha.exe',
            sha256: sha256Hex('different-payload'),
          },
        },
      },
    },
    {
      id: 'escape',
      name: 'Escape Command',
      version: '1.0.0',
      description: 'Unsafe command path fixture',
      distribution: {
        binary: {
          [hostTargetSafe]: {
            archive: ESCAPE_ARCHIVE,
            cmd: '../escape.exe',
          },
        },
      },
    },
    {
      id: 'missing-cmd',
      name: 'Missing Command',
      version: '1.0.0',
      description: 'Archive without declared executable',
      distribution: {
        binary: {
          [hostTargetSafe]: {
            archive: MISSING_CMD_ARCHIVE,
            cmd: 'missing.exe',
          },
        },
      },
    },
    {
      id: 'other-platform',
      name: 'Other Platform',
      version: '1.0.0',
      description: 'Binary for another platform',
      distribution: {
        binary: {
          [otherTarget]: {
            archive: OTHER_ARCHIVE,
            cmd: 'other',
          },
        },
      },
    },
    {
      id: 'win-fallback',
      name: 'Win Fallback',
      version: '1.0.0',
      description: 'Windows x64 binary for ARM fallback',
      distribution: {
        binary: {
          'windows-x86_64': {
            archive: FALLBACK_ARCHIVE,
            cmd: 'fallback.exe',
          },
        },
      },
    },
    {
      id: 'invalid-entry',
      name: '',
      version: '1.0.0',
      description: '',
      distribution: {},
    },
  ],
};
const REGISTRY_TEXT = JSON.stringify(REGISTRY_FIXTURE);
const DOWNLOAD_FIXTURE = new Map<string, Uint8Array>([
  [ALPHA_ARCHIVE, alphaBytes],
  [BAD_SHA_ARCHIVE, badShaBytes],
  [ESCAPE_ARCHIVE, Buffer.from('escape-payload')],
  [MISSING_CMD_ARCHIVE, missingCmdArchive],
  [FALLBACK_ARCHIVE, fallbackBytes],
]);

interface FetchFacadeState {
  log: string[];
  failRegistry: boolean;
}

function makeFakeFetch(state: FetchFacadeState): AcpRegistryFetch {
  return async url => {
    state.log.push(url);
    if (url === ACP_REGISTRY_URL) {
      if (state.failRegistry) throw new Error('offline fixture');
      return makeResponse(new TextEncoder().encode(REGISTRY_TEXT));
    }
    const data = DOWNLOAD_FIXTURE.get(url);
    if (!data) return makeResponse(new Uint8Array(0), { ok: false, status: 404 });
    return makeResponse(data, { url });
  };
}

function countUrl(log: string[], url: string): number {
  return log.filter(entry => entry === url).length;
}

function hostServiceOptions(dir: string) {
  return {
    dataDir: dir,
    platform: hostPlatform,
    arch: hostArch,
    ...(hostPlatform === 'linux' ? { linuxLibc: 'gnu' as const } : {}),
  };
}

async function expectAcpError(
  promise: Promise<unknown>,
  reason: AcpRegistryError['reason'],
  messagePattern?: RegExp
): Promise<AcpRegistryError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(
      error instanceof AcpRegistryError,
      `应以 AcpRegistryError 失败，实际是 ${error instanceof Error ? error.name : String(error)}：${(error as Error)?.message}`
    );
    assert.equal(error.reason, reason, `错误原因应为 ${reason}，实际是 ${error.reason}（${error.message}）`);
    if (messagePattern) assert.match(error.message, messagePattern);
    return error;
  }
  assert.fail(`预期以 ${reason} 失败，但调用成功返回`);
}

async function main(): Promise<void> {
  fs.rmSync(testRoot, { recursive: true, force: true });
  fs.mkdirSync(testRoot, { recursive: true });

  console.log('\n[1] ACP Registry 纯函数');
  await check('平台目标解析：linux glibc / musl / darwin / windows / 不支持平台', () => {
    assert.equal(resolveRegistryPlatformTarget('linux', 'x64', 'gnu'), 'linux-x86_64');
    assert.equal(resolveRegistryPlatformTarget('linux', 'arm64', 'musl'), 'linux-aarch64-musl');
    assert.equal(resolveRegistryPlatformTarget('darwin', 'arm64', undefined), 'darwin-aarch64');
    assert.equal(resolveRegistryPlatformTarget('win32', 'x64', undefined), 'windows-x86_64');
    assert.equal(resolveRegistryPlatformTarget('freebsd', 'x64', undefined), undefined);
    assert.equal(resolveRegistryPlatformTarget('linux', 'ia32', 'gnu'), undefined);
    assert.deepEqual(resolvePlatformTargetCandidates('windows-aarch64'), [
      'windows-aarch64',
      'windows-x86_64',
    ]);
    assert.deepEqual(resolvePlatformTargetCandidates('linux-x86_64'), ['linux-x86_64']);
    assert.deepEqual(resolvePlatformTargetCandidates(undefined), []);
  });

  await check('归档条目 / 命令路径校验拒绝路径穿越与绝对路径', () => {
    assert.deepEqual(normalizeRegistryCommandPath('bin/agent'), ['bin', 'agent']);
    assert.deepEqual(normalizeRegistryCommandPath('./bin/agent.exe'), ['bin', 'agent.exe']);
    assert.deepEqual(normalizeRegistryCommandPath('bin\\agent.exe'), ['bin', 'agent.exe']);
    assert.equal(normalizeRegistryCommandPath(''), undefined);
    assert.equal(normalizeRegistryCommandPath('../agent'), undefined);
    assert.equal(normalizeRegistryCommandPath('bin/../../agent'), undefined);
    assert.equal(normalizeRegistryCommandPath('bin/./agent'), undefined);
    assert.equal(normalizeRegistryCommandPath('/usr/bin/agent'), undefined);
    assert.equal(normalizeRegistryCommandPath('C:/agent.exe'), undefined);
    assert.equal(normalizeRegistryCommandPath('C:\\agent.exe'), undefined);
    assert.equal(validateArchiveEntries('bin/agent\nREADME.md\n./\n'), true);
    assert.equal(validateArchiveEntries('bin/agent\n../evil\n'), false);
    assert.equal(validateArchiveEntries('/etc/passwd\n'), false);
    assert.equal(validateArchiveEntries('bin/..\n'), false);
  });

  await check('归档类型识别覆盖 tar.gz / tar.bz2 / zip / 原始二进制', () => {
    assert.equal(archiveKind('https://cdn.example.test/a.tar.gz?x=1'), 'tar_gz');
    assert.equal(archiveKind('https://cdn.example.test/a.tgz'), 'tar_gz');
    assert.equal(archiveKind('https://cdn.example.test/a.tar.bz2'), 'tar_bz2');
    assert.equal(archiveKind('https://cdn.example.test/a.zip?download=1'), 'zip');
    assert.equal(archiveKind('https://cdn.example.test/a.bin'), 'raw');
    assert.equal(archiveKind('https://cdn.example.test/download'), 'raw');
  });

  await check('npx / uvx 包规格解析与命令名推断', () => {
    assert.deepEqual(parseNpxPackageSpec('@scope/pkg@1.2.3'), { name: '@scope/pkg', version: '1.2.3' });
    assert.deepEqual(parseNpxPackageSpec('plain@v2.0.0-beta.1'), {
      name: 'plain',
      version: '2.0.0-beta.1',
    });
    assert.deepEqual(parseUvxPackageSpec('pkg==1.2.3'), { name: 'pkg', version: '1.2.3' });
    assert.deepEqual(parseUvxPackageSpec('pkg@v1.2.3'), { name: 'pkg', version: '1.2.3' });
    assert.deepEqual(packageCommandCandidates('alpha', '@scope/alpha-acp'), [
      'alpha',
      'alpha-acp',
    ]);
    assert.deepEqual(packageCommandCandidates('beta-agent', '@scope/beta-acp'), [
      'beta-agent',
      'beta-acp',
      'beta',
    ]);
    assert.equal(npmCommandName('alpha', '@scope/alpha-acp', 'cli.js'), 'alpha-acp');
    assert.equal(npmCommandName('alpha', '@scope/alpha-acp', { 'alpha-acp': 'cli.js' }), 'alpha-acp');
    assert.equal(
      npmCommandName('alpha', '@scope/alpha-acp', { other: 'cli.js', another: 'cli2.js' }),
      undefined
    );
    assert.equal(npmCommandName('alpha', '@scope/alpha-acp', { a: 'same.js', b: 'same.js' }), 'a');
  });

  await check('搜索排序规则与稳定排序', () => {
    const base: AcpRegistryAgent = {
      id: 'gamma-agent',
      name: 'Gamma Agent',
      version: '1.0.0',
      description: 'handles widgets',
      authors: ['Acme'],
      distribution: {},
    };
    assert.equal(searchRank(base, '  '), 100);
    assert.equal(searchRank(base, 'gamma-agent'), 0);
    assert.equal(searchRank(base, 'Gamma Agent'), 0);
    assert.equal(searchRank(base, 'gam'), 10);
    assert.equal(searchRank(base, 'agent gam'), 20);
    assert.equal(searchRank({ ...base, id: 'xgamma', name: 'X' }, 'gamma'), 30);
    assert.equal(searchRank({ ...base, id: 'x', name: 'Y' }, 'acme'), 40);
    assert.equal(searchRank({ ...base, id: 'x', name: 'Y' }, 'widgets'), 50);
    assert.equal(searchRank({ ...base, id: 'x', name: 'Y' }, 'nomatch'), undefined);
    const ranked = rankRegistryAgents(
      [
        { ...base, id: 'z-other', name: 'Z Other', authors: ['Someone'], description: 'mentions gamma' },
        { ...base, id: 'xgamma-first', name: 'Alpha First', authors: ['Someone'], description: 'first' },
        base,
      ].map(agent => ({ ...agent, version: '1.0.0' })),
      'gamma'
    );
    assert.deepEqual(
      ranked.map(entry => entry.agent.id),
      ['gamma-agent', 'xgamma-first', 'z-other']
    );
    assert.deepEqual(
      ranked.map(entry => entry.rank),
      [10, 30, 50]
    );
  });

  await check('索引解析：丢弃无效条目、拒绝坏外壳 / 超量 / 非法 JSON', () => {
    const parsed = parseRegistryIndexText(REGISTRY_TEXT);
    assert.equal(parsed.discarded, 1);
    assert.equal(parsed.index.version, '1.0.0');
    assert.equal(parsed.index.agents.length, REGISTRY_FIXTURE.agents.length - 1);
    const alpha = parsed.index.agents.find(agent => agent.id === 'alpha')!;
    assert.equal(alpha.distribution.binary?.[hostTargetSafe]?.sha256, sha256Hex(alphaBytes));
    assert.throws(
      () => parseRegistryIndexText('{not json'),
      (error: unknown) => error instanceof AcpRegistryError && error.reason === 'registry_unavailable'
    );
    assert.throws(
      () => parseRegistryIndex({ version: '1', agents: new Array(513).fill({}) }),
      (error: unknown) => error instanceof AcpRegistryError && error.reason === 'registry_unavailable'
    );
    assert.throws(
      () => parseRegistryIndex({ version: '', agents: [] }),
      (error: unknown) => error instanceof AcpRegistryError && error.reason === 'registry_unavailable'
    );
    assert.throws(
      () => parseRegistryIndex({ version: '1', agents: 'nope' }),
      (error: unknown) => error instanceof AcpRegistryError && error.reason === 'registry_unavailable'
    );
    // 不合法图标 / 非 https 地址让整条条目被丢弃，而不是带着坏 URL 进列表
    const badIcon = parseRegistryIndex({
      version: '1',
      agents: [
        {
          id: 'bad-icon',
          name: 'Bad Icon',
          version: '1.0.0',
          description: '',
          icon: 'http://insecure.example.test/icon.svg',
          distribution: {},
        },
      ],
    });
    assert.equal(badIcon.index.agents.length, 0);
    assert.equal(badIcon.discarded, 1);
  });

  await check('发行方式选择：binary 优先，缺失时回落 npx / uvx，Windows ARM 回退 x64', () => {
    const agents = parseRegistryIndexText(REGISTRY_TEXT).index.agents;
    const alpha = agents.find(agent => agent.id === 'alpha')!;
    const beta = agents.find(agent => agent.id === 'beta')!;
    const gamma = agents.find(agent => agent.id === 'gamma')!;
    const fallback = agents.find(agent => agent.id === 'win-fallback')!;
    const alphaWithNpx: AcpRegistryAgent = {
      ...alpha,
      distribution: { ...alpha.distribution, npx: { package: 'alpha@1.2.3' } },
    };
    const auto = resolveRegistryDistribution({ agent: alphaWithNpx, platformTarget: hostTarget });
    assert.equal(auto?.kind, 'binary');
    assert.equal(auto?.binaryPlatformTarget, hostTarget);
    const preferNpx = resolveRegistryDistribution({
      agent: alphaWithNpx,
      platformTarget: hostTarget,
      preference: 'npx',
    });
    assert.equal(preferNpx?.kind, 'npx');
    assert.equal(preferNpx?.packageName, 'alpha@1.2.3');
    assert.equal(resolveRegistryDistribution({ agent: beta, platformTarget: hostTarget })?.kind, 'npx');
    assert.equal(resolveRegistryDistribution({ agent: gamma, platformTarget: hostTarget })?.kind, 'uvx');
    const arm = resolveRegistryDistribution({ agent: fallback, platformTarget: 'windows-aarch64' });
    assert.equal(arm?.kind, 'binary');
    assert.equal(arm?.binaryPlatformTarget, 'windows-x86_64');
    assert.equal(resolveRegistryDistribution({ agent: fallback, platformTarget: 'linux-x86_64' }), undefined);
    assert.equal(resolveRegistryDistribution({ agent: alpha, platformTarget: undefined }), undefined);
  });

  console.log('\n[2] 搜索与索引缓存');
  const searchDir = nextDir('search');
  const searchState: FetchFacadeState = { log: [], failRegistry: false };
  const availableManagers = new Map<string, string>();
  let searchNow = 1_000_000;
  const searchService = createAcpRegistry({
    ...hostServiceOptions(searchDir),
    fetchImpl: makeFakeFetch(searchState),
    resolveExecutable: command => availableManagers.get(command),
    now: () => searchNow,
    sleep: async () => {},
  });

  await check('搜索隐藏内置 / 不兼容平台 / 缺包管理器条目，并透出完整性等级', async () => {
    const { agents } = await searchService.search({ limit: 512 });
    const ids = agents.map(agent => agent.id);
    assert.ok(ids.includes('alpha'), '应包含当前平台二进制条目');
    assert.ok(!ids.includes('claude-acp'), '内置映射的 Registry id 不应出现');
    assert.ok(!ids.includes('muse-code'), 'Muse Code 内置映射的 Registry id 不应出现');
    assert.ok(!ids.includes('beta'), '缺 npm 时 npx 条目不应出现');
    assert.ok(!ids.includes('gamma'), '缺 uv 时 uvx 条目不应出现');
    assert.ok(!ids.includes('other-platform'), '不兼容平台条目不应出现');
    assert.ok(!ids.includes('invalid-entry'), '无效条目不应出现');
    const alpha = agents.find(agent => agent.id === 'alpha')!;
    assert.equal(alpha.name, 'Alpha Agent');
    assert.equal(alpha.version, '1.2.3');
    assert.equal(alpha.distribution, 'binary');
    assert.equal(alpha.integrity, 'sha256');
    assert.equal(alpha.icon, CDN_ICON);
    assert.deepEqual(alpha.authors, ['Acme']);
    assert.equal(alpha.license, 'MIT');
    assert.equal(alpha.website, 'https://alpha.example.test');
    assert.equal(alpha.repository, 'https://github.com/acme/alpha');
    assert.equal(alpha.added, false);
  });

  await check('搜索：added 标记、包管理器可用性变化、非 CDN 图标置空', async () => {
    const added = await searchService.search({
      query: 'alpha',
      addedRegistryIds: { alpha: 'customacp-12345678' },
    });
    assert.equal(added.agents.length, 1);
    assert.equal(added.agents[0]!.id, 'alpha');
    assert.equal(added.agents[0]!.added, true);

    availableManagers.set('npm', path.join(searchDir, 'fake-bin', 'npm'));
    const withNpm = await searchService.search({ query: 'beta' });
    assert.equal(withNpm.agents.length, 1);
    assert.equal(withNpm.agents[0]!.id, 'beta');
    assert.equal(withNpm.agents[0]!.distribution, 'npx');
    assert.equal(withNpm.agents[0]!.integrity, 'registry');
    assert.equal(withNpm.agents[0]!.icon, null);
    const gammaStillHidden = await searchService.search({ query: 'gamma' });
    assert.equal(gammaStillHidden.agents.length, 0);

    availableManagers.set('uv', path.join(searchDir, 'fake-bin', 'uv'));
    const withUv = await searchService.search({ query: 'gamma' });
    assert.equal(withUv.agents.length, 1);
    assert.equal(withUv.agents[0]!.id, 'gamma');
    assert.equal(withUv.agents[0]!.distribution, 'uvx');
    assert.equal(withUv.agents[0]!.integrity, 'registry');

    const hiddenStillHidden = await searchService.search({ query: 'claude-acp' });
    assert.equal(hiddenStillHidden.agents.length, 0, '即使 npm 可用，内置映射条目仍应隐藏');
    const museStillHidden = await searchService.search({ query: 'muse-code' });
    assert.equal(museStillHidden.agents.length, 0, '即使 npm 可用，Muse Code 内置映射条目仍应隐藏');
  });

  await check('搜索：查询匹配字段、排序、limit 与输入校验', async () => {
    const byAuthor = await searchService.search({ query: 'BetaLabs' });
    assert.deepEqual(byAuthor.agents.map(agent => agent.id), ['beta']);
    const byDescription = await searchService.search({ query: 'coding' });
    assert.deepEqual(byDescription.agents.map(agent => agent.id), ['alpha']);
    const limited = await searchService.search({ query: '', limit: 1 });
    assert.equal(limited.agents.length, 1);
    const injected = await searchService.search({ query: "'; DROP TABLE agents; --" });
    assert.deepEqual(injected.agents, []);
    const boundaryOk = await searchService.search({
      query: ` ${'a'.repeat(ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH)} `,
    });
    assert.deepEqual(boundaryOk.agents, []);
    await expectAcpError(
      searchService.search({ query: 'a'.repeat(ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH + 1) }),
      'invalid_input'
    );
    await expectAcpError(searchService.search({ limit: 0 }), 'invalid_input');
    await expectAcpError(searchService.search({ limit: 513 }), 'invalid_input');
    await expectAcpError(searchService.search({ limit: 1.5 }), 'invalid_input');
  });

  await check('索引缓存：5 分钟复用、失败回退内存、60 秒退避、过期后重试', async () => {
    const dir = nextDir('cache');
    const state: FetchFacadeState = { log: [], failRegistry: false };
    const svc = createAcpRegistry({
      ...hostServiceOptions(dir),
      fetchImpl: makeFakeFetch(state),
      resolveExecutable: () => undefined,
      now: () => searchNow,
      sleep: async () => {},
    });
    const first = await svc.search({ query: 'alpha' });
    assert.deepEqual(first.agents.map(agent => agent.id), ['alpha']);
    assert.equal(countUrl(state.log, ACP_REGISTRY_URL), 1);
    const second = await svc.search({ query: 'alpha' });
    assert.deepEqual(second.agents.map(agent => agent.id), ['alpha']);
    assert.equal(countUrl(state.log, ACP_REGISTRY_URL), 1, '5 分钟内应复用内存索引');

    searchNow += 5 * 60 * 1000 + 1;
    state.failRegistry = true;
    const fallback = await svc.search({ query: 'alpha' });
    assert.deepEqual(fallback.agents.map(agent => agent.id), ['alpha'], '刷新失败应回退已有内存索引');
    assert.equal(countUrl(state.log, ACP_REGISTRY_URL), 2);

    state.failRegistry = false;
    searchNow += 1_000;
    await svc.search({ query: 'alpha' });
    assert.equal(countUrl(state.log, ACP_REGISTRY_URL), 2, '失败退避 60 秒内不应再次拉取');

    searchNow += 60 * 1000;
    await svc.search({ query: 'alpha' });
    assert.equal(countUrl(state.log, ACP_REGISTRY_URL), 3, '退避结束后应重新拉取');

    const offlineState: FetchFacadeState = { log: [], failRegistry: true };
    const offline = createAcpRegistry({
      ...hostServiceOptions(dir),
      fetchImpl: makeFakeFetch(offlineState),
      resolveExecutable: () => undefined,
      sleep: async () => {},
    });
    const fromDisk = await offline.search({ query: 'alpha' });
    assert.deepEqual(fromDisk.agents.map(agent => agent.id), ['alpha'], '离线时应回退磁盘缓存');
    assert.ok(countUrl(offlineState.log, ACP_REGISTRY_URL) >= 1);
  });

  console.log('\n[3] 二进制受管安装');
  const binaryDir = nextDir('binary');
  const binaryState: FetchFacadeState = { log: [], failRegistry: false };
  const systemTar = locateSystemTar();
  const binaryService = createAcpRegistry({
    ...hostServiceOptions(binaryDir),
    fetchImpl: makeFakeFetch(binaryState),
    resolveExecutable: command => (command === 'tar' ? systemTar : undefined),
    sleep: async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
    },
  });

  await check('原始归档安装：落盘到受管目录、返回声明参数/环境、重复准备不重复下载', async () => {
    const result = await binaryService.prepare('alpha');
    assert.equal(result.agent.id, 'alpha');
    assert.equal(result.distribution, 'binary');
    assert.deepEqual(result.args, ['--stdio']);
    assert.deepEqual(result.env, { ALPHA_MODE: 'stdio' });
    assert.ok(fs.existsSync(result.executablePath), '可执行文件应存在');
    assert.equal(fs.readFileSync(result.executablePath, 'utf8'), alphaBytes.toString('utf8'));
    assert.equal(path.basename(result.executablePath), 'alpha.exe');
    const expected = path.join(binaryDir, 'acp-tools', 'alpha', '1.2.3', hostTargetSafe, 'bin', 'alpha.exe');
    assert.equal(fs.realpathSync(result.executablePath), fs.realpathSync(expected));
    assert.equal(countUrl(binaryState.log, ALPHA_ARCHIVE), 1);

    const parentEntries = fs.readdirSync(path.join(binaryDir, 'acp-tools', 'alpha')).sort();
    assert.deepEqual(parentEntries, ['1.2.3'], '安装后不应遗留锁文件或临时目录');

    const again = await binaryService.prepare('alpha');
    assert.equal(again.executablePath, result.executablePath);
    assert.equal(countUrl(binaryState.log, ALPHA_ARCHIVE), 1, '已安装时不应重复下载归档');
  });

  await check('并发准备同一 Agent：串行落盘，归档只下载一次', async () => {
    const dir = nextDir('concurrent');
    const state: FetchFacadeState = { log: [], failRegistry: false };
    const svc = createAcpRegistry({
      ...hostServiceOptions(dir),
      fetchImpl: makeFakeFetch(state),
      resolveExecutable: () => undefined,
      sleep: async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
      },
    });
    const [left, right] = await Promise.all([svc.prepare('alpha'), svc.prepare('alpha')]);
    assert.equal(fs.realpathSync(left.executablePath), fs.realpathSync(right.executablePath));
    assert.equal(countUrl(state.log, ALPHA_ARCHIVE), 1);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'acp-tools', 'alpha')).sort(), ['1.2.3']);
  });

  await check('SHA-256 不一致时拒绝安装并清理现场', async () => {
    await expectAcpError(binaryService.prepare('bad-sha'), 'checksum_mismatch');
    const agentDir = path.join(binaryDir, 'acp-tools', 'bad-sha', '1.0.0');
    assert.equal(fs.existsSync(path.join(agentDir, hostTargetSafe)), false);
    const leftovers = fs.existsSync(agentDir) ? fs.readdirSync(agentDir) : [];
    assert.deepEqual(leftovers, [], '失败后不应遗留临时目录、锁文件或半成品');
    assert.equal(countUrl(binaryState.log, BAD_SHA_ARCHIVE), 1);
  });

  await check('命令路径越界在下载前就被拒绝', async () => {
    await expectAcpError(binaryService.prepare('escape'), 'archive_invalid');
    assert.equal(countUrl(binaryState.log, ESCAPE_ARCHIVE), 0);
    assert.equal(fs.existsSync(path.join(binaryDir, 'acp-tools', 'escape', '1.0.0')), false);
  });

  await check('归档缺少声明的可执行文件时拒绝安装', async () => {
    await expectAcpError(binaryService.prepare('missing-cmd'), 'archive_invalid');
    const agentDir = path.join(binaryDir, 'acp-tools', 'missing-cmd', '1.0.0');
    assert.equal(fs.existsSync(path.join(agentDir, hostTargetSafe)), false);
    const leftovers = fs.existsSync(agentDir) ? fs.readdirSync(agentDir) : [];
    assert.deepEqual(leftovers, [], '失败后不应遗留临时目录、锁文件或半成品');
    assert.equal(countUrl(binaryState.log, MISSING_CMD_ARCHIVE), 1);
  });

  await check('内置条目 / 未知 ID / 非法 ID / 不兼容平台 / 未知平台 的拒绝原因', async () => {
    await expectAcpError(binaryService.prepare('claude-acp'), 'agent_not_found', /内置/);
    await expectAcpError(binaryService.prepare('does-not-exist'), 'agent_not_found', /没有/);
    await expectAcpError(binaryService.prepare('Bad ID'), 'invalid_input');
    await expectAcpError(binaryService.prepare(''), 'invalid_input');
    await expectAcpError(binaryService.prepare('other-platform'), 'unsupported_distribution');

    const freebsdDir = nextDir('freebsd');
    const freebsdState: FetchFacadeState = { log: [], failRegistry: false };
    const freebsd = createAcpRegistry({
      dataDir: freebsdDir,
      platform: 'freebsd' as NodeJS.Platform,
      arch: 'x64',
      fetchImpl: makeFakeFetch(freebsdState),
      resolveExecutable: () => undefined,
      sleep: async () => {},
    });
    await expectAcpError(freebsd.prepare('alpha'), 'unsupported_platform');
    const listed = await freebsd.search({ limit: 512 });
    assert.deepEqual(listed.agents, []);
  });

  await check('Windows ARM 在无原生构建时回退安装 x86_64 二进制', async () => {
    const dir = nextDir('win-arm');
    const state: FetchFacadeState = { log: [], failRegistry: false };
    const svc = createAcpRegistry({
      dataDir: dir,
      platform: 'win32',
      arch: 'arm64',
      fetchImpl: makeFakeFetch(state),
      resolveExecutable: () => undefined,
      sleep: async () => {},
    });
    const result = await svc.prepare('win-fallback');
    assert.equal(result.distribution, 'binary');
    assert.equal(result.agent.id, 'win-fallback');
    assert.equal(fs.readFileSync(result.executablePath, 'utf8'), fallbackBytes.toString('utf8'));
    const expected = path.join(dir, 'acp-tools', 'win-fallback', '1.0.0', 'windows-x86_64', 'fallback.exe');
    assert.equal(fs.realpathSync(result.executablePath), fs.realpathSync(expected));
  });

  console.log('\n[4] npx / uvx 安装回执');
  const packageDir = nextDir('package');
  const packageState: FetchFacadeState = { log: [], failRegistry: false };
  const managers = new Map<string, string>();
  const managerNpm = path.join(packageDir, 'fake-bin', hostPlatform === 'win32' ? 'npm.cmd' : 'npm');
  const managerUv = path.join(packageDir, 'fake-bin', hostPlatform === 'win32' ? 'uv.exe' : 'uv');
  managers.set('npm', managerNpm);
  managers.set('uv', managerUv);
  const packageService = createAcpRegistry({
    ...hostServiceOptions(packageDir),
    fetchImpl: makeFakeFetch(packageState),
    resolveExecutable: command => managers.get(command),
    sleep: async () => {},
  });

  const npmRoot = path.join(packageDir, 'acp-tools', 'beta', '2.0.0', 'npm');
  const npmBinDir = hostPlatform === 'win32' ? npmRoot : path.join(npmRoot, 'bin');
  const npmExecutable = path.join(npmBinDir, hostPlatform === 'win32' ? 'beta-acp.cmd' : 'beta-acp');
  const npmPackageRoot = path.join(npmRoot, 'node_modules', '@test', 'beta-acp');
  const receiptDir = path.join(packageDir, 'acp-registry', 'package-installs');
  const npmReceiptPath = path.join(
    receiptDir,
    `beta-${sha256Hex(`npx\0${managerNpm}`).slice(0, 16)}.json`
  );
  let npmReceiptText = '';

  await check('有效的 npx 回执可直接复用，不启动包管理器', async () => {
    fs.mkdirSync(npmBinDir, { recursive: true });
    fs.mkdirSync(npmPackageRoot, { recursive: true });
    fs.writeFileSync(path.join(npmPackageRoot, 'package.json'), JSON.stringify({
      name: '@test/beta-acp',
      version: '2.0.0',
      bin: { 'beta-acp': 'cli.js' },
    }));
    fs.writeFileSync(npmExecutable, 'fake executable');
    npmReceiptText = JSON.stringify({
      agentId: 'beta',
      agentVersion: '2.0.0',
      distribution: 'npx',
      packageSpec: '@test/beta-acp@2.0.0',
      managerPath: managerNpm,
      binDirectory: npmBinDir,
      executablePath: npmExecutable,
      packageRoot: npmPackageRoot,
      packageVersion: '2.0.0',
    });
    fs.mkdirSync(receiptDir, { recursive: true });
    fs.writeFileSync(npmReceiptPath, npmReceiptText);

    const result = await packageService.prepare('beta');
    assert.equal(result.distribution, 'npx');
    assert.equal(result.agent.id, 'beta');
    assert.equal(result.executablePath, npmExecutable);
    assert.deepEqual(result.args, ['--stdio']);
    assert.deepEqual(result.env, { BETA_KEY: 'beta' });
    assert.equal(fs.existsSync(managerNpm), false, '复用回执不应创建或启动假包管理器');
  });

  await check('失效的 npx 回执（版本/清单不匹配）不会被当成已安装', async () => {
    const tampered = JSON.parse(npmReceiptText) as Record<string, unknown>;
    tampered.packageVersion = '9.9.9';
    fs.writeFileSync(npmReceiptPath, JSON.stringify(tampered));
    await expectAcpError(packageService.prepare('beta'), 'install_failed');
  });

  await check('有效的 uvx 回执复用；缺失 uv 时返回 runner_unavailable', async () => {
    const pythonBinDir = path.join(packageDir, 'acp-tools', 'gamma', '3.1.0', 'python', 'bin');
    fs.mkdirSync(pythonBinDir, { recursive: true });
    const uvExecutable = path.join(pythonBinDir, hostPlatform === 'win32' ? 'gamma.cmd' : 'gamma');
    fs.writeFileSync(uvExecutable, 'fake executable');
    const uvReceiptPath = path.join(
      receiptDir,
      `gamma-${sha256Hex(`uvx\0${managerUv}`).slice(0, 16)}.json`
    );
    fs.mkdirSync(receiptDir, { recursive: true });
    fs.writeFileSync(uvReceiptPath, JSON.stringify({
      agentId: 'gamma',
      agentVersion: '3.1.0',
      distribution: 'uvx',
      packageSpec: 'gamma-acp==3.1.0',
      managerPath: managerUv,
      binDirectory: pythonBinDir,
      executablePath: uvExecutable,
      packageVersion: '3.1.0',
    }));
    const result = await packageService.prepare('gamma');
    assert.equal(result.distribution, 'uvx');
    assert.equal(result.executablePath, uvExecutable);
    assert.deepEqual(result.env, { GAMMA_KEY: 'gamma' });
  });

  await check('缺少 npm / uv 时准备对应包条目返回 runner_unavailable', async () => {
    const dir = nextDir('no-runners');
    const state: FetchFacadeState = { log: [], failRegistry: false };
    const svc = createAcpRegistry({
      ...hostServiceOptions(dir),
      fetchImpl: makeFakeFetch(state),
      resolveExecutable: () => undefined,
      sleep: async () => {},
    });
    await expectAcpError(svc.prepare('beta'), 'runner_unavailable', /npm/);
    await expectAcpError(svc.prepare('gamma'), 'runner_unavailable', /uv/);
  });

  console.log('\n[5] 卸载清理边界');
  await check('卸载只删除本 Agent 的受管目录与匹配回执，不触碰兄弟目录或其他 Agent 回执', async () => {
    const dir = nextDir('uninstall');
    const state: FetchFacadeState = { log: [], failRegistry: false };
    const svc = createAcpRegistry({
      ...hostServiceOptions(dir),
      fetchImpl: makeFakeFetch(state),
      resolveExecutable: () => undefined,
      sleep: async () => {},
    });
    const installed = await svc.prepare('alpha');
    const toolsDir = path.join(dir, 'acp-tools');
    const siblingAgentDir = path.join(toolsDir, 'alpha-extra');
    fs.mkdirSync(siblingAgentDir, { recursive: true });
    fs.writeFileSync(path.join(siblingAgentDir, 'keep.txt'), 'keep');
    fs.writeFileSync(path.join(toolsDir, 'keep-root.txt'), 'keep');
    const receiptsDir = path.join(dir, 'acp-registry', 'package-installs');
    fs.mkdirSync(receiptsDir, { recursive: true });
    const matchingReceipt = path.join(receiptsDir, `alpha-${'a'.repeat(16)}.json`);
    fs.writeFileSync(matchingReceipt, JSON.stringify({ agentId: 'alpha', agentVersion: '1.2.3' }));
    const otherReceipt = path.join(receiptsDir, `beta-${'b'.repeat(16)}.json`);
    fs.writeFileSync(otherReceipt, 'not-json-but-other-agent');
    const forgedReceipt = path.join(receiptsDir, `alpha-${'c'.repeat(16)}.json`);
    fs.writeFileSync(forgedReceipt, JSON.stringify({
      agentId: 'someone-else',
      agentVersion: '1.0.0',
      distribution: 'npx',
      packageSpec: '@scope/other@1.0.0',
      managerPath: path.join(dir, 'npm'),
      binDirectory: path.join(dir, 'bin'),
      executablePath: path.join(dir, 'bin', 'other'),
    }));

    const first = await svc.uninstall('alpha');
    assert.deepEqual(first, { agentId: 'alpha', removed: true });
    assert.equal(fs.existsSync(path.join(toolsDir, 'alpha')), false);
    assert.equal(fs.existsSync(installed.executablePath), false);
    assert.equal(fs.existsSync(path.join(siblingAgentDir, 'keep.txt')), true);
    assert.equal(fs.existsSync(path.join(toolsDir, 'keep-root.txt')), true);
    assert.equal(fs.existsSync(matchingReceipt), false, '本 Agent 的旧回执应清理');
    assert.equal(fs.existsSync(otherReceipt), true, '其他 Agent 的回执不能动');
    assert.equal(fs.existsSync(forgedReceipt), true, '冒名回执（agentId 不符）不能删');

    const second = await svc.uninstall('alpha');
    assert.deepEqual(second, { agentId: 'alpha', removed: false });

    const missing = await svc.uninstall('never-installed');
    assert.deepEqual(missing, { agentId: 'never-installed', removed: false });
    await expectAcpError(svc.uninstall('../alpha'), 'invalid_input');
    await expectAcpError(svc.uninstall('Alpha'), 'invalid_input');
  });

  console.log('\n[6] 本地 ACP 声明与存储');
  await check('本地 ACP 表单归一化：裁剪、参数/环境变量解析与上限拒绝', () => {
    const parsed = normalizeLocalAcpInput({
      name: '  My Agent  ',
      command: ' /usr/bin/node ',
      args: ' --stdio \n\n --flag=1 ',
      env: 'API_KEY=abc\n\nMODE = fast ',
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value.name, 'My Agent');
      assert.equal(parsed.value.command, '/usr/bin/node');
      assert.deepEqual(parsed.value.args, ['--stdio', '--flag=1']);
      assert.deepEqual(parsed.value.env, { API_KEY: 'abc', MODE: 'fast' });
    }
    const asObject = normalizeLocalAcpInput({
      name: 'Obj',
      command: 'node',
      args: ['--stdio', '', '  --x  '],
      env: { TOKEN: 'secret', EMPTY: '' },
    });
    assert.equal(asObject.ok, true);
    if (asObject.ok) {
      assert.deepEqual(asObject.value.args, ['--stdio', '--x']);
      assert.deepEqual(asObject.value.env, { TOKEN: 'secret', EMPTY: '' });
    }
    assert.equal(normalizeLocalAcpInput({ name: '', command: 'node' }).ok, false);
    assert.equal(normalizeLocalAcpInput({ name: 'x', command: '' }).ok, false);
    assert.equal(normalizeLocalAcpInput({ name: 'x', command: 'node\nrm' }).ok, false);
    assert.equal(normalizeLocalAcpInput({ name: 'x', command: 'node', env: '1BAD=1' }).ok, false);
    assert.equal(normalizeLocalAcpInput({ name: 'x', command: 'node', env: 'A=1\nA=2' }).ok, false);
    assert.equal(normalizeLocalAcpInput({ name: 'x', command: 'node', env: 'A=a\0b' }).ok, false);
    assert.equal(normalizeLocalAcpInput({ name: 'x', command: 'node', env: 'NO_EQUALS' }).ok, false);
    assert.equal(
      normalizeLocalAcpInput({ name: 'x', command: 'node', args: new Array(65).fill('--x') }).ok,
      false
    );
    const tooManyEnv = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`K${index}`, 'v']));
    assert.equal(normalizeLocalAcpInput({ name: 'x', command: 'node', env: tooManyEnv }).ok, false);
  });

  await check('本地命令解析：空命令 / 不存在 / 可执行文件 / Windows 批处理包装拒绝', () => {
    const empty = resolveLocalAcpCommand('   ');
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.code, 'empty_command');
    const missing = resolveLocalAcpCommand(path.join(testRoot, 'definitely-missing-agent'));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, 'not_found');
    const valid = resolveLocalAcpCommand(process.execPath);
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.ok(fs.existsSync(valid.resolvedPath));
      const normalizePath = (value: string) =>
        process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
      assert.equal(normalizePath(valid.resolvedPath), normalizePath(process.execPath));
    }
    if (process.platform === 'win32') {
      for (const command of ['C:\\tools\\agent.cmd', 'C:\\tools\\AGENT.BAT']) {
        const rejected = resolveLocalAcpCommand(command);
        assert.equal(rejected.ok, false);
        if (!rejected.ok) assert.equal(rejected.code, 'batch_wrapper');
      }
    } else if (process.getuid?.() !== 0) {
      const script = path.join(testRoot, 'noexec-agent.sh');
      fs.writeFileSync(script, '#!/bin/sh\necho hi\n', { mode: 0o644 });
      fs.chmodSync(script, 0o644);
      const rejected = resolveLocalAcpCommand(script);
      assert.equal(rejected.ok, false);
      if (!rejected.ok) assert.equal(rejected.code, 'not_executable');
    }
  });

  await check('Registry 元数据清洗：只保留安全 URL、合法 id/版本与官方图标前缀', () => {
    const raw = sanitizeRegistryMeta({
      agentId: 'alpha',
      version: '1.2.3',
      distribution: 'binary',
      website: 'https://alpha.example.test/docs',
      repository: 'javascript:alert(1)',
      authors: ['Acme', '', 42, 'x'.repeat(257), 'Beta'],
      license: 'MIT',
      icon: CDN_ICON,
    });
    assert.ok(raw);
    assert.equal(raw.agentId, 'alpha');
    assert.equal(raw.website, 'https://alpha.example.test/docs');
    assert.equal(raw.repository, undefined);
    assert.deepEqual(raw.authors, ['Acme', 'Beta']);
    assert.equal(raw.icon, CDN_ICON);
    assert.equal(raw.license, 'MIT');

    const offCdn = sanitizeRegistryMeta({
      agentId: 'alpha',
      version: '1.2.3',
      distribution: 'npx',
      icon: 'https://evil.example.test/icon.svg',
    });
    assert.ok(offCdn);
    assert.equal(offCdn.icon, undefined);
    assert.equal(sanitizeRegistryMeta({ agentId: 'Bad ID', version: '1.0.0', distribution: 'binary' }), null);
    assert.equal(sanitizeRegistryMeta({ agentId: 'alpha', version: '1.0 bad', distribution: 'binary' }), null);
    assert.equal(sanitizeRegistryMeta({ agentId: 'alpha', version: '1.0.0', distribution: 'zip' }), null);
    assert.equal(sanitizeRegistryMeta(null), null);
  });

  await check('本地 ACP 声明：存储隔离、env 不回显、定义转换、删除', () => {
    const normalized = normalizeLocalAcpInput({
      name: 'Local Echo',
      command: process.execPath,
      args: ['agent.js', '--stdio'],
      env: { LOCAL_TOKEN: 'top-secret' },
    });
    assert.equal(normalized.ok, true);
    if (!normalized.ok) return;
    const resolved = resolveLocalAcpCommand(normalized.value.command);
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    const spec = createCustomAcpLocalSpec({ ...normalized.value, resolvedPath: resolved.resolvedPath });
    assert.match(spec.id, /^customacp-[a-f0-9]{8}$/);
    assert.equal(spec.source, 'local');
    assert.equal(spec.command, resolved.resolvedPath);
    assert.deepEqual(spec.args, ['agent.js', '--stdio']);
    assert.deepEqual(spec.env, { LOCAL_TOKEN: 'top-secret' });

    const storePath = path.join(process.env.CLAB_DATA_DIR!, 'custom-acp-agents.json');
    assert.ok(storePath.startsWith(path.resolve(process.env.CLAB_DATA_DIR!)), '存储必须位于临时数据目录');
    assert.ok(fs.existsSync(storePath), '声明应写入临时数据目录下的存储文件');
    const stored = JSON.parse(fs.readFileSync(storePath, 'utf8')) as Array<{ id: string }>;
    assert.ok(stored.some(item => item.id === spec.id));
    assert.ok(loadCustomAcpSpecs().some(item => item.id === spec.id));

    const publicSpec = publicCustomAcpSpec(spec);
    assert.equal('env' in publicSpec, false, '列表接口数据不应回显 env');
    assert.equal(publicSpec.name, 'Local Echo');

    const definition = customAcpSpecToDefinition(spec);
    assert.equal(definition.descriptor.id, spec.id);
    assert.equal(definition.descriptor.kind, 'acp');
    assert.equal(definition.descriptor.custom, true);
    assert.deepEqual(definition.descriptor.customAcp, { source: 'local' });
    assert.equal(definition.descriptor.name, 'Local Echo');
    assert.equal(definition.descriptor.command, resolved.resolvedPath);
    assert.equal(definition.acp?.command, undefined);
    assert.deepEqual(definition.acp?.args, ['agent.js', '--stdio']);
    assert.deepEqual(definition.acp?.env, { LOCAL_TOKEN: 'top-secret' });
    assert.equal(definition.acp?.probeSession, true);

    const removed = deleteCustomAcpSpec(spec.id);
    assert.equal(removed?.id, spec.id);
    assert.equal(deleteCustomAcpSpec(spec.id), null);
    assert.equal(loadCustomAcpSpecs().some(item => item.id === spec.id), false);
  });

  await check('Registry 来源声明：env 过滤、按 Registry id 查找、内置映射查询', () => {
    const meta = sanitizeRegistryMeta({
      agentId: 'alpha',
      version: '1.2.3',
      distribution: 'binary',
      icon: CDN_ICON,
    });
    assert.ok(meta);
    const spec = createCustomAcpRegistrySpec({
      name: 'Alpha Agent',
      command: process.execPath,
      args: ['--stdio'],
      env: { GOOD_KEY: 'ok', 'BAD-KEY': 'drop', NUL_VALUE: 'a\0b' } as Record<string, string>,
      description: 'From registry',
      registry: meta,
    });
    assert.equal(spec.source, 'registry');
    assert.deepEqual(spec.env, { GOOD_KEY: 'ok' }, '非法环境变量名/值在落盘前应被过滤');
    assert.equal(findCustomAcpSpecsByRegistryAgent('alpha').some(item => item.id === spec.id), true);
    assert.equal(findCustomAcpSpecsByRegistryAgent('beta').length, 0);
    assert.equal('env' in publicCustomAcpSpec(spec), false);

    const definition = customAcpSpecToDefinition(spec);
    assert.equal(definition.descriptor.vendor, 'ACP Registry');
    assert.deepEqual(definition.descriptor.customAcp, {
      source: 'registry',
      registryAgentId: 'alpha',
      registryVersion: '1.2.3',
      distribution: 'binary',
    });
    assert.deepEqual(definition.acp?.env, { GOOD_KEY: 'ok' });

    const localSpec = customAcpSpecToDefinition({
      id: 'customacp-00000000',
      name: 'No Env Local',
      source: 'local',
      command: process.execPath,
      args: [],
      createdAt: Date.now(),
    });
    assert.equal(localSpec.acp?.env, undefined);

    assert.equal(builtinAgentForRegistry('claude-acp'), 'claude');
    assert.equal(builtinAgentForRegistry(' qoder '), 'qoder');
    assert.equal(builtinAgentForRegistry('muse-code'), 'muse-code');
    assert.equal(builtinAgentForRegistry('alpha'), undefined);
    assert.ok(Object.keys(REGISTRY_BUILTIN_AGENT_MAP).length >= 19);

    assert.equal(deleteCustomAcpSpec(spec.id)?.id, spec.id);
    assert.equal(findCustomAcpSpecsByRegistryAgent('alpha').length, 0);
  });

  assert.ok(hostTarget, `当前平台 ${hostPlatform}-${hostArch} 应有对应 Registry 平台目标`);
}

try {
  await main();
} catch (error) {
  failed++;
  failures.push(`未捕获异常: ${(error as Error)?.stack || String(error)}`);
  console.error('\n未捕获异常：', error);
} finally {
  try {
    fs.rmSync(testRoot, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响断言结果 */
  }
}

console.log(`\n===== ACP Registry 验证：${passed} 通过，${failed} 失败 =====`);
if (failed > 0) {
  console.log('失败项：');
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('全部通过');
}
