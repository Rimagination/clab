/**
 * 生成一份可以直接上传到 GitHub Release 的更新资产（本地与 CI 同一套脚本）。
 *
 * 产物（默认写到 `release/update/`）：
 *   · `app-<version>.asar`         —— 从 `release/win-unpacked/resources/app.asar` 拷出
 *   · `Clab-<version>-x64-full.zip` —— 完整包（win-unpacked 整目录）
 *   · `latest.json`                —— 供旧客户端使用的签名清单
 *   · `latest-v2.json`             —— 旧版代码包差分清单
 *   · `latest-v3.json` / `*.unpacked.br` —— 双包差分清单与独立包外快照
 *   · `latest-v4.json` —— 双包差分 + 同版本 Windows 安装程序的地址、体积与摘要
 *   · `*.asar.br` / `*.delta.br`   —— 压缩代码包与通过回放校验的差分包
 *
 * 前置：按发布工作流构建 NSIS 安装包，传入 --keep-unpacked 保留同次打包的应用目录。
 *
 * 用法：
 *   npx tsx scripts/build-update.ts \
 *     --version 0.2.0 --base-dir release/update-bases --notes "修复了…" \
 *     --key .tmp/update-signing-key.json
 *
 * 私钥优先级：`--key <文件>` > 环境变量 `CLAB_UPDATE_PRIVATE_KEY`（base64 PKCS#8）。
 * CI 只用后者，私钥不进仓库。
 *
 * ## 与客户端的一致性
 *
 * 清单签名覆盖「去掉 signature 后的全部字段」的规范化 JSON，
 * 规范化实现直接 import `shared/update-manifest.ts` —— 发布侧与客户端
 * 共用同一份代码，避免各写一份导致签出来的东西自己验不过。
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildPayloads } from './update-payloads.js';
import { updateVersion, windowsVersion } from '../shared/windows-version.mjs';
import {
  canonicalManifestBody,
  parseManifest,
  isValidVersion,
  verifyManifestSignature,
} from '../shared/update-manifest.js';
import { UPDATE_PUBLIC_KEY_BASE64 } from '../electron/updater/config.js';
import {
  UPDATE_REPO_SLUG,
  UPDATE_SCHEMA_VERSION,
  DELTA_SCHEMA_VERSION,
  UNPACKED_SCHEMA_VERSION,
  INSTALLER_SCHEMA_VERSION,
  type UpdateAsset,
  type UpdateManifest,
} from '../shared/update.js';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function fail(message: string): never {
  console.error(`[build-update] ${message}`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as {
  version: string;
  repository?: { url?: string };
};

const version = windowsVersion(arg('version', pkg.version)!);
const wireVersion = updateVersion(version);
if (!isValidVersion(wireVersion)) fail(`版本号不合法：${version}`);

const runtimeVersion = arg('runtime-version') ?? (() => {
  const electronPkg = JSON.parse(
    fs.readFileSync(path.join('node_modules', 'electron', 'package.json'), 'utf8')
  ) as { version: string };
  return electronPkg.version;
})();

const asarSource = path.resolve(arg('asar', path.join('release', 'win-unpacked', 'resources', 'app.asar'))!);
if (!fs.existsSync(asarSource)) {
  fail(
    `找不到 ${asarSource}。请先构建打包目录：\n` +
      '  npm run build && npm run build:electron && node scripts/build-installer.mjs --win nsis --x64 --keep-unpacked'
  );
}

const outDir = path.resolve(arg('out', path.join('release', 'update'))!);
fs.mkdirSync(outDir, { recursive: true });

const channel = arg('channel', 'stable')!;
if (!/^[a-z][a-z0-9-]*$/.test(channel)) fail(`channel 不合法：${channel}`);

const notes = (() => {
  const file = arg('notes-file');
  if (file) return fs.readFileSync(file, 'utf8').trim();
  return arg('notes', '')!.trim() || `Clab v${version}`;
})();

/* ── 资产准备 ─────────────────────────────────────────────── */

