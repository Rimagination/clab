/**
 * Electron 侧构建：把「主进程 + 整个 Express 服务端」打成一个 CJS 文件。
 *
 * 为什么用 esbuild 而不是 tsc：
 *   服务端是 ESM（`import './env.js'` 这种带扩展名的相对导入），而 Electron
 *   入口用 CJS 最省心（`"type": "module"` 的包里有 `.cjs` 就一定是 CJS）。
 *   esbuild 顺手把 `server/**` 一起内联，产出单文件，省掉一堆相对路径问题。
 *
 * `packages: 'external'` 是关键：所有裸模块（express / uuid /
 * @tencent-ai/agent-sdk …）保持运行时 require，由 electron-builder 随
 * `node_modules` 一起分发。**不能**把它们打进 bundle ——
 * `@tencent-ai/agent-sdk` 要用 `path.resolve(__dirname, '../../cli/bin/codebuddy')`
 * 定位自己包内的 CLI，一旦被打包，那个相对路径就指向不存在的地方了。
 */

import { build } from 'esbuild';
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const OUT_DIR = 'dist-electron';

await rm(OUT_DIR, { recursive: true, force: true });
await mkdir(OUT_DIR, { recursive: true });

// Keep the local usage worker inside both server entry points so changes
// to it don't require a second payload or affect older ASAR-only updaters.
const usageWorker = await build({
  entryPoints: ['server/library/usage-import.ts'],
  bundle: true, platform: 'node', target: 'node22', format: 'cjs', write: false,
});
const define = { __CLAB_USAGE_WORKER__: JSON.stringify(usageWorker.outputFiles[0].text) };

await build({
  define,
  entryPoints: ['electron/main.ts', 'electron/startup-log.ts', 'electron/workbuddy-quota.ts'],
  outdir: OUT_DIR,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  // Electron 44 内置 Node 24.21，这里取 node22 更保守，兼容更低版本 Electron
  target: 'node22',
  format: 'cjs',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
});

/**
 * A176：知识库 `kb.search` 的 stdio MCP server 单独打一份。
 *
 * 它由各 Agent（Claude/腾讯 SDK、CLI、ACP）当子进程拉起，不能和主服务
 * 共用入口 —— 主入口会起 Express、开窗口，MCP 只需要一根 stdin/stdout。
 * 同一套 `packages: 'external'`，运行时由 electron-builder 的 node_modules 兜底。
 */
await build({
  entryPoints: ['server/kb/mcp-main.ts'],
  outfile: `${OUT_DIR}/kb-mcp.cjs`,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
});

/**
 * 「我的助理」的 Clab 受控能力 stdio MCP server，同样单独打一份。
 *
 * 由 Codex SDK 按轮以 MCP 子进程拉起（见 server/assistant-control.ts），
 * 只通过回环 HTTP 调宿主控制接口，不直接读库或写文件。
 */
await build({
  entryPoints: ['server/assistant/clab-mcp-main.ts'],
  outfile: `${OUT_DIR}/clab-mcp.cjs`,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
});

/**
 * M01：harness 子进程单独打一份。
 *
 * 它由 main 以 `ELECTRON_RUN_AS_NODE=1` spawn（设计 §10.1 方案 A）：server
 * 的生死独立于主进程，崩了由看门狗重启。不能和 main 共用产物 —— main
 * 里的 server 三件套已改为动态 import（harness 模式下永不执行），再共用
 * 一份产物就等于把「两个进程各开一次 SQLite」又焊回去了。同一套
 * `packages: 'external'`；asarUnpack 放行见 electron-builder.yml。
 */
await build({
  define,
  entryPoints: ['harness/index.ts'],
  outfile: `${OUT_DIR}/harness.cjs`,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
});

// 入口本身保持手写：它必须在任何模块初始化之前设好环境变量（详见文件头注释），
// 所以不能参与打包，直接原样拷过去。
await cp('electron/bootstrap.cjs', `${OUT_DIR}/bootstrap.cjs`);

// preload 同样保持手写：它跑在沙箱化的渲染进程里，只做 IPC 转发。
// 不拷的话 BrowserWindow 的 `preload` 路径会指向 asar 内不存在的文件，
// Electron 直接拒绝创建窗口（报 "Unable to load preload script"），
// 而且是**启动即崩**，不会静默降级。
await cp('electron/preload.cjs', `${OUT_DIR}/preload.cjs`);
await cp('electron/monitor-preload.cjs', `${OUT_DIR}/monitor-preload.cjs`);
await cp('skills/group-chat', `${OUT_DIR}/group-chat-skills`, { recursive: true });

/**
 * 窗口图标与托盘图标要各拷一份到 dist-electron/。
 *
 * 不能直接从 build/ 读：`build/` 是 electron-builder 的 buildResources
 * 目录，它**只用于构建期**（生成 exe 图标、安装包图标），不会被复制进 app.asar。
 * 主进程在打包态去读 app.asar/build/icon.png 会拿到不存在的路径，
 * BrowserWindow 的 icon 静默失效（不报错，只是回退成默认图标）。
 *
 * dist-electron/** 是被打进 asar 的，放在这里两种形态都能读到同一个相对路径。
 *
 * 两个图标都由 scripts/make-icons.mjs 从 build/logo-source.png 生成：
 *   icon.png      256×256，BrowserWindow 用
 *   tray-icon.ico 16/20/24/32 多尺寸，系统托盘用（ico 才能让 Windows 按 DPI 自选）
 */
