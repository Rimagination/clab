/**
 * Agent CLI 探测工具。
 *
 * 两个核心问题：
 *
 * 1. **找到可执行文件**。不能依赖 shell 的 `which`，因为服务进程的 PATH
 *    未必与用户终端一致。这里自己扫 PATH。
 *
 * 2. **正确 spawn**。Windows 上这些 CLI 是 npm 生成的 `.cmd` 垫片，
 *    而 Node 20+ 出于安全考虑（CVE-2024-27980）禁止直接 spawn `.cmd`。
 *    解法是解析垫片内容、提取真实的 JS 入口，然后直接 `node <entry.js>`
 *    —— 既绕开了 cmd.exe 的引号转义地狱，也消除了命令注入风险
 *    （prompt 是用户输入，绝不能拼进 shell 命令行）。
 */

import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import { homedir } from 'os';
import type { AgentDefinition } from './definitions.js';
import path from 'path';
import { dataDirPath } from '../paths.js';
import { nodeVersion } from './privateReleases.js';

/** 一次实际可执行的启动目标 */
export interface LaunchTarget {
  /** 要 spawn 的可执行文件（node 或真实二进制） */
  command: string;
  /** 前置参数（如被垫片包装的 JS 脚本路径） */
  prefixArgs: string[];
  /** 供展示的原始路径 */
  displayPath: string;
  /**
   * 启动前必须注入的环境变量。
   *
   * 这类垫片的典型形态（本机实读 Trae CN 的 `trae-cn.cmd`）：
   *
   *   set ELECTRON_RUN_AS_NODE=1
   *   "%~dp0..\Trae CN.exe" "%~dp0..\resources\app\out\cli.js" %*
   *
   * 即用 **Electron 主程序**当 node 解释器去跑一个 cli.js。少了这个变量它
   * 就以 GUI 模式启动，一个窗口挂在后台，stdout 永远不出东西。
   * 这类「垫片里 set 的环境变量」属于启动目标的一部分，不能丢。
   *
   * ⚠️ 但能解析出这种目标 ≠ 该接它：`resources/app/out/cli.js` 是 VS Code
   * 系 **IDE 的** 命令行入口，不是 agent CLI。见 `isIdeLauncher()`。
   */
  env?: Record<string, string>;
  /**
   * 已知的问题：目标文件存在但根本执行不了。
   * 典型场景是 npm 的 native optional dependency 没装上，
   * 包只留了一个同名占位脚本（Claude Code 的 `.exe` 实际是 500 字节的文本）。
   */
  problem?: string;
}

/**
 * 校验原生二进制是否真的是可执行文件（按魔数判断）。
 *
 * 为什么需要这一步：npm 在 optional dependency 缺失时，会留下一个
 * **同名但内容是报错文本的占位文件**（扩展名还是 .exe）。它「存在」，
 * 所以任何基于文件是否存在的探测都会误判为可用；只有 spawn 之后才会
 * 以一个含糊的错误失败。这里提前按魔数识破，把错误变成可诊断的结论。
 */
function checkNativeBinary(filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    const read = fs.readSync(fd, buf, 0, 4, 0);
    if (read < 2) return '目标文件为空或不可读';

    // MZ = Windows PE
    if (buf[0] === 0x4d && buf[1] === 0x5a) return null;
    // ELF
    if (buf[0] === 0x7f && buf[1] === 0x45) return null;
    // Mach-O (32/64, 大小端)
    if ([0xfe, 0xce, 0xcf].includes(buf[0]!) && [0xed, 0xfa].includes(buf[1]!)) return null;
    // shebang 脚本
    if (buf[0] === 0x23 && buf[1] === 0x21) return null;

    const size = fs.statSync(filePath).size;
    return `目标文件不是可执行程序（仅 ${size} 字节，魔数 ${buf.toString('hex')}），可能是依赖未安装时留下的占位脚本`;
  } catch (err) {
    return `无法读取目标文件：${(err as Error).message}`;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

const isWindows = process.platform === 'win32';

/**
 * Windows 可执行扩展名。
 *
 * 注意顺序：`''`（无扩展名）必须放在**最后**。
 * npm 的 bin 目录里同时存在三份同名文件：`codex`（POSIX shell 脚本）、
 * `codex.cmd`、`codex.ps1`。如果先试无扩展名的那份，会拿到 bash 脚本，
 * spawn 直接 ENOENT —— 实测踩过这个坑。
 *
 * `extraExts` 给「引擎是 `.cjs`」这类 Agent 用（ZCode 桌面版的引擎就是
 * `resources/glm/zcode.cjs`，没有任何可执行扩展名）。放在 `''` 之前：
 * 有扩展名的真实文件优先于无扩展名的同名脚本。
 */
function pathExts(extraExts: string[] = []): string[] {
  const raw = isWindows
    ? process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD'
    : '';
  const exts = raw.split(';').filter(Boolean);
  if (isWindows) {
    for (const ext of ['.EXE', '.CMD', '.BAT']) {
      if (!exts.some(value => value.toUpperCase() === ext)) exts.push(ext);
    }
  }
  return [...exts, ...extraExts, ''];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

/**
 * PATH 扫描的正向缓存（2026-11-16 seg39 归因）。
 *
 * 为什么缓存：一次全量扫描 = PATH 目录数 × PATHEXT 数量级的 statSync 连发，
 * 是**一整段不可分割的同步阻塞**（本机 CPU 档案实测：探测窗口里 statSync+stat
 * 占事件循环 ~30%，单段突发 1-3 秒；负载重时退化成多秒级卡顿）。而同一条命令
 * 会在探测、canary 的 send 路径、模型目录刷新里被**反复**全量扫描。
 *
 * 命中缓存后只对已解析路径做**一次** statSync 复核 —— 几百次 stat 变一次。
 *
 * 两条边界（都不能破）：
 * - **负向不缓存**：没找到就是没找到，不记 —— 新装的 Agent 必须能在下一轮
 *   探测被发现，缓存 null 会把「装好了」吞掉。
 * - **正向复核**：命中后 stat 一下缓存路径，二进制被删/移动 → 丢缓存、
 *   全量重扫。「重新探测」在卸载场景下的语义不变。
 */
const exeScanCache = new Map<string, string>();

function exeScanCacheKey(cmd: string, extraDirs: string[], extraExts: string[]): string {
  return [cmd, process.env.PATH, process.env.PATHEXT, process.env.LOCALAPPDATA,
    extraDirs.join('\u0001'), extraExts.join('\u0001')].join('\u0000');
}

function findExecutableCached(
  cmd: string,
  extraDirs: string[],
  extraExts: string[]
): string | null {
  const key = exeScanCacheKey(cmd, extraDirs, extraExts);
  const hit = exeScanCache.get(key);
  if (hit) {
    if (isFile(hit) && !desktopLauncher(cmd, hit)) return hit;
    exeScanCache.delete(key);
  }
  const full = findOneExecutable(cmd, extraDirs, extraExts);
  if (full) exeScanCache.set(key, full);
  return full;
}

/**
 * 在 PATH 中查找可执行文件。
 * @param cmd 命令名或路径（传数组时按顺序找，第一个命中的用）
 * @param extraDirs 额外搜索目录（部分工具装在 PATH 之外，如 Hermes 的 bin）
 * @param extraExts 追加的扩展名（如 `['.cjs']`，给引擎不是可执行文件的 Agent 用）
 * @returns 绝对路径，未找到返回 null
 */
export function findExecutable(
  cmd: string | string[],
  extraDirs: string[] = [],
  extraExts: string[] = []
): string | null {
  const names = Array.isArray(cmd) ? cmd : [cmd];
  for (const name of names) {
    const hit = findExecutableCached(name, extraDirs, extraExts);
    if (hit) return hit;
  }
  return null;
}

// Skip GUI aliases in place so that a real CLI later on PATH can still win.
// DeepSeek Harness has its own explicit Electron-as-Node launch contract.
function desktopLauncher(cmd: string, file: string): boolean {
  if (/[\\/]/.test(cmd)) return false;
  const name = cmd.replace(/\.exe$/i, '').toLowerCase();
  if (!/^(claude|codex|opencode|zcode|codebuddy|mimo|kimi|grok|copilot|deveco|muse|qwen|gemini|devin)$/.test(name)) return false;
  if (process.platform === 'darwin') {
    try { return /\.app\/Contents\/MacOS\/[^/]+$/.test(fs.realpathSync(file)); } catch { return false; }
  }
  if (!isWindows) return false;
  if (/\.(cmd|bat)$/i.test(file)) {
    const shim = resolveElectronNodeShim(file);
    return !!shim && isIdeLauncher(shim);
  }
  if (!/\.exe$/i.test(file)) return false;
  if (name === 'claude') return isClaudeDesktopLauncher(file);
  const dir = path.dirname(file);
  if (/[\\/]Microsoft[\\/]WindowsApps$/i.test(dir)) return true;
  if (name === 'opencode' && (isFile(path.join(dir, 'opencode-cli.exe')) ||
      openCodeWindowsDirs().some(root => path.relative(root, dir) === ''))) return true;
  return ['resources/app.asar', 'resources/app/product.json', 'resources/glm/zcode.cjs', 'chrome_elf.dll']
    .some(marker => isFile(path.join(dir, marker)));
}

function findOneExecutable(cmd: string, extraDirs: string[], extraExts: string[]): string | null {
  const exts = isWindows && /\.(exe|com|cmd|bat|ps1|[cm]?js)$/i.test(cmd) ? [''] : pathExts(extraExts);
  // 已带路径分隔符，直接检查
  if (cmd.includes('/') || cmd.includes('\\')) {
    for (const ext of exts) {
      const candidate = cmd + ext;
      if (isFile(candidate)) return path.resolve(candidate);
    }
    return null;
  }

  const pathEnv = process.env.PATH || '';
  const dirs = [
    ...pathEnv.split(isWindows ? ';' : ':'),
    ...extraDirs,
  ].filter(Boolean).map(dir => isWindows ? dir.replace(/^"(.+)"$/, '$1') : dir);

  for (const dir of new Set(dirs)) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      if (!isFile(candidate)) continue;
      // Desktop can register the same Windows execution alias as the CLI.
      // Never spawn the GUI for --version, login or a protocol handshake.
      if (desktopLauncher(cmd, candidate)) continue;
      return path.resolve(candidate);
    }
  }
  return windowsPackageBinary(cmd);
}

