export const VIDEO_PREVIEW_PATH = '/api/chat/video-preview';
export type VideoPreview = { cover?: string; title?: string; author?: string; seconds?: number };

export function validVideoId(provider: string, id: string): boolean {
  if (provider === 'youtube') return /^[\w-]{11}$/.test(id);
  return provider === 'bilibili' && /^(?:BV[a-zA-Z0-9]{10}|av\d{1,15})$/.test(id);
}

/** Only these two providers support thumbnail lookups. Other videos still have a playable link. */
export function videoSource(url: URL) {
  const site = (name: string) => url.hostname === name || url.hostname.endsWith('.' + name);
  const [, first, second] = url.pathname.split('/');
  if (site('youtube.com') || site('youtube-nocookie.com') || site('youtu.be')) {
    const id = site('youtu.be') ? first : first === 'watch' ? url.searchParams.get('v')
      : ['shorts', 'embed', 'live'].includes(first) ? second : undefined;
    if (id) return { provider: 'youtube', name: 'YouTube', id };
  }
  if (site('bilibili.com') && first === 'video' && second || site('b23.tv') && first) {
    return { provider: 'bilibili', name: 'bilibili', id: site('b23.tv') ? '' : second };
  }
  if ((site('vimeo.com') && /^\d+$/.test(first)) ||
      (site('douyin.com') && first === 'video' && second) || site('v.douyin.com') && first ||
      /\.(mp4|webm|m4v|m3u8|mov|ogv|mkv)$/i.test(url.pathname)) {
    return { provider: 'video', name: url.hostname, id: '' };
  }
}
