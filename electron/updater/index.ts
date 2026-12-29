/**
 * 主进程里的更新控制器。
 *
 * ## 职责边界
 *
 * 这里只做**副作用**：HTTPS 下载、落盘、写标记、退出时交给分离进程替换
 * `resources/app.asar` 和可选的 `app.asar.unpacked`。判定逻辑（版本、验签、哈希、路径）在
 * `shared/update-manifest.ts`，由 `verify:a171-update` 穷举。
 *
 * ## 三条不可退让的约束
 *
 * 1. 下载与标记暂存到安装盘，避开安装目录和会话数据目录。
 * 2. 差分仅替换固定应用包与 .unpacked 目录。全量升级只启动签名清单指定的安装程序。
 * 3. **fail closed**：网络、验签、摘要、写盘任一失败都停在 error 态，
 *    没有「跳过校验继续装」的分支。
 *
 * ## 启动失败自动回滚
 *
 * 替换动作交给 `swap-helper-source.ts` 里那个分离进程：它等本进程退出 →
 * 备份旧 asar → 放入新 asar → 启动新版本 → 45 秒内等健康文件；等不到
 * 就恢复 `.bak` 并重启旧版本。健康文件由本文件的 `confirmHealthy()` 在
 * 窗口加载成功后写出。
 */

import { app, BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { digestFile as fileDigest, unpackedFingerprint } from '../../shared/update-codec.js';
import { UpdateFailed, fetchManifest, planUpdate, downloadInfo, stageRelease, stagedSnapshot, supportsInstaller, type UpdatePlan } from './transfer.js';
import type { UpdateAsset, UpdateManifest, UpdateReleaseInfo, UpdateState } from '../../shared/update.js';
import { evaluateManifest, isLegacyPubkeyFailure, parseManifest } from '../../shared/update-manifest.js';
import {
  CHECK_DELAY_MS,
  CHECK_INTERVAL_MS,
  HEALTH_TIMEOUT_MS,
  UPDATE_PUBLIC_KEY_BASE64,
  manifestUrl,
  releasesPageUrl,
} from './config.js';
import { clearApplyArtifacts, sweepStagedFiles, windowsUpdateDir } from './apply-artifacts.js';
import { decideBootOutcome, isDismissableError } from './boot-outcome.js';
import { windowsVersion, updateVersion } from '../../shared/windows-version.mjs';
import { createElapsed, roundMs } from './clock.js';
import { SWAP_HELPER_SOURCE } from './swap-helper-source.js';

function stagingDir(): string {
  const override = process.env.CLAB_UPDATE_STAGING_DIR?.trim();
  if (override) return override;
  return windowsUpdateDir(process.execPath, app.getPath('temp'));
}

function ensureStagingDir(): string {
  const dir = stagingDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    if (['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new Error(`无法创建更新目录 ${dir}。请检查写入权限或手动下载完整安装包。`);
    }
    throw error;
  }
  return dir;
}

/**
 * 暂存文件的**唯一定义点**：下载写它、交接前校验它、传给 helper 也用它。
 * 任何一处再手写文件名都会重新长出这次的 bug。
 *
 * ⚠️ 结尾**绝不能**是 `.asar`。Electron 会把以 `.asar` 结尾的路径当成 asar
 * 归档交给 asar 层：`statSync` 返回 0、`createReadStream` 直接抛
 * `ENOENT, not found in <path>`。1.0.2 真机上就是这么失败的 —— 包好好躺在
 * temp 里（42,129,728 B），读它的主进程却报「不存在」。
 *
 * 命名成 `<asset>.download`（而不是裸 `<asset>`）还能顺带区分「下载完的」
 * 与 `.part`（半成品）。
 */
function stagedFile(dir: string, assetName: string): string {
  return join(dir, `${assetName}.download`);
}

/** 一次更新留在磁盘上的所有位置：暂存目录 + resources 下的 `.bak` */
function applyArtifactScope(): { stagingDir: string; backupPath: string } {
  return {
    stagingDir: stagingDir(),
    backupPath: `${join(process.resourcesPath, 'app.asar')}.bak`,
  };
}

interface PendingAsset {
  manifest: UpdateManifest;
  plan?: UpdatePlan;
  version: string;
  asset: UpdateAsset;
}

interface ApplyMarker {
  build?: number;
  nonce?: string;
  state?: 'pending' | 'unconfirmed' | 'confirmed' | 'rolled-back' | 'failed' | 'installer';
  version?: string;
  error?: string;
  at?: string;
  /** 分阶段耗时 / 重试采样；helper 写入，主进程只读不写 */
  trace?: unknown;
}


function markerPath(): string {
  return join(stagingDir(), 'apply-state.json');
}

function healthPath(): string {
  return join(stagingDir(), 'health.json');
}

function readMarker(file = markerPath()): ApplyMarker | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ApplyMarker;
  } catch {
    return null;
  }
}

