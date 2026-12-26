import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { RESEARCH_EXPERIMENT_MANIFEST, type ResearchArtifact, type ResearchExperiment, type ResearchExperimentCheckpoint, type ResearchExperimentMode } from '../shared/research-experiment.js';
import { findExecutable } from './agents/probe.js';
import { killTree } from './verify-runner.js';

type Input = { id: string; path: string };
type Output = Omit<ResearchArtifact, 'version' | 'excerpt'>;
type Step = { id: string; script: string; inputs: string[]; outputs: Output[] };

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const idPattern = /^[a-z][a-z0-9_-]{0,39}$/;
const filePattern = /^[^\\/:*?"<>|\x00-\x1f]+(?:\/[^\\/:*?"<>|\x00-\x1f]+)*$/;
const regQuery = promisify(execFile);

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('实验配置项必须是对象。');
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error('实验 ID 必须以小写字母开头，可含小写字母、数字、下划线或连字符。');
  return value;
}

function file(value: unknown): string {
  if (typeof value !== 'string' || value.length > 220 || !filePattern.test(value) || value.split('/').some(part =>
    part === '.' || part === '..' || /[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('实验文件须使用项目内的相对路径，目录用 / 分隔。');
  }
  return value;
}

function manifest(text: string): { data: Input[]; steps: Step[] } {
  const config = object(JSON.parse(text.replace(/^\ufeff/, '')));
  if (!Array.isArray(config.data) || config.data.length > 32 || !Array.isArray(config.steps) || !config.steps.length || config.steps.length > 24) {
    throw new Error('实验配置须声明 data 和 steps，最多支持 32 个输入文件和 24 个脚本步骤。');
  }
  const data = config.data.map(item => {
    const entry = object(item);
    return { id: id(entry.id), path: file(entry.path) };
  });
  const steps = config.steps.map(item => {
    const step = object(item);
    const script = file(step.script);
    if (!/^\.(r|py)$/i.test(extname(script)) || !Array.isArray(step.inputs) || step.inputs.length > 32 ||
        !Array.isArray(step.outputs) || !step.outputs.length || step.outputs.length > 8) {
      throw new Error('每个实验步骤须声明 R 或 Python 脚本、输入 ID 和 1–8 个输出文件。');
    }
    const outputs = step.outputs.map((item: unknown): Output => {
      const output = object(item);
      const path = file(output.path);
      const ext = extname(path).toLowerCase();
      if (output.kind === 'table' && ['.csv', '.tsv', '.json'].includes(ext) ||
          output.kind === 'figure' && ['.png', '.jpg', '.jpeg', '.svg', '.pdf'].includes(ext)) {
        return { id: id(output.id), path, kind: output.kind };
      }
      throw new Error(`未支持的实验输出格式 ${path}。`);
    });
    const inputs = step.inputs.map(id);
    if (new Set(inputs).size !== inputs.length) throw new Error(`步骤输入重复 ${step.id}。`);
    return { id: id(step.id), script, inputs, outputs };
  });
  const producers = new Map<string, Step | null>();
  const outputPaths = new Set<string>();
  const stepIds = new Set<string>();
  for (const input of data) {
    if (producers.has(input.id)) throw new Error(`实验输入 ID 重复 ${input.id}。`);
    producers.set(input.id, null);
  }
  for (const step of steps) {
    if (stepIds.has(step.id)) throw new Error(`实验步骤 ID 重复 ${step.id}。`);
    stepIds.add(step.id);
    for (const output of step.outputs) {
      if (producers.has(output.id) || outputPaths.has(output.path.toLowerCase())) throw new Error(`实验输出重复 ${output.id} 或 ${output.path}。`);
      producers.set(output.id, step);
      outputPaths.add(output.path.toLowerCase());
    }
  }
  const done = new Set<Step>();
  const visiting = new Set<Step>();
  const ordered: Step[] = [];
  function visit(step: Step) {
    if (done.has(step)) return;
    if (visiting.has(step)) throw new Error(`实验中存在循环依赖 ${step.id}。`);
    visiting.add(step);
    for (const name of step.inputs) {
      const producer = producers.get(name);
      if (producer === undefined) throw new Error(`步骤 ${step.id} 的输入 ${name} 未声明。`);
      if (producer) visit(producer);
    }
    visiting.delete(step);
    done.add(step);
    ordered.push(step);
  }
  steps.forEach(visit);
  return { data, steps: ordered };
}

async function projectFile(root: string, name: string): Promise<string> {
  const path = await realpath(resolve(root, name));
  const rel = relative(root, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !(await stat(path)).isFile()) {
    throw new Error(`实验须使用项目内的普通文件 ${name}。`);
  }
  return path;
}

async function fileVersion(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

export { file as experimentFileName, projectFile as experimentProjectFile, fileVersion as experimentVersion };

/** Keep the exact executed script and manifest. Raw inputs remain in the
 * project and require an explicit, version-checked export. */
export function experimentSource(store: string, version: string): string {
  if (!/^[a-f0-9]{64}$/.test(version)) throw new Error('无效的实验来源版本。');
  return join(store, 'sources', version);
}

export function experimentBlob(store: string, version: string): string {
  if (!/^[a-f0-9]{64}$/.test(version)) throw new Error('无效的实验产物版本。');
  return join(store, 'blobs', version);
}

async function runtime(script: string) {
  const isR = extname(script).toLowerCase() === '.r';
  const variables = isR ? 'CLAB_RSCRIPT' : 'CLAB_PYTHON';
  let executable: string | null | undefined = process.env[variables] || findExecutable(isR ? 'Rscript' : 'python');
  if (!executable && isR && process.platform === 'win32') {
    for (const hive of ['HKCU', 'HKLM']) {
      const entry = await regQuery('reg.exe', ['query', `${hive}\\SOFTWARE\\R-core\\R`, '/v', 'InstallPath'],
        { windowsHide: true, timeout: 3000 }).catch(() => undefined);
      const installed = entry?.stdout.match(/^\s*InstallPath\s+REG_SZ\s+(.+?)\s*$/m)?.[1];
      const path = installed && join(installed, 'bin', 'Rscript.exe');
      if (path && existsSync(path)) { executable = path; break; }
    }
  }
  if (!executable && isR && process.platform === 'win32' && process.env.ProgramFiles) {
    const root = join(process.env.ProgramFiles, 'R');
    const versions = await readdir(root).catch(() => [] as string[]);
    executable = versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(version => join(root, version, 'bin', 'Rscript.exe')).find(path => existsSync(path));
  }
  if (!executable) throw new Error(`找不到 ${isR ? 'Rscript' : 'Python'}，可通过 ${variables} 指定可执行文件的绝对路径。`);
  const command = await realpath(executable);
  const info = await stat(command);
  if (!info.isFile()) throw new Error(`${variables} 须指向可执行文件。`);
  const flags = isR ? ['--vanilla'] : ['-I'];
  const name = isR ? 'Rscript' as const : 'Python' as const;
  const binaryVersion = await fileVersion(command);
  return { command, flags, version: [command, info.size, info.mtimeMs], info: { name, flags, binaryVersion } };
}

function execute(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(15 * 60_000);
  const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout;
  cancellation.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32' });
    const abort = () => killTree(child);
    cancellation.addEventListener('abort', abort, { once: true });
    let error: Error | undefined;
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-800); });
    child.on('error', cause => { error = cause; });
    child.on('close', code => {
      cancellation.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (timeout.aborted) reject(new Error('分析脚本运行超时。'));
      else if (error) reject(error);
      else if (code !== 0) reject(new Error(`分析脚本退出码 ${code}。${stderr.trim()}`));
      else resolve();
    });
  });
}

