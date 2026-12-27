import path from 'node:path';
import https from 'node:https';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { type AgentRuntime, type runtimeEvidence, runtimeBusy } from '../../shared/agent-runtime.js';
import { AcpRegistryError, createAcpRegistry, resolveRegistryDistribution, resolveRegistryPlatformTarget, type AcpRegistryAgent } from './acpRegistry.js';
import { activeRuntime, activateRuntime, runtimeRoot, runtimeSources, stableVersion, validRuntimeVersion } from './runtimeFiles.js';
import { withSystemHttpsProxy } from './antigravityNetwork.js';
import { privateRelease } from './privateReleases.js';
import type { AcpRegistryFetch } from './acpRegistry.js';
import { findExecutable, isUnresolvedShim, resolveAnyLaunchTarget, runCapture, userAgentBinDirs } from './probe.js';
import {
  cancelVendorComponentDownload, listVendorComponentStatuses, startVendorComponentDownload, vendorComponentStatus,
} from './vendorComponents.js';

type Client = ReturnType<typeof createAcpRegistry>;
type Dependencies = {
  busy: () => boolean;
  detect: (id: string) => Promise<ReturnType<typeof runtimeEvidence>>;
  probe: (id: string) => Promise<boolean>;
  client?: (signal: AbortSignal, progress: (bytes: number) => void) => Pick<Client, 'resolveBuiltin' | 'stageBuiltin'>;
};

const platform = resolveRegistryPlatformTarget(process.platform, process.arch, undefined);
function newer(candidate: string, version: string) {
  const [a, rcA] = candidate.split('-rc.');
  const [b, rcB] = version.split('-rc.');
  if (a !== b) return a.localeCompare(b, 'en', { numeric: true }) > 0;
  return rcB !== undefined && (rcA === undefined || Number(rcA) > Number(rcB));
}

// Node fetch in the desktop harness ignores the user's proxy by default.
// Scope proxy handling to public registry/download requests, never the whole process.
const fetchRuntime: AcpRegistryFetch = async (url, init) => {
  let target = new URL(url);
  // Meta redirects requests with no client identifier to an HTML page.
  const headers = { 'user-agent': 'Clab/1.0', accept: 'application/octet-stream', ...init?.headers };
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (target.protocol !== 'https:' || target.username || target.password) {
      throw new Error('安装源地址无效');
    }
    const env = await withSystemHttpsProxy(process.env, target);
    if (!(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY)) {
      return fetch(target, { ...init, headers });
    }
    const agentOptions = { proxyEnv: env, keepAlive: false };
    const agent = new https.Agent(agentOptions);
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      https.get(target, { agent, signal: init?.signal, headers }, resolve).on('error', reject);
    });
    const status = res.statusCode ?? 500;
    if (status >= 200 && status < 300) {
      return { ok: true, status, url: target.href,
        body: Readable.toWeb(res, { strategy: { highWaterMark: 2 } }) as ReadableStream<Uint8Array> };
    }
    res.destroy();
    if (!res.headers.location || ![301, 302, 303, 307, 308].includes(status)) {
      return { ok: false, status };
    }
    target = new URL(res.headers.location, target);
  }
  throw new Error('安装源重定向次数过多');
};

async function release(id: string, client: Pick<Client, 'resolveBuiltin'>, signal: AbortSignal): Promise<AcpRegistryAgent> {
  const source = runtimeSources.get(id)!;
  if (source.pinned) {
    const agent = privateRelease(id, platform);
    if (!agent) throw new Error('当前系统没有可校验的官方安装包。');
    return agent;
  }
  if (source.uv) {
    return { id, name: id, version: '0.19.0', description: '',
      distribution: { uvx: { package: 'hermes-agent==0.19.0' } } };
  }
  if (source.binary) {
    const agent = await client.resolveBuiltin(id);
    const target = resolveRegistryDistribution({ agent, platformTarget: platform, preference: 'binary' })?.binaryTarget;
    if (!target) throw new Error('当前系统没有可用的官方安装包，请使用手动安装。');
    if (agent.id !== id || !stableVersion.test(agent.version) || !target.archive.startsWith(source.binary) ||
        !target.sha256?.match(/^[a-f0-9]{64}$/i) ||
        ![source.bin, source.bin + '.exe'].includes(target.cmd.replace(/^\.\//, ''))) {
      throw new Error('官方安装包的来源、校验值或程序名与预期不符。');
    }
    return agent;
  }

  // Neither package names, registry endpoints nor command lines come from the renderer.
  const pkg = source.npm!;
  const response = await fetch('https://registry.npmjs.org/' + pkg.replace('/', '%2f') + '/latest', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), redirect: 'error',
  });
  if (!response.ok) throw new Error('无法查询 npm 版本（HTTP ' + response.status + '）。');
  const meta = await response.json() as { name: string; version: string; bin?: Record<string, string> };
  if (meta.name !== pkg || !validRuntimeVersion(id, meta.version) || !meta.bin?.[source.bin]) {
    throw new Error('npm 安装包名称、版本或程序入口与预期不符。');
  }
  return { id, name: id, description: '', version: meta.version,
    distribution: { npx: { package: pkg + '@' + meta.version } } };
}

