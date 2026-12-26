import { unlinkSync } from 'node:fs';
import { materialize, parseFiles } from './guest-links.js';
import type { GuestUpload } from '../shared/guest.js';

// Encrypted Connect frames and direct JSON requests share the same small chunk limit.
// Keep at most one pending batch per device. No client-supplied filesystem paths.
export function phoneUploads() {
  const batches = new Map<string, { id: string; data: string; timer: NodeJS.Timeout }>();
  function discard(device: string) {
    clearTimeout(batches.get(device)?.timer);
    batches.delete(device);
  }
  function chunk(device: string, input: Record<string, unknown>) {
    const { batch, offset, data } = input;
    if (typeof batch !== 'string' || !/^[a-f0-9]{32}$/.test(batch) ||
      typeof data !== 'string' || !data || Buffer.byteLength(data) > 96000) return;
    if (offset === 0) {
      discard(device);
      if (batches.size >= 12) return;
      batches.set(device, { id: batch, data: '', timer: setTimeout(() => discard(device), 300_000).unref() });
    }
    const entry = batches.get(device);
    if (!entry || entry.id !== batch || entry.data.length !== offset || entry.data.length + data.length > 14_000_000) return;
    entry.data += data;
    return { offset: entry.data.length };
  }
  async function submit<T>(device: string, batch: unknown, text: string, send: (message: string) => Promise<T>) {
    if (batch === undefined) return send(text);
    const entry = batches.get(device);
    if (!entry || entry.id !== batch) throw Error('Missing upload');
    discard(device);
    const files = parseFiles(JSON.parse(entry.data) as GuestUpload[]);
    if (!files?.length) throw Error('Invalid files');
    const created: string[] = [];
    let message: string;
    try { message = materialize({ files, text }, created, '手机'); }
    catch (e) {
      for (const file of created) { try { unlinkSync(file); } catch {} }
      throw e;
    }
    // After dispatch a missing receipt does not mean the host rejected the message.
    return send(message);
  }
  return { chunk, submit, discard, clear() { for (const key of batches.keys()) discard(key); } };
}
