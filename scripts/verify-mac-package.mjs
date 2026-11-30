/**
 * macOS 安装包闸门：对着**真实产物**断言，不做「源码里没有 X」式的静态检查。
 *
 * 输入：默认 `release/`（可用第一个参数覆盖）。需要 unpacked 目录 ——
 * CI / 本机打包时加 `--keep-unpacked`，否则 build-installer 打包成功后
 * 会把 mac-arm64 清掉。
 *
 * 断言：
 *  a) dmg + zip 交付物存在且命名正确；
 *  b) .app 结构完整（app.asar / icon.icns / 可执行文件）；
 *  c) arm64 架构（主程序与 node-pty 原生模块都用 file/lipo 验证）；
 *  d) 原生内容：darwin-arm64 node-pty 预编译件与 ripgrep 在包内，
 *     Windows/Linux 副本与 darwin 版 Codex/Claude 平台包不在（否定配肯定）；
 *  e) 全 bundle 签名有效，且是 ad-hoc（本里程碑的签名策略）。
 *
 * 不覆盖：Gatekeeper / notarize（发布里程碑才有意义，见 plan 验收说明）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE_DIR = path.resolve(process.argv[2] ?? path.join(ROOT, 'release'));
const failures = [];
const ok = (cond, label, detail = '') => {
  console.log(`${cond ? '✓' : '✗'} ${label}${detail ? `（${detail}）` : ''}`);
  if (!cond) failures.push(label);
};
const exists = (p) => fs.existsSync(p);
const join = (...args) => path.join(...args);

if (process.platform !== 'darwin') {
  console.log('— verify:mac-package 只在 darwin 上运行，当前平台跳过');
  process.exit(0);
}

function findApp() {
  for (const dir of ['mac-arm64', 'mac']) {
    const app = join(RELEASE_DIR, dir, 'Clab.app');
    if (exists(app)) return app;
  }
  return null;
}

const app = findApp();
ok(app !== null, 'unpacked 产物存在（release/mac-arm64|mac/Clab.app；打包需 --keep-unpacked）', app ?? '缺失');

// a) 交付物
if (exists(RELEASE_DIR)) {
  const files = fs.readdirSync(RELEASE_DIR);
  ok(files.some(f => /^Clab-.*-arm64\.dmg$/.test(f)), 'dmg 交付物存在且命名含 -arm64', files.find(f => f.endsWith('.dmg')) ?? '');
  ok(files.some(f => /^Clab-.*-arm64\.zip$/.test(f)), 'zip 交付物存在且命名含 -arm64', files.find(f => f.endsWith('.zip')) ?? '');
}

if (!app) {
  console.error('\n✗ verify:mac-package 失败：找不到 .app，无法继续');
  process.exit(1);
}

const CONTENTS = join(app, 'Contents');
const RESOURCES = join(CONTENTS, 'Resources');
const UNPACKED = join(RESOURCES, 'app.asar.unpacked');

// b) 结构
ok(exists(join(RESOURCES, 'app.asar')), 'Contents/Resources/app.asar 存在');
ok(exists(join(CONTENTS, 'Info.plist')), 'Contents/Info.plist 存在');
ok(exists(join(RESOURCES, 'icon.icns')), 'Contents/Resources/icon.icns 存在（electron-builder 由 512px PNG 生成）');

// c) 架构
{
  const mainBin = join(CONTENTS, 'MacOS', 'Clab');
  const fileMain = exists(mainBin) ? spawnSync('file', [mainBin], { encoding: 'utf8' }).stdout : '';
  ok(/arm64/.test(fileMain), '主可执行文件是 arm64', fileMain.trim());
  const ptyNode = join(UNPACKED, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'pty.node');
  if (exists(ptyNode)) {
    const filePty = spawnSync('file', [ptyNode], { encoding: 'utf8' }).stdout;
    ok(/arm64/.test(filePty), 'node-pty pty.node 是 arm64', filePty.trim());
  }
}

// d) 原生内容：肯定式与否定式成对
{
  const prebuildsDir = join(UNPACKED, 'node_modules', 'node-pty', 'prebuilds');
  ok(exists(prebuildsDir) && fs.readdirSync(prebuildsDir).includes('darwin-arm64') &&
    fs.readdirSync(join(prebuildsDir, 'darwin-arm64')).some(f => f.endsWith('.node')),
    '包内含 darwin-arm64 node-pty 预编译件（PTY 可用）');
  if (exists(prebuildsDir)) {
    const helper = join(prebuildsDir, 'darwin-arm64', 'spawn-helper');
    ok(exists(helper) && (fs.statSync(helper).mode & 0o111) !== 0,
      'spawn-helper 有执行位（npm tarball 默认没有，build-electron 已补；缺了 posix_spawnp 必失败）');
    const foreign = fs.readdirSync(prebuildsDir).filter(d => /^(win32|linux)-/.test(d));
    ok(foreign.length === 0, '包内没有 win32/linux 的 node-pty 预编译件（否定式配对）', foreign.join(',') || '无');
  }

  const ripgrepDir = join(UNPACKED, 'node_modules', '@tencent-ai', 'agent-sdk', 'cli', 'vendor', 'ripgrep');
  ok(exists(ripgrepDir) && exists(join(ripgrepDir, 'arm64-darwin')), '包内含 arm64-darwin ripgrep');
  if (exists(ripgrepDir)) {
    const foreign = fs.readdirSync(ripgrepDir).filter(d => /^(x64-darwin|arm64-linux|x64-linux|x64-win32)$/.test(d));
    ok(foreign.length === 0, '包内没有其他平台的 ripgrep 副本（否定式配对）', foreign.join(',') || '无');
  }

  const sandbox = join(UNPACKED, 'node_modules', '@tencent-ai', 'agent-sdk', 'cli', 'vendor', 'sandbox-center-runtime-kit');
  const sandboxNative = join(sandbox, 'shim', 'native', 'darwin-arm64', 'brokered-sandbox-native.node');
  ok(exists(sandboxNative), '包内含 CodeBuddy darwin-arm64 sandbox 原生模块');
  if (exists(sandboxNative)) {
    const fileSandbox = spawnSync('file', [sandboxNative], { encoding: 'utf8' }).stdout;
    ok(/arm64/.test(fileSandbox), 'CodeBuddy sandbox 原生模块是 arm64', fileSandbox.trim());
  }
  ok(!exists(join(sandbox, 'shim', 'native', 'darwin-x64')),
    '包内没有 darwin-x64 sandbox 原生模块（仅排除 Intel 副本，不误删 arm64）');

  const vendor = join(UNPACKED, 'node_modules', '@tencent-ai', 'agent-sdk', 'cli', 'vendor');
  const executables = [
    join(vendor, 'ripgrep', 'arm64-darwin', 'rg'),
    join(vendor, 'genie-trash', 'darwin-arm64'),
    join(sandbox, 'shim', 'native', 'universal', 'broker-cli'),
    join(sandbox, 'toybox-macos', 'toybox'),
    join(sandbox, 'zsh-macos', 'bin', 'zsh'),
  ];
  const notExecutable = executables.filter(file => !exists(file) || (fs.statSync(file).mode & 0o111) === 0);
  ok(notExecutable.length === 0, 'Darwin ripgrep / sandbox 辅助程序均存在且有执行位',
    notExecutable.map(file => path.relative(vendor, file)).join(',') || '全部通过');

  const nm = join(UNPACKED, 'node_modules');
  const onDemand = ['@openai/codex-darwin-arm64', '@openai/codex-darwin-x64',
    '@anthropic-ai/claude-agent-sdk-darwin-arm64', '@anthropic-ai/claude-agent-sdk-darwin-x64'];
  const present = onDemand.filter(p => {
    const at = p.startsWith('@openai') ? join(nm, '@openai', p.slice('@openai/'.length)) : join(nm, '@anthropic-ai', p.slice('@anthropic-ai/'.length));
    return exists(at);
  });
  ok(present.length === 0, 'darwin 版 Codex/Claude 平台包不随包分发（按需下载策略）', present.join(',') || '无');
  ok(!exists(join(UNPACKED, 'node_modules', '@openai', 'codex-win32-x64')), 'win32 版 Codex 平台包不在 mac 包里（跨平台瘦身未失效）');
}

// f) 服务端运行依赖不能是 devDependencies：harness 在启动时 require 它们，
//    dev 分类会被 electron-builder 排除 → 打包版直接起不来（marked 踩过）。
{
  const asarBin = join(ROOT, 'node_modules', '.bin', 'asar');
  if (exists(asarBin) && exists(join(RESOURCES, 'app.asar'))) {
    const list = spawnSync(asarBin, ['list', join(RESOURCES, 'app.asar')], { encoding: 'utf8' });
    ok(list.status === 0 && list.stdout.includes('/node_modules/marked/'),
      'asar 内含 marked（server 运行时 require 的模块必须归 dependencies，否则打包版启动即 MODULE_NOT_FOUND）');
  }
}

// e) 签名
{
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', app], { encoding: 'utf8' });
  ok(verify.status === 0, 'codesign --verify --deep --strict 通过（全 bundle 签名有效）', (verify.stderr || '').trim());
  const detail = spawnSync('codesign', ['-dv', app], { encoding: 'utf8' });
  ok(detail.status === 0 && /Signature=adhoc/.test(detail.stderr), '签名是 ad-hoc（本里程碑策略：identity "-"）', (detail.stderr.match(/Signature=\w+/) ?? [''])[0]);
}

if (failures.length) {
  console.error(`\n✗ verify:mac-package 失败 ${failures.length} 项`);
  process.exit(1);
}
console.log('\n✓ verify:mac-package 全部通过');