// A helper started by an older release still expects health.json in its own
// directory. Never redirect new downloads to that legacy location.
function legacyStage(): string | undefined {
  if (process.env.CLAB_UPDATE_STAGING_DIR?.trim()) return;
  const old = join(app.getPath('temp'), 'clab-update');
  if (old !== stagingDir()) return old;
}

function writeMarker(patch: ApplyMarker): void {
  try {
    const prev = readMarker() ?? {};
    writeFileSync(markerPath(), JSON.stringify({ ...prev, ...patch, at: new Date().toISOString() }, null, 2));
  } catch {
    /* 标记写不进去只影响回滚证据，不该阻塞下载/安装 */
  }
}

function installedBuild(): number {
  if (!app.isPackaged) return 0;
  const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8'));
  return Number.isSafeInteger(pkg.clabBuild) && pkg.clabBuild > 0 ? pkg.clabBuild : 0;
}

/* ══════════════ 控制器 ══════════════ */

type CheckIdle = () => Promise<string | undefined>;

class UpdateController {
  private state: UpdateState;
  private pending: PendingAsset | null = null;
  private handoff?: Promise<{ ok: boolean; error?: string }>;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private lastEmit = 0;

  constructor() {
    this.state = {
      phase: 'idle',
      currentVersion: app.getVersion(),
      currentBuild: installedBuild(),
      // 替换链路（swap-helper）目前只支持 Windows：swap-helper-source.ts 里是
      // PowerShell / Win32 进程枚举 / Restart Manager，且换 asar 会使 macOS
      // 签名包失效。macOS 上直接判为不支持，界面会显示「不支持」而不是可点的按钮。
      supported: app.isPackaged && process.platform === 'win32',
    };
  }

  getState(): UpdateState {
    return JSON.parse(JSON.stringify(this.state)) as UpdateState;
  }