// WinGet's package may exist before its link or a new PATH reaches Electron.
// Only inspect known package roots and the matching executable, never another app's directory.
const portablePackages: Record<string, string> = {
  agy: 'Google.AntigravityCLI',
  claude: 'Anthropic.ClaudeCode',
  codex: 'OpenAI.Codex',
  copilot: 'GitHub.Copilot',
  opencode: 'SST.opencode',
};
function windowsPackageBinary(command: string): string | null {
  if (!isWindows || !process.env.LOCALAPPDATA) return null;
  const bin = command.toLowerCase().replace(/\.exe$/, '');
  if (!Object.hasOwn(portablePackages, bin)) return null;
  const file = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages',
    portablePackages[bin] + '_Microsoft.Winget.Source_8wekyb3d8bbwe', bin + '.exe');
  return isFile(file) && !desktopLauncher(command, file) ? file : null;
}

/** 展开形如 `%LOCALAPPDATA%\\hermes\\bin` 的路径模板 */
export function expandPath(template: string): string {
  const expandedHome = template.replace(/^~(?=$|[\\/])/, () => homedir());
  if (isWindows) {
    return expandedHome.replace(/%([^%]+)%/g, (whole, name: string) => {
      const key = Object.keys(process.env).find(
        k => k.toLowerCase() === name.toLowerCase()
      );
      return key ? process.env[key]! : whole;
    });
  }
  // POSIX：%USERPROFILE% 这类模板按本机 home 展开，分隔符一并归一。
  // 只展开 USERPROFILE 一个键 —— 其余 Windows 专属布局（%LOCALAPPDATA% 等）
  // 没有 POSIX 对应物，留着原样让后续 isFile 自然落空，不瞎猜目录。
  return expandedHome
    .replace(/%USERPROFILE%/gi, () => homedir())
    .replace(/\\/g, '/');
}

/**
 * 从 Windows 快捷方式（.lnk）里挖出它指向的可执行文件。
 *
 * 为什么需要：ZCode 这类工具**只通过桌面版分发**（官方指引就是「装桌面版后
 * 把引擎软链到 PATH」），安装目录由用户在安装时自选（常见装在 `D:\Apps\ZCode`，
 * 默认则在 `%LOCALAPPDATA%\Programs\ZCode`），没有任何环境变量记录它。
 * 而开始菜单 / 桌面的快捷方式**一定**指向真实路径 —— 这是唯一稳定的线索。
 *
 * 做法是「解码后搜」而不是按二进制结构逐字段解析：.lnk 的
 * LinkInfo.LocalBasePath 是 UTF-16LE 以 NUL 结尾的字符串，直接整块解码成
 * utf16le 再正则抓 `X:\...\*.exe` 比按偏移量解析耐版本差异得多
 * （实测本机 `ZCode.lnk` 一把命中）。ASCII 兜底是给老式写入器留的余量。
 */
