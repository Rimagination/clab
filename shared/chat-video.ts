import { chatFileLink, chatLocalFile } from './chat-media.js';

export const CHAT_VIDEO_PATH = '/api/chat/video';

export function chatVideoMime(path: string): string | undefined {
  if (/\.(?:mp4|m4v)$/i.test(path)) return 'video/mp4';
  if (/\.webm$/i.test(path)) return 'video/webm';
  if (/\.ogv$/i.test(path)) return 'video/ogg';
}

export function chatVideoFile(source: string): string | undefined {
  const file = source.length <= 2048 ? chatLocalFile(source) : undefined;
  if (file && chatVideoMime(file)) return file;
}

/** A file link can be the entire line or follow a short deliverable label in a list. */
export function chatVideoLink(line: string): { source: string; label: string; note?: string } | undefined {
  return chatFileLink(line, chatVideoFile);
}
