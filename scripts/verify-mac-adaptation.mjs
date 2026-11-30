/**
 * macOS 适配闸门（行为优先，跑在 mac CI / 本机）。
 *
 * 三条纪律（DEVELOPMENT.md 第七节）：
 * 1. 否定式必须配肯定式 —— 「没有 taskkill」要配「POSIX 进程组确实杀得掉」；
 * 2. 正则别跑在整块文本上；
 * 3. 修完要做反向探针 —— 把实现退回坏版本，这些断言必须变红。
 *
 * 覆盖：
 *  a) node-pty darwin-arm64 预编译件能在 Electron 运行时里真正加载并跑出
 *     bash 的输出（不是「文件存在」这种静态断言）；
 *  b) detached 进程组 + SIGTERM→SIGKILL 升级能结束整棵进程树；
 *  c) updater / harness / preload / TitleBar 的平台分支存在且成对（肯定 + 否定）。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const ok = (cond, label, detail = '') => {
  console.log(`${cond ? '✓' : '✗'} ${label}${detail ? `（${detail}）` : ''}`);
  if (!cond) failures.push(label);
};

if (process.platform !== 'darwin') {
  console.log('— verify:mac-adaptation 只在 darwin 上运行，当前平台跳过');
  process.exit(0);
}

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000, ...opts });
}

/** a) PTY：用 Electron 的运行时（ELECTRON_RUN_AS_NODE）真正加载 node-pty 并跑 bash */
{
  // Electron 44 materializes dist on first require; fresh npm ci alone has no binary.
  let electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  let electronError = '';
  try {
    electronBin = createRequire(import.meta.url)('electron');
  } catch (error) {
    electronError = error instanceof Error ? error.message : String(error);
  }
  ok(fs.existsSync(electronBin), 'Electron.app 可执行文件存在（PTY 探针的宿主运行时）', electronError || electronBin);
  if (fs.existsSync(electronBin)) {
    const probe = path.join(ROOT, '.tmp', 'mac-pty-probe.cjs');
    fs.mkdirSync(path.dirname(probe), { recursive: true });
    // 与 build-electron.mjs 同口径：npm tarball 解出来的 spawn-helper 没有执行位，
    // dev 链路的 posix_spawnp 会 EACCES。打包态的模式由 verify:mac-package 核对。
    try {
      fs.chmodSync(path.join(ROOT, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'), 0o755);
    } catch {
      /* 预编译件缺失时留给下面的探针报 */
    }
    fs.writeFileSync(probe, `
const pty = require(${JSON.stringify(path.join(ROOT, 'node_modules', 'node-pty'))});
const proc = pty.spawn('/bin/bash', [], { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: { ...process.env, TERM: 'xterm-256color' } });
let out = '';
const timer = setTimeout(() => { console.error('PTY 超时'); process.exit(2); }, 10000);
proc.onData(d => { out += d; if (out.includes('CLAB_PTY_OK_42')) { clearTimeout(timer); proc.kill(); console.log('PTY OK'); process.exit(0); } });
proc.write('printf CLAB_PTY_OK_%s\\\\n $((6*7))\\r');
proc.onExit(() => { clearTimeout(timer); console.error('PTY 提前退出: ' + JSON.stringify(out)); process.exit(3); });
`, 'utf8');
    const r = run(electronBin, [probe], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    ok(r.status === 0, '打包前探针：node-pty 在 Electron 运行时里加载并跑出 bash 输出（CLAB_PTY_OK_42）', (r.stdout || r.stderr || '').trim());
  }
}

/** b) 进程组：detached 父进程 + 孙进程，SIGTERM→SIGKILL 升级后整组消失 */
{
  const child = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    // 孙进程：sleep 120 —— 只杀父进程它必残留
    spawn('sleep', ['120'], { stdio: 'ignore' });
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: 'ignore' });
  const pid = child.pid;
  ok(!!pid, '进程组探针：detached 子进程已启动', String(pid));
  if (pid) {
    const groupProcs = () => run('/bin/ps', ['-o', 'pid=,stat=', '-g', String(pid)]).stdout.trim().split('\n').filter(Boolean)
      // 僵尸进程不再执行任何代码，不算「活着」：detached 且未挂 listener 的
      // 父进程死后会短暂以 Z 态挂在 ps 里，把它算活会让探针恒红。
      .filter(line => !(line.trim().split(/\s+/)[1] ?? '').startsWith('Z'));
    const groupAlive = () => groupProcs().length > 0;
    // 等孙进程起来：父进程从第 0 毫秒就在组里，只数到 1 个就开始杀
    // 会抢在孙进程 spawn 之前 —— 那测的就不是「整棵树」了。
    const t0 = Date.now();
    while (Date.now() - t0 < 5000 && groupProcs().length < 2) {
      spawnSync('sleep', ['0.1']);
    }
    ok(groupProcs().length >= 2, '进程组探针：父 + 孙进程在同一进程组（正向锚点，后面杀不干净会红）', groupProcs().join(','));
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      /* 可能已退出 */
    }
    // SIGKILL 升级不依赖 unref 定时器：直接在轮询循环里按墙钟补刀，
    // 保证「TERM 宽限后必升级」这件事与事件循环调度无关。
    const deadline = Date.now() + 5000;
    const escalateAt = Date.now() + 700;
    let escalated = false;
    let gone = false;
    while (Date.now() < deadline) {
      if (!groupAlive()) {
        gone = true;
        break;
      }
      if (!escalated && Date.now() >= escalateAt) {
        escalated = true;
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* 已经退了 */
        }
      }
      spawnSync('sleep', ['0.1']);
    }
    ok(gone, '进程组探针：SIGTERM→SIGKILL 升级后整组（含孙进程）全部退出');
  }
}

