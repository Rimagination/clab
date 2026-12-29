import { lstat, open } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { Parser } from 'htmlparser2';
import { resolveInside } from '../server/fs.js';
import type { DeliveryWindow } from '../shared/chat-files.js';

export type PreviewAssets = Map<string, { type: string; data: Uint8Array }>;

const imageTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['avif', 'image/avif'], ['svg', 'image/svg+xml'], ['bmp', 'image/bmp'],
]);

// Only static declarations in the selected document can add files to the snapshot.
// In particular, never use a path supplied by a running page to read from disk.
export function previewReferences(data: Uint8Array) {
  const refs = new Map<string, { file: string; type: string }>();
  const parser = new Parser({
    onopentag(tag, attrs) {
      const style = tag === 'link' && attrs.rel?.toLowerCase() === 'stylesheet';
      if (refs.size >= 128 || (!style && tag !== 'script' && tag !== 'img')) return;
      const src = (style ? attrs.href : attrs.src)?.trim();
      if (!src || src.length > 4096 || /^[/\\]|[\\:\x00-\x1f]/.test(src)) return;
      let file: string;
      try {
        file = decodeURIComponent(src.split(/[?#]/, 1)[0]);
      } catch { return; }
      if (/[\\:\x00-\x1f]/.test(file) || file.split('/').some(part =>
        !part || (part !== '.' && (part.startsWith('.') || /[. ]$/.test(part))))) return;
      const ext = /\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase();
      const type = tag === 'img' && ext ? imageTypes.get(ext)
        : style && ext === 'css' ? 'text/css'
        : tag === 'script' && (ext === 'js' || ext === 'mjs') ? 'text/javascript' : undefined;
      if (!type) return;
      const url = new URL(src, 'https://preview.invalid/');
      refs.set(url.pathname + url.search, { file, type });
    },
  });
  parser.end(new TextDecoder().decode(data));
  return refs;
}

export async function readPreviewAssets(root: string, refs: ReturnType<typeof previewReferences>, delivery?: DeliveryWindow) {
  const assets: PreviewAssets = new Map();
  let remaining = 64 * 1024 * 1024;
  for (const [url, { file, type }] of refs) {
    const checked = resolveInside(root, file);
    if ('error' in checked || relative(root, checked.rootReal) || relative(join(checked.rootReal, file), checked.abs)) continue;
    try {
      // Reject special files before opening (e.g. a FIFO could otherwise block indefinitely).
      const before = await lstat(checked.abs);
      if (!before.isFile() || before.nlink !== 1 || before.size > remaining) continue;
      const handle = await open(checked.abs, 'r');
      try {
        const stat = await handle.stat();
        if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1 || stat.size > remaining) continue;
        // A temporary HTML document does not authorize pre-existing files in the temp tree.
        if (delivery && !(stat.birthtimeMs > 0 && Math.floor(stat.birthtimeMs) >= delivery.started &&
          Math.floor(Math.max(stat.birthtimeMs, stat.mtimeMs)) <= delivery.ended)) continue;
        const data = await handle.readFile();
        if (data.length !== stat.size) continue;
        remaining -= data.length;
        assets.set(url, { type, data });
      } finally {
        await handle.close();
      }
    } catch {
      // An unreadable dependency must not prevent the rest of the document from loading.
    }
  }
  return assets;
}