const asarName = `app-${version}.asar`;
const fullName = `Clab-${version}-x64-full.zip`;
const installerName = `Clab-${version}-x64-setup.exe`;
const installer = path.resolve(arg('installer', path.join('release', installerName))!);
if (path.basename(installer) !== installerName || !fs.existsSync(installer)) {
  fail('缺少同版本的 Windows 安装程序：' + installerName);
}
const header = Buffer.alloc(2);
const fd = fs.openSync(installer, 'r');
try { fs.readSync(fd, header, 0, 2, 0); } finally { fs.closeSync(fd); }
if (header.toString() !== 'MZ') fail('安装程序文件格式错误');
const asarOut = path.join(outDir, asarName);
const fullOut = path.join(outDir, fullName);

fs.copyFileSync(asarSource, asarOut);

const zipArg = arg('zip');
if (zipArg) {
  const src = path.resolve(zipArg);
  if (!fs.existsSync(src)) fail(`--zip 指向的文件不存在：${src}`);
  fs.copyFileSync(src, fullOut);
} else if (!fs.existsSync(fullOut)) {
  // win-unpacked 的父目录是 resources，再上一层就是完整应用目录
  const appDir = path.dirname(path.dirname(asarSource));
  if (!fs.existsSync(appDir)) fail(`推不出完整包目录：${appDir}`);
  // ⚠️ 这里**不能**写 `-C appDir .`：那样 1210 个条目会全部带 `./` 前缀
  // （`./`、`./Clab.exe`、`./resources/app.asar` …）。7-Zip / bsdtar / .NET
  // 会把 `./` 归一到根目录，命令行都能解；但 **Windows 资源管理器**（双击
  // 「全部解压缩」走的 Shell zip 处理器）会枚举出 **0 个条目** 并报
  // 「压缩(zipped)文件夹无效」。实测 v1.0.2 的 full zip：Shell.Application 的
  // NameSpace 能打开、Items.Count = 0；同一个 bsdtar 改成显式列出顶层条目后
  // Items.Count = 3。所以显式传顶层条目名，让条目名保持相对路径形态。
  // 闸门见 scripts/verify-a171-update.ts 的静态断言。
  const topLevel = fs.readdirSync(appDir);
  const r = spawnSync('tar', ['-a', '-c', '-f', fullOut, '-C', appDir, ...topLevel], { stdio: 'inherit' });
  if (r.status !== 0) {
    fail('打完整包失败（Windows 需要系统自带 tar；或改用 --zip 指定已有 zip）');
  }
}

/* ── 摘要 ─────────────────────────────────────────────────── */

function digest(file: string): Promise<{ size: number; sha512: string }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    let size = 0;
    fs.createReadStream(file)
      .on('data', chunk => {
        size += chunk.length;
        hash.update(chunk);
      })
      .on('end', () => resolve({ size, sha512: hash.digest('base64') }))
      .on('error', reject);
  });
}

const asarDigest = await digest(asarOut);
const fullDigest = await digest(fullOut);

const repo =
  arg('repo') ??
  (pkg.repository?.url?.match(/github\.com[/:]([^/]+)\/([^./]+)/)?.slice(1).join('/') ?? UPDATE_REPO_SLUG);
const repoUrl = `https://github.com/${repo}`;
const assetUrl = (name: string): string => `${repoUrl}/releases/download/v${version}/${name}`;
const setup: UpdateAsset = { name: installerName, url: assetUrl(installerName), ...await digest(installer) };

const asarAsset: UpdateAsset = {
  name: asarName,
  url: assetUrl(asarName),
  sha512: asarDigest.sha512,
  size: asarDigest.size,
};
const fullAsset: UpdateAsset = {
  name: fullName,
  url: assetUrl(fullName),
  sha512: fullDigest.sha512,
  size: fullDigest.size,
};

/* ── 签名 ─────────────────────────────────────────────────── */

