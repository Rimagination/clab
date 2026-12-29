import { cacheGeneratedPng, type CachedImage } from '../../image-store.js';
import { imagesDir } from '../../paths.js';
import type { AgentEvent } from '../types.js';

/** One collector per turn. Keep binary results out of the trace and finish saving before done. */
export class CodexImages {
  private pending = new Map<string, Promise<CachedImage | null>>();

  collect(item: unknown) {
    if (!item || typeof item !== 'object') return;
    const { type, id, result, status, error, failure } = item as Record<string, unknown>;
    if (type !== 'imageGeneration' && type !== 'image_generation' && type !== 'image_generation_call') return;
    if (status !== 'completed' || error || failure || typeof result !== 'string' ||
        typeof id !== 'string' || !id || this.pending.has(id)) return;
    this.pending.set(id, cacheGeneratedPng(result, imagesDir));
  }

  async deliver(emit: (event: AgentEvent) => void) {
    const seen = new Set<string>();
    for (const [id, pending] of this.pending) {
      const image = await pending;
      if (!image) {
        emit({ type: 'note', level: 'warn', text: 'Codex 返回了图片，但 Clab 未能保存。' });
      } else if (!seen.has(image.file)) {
        seen.add(image.file);
        emit({ type: 'artifact', id: `codex-image-${id}`, name: image.file,
          mediaType: 'image/png', uri: `/api/images/${image.file}` });
      }
    }
    this.pending.clear();
  }
}