async function tableExcerpt(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(3600);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const text = bytes.subarray(0, bytesRead).toString('utf8').trim();
    if (!text || text.includes('\u0000')) throw new Error('结果表须包含非空的 UTF-8 纯文本。');
    return bytesRead === bytes.length ? `${text}\n[仅展示表格前 3600 字节]` : text;
  } finally {
    await handle.close();
  }
}

export async function runResearchExperiment(cwd: string, store: string, previous: ResearchExperiment | undefined,
  { mode, signal, required = [], checkpoint, saveCheckpoint }: {
    mode: ResearchExperimentMode;
    signal?: AbortSignal;
    required?: string[];
    checkpoint?: ResearchExperimentCheckpoint;
    saveCheckpoint?(checkpoint: ResearchExperimentCheckpoint): void;
  }): Promise<ResearchExperiment> {
  const began = performance.now();
  signal?.throwIfAborted();
  const root = await realpath(cwd);
  const configPath = await projectFile(root, RESEARCH_EXPERIMENT_MANIFEST);
  if ((await stat(configPath)).size > 64_000) throw new Error('实验配置最多支持 64 KB。');
  const config = await readFile(configPath);
  const graph = manifest(config.toString('utf8'));
  const declared = new Set(graph.steps.flatMap(step => step.outputs.map(output => output.id)));
  if (required.some(id => !declared.has(id))) throw new Error('请保留报告仍在引用的实验产物 ID。');
  await mkdir(join(store, 'blobs'), { recursive: true });
  await mkdir(join(store, 'sources'), { recursive: true });
  const temp = await mkdtemp(join(store, 'run-'));
  try {
    const inputs = new Map<string, { path: string; name: string; version: string }>();
    const snapshots = new Map<string, { path: string; version: string }>();
    async function snapshot(name: string) {
      signal?.throwIfAborted();
      const prior = snapshots.get(name);
      if (prior) return prior;
      const source = await projectFile(root, name);
      const location = join(temp, 'snapshots', String(snapshots.size), basename(name));
      await mkdir(dirname(location), { recursive: true });
      await copyFile(source, location);
      const result = { path: location, version: await fileVersion(location, signal) };
      snapshots.set(name, result);
      return result;
    }
    const data: ResearchExperiment['data'] = [];
    for (const input of graph.data) {
      const copy = await snapshot(input.path);
      inputs.set(input.id, { ...copy, name: input.path });
      data.push({ ...input, version: copy.version });
    }
    // Publish complete immutable copies only. Reuse them across dependency
    // reruns and never substitute a modified working file in an older report.
    const archive = async (source: string, version: string) => {
      const destination = experimentSource(store, version);
      if (await fileVersion(destination, signal).catch(() => '') === version) return;
      const staged = join(temp, version);
      await copyFile(source, staged);
      if (await fileVersion(staged, signal) !== version) throw new Error('脚本或配置版本校验失败。');
      await rename(staged, destination);
    };
    const manifestCopy = join(temp, RESEARCH_EXPERIMENT_MANIFEST);
    await writeFile(manifestCopy, config);
    await archive(manifestCopy, digest(config));
    for (const step of graph.steps) {
      const script = await snapshot(step.script);
      await archive(script.path, script.version);
    }
    const old = new Map(previous?.steps.map(step => [step.id, step]));
    const planned = new Set(graph.steps.map(step => step.id));
    const saved = new Map(checkpoint?.steps.filter(step => planned.has(step.id)).map(step => [step.id, step]));
    const record = (currentStep?: string) => saveCheckpoint?.({ total: graph.steps.length, steps: [...saved.values()], currentStep });
    const steps: ResearchExperiment['steps'] = [];
    const runtimes = new Map<string, Awaited<ReturnType<typeof runtime>>>();
    for (const step of graph.steps) {
      signal?.throwIfAborted();
      const script = snapshots.get(step.script)!;
      const extension = extname(step.script).toLowerCase();
      const engine = runtimes.get(extension) ?? await runtime(step.script);
      runtimes.set(extension, engine);
      const versions = Object.fromEntries(step.inputs.map(id => [id, inputs.get(id)!.version]));
      const signature = digest(JSON.stringify([step, script.version, engine.version, step.inputs.map(id => [inputs.get(id)!.name, versions[id]])]));
      const resume = saved.get(step.id);
      const prior = resume?.signature === signature ? resume : mode === 'dependency' ? old.get(step.id) : undefined;
      const cached = prior?.signature === signature && (!prior.runtime || prior.runtime.binaryVersion === engine.info.binaryVersion) &&
        (await Promise.all(prior.outputs.map(output =>
        fileVersion(experimentBlob(store, output.version), signal).then(hash => hash === output.version, () => false)))).every(Boolean);
      signal?.throwIfAborted();
      let outputs: ResearchArtifact[];
      let ms = 0;
      if (cached) outputs = prior.outputs;
      else {
        saved.delete(step.id);
        record(step.id);
        const started = performance.now();
        const runDir = join(temp, 'steps', step.id);
        const args: string[] = [];
        for (const id of step.inputs) {
          const input = inputs.get(id)!;
          const target = join(runDir, 'inputs', id, basename(input.name));
          await mkdir(dirname(target), { recursive: true });
          await copyFile(input.path, target);
          if (await fileVersion(target, signal) !== input.version) throw new Error(`输入版本校验失败 ${id}。`);
          args.push(target);
        }
        const paths = step.outputs.map(output => join(runDir, 'outputs', output.path));
        for (const path of paths) await mkdir(dirname(path), { recursive: true });
        const scriptPath = join(runDir, basename(step.script));
        await copyFile(script.path, scriptPath);
        if (await fileVersion(scriptPath, signal) !== script.version) throw new Error('脚本版本校验失败。');
        try {
          await execute(engine.command, [...engine.flags, scriptPath, ...args, ...paths], runDir, signal);
          outputs = [];
          for (const output of step.outputs) {
            const path = await projectFile(runDir, `outputs/${output.path}`);
            if (!(await stat(path)).size) throw new Error(`输出为空 ${output.path}。`);
            const version = await fileVersion(path, signal);
            const excerpt = output.kind === 'table' ? await tableExcerpt(path) : undefined;
            await rename(path, experimentBlob(store, version));
            outputs.push({ ...output, version, excerpt });
          }
        } catch (error) {
          throw new Error(`${step.id}：${(error as Error).message}`, { cause: error });
        }
        ms = Math.round(performance.now() - started);
      }
      for (const output of outputs) inputs.set(output.id, { path: experimentBlob(store, output.version), name: output.path, version: output.version });
      const verified = { id: step.id, script: step.script, scriptVersion: script.version, runtime: cached ? prior.runtime : engine.info,
        signature, inputs: versions, outputs, ran: !cached, ms };
      steps.push(verified);
      // All outputs have been checked and moved to the content-addressed store before committing the step.
      saved.set(step.id, verified);
      record();
    }
    signal?.throwIfAborted();
    return { mode, manifestVersion: digest(config), data, steps, ms: Math.round(performance.now() - began) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