export function resolveWindowsShortcut(lnkPath: string): string | null {
  if (!isWindows) return null;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(lnkPath);
  } catch {
    return null;
  }

  // 只认「盘符:\」开头的绝对路径，避免把命令行参数或图标路径当目标
  const RE = /([A-Za-z]:\\[^\u0000"'|<>]*?\.exe)/i;
  // A variable-length ANSI field can place the Unicode target at an odd offset.
  for (const decoded of [buf.toString('utf16le'), buf.toString('utf16le', 1), buf.toString('latin1')]) {
    const m = decoded.match(RE);
    if (m) {
      const target = m[1]!.trim();
      if (isFile(target)) return target;
    }
  }
  return null;
}

/**
 * 在开始菜单与桌面找指定名字的快捷方式，返回它指向的**安装根目录**。
 * 找不到返回 null（不猜）。
 */
export function shortcutInstallRoot(shortcutName: string): string | null {
  if (!isWindows) return null;
  const roots = [
    process.env.APPDATA && path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    ...(process.env.ProgramData
      ? [path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')]
      : []),
    ...['USERPROFILE', 'PUBLIC', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']
      .map(name => process.env[name]).map(dir => dir && path.join(dir, 'Desktop')),
    // 开始菜单里也可能是「一个目录 + 里面的同名快捷方式」
  ];
  for (const root of new Set(roots)) {
    if (!root || !path.isAbsolute(root)) continue;
    const direct = path.join(root, shortcutName);
    if (isFile(direct)) {
      const target = resolveWindowsShortcut(direct);
      if (target) return path.dirname(target);
    }
    const nested = path.join(root, path.parse(shortcutName).name, shortcutName);
    if (isFile(nested)) {
      const target = resolveWindowsShortcut(nested);
      if (target) return path.dirname(target);
    }
  }
  return null;
}

export function findWindowsDesktopExecutable(folder: string, executable: string, shortcut: string): string | null {
  if (!isWindows) return null;
  const local = process.env.LOCALAPPDATA;
  const installedDirs = [
    shortcutInstallRoot(shortcut),
    local && path.join(local, 'Programs', folder),
    local && path.join(local, folder),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, folder),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], folder),
  ];
  for (const dir of installedDirs) {
    if (!dir || !path.isAbsolute(dir) || dir.startsWith('\\\\')) continue;
    const candidate = path.join(dir, executable);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

export function userAgentBinDirs(): string[] {
  const home = homedir();
  const dirs = new Set<string>();
  function add(base: string | undefined, ...parts: string[]) {
    if (base && path.isAbsolute(base)) dirs.add(path.join(base, ...parts));
  }
  // GUI 进程未必继承了终端的 PATH。只检查指定的工具目录，不递归找同名文件。
  add(process.env.PNPM_HOME);
  add(process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX, isWindows ? '' : 'bin');
  add(process.env.VOLTA_HOME, 'bin');
  add(process.env.BUN_INSTALL, 'bin');
  add(process.env.CARGO_HOME, 'bin');
  for (const folder of ['.local', '.bun', '.volta', '.npm-global', '.cargo']) add(home, folder, 'bin');
  if (isWindows) {
    add(process.env.NVM_SYMLINK);
    add(process.env.SCOOP, 'shims');
    add(home, 'scoop', 'shims');
    add(home, '.npm-global');
    add(process.env.APPDATA, 'npm');
    add(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links');
    add(process.env.LOCALAPPDATA, 'pnpm');
  } else {
    add(process.env.NVM_BIN);
    add(home, process.platform === 'darwin' ? 'Library' : '.local/share', 'pnpm');
    if (process.platform === 'darwin') add('/opt/homebrew/bin');
    add('/usr/local/bin');
    add('/usr/bin');
  }
  return [...dirs];
}

function agentSearchPaths(
  def: Pick<AgentDefinition, 'extraPaths' | 'engineCandidates' | 'shortcutNames'>,
  command: string | string[],
) {
  const absolute = (file: string) => path.isAbsolute(file) && !/%[^%]+%/.test(file) &&
    (!isWindows || /^[A-Za-z]:[\\/]/.test(file));
  const roots = (def.shortcutNames ?? []).map(shortcutInstallRoot)
    .filter((root): root is string => !!root && absolute(root));
  const engines = (def.engineCandidates ?? []).flatMap(template => template.includes('{root}')
    ? roots.map(root => template.replace('{root}', () => root)) : [template])
    .map(expandPath).filter(absolute).map(file => path.normalize(file));
  const dedicated = (def.extraPaths ?? []).map(expandPath).filter(absolute);
  if (isWindows && (command === 'zcode' || command === 'DeepSeek Harness.exe')) {
    const parts = command === 'zcode' ? ['ZCode', 'resources', 'glm', 'zcode.cjs'] : ['DeepSeek Harness', command];
    for (const root of alternateWindowsProgramDirs()) engines.push(path.join(root, ...parts));
  }
  return { dedicated, engines, dirs: [...dedicated, ...userAgentBinDirs()] };
}

function vendorAliases(command: string | string[]) {
  return command === 'codebuddy' ? ['codebuddy-code', 'cbc']
    : command === 'cursor-agent' ? ['agent'] : [];
}

// Windows wheels of claude-agent-sdk can ship Claude Code without putting a
// command on PATH. Only inspect standard user installs, never import Python
// packages or execute a project-local virtual environment during discovery.
function windowsPythonClaude(): string | null {
  if (!isWindows) return null;
  for (const [base, vendor, lib] of [
    [process.env.APPDATA, 'Python', ''],
    [process.env.LOCALAPPDATA, 'Programs/Python', 'Lib'],
  ] as const) {
    if (!base || !path.isAbsolute(base) || base.startsWith('\\\\')) continue;
    const root = path.join(base, vendor);
    let versions: string[];
    try { versions = fs.readdirSync(root); } catch { continue; }
    for (const version of versions.filter(v => /^Python3\d{1,2}t?$/i.test(v)).sort((a, b) => b.localeCompare(a, 'en', { numeric:true }))) {
      const exe = path.join(root, version, lib, 'site-packages', 'claude_agent_sdk', '_bundled', 'claude.exe');
      if (isFile(exe) && !checkNativeBinary(exe)) return exe;
    }
  }
  return null;
}

function isClaudeDesktopLauncher(file: string) {
  return /[\\/]claude\.exe$/i.test(file) && (
    /[\\/]WindowsApps[\\/]|[\\/](?:AnthropicClaude|Programs[\\/]Claude)[\\/]/i.test(file) ||
    isFile(path.join(path.dirname(file), 'resources', 'app.asar'))
  );
}

/** The Code tab downloads a separate versioned binary. Never use the GUI as a fallback. */
export function findClaudeDesktopCode(): string | null {
  const local = process.env.LOCALAPPDATA;
  const roots = isWindows ? [
    local && path.join(local, 'Claude-Data', 'claude-code'),
    local && path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude', 'claude-code'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'Claude', 'claude-code'),
  ] : process.platform === 'darwin' ? [path.join(homedir(), 'Library/Application Support/Claude/claude-code')] : [];
  const candidates: string[] = [];
  for (const root of roots) {
    if (!root || !path.isAbsolute(root) || root.startsWith('\\\\')) continue;
    try {
      for (const version of fs.readdirSync(root)) {
        if (/^\d+\.\d+\.\d+$/.test(version)) candidates.push(path.join(root, version));
      }
    } catch { /* This desktop installation layout is absent. */ }
  }
  for (const dir of candidates.sort((a,b) => path.basename(b).localeCompare(path.basename(a), 'en', {numeric:true}))) {
    const exe = path.join(dir, isWindows ? 'claude.exe' : 'claude');
    if (isFile(path.join(dir, '.verified')) && isFile(exe) && !checkNativeBinary(exe)) return exe;
  }
  return null;
}

export async function findClaudeDesktop(): Promise<string | null> {
  if (process.platform === 'darwin') {
    return ['/Applications', path.join(homedir(), 'Applications')].map(root =>
      path.join(root, 'Claude.app/Contents/MacOS/Claude')).find(isFile) ?? null;
  }
  if (!isWindows) return null;
  const desktop = findWindowsDesktopExecutable('Claude', 'Claude.exe', 'Claude.lnk');
  if (desktop) return desktop;
  const legacy = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'AnthropicClaude', 'Claude.exe');
  if (legacy && isFile(legacy)) return legacy;
  const system = process.env.SystemRoot;
  if (!system || !path.isAbsolute(system)) return null;
  const ps = path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  if (!isFile(ps)) return null;
  const result = await runCapture(resolveLaunchTarget(ps), ['-NoProfile', '-NonInteractive', '-Command',
    "Get-AppxPackage -Name Claude | Where-Object PackageFamilyName -eq 'Claude_pzs8sxrjxfjjc' | Select-Object -First 1 -ExpandProperty InstallLocation"
  ], { timeoutMs: 3500 });
  const root = result.stdout.trim();
  if (result.code !== 0 || !path.isAbsolute(root)) return null;
  const file = path.join(root, 'app', 'claude.exe');
  return isFile(file) ? file : null;
}

// Older Z Code installs unpack official packages into a per-user directory.
// Use only the known CLI entry, never its ACP wrapper or a project dependency.
function zCodeBundledCli(command: 'gemini' | 'claude'): string | null {
  const [folder, pkg, file] = command === 'gemini'
    ? ['gemini-cli', '@google/gemini-cli', 'bundle/gemini.js'] as const
    : ['claude-code', '@anthropic-ai/claude-agent-sdk', 'cli.js'] as const;
  const dir = path.join(homedir(), '.zcode', 'agents', folder, 'node_modules', pkg);
  const entry = path.join(dir, file);
  if (!isFile(entry)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return manifest.name === pkg && fs.statSync(entry).size > 0 ? entry : null;
  } catch { return null; }
}

/** 探测、登录和实际调用共用同一套候选路径。未解析的模板不能落到工作目录。 */
export function findAgentExecutable(
  def: Pick<AgentDefinition, 'extraPaths' | 'engineCandidates' | 'shortcutNames'>,
  command: string | string[],
  extraExts: string[] = [],
): string | null {
  if (command === 'opencode') return findOpenCodeCli();
  if (command === 'DeepSeek Harness.exe') {
    const cli = findExecutable('dsh', userAgentBinDirs());
    if (cli) return cli;
  }
  const { dedicated, engines, dirs } = agentSearchPaths(def, command);
  const binary = findExecutable(command, dirs, extraExts) ?? engines.find(isFile);
  if (binary) return binary;
  if (command === 'claude') return windowsPythonClaude() ?? findClaudeDesktopCode() ?? zCodeBundledCli(command);
  if (command === 'gemini') return zCodeBundledCli(command);
  // Short aliases can name unrelated programs. Only look inside the vendor's own directory.
  const aliases = vendorAliases(command);
  if (!aliases.length) return null;
  for (const dir of dedicated) {
    const alias = findExecutable(aliases.map(name => path.join(dir, name)), [], extraExts);
    if (alias) return alias;
  }
  return null;
}

/**
 * 只筛选可能新装的程序。每轮对同一目录只异步读一次文件名，避免每个缺失的
 * Agent 都同步遍历 PATH × PATHEXT。实际定位和验证仍交给原适配器。
 */
export function createInstallScan() {
  const listings = new Map<string, Promise<Set<string>>>();
  const key = (s: string) => isWindows ? s.toLowerCase() : s;
  async function contains(dir: string, names: string[]) {
    if (!path.isAbsolute(dir) || (isWindows && dir.startsWith('\\\\'))) return false;
    const id = key(path.normalize(dir));
    let files = listings.get(id);
    if (!files) {
      files = fs.promises.readdir(dir).then(list => new Set(list.map(key)), () => new Set<string>());
      listings.set(id, files);
    }
    const entries = await files;
    return names.some(name => entries.has(key(name)));
  }
  const envDirs = (process.env.PATH ?? '').split(path.delimiter)
    .map(dir => isWindows ? dir.replace(/^"(.+)"$/, '$1') : dir);
  return async (def: AgentDefinition) => {
    const command = def.cli?.bin ?? def.descriptor.command;
    if (!command) return false;
    if (command === 'claude') return !!findAgentExecutable(def, command);
    if (command === 'DeepSeek Harness.exe' && findExecutable('dsh', userAgentBinDirs())) return true;
    if (command === 'gemini' && zCodeBundledCli(command)) return true;
    // Codex SDK 还接受桌面应用自带的独立 CLI，桌面启动器本身不能用来发消息。
    if (def.descriptor.id === 'codex') {
      if (isWindows) {
        for (const base of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]) {
          if (!base || !path.isAbsolute(base)) continue;
          const resources = path.join(base, 'Codex', 'resources');
          if (isFile(path.join(resources, 'codex-cli', 'bin', 'codex.exe')) || isFile(path.join(resources, 'codex.exe'))) return true;
        }
      } else if (process.platform === 'darwin') {
        for (const base of ['/Applications', path.join(homedir(), 'Applications')]) {
          if (['ChatGPT.app/Contents/Resources/codex-cli/bin/codex', 'ChatGPT.app/Contents/Resources/codex',
               'Codex.app/Contents/Resources/codex'].some(file => isFile(path.join(base, file)))) return true;
        }
      }
    }
    const commands = Array.isArray(command) ? command : [command];
    const { dirs, dedicated, engines } = agentSearchPaths(def, command);
    const exts = pathExts(def.cli?.binExts);
    const variants = (bin: string) => exts.map(ext => bin + ext);
    const names = commands.filter(bin => !/[\\/]/.test(bin)).flatMap(variants);
    if (command === 'opencode') {
      names.push(...variants('opencode-cli'));
      if (isWindows && stagedOpenCodeCli()) return true;
      if (process.platform === 'darwin') return !!findOpenCodeCli();
      if (isWindows) for (const dir of openCodeWindowsDirs()) engines.push(path.join(dir, 'opencode-cli.exe'), path.join(dir, 'resources', 'opencode-cli.exe'));
    }
    const aliases = vendorAliases(command).flatMap(variants);
    if (commands.some(windowsPackageBinary)) return true;
    const hits = await Promise.all([
      ...[...engines, ...commands.filter(bin => path.isAbsolute(bin))].map(file =>
        contains(path.dirname(file), variants(path.basename(file)))),
      ...(names.length ? [...envDirs, ...dirs].map(dir => contains(dir, names)) : []),
      ...(aliases.length ? dedicated.map(dir => contains(dir, aliases)) : []),
    ]);
    return hits.some(Boolean) && !!findAgentExecutable(def, command, def.cli?.binExts);
  };
}

let windowsProgramDirs: { dirs: string[]; expires: number } | undefined;
/** Check the standard app folder on fixed disks only, including secondary installation drives. */
export function alternateWindowsProgramDirs(): string[] {
  if (!isWindows || !process.env.SystemRoot) return [];
  if (windowsProgramDirs && windowsProgramDirs.expires > Date.now()) return windowsProgramDirs.dirs;
  const executable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let dirs: string[] = [];
  try {
    const output = execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command',
      '[IO.DriveInfo]::GetDrives() | Where-Object DriveType -eq Fixed | ForEach-Object Name'],
    { encoding: 'utf8', windowsHide: true, timeout: 1800, stdio: ['ignore', 'pipe', 'ignore'] });
    dirs = output.split(/\r?\n/).map(line => line.trim()).filter(line => /^[A-Z]:\\$/i.test(line))
      .map(root => path.join(root, 'Program Files'));
  } catch { /* Startup can continue with the regular search locations. */ }
  windowsProgramDirs = { dirs, expires: Date.now() + 60_000 };
  return dirs;
}

