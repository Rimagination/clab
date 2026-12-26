import { validVideoId, type VideoPreview } from '../shared/video-preview.js';

// Never request the URL from a message. Only public IDs go to fixed provider endpoints.
async function readPreview(url: string, signal: AbortSignal, image = false) {
  const response = await fetch(url, { signal, redirect: 'error', credentials: 'omit' });
  const type = response.headers.get('content-type')?.split(';')[0].toLowerCase();
  const limit = image ? 1024 * 1024 : 256 * 1024;
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit ||
      (image ? !/^image\/(jpeg|png|webp)$/.test(type ?? '') : type !== 'application/json')) {
    await response.body?.cancel();
    throw new Error('Preview unavailable');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Preview too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const data = Buffer.concat(chunks);
  return image ? 'data:' + type + ';base64,' + data.toString('base64') : data.toString();
}

function caption(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, 240) : undefined;
}

export async function videoPreview(provider: string, id: string): Promise<VideoPreview> {
  if (!validVideoId(provider, id)) return {};
  const signal = AbortSignal.timeout(5000);
  if (provider === 'youtube') {
    const cover = await readPreview('https://i.ytimg.com/vi/' + id + '/hqdefault.jpg', signal, true);
    return { cover };
  }
  const param = id.startsWith('BV') ? 'bvid=' + id : 'aid=' + id.slice(2);
  const info = JSON.parse(await readPreview('https://api.bilibili.com/x/web-interface/view?' + param, signal)).data;
  if (!info) return {};
  const preview: VideoPreview = {
    title: caption(info.title), author: caption(info.owner?.name),
    seconds: Number.isSafeInteger(info.duration) && info.duration > 0 ? info.duration : undefined,
  };
  if (typeof info.pic === 'string' && /^https?:\/\/i[0-2]\.hdslb\.com\/bfs\/[a-zA-Z0-9_./-]+\.(jpg|jpeg|png|webp)$/i.test(info.pic)) {
    preview.cover = await readPreview(info.pic.replace(/^http:/, 'https:'), signal, true).catch(() => undefined);
  }
  return preview;
}