function loadPrivateKey(): string {
  const keyArg = arg('key');
  if (keyArg) {
    const raw = fs.readFileSync(path.resolve(keyArg), 'utf8').trim();
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { privateKey?: string };
      if (parsed.privateKey) return parsed.privateKey;
    }
    return raw;
  }
  const env = process.env.CLAB_UPDATE_PRIVATE_KEY?.trim();
  if (env) return env;
  fail(
    '没有签名私钥。设置环境变量 CLAB_UPDATE_PRIVATE_KEY（base64 PKCS#8），或用 --key 指定密钥文件'
  );
  return '';
}

const delivery = await buildPayloads(
  asarOut, path.resolve(arg('unpacked', asarSource + '.unpacked')!), outDir,
  path.resolve(arg('base-dir', 'release/update-bases')!), version, asarAsset, assetUrl
);
const privateKey = createPrivateKey({
  key: Buffer.from(loadPrivateKey(), 'base64'),
  format: 'der',
  type: 'pkcs8',
});

const manifest: UpdateManifest = {
  schemaVersion: UPDATE_SCHEMA_VERSION,
  version: wireVersion,
  releasedAt: new Date().toISOString(),
  notes,
  runtimeVersion,
  channel,
  assets: { asar: asarAsset, full: fullAsset },
  signature: '',
};
manifest.signature = sign(null, Buffer.from(canonicalManifestBody(manifest), 'utf8'), privateKey).toString('base64');
if (!verifyManifestSignature(manifest, UPDATE_PUBLIC_KEY_BASE64).ok) {
  fail('签名与客户端信任的更新公钥不匹配。请检查原发布私钥，勿直接换钥。');
}

const manifestPath = path.join(outDir, 'latest.json');
// Older clients canonicalise only the fields they recognise. Never append v3
// descriptors to the signed v2 document.
const { unpacked, ...legacyDelivery } = delivery;
if (!unpacked) throw new Error('缺少包外文件快照');
for (const schemaVersion of [DELTA_SCHEMA_VERSION, UNPACKED_SCHEMA_VERSION, INSTALLER_SCHEMA_VERSION]) {
  const data = schemaVersion === DELTA_SCHEMA_VERSION ? legacyDelivery : delivery;
  const assets = schemaVersion === INSTALLER_SCHEMA_VERSION ? { asar: asarAsset, full: setup } : manifest.assets;
  const signed = { ...manifest, assets, schemaVersion, delivery: data, signature: '' };
  signed.signature = sign(null, Buffer.from(canonicalManifestBody(signed), 'utf8'), privateKey).toString('base64');
  const parsed = parseManifest(signed);
  if (!parsed.manifest || !verifyManifestSignature(parsed.manifest, UPDATE_PUBLIC_KEY_BASE64).ok) {
    fail(parsed.error ?? '差分清单签名验证失败');
  }
  fs.writeFileSync(path.join(outDir, 'latest-v' + schemaVersion + '.json'), JSON.stringify(signed, null, 2) + '\n', 'utf8');
}
console.log('包外压缩快照', unpacked.compressed.size, '包外差分包', unpacked.deltas.map(d => d.size));
console.log('构建 #' + delivery.build, '压缩代码包', delivery.compressed.size, '差分包', delivery.deltas.map(d => d.size));
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

/* ── 汇报 ─────────────────────────────────────────────────── */

const mb = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;
console.log('\n[build-update] 产物已生成：');
console.log(`  版本           v${version}（runtime Electron ${runtimeVersion} / ${channel}）`);
console.log(`  代码层 asar    ${asarOut}（${mb(asarDigest.size)}）`);
console.log(`  完整包 zip     ${fullOut}（${mb(fullDigest.size)}）`);
console.log(`  清单           ${manifestPath}`);
console.log('  安装程序       ' + installer + ' (' + mb(setup.size) + ')');
console.log('  差分清单       ' + path.join(outDir, 'latest-v4.json'));
console.log('  压缩代码包     ' + delivery.compressed.name);
for (const delta of delivery.deltas) console.log('  差分包         ' + delta.name);
console.log('\n本地验证更新流程可运行 npm run verify:a171-update 和 node --import tsx scripts/verify-delta-update.ts\n');
