import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { crc32 } from 'node:zlib';
import { RESEARCH_EXPERIMENT_MANIFEST } from '../shared/research-experiment.js';
import type { ResearchFileCheck, ResearchProjectTask } from '../shared/research-project.js';
import { experimentBlob, experimentFileName, experimentProjectFile, experimentSource, experimentVersion } from './research-experiment.js';

const limit = 64 * 1024 * 1024;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type ProjectFile = { kind: 'data' | 'source' | 'artifact'; path: string; version: string };

async function verifiedPath(root: string, file: ProjectFile) {
  const name = experimentFileName(file.path);
  const relativeName = file.kind === 'data' ? name : relative(root,
    file.kind === 'source' ? experimentSource(root, file.version) : experimentBlob(root, file.version));
  return experimentProjectFile(await realpath(root), relativeName);
}

/** Explicit, local integrity check. Return status only. Neither bytes nor
 * hashes of a replacement file should be attached to a previous experiment. */
export async function checkProjectFiles(task: ResearchProjectTask, store: string, cwd: string | null | undefined, signal: AbortSignal) {
  const result: ResearchFileCheck[] = [];
  async function verify(path: string, version: string, kind: ResearchFileCheck['kind']) {
    async function check(root: string | null | undefined, type: ProjectFile['kind']) {
      signal.throwIfAborted();
      if (!root) return 'unavailable' as const;
      try {
        const absolute = await verifiedPath(root, { path, version, kind: type });
        return await experimentVersion(absolute, signal) === version ? 'same' as const : 'changed' as const;
      } catch { signal.throwIfAborted(); return 'unavailable' as const; }
    }
    result.push({ path, kind,
      workspace: kind === 'artifact' ? undefined : await check(cwd, 'data'),
      archived: kind === 'input' ? undefined : await check(store, kind === 'artifact' ? 'artifact' : 'source'),
    });
  }
  if (task.experiment) {
    await verify(RESEARCH_EXPERIMENT_MANIFEST, task.experiment.manifestVersion, 'manifest');
    for (const data of task.experiment.data) await verify(data.path, data.version, 'input');
    for (const step of task.experiment.steps) {
      await verify(step.script, step.scriptVersion, 'script');
      for (const output of step.outputs) await verify(output.path, output.version, 'artifact');
    }
  }
  return result;
}

export async function projectFileBytes(root: string, file: ProjectFile, remaining = limit): Promise<Buffer> {
  const absolute = await verifiedPath(root, file);
  const handle = await open(absolute, 'r');
  try {
    const { size } = await handle.stat();
    if (size > remaining) throw new Error('交付包最多支持 64 MB，可取消附带原始数据或单独下载清单。');
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const result = await handle.read(bytes, offset, size - offset, offset);
      if (!result.bytesRead) throw new Error('交付包读取文件时版本发生变化。');
      offset += result.bytesRead;
    }
    if ((await handle.stat()).size !== size || sha(bytes) !== file.version) {
      throw new Error('交付包无法核实文件版本，请核对 ' + file.path);
    }
    return bytes;
  } finally { await handle.close(); }
}

// Small ZIP32 writer for stored entries only. No executable attributes,
// symlinks, parent components or platform-specific absolute names.
function zip(files: Map<string, Buffer>) {
  const local: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const [name, bytes] of files) {
    const path = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(path.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    index.push(record, path);
    local.push(header, path, bytes);
    offset += header.length + path.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(index.reduce((n, bytes) => n + bytes.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...index, end]);
}

export async function projectArchive(task: ResearchProjectTask, store: string, cwd: string | null | undefined, includeData: boolean) {
  const files = new Map<string, Buffer>();
  const paths = new Set<string>();
  const experiment = task.experiment;
  let remaining = limit;
  function add(path: string, content: Buffer | string) {
    const key = path.normalize('NFC').toLowerCase();
    if (paths.has(key)) throw new Error('交付包中存在重名文件，请核对 ' + path);
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    remaining -= bytes.length;
    if (remaining < 0) throw new Error('交付包最多支持 64 MB。');
    paths.add(key);
    files.set(path, bytes);
  }
  async function addFile(file: ProjectFile) {
    const name = (file.kind === 'artifact' ? 'artifacts/' : 'project/') + experimentFileName(file.path);
    const previous = files.get(name);
    if (previous && sha(previous) === file.version) return;
    const root = file.kind === 'data' ? cwd : store;
    if (!root) throw new Error('交付包无法读取原始数据，请核对项目工作目录。');
    try {
      add(name, await projectFileBytes(root, file, remaining));
    } catch (error) {
      if ((error as Error).message.startsWith('交付包')) throw error;
      throw new Error('交付包缺少对应版本的 ' + file.path + '。旧实验需重跑后再导出，也可单独下载清单。');
    }
  }

  add('research-project.json', JSON.stringify(task, null, 2));
  add('report.md', task.report?.body ?? '尚未生成报告。\n');
  add('evidence.json', JSON.stringify({ sources: task.sources, claims: task.claims, lanes: task.lanes, dependencies: task.dependencies, changes: task.changes }, null, 2));
  const readme = [
    '# Clab 研究交付', '', task.goal, '',
    task.report?.accepted ? '报告通过本轮自动复核。' : '报告未通过或尚未完成自动复核。',
    '逐条引用、原文摘录、版本差异及人工复核意见见 evidence.json。引用关联不等于结论成立。',
    '当前仍有 ' + task.claims.filter(c => c.state !== 'linked' || c.review?.verdict === 'disputed').length + ' 条需要补证或核对。',
    '任务分工、实验依赖、执行环境标识和版本见 research-project.json。各文件摘要见 SHA256SUMS。',
  ];
  if (experiment) {
    await addFile({ kind: 'source', path: RESEARCH_EXPERIMENT_MANIFEST, version: experiment.manifestVersion });
    for (const step of experiment.steps) {
      await addFile({ kind: 'source', path: step.script, version: step.scriptVersion });
      for (const output of step.outputs) await addFile({ kind: 'artifact', path: output.path, version: output.version });
    }
    if (includeData) for (const data of experiment.data) await addFile({ kind: 'data', path: data.path, version: data.version });
    readme.push('', '## 复现实验', '',
      !experiment.data.length ? '此实验未声明输入数据。' : includeData ? '已附带与运行记录版本一致的声明数据。' :
        '此包未附带原始数据。请按下列相对路径将相同版本的数据放入 project 目录。',
      ...experiment.data.map(data => data.path + '  SHA-256 ' + data.version),
      '', '核对代码和输入后，用 Clab 研究群选择 project 作为工作目录，再执行全量重跑。',
      '实验使用本机 Rscript 或 Python。未声明的包、外部服务、随机种子及系统环境不会自动还原。',
      '以 artifacts 中的原表、图件和 SHA-256 校验新产物。脚本仅应在信任其内容的环境中运行。');
  }
  add('README.md', readme.join('\n') + '\n');
  add('SHA256SUMS', [...files].map(([name, bytes]) => sha(bytes) + '  ' + name).join('\n') + '\n');
  return zip(files);
}
