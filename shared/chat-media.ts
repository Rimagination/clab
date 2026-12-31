// Imported messages have a conversation key and sequence, but no live Clab message row.
export const LIBRARY_FILE_PREFIX = 'library-file:';

/** A local file reference may be relative to the workspace, absolute, or a file URL. */
export function chatLocalFile(source: string): string | undefined {
  if (typeof source !== 'string' || !source || source.length > 4096) return;
  const fileUrl = /^file:\/\/\//i.test(source);
  if (fileUrl && /[?#]/.test(source)) return;
  let file: string;
  try {
    // An unescaped percent is legal in a plain filename ("100% 完成.png").
    const encoded = fileUrl ? source.slice(7) : source.replace(/%(?![a-f\d]{2})/gi, '%25');
    file = decodeURIComponent(encoded).replace(/\\/g, '/');
  } catch {
    return;
  }
  // Desktop Markdown also uses /D:/folder/file.png without the file: scheme.
  file = file.replace(/^\/(?=[A-Za-z]:\/)/, '');
  const withoutDrive = file.replace(/^[A-Za-z]:\//, '');
  if (file.startsWith('//') || /[:\u0000-\u001f\u007f]/u.test(withoutDrive) || file.split('/').includes('..')) return;
  return file.replace(/\/+(?:\.\/+)*/g, '/').replace(/^\.\//, '').replace(/^[a-z]:\//, drive => drive.toUpperCase());
}

export const CHAT_DOCUMENT_PATH = '/api/chat/document';

/** Source references are opened as text or in an editor, never executed by the shell. */
export function isCodeFile(file: string): boolean {
  return /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|scss|less|py|pyi|ipynb|r|rmd|qmd|rs|go|java|kt|swift|m|mm|c|cpp|cc|h|hpp|cs|rb|php|sql|lua|dart|scala|toml|ya?ml|xml|ini|gradle|sh|ps1)$/i.test(file);
}

export function documentExtension(file: string): string | undefined {
  if (isCodeFile(file)) return file.split('.').at(-1)?.toLowerCase();
  return /\.(pdf|xlsx?|csv|tsv|docx?|pptx?|odt|ods|odp|rtf|pages|numbers|md|markdown|txt|tex|html?|json|jsonl|log|epub|zip|7z|rar|tar|gz|tgz|bz2|xz|parquet|geojson|gpx|kml|tiff?|heic|psd|mov|mkv|avi|wmv|flv|m4b|wma)$/i.exec(file)?.[1].toLowerCase();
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

/** Keep the original URI for the message check, and the decoded name for display and deduplication. */
export function localFileReferences(line: string, resolve: (source: string) => string | undefined) {
  if (/^(?: {4}|\t)/.test(line) || !line.includes('](')) return [];
  const references = [];
  const links = /(\x60+)(.*?)\1|(?<!\\)(!?)\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|((?:[^\s()<>]|\([^()\s]*\))+|(?:file:\/\/\/|[a-z]:[\\/]|\.?[\\/])(?:[^()[\]<>"\r\n]|\([^()\r\n]*\))+?))(?:\s+["'][^"'\r\n]*["'])?\s*\)/gi;
  for (const match of line.matchAll(links)) {
    const source = match[5] ?? match[6];
    const file = source && resolve(source);
    if (file) references.push({
      source, file, embed: !!match[3], alt: match[4].trim() || file.split('/').at(-1) || '',
      from: match.index, to: match.index + match[0].length,
    });
  }
  return references;
}

/** Match a complete source location, without treating a line number as part of the filename. */
export function fileLocation(source: string) {
  const location = /^(.*?)(?:#L(\d+)(?:C\d+)?(?:-L?\d+)?|:(\d+)(?::\d+)?(?:-\d+)?)$/i.exec(source);
  if (location && (isCodeFile(location[1]) ||
      /\.(?:md|markdown|txt|jsonl?|geojson|html?|svg|csv|tsv|log|tex|f90|ino)$/i.test(location[1]))) {
    return { source: location[1], line: Number(location[2] || location[3]) };
  }
  return { source };
}

/** Also recognize bare paths and single path literals. Skip links, markup, commands and URLs as units. */
export function answerFileReferences(line: string, resolve: (source: string) => string | undefined) {
  if (/^(?: {4}|\t)/.test(line)) return [];
  if (!line.includes('.') && !line.includes('](')) return [];
  const refs = [];
  const tokens = /(`+)(.*?)\1|(!?)\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|((?:[^\s()<>]|\([^()\s]*\))+|(?:file:\/\/\/|[a-z]:[\\/]|\.?[\\/])(?:[^()[\]<>"\r\n]|\([^()\r\n]*\))+?))(?:\s+["'][^"'\r\n]*["'])?\s*\)|(?:https?:\/\/|www\.)[^\s<>，。；]+|<[^>]+>|(?<![\w./\\@%:=?-])((?:file:\/\/\/(?:[a-z]:\/)?|[a-z]:[\\/]|\.?[\\/])?[\w.%@+~\u3400-\u9fff/\\-]+\.[a-z0-9]{1,10}(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?)?)(?=$|[\s,;:!?，。；、！？：）】》”」*"'`)]|\.(?:\s|$))/gi;
  for (const m of line.matchAll(tokens)) {
    const raw = m[5] ?? m[6] ?? m[2] ?? m[7]?.replace(/^(?:请)?(?:点击打开|打开文件|点击查看|打开|查看|已生成|请看|见)(?=[a-z0-9_.-])/i, '');
    if (!raw || m[3] || raw.length > 4096) continue;
    const explicit = m[4] !== undefined;
    if (!explicit) {
      if (/^(?:node|next|vue|react|nuxt|three|express)\.js$/i.test(raw) ||
        /^(?:[\w-]+\.)+(?:org|com|net|io|dev|cn|edu|ai|app)\//i.test(raw) ||
        /[|<>"`*]/.test(raw) || /^(?:sudo\s+)?(?:npm|npx|node|python\d*|git|cat|cd|pip|bash|sh|pwsh|source|curl|wget|run|rm|echo|ls|cp|mv|touch|code|open|start|pnpm|yarn|bun|deno)\s/i.test(raw)) continue;
      const before = line.slice(Math.max(0, m.index! - 120), m.index);
      if (/(?:^|[\s，。；：])(?:npm|npx|node|python\d*|git|cat|cd|pip|bash|sh|pwsh|source|curl|wget|run|rm)\s+[^，。；：,;]*$/i.test(before)) continue;
    }
    const { source, line: lineNumber } = fileLocation(raw);
    const file = resolve(source);
    if (!file) continue;
    refs.push({ source, file, explicit, line: lineNumber, alt: m[4]?.replace(/\*\*/g, '').trim() || raw,
      from: m.index! + (m[7] ? m[7].length - raw.length : 0), to: m.index! + m[0].length });
  }
  return refs;
}

// Share fence parsing with the renderer, including optional language metadata.
export function isFenceLine(line: string) {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null;
  return { marker: match[1], size: match[1].length, info: match[2].trim().split(/\s+/, 1)[0].toLowerCase() };
}

export function isClosingFence(line: string, marker: string, size: number) {
  const match = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return !!match && match[1][0] === marker[0] && match[1].length >= size;
}

export function* chatProseLines(text: string) {
  let fence: ReturnType<typeof isFenceLine> = null;
  for (const line of text.split('\n')) {
    if (fence) {
      if (isClosingFence(line, fence.marker, fence.size)) fence = null;
      continue;
    }
    fence = isFenceLine(line);
    if (!fence) yield line;
  }
}

export function citesChatDocument(text: string, source: string, resolve = chatDocumentFile, mediaEmbed = false): boolean {
  const file = resolve(source);
  if (!file) return false;
  for (const line of chatProseLines(text)) {
    if (mediaEmbed && line.includes('![') && chatFileLink(line, resolve)?.file === file) return true;
    if (answerFileReferences(line, resolve).some(link => link.file === file)) return true;
  }
  return false;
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
