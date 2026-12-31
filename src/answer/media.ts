import { api } from '../api';

export type ChatFileLocation = { image?: Blob; video?: boolean; path: string; relative: string | null; size: number; sessionId: string };
export const ATTACH_CHAT_FILE = 'clab:attach-chat-file';

type Citation = { messageId: string; source: string };
type DesktopFile = {
  chatFileAction?(id: string, source: string, action: 'read-image' | 'locate' | 'external-media'):
    Promise<false | true | ChatFileLocation | { bytes: Uint8Array<ArrayBuffer>; type: string }>;
};

function desktopFile({ messageId, source }: Citation, action: 'read-image' | 'locate' | 'external-media') {
  return (window as Window & { clab?: DesktopFile }).clab?.chatFileAction?.(messageId, source, action);
}

// Called only by explicit file actions. Background probes and thumbnails keep
// using the normal HTTP permissions even during a click elsewhere in the UI.
export async function readChatImage(citation: Citation) {
  const result = await desktopFile(citation, 'read-image');
  if (result && typeof result === 'object' && 'bytes' in result && result.type.startsWith('image/')) {
    return new Blob([result.bytes], { type: result.type });
  }
  throw Error('Image unavailable');
}

export async function locateChatFile(url: string, citation: Citation): Promise<ChatFileLocation> {
  const response = await api.get(url + '&locate=1');
  if (response.ok) return response.json();
  if (response.status === 403 || response.status === 404) {
    const result = await desktopFile(citation, 'locate');
    if (result && typeof result === 'object' && 'path' in result) return result;
  }
  throw Error('File unavailable');
}

export async function openExternalMedia(citation: Citation) {
  return await desktopFile(citation, 'external-media') === true;
}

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
