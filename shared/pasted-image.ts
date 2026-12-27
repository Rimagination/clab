export const MAX_PASTED_IMAGE_BYTES = 32 * 1024 * 1024;
export const CHAT_ATTACHMENT_IMAGE_DIRECTORY = 'chat-attachments';
export const LEGACY_PASTED_IMAGE_DIRECTORY = 'clab-paste';
export const CHAT_ATTACHMENT_SEPARATOR = '\n\n[附件]\n';
export const CHAT_ATTACHMENT_ONLY_PROMPT = '请查看以下附件';

export const PASTED_IMAGE_EXTENSIONS = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/bmp', 'bmp'],
]);

export const CHAT_ATTACHMENT_IMAGE_ROUTE = '/api/chat/attachment-image';

export function attachmentImageDirectory(file: string): string | undefined {
  if (/^[a-f0-9]{32}\.(?:png|jpe?g|gif|webp|bmp)$/.test(file)) return CHAT_ATTACHMENT_IMAGE_DIRECTORY;
  if (/^paste-(?:\d{10,16}-[a-z0-9]{1,6}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(?:png|jpe?g|gif|webp|bmp)$/.test(file)) {
    return LEGACY_PASTED_IMAGE_DIRECTORY;
  }
}

export function splitChatAttachmentPaths(content: string) {
  const marker = content.lastIndexOf(CHAT_ATTACHMENT_SEPARATOR);
  if (marker < 0) return undefined;
  const lines = content.slice(marker + CHAT_ATTACHMENT_SEPARATOR.length).split(/\r?\n/);
  if (lines.some(line => !line.startsWith('- ') || !line.slice(2).trim())) return undefined;

  const text = content.slice(0, marker);
  return { text: text === CHAT_ATTACHMENT_ONLY_PROMPT ? '' : text, paths: lines.map(line => line.slice(2)) };
}

export function chatAttachmentImageUrl(path: string): string | undefined {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) ?? '';
  const directory = attachmentImageDirectory(name);
  return directory && parts.at(-2) === directory ? `${CHAT_ATTACHMENT_IMAGE_ROUTE}/${name}` : undefined;
}

export function splitChatAttachments(content: string) {
  const split = splitChatAttachmentPaths(content);
  if (!split) return undefined;
  const files = split.paths.map(path => {
    const parts = path.split(/[\\/]/).filter(Boolean);
    const name = parts.at(-1) ?? path;
    return { name, imageUrl: chatAttachmentImageUrl(path) };
  });
  return { text: split.text, files };
}
