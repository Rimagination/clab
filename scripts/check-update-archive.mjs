// Detect concurrent builds changing files between ASAR indexing and packing.
// Verify the actual release asset, including its embedded app version.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import asar from '@electron/asar';
import { windowsVersion } from '../shared/windows-version.mjs';

const path = resolve(process.argv[2] ?? 'release/win-unpacked/resources/app.asar');
const expected = windowsVersion(JSON.parse(readFileSync('package.json', 'utf8')).version);
let count = 0;
for (const name of asar.listPackage(path)) {
  const entry = name.slice(1);
  const file = asar.statFile(path, entry);
  if (file.unpacked || file.offset == null) continue;
  const bytes = asar.extractFile(path, entry);
  if (bytes.length !== file.size || file.integrity?.algorithm !== 'SHA256' ||
      createHash('sha256').update(bytes).digest('hex') !== file.integrity.hash) {
    throw new Error('更新包内的文件与打包目录索引不一致，请停止并行构建后重新打包。文件 ' + entry);
  }
  count++;
}
const pkg = JSON.parse(asar.extractFile(path, 'package.json').toString('utf8'));
if (pkg.version !== expected || !count) throw new Error('更新包与发布版本不一致');
console.log('PASS Clab ' + expected + ', ' + count + ' packed files verified');