function openCodeWindowsDirs(): string[] {
  const local = process.env.LOCALAPPDATA;
  const roots = [local && path.join(local, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  // Prefer v2 when both generations are installed: the old CLI cannot read the v2 database.
  const dirs = [
    ...roots.map(root => root && path.join(root, 'ai.opencode.desktop')),
    shortcutInstallRoot('OpenCode.lnk'), shortcutInstallRoot('OpenCode Desktop.lnk'),
    ...roots.map(root => root && path.join(root, 'OpenCode')),
    local && path.join(local, 'OpenCode'),
  ];
  return [...new Set(dirs.filter((dir): dir is string => !!dir))];
}

export function findOpenCodeDesktop(): string | null {
  if (!isWindows) return null;
  return openCodeWindowsDirs().flatMap(dir => [
    path.join(dir, 'opencode-desktop.exe'), path.join(dir, 'OpenCode.exe'),
  ]).find(isFile) ?? null;
}

/** Electron also stages its CLI outside the installation folder. Never launch the GUI to probe it. */
function stagedOpenCodeCli(): string | null {
  if (!process.env.APPDATA) return null;
  const root = path.join(process.env.APPDATA, 'ai.opencode.desktop', 'cli');
  try {
    const versions = fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+(?:-(?:x64|arm64))?$/.test(entry.name))
      .map(entry => entry.name)
      .filter(name => !name.includes('-') || name.endsWith('-' + process.arch))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    return versions.map(version => path.join(root, version, 'opencode-cli.exe')).find(isFile) ?? null;
  } catch {
    return null;
  }
}

export function findOpenCodeCli(): string | null {
  const local = findExecutable(['opencode', 'opencode-cli'], [path.join(homedir(), '.opencode', 'bin'), ...userAgentBinDirs()]);
  if (process.platform === 'darwin' && !local) {
    return ['/Applications', path.join(homedir(), 'Applications')].flatMap(dir => [
      path.join(dir, 'OpenCode.app', 'Contents', 'Resources', 'opencode-cli'),
      path.join(dir, 'OpenCode.app', 'Contents', 'MacOS', 'opencode-cli'),
    ]).find(isFile) ?? null;
  }
  if (!isWindows || local) return local;
  const dirs = openCodeWindowsDirs();
  const bundled = (roots: string[]) => roots.flatMap(dir => [
    path.join(dir, 'opencode-cli.exe'), path.join(dir, 'resources', 'opencode-cli.exe'),
  ]).find(isFile);
  return bundled(dirs) ?? stagedOpenCodeCli() ?? bundled(alternateWindowsProgramDirs().flatMap(root =>
    [path.join(root, 'ai.opencode.desktop'), path.join(root, 'OpenCode')])) ?? null;
}

/** 垫片里指向 JS 入口的引用 */
const SHIM_JS_RE = /%dp0%[\\/]([^"%]+?\.(?:js|mjs|cjs))/i;
/** 垫片里指向原生二进制的引用（可能有多处，需逐个甄别） */
const SHIM_BIN_RE = /%dp0%[\\/]([^"%]+?\.(?:exe|com))/gi;
/** 垫片自带的 node 解释器引用，不是真正的入口 */
const SHIM_NODE_RE = /(^|[\\/])node\.exe$/i;
/** 垫片里任意一条 `%dp0%\…` 引用（不限定扩展名，用于无扩展名 node 脚本入口） */
const SHIM_ANY_REF_RE = /%dp0%[\\/]([^"%]+)/gi;
const SHIM_KNOWN_EXT_RE = /\.(?:exe|com|js|mjs|cjs|bat|cmd)$/i;
const SHIM_FILE_EXT_RE = /\.(?:exe|com|js|mjs|cjs)$/i;
/** 垫片正文里显式写死的绝对 node.exe 路径（如 MiniMax 官方启动器） */
const SHIM_ABS_NODE_RE =
  /"([A-Za-z]:[\\/][^"]+\\[nN]ode\.exe)"|([A-Za-z]:[\\/][^\s"]*\\[nN]ode\.exe)/g;

function hasNodeShebang(file: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '');
    return /^#!.*\bnode\b/.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function explicitNodeInShim(content: string, jsIndex: number): string | null {
  const lineStart = content.lastIndexOf('\n', jsIndex - 1) + 1;
  const head = content.slice(lineStart, jsIndex);
  SHIM_ABS_NODE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHIM_ABS_NODE_RE.exec(head)) !== null) {
    const candidate = m[1] ?? m[2];
    if (candidate && isFile(candidate)) return path.resolve(candidate);
  }
  return null;
}

