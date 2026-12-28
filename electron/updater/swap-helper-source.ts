/**
 * 退出时替换 app.asar 与可选 app.asar.unpacked 的独立脚本。
 *
 * ## 为什么把它写成字符串，而不是仓库里的 .cjs
 *
 * 脚本要被 `spawn(process.execPath, [helper, job])` 执行。打包后
 * `electron/**` 全在 `app.asar` 里，而 Node 无法直接执行 asar 内的脚本；
 * 但把它先写到暂存目录（系统 temp）就能执行。写成源码字符串是为了
 * 保证「写出去的字节」与仓库里的逻辑是同一份，不用额外配置打包复制。
 *
 * ## 它为什么存在
 *
 * Windows 上应用运行期间 `resources/app.asar` 可能仍被打开，退出前直接
 * rename 会撞 sharing violation。所以主进程只负责把「换、试、回滚」的
 * 活交给这个分离进程：它等父进程真正退出后再动文件，然后启动新版本，
 * 45 秒内等不到健康文件就恢复 `.bak` 并重新启动旧版本。
 *
 * 脚本只用 Node 内置模块，不 require 任何业务代码。
 */
export const SWAP_HELPER_SOURCE = String.raw`'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

/* ══════════ 关掉 Electron 的 asar 感知 ══════════
 *
 * 真机 1.0.9 → 1.0.10 的失败根因：本 helper 由 Clab.exe +
 * ELECTRON_RUN_AS_NODE 启动，Electron 仍然把 asar 支持注入了 Node 的 fs。
 * 只要对 resources/app.asar 做一次 exists/stat（哪怕只是「旧包还在吗」），
 * asar 层就会真的打开归档并长期持有句柄 —— 于是 helper 自己锁住了它马上
 * 要 rename 的文件，EBUSY 一直到预算耗尽，Restart Manager 报的「持有者」
 * 就是 helper 自己的 pid。
 *
 * 实测：不设该开关时，RUN_AS_NODE 进程 stat 一次 app.asar 就会出现在
 * Restart Manager 持有者列表里；设了之后不会。必须放在任何 fs 调用之前。
 */
if (typeof process !== 'undefined') process.noAsar = true;

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

/* ══════════ 可注入的单调时钟 ══════════
 *
 * 时长**只**用单调时钟算（performance.now / hrtime），绝不用 Date.now：
 * 用户机器可能被 NTP 回拨，墙钟一倒退，重试预算就会被算成负数、文案里的
 * 「已等待」也会变成谎话。墙钟只保留给 ISO 时间戳（取证时看先后顺序）。
 *
 * 闸门用 globalThis.__CLAB_SWAP_HOOKS__ 注入假时钟、假 sleep、假 rename，
 * 走的是下面同一段逻辑 —— 生产路径不设置这个全局，拿到的就是真实实现。
 */
const hooks = (globalThis.__CLAB_SWAP_HOOKS__ && typeof globalThis.__CLAB_SWAP_HOOKS__ === 'object')
  ? globalThis.__CLAB_SWAP_HOOKS__
  : {};
const monoNow = typeof hooks.now === 'function'
  ? hooks.now
  : () => {
      if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
      return Number(process.hrtime.bigint()) / 1e6;
    };
const sleep = typeof hooks.sleep === 'function'
  ? hooks.sleep
  : ms => new Promise(resolve => setTimeout(resolve, ms));
const renameFile = typeof hooks.rename === 'function' ? hooks.rename : (from, to) => fs.renameSync(from, to);
const killPid = typeof hooks.kill === 'function' ? hooks.kill : pid => process.kill(pid);
// 持有者查询默认走 Restart Manager；闸门注入假函数，避免每次失败都拉起 PowerShell
const listHoldersFn = typeof hooks.holders === 'function' ? hooks.holders : target => listHolders(target);
// 安装目录进程枚举默认走 PowerShell；闸门注入假快照，可精确控制「谁在、何时启动」
const listProcessesFn = typeof hooks.processes === 'function' ? hooks.processes : () => listInstallDirProcesses();

const HELPER_T0 = monoNow();
const MAX_MARKER_CHARS = 65536;
const MAX_SAMPLES = 50;
const round1 = n => Math.round(n * 10) / 10;
const sec = ms => round1(ms / 1000).toFixed(1);
/** 预算整秒时不带小数（「预算 60 秒」），非整秒才保留一位 */
const budgetSec = ms => (ms % 1000 === 0 ? String(ms / 1000) : sec(ms));

/** trace 常驻内存；每次落盘都取一份快照，避免把半截状态写出去 */
const traceData = {
  jobAt: typeof job.jobAt === 'string' ? job.jobAt : null,
  precheckMs: Number.isFinite(Number(job.precheckMs)) ? Number(job.precheckMs) : null,
  helperStartedAt: new Date().toISOString(),
  parentWait: null,
  processWait: null,
  lockWait: null,
  // 一次交换可能有两次抢锁（备份旧包 / 放入新包）：最后一次放 lockWait（带采样），
  // 历史只留摘要，避免 marker 被样本撑大
  lockWaitHistory: [],
  // 1.0.10 漏判：helper 自身成了持有者（asar fs 打开了目标文件）
  selfHold: false,
  holdersAtGuard: null,
  holderRecheck: [],
  events: [],
  totalMs: null,
};

function snapshotTrace() {
  return { ...traceData, totalMs: round1(monoNow() - HELPER_T0) };
}

// 安装目录（= Clab.exe 所在目录）。只按**路径**认「我们自己的进程」，
// 绝不按进程名全局杀 —— 用户机器上可能还开着别的 Electron 应用。
const INSTALL_DIR = typeof job.installDir === 'string' ? job.installDir : '';
const JOB_STARTED_AT = Number.isFinite(Date.parse(job.startedAt || '')) ? Date.parse(job.startedAt) : 0;
const LOCK_TIMEOUT_MS = Number(job.lockTimeoutMs) > 0 ? Number(job.lockTimeoutMs) : 60000;
const PROCESS_WAIT_MS = Number.isFinite(Number(job.processWaitMs)) && job.processWaitMs !== null && job.processWaitMs !== undefined
  ? Math.max(0, Number(job.processWaitMs))
  : 20000;

function rm(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

/** 普通文件存在性判断（不用 asar 感知的 existsSync；noAsar 已设，stat 不会打开归档） */
function fileExists(target) {
  try { return fs.statSync(target).isFile(); } catch { return false; }
}

function holdersOf(target) {
  try {
    const rows = listHoldersFn(target);
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

function writeMarker(patch) {
  try {
    const prev = fs.existsSync(job.markerPath)
      ? JSON.parse(fs.readFileSync(job.markerPath, 'utf8'))
      : {};
    const next = { ...prev, ...patch, build: job.build, nonce: job.nonce, at: new Date().toISOString() };
    let text = JSON.stringify(next, null, 2);
    /* 超大时**截断**而不是写坏：先砍 events / 采样，再退化成摘要。
       用户机器上的 state 是事后取证的唯一凭据，绝不能因为 trace 太大而
       写出半截 JSON（下次启动会读不出来）。 */
    if (text.length > MAX_MARKER_CHARS && next.trace) {
      const lock = next.trace.lockWait;
      next.trace = {
        ...next.trace,
        events: Array.isArray(next.trace.events) ? next.trace.events.slice(-5) : [],
        lockWait: lock
          ? { ...lock, samples: Array.isArray(lock.samples) ? lock.samples.slice(0, 12) : [] }
          : null,
        truncated: true,
      };
      text = JSON.stringify(next, null, 2);
    }
    if (text.length > MAX_MARKER_CHARS) {
      next.trace = { truncated: true, jobAt: next.trace && next.trace.jobAt, totalMs: next.trace && next.trace.totalMs };
      text = JSON.stringify(next, null, 2);
    }
    fs.writeFileSync(job.markerPath, text);
  } catch { /* marker 写不进去不该拖垮交换流程 */ }
}

async function waitParentExit(pid, timeoutMs) {
  const started = monoNow();
  while (monoNow() - started < timeoutMs) {
    try {
      killPid(pid);
    } catch (err) {
      // 只有 ESRCH（进程真的没了）才算退出。EPERM 表示进程还在、只是没权限
      // 发信号 —— 1.0.7 把任何异常都当「已退出」，如果旧进程以管理员身份
      // 运行，helper 会在它还没退干净时就开始 rename，撞 EBUSY 白等 20 秒。
      if (err && err.code === 'ESRCH') {
        const elapsedMs = round1(monoNow() - started);
        traceData.parentWait = { stage: '等进程退出', elapsedMs, budgetMs: timeoutMs, exited: true };
        return { exited: true, elapsedMs };
      }
    }
    await sleep(300);
  }
  const elapsedMs = round1(monoNow() - started);
  traceData.parentWait = { stage: '等进程退出', elapsedMs, budgetMs: timeoutMs, exited: false };
  return { exited: false, elapsedMs };
}

/** 采样压缩：首 10 + 每 10 条一条 + 末 10，最多 50 条。
 *  先保首末再保中间 —— 末 10 条是「失败前最后发生了什么」，不能被截掉。 */
function sampleSamples(all) {
  if (all.length <= MAX_SAMPLES) return all.slice();
  const idx = new Set();
  for (let i = 0; i < 10 && i < all.length; i += 1) idx.add(i);
  for (let i = Math.max(0, all.length - 10); i < all.length; i += 1) idx.add(i);
  for (let i = 9; i < all.length && idx.size < MAX_SAMPLES; i += 10) idx.add(i);
  let out = [...idx].sort((a, b) => a - b).map(i => all[i]);
  if (out.length > MAX_SAMPLES) out = [...out.slice(0, 10), ...out.slice(out.length - 10)];
  return out;
}

/* ══════════ 安装目录残留进程：先等、再定向结束 ══════════
 *
 * 真机 1.0.7 → 1.0.8 的失败现场：父进程已退出、20 秒预算耗尽仍在 EBUSY，
 * 说明持有 app.asar 的不是「刚退出的主进程」。Restart Manager 实测表明
 * 渲染 / GPU / 工具子进程并不持有 app.asar（只有主进程持有），所以真正要
 * 防的是**安装目录里残留的 Clab 主进程**（例如上一次崩溃留下的实例、
 * 或用户又点开的第二个窗口）。
 *
 * 口径：只认映像路径位于 job.installDir 下的进程。等待结束后是否终止，
 * 按「有没有持有目标文件」判定，不再按启动时间：更新开始后才启动的实例
 * 一样会把 app.asar 锁死（1.0.10 真机就是这种情况，却因为「启动晚于
 * job.startedAt」被 keep 放过）。不持有目标文件的进程即使启动晚也只记录、
 * 不杀；更新前就存在的残留仍然按启动时间结束。绝不按进程名全局 taskkill。
 */
function trace(msg) {
  try {
    traceData.events.push({ t: new Date().toISOString(), msg: msg });
    if (traceData.events.length > 20) traceData.events.shift();
    writeMarker({ trace: snapshotTrace() });
  } catch { /* 取证信息写不进去不该影响交换 */ }
}

const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

function runPs(script, extraEnv, timeoutMs) {
  try {
    const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs || 15000,
      env: { ...process.env, ...(extraEnv || {}) },
    });
    if (r.error || r.status !== 0) return null;
    return String(r.stdout || '');
  } catch {
    return null;
  }
}

function labelOf(p) {
  return (p.name || '进程') + '(' + p.pid + ')';
}

/** 安装目录下的进程快照；枚举不可用时返回 null（调用方退回「只靠重试」） */
function listInstallDirProcesses() {
  if (!INSTALL_DIR) return null;
  const ps =
    '$dir = $env:CLAB_SWAP_DIR; ' +
    'Get-CimInstance Win32_Process | ' +
    'Where-Object { $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dir.ToLower()) } | ' +
    "ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, $_.Name, $_.CreationDate.ToString('o') }";
  const out = runPs(ps, { CLAB_SWAP_DIR: INSTALL_DIR }, 15000);
  if (out === null) return null;
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const i1 = t.indexOf('|');
    const i2 = t.indexOf('|', i1 + 1);
    if (i1 < 0 || i2 < 0) continue;
    const pid = Number(t.slice(0, i1));
    if (!Number.isFinite(pid)) continue;
    rows.push({ pid: pid, name: t.slice(i1 + 1, i2), started: t.slice(i2 + 1) });
  }
  return rows;
}

function isLeftover(p) {
  if (!JOB_STARTED_AT) return false; // 没有起点时间就不敢杀，只提示
  const t = Date.parse(p.started);
  if (!Number.isFinite(t)) return false;
  return t <= JOB_STARTED_AT;
}

function killTargets(list) {
  const killed = [];
  for (const p of list) {
    try {
      // 走可注入的 killPid：闸门据此模拟「定向结束」，生产路径就是 process.kill
      killPid(p.pid);
      killed.push(p);
    } catch { /* 已经退出 */ }
  }
  return killed;
}

/**
 * 重试期间再查一次「谁真正持有目标文件」，并定向结束**持有者**。
 *
 * 1.0.10 的漏洞：guardInstallDir 只在交接开始时看过一次进程列表，而且
 * 「更新开始后才启动」的实例被判定为 keep（只记录不杀）。如果用户在等待
 * 期间又打开了应用，它会立刻持有 app.asar，60 秒预算必然耗尽。
 * 这里按「是否持有目标文件」而不是按启动时间决定要不要结束，但**仍然只**
 * 处理映像路径位于 installDir 之下的进程，绝不按进程名全局杀。
 */
function reclaimTargetHolders(reason) {
  const snapshot = listProcessesFn();
  const holders = holdersOf(job.targetAsar);
  const holderPids = holders ? holders.map(h => h.pid) : null;
  const selfInHolders = !!(holders && holders.some(h => h.pid === process.pid));
  if (selfInHolders) traceData.selfHold = true;
  const others = snapshot ? snapshot.filter(p => p.pid !== process.pid) : [];
  const targets = holderPids ? others.filter(p => holderPids.indexOf(p.pid) >= 0) : [];
  const killed = killTargets(targets);
  const rec = {
    atMs: round1(monoNow() - HELPER_T0),
    reason: reason || null,
    holders: holderPids,
    killed: killed.map(p => p.pid),
    selfInHolders: selfInHolders,
    enum: snapshot ? 'ok' : 'unavailable',
  };
  traceData.holderRecheck.push(rec);
  if (traceData.holderRecheck.length > 4) traceData.holderRecheck.shift();
  return { holders: holderPids, killed: killed, selfInHolders: selfInHolders };
}

async function guardInstallDir(timeoutMs) {
  const startedAt = new Date().toISOString();
  const startedMono = monoNow();
  const finish = patch => {
    traceData.processWait = {
      stage: '等进程退出',
      startedAt,
      endedAt: new Date().toISOString(),
      elapsedMs: round1(monoNow() - startedMono),
      budgetMs: timeoutMs,
      pids: [],
      killed: [],
      leftover: [],
      ...patch,
    };
  };
  if (!INSTALL_DIR) {
    finish({ skipped: 'no-install-dir' });
    trace('未提供安装目录，跳过残留进程检查');
    return;
  }
  let snapshot = listProcessesFn();
  if (snapshot === null) {
    finish({ skipped: 'enum-unavailable' });
    trace('进程枚举不可用（PowerShell 调用失败），只靠 rename 重试');
    return;
  }
  let others = snapshot.filter(p => p.pid !== process.pid);
  if (!others.length) {
    // 「安装目录里没有别的进程」并不等于「没有持有者」：1.0.10 真机上
    // 持有者恰恰是 helper 自己（asar fs 打开了目标文件），pid 被这里排除，
    // 于是 60 秒后 RM 报的是自己的 pid。必须显式记下来，不能静默通过。
    const holders = holdersOf(job.targetAsar);
    traceData.holdersAtGuard = holders;
    const selfHold = !!(holders && holders.some(h => h.pid === process.pid));
    if (selfHold) {
      traceData.selfHold = true;
      trace('安装目录内没有其他进程，但 Restart Manager 显示持有者是交接进程自身（asar 被本进程打开）');
    } else if (holders && holders.length) {
      trace(
        '安装目录内没有其他进程，但 Restart Manager 列出持有者：' +
          holders.map(h => (h.app || '未知进程') + '(' + h.pid + ')').join('、') +
          '（映像路径不在安装目录或枚举取不到路径）'
      );
    } else {
      trace('安装目录内没有其他进程');
    }
    finish({ pids: [], holders: holders ? holders.map(h => h.pid) : null, selfHold: selfHold });
    return;
  }
  finish({ pids: others.map(p => p.pid) });
  trace('安装目录内仍有 ' + others.length + ' 个进程：' + others.map(labelOf).join('、'));
  const deadline = startedMono + timeoutMs;
  while (others.length > 0 && monoNow() < deadline) {
    await sleep(1000);
    snapshot = listProcessesFn();
    if (snapshot === null) {
      finish({ pids: others.map(p => p.pid), skipped: 'enum-lost' });
      trace('等待中进程枚举失效，转入 rename 重试');
      return;
    }
    others = snapshot.filter(p => p.pid !== process.pid);
  }
  if (!others.length) {
    finish({ pids: [] });
    trace('残留进程已自行退出');
    return;
  }
  // 结束判据从「按启动时间」改成「按是否持有目标文件」：
  //   - 持有 app.asar 的进程，不管在更新开始前还是开始后才启动，都必须结束
  //     （用户中途又点开的实例同样会把文件锁死）；
  //   - 不持有的进程（更新后启动、只开了别的窗口）只记录、不杀。
  const holders = holdersOf(job.targetAsar);
  traceData.holdersAtGuard = holders;
  const holderPids = new Set((holders || []).map(h => h.pid));
  const selfHold = !!(holders && holders.some(h => h.pid === process.pid));
  if (selfHold) traceData.selfHold = true;
  const leftovers = others.filter(p => isLeftover(p) || holderPids.has(p.pid));
  const keep = others.filter(p => !isLeftover(p) && !holderPids.has(p.pid));
  if (keep.length) {
    trace('以下进程在更新开始后才启动、且未持有目标文件，不终止：' + keep.map(labelOf).join('、'));
  }
  if (selfHold) {
    trace('Restart Manager 显示交接进程自身持有目标文件，无法由本进程结束');
  }
  if (!leftovers.length) {
    finish({
      pids: others.map(p => p.pid),
      killed: [],
      leftover: [],
      kept: keep.map(p => p.pid),
      holders: holders ? holders.map(h => h.pid) : null,
      selfHold: selfHold,
    });
    return;
  }
  const killed = killTargets(leftovers);
  finish({
    pids: others.map(p => p.pid),
    killed: killed.map(p => p.pid),
    leftover: leftovers.map(p => p.pid),
    kept: keep.map(p => p.pid),
    holders: holders ? holders.map(h => h.pid) : null,
    selfHold: selfHold,
  });
  trace(
    '等待 ' + Math.round(timeoutMs / 1000) + ' 秒后定向结束持有/残留进程：' +
      (killed.length ? killed.map(labelOf).join('、') : '无（均已自行退出）')
  );
  await sleep(600);
}

/**
 * 失败时用 Restart Manager 列出**真正持有** app.asar 的进程。
 * 只用于写清失败原因（界面照着名字提示用户关哪个窗口），不做任何终止。
 */
function listHolders(target) {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$src = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class RmQ {',
    '  [StructLayout(LayoutKind.Sequential)] public struct FT { public uint lo; public uint hi; }',
    '  [StructLayout(LayoutKind.Sequential)] public struct RM_UNIQUE_PROCESS { public int pid; public FT start; }',
    '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct RM_PROCESS_INFO {',
    '    public RM_UNIQUE_PROCESS Process;',
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string AppName;',
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string ServiceName;',
    '    public int AppType; public uint AppStatus; public uint TSSessionId; public bool Restartable;',
    '  }',
    '  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint h, int flags, string key);',
    '  [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint h);',
    '  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nSvc, string[] svc);',
    '  [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint h, out uint needed, ref uint count, [In,Out] RM_PROCESS_INFO[] info, out uint reasons);',
    '}',
    "'@",
    'Add-Type -TypeDefinition $src | Out-Null',
    '$h = [uint32]0',
    '$k = [guid]::NewGuid().ToString()',
    'if ([RmQ]::RmStartSession([ref]$h, 0, $k) -ne 0) { Write-Output "RM_UNAVAILABLE"; exit 0 }',
    'try {',
    '  if ([RmQ]::RmRegisterResources($h, 1, @($env:CLAB_SWAP_TARGET), 0, $null, 0, $null) -ne 0) { Write-Output "RM_UNAVAILABLE"; exit 0 }',
    '  $need = [uint32]0; $cnt = [uint32]0; $why = [uint32]0',
    '  [RmQ]::RmGetList($h, [ref]$need, [ref]$cnt, $null, [ref]$why) | Out-Null',
    '  if ($need -gt 0) {',
    '    $cnt = $need',
    "    $arr = New-Object 'RmQ+RM_PROCESS_INFO[]' ([int]$need)",
    '    [RmQ]::RmGetList($h, [ref]$need, [ref]$cnt, $arr, [ref]$why) | Out-Null',
    '    for ($i = 0; $i -lt $cnt; $i++) {',
    '      $nm = $arr[$i].AppName',
    "      if (-not $nm) { $nm = $arr[$i].ServiceName }",
    "      if (-not $nm) { $nm = '未知进程' }",
    "      '{0}|{1}' -f $arr[$i].Process.pid, $nm",
    '    }',
    '  }',
    '} catch { Write-Output "RM_UNAVAILABLE" } finally { [RmQ]::RmEndSession($h) | Out-Null }',
  ].join('\n');
  const out = runPs(ps, { CLAB_SWAP_TARGET: target }, 20000);
  if (out === null || out.indexOf('RM_UNAVAILABLE') >= 0) return null;
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.indexOf('|') < 0) continue;
    const i = t.indexOf('|');
    const pid = Number(t.slice(0, i));
    if (!Number.isFinite(pid)) continue;
    rows.push({ pid: pid, app: t.slice(i + 1).trim() });
  }
  return rows;
}

// Windows 上 rename 需要 DELETE 权限；只要还有进程持有 app.asar 且没开
// FILE_SHARE_DELETE，就会立刻 EBUSY。Restart Manager 实测表明：渲染 / GPU /
// 工具子进程**不**持有 app.asar，真正持有的只有 Clab 主进程 —— 所以
// 1.0.7 「一退就换」撞的其实是还没退干净的主进程或另一个残留实例。
// 这里对有界重试之外，前置 guardInstallDir 先把安装目录里的残留进程等走 / 结束掉。
async function renameWithRetry(from, to, timeoutMs, label) {
  const started = monoNow();
  const startedAt = new Date().toISOString();
  const failures = [];
  let attempts = 0;
  let lastAt = started;
  let lastDtMs = 0;
  const finish = (ok, code) => {
    const elapsedMs = round1(monoNow() - started);
    traceData.lockWait = {
      stage: '抢锁',
      label: label || null,
      startedAt,
      endedAt: new Date().toISOString(),
      elapsedMs,
      budgetMs: timeoutMs,
      attempts,
      lastDtMs,
      samples: sampleSamples(failures),
      code: code || null,
      ok,
    };
    traceData.lockWaitHistory.push({
      label: label || null,
      elapsedMs,
      attempts,
      lastDtMs,
      sampleCount: traceData.lockWait.samples.length,
      code: code || null,
      ok,
    });
    if (traceData.lockWaitHistory.length > 4) traceData.lockWaitHistory.shift();
    return elapsedMs;
  };
  while (true) {
    if (attempts > 0) lastDtMs = round1(monoNow() - lastAt);
    lastAt = monoNow();
    attempts += 1;
    try {
      renameFile(from, to);
      finish(true, null);
      return;
    } catch (err) {
      const code = err && err.code;
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw err;
      failures.push({ attempt: attempts, dtMs: attempts === 1 ? 0 : lastDtMs, code });
      const elapsedMs = monoNow() - started;
      if (elapsedMs >= timeoutMs) {
        finish(false, code);
        // 文案：前半是**实测经过**，后半是**预算**，两者分开写。
        const e = new Error(
          '抢锁失败：app.asar 仍被占用（' + code + '），已等待 ' +
            sec(elapsedMs) + ' 秒（预算 ' + budgetSec(timeoutMs) + ' 秒）'
        );
        e.code = code;
        e.stage = '抢锁';
        e.elapsedMs = round1(elapsedMs);
        throw e;
      }
      // 两次抽查：中途又启动的实例同样会锁文件，按「是否持有」定向结束
      if (attempts === 30 || attempts === 120) {
        const r = reclaimTargetHolders('retry=' + attempts);
        if (r.killed.length) {
          trace('第 ' + attempts + ' 次重试前定向结束持有 app.asar 的进程：' + r.killed.map(labelOf).join('、'));
        } else if (r.selfInHolders) {
          trace('第 ' + attempts + ' 次重试时持有者仍包含交接进程自身');
        } else if (!r.holders) {
          trace('第 ' + attempts + ' 次重试时 Restart Manager 不可用，继续等待');
        }
      }
      await sleep(250);
    }
  }
}

function launchApp() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(job.appExe, [], { detached: true, stdio: 'ignore', env });
  child.unref();
  return child;
}

function cleanup() {
  rm(job.helperPath);
  rm(job.jobPath);
}

// Only these siblings of the installed ASAR can be swapped. Never overlay a
// live tree: starting from an empty directory also removes obsolete files.
const tmp = job.targetAsar + '.new';
const files = job.targetAsar + '.unpacked';
const backupFiles = files + '.bak';
const stagedFiles = job.stagedAsar + '.unpacked.download';
let tmpFiles;
let backedCode = false, backedFiles = false, placedCode = false, placedFiles = false;

function prepareFiles() {
  const spec = job.unpacked;
  const stat = fs.lstatSync(stagedFiles);
  if (!stat.isFile() || stat.size !== spec.size || stat.size > 256 * 1024 * 1024) throw new Error('包外快照体积无效');
  const hash = () => require('node:crypto').createHash('sha512');
  const bytes = fs.readFileSync(stagedFiles);
  if (bytes.length !== spec.size || hash().update(bytes).digest('base64') !== spec.sha512 ||
      bytes.toString('ascii', 0, 4) !== 'CLU1') throw new Error('包外快照校验失败');
  if (!fs.lstatSync(files).isDirectory() || fs.existsSync(backupFiles)) throw new Error('包外文件目录或备份状态异常');
  tmpFiles = fs.mkdtempSync(files + '.new-');
  const fingerprint = hash();
  const seen = new Set();
  for (let pos = 4; pos < bytes.length;) {
    if (bytes.length - pos < 8) throw new Error('包外快照头不完整');
    const count = bytes.readUInt32LE(pos), size = bytes.readUInt32LE(pos + 4);
    pos += 8;
    if (!count || count > 4096 || pos + count + size > bytes.length) throw new Error('包外文件越界');
    const name = bytes.toString('utf8', pos, pos + count);
    const parts = name.split('/');
    if (!Buffer.from(name).equals(bytes.subarray(pos, pos + count)) || seen.has(name.toLowerCase()) ||
        parts.some(p => !p || /[\x00-\x1f\\:*?"<>|]|[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p))) throw new Error('包外文件路径无效');
    seen.add(name.toLowerCase());
    pos += count;
    const data = bytes.subarray(pos, pos + size);
    pos += size;
    const dest = path.join(tmpFiles, ...parts);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data, { flag: 'wx' });
    const sha = hash().update(fs.readFileSync(dest)).digest('base64');
    fingerprint.update(JSON.stringify([name, size, sha]) + '\n');
  }
  if (fingerprint.digest('base64') !== spec.fingerprint) throw new Error('包外目录校验失败');
}

// Take the new entry point out of service first, restore the original
// directory, then make the old entry point launchable. Preserve backups if
// rollback itself is blocked by a lock.
async function restore() {
  if (placedCode) {
    await renameWithRetry(job.targetAsar, tmp, LOCK_TIMEOUT_MS, '撤下新包');
    placedCode = false;
  }
  if (placedFiles) {
    await renameWithRetry(files, tmpFiles, LOCK_TIMEOUT_MS, '撤下新目录');
    placedFiles = false;
  }
  if (backedFiles) {
    await renameWithRetry(backupFiles, files, LOCK_TIMEOUT_MS, '恢复旧目录');
    backedFiles = false;
  }
  if (backedCode) {
    await renameWithRetry(job.backupPath, job.targetAsar, LOCK_TIMEOUT_MS, '恢复旧包');
    backedCode = false;
  }
}

function cleanupFailure() {
  if (tmpFiles) rm(tmpFiles);
  rm(tmp);
  if (job.unpacked) rm(stagedFiles);
  rm(job.stagedAsar);
  rm(job.healthPath);
  cleanup();
}

(async () => {
  const parent = await waitParentExit(job.parentPid, 30000);
  if (!parent.exited) {
    // setup 阶段失败：文案必须点名阶段，并与抢锁失败区分开。
    writeMarker({
      state: 'failed',
      version: job.version,
      error: '等进程退出失败：等待旧进程退出超时，已等待 ' + sec(parent.elapsedMs) + ' 秒（预算 ' + budgetSec(30000) + ' 秒）',
      trace: snapshotTrace(),
    });
    cleanupFailure();
    return;
  }
  trace('旧进程已退出');

  // 0.5) 安装目录里如果还有别的 Clab 进程（残留实例 / 第二窗口），
  //      它会在整个交换期间持有 app.asar。先等它自己退，超时再按路径定向结束。
  await guardInstallDir(PROCESS_WAIT_MS);

  // 1) 交接前最后一道检查：暂存文件必须还在、体积必须与清单一致。
  //    主进程已经算过 sha512；这里防的是「旧的 app.asar 已被改名，暂存包却没了」
  //    —— 那种情况下继续走下去只会把用户装成打不开的状态。
  let stagedSize = -1;
  try { stagedSize = fs.statSync(job.stagedAsar).size; } catch { stagedSize = -1; }
  if (stagedSize !== job.stagedSize) {
    writeMarker({ state: 'failed', version: job.version, error: '暂存的新版本文件缺失或体积不符', trace: snapshotTrace() });
    cleanupFailure();
    return;
  }

  // 2) 在安装盘校验所有内容，先移走旧入口，最后才放入新入口。
  rm(tmp);
  fs.copyFileSync(job.stagedAsar, tmp, fs.constants.COPYFILE_EXCL);
  // Check the bytes on the destination volume before moving the working app.
  if (job.stagedSha512) {
    const hash = require('node:crypto').createHash('sha512');
    for await (const chunk of fs.createReadStream(tmp)) hash.update(chunk);
    if (hash.digest('base64') !== job.stagedSha512) {
      rm(tmp);
      throw new Error('交换前应用包摘要不符');
    }
  }
  if (!fileExists(job.targetAsar)) throw new Error('缺少已安装的应用包');
  if (job.unpacked) prepareFiles();
  rm(job.backupPath);
  await renameWithRetry(job.targetAsar, job.backupPath, LOCK_TIMEOUT_MS, '备份旧包');
  backedCode = true;
  if (job.unpacked) {
    await renameWithRetry(files, backupFiles, LOCK_TIMEOUT_MS, '备份旧目录');
    backedFiles = true;
    await renameWithRetry(tmpFiles, files, LOCK_TIMEOUT_MS, '放入新目录');
    placedFiles = true;
  }
  await renameWithRetry(tmp, job.targetAsar, LOCK_TIMEOUT_MS, '放入新包');
  placedCode = true;
  writeMarker({ state: 'unconfirmed', attempts: 1, version: job.version, trace: snapshotTrace() });
  trace('新 asar 已就位，等待健康文件');

  // 3) 启动新版本，等它写出健康文件
  rm(job.healthPath);
  const child = launchApp();
  const healthStarted = monoNow();
  let healthy = false;
  while (monoNow() - healthStarted < job.healthTimeoutMs) {
    if (fs.existsSync(job.healthPath)) {
      try {
        const receipt = JSON.parse(fs.readFileSync(job.healthPath, 'utf8'));
        healthy = receipt.version === job.version && (!job.nonce ||
          (receipt.nonce === job.nonce && receipt.build === job.build));
        if (healthy) break;
      } catch { /* The new process may still be writing its receipt. */ }
    }
    await sleep(500);
  }

  if (healthy) {
    writeMarker({ state: 'confirmed', attempts: 1, version: job.version, trace: snapshotTrace() });
    rm(job.backupPath);
    if (job.unpacked) {
      rm(backupFiles);
      rm(stagedFiles);
    }
    rm(job.stagedAsar);
    // 成功即清：状态文件不该常驻，下一次启动读不到任何记录就无需展示
    rm(job.markerPath);
    rm(job.healthPath);
    cleanup();
    return;
  }

  // 4) 等不到健康文件 = 新版本没起来（或起来就崩）→ 自动回滚并重启旧版本
  try { killPid(child.pid); } catch { /* 已经退了 */ }
  await sleep(1500);
  await restore();
  writeMarker({ state: 'rolled-back', attempts: 1, version: job.version, trace: snapshotTrace() });
  launchApp();
  cleanupFailure();
})().catch(async err => {
  let error = String((err && err.message) || err);
  let restored = true;
  try {
    if (backedCode && !placedCode && !backedFiles) {
      // No directory swap took place. Preserve the failed rename's lock trace.
      fs.renameSync(job.backupPath, job.targetAsar);
    } else await restore();
  } catch (rollbackError) {
    restored = false;
    error += '，还原失败，已保留备份：' + rollbackError.message;
  }
  const code = err && err.code;
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    // 只取证、不终止：把真正持有 app.asar 的进程名字写进提示，用户照着关。
    const holders = listHoldersFn(job.targetAsar);
    if (holders === null) {
      trace('Restart Manager 不可用，无法列出持有者（可能是杀毒 / 索引服务的过滤驱动短暂拦截）');
    } else if (!holders.length) {
      trace('Restart Manager 未列出持有者（可能是杀毒 / 索引服务的过滤驱动短暂拦截）');
    } else {
      const names = holders.map(h => (h.app || '未知进程') + '（pid ' + h.pid + '）').join('、');
      const selfHold = holders.some(h => h.pid === process.pid);
      if (selfHold) {
        traceData.selfHold = true;
        error += '；当前持有者包含交接进程自身（pid ' + process.pid + '）—— 不是用户窗口没关，重试仍失败请手动下载完整包';
        trace('失败时持有者包含交接进程自身（pid ' + process.pid + '），asar 被本进程打开');
      }
      error += '；当前持有者：' + names;
      trace('失败时仍持有 app.asar：' + names);
    }
  }
  writeMarker({ state: 'failed', version: job.version, error: error, trace: snapshotTrace() });
  cleanupFailure();
  if (restored) try { launchApp(); } catch { /* 起不来时用户仍可手动启动 */ }
});
`;
