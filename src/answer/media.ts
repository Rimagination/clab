import { api } from '../api';

export type ChatFileLocation = { image?: Blob; video?: boolean; path: string; relative: string | null; size: number; sessionId: string };
export const ATTACH_CHAT_FILE = 'clab:attach-chat-file';

export function mediaTime(seconds: number): string {
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const tail = String(total % 60).padStart(2, '0');
  return minutes < 60 ? minutes + ':' + tail
    : Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') + ':' + tail;
}

/** Native download links cannot attach the desktop API header. */
export async function saveChatFile(url: string, filename: string, type: string) {
  const response = await api.get(url);
  if (!response.ok || !response.headers.get('content-type')?.startsWith(type)) throw new Error('File unavailable');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await response.blob());
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}
