import { createBrotliCompress, constants } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import asar from '@electron/asar';
import { digestFile, encodePatch, reconstructCode, scanUnpacked } from '../shared/update-codec.js';
import { MAX_CODE_BYTES, MAX_UPDATE_BASES, type CodeDigest, type PayloadSet, type UpdateAsset, type UpdateDelivery } from '../shared/update.js';

export async function buildPayloads(
  target: string, unpackedDir: string, outputDir: string, basesDir: string,
  version: string, asset: UpdateAsset, assetUrl: (name: string) => string
): Promise<UpdateDelivery> {
  const pkg = JSON.parse(asar.extractFile(target, 'package.json').toString('utf8'));
  const build: number = pkg.clabBuild;
  if (pkg.version !== version || !Number.isSafeInteger(build) || build < 1 || asset.size > MAX_CODE_BYTES) {
    throw new Error('请核对打包后 package.json 的版本号、clabBuild 和应用体积');
  }
  const suffix = version + '-b' + build;
  const code = await buildSet(target, asset, 'asar', outputDir, basesDir, suffix, assetUrl);
  const snapshot = join(outputDir, randomUUID() + '.snapshot');
  try {
    const { fingerprint, digest } = await scanUnpacked(unpackedDir, snapshot);
    const files = await buildSet(snapshot, digest, 'unpacked', outputDir, basesDir, suffix, assetUrl);
    return {
      build, platform: 'win32', arch: 'x64', unpackedSha512: fingerprint, ...code,
      unpacked: { target: digest, ...files },
    };
  } finally { await rm(snapshot, { force: true }); }
}

async function buildSet(
  target: string, asset: CodeDigest, kind: 'asar' | 'unpacked', outputDir: string,
  basesDir: string, suffix: string, assetUrl: (name: string) => string
): Promise<PayloadSet> {
  const prefix = (kind === 'asar' ? 'app-' : 'files-') + suffix;
  const compressed = async (name: string, input: AsyncIterable<Buffer> | Iterable<Buffer>, base?: string) => {
    const file = join(outputDir, name);
    const compressor = createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
    await pipeline(input, compressor, createWriteStream(file));
    const descriptor = { name, url: assetUrl(name), ...await digestFile(file) };
    const test = join(outputDir, randomUUID() + '.verify');
    try {
      const original = base ? { path: base, digest: await digestFile(base) } : undefined;
      await reconstructCode(file, test, asset, original);
    } finally { await rm(test, { force: true }); }
    return descriptor;
  };
  const delivery: PayloadSet = {
    compressed: await compressed(prefix + '.' + kind + '.br', createReadStream(target)),
    deltas: [],
  };
  const bases = existsSync(basesDir) ? readdirSync(basesDir, { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith('.' + kind)).map(f => join(basesDir, f.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs) : [];
  const known = new Set([asset.sha512]);
  const next = await readFile(target);
  for (const file of bases.slice(0, MAX_UPDATE_BASES)) {
    const size = statSync(file).size;
    if (!size || size > MAX_CODE_BYTES) throw new Error('差分基准体积无效');
    const base = await digestFile(file);
    if (known.has(base.sha512)) continue;
    known.add(base.sha512);
    const id = Buffer.from(base.sha512, 'base64').toString('hex').slice(0, 24);
    const name = prefix + '-from-' + id + '.delta.br';
    const delta = await compressed(name, encodePatch(await readFile(file), next), file);
    if (delta.size < delivery.compressed.size) delivery.deltas.push({ ...delta, base });
    else await rm(join(outputDir, name));
  }
  return delivery;
}
