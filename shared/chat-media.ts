/** A local file reference may be relative to the workspace, absolute, or a file URL. */
export function chatLocalFile(source: string): string | undefined {
  if (!source || source.length > 4096) return;
  const fileUrl = /^file:\/\/\//i.test(source);
  if (fileUrl && /[?#]/.test(source)) return;
  let file: string;
  try {
    file = decodeURIComponent(fileUrl ? source.slice(7) : source).replace(/\\/g, '/');
  } catch {
    return;
  }
  if (fileUrl) file = file.replace(/^\/(?=[A-Za-z]:\/)/, '');
  const withoutDrive = file.replace(/^[A-Za-z]:\//, '');
  if (!file.startsWith('//') && !/[:\u0000-\u001f\u007f]/u.test(withoutDrive) &&
      !file.split('/').includes('..')) return file;
}

export const CHAT_DOCUMENT_PATH = '/api/chat/document';

export function documentExtension(file: string): string | undefined {
  return /\.(pdf|xlsx?|csv|tsv|docx?|pptx?|odt|ods|odp|rtf|pages|numbers|md|markdown|txt|tex|html?|json|zip|7z|rar|tar|gz)$/i.exec(file)?.[1].toLowerCase();
}

export function chatDocumentFile(source: string): string | undefined {
  const file = chatLocalFile(source);
  return file && documentExtension(file) ? file : undefined;
}

/** Parse an entire deliverable line, including a list prefix, optional label and note. */
export function chatFileLink(line: string, resolve: (source: string) => string | undefined) {
  const match = /^[ \t]{0,3}(?:(?:[-+*]|\d{1,3}[.)])[ \t]+)?(?:\*\*[^*\r\n]{1,100}\*\*[ \t]*[:：]?[ \t]*)?!?\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s()<>]+))(?:\s+["'][^"']*["'])?\s*\)(?:[ \t]*(?:（([^）\r\n]{1,120})）|\(([^()\r\n]{1,120})\)))?[ \t\r]*$/.exec(line);
  if (!match) return;
  const [, label, bracketed, bare, noteZh, noteEn] = match;
  const source = bracketed ?? bare;
  const file = resolve(source);
  if (file) return { source, file, label: label.replace(/\*\*/g, '').trim() || file.split('/').at(-1) || '', note: (noteZh ?? noteEn)?.trim() };
}

export function chatDocumentLink(line: string) {
  return chatFileLink(line, chatDocumentFile);
}

export const CHAT_AUDIO_PATH = '/api/chat/audio';

const audioTypes = new Map([
  ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['flac', 'audio/flac'], ['m4a', 'audio/mp4'],
  ['aac', 'audio/aac'], ['ogg', 'audio/ogg'], ['oga', 'audio/ogg'], ['opus', 'audio/ogg'], ['weba', 'audio/webm'],
]);

export function chatAudioMime(path: string) {
  return audioTypes.get(/\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? '');
}

export function chatAudioFile(source: string) {
  const file = chatLocalFile(source);
  return file && chatAudioMime(file) ? file : undefined;
}

export function chatAudioLink(line: string) {
  return chatFileLink(line, chatAudioFile);
}
