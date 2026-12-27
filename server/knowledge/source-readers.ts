import path from 'node:path';
import { stat } from 'node:fs/promises';
import { readBibliography } from './source-bibliography.js';
import { readSourceFolder } from './source-files.js';
import { readNotion } from './source-notion.js';
import { readZotero } from './source-zotero.js';
import type { ConnectedSource, SourceRecord, SourceWarning } from './source-utils.js';

// Bindings come exclusively from the user's configured source list. A search
// string must never be interpreted as a file path or passed to this reader.
export async function* readConnectedSource(source: ConnectedSource, signal?: AbortSignal, onWarning?: SourceWarning): AsyncGenerator<SourceRecord> {
  signal?.throwIfAborted();
  if (source.kind === 'onenote' || source.kind === 'feishu') {
    const { readOneNote, readFeishu } = await import('./source-notes.js');
    if (source.kind === 'onenote') yield* readOneNote(source.path, signal);
    else yield await readFeishu(source.path, signal);
    return;
  }
  if (!path.isAbsolute(source.path)) throw new Error('资料源需要绝对路径');
  switch (source.kind) {
    case 'zotero':
      yield* readZotero(source.path, signal, onWarning);
      break;
    case 'notion': {
      const file = (await stat(source.path)).isDirectory() ? path.join(source.path, 'notion.db') : source.path;
      yield* readNotion(file, signal);
      break;
    }
    case 'folder':
    case 'obsidian':
      yield* readSourceFolder(source.path, source.kind === 'obsidian', signal, onWarning);
      break;
    case 'endnote':
    case 'citavi':
    case 'mendeley':
      yield* readBibliography(source.path, source.kind, signal, onWarning);
      break;
    default: throw new Error('不支持的资料来源 ' + source.kind);
  }
}
