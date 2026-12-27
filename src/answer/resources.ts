import { chatAudioMime, documentExtension, isCodeFile } from '../../shared/chat-media';
import { chatFileTarget } from '../../shared/chat-files';
import { videoSource } from '../../shared/video-preview';
import type { AnswerLinkItem } from './renderPlan';

function mediaExtension(type = '') {
  if (type === 'application/pdf') return 'pdf';
  if (type === 'text/csv') return 'csv';
  if (/spreadsheetml|ms-excel/.test(type)) return 'xlsx';
  if (/wordprocessingml|msword/.test(type)) return 'docx';
  if (/presentationml|ms-powerpoint/.test(type)) return 'pptx';
}

export function resourceInfo(item: AnswerLinkItem) {
  const url = item.localFile ? null : new URL(item.url);
  const path = item.localFile ?? url!.pathname;
  const host = url?.hostname ?? '';
  const site = (name: string) => host === name || host.endsWith('.' + name);
  const filename = path.split('/').pop() ?? '';
  let decoded = filename;
  try { if (url) decoded = decodeURIComponent(filename); } catch { /* Keep malformed escapes verbatim. */ }
  const local = item.localFile && chatFileTarget(item.url)?.kind;
  const audio = local ? local === 'audio' : chatAudioMime(decoded) || item.mediaType?.startsWith('audio/');
  const image = local === 'image';
  const movie = local === 'video';
  const ext = (image || movie || local === 'audio' ? decoded.split('.').pop()?.toLowerCase() : undefined) ?? documentExtension(decoded) ?? mediaExtension(item.mediaType) ??
    (audio ? chatAudioMime(decoded) ? decoded.split('.').at(-1) : 'audio' : undefined) ??
    (site('arxiv.org') && path.startsWith('/pdf/') ? 'pdf' : undefined);
  const video = !ext && url ? videoSource(url) ?? (item.mediaType?.startsWith('video/')
    ? { provider: 'video', name: host, id: '' } : undefined) : undefined;
  const kind = image ? 'image' : video || movie ? 'video' : item.localFile && isCodeFile(decoded) ? 'code' : audio ? 'audio' : !ext ? 'web' : ext === 'pdf' ? 'pdf'
    : /^(xls|csv|tsv|ods|numbers)/.test(ext) ? 'sheet' : /^(ppt|odp)/.test(ext) ? 'slides'
    : /^(md|markdown|txt|tex|html?|json)$/.test(ext) ? 'text'
    : /^(zip|7z|rar|tar|gz|tgz|bz2|xz)$/.test(ext) ? 'archive' : 'document';
  const brand = ext ? '' : site('arxiv.org') ? 'arXiv' : site('36kr.com') ? '36氪'
    : site('cloud.tencent.com') ? '腾讯云' : site('github.com') ? 'GitHub' : '';
  const bare = !item.label || item.label === item.url;
  const title = bare ? ext && decoded ? decoded : (url?.host ?? '') + (path === '/' ? '' : path) : item.label;
  const source = item.localFile ? filename : item.host;
  return { ...item, kind, video, brand, bare, title, source, format: ext === 'markdown' ? 'MD' : ext?.toUpperCase() };
}

export type Resource = ReturnType<typeof resourceInfo>;
