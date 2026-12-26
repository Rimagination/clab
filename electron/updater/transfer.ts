import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeltaAsset, UpdateAsset, UpdateManifest } from '../../shared/update.js';
import { checkAssetUrl } from '../../shared/update-manifest.js';
import { digestFile, reconstructCode, selectPayload } from '../../shared/update-codec.js';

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
  // A v1 client strips unknown fields before verification. Keep both manifests
  // independently signed, and only consult v1 when v2 is genuinely absent.
  const url = legacyUrl.replace(/\/latest\.json$/, '/latest-v2.json');
  let res: Response;
  try { res = await fetchChecked(url, 0, 20_000); }
  catch (error) {
    if (url === legacyUrl || !(error instanceof UpdateFailed) || error.status !== 404) throw error;
    res = await fetchChecked(legacyUrl, 0, 20_000);
  }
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

export async function stageCode(dir: string, target: string, installed: string, manifest: UpdateManifest,
  choice: CodeAsset, onChoice: (asset: CodeAsset) => void, progress: Progress) {
  const delivery = manifest.delivery!;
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
    await reconstructCode(input, temp, manifest.assets.asar, isPatch(asset) ? { path: installed, digest: asset.base } : undefined);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw new UpdateFailed('digest', '重建失败，原应用未改动。' + (error instanceof Error ? error.message : ''));
  }
}
