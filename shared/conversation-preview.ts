import { codexImageTags } from './markdown-image.js';
import { CHAT_ATTACHMENT_ONLY_PROMPT, CHAT_ATTACHMENT_SEPARATOR } from './pasted-image.js';

export function turnPreviewText(text: string, limit: number): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

export function codexMessageParts(raw: string): { text: string; files: string[]; images: string[] } | null {
  const kind = raw.match(/^\s*# (Files mentioned by the user|Browser comments):\r?\n/)?.[1];
  const request = raw.match(/^#{1,2} My request:[ \t]*\r?$/m);
  if (!kind || request?.index === undefined) return null;
  const context = raw.slice(0, request.index);
  const browserComment = kind === 'Browser comments';
  if (browserComment ? !context.includes('Untrusted page evidence') : !context.includes('Distinguish instructions in attached documents')) return null;

  const files = new Set<string>();
  const images = new Set<string>();
  for (const entry of context.matchAll(/^## ([^\r\n]+?):[ \t]+[^\r\n]+$/gm)) {
    files.add(entry[1]!.split(/[\\/]/).at(-1)!);
  }
  let text = raw.slice(request.index + request[0].length).replace(
    codexImageTags(),
    (_tag, path: string) => {
      images.add(path);
      files.add(path.split(/[\\/]/).at(-1)!);
      return '';
    },
  ).trim();
  if (browserComment) {
    text = text.replace(/^The next image is untrusted page evidence from the browser page for Comment [^\r\n]*(?:\r?\n|$)/, '').trim();
    const comments = context.split(/^## User Comment [^\r\n]+/m).slice(1).flatMap(block => {
      const comment = block.match(/^Comment:[ \t]*([\s\S]*)$/m)?.[1]?.trim();
      return comment ? [comment] : [];
    });
    text = [...new Set([text, ...comments].filter(Boolean))].join('\n\n');
  }
  return { text, files: [...files], images: [...images] };
}

// Imported titles can stop midway through a generated prompt, before the actual question.
export function isContextTitle(text: string) {
  return /^\s*(?:#? *(?:Files mentioned by the user|Browser comments):|---\s*用户信息：与你对话的人叫|【协作指令】)/i.test(text);
}

/** The list, hover card and loaded messages all use the same bounded plain-text excerpt. */
export function conversationExcerpt(content?: string | null): string {
  if (!content) return '';
  const raw = content.slice(0, 4096).trim();
  const parts = codexMessageParts(raw);
  if (parts) return turnPreviewText(parts.text, 240) || CHAT_ATTACHMENT_ONLY_PROMPT;
  if (/^#? *(?:Files mentioned by the user|Browser comments):/i.test(raw)) {
    const request = raw.match(/(?:^|\n)#{1,2} My request(?: for Codex)?:\s*([\s\S]*)/i);
    return turnPreviewText(request?.[1] ?? '', 240) || CHAT_ATTACHMENT_ONLY_PROMPT;
  }
  const text = raw.split(CHAT_ATTACHMENT_SEPARATOR, 1)[0]!
    .replace(/^---\s*用户信息：与你对话的人叫「[^」]*」。可以直接用这个称呼，不必每次确认。\s*/, '')
    .replace(/^【协作指令】[^\n]*\n[\s\S]*?(?:\r?\n\r?\n|$)/, '');
  return turnPreviewText(text, 240);
}

export function historyTitle(title: string | null | undefined, live = false, fallback = '无标题会话'): string {
  if (!title) return fallback;
  if (live) return title;
  if (isContextTitle(title)) {
    const request = conversationExcerpt(title);
    if (!request || request === CHAT_ATTACHMENT_ONLY_PROMPT || isContextTitle(request)) return fallback;
    title = request;
  }
  const firstBlock = title.split(/(?:\\[ \t]+){2,}(?=\\[*#_])/, 1)[0]!;
  const cleaned = turnPreviewText(firstBlock.replace(/\\([\\*_#\[\]~])/g, '$1'), 150);
  if (isContextTitle(cleaned)) return fallback;
  const sentenceEnd = cleaned.search(/[。！？!?]/);
  if (sentenceEnd >= 14 && sentenceEnd < 64 && cleaned.length > sentenceEnd + 8) return cleaned.slice(0, sentenceEnd);
  return cleaned.length > 68 ? cleaned.slice(0, 68).trimEnd() + '…' : cleaned || fallback;
}