  private set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('clab:update-state', snapshot);
    }
  }

  private fail(code: string, message: string): void {
    this.set({
      phase: 'error',
      progress: undefined,
      error: { code, message, manualUrl: releasesPageUrl() },
      checkedAt: new Date().toISOString(),
      // 普通失败必须显式清掉旧版提示，避免上一次的标记残留到新错误上
      legacyManualUpdate: false,
    });
  }

  /** 启动后延迟检查一次，之后每 6 小时一次。安装必须由用户确认重启。 */
  start(): void {
    if (this.started) return;
    this.started = true;
    // 不支持的平台（如 macOS）连定时器都不挂：check/download/quitAndInstall
    // 各自还有 supported 兜底，这里只是不浪费一个永无用处的定时器。
    if (!this.state.supported) return;
    this.reportBootOutcome();
    const schedule = (): void => {
      if (this.checkTimer) clearTimeout(this.checkTimer);
      this.checkTimer = setTimeout(() => {
        void this.check();
      }, CHECK_DELAY_MS);
      this.checkTimer.unref?.();
    };
    schedule();
    this.intervalTimer = setInterval(schedule, CHECK_INTERVAL_MS);
    this.intervalTimer.unref?.();
  }

  /**
   * 上一次退出时的替换结果。
   *
   * 只有「失败记录指向的版本仍比当前版本新」才需要告诉用户 —— 用户可能
   * 已经手动装了完整包、或重试成功过一次，这时旧记录已被现实消解：既不该
   * 再展示，也不该让一个永久失败记录留在 temp 里。判定见 `boot-outcome.ts`。
   */
  private reportBootOutcome(): void {
    const legacy = legacyStage();
    if (legacy) {
      const old = readMarker(join(legacy, 'apply-state.json'));
      if (decideBootOutcome(old, this.state.currentVersion, this.state.currentBuild).kind === 'resolved') {
        clearApplyArtifacts({ stagingDir: legacy });
      }
    }
    const marker = readMarker();
    const outcome = decideBootOutcome(marker, this.state.currentVersion, this.state.currentBuild);
    if (outcome.kind === 'none' || outcome.kind === 'in-progress') return;

    if (outcome.kind === 'resolved') {
      // 已消解 / 已成功：静默清掉状态文件与所有中间产物，不打扰用户
      this.clearApplyResidue();
      return;
    }

    // 仍要展示：状态文件留给界面，其余残留一并清掉（失败路径不留渣）
    this.clearApplyResidue({ keepState: true });
    if (outcome.kind === 'rolled-back') {
      this.set({
        phase: 'error',
        legacyManualUpdate: false,
        error: {
          code: 'rollback',
          message: `版本 ${outcome.version ?? ''} 启动失败，已自动回滚到 ${this.state.currentVersion}`.trim(),
          manualUrl: releasesPageUrl(),
        },
      });
    } else {
      // 这条必须让用户一直看得见：交接 helper 失败时文件根本没换，桌面版
      // 重启后仍是旧版本。以前它只在启动后 5 秒内存在，随后自动检查把它清掉，
      // 用户看到的就是「重启了还是旧版本、界面还提示有新版本」。
      this.set({
        phase: 'error',
        legacyManualUpdate: false,
        error: {
          code: 'apply-failed',
          message: `上次更新没有装好：${outcome.error ?? '未知原因'}。可以重新下载并重试；若反复失败，请先关闭所有 Clab 窗口，或手动下载完整包。`,
          manualUrl: releasesPageUrl(),
        },
      });
    }
  }

  /**
   * 用户点「忽略」：清掉上次交接失败的提示与残留。
   *
   * 只接受 `apply-failed` / `rollback`（见 `isDismissableError`）：网络、
   * 验签、哈希这类错误重试一次就会重新出现，给「忽略」只会让用户误以为
   * 问题消失了。
   */
  dismissError(): UpdateState {
    if (!isDismissableError(this.state.error?.code)) return this.getState();
    this.clearApplyResidue();
    this.set({
      phase: this.state.phase === 'error' ? 'idle' : this.state.phase,
      error: undefined,
      legacyManualUpdate: false,
    });
    return this.getState();
  }

  /** 清掉状态文件与中间产物；清不了的留给下次启动，不改变任何结论 */
  private clearApplyResidue(opts: { keepState?: boolean; keepHealth?: boolean } = {}): void {
    clearApplyArtifacts({ ...applyArtifactScope(), ...opts });
  }

  async check(): Promise<UpdateState> {
    // A periodic check must not discard a verified download awaiting the user's restart.
    if (this.state.phase === 'checking' || this.state.phase === 'downloading' || this.state.phase === 'ready') {
      return this.getState();
    }
    if (!this.state.supported) {
      this.set({ phase: 'idle' });
      return this.getState();
    }
    // 启动时的 5 秒自动检查不能把「上次更新没装好」清掉：那是用户必须看到的
    // 事实，只有他自己点「下载更新」重试时才应消失。
    const stickyApplyError =
      this.state.error?.code === 'apply-failed' || this.state.error?.code === 'rollback'
        ? this.state.error
        : undefined;
    this.set({
      phase: 'checking',
      error: stickyApplyError,
      progress: undefined,
      legacyManualUpdate: false,
    });
    try {
      const raw = await fetchManifest(manifestUrl());
      const decision = evaluateManifest(raw, {
        currentVersion: updateVersion(this.state.currentVersion),
        currentBuild: this.state.currentBuild,
        runtimeVersion: process.versions.electron,
        publicKeyBase64: UPDATE_PUBLIC_KEY_BASE64,
      });

      if (decision.status === 'invalid') {
        // 0.1.0 使用旧公钥，识别不了 0.2.0 起的发布签名。
        // 这是唯一可以把它解释成「需要手动更新一次」的组合；其余 code 一律照实报错。
        if (isLegacyPubkeyFailure(decision.code, this.state.currentVersion)) {
          this.set({
            phase: 'error',
            progress: undefined,
            checkedAt: new Date().toISOString(),
            legacyManualUpdate: true,
            error: {
              code: 'signature',
              message: '此版本需手动更新一次',
              manualUrl: releasesPageUrl(),
            },
          });
        } else {
          this.fail(decision.code, decision.message);
        }
        return this.getState();
      }
      if (decision.status === 'latest') {
        this.pending = null;
        this.set({
          phase: 'latest',
          release: undefined,
          checkedAt: new Date().toISOString(),
          stagedVersion: undefined,
        });
        return this.getState();
      }

      // Only use fields covered by the verified canonical representation.
      const manifest = parseManifest(raw).manifest!;
      if (manifest.channel !== 'stable') throw new UpdateFailed('manifest-invalid', '更新渠道不匹配');
      const plan = await planUpdate(manifest, process.resourcesPath, process.versions.electron, process.platform, process.arch);
      if (!plan && !supportsInstaller(manifest, process.platform, process.arch)) {
        this.fail('unsupported', '这个版本没有适用的差分或可验证的安装程序，请使用官方 EXE 安装包。');
        return this.getState();
      }
      const info = manifest.delivery;
      const release: UpdateReleaseInfo = {
        version: windowsVersion(manifest.version),
        releasedAt: manifest.releasedAt,
        notes: manifest.notes,
        channel: manifest.channel,
        build: info?.build,
        ...(plan ? downloadInfo(plan) : { method: 'full' as const, size: manifest.assets.full.size }),
        codeSize: manifest.assets.asar.size + (plan?.files ? info!.unpacked!.target.size : 0),
        fullSize: manifest.assets.full.size,
        requiresFull: !plan,
      };
      this.pending = { manifest, plan, version: release.version, asset: plan ? manifest.assets.asar : manifest.assets.full };
      // 这里同样不清 error：上一次交接失败的提示要和新版本信息一起显示
      this.set({ phase: 'available', release, checkedAt: new Date().toISOString() });
      if (!plan && !stickyApplyError) return this.download();
      return this.getState();
    } catch (e) {
      if (e instanceof UpdateFailed) this.fail(e.code, e.message);
      else this.fail('network', `检查更新失败：${e instanceof Error ? e.message : String(e)}`);
      return this.getState();
    }
  }

  async download(): Promise<UpdateState> {
    const { phase, release } = this.state;
    if (phase !== 'available' || !release || !this.pending) return this.getState();
    if (!this.state.supported) return this.getState();

    this.set({
      phase: 'downloading',
      error: undefined,
      progress: { received: 0, total: release.size, percent: 0 },
    });

    try {
      const dir = ensureStagingDir();
      const pending = this.pending;
      const result = await stageRelease(dir, process.resourcesPath, pending.manifest, pending.plan,
        name => stagedFile(dir, name), plan => {
        this.lastEmit = 0;
        const info = plan ? downloadInfo(plan) : { method: 'full' as const, size: release.fullSize };
        this.set({
          release: { ...release, ...info, requiresFull: !plan },
          progress: { received: 0, total: info.size, percent: 0 },
        });
      }, (received, total) => {
        const now = Date.now();
        if (now - this.lastEmit < 100) return;
        this.lastEmit = now;
        this.set({
          progress: {
            received,
            total,
            percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0,
          },
        });
      });
      pending.asset = result.asset;
      pending.plan = result.plan;
      sweepStagedFiles(dir, result.staged, result.plan?.files ? stagedSnapshot(result.staged) : undefined);
      this.set({
        phase: 'ready',
        progress: undefined,
        stagedVersion: this.pending.version,
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOSPC') {
        this.fail('io', `更新目录 ${stagingDir()} 所在磁盘空间不足。请释放空间后重试。`);
      } else if (e instanceof UpdateFailed) this.fail(e.code, e.message);
      else this.fail('io', `下载失败：${e instanceof Error ? e.message : String(e)}`);
    }
    return this.getState();
  }

  /**
   * 交给分离进程替换 asar，然后退出。
   *
   * 替换前再算一次摘要 —— 暂存文件可能在这期间被别的东西动过；只信
   * 清单，不信「上次下载时是对的」。
   *
   * 这一段**不允许抛异常**：它由 `clab:update-quit-install` 直连按钮，
   * 抛出去会被 Electron 包成 `Error invoking remote method ...`，用户只
   * 能看到一串英文。任何读不出来 / 对不上都得转成一句中文 + 可重试状态。
   */
  quitAndInstall(checkIdle: CheckIdle): Promise<{ ok: boolean; error?: string }> {
    // Both windows can request installation while the two hashes are being
    // checked. Only one helper may own the backups, even before app.quit().
    if (!this.handoff) {
      this.handoff = this.prepareInstall(checkIdle).catch(error =>
        this.abandonStaged('io', '准备更新失败，请重新下载。' + (error instanceof Error ? error.message : ''))
      ).then(result => {
        if (!result.ok) this.handoff = undefined;
        return result;
      });
    }
    return this.handoff;
  }

  private async prepareInstall(checkIdle: CheckIdle): Promise<{ ok: boolean; error?: string }> {
    // 单调时钟：只用来量「交接前的准备工作花了多久」，墙钟只进 ISO 时间戳
    const elapsed = createElapsed();
    if (!this.state.supported) return { ok: false, error: '当前不是打包版，不能替换 app.asar' };
    if (this.state.phase !== 'ready' || !this.pending) {
      return { ok: false, error: '没有已下载好的更新' };
    }
    const { asset, version, manifest, plan } = this.pending;
    const dir = ensureStagingDir();
    // 路径必须走同一个函数：下载时写哪儿、交接时读哪儿，不允许各写一遍
    const stagedPath = stagedFile(dir, asset.name);

    if (!existsSync(stagedPath)) {
      return this.abandonStaged('io', '暂存的更新文件不见了（可能被系统清理），请重新下载');
    }

    let digest: { size: number; sha512: string };
    try {
      digest = await fileDigest(stagedPath);
    } catch (e) {
      return this.abandonStaged(
        'io',
        `暂存的更新文件读不出来（${e instanceof Error ? e.message : String(e)}），请重新下载`
      );
    }
    if (digest.size !== asset.size || digest.sha512 !== asset.sha512) {
      return this.abandonStaged('digest', '暂存文件与清单不一致，已删除，请重新下载');
    }

    if (!plan) {
      if (!supportsInstaller(manifest, process.platform, process.arch) || asset !== manifest.assets.full) {
        return this.abandonStaged('unsupported', '安装程序与本机或更新清单不匹配。');
      }
      const busy = await checkIdle();
      if (busy) return { ok: false, error: busy };
      const exe = join(dir, 'clab-setup-' + randomUUID() + '.exe');
      await rename(stagedPath, exe);
      // The installer resolves the registered location and waits for Clab to
      // exit. Never pass a portable app's directory as an installation target.
      await new Promise<void>((resolve, reject) => {
        const child = spawn(exe, ['--clab-update', '--force-run'], { cwd: dir, detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
      writeMarker({ state: 'installer', version, build: manifest.delivery!.build, error: '安装程序未完成覆盖升级' });
      setTimeout(() => app.quit(), 120);
      return { ok: true };
    }

    const targetAsar = join(process.resourcesPath, 'app.asar');
    if (!existsSync(targetAsar)) {
      return { ok: false, error: '找不到 resources/app.asar（不是打包形态）' };
    }

    const delivery = manifest.delivery!;
    const snapshot = plan.files ? delivery.unpacked!.target : undefined;
    try {
      if (snapshot) {
        const actual = await fileDigest(stagedSnapshot(stagedPath));
        if (actual.size !== snapshot.size || actual.sha512 !== snapshot.sha512) {
          return this.abandonStaged('digest', '暂存的包外文件与清单不一致，请重新下载');
        }
      }
      if (await unpackedFingerprint(targetAsar + '.unpacked') !== plan.installedFingerprint) {
        return this.abandonStaged('digest', '本机运行文件已变化，请重新检查更新');
      }
    } catch {
      return this.abandonStaged('io', '无法读取更新所需的包外文件，请重新检查更新');
    }
    const busy = await checkIdle();
    if (busy) return { ok: false, error: busy };
    const nonce = randomUUID();
    const build = delivery.build;
    const helperPath = join(dir, 'update-swap.cjs');
    const jobPath = join(dir, 'apply-job.json');
    writeFileSync(helperPath, SWAP_HELPER_SOURCE, 'utf8');
    writeFileSync(
      jobPath,
      JSON.stringify(
        {
          parentPid: process.pid,
          version,
          targetAsar,
          stagedAsar: stagedPath,
          stagedSize: asset.size,
          stagedSha512: asset.sha512,
          unpacked: snapshot && { ...snapshot, fingerprint: delivery.unpackedSha512 },
          build,
          nonce,
          backupPath: `${targetAsar}.bak`,
          markerPath: markerPath(),
          healthPath: healthPath(),
          helperPath,
          jobPath,
          appExe: process.execPath,
          // 安装目录：helper 只按这个路径认「我们自己的进程」，不按名字全局杀
          installDir: dirname(process.execPath),
          // 更新起点：早于这个时间启动的本目录进程 = 我们的残留，超时后可定向结束
          startedAt: new Date().toISOString(),
          // job 写出时刻与主进程准备阶段耗时（helper 的 trace 从这里开始算总耗时）
          jobAt: new Date().toISOString(),
          precheckMs: roundMs(elapsed()),
          healthTimeoutMs: HEALTH_TIMEOUT_MS,
          lockTimeoutMs: 60_000,
          processWaitMs: 20_000,
        },
        null,
        2
      ),
      'utf8'
    );
    writeMarker({ state: 'pending', version, build, nonce });

    try {
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
      const child = spawn(process.execPath, [helperPath, jobPath], {
        detached: true,
        stdio: 'ignore',
        env,
      });
      if (!child.pid) throw new Error('helper 进程没有启动');
      child.unref();
    } catch (e) {
      return this.abandonStaged(
        'io',
        `替换进程没有启动（${e instanceof Error ? e.message : String(e)}），请重新下载`
      );
    }

    setTimeout(() => app.quit(), 120);
    return { ok: true };
  }

  /**
   * 暂存包缺失 / 读不出来 / 摘要不符 / helper 没起来：清掉半成品与交接触点，
   * 回到可重试的错误态。
   *
   * 「可重试」的意思是：状态机不再是 `ready`（不会让用户反复点「退出并重启」），
   * 且这一版仍能从「检查更新」重新走一遍下载；暂存目录里不会留下半个包。
   */
  private abandonStaged(code: string, message: string): { ok: false; error: string } {
    this.pending = null;
    // 暂存包已不可信：连同状态文件、交接脚本、`.bak`、健康文件一起清掉
    this.clearApplyResidue();
    this.set({ stagedVersion: undefined });
    this.fail(code, message);
    return { ok: false, error: message };
  }

  /**
   * 窗口加载成功后写健康文件（分离进程据此判定新版本「起来了」）。
   *
   * 只在存在待确认标记时写 —— 正常启动不该在 temp 里留一个文件。
   */
  confirmHealthy(): void {
    if (!this.state.supported) return;
    const legacy = legacyStage();
    const current = readMarker();
    const oldDir = current?.state === 'unconfirmed' ? undefined : legacy;
    const marker = oldDir ? readMarker(join(oldDir, 'apply-state.json')) : current;
    // 只有 helper 真正换过文件（unconfirmed）才写健康文件。`pending` 只是
    // 「请求了替换」，helper 可能还没起来 —— 此时标记健康会误导 helper，
    // 也会把已下载好的暂存 asar 一并清掉。
    if (marker?.state !== 'unconfirmed') return;
    // A previous helper expects its original signed SemVer string in the receipt.
    const version = marker.version;
    if (typeof version !== 'string' || windowsVersion(version) !== this.state.currentVersion ||
        (marker.build !== undefined && marker.build !== this.state.currentBuild)) return;
    try {
      if (!oldDir) ensureStagingDir();
      writeFileSync(
        oldDir ? join(oldDir, 'health.json') : healthPath(),
        JSON.stringify({ version, build: this.state.currentBuild, nonce: marker.nonce, at: new Date().toISOString() }, null, 2)
      );
      // For a build-aware job only the waiting helper owns the backup.
      if (!marker.nonce && !oldDir) {
        writeMarker({ state: 'confirmed', version });
        this.clearApplyResidue({ keepHealth: true });
      }
    } catch {
      /* 健康检查写失败不该影响启动 */
    }
  }

  dispose(): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.checkTimer = null;
    this.intervalTimer = null;
  }
}

export const updater = new UpdateController();