try {
  await cp('build/icon.png', `${OUT_DIR}/icon.png`);
  await cp('build/tray-icon.ico', `${OUT_DIR}/tray-icon.ico`);
  // macOS 托盘模板图标（main.ts 的 createTray 在 darwin 上读这一套）
  await cp('build/tray-iconTemplate.png', `${OUT_DIR}/tray-iconTemplate.png`).catch(() => {});
  await cp('build/tray-iconTemplate@2x.png', `${OUT_DIR}/tray-iconTemplate@2x.png`).catch(() => {});
  // 主题色对应的任务栏/Dock 图标（make-accent-taskbar-icons.mjs 生成）
  for (const preset of ['graphite', 'tsinghua', 'wechat', 'claude', 'ocean']) {
    await cp(`build/icon-${preset}.ico`, `${OUT_DIR}/icon-${preset}.ico`);
    await cp(`build/icon-${preset}.png`, `${OUT_DIR}/icon-${preset}.png`);
  }
} catch {
  console.warn('⚠ 未找到 build/icon.png 或 build/tray-icon.ico，跳过窗口/托盘图标（先运行 node scripts/make-icons.mjs）');
}

/**
 * A231：设置源 shim（--setting-sources none → user）要保持独立文件。
 *
 * 它由 SDK 登录类子进程当脚本 spawn（executable/executableArgs），不能参与
 * esbuild 内联；与 kb-mcp.cjs 同样的三级解析（见 sdkRuntime.ts
 * resolveSdkSettingsShim），源码一份拷进 dist-electron/，并由 electron-builder
 * 的 asarUnpack 放行（electron-builder.yml 里有对应条目），打包态才能当真实
 * 文件执行。
 */
await cp('server/agents/adapters/sdk-settings-shim.cjs', `${OUT_DIR}/sdk-settings-shim.cjs`);

/**
 * macOS：node-pty 的 darwin 预编译件里 spawn-helper 从 npm tarball 解出来
 * 没有执行位（posix_spawnp EACCES → PTY 直接不可用）。electron-builder 原样
 * 拷贝文件模式，不在这里补位的话**打包态**同样起不来。dev（electron:dev）
 * 与打包（build:electron 先行）两条链路都会经过这里，一次修两边。
 */
if (process.platform === 'darwin') {
  for (const helper of ['node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper', 'node_modules/node-pty/prebuilds/darwin-x64/spawn-helper']) {
    try {
      if (await readFile(helper).catch(() => null)) {
        await chmod(helper, 0o755);
      }
    } catch {
      /* 没有该平台预编译件就不动 */
    }
  }
}

// A remote host installs this same backend and UI using its own Node and Git.
// Include only selected build output and the production dependency manifest.
await cp('scripts/ssh-workspace-bootstrap.cjs', `${OUT_DIR}/ssh-workspace-bootstrap.cjs`);
if (await readFile('dist/index.html').catch(() => null)) {
  const source = JSON.parse(await readFile('package.json', 'utf8'));
  const manifest = { name: source.name, version: source.version, license: source.license,
    engines: source.engines, dependencies: source.dependencies };
  const files = { 'package.json': Buffer.from(JSON.stringify(manifest)).toString('base64') };
  const references = {};
  async function include(filename) {
    const content = await readFile(filename);
    // The ASAR already contains the web assets and server entrypoints. Avoid
    // compressing them a second time into a single, unstable update block.
    if (/^(dist|connect\/dist)\//.test(filename) || /^dist-electron\/[^/]+\.cjs$/.test(filename)) {
      references[filename] = createHash('sha256').update(content).digest('hex');
    } else files[filename] = content.toString('base64');
  }
  async function includeDirectory(directory) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await includeDirectory(filename);
      else if (entry.isFile() && !filename.endsWith('.map')) await include(filename);
    }
  }
  for (const filename of ['package-lock.json', 'LICENSE', 'THIRD-PARTY-LICENSES.txt', ...
    ['harness.cjs', 'kb-mcp.cjs', 'clab-mcp.cjs', 'sdk-settings-shim.cjs'].map(name => `${OUT_DIR}/${name}`)]) await include(filename);
  await includeDirectory('dist');
  if (await readFile('connect/dist/index.html').catch(() => null)) await includeDirectory('connect/dist');
  await includeDirectory(`${OUT_DIR}/group-chat-skills`);
  await writeFile(`${OUT_DIR}/ssh-workspace-runtime.json.gz`, gzipSync(JSON.stringify({ files, references })));
}

console.log(`✓ ${OUT_DIR}/main.cjs + bootstrap.cjs + preload.cjs 构建完成`);