function resolveShimContent(
  content: string,
  dir: string,
  displayPath: string,
  depth: number
): LaunchTarget {
  const toAbs = (rel: string) => path.join(dir, rel.replace(/[\\/]/g, path.sep));

  // ---- A) 优先找 JS 入口 ----
  const jsMatch = content.match(SHIM_JS_RE);
  if (jsMatch) {
    const scriptPath = toAbs(jsMatch[1]);
    if (isFile(scriptPath)) {
      const localNode = path.join(dir, 'node.exe');
      const command =
        (jsMatch.index !== undefined ? explicitNodeInShim(content, jsMatch.index) : null) ??
        (isFile(localNode) ? localNode : nodeExecutable());
      return { command, prefixArgs: [scriptPath], displayPath };
    }
  }

  // ---- B) 没有 JS 入口，找原生二进制（跳过垫片自带的 node.exe）----
  SHIM_BIN_RE.lastIndex = 0;
  let binMatch: RegExpExecArray | null;
  while ((binMatch = SHIM_BIN_RE.exec(content)) !== null) {
    const rel = binMatch[1];
    if (SHIM_NODE_RE.test(rel)) continue;
    const binPathAbs = toAbs(rel);
    if (!isFile(binPathAbs)) continue;
    const problem = checkNativeBinary(binPathAbs) ?? undefined;
    return { command: binPathAbs, prefixArgs: [], displayPath, problem };
  }

  // ---- A2) 无扩展名的 node 脚本入口（放在 A)/B) 之后，既有解析结果不变）----
  SHIM_ANY_REF_RE.lastIndex = 0;
  let bareMatch: RegExpExecArray | null;
  while ((bareMatch = SHIM_ANY_REF_RE.exec(content)) !== null) {
    const rel = bareMatch[1];
    if (SHIM_KNOWN_EXT_RE.test(rel)) continue;
    const scriptPath = toAbs(rel);
    if (!isFile(scriptPath) || !hasNodeShebang(scriptPath)) continue;
    const localNode = path.join(dir, 'node.exe');
    const command = isFile(localNode) ? localNode : nodeExecutable();
    const needNodeMode = command === process.execPath && isElectronRuntime();
    return {
      command,
      prefixArgs: [scriptPath],
      displayPath,
      ...(needNodeMode ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
    };
  }

  // ---- C) 双层 CALL 转发垫片（MiniMax Code 的 mcode.cmd 这类安装器包装）----
  if (depth < 2) {
    const nextCmd = resolveCmdCallForward(content, dir);
    if (nextCmd && path.resolve(nextCmd) !== path.resolve(displayPath)) {
      const nextContent = readTextFile(nextCmd);
      if (nextContent) {
        const normalized = nextContent.replace(/%~dp0\\?/gi, '%dp0%\\');
        const forwarded = resolveShimContent(normalized, path.dirname(nextCmd), displayPath, depth + 1);
        if (forwarded.command !== nextCmd) return forwarded;
      }
    }
  }

  return { command: displayPath, prefixArgs: [], displayPath, ...missingRefProblem(content, dir) };
}

function resolveCmdCallForward(content: string, dir: string): string | null {
  const vars: Record<string, string> = {};
  const setPtrRe = /\bSET\s+\/P\s+([A-Za-z_][A-Za-z0-9_]*)\s*=<\s*"?%~dp0([^"\r\n]+)"?/gi;
  let m: RegExpExecArray | null;
  while ((m = setPtrRe.exec(content)) !== null) {
    const ptrFile = path.join(dir, m[2].trim().replace(/[\\/]/g, path.sep));
    const ptr = readTextFile(ptrFile);
    if (ptr) vars[m[1].toUpperCase()] = ptr.split(/\r?\n/)[0].trim();
  }

  const callRe = /\bCALL\s+"?%~dp0([^"\r\n]+?\.(?:cmd|bat))"?/i;
  const call = content.match(callRe);
  if (!call) return null;
  const expanded = call[1].replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, name: string) => {
    const val = vars[name.toUpperCase()];
    if (!val || /[\\/"']/.test(val)) return full;
    return val;
  });
  const next = path.join(dir, expanded.replace(/[\\/]/g, path.sep));
  return isFile(next) ? next : null;
}

function missingRefProblem(content: string, dir: string): { problem?: string } {
  SHIM_ANY_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHIM_ANY_REF_RE.exec(content)) !== null) {
    const rel = m[1];
    if (SHIM_NODE_RE.test(rel)) continue;
    if (!SHIM_FILE_EXT_RE.test(rel)) continue;
    const abs = path.join(dir, rel.replace(/[\\/]/g, path.sep));
    if (!isFile(abs)) {
      return { problem: `垫片指向的文件不存在：${abs}（该 CLI 的安装不完整，重装即可）` };
    }
  }
  return {};
}

/**
 * ZCode 会把 builtin 刷新锁/缓存写在自己 active provider 配置旁边。
 * 安装目录在 Program Files 下只读，直接指过去会 EPERM 或卡住；
 * 复制一份到 Clab 数据目录，让子进程始终拿到可写的本地副本。
 */
