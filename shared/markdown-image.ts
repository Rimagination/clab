import { answerFileReferences, chatLocalFile, chatProseLines, localFileReferences } from './chat-media.js';

export const CHAT_IMAGE_PATH = '/api/chat/image';

// Agents sometimes omit angle brackets around local screenshot paths with spaces.
// Keep the match on one complete embed so adjacent images cannot become one path.
export const MARKDOWN_IMAGE_LINE = /^[ \t]{0,3}!\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|((?:[^\s()<>]|\([^()\r\n]*\))+|[^<>\[\]"\r\n]+?\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)))(?:\s+["'][^"'\r\n]*["'])?\s*\)[ \t\r]*$/i;

export function chatImageFile(source: string): string | undefined {
  const file = chatLocalFile(source);
  if (file && /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(file)) return file;
}

/** The book viewer maps its drafts' relative visuals directory onto the project. */
export function manuscriptImageFile(source: string) {
  return chatImageFile(source.replace(/^\.\.[\\/]visuals[\\/]/, 'visuals/'));
}

/** Recognize local Markdown links and image embeds while skipping inline code. */
export function localImageReferences(line: string) {
  return localFileReferences(line, chatImageFile);
}

/** Match inline links, path literals and embeds using the same paths as the viewer. */
export function citesChatImage(text: string, source: string): boolean {
  const file = chatImageFile(source);
  for (const line of chatProseLines(text)) {
    const embed = MARKDOWN_IMAGE_LINE.exec(line.replace(/^[ \t]*\[P\d{2,}\][ \t]+/, ''));
    if (embed) {
      const raw = embed[2] ?? embed[3];
      // The library's book viewer also supports an exact ../visuals/ reference.
      if (raw === source || (file && chatImageFile(raw) === file)) return true;
    }
    if (file && (answerFileReferences(line, chatImageFile).some(ref => ref.file === file) ||
        localImageReferences(line).some(ref => ref.embed && ref.file === file))) return true;
  }
  return false;
}

export function codexImageTags() {
  return /<image\b[^>]*\bpath="([^"\r\n]+)"[^>]*>[ \t\r\n]*<\/image>/gi;
}