/** c) 平台分支成对存在：每一条否定式都配一条肯定式 */
{
  const updater = read('electron/updater/index.ts');
  ok(/supported:\s*app\.isPackaged\s*&&\s*process\.platform\s*===\s*'win32'/.test(updater), 'updater：support 条件 = 打包态 AND win32（macOS 判不支持）');
  ok(/if \(!this\.state\.supported\) return;/.test(updater) && /check\(\)/.test(updater), 'updater：start() 在不支持平台直接返回，且 check 仍存在（配对肯定式）');

  const harness = read('electron/harness-manager.ts');
  ok(harness.includes("detached: process.platform !== 'win32'"), 'harness：POSIX 上 detached 拉起（进程组前提）');
  ok(harness.includes('process.kill(-pid, signal)') && harness.includes("killGroup('SIGTERM')") && harness.includes("killGroup('SIGKILL')"), 'harness：POSIX 组信号 SIGTERM→SIGKILL 升级（配对肯定式）');
  ok(/process\.platform === 'win32'/.test(harness) && harness.includes("'taskkill'"), 'harness：Windows 仍走 taskkill /T /F（否定式配对的另一面）');

  const preload = read('electron/preload.cjs');
  ok(preload.includes('platform: process.platform'), 'preload：同步暴露 platform（首帧布局不闪跳）');

  const titlebar = read('src/components/TitleBar.tsx');
  ok(titlebar.includes("const isDarwin = clab?.platform === 'darwin'"), 'TitleBar：按平台判定');
  ok(titlebar.includes('{!isDarwin && (') && titlebar.includes('data-caption-group'), 'TitleBar：darwin 不渲染自绘窗口三键（原生红绿灯），非 darwin 仍渲染（配对肯定式）');

  const css = read('src/index.css');
  ok(css.includes("[data-titlebar][data-platform='darwin']") && css.includes('--tc-titlebar-mac-inset'), 'CSS：darwin 标题栏左侧让位红绿灯（配对肯定式）');

  const main = read('electron/main.ts');
  ok(/app\.on\('activate'[\s\S]*?showMainWindow\(\)/.test(main), 'main：Dock activate 走 showMainWindow（恢复隐藏窗口而不只是重建）');
  ok(/app\.on\('second-instance', \(\) => \{\s*showMainWindow\(\);/.test(main),
    'main：第二个实例在无窗口时也经 showMainWindow 重建');
  ok((main.match(/titleBarStyle: 'hiddenInset' as const/g) ?? []).length >= 2,
    'main：主窗口与会话窗口都使用 hiddenInset（macOS 不出现双标题栏）');
  ok((main.match(/watchSystemTheme\(\);/g) ?? []).length === 1,
    'main：原生主题监听只注册一次（Dock 重建窗口不累积监听器）');
  ok(main.includes("tray-iconTemplate.png") && main.includes('image.setTemplateImage(true)'), 'main：darwin 托盘用模板 PNG + setTemplateImage（配对肯定式：非 darwin 仍走 tray-icon.ico）');
  ok(exists('build/tray-iconTemplate.png') && exists('build/tray-iconTemplate@2x.png'), '托盘模板 PNG 已生成（1x/2x，make-icons 产物）');

  const bootstrap = read('electron/bootstrap.cjs');
  ok(bootstrap.includes("process.platform === 'darwin'") && bootstrap.includes("'/opt/homebrew/bin'") &&
    bootstrap.includes("path.join(home, '.npm-global', 'bin')") && bootstrap.includes('process.env.PATH ='),
    'bootstrap：harness / 终端 / CLI 继承补全后的 macOS PATH');

  const terminalSource = read('electron/terminal.ts');
  ok(terminalSource.split("process.platform === 'win32' ? { PROMPT: '$S' } : {}").length - 1 === 2,
    '终端：cmd 的 PROMPT=$S  workaround 不注入 zsh/bash');

  const actions = read('src/components/ConversationActions.tsx');
  ok(actions.includes('/^Key[A-Z]$/.test(event.code)') && actions.includes("event.code.slice(3).toLowerCase()"),
    '会话快捷键：macOS Option 变换字符时按物理 KeyR/KeyP 判定');
  ok(actions.includes("'⌘⌥R'") && actions.includes("'⌘⇧A'"), '会话菜单：macOS 显示原生快捷键符号');
}

/** d) shell 选择：尊重 $SHELL，缺失时 macOS 使用系统默认 zsh */
{
  const source = `
    import { pickShell } from './electron/terminal.ts';
    const selected = pickShell('/bin/fish');
    const fallback = pickShell('');
    if (selected.command !== '/bin/fish' || fallback.command !== '/bin/zsh') {
      throw new Error(JSON.stringify({ selected, fallback }));
    }
    console.log(selected.command + ',' + fallback.command);
  `;
  const result = run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { cwd: ROOT });
  ok(result.status === 0, '终端：尊重 $SHELL，缺省时回退 /bin/zsh', (result.stdout || result.stderr || '').trim());
}

if (failures.length) {
  console.error(`\n✗ verify:mac-adaptation 失败 ${failures.length} 项`);
  process.exit(1);
}
console.log('\n✓ verify:mac-adaptation 全部通过');
