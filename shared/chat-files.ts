import { CHAT_AUDIO_PATH, CHAT_DOCUMENT_PATH, chatAudioFile, chatDocumentFile, chatLocalFile } from './chat-media.js';
import { CHAT_VIDEO_PATH, chatVideoFile } from './chat-video.js';
import { CHAT_IMAGE_PATH, chatImageFile } from './markdown-image.js';

// One mapping for Markdown, previews, native file operations and the HTTP routes.
// Keep the original source on the wire. A decoded filename must never be decoded again.
const targets = [
  { kind: 'image', endpoint: CHAT_IMAGE_PATH, resolve: chatImageFile },
  { kind: 'audio', endpoint: CHAT_AUDIO_PATH, resolve: chatAudioFile },
  { kind: 'video', endpoint: CHAT_VIDEO_PATH, resolve: chatVideoFile },
  { kind: 'document', endpoint: CHAT_DOCUMENT_PATH, resolve: chatDocumentFile },
] as const;

export const chatFileEndpoints = targets.map(target => target.endpoint);

export function chatFileTarget(source: string) {
  for (const target of targets) {
    const file = target.resolve(source);
    if (file) return { ...target, file, source };
  }
}

export type ChatFileTarget = NonNullable<ReturnType<typeof chatFileTarget>>;

// An explicit folder or unrecognized file may be selected in the file
// manager. Never add these to the readable or downloadable file types.
export const CHAT_REVEAL_PATH = '/api/chat/reveal';
export function desktopFileTarget(source: string) {
  const known = chatFileTarget(source);
  if (known) return known;
  const file = chatLocalFile(source);
  if (file && (/^(?:[a-z]:)?\/[^/]/i.test(file) || /^\.?[\\/]/.test(source) || file.endsWith('/'))) {
    return { kind: 'reveal' as const, endpoint: CHAT_REVEAL_PATH, resolve: chatLocalFile, file, source };
  }
}

/** The successful turn that produced a temporary HTML file and its local assets. */
export type DeliveryWindow = { started: number; ended: number };

export function chatFilePath(source: string) {
  return chatFileTarget(source)?.file;
}

export function chatFileUrl(messageId: string, source: string, kind?: ChatFileTarget['kind']) {
  const target = chatFileTarget(source);
  if (!target || !messageId || (kind && target.kind !== kind)) return;
  return target.endpoint + '?' + new URLSearchParams({ messageId, source });
}
