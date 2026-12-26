import { createHash } from 'node:crypto';
import { createBrotliDecompress } from 'node:zlib';
import fs, { createReadStream, createWriteStream } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import type { CodeDigest, UpdateDelivery, UpdateAsset, DeltaAsset } from './update.js';
import { MAX_CODE_BYTES } from './update.js';

// Electron treats paths ending in .asar as directories. Only open the installed
// archive as raw bytes here, without changing process.noAsar for other tasks.
const raw: typeof import('node:fs') = process.versions.electron && process.type === 'browser'
  ? require('original-fs') : fs;

export async function digestFile(path: string): Promise<CodeDigest> {
  const hash = createHash('sha512');
  let size = 0;
  for await (const chunk of raw.createReadStream(path)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha512: hash.digest('base64') };
}

export async function unpackedFingerprint(root: string): Promise<string> {
  const digest = createHash('sha512');
  async function visit(prefix: string) {
    const entries = await raw.promises.readdir(join(root, prefix), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) await visit(name + '/');
      else if (entry.isFile()) {
        const file = await digestFile(join(root, name));
        digest.update(JSON.stringify([name, file.size, file.sha512]) + '\n');
      } else throw new Error('安装目录包含不支持的链接或特殊文件');
    }
  }
  if (!(await raw.promises.lstat(root)).isDirectory()) throw new Error('缺少安装依赖目录');
  await visit('');
  return digest.digest('base64');
}

export function selectPayload(delivery: UpdateDelivery, base?: CodeDigest): UpdateAsset | DeltaAsset {
  const patch = delivery.deltas.find(d => d.base.sha512 === base?.sha512 && d.base.size === base.size);
  return patch && patch.size < delivery.compressed.size ? patch : delivery.compressed;
}

const MAGIC = Buffer.from('CLD1');
const LITERAL = 0xffffffff;
const MAX_BLOCK = 32768;
const MIN_BLOCK = 2048;

// Content-defined boundaries realign after an insertion in an ASAR header.
// The decoder never runs the chunker or accepts filenames from the patch.
function* blocks(data: Buffer) {
  const gear = Array.from({ length: 256 }, (_, i) => createHash('sha256').update(Buffer.from([i])).digest().readUInt32LE());
  for (let pos = 0; pos < data.length;) {
    const stop = Math.min(pos + MAX_BLOCK, data.length);
    let end = Math.min(pos + MIN_BLOCK, stop), h = 0;
    while (end < stop) {
      h = (h * 2 + gear[data[end++]]) >>> 0;
      if (!(h & 8191)) break;
    }
    const bytes = data.subarray(pos, end);
    yield { pos, bytes, id: createHash('sha256').update(bytes).digest('hex') };
    pos = end;
  }
}

export function* encodePatch(base: Buffer, target: Buffer) {
  if (!base.length || !target.length || Math.max(base.length, target.length) > MAX_CODE_BYTES) throw new Error('应用包体积无效');
  const offsets = new Map<string, number>();
  for (const block of blocks(base)) offsets.set(block.id, block.pos);
  yield MAGIC;
  for (const block of blocks(target)) {
    const offset = offsets.get(block.id) ?? LITERAL;
    const op = Buffer.alloc(8);
    op.writeUInt32LE(offset);
    op.writeUInt32LE(block.bytes.length, 4);
    yield op;
    if (offset === LITERAL) yield block.bytes;
  }
}

async function* decodePatch(input: AsyncIterable<Buffer>, file: FileHandle, baseSize: number, targetSize: number) {
  let pending = Buffer.alloc(0), header = false, written = 0;
  for await (const chunk of input) {
    const bytes = Buffer.concat([pending, chunk]);
    let pos = 0;
    if (!header) {
      if (bytes.length < 4) { pending = bytes; continue; }
      if (!bytes.subarray(0, 4).equals(MAGIC)) throw new Error('差分包标识无效');
      header = true;
      pos = 4;
    }
    while (bytes.length - pos >= 8) {
      const offset = bytes.readUInt32LE(pos), count = bytes.readUInt32LE(pos + 4);
      if (!count || count > MAX_BLOCK || written + count > targetSize ||
          (count < MIN_BLOCK && written + count !== targetSize)) throw new Error('差分块长度无效');
      if (offset === LITERAL) {
        if (bytes.length - pos < count + 8) break;
        yield bytes.subarray(pos + 8, pos + 8 + count);
        pos += count;
      } else {
        if (offset + count > baseSize) throw new Error('差分块越界');
        const copy = Buffer.allocUnsafe(count);
        if ((await file.read(copy, 0, count, offset)).bytesRead !== count) throw new Error('无法读取旧包');
        yield copy;
      }
      written += count;
      pos += 8;
    }
    pending = bytes.subarray(pos);
  }
  if (!header || pending.length || written !== targetSize) throw new Error('差分包截断或多余内容');
}

// Both inputs are signed descriptors. Bound the decoded bytes before writing,
// then independently authenticate the entire output before staging it.
export async function reconstructCode(input: string, output: string, target: CodeDigest, base?: { path: string; digest: CodeDigest }) {
  if (target.size < 1 || target.size > MAX_CODE_BYTES) throw new Error('目标体积无效');
  const file = base ? await raw.promises.open(base.path, 'r') : undefined;
  try {
    if (file && base) {
      const hash = createHash('sha512');
      if ((await file.stat()).size !== base.digest.size) throw new Error('旧包大小不匹配');
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest('base64') !== base.digest.sha512) throw new Error('旧包摘要不匹配');
    }
    const sha = createHash('sha512');
    let size = 0;
    await pipeline(createReadStream(input), createBrotliDecompress(), async function* (source: AsyncIterable<Buffer>) {
      const content = file && base ? decodePatch(source, file, base.digest.size, target.size) : source;
      for await (const block of content) {
        size += block.length;
        if (size > target.size) throw new Error('重建体积超出清单限制');
        sha.update(block);
        yield block;
      }
    }, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
    if (size !== target.size || sha.digest('base64') !== target.sha512) throw new Error('重建后的应用包与签名清单不符');
  } finally {
    await file?.close();
  }
}