function zcodeBuiltinRuntimeFile(source: string): string | null {
  if (!fs.existsSync(source)) return null;
  const dir = path.join(dataDirPath, 'zcode-runtime-providers');
  const target = path.join(dir, 'zcode-builtin.json');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const srcStat = fs.statSync(source);
    try {
      const dstStat = fs.statSync(target);
      if (dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) return target;
    } catch { /* create below */ }
    const tmp = path.join(dir, `zcode-builtin.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.copyFileSync(source, tmp);
      try { fs.chmodSync(tmp, 0o600); } catch { /* Windows ignores POSIX mode. */ }
      try { fs.renameSync(tmp, target); }
      catch {
        try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
        fs.renameSync(tmp, target);
      }
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
    return target;
  } catch {
    return source;
  }
}

/**
 * 解析 npm `.cmd` / `.bat` 垫片，提取真实的启动目标。
 *
 * 顺序很关键：**必须先找 JS 入口，再考虑原生二进制**。
 *
 * 因为 npm 的 shim 里会先出现它自己的解释器，例如 codex.cmd：
 *
 *   IF EXIST "%dp0%\node.exe" (
 *     SET "_prog=%dp0%\node.exe"        ← 这是垫片自带的 node，不是入口
 *   ) ELSE ( ... )
 *   ...
 *   "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*   ← 这才是入口
 *
 * 如果按「找第一个像可执行文件的东西」去解析，会命中 node.exe，
 * 结果变成执行 `node --version` 并把它当成 codex 的版本号（实测踩过）。
 *
 * 两类垫片的形态：
 *   A) JS 入口 —— codex
 *   B) 原生二进制 —— opencode / claude
 */
export function resolveLaunchTarget(binPath: string): LaunchTarget {
  const ext = path.extname(binPath).toLowerCase();
  const isShim = ext === '.cmd' || ext === '.bat';

  // JS 引擎本体（`.cjs` / `.mjs` / `.js`）：直接用 node 跑。
  // ZCode 桌面版的引擎就是 `resources/glm/zcode.cjs` —— 它没有任何可执行
  // 扩展名，spawn 它只会 ENOENT；而它本来就是个 Node 脚本。
  if (!isShim && /\.(c|m)?js$/i.test(binPath)) {
    const command = nodeExecutable();
    // 只有 node 也找不到、只能拿 Electron 主程序兜底时，才需要声明
    // 「以 node 身份跑」—— 否则它会起一个看不见的 GUI 窗口。
    const needNodeMode = command === process.execPath && isElectronRuntime();
    const env: Record<string, string> = needNodeMode ? { ELECTRON_RUN_AS_NODE: '1' } : {};
    if (path.basename(binPath).toLowerCase() === 'zcode.cjs') {
      const bundled = path.resolve(path.dirname(binPath), '../config/provider/zcode-builtin.json');
      if (fs.existsSync(bundled)) {
        const personal = path.join(homedir(), '.zcode', 'v2', 'provider_config.json');
        const existingBuiltin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
        const runtimeBuiltin = existingBuiltin ? existingBuiltin : zcodeBuiltinRuntimeFile(bundled);
        if (runtimeBuiltin) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = runtimeBuiltin;
        if (!process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE && fs.existsSync(personal)) {
          env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal;
        }
      }
    }
    return {
      command,
      prefixArgs: [binPath],
      displayPath: binPath,
      ...(Object.keys(env).length ? { env } : {}),
    };
  }

  if (!isShim) {
    const problem = /\.(exe|com)$/i.test(binPath)
      ? (checkNativeBinary(binPath) ?? undefined)
      : undefined;
    return { command: binPath, prefixArgs: [], displayPath: binPath, problem };
  }

  let content = '';
  try {
    content = fs.readFileSync(binPath, 'utf8');
  } catch {
    // 读不到就退回原样（由调用方判定为不可解析）
    return { command: binPath, prefixArgs: [], displayPath: binPath };
  }

  // Node's Windows distribution assigns NPM_CLI_JS through a batch variable.
  // Run the matching bundled pair directly, without cmd.exe or a user prefix lookup.
  if (path.basename(binPath).toLowerCase() === 'npm.cmd' && content.includes('NPM_CLI_JS')) {
    const dir = path.dirname(binPath);
    const node = path.join(dir, 'node.exe');
    const cli = path.join(dir, 'node_modules/npm/bin/npm-cli.js');
    if (fs.existsSync(node) && fs.existsSync(cli)) {
      return { command: node, prefixArgs: [cli], displayPath: binPath };
    }
  }
  return resolveShimContent(content, path.dirname(binPath), binPath, 0);
}

/**
 * 是否跑在 Electron 运行时里（主进程）。
 *
 * 打包后 `process.execPath` 指向的是 **Electron 主程序**而不是 node ——
 * 拿它 spawn 一个 `.cjs` 会以 GUI 模式启动，stdout 永远不出东西。
 */
function isElectronRuntime(): boolean {
  return Boolean((process.versions as { electron?: string }).electron);
}

/**
 * 跑 JS 引擎时用的 node 解释器。
 *
 * 优先找 PATH 里的真 node；找不到才退回 `process.execPath` ——
 * 开发态（tsx / node 直跑）它就是 node，打包态它是 Electron，
 * 那种情况由调用方补 `ELECTRON_RUN_AS_NODE=1`（Electron 认这个变量，
 * 会退化成纯 node 进程）。
 */
export function nodeExecutable(): string {
  return findExecutable('node') ?? process.execPath;
}

/**
 * 解析「Python 启动器」型垫片。
 *
 * Hermes 这类工具用 Python 生成启动器，形态是：
 *   "<python.exe>" -I -c "import base64; exec(base64.b64decode('<B64>'))" %*
 *
 * 注意不能简单按空格切分参数 —— .cmd 是 CRLF 且 base64 里可能含 `+` `/` `=`，
 * 按空白切分会把载荷切碎（实测踩过）。这里改为精确匹配 base64 字符集，
 * 再按原样重建 `-c` 参数，保证字节级一致。
 */
export function resolvePythonLauncher(binPath: string): LaunchTarget | null {
  const ext = path.extname(binPath).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') return null;

  let content = '';
  try {
    content = fs.readFileSync(binPath, 'utf8');
  } catch {
    return null;
  }

  const exe = content.match(/"([^"]*python[^"]*\.exe)"/i)?.[1];
  const b64 = content.match(/b64decode\(\s*'([A-Za-z0-9+/=]+)'\s*\)/)?.[1];
  if (!exe || !b64) return null;
  if (!isFile(exe)) return null;

  const prefixArgs: string[] = [];
  if (/(^|\s)(-I|--isolated)(\s|$)/.test(content)) prefixArgs.push('-I');
  prefixArgs.push('-c', `import base64; exec(base64.b64decode('${b64}'))`);

  return { command: exe, prefixArgs, displayPath: binPath };
}

/**
 * 版本的「可排序数字」形式：`YYYY.MM.DD[-HH-MM-SS]-hash` → `YYYYMMDD`。
 * 与 cursor-agent.ps1 里的 `Parse-VersionString` 保持一致（按月/日补零后拼整数），
 * 否则 `2026.9.8` 会排在 `2026.10.16` 后面（字符串序/MD 拼接序的经典陷阱）。
 */
function versionSortKey(name: string): number | null {
  const datePart = name.split('-')[0];
  const parts = datePart.split('.');
  if (parts.length !== 3) return null;
  const [y, m, d] = parts;
  if (!/^\d{4}$/.test(y) || !/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(d)) return null;
  return Number(y + m.padStart(2, '0') + d.padStart(2, '0'));
}

/**
 * 解析「PowerShell 包装」型垫片。
 *
 * 有一类安装器**不用 npm 的 bin 垫片**，而是自己写两层包装：
 *
 *   agent.cmd            → powershell -NoProfile -File "...\cursor-agent.ps1" %*
 *   cursor-agent.ps1     → & "$nodePath" "...\versions\<最新版本>\index.js" $args
 *
 * 这种形态下 `resolveLaunchTarget` 一条都匹配不上（没有 `node_modules/xxx.js`，
 * 也没有原生二进制），只能标成"无法解析垫片"—— Cursor Agent 就是如此，
 * 明明装好了却被判不可用。
 *
 * 这里的做法是把 .ps1 的逻辑**读出来再按其结构解析**，最终仍归结为
 * `node <index.js>`，与 JS 垫片解析的结果同构，于是 spawn 侧完全不用改，
 * 也**不会退回到 shell 执行**（解析不成功就返回 null，交给调用方判不可用）。
 *
 * 三件事要从 .ps1 里挖出来：node 与 js 的路径模板、版本目录名、版本筛选正则。
 * 挖不全就返回 null —— 宁可不可用，也不猜。
 */
export function resolvePowerShellShim(binPath: string): LaunchTarget | null {
  const ext = path.extname(binPath).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') return null;

  // .cmd 里定位那一句 `-File "...ps1"`
  const cmd = readTextFile(binPath);
  if (!cmd) return null;

  // 先把垫片里的路径变量归一成 baseDir，否则匹配到的会是
  // `%SCRIPT_DIR%\xxx.ps1` 这种无法解析的占位串（第一次写就栽在这）。
  // cmd 的两种写法：`%~dp0`（去尾杠）与自定义变量 `%SCRIPT_DIR%`（已含杠）。
  const baseDir = path.dirname(binPath);
  const normCmd = cmd
    .replace(/%~dp0/gi, baseDir + path.sep)
    .replace(/%[A-Za-z_][A-Za-z0-9_]*%/g, m =>
      m.toUpperCase() === '%SCRIPT_DIR%' ? baseDir : m
    );

  const ps1Rel = normCmd.match(/-File\s+"([^"]+\.ps1)"/i)?.[1];
  if (!ps1Rel) return null;

  const ps1Path = path.isAbsolute(ps1Rel)
    ? ps1Rel
    : path.resolve(baseDir, ps1Rel.replace(/[\\/]/g, path.sep));
  const ps1 = readTextFile(ps1Path);
  if (!ps1) return null;

  // 1) 同目录自带 node.exe 的形态（开发态）
  const localNode = path.join(baseDir, 'node.exe');
  const localJs = path.join(baseDir, 'index.js');
  if (isFile(localNode) && isFile(localJs)) {
    return { command: localNode, prefixArgs: [localJs], displayPath: binPath };
  }

  // 2) Muse Code 自更新包装：.ps1 只从同目录 .muse-version 读取活动版本，再执行
  //    muse-bin-<version>.exe。这里只静态读状态文件，不执行 PowerShell；版本必须
  //    通过启动器同款正则，避免把状态内容拼成目录外路径。
  if (ps1.includes('.muse-version') && ps1.includes('muse-bin-')) {
    const version = readTextFile(path.join(baseDir, '.muse-version'))?.trim();
    if (version && /^[0-9]+\.[0-9]+\.[0-9]+-R[0-9]+(?:\.[0-9]+)?$/.test(version)) {
      const binary = path.join(baseDir, `muse-bin-${version}.exe`);
      if (isFile(binary)) {
        const problem = checkNativeBinary(binary) ?? undefined;
        return {
          command: binary,
          prefixArgs: [],
          displayPath: binPath,
          ...(problem ? { problem } : {}),
        };
      }
    }
    return null;
  }

  // 3) versions\<版本> 形态。.ps1 里关键三行是：
  //      $nodePath = "$scriptPath\versions\$versionName\node.exe"
  //      & "$nodePath" "$scriptPath\versions\$versionName\index.js" $args
  //    分别取「赋值行」与「调用行第二个参数」当作路径模板。
  const nodeTemplate = ps1.match(/\$nodePath\s*=\s*"([^"]+)"/)?.[1];
  const scriptTemplate = ps1.match(/&\s+"\$nodePath"\s+"([^"]+)"/)?.[1];
  if (!nodeTemplate || !scriptTemplate) return null;

  // 版本目录名。
  // **不要**用 `-Path "$scriptPath\versions"` 去提 —— 那个正则很容易被 .ps1
  // 里别的 -Path 行抢先匹配（实测匹配到了 node.exe）。直接从上面已经拿到
  // 的路径模板里切第二段：`$scriptPath\versions\$versionName\node.exe`
  // → ['$scriptPath','versions','$versionName','node.exe'] → 'versions'。
  const tplParts = nodeTemplate.split(/[\\/]+/).filter(Boolean);
  const versionsIdx = tplParts.indexOf('$scriptPath') + 1;
  const versionsDirName = tplParts[versionsIdx];
  if (!versionsDirName || versionsDirName.startsWith('$')) return null;
  const versionsDir = path.join(baseDir, versionsDirName);
  if (!isDirectory(versionsDir)) return null;

  // 版本筛选正则：.ps1 里 `$name -match '^\d{4}\....$'` 那一条
  const versionRe = ps1.match(/-match\s+'([^']+)'/)?.[1];
  const pick = (name: string) => {
    if (versionRe) {
      try { if (!new RegExp(versionRe).test(name)) return false; } catch { return false; }
    }
    return versionSortKey(name) !== null;
  };

  let best: { dir: string; key: number } | null = null;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!pick(name)) continue;
    const key = versionSortKey(name)!;
    if (!best || key > best.key) best = { dir: path.join(versionsDir, name), key };
  }
  if (!best) return null;

  const jsPath = scriptTemplate
    .replace(/\$scriptPath/g, baseDir)
    .replace(/\$versionName/g, path.basename(best.dir));
  const nodePath = nodeTemplate
    .replace(/\$scriptPath/g, baseDir)
    .replace(/\$versionName/g, path.basename(best.dir));

  const absJs = path.resolve(jsPath);
  const absNode = path.resolve(nodePath);
  if (!isFile(absNode) || !isFile(absJs)) return null;

  return { command: absNode, prefixArgs: [absJs], displayPath: binPath };
}

/**
 * 读文本文件，兼容 UTF-8 BOM 与 UTF-16LE（PowerShell 的 `Out-File` 默认
 * 会写成 UTF-16LE，直接 toString('utf8') 会得到一串 `\0`）。
 */
function readTextFile(p: string): string | null {
  try {
    const buf = fs.readFileSync(p);
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le').replace(/^\uFEFF/, '');
    return buf.toString('utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析「Electron 以 node 模式跑 cli.js」型垫片。
 *
 * Trae CN 的 `bin/trae-cn.cmd` 是这种形态（2026-10-24 本机实读）：
 *
 *   @echo off
 *   setlocal
 *   set ELECTRON_RUN_AS_NODE=1
 *   "%~dp0..\Trae CN.exe" "%~dp0..\resources\app\out\cli.js" %*
 *
 * 即：把 **Electron 主程序**当 node 解释器，去跑自带的 cli.js。
 * 三种已有解析都覆盖不到它（没有 npm 的 node_modules 引用、不是 Python
 * 启动器、也不是 PowerShell 包装），不认它就会把明明装好的 Trae 判成
 * 「无法解析垫片」。
 *
 * 两个必须一起挖出来的东西：
 *   1. `ELECTRON_RUN_AS_NODE=1` —— 少了它 Electron 以 GUI 模式启动，
 *      挂一个看不见的窗口，stdout 永远不出东西（探测会假超时）。
 *   2. exe 与 js 的**顺序** —— 先出现的是主程序，后出现的是入口脚本。
 *      按「第一个 .exe + 第一个 .js」去匹配会把别处的 .js 抢先命中，
 *      所以 js 只在 exe 引用**之后**的文本里找。
 */
export function resolveElectronNodeShim(binPath: string): LaunchTarget | null {
  const ext = path.extname(binPath).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') return null;

  const content = readTextFile(binPath);
  if (!content) return null;
  if (!/ELECTRON_RUN_AS_NODE\s*=\s*1/i.test(content)) return null;

  const baseDir = path.dirname(binPath);
  const norm = content.replace(/%~dp0/gi, baseDir + path.sep);

  const exeMatch = norm.match(/"([^"]+\.exe)"/i);
  if (!exeMatch || exeMatch.index === undefined) return null;

  // js 入口只在 exe 引用之后找，且排除垫片自带的 node.exe 当主程序
  const exeRel = exeMatch[1]!;
  if (SHIM_NODE_RE.test(exeRel)) return null;
  const rest = norm.slice(exeMatch.index + exeMatch[0].length);
  const jsMatch = rest.match(/"([^"]+\.(?:c|m)?js)"/i);
  if (!jsMatch) return null;

  const exe = path.resolve(exeRel.replace(/[\\/]/g, path.sep));
  const js = path.resolve(jsMatch[1]!.replace(/[\\/]/g, path.sep));
  if (!isFile(exe) || !isFile(js)) return null;

  return {
    command: exe,
    prefixArgs: [js],
    displayPath: binPath,
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

/**
 * 判断一个启动目标是不是「Electron 应用自带的 IDE 启动器」（A119）。
 *
 * ## 为什么需要这道守卫
 *
 * Trae CN 的 `bin/trae-cn.cmd` 是 VS Code 的官方垫片，跑的是
 * `resources/app/out/cli.js` —— 那是 **IDE 的命令行入口**（即 `code` 命令），
 * 只认 version / status / tunnel / serve-web / install-extension /
 * locate-extension / open-url，**没有任何 agent 子命令**。它的参数语义是
 * 「要打开的路径」（`--help` 里写着 `Usage: trae-cn.exe [options] [paths...]`）。
 *
 * 于是 `xxx exec --json "hi"` 不报错，而是把 `exec` 当成文件夹路径
 * **拉起 IDE 窗口**：子进程变成 GUI，stdout 永不产出，界面一直转圈到
 * 8 分钟超时。用户看到的现象是「跟某个 Agent 对话会弹出它自己的应用」。
 *
 * 这类目标最坑的地方是**它能起来、也能报版本号** —— 任何只看「命令在不在、
 * `--version` 有没有输出」的探测都会判成就绪，直到真调用才暴露。
 *
 * ## 判据（两条同时命中）
 *
 *   ① 启动目标带 `ELECTRON_RUN_AS_NODE=1`（Electron 被当 node 解释器用）
 *   ② 入口脚本落在 `<任意目录>/resources/app/out/cli.js`
 *
 * 这两条合起来只有 VS Code 系（含 Trae / Cursor / Antigravity 等 fork）的
 * IDE 自带 CLI 满足。真正的 agent CLI 即使是 Electron 壳，入口也不会是
 * `resources/app/out/cli.js` 这个位置。
 *
 * ## 为什么不用「跑 `--help` 看有没有 `[paths...]`」
 *
 * 那要给**每个** Agent 多起一个子进程，而 `--help` 在个别 CLI 上可能进交互
 * 模式一直挂着（只能等超时）。这里的判据是纯静态的：零成本、零副作用，
 * 也不需要把「帮用户判断这是什么东西」这件事交给对方程序自己回答。
 */
export function isIdeLauncher(target: LaunchTarget): boolean {
  if (target.env?.ELECTRON_RUN_AS_NODE !== '1') return false;
  const entry = target.prefixArgs[0];
  if (!entry) return false;
  const norm = entry.replace(/\\/g, '/').toLowerCase();
  return /\/resources\/app\/out\/cli\.(?:c|m)?js$/.test(norm);
}

/**
 * 统一的启动目标解析：依次尝试 JS 垫片、Python 启动器、PowerShell 包装、
 * Electron-node 垫片，最后退回原样执行。
 */
export function resolveAnyLaunchTarget(binPath: string): LaunchTarget {
  const target = resolveWithShims(binPath);
  // Keep a portable Node scoped to Clab's own npm installations, including
  // child processes and Unix shebangs. Never modify the host's PATH.
  const tools = path.join(dataDirPath, 'agent-runtimes', 'acp-tools');
  if (binPath.startsWith(tools + path.sep) && path.relative(tools, binPath).split(path.sep)[2] === 'npm') {
    const os = isWindows ? 'windows' : process.platform;
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const dir = path.join(tools, 'clab-node', nodeVersion, os + '-' + arch,
      'node-v' + nodeVersion + '-' + (isWindows ? 'win' : os) + '-' + process.arch, isWindows ? '' : 'bin');
    const node = path.join(dir, isWindows ? 'node.exe' : 'node');
    if (isFile(node)) {
      if (target.prefixArgs.length && (target.command === process.execPath || /^node(\.exe)?$/i.test(path.basename(target.command)))) {
        target.command = node;
        if (target.env) delete target.env.ELECTRON_RUN_AS_NODE;
      }
      target.env = { ...target.env, PATH: dir + path.delimiter + (process.env.PATH || '') };
    }
  }
  return target;
}

function resolveWithShims(binPath: string): LaunchTarget {
  const js = resolveLaunchTarget(binPath);
  if (js.command !== binPath || (js.problem && /\.(exe|com)$/i.test(binPath))) return js;

  const py = resolvePythonLauncher(binPath);
  if (py) return py;

  const ps = resolvePowerShellShim(binPath);
  if (ps) return ps;

  const en = resolveElectronNodeShim(binPath);
  if (en) return en;

  return { command: binPath, prefixArgs: [], displayPath: binPath };
}

/** 是否是需要 shell 才能跑的垫片（即解析失败的 .cmd/.bat） */
export function isUnresolvedShim(target: LaunchTarget, binPath: string): boolean {
  return target.command === binPath && /\.(cmd|bat)$/i.test(binPath);
}

/** 命令执行结果 */
export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * 强杀一整棵子进程树。
 *
 * 为什么不能只 `child.kill()`：探测的目标常常是垫片 —— 我们 spawn 的是
 * node / powershell，真正跑 CLI 的是它的孙进程。只杀直接子进程会留下一堆
 * 挂死的 `gemini version` / `codebuddy-headless`（实测观察到过），它们继续
 * 占 CPU、占探测并发槽，而且下次探测还会再起一层。
 *
 * Windows 用 `taskkill /T` 按进程树回收；POSIX 上 spawn 已 detached
 * （自成进程组）时先对整组 SIGKILL，否则回退到只杀直接子进程。
 */
export function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (isWindows) {
    try {
      spawn('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      });
      return;
    } catch {
      /* 落到下面的单进程 kill */
    }
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* 已经退了 */
    }
  }
}

/**
 * 执行命令并捕获输出（用于版本探测等短任务）。
 * 使用 shell:false，参数以数组传递，不做任何字符串拼接。
 */
export function runCapture(
  target: LaunchTarget,
  args: string[],
  opts: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv; input?: string; signal?: AbortSignal } = {}
): Promise<ExecResult> {
  const { timeoutMs = 8000, cwd, env, input, signal } = opts;

  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let abort: (() => void) | undefined;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abort) signal?.removeEventListener('abort', abort);
      resolve({ code, stdout, stderr, timedOut });
    };

    let child: ReturnType<typeof spawn>;
    let timer: NodeJS.Timeout;

    try {
      child = spawn(target.command, [...target.prefixArgs, ...args], {
        cwd,
        // target.env 是启动目标的一部分（如 Trae 的 ELECTRON_RUN_AS_NODE=1），
        // 必须垫在 process.env 之上；显式传入的 env 优先级最高。
        env: { ...process.env, ...(target.env ?? {}), ...(env ?? {}) },
        shell: false,
        windowsHide: true,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      // spawn 对「存在但不可执行」的文件会**同步抛错**（如 Windows 上的
      // spawn UNKNOWN）。必须在这里兜住，否则一次探测就能打挂整个进程。
      resolve({
        code: null,
        stdout: '',
        stderr: String((err as Error)?.message || err),
        timedOut: false,
      });
      return;
    }

    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    timer = setTimeout(() => {
      timedOut = true;
      // 超时必须回收整棵进程树：只杀垫片进程会留下挂死的 CLI 孙进程。
      killProcessTree(child.pid);
      // taskkill 之后 close 仍可能迟迟不来（句柄被子进程继承）。
      // 探测结果绝不能被一个死掉的进程无限拖住，1.5s 后直接收口。
      const hardStop = setTimeout(() => finish(null), 1500);
      hardStop.unref?.();
    }, timeoutMs);

    child.stdout?.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr?.setEncoding('utf8').on('data', d => { stderr += d; });
    child.on('error', err => {
      stderr += String(err?.message || err);
      finish(null);
    });
    child.on('close', code => finish(code));
    abort = () => {
      killProcessTree(child.pid);
      finish(null);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

/** 看起来像报错而不是版本号的文本 */
const ERROR_LIKE_RE =
  /(enoent|eacces|eprem|not recognized|is not defined|command not found|no such file|cannot find|traceback|syntaxerror|error:)/i;

/**
 * 从版本输出里抽出干净的版本号。
 * 明确拒绝把报错文本当成版本号 —— 否则「spawn xxx ENOENT」会被
 * 当成版本显示在名册页上（实测踩过）。
 */
function extractVersion(raw: string): string | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (ERROR_LIKE_RE.test(text)) return undefined;

  // 优先匹配语义化版本
  const semver = text.match(/\d+\.\d+\.\d+(?:[-+][\w.]+)?/);
  if (semver) return semver[0];

  // 退回第一行非空内容
  const firstLine = text.split(/\r?\n/).find(l => l.trim());
  const line = firstLine?.trim();
  if (!line || line.length > 60) return undefined;
  return line;
}

/**
 * 版本探测只跑一次、只试一个参数。
 *
 * 为什么不再依次试 `--version` / `-v` / `version`：那是**探测路径上的串行**
 * 三次 8 秒（最坏 24 秒）。探测是发消息的前置步骤，一个不支持 `--version`
 * 的 CLI 能把首字硬生生拖过半分钟。现在统一 3 秒、单参数，失败就降级。
 *
 * 只有退出码为 0 才采信输出：进程起不来（ENOENT）时 code 为 null，
 * 此时 stdout/stderr 里是报错信息，绝不能当版本用。
 *
 * `timedOut` 必须如实返回：调用方要据此把状态标成「未知」，
 * 不能因为"没拿到版本号"就当它不可用或可用。
 */
export const PROBE_VERSION_TIMEOUT_MS = 3000;

// Discovery and the very first send can race (OpenCode, Gemini, ZCode).
// Share only in-flight probes with the same deadline, never cache failures.
const probingVersions = new Map<string, ReturnType<typeof readVersion>>();

export function probeVersion(
  binPath: string,
  timeoutMs = PROBE_VERSION_TIMEOUT_MS
): ReturnType<typeof readVersion> {
  const key = JSON.stringify([binPath, timeoutMs]);
  const pending = probingVersions.get(key);
  if (pending) return pending;
  const probe = readVersion(binPath, timeoutMs).finally(() => probingVersions.delete(key));
  probingVersions.set(key, probe);
  return probe;
}

async function readVersion(
  binPath: string,
  timeoutMs: number
): Promise<{ version?: string; raw?: string; timedOut?: boolean }> {
  const target = resolveAnyLaunchTarget(binPath);
  // 已知不是可执行程序就别去试了 —— 徒增一次失败和一段误导性的输出
  if (target.problem) return { raw: target.problem };

  const res = await runCapture(target, ['--version'], { timeoutMs });
  const combined = `${res.stdout}\n${res.stderr}`.trim().slice(0, 400);

  if (res.timedOut) return { raw: combined || undefined, timedOut: true };
  // 起不来（code === null）或非零退出 → 不采信
  if (res.code !== 0) return { raw: combined || undefined, timedOut: false };

  const version = extractVersion(res.stdout) || extractVersion(res.stderr);
  return { version, raw: combined || undefined, timedOut: false };
}

export { isWindows };

// ============= 后端可达性 =============

/**
 * 读取当前生效的 HTTP 代理。
 *
 * 为什么探测必须关心代理：CLI 子进程继承 process.env，会走代理出网。
 * 如果探测自己直连，就会出现「探测说通、真调用不通」的偏差
 * （实测 chatgpt.com 直连超时、走代理是 502，两条路都不通；
 * 但别的环境里完全可能只有代理这一条路通）。
 */
function proxyUrl(): URL | null {
  const raw =
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.HTTP_PROXY;
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** 经代理建立 CONNECT 隧道 */
function reachViaProxy(
  proxy: URL,
  host: string,
  port: number,
  timeoutMs: number
): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    let req: http.ClientRequest;
    try {
      req = http.request({
        host: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: 'CONNECT',
        path: `${host}:${port}`,
        headers: { Host: `${host}:${port}` },
        timeout: timeoutMs,
      });
    } catch {
      done(false);
      return;
    }

    req.on('connect', (res, socket) => {
      socket.destroy();
      done(res.statusCode === 200);
    });
    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.end();
  });
}

/** 直连（TCP 握手即可判定可达） */
function reachDirect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

/** 判断单个主机是否可达（与 CLI 子进程走同一条链路） */
export function checkHostReachable(host: string, timeoutMs = 2500): Promise<boolean> {
  const [name, portRaw] = host.split(':');
  const port = Number(portRaw) || 443;
  const proxy = proxyUrl();
  return proxy
    ? reachViaProxy(proxy, name!, port, timeoutMs)
    : reachDirect(name!, port, timeoutMs);
}

/**
 * 判断这批后端主机是否**全部**不可达。
 *
 * @returns 全部不可达时返回这些主机名；否则返回 null。
 *
 * 取「全部不可达」而不是「任一不可达」：只要有一条路通，就说明网络层
 * 没有被整体切断，不该替 Agent 下「用不了」的结论 —— 宁可漏报，不可误报。
 */
export async function allHostsUnreachable(
  hosts: string[],
  timeoutMs = 2500
): Promise<string[] | null> {
  if (hosts.length === 0) return null;
  const results = await Promise.all(
    hosts.map(async h => ({ host: h, ok: await checkHostReachable(h, timeoutMs) }))
  );
  return results.every(r => !r.ok) ? results.map(r => r.host) : null;
}
