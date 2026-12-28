import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { CodeDigest, DeltaAsset, PayloadSet, UpdateAsset, UpdateManifest } from '../../shared/update.js';
import { INSTALLER_SCHEMA_VERSION } from '../../shared/update.js';
import { checkAssetUrl } from '../../shared/update-manifest.js';
import { digestFile, reconstructCode, scanUnpacked, selectPayload } from '../../shared/update-codec.js';

export class UpdateFailed extends Error {
  constructor(public code: string, message: string, public status?: number) { super(message); }
}

async function fetchChecked(url: string, start = 0, timeoutMs = 10 * 60_000): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    const err = checkAssetUrl(current);
    if (err) throw new UpdateFailed('manifest-invalid', err);
    const headers: Record<string, string> = { 'Accept-Encoding': 'identity' };
    if (start) headers.Range = 'bytes=' + start + '-';
    let res: Response;
    try {
      res = await fetch(current, { redirect: 'manual', headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch { throw new UpdateFailed('network', '更新服务器连接失败，请重试'); }
    if (res.ok && res.body) return res;
    await res.body?.cancel();
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).href;
      continue;
    }
    throw new UpdateFailed('network', '更新服务器返回 HTTP ' + res.status, res.status);
  }
  throw new UpdateFailed('network', '更新地址重定向次数过多');
}

async function* chunks(res: Response, ms: number) {
  const reader = res.body!.getReader();
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const block = await Promise.race([reader.read(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), ms);
        })]);
        if (block.done) return;
        yield block.value;
      } finally { clearTimeout(timer); }
    }
  } catch {
    throw new UpdateFailed('network', '下载中断，可重试以继续下载');
  } finally { await reader.cancel().catch(() => {}); }
}

export async function fetchManifest(legacyUrl: string): Promise<unknown> {
  // Never downgrade on a network, parsing or authentication failure.
  let res: Response | undefined;
  for (const name of ['latest-v4.json', 'latest-v3.json', 'latest-v2.json', 'latest.json']) {
    const url = legacyUrl.replace(/\/latest\.json$/, '/' + name);
    try { res = await fetchChecked(url, 0, 20_000); break; }
    catch (error) {
      if (url === legacyUrl || !(error instanceof UpdateFailed) || error.status !== 404) throw error;
    }
  }
  if (!res) throw new UpdateFailed('network', '找不到更新清单');
  let size = 0;
  const parts: Uint8Array[] = [];
  for await (const block of chunks(res, 20_000)) {
    if ((size += block.length) > 512 * 1024) throw new UpdateFailed('manifest-invalid', '更新清单过大');
    parts.push(block);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new UpdateFailed('manifest-invalid', '清单不是合法 JSON'); }
}

type Progress = (received: number, total: number) => void;
export async function downloadAsset(dir: string, asset: UpdateAsset, progress: Progress): Promise<string> {
  const part = join(dir, Buffer.from(asset.sha512, 'base64').toString('hex') + '.part');
  for (let attempt = 0; attempt < 2; attempt++) {
    const stat = await lstat(part).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new UpdateFailed('io', '暂存文件类型异常');
    let received = stat?.size ?? 0;
    if (received > asset.size) { await rm(part); continue; }
    if (received < asset.size) {
      let res: Response;
      try { res = await fetchChecked(asset.url, received); }
      catch (error) {
        if (received && error instanceof UpdateFailed && error.status === 416) { await rm(part); continue; }
        throw error;
      }
      if (res.status === 200 && received) {
        // A server without Range support sent a complete file.
        await rm(part);
        received = 0;
      }
      const range = 'bytes ' + received + '-' + (asset.size - 1) + '/' + asset.size;
      if ((res.status !== 200 && (res.status !== 206 || res.headers.get('content-range') !== range)) ||
          (res.headers.has('content-length') && Number(res.headers.get('content-length')) !== asset.size - received)) {
        await res.body?.cancel();
        throw new UpdateFailed('digest', '下载范围或体积与清单不符');
      }
      const file = await open(part, received ? 'r+' : 'wx', 0o600);
      try {
        const actual = await file.stat();
        if (actual.size !== received || actual.nlink !== 1 ||
            (received && (actual.ino !== stat?.ino || actual.dev !== stat?.dev))) throw new UpdateFailed('io', '暂存文件已改变');
        progress(received, asset.size);
        for await (const chunk of chunks(res, 60_000)) {
          if (received + chunk.length > asset.size) throw new UpdateFailed('digest', '下载体积超过清单声明');
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, received);
            if (!bytesWritten) throw new UpdateFailed('io', '无法写入更新文件');
            offset += bytesWritten;
            received += bytesWritten;
          }
          progress(received, asset.size);
        }
        await file.sync();
      } finally {
        await file.close();
        await res.body?.cancel().catch(() => {});
      }
      if (received < asset.size) throw new UpdateFailed('network', '下载中断，可重试以继续下载');
    }
    const digest = await digestFile(part);
    if (digest.size === asset.size && digest.sha512 === asset.sha512) return part;
    await rm(part);
    throw new UpdateFailed('digest', '下载文件与签名清单不一致，已丢弃');
  }
  throw new UpdateFailed('network', '无法续传，请重试');
}

export type CodeAsset = UpdateAsset | DeltaAsset;
function isPatch(asset: CodeAsset): asset is DeltaAsset {
  return 'base' in asset;
}

