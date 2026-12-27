/**
 * Claude SDK 本体的「用户自装」定位（2026-11-23，合规改造）。
 *
 * ## 为什么需要这个模块
 *
 * `@anthropic-ai/claude-agent-sdk` 本体是专有许可（All rights reserved），
 * 为规避再分发风险，已从安装包排除，改为**用户自行 `npm i` 安装**。
 * 应用全程不碰副本、不代下载，只在运行时定位用户已装的那一份。
 *
 * ## 为什么动态 import 找不到它
 *
 * `import('@anthropic-ai/claude-agent-sdk')` 按 Node 模块解析走 node_modules，
 * 而用户全局装的包不在 app.asar/node_modules 里；ESM 的 import() 又不认
 * NODE_PATH。所以必须先解析出 `sdk.mjs` 的**绝对路径**，再用 file:// URL import。
 *
 * ## 探测顺序（先显式、后自动）
 *
 *   1. `CLAB_CLAUDE_SDK_PATH` 环境变量 —— 用户显式指定，最可靠，也覆盖任意位置；
 *   2. `npm root -g` 的全局 node_modules —— `npm i -g` 的标准落点；
 *   3. 若干常见本地目录的 node_modules —— 用户在项目里 `npm i` 的情况。
 *
 * 每一项都验证 `sdk.mjs` 真实存在才返回，绝不凭目录存在就当已安装（假绿）。
 * 所有探测逻辑集中在 `claudeSdkEntryCandidates()` 纯函数里，`locateClaudeSdk()`
 * 只负责执行 stat —— 便于闸门用临时目录穷举各分支。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findExecutable, resolveLaunchTarget, runCapture, userAgentBinDirs } from './probe.js';

/** SDK 包名（与 package.json / 引导文案一致） */
export const CLAUDE_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
/** 包内 ESM 入口（package.json 的 main 字段，2026-11-23 实测） */
const SDK_ENTRY = 'sdk.mjs';

/**
 * 纯函数：按优先级列出所有候选入口路径（绝对路径，未验证存在）。
 *
 * @param opts.home 用户主目录（探测本地 node_modules 用）
 * @param opts.cwd  当前工作目录（用户在项目里 npm i 的情况）
 * @param opts.explicit 环境变量指定的路径（可指向 sdk.mjs 或包目录）
 * @param opts.globalRoot `npm root -g` 的输出；传 null 表示探测不到/不探测
 */
export function claudeSdkEntryCandidates(opts: {
  home?: string;
  cwd?: string;
  explicit?: string | null;
  globalRoot?: string | null;
  windowsNpmRoot?: string;
}): string[] {
  const out: string[] = [];
  const push = (p: string) => { if (p && !out.includes(p)) out.push(p); };

  // 1. 显式指定：既接受直接指向 sdk.mjs，也接受指向包目录
  if (opts.explicit) {
    const e = path.resolve(opts.explicit);
    push(path.basename(e) === SDK_ENTRY ? e : path.join(e, SDK_ENTRY));
  }

  // 2. 全局 node_modules
  if (opts.globalRoot) {
    push(path.join(opts.globalRoot, CLAUDE_SDK_PACKAGE, SDK_ENTRY));
  }
  if (opts.windowsNpmRoot) {
    push(path.join(opts.windowsNpmRoot, CLAUDE_SDK_PACKAGE, SDK_ENTRY));
  }

  // 3. 常见本地位置：cwd 与 home 下若干约定目录
  const locals = [
    opts.cwd,
    opts.cwd && path.join(opts.cwd, 'node_modules'),
    opts.home && path.join(opts.home, 'node_modules'),
    opts.home && path.join(opts.home, '.clab', 'node_modules'),
  ].filter(Boolean) as string[];
  for (const base of locals) {
    // 兼容两种写法：base 已是 node_modules，或 base 是包父目录
    push(path.join(base, CLAUDE_SDK_PACKAGE, SDK_ENTRY));
    if (path.basename(base) !== 'node_modules') {
      push(path.join(base, 'node_modules', CLAUDE_SDK_PACKAGE, SDK_ENTRY));
    }
  }
  return out;
}

// Refresh only during a full probe. Discovery can then notice a new sdk.mjs
// in the same prefix without spawning npm each time the contacts view opens.
let globalRoot: string | undefined;
export async function refreshClaudeSdkRoot(): Promise<void> {
  const windows = process.platform === 'win32';
  const dirs = userAgentBinDirs();
  if (windows) {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base && path.isAbsolute(base)) dirs.push(path.join(base, 'nodejs'));
    }
  }
  const npm = findExecutable(windows ? 'npm.cmd' : 'npm', dirs);
  if (!npm) return;
  // Node refuses execFile(npm.cmd) on Windows. Invoke npm's JS entry with
  // an argument vector, never pass a user-configured prefix through a shell.
  const entry = windows ? path.join(path.dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js') : npm;
  if (!findExecutable(entry)) return;
  const result = await runCapture(resolveLaunchTarget(entry), ['root', '-g'], { timeoutMs: 3000 });
  const root = result.stdout.trim();
  if (result.code === 0 && !/[\r\n\0]/.test(root) && path.isAbsolute(root) && path.basename(root) === 'node_modules')
    globalRoot = root;
}

/**
 * 定位用户自装的 SDK 入口，返回可用于 import() 的 file:// URL。
 * 找不到返回 null —— 调用方据此给出「请先安装」引导，而非崩溃。
 */
export function locateClaudeSdk(): { entry: string; url: string } | null {
  const prefix = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX;
  const candidates = claudeSdkEntryCandidates({
    home: process.env.USERPROFILE || process.env.HOME,
    cwd: process.cwd(),
    explicit: process.env.CLAB_CLAUDE_SDK_PATH,
    globalRoot: prefix && path.isAbsolute(prefix)
      ? path.join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules')
      : globalRoot,
    windowsNpmRoot: process.platform === 'win32' && process.env.APPDATA
      ? path.join(process.env.APPDATA, 'npm', 'node_modules')
      : undefined,
  });
  for (const entry of candidates) {
    try {
      const file = fs.statSync(entry, { throwIfNoEntry: false });
      if (file?.isFile() && file.size) return { entry, url: pathToFileURL(entry).href };
    } catch { /* 不存在就试下一个 */ }
  }
  return null;
}

/** 仅供闸门/测试：清空定位缓存 */
export function resetClaudeSdkCache(): void {
  globalRoot = undefined;
}

/** 给引导文案用的安装命令（用户在自己机器上执行，应用不代劳） */
export const CLAUDE_SDK_INSTALL_HINT = `npm install -g ${CLAUDE_SDK_PACKAGE}`;