function localManager(name: 'npm' | 'uv') {
  const file = findExecutable(name, userAgentBinDirs());
  if (!file || (name === 'npm' && !findExecutable('node', userAgentBinDirs()))) return;
  const target = resolveAnyLaunchTarget(file);
  return target.problem || isUnresolvedShim(target, file) ? undefined : file;
}

async function stageRuntime(next: AcpRegistryAgent, signal: AbortSignal, progress: (bytes: number) => void) {
  const spec = runtimeSources.get(next.id)!;
  const options = { dataDir: runtimeRoot, signal, onDownload: progress, fetchImpl: fetchRuntime };
  const manager = spec.npm ? 'npm' : spec.uv ? 'uv' : undefined;
  let executable = manager && localManager(manager);
  if (manager && !executable) {
    const bootstrap = privateRelease(manager === 'npm' ? 'clab-node' : 'clab-uv', platform);
    if (!bootstrap) throw new Error('缺少适合当前平台的安装工具。');
    const { executablePath } = await createAcpRegistry(options).stageBuiltin(bootstrap);
    signal.throwIfAborted();
    executable = manager === 'uv' ? executablePath :
      path.join(path.dirname(executablePath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
    progress(0);
  }
  return createAcpRegistry({
    ...options, builtinHermes: !!spec.uv, builtinNpmCommand: spec.npm ? spec.bin : undefined,
    resolveExecutable: command => command === manager ? executable :
      findExecutable(command, userAgentBinDirs()) ?? undefined,
  }).stageBuiltin(next);
}

export function createRuntimeManager(deps: Dependencies) {
  const states = new Map<string, AgentRuntime>();
  const controllers = new Map<string, AbortController>();
  const vendors = listVendorComponentStatuses().filter(item => !runtimeSources.has(item.id));

  function status(id: string): AgentRuntime | undefined {
    const spec = runtimeSources.get(id);
    const vendor = vendors.find(item => item.id === id);
    if (!spec && !vendor) return;
    const managed = activeRuntime(id)?.receipt.version;
    const component = vendor && vendorComponentStatus(vendor.id);
    const source = spec?.npm || spec?.uv || spec?.pinned || (spec?.binary ? new URL(spec.binary).hostname : id === 'codex' ? '@openai/codex' : 'Google');
    const state = states.get(id) ?? { id, source, phase: 'idle' };
    const dependency = spec?.npm ? 'node' : spec?.uv ? 'uv' : undefined;
    const blocked = spec?.pinned && !privateRelease(id, platform) ? '当前系统暂无已校验的安装包。' : undefined;
    return { ...state, dependency, blocked, managed, bundled: !!component?.installed, total: component?.approxBytes,
      ...(component?.state === 'downloading' && {
        phase: 'installing', bytes: component.receivedBytes, total: component.totalBytes,
      }) };
  }

  async function perform(task: AgentRuntime, check: boolean, controller: AbortController) {
    const { id } = task;
    const { signal } = controller;
    const prior = activeRuntime(id);
    const vendor = vendors.find(v => v.id === id);
    let changed = false;
    try {
      if (task.phase === 'detecting') {
        const evidence = await deps.detect(id);
        signal.throwIfAborted();
        if (evidence === 'present') {
          task.phase = 'idle';
          task.reused = true;
          return;
        }
        if (evidence !== 'missing' || prior || task.bundled) {
          throw new Error(evidence === 'uncertain' ? '检测未完成，请稍后重新检测。' : '已找到运行组件，请查看连接详情或手动修复。');
        }
        if (task.blocked) throw new Error(task.blocked);
        task.phase = 'installing';
      }
      if (vendor) {
        const accepted = startVendorComponentDownload(vendor.id);
        if (!accepted.ok) throw new Error(accepted.error);
        while (vendorComponentStatus(vendor.id).state === 'downloading') await delay(350);
        signal.throwIfAborted();
        if (!vendorComponentStatus(vendor.id).installed) throw new Error('下载失败，请检查网络后重试。');
      } else {
        const progress = (bytes: number) => { task.bytes = bytes; };
        const client = deps.client?.(signal, progress) ??
          createAcpRegistry({ dataDir: runtimeRoot, signal, onDownload: progress, fetchImpl: fetchRuntime });
        const next = await release(id, client, signal);
        signal.throwIfAborted();
        if (check) {
          task.update = prior && newer(next.version, prior.receipt.version) ? next.version : undefined;
          task.checkedAt = Date.now();
          task.phase = 'idle';
          return;
        }
        if (prior && (!newer(next.version, prior.receipt.version) || next.version !== task.update)) {
          throw new Error('可用版本已变化，请重新检查更新。');
        }
        const result = deps.client ? await client.stageBuiltin(next) : await stageRuntime(next, signal, progress);
        signal.throwIfAborted();
        const target = resolveAnyLaunchTarget(result.executablePath);
        if (target.problem || isUnresolvedShim(target, result.executablePath)) throw new Error('无法启动安装的程序，请检查运行环境。');
        const version = await runCapture(target, ['--version'], { signal, timeoutMs: 30000, cwd: runtimeRoot });
        signal.throwIfAborted();
        if (version.code !== 0) throw new Error('程序未通过启动检查，请核对系统和 Node.js 版本。');
        if (prior && deps.busy()) throw new Error('有任务正在运行，请在任务结束后更新。');
        const root = path.join(runtimeRoot, 'acp-tools', id, next.version);
        activateRuntime(id, { version: next.version, executable: path.relative(root, result.executablePath) });
        changed = true;
      }
      task.phase = 'verifying';
      if (!await deps.probe(id)) throw new Error('安装后仍未检测到可用程序，请重新检测或使用手动安装。');
      task.phase = 'idle';
      task.update = undefined;
      task.checkedAt = Date.now();
    } catch (error) {
      task.phase = signal.aborted ? 'cancelled' : 'failed';
      if (!signal.aborted) {
        const message = error instanceof AcpRegistryError && error.reason === 'checksum_mismatch'
          ? '安装包校验失败，已停止安装。请稍后重试。'
          : error instanceof Error ? error.message : '';
        task.error = /^[\u4e00-\u9fa5]/.test(message) && !/[\r\n]|[A-Za-z]:[\\/]|https?:|token|password|secret/i.test(message)
          ? message.slice(0, 150) : '安装源连接或运行检查失败，请检查网络和运行环境后重试。';
      }
      if (changed) {
        task.phase = 'verifying';
        activateRuntime(id, prior?.receipt);
        await deps.probe(id).catch(() => false);
        task.phase = 'failed';
      }
    } finally {
      controllers.delete(id);
    }
  }

  return {
    list() {
      return [...runtimeSources.keys(), ...vendors.map(v => v.id)].map(id => status(id)!);
    },
    start(id: string, action: 'install' | 'update' | 'check' | 'cancel') {
      const current = status(id);
      if (!current) throw new Error('此助手没有受管安装方式。');
      if (action === 'cancel') {
        if (current.phase !== 'installing' && current.phase !== 'detecting') throw new Error('没有可取消的安装任务。');
        controllers.get(id)?.abort();
        const vendor = vendors.find(v => v.id === id);
        if (vendor) cancelVendorComponentDownload(vendor.id);
        return;
      }
      if (runtimeBusy(current) || controllers.has(id)) throw new Error('该助手正在处理，请稍候。');
      if (action === 'install' && (current.managed || current.bundled)) throw new Error('已安装，请重新检测。');
      if (action !== 'install' && !activeRuntime(id)) throw new Error('只更新由 Clab 管理的安装。');
      if (action === 'update' && !current.update) throw new Error('请先检查可用更新。');
      if (action === 'update' && deps.busy()) throw new Error('有任务正在运行，请在任务结束后更新。');
      if (current.blocked && action !== 'install') throw new Error(current.blocked);
      const controller = new AbortController();
      const task: AgentRuntime = { ...current, error: undefined, reused: false, bytes: undefined,
        phase: action === 'check' ? 'checking' : action === 'install' ? 'detecting' : 'installing' };
      states.set(id, task);
      controllers.set(id, controller);
      void perform(task, action === 'check', controller).catch(() => {
        task.phase = 'failed';
        task.error = '无法恢复之前的组件，请重新检测。';
      });
    },
  };
}