export async function stagePayload(dir: string, target: string, installed: string, expected: CodeDigest, delivery: PayloadSet,
  choice: CodeAsset, onChoice: (asset: CodeAsset) => void, progress: Progress) {
  let asset = choice;
  if ('base' in asset) {
    const actual = await digestFile(installed).catch(() => undefined);
    asset = selectPayload(delivery, actual);
  }
  if (asset !== choice) onChoice(asset);
  let input: string;
  try { input = await downloadAsset(dir, asset, progress); }
  catch (error) {
    // A missing published patch can use the signed compressed archive. A
    // disconnected download stays resumable. Integrity failures never downgrade.
    if (!('base' in asset) || !(error instanceof UpdateFailed) || ![404, 410].includes(error.status ?? 0)) throw error;
    asset = delivery.compressed;
    onChoice(asset);
    input = await downloadAsset(dir, asset, progress);
  }
  const temp = join(dir, randomUUID() + '.download');
  try {
    await reconstructCode(input, temp, expected, isPatch(asset) ? { path: installed, digest: asset.base } : undefined);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw new UpdateFailed('digest', '重建失败，原应用未改动。' + (error instanceof Error ? error.message : ''));
  }
}

export interface UpdatePlan {
  code: CodeAsset;
  files?: CodeAsset;
  installedFingerprint: string;
}

export async function planUpdate(manifest: UpdateManifest, resources: string, runtime: string,
  platform: string, arch: string): Promise<UpdatePlan | undefined> {
  const info = manifest.delivery;
  if (!info || info.arch !== arch || info.platform !== platform || manifest.runtimeVersion !== runtime) return;
  const local = await scanUnpacked(join(resources, 'app.asar.unpacked')).catch(() => undefined);
  if (!local) return;
  const changed = local.fingerprint !== info.unpackedSha512;
  if (changed && !info.unpacked) return;
  const base = info.deltas.length ? await digestFile(join(resources, 'app.asar')).catch(() => undefined) : undefined;
  const plan = {
    code: selectPayload(info, base),
    files: changed && info.unpacked ? selectPayload(info.unpacked, local.digest) : undefined,
    installedFingerprint: local.fingerprint,
  };
  if (manifest.schemaVersion === INSTALLER_SCHEMA_VERSION && downloadInfo(plan).method !== 'delta') return;
  return plan;
}

export function downloadInfo(plan: UpdatePlan) {
  const method: 'delta' | 'compressed' = isPatch(plan.code) || (plan.files && isPatch(plan.files)) ? 'delta' : 'compressed';
  return { method, size: plan.code.size + (plan.files?.size ?? 0) };
}

export function stagedSnapshot(staged: string) { return staged + '.unpacked.download'; }

// Only a verified v4 manifest authorizes the installer. Never derive an EXE
// from an older ZIP URL or continue after a network or integrity error.
export function supportsInstaller(manifest: UpdateManifest, platform: string, arch: string): boolean {
  return manifest.schemaVersion === INSTALLER_SCHEMA_VERSION && platform === 'win32' && arch === 'x64' &&
    manifest.delivery?.platform === platform && manifest.delivery.arch === arch;
}

export async function stageRelease(dir: string, resources: string, manifest: UpdateManifest, plan: UpdatePlan | undefined,
  pathFor: (name: string) => string, onChoice: (plan?: UpdatePlan) => void, progress: Progress) {
  const installer = supportsInstaller(manifest, process.platform, process.arch);
  if (plan) {
    const staged = pathFor(manifest.assets.asar.name);
    try {
      await stageUpdate(dir, staged, resources, manifest, plan, next => {
        if (installer && downloadInfo(next).method !== 'delta') {
          throw new UpdateFailed('unsupported', '没有匹配的差分包');
        }
        onChoice(next);
      }, progress);
      return { asset: manifest.assets.asar, staged, plan };
    } catch (error) {
      if (!installer || !(error instanceof UpdateFailed) ||
          !(error.code === 'unsupported' || (error.code === 'network' && [404, 410].includes(error.status ?? 0)))) throw error;
    }
  }
  if (!installer) throw new UpdateFailed('unsupported', '这个版本没有可验证的 Windows 安装程序');
  onChoice();
  const asset = manifest.assets.full;
  const staged = pathFor(asset.name);
  await rename(await downloadAsset(dir, asset, progress), staged);
  return { asset, staged, plan: undefined };
}

export async function stageUpdate(dir: string, staged: string, resources: string, manifest: UpdateManifest,
  plan: UpdatePlan, onChoice: (plan: UpdatePlan) => void, progress: Progress) {
  const info = manifest.delivery!;
  const base = join(dir, randomUUID() + '.download');
  const report = (received: number) => progress(received, downloadInfo(plan).size);
  try {
    const local = await scanUnpacked(join(resources, 'app.asar.unpacked'), plan.files && isPatch(plan.files) ? base : undefined);
    if (local.fingerprint !== plan.installedFingerprint) throw new UpdateFailed('unsupported', '本机运行文件已变化，请重新检查更新');
    await stagePayload(dir, staged, join(resources, 'app.asar'), manifest.assets.asar, info, plan.code,
      asset => { plan.code = asset; onChoice(plan); }, report);
    if (plan.files) {
      const files = info.unpacked!;
      await stagePayload(dir, stagedSnapshot(staged), base, files.target, files, plan.files,
        asset => { plan.files = asset; onChoice(plan); }, received => report(plan.code.size + received));
    }
  } finally { await rm(base, { force: true }).catch(() => {}); }
}
