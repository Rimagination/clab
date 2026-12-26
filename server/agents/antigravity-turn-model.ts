import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Antigravity stores turn timestamps in the transcript and model IDs in the conversation DB.
// The known wire fields here are also documented by Magpie's native agy reader (calls_agy.go).
function field(bytes: Uint8Array | undefined, wanted: number): number | Buffer | undefined {
  if (!bytes) return;
  const input = bytes;
  let offset = 0;
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < input.length; shift += 7) {
      const byte = input[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
  }
  while (offset < bytes.length) {
    const tag = varint();
    if (!tag || !Number.isSafeInteger(tag)) return;
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      const value = varint();
      if (value === undefined) return;
      if (number === wanted) return Number.isSafeInteger(value) ? value : undefined;
    } else if (wire === 2) {
      const length = varint();
      if (length === undefined || !Number.isSafeInteger(length) || length > bytes.length - offset) return;
      if (number === wanted) return Buffer.from(bytes.buffer, bytes.byteOffset + offset, length);
      offset += length;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
    } else return;
  }
}

function nested(bytes: Uint8Array, outer: number, inner: number) {
  const value = field(bytes, outer);
  return Buffer.isBuffer(value) ? field(value, inner) : undefined;
}

export function readAntigravityTurnModel(id: string, started: number, ended: number,
  directory = path.join(os.homedir(), '.gemini', 'antigravity-cli')): string | undefined {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
  let db: DatabaseSync | undefined;
  try {
    const transcript = path.join(directory, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
    const file = fs.lstatSync(transcript);
    if (!file.isFile() || file.size > 8 * 1024 * 1024) return;
    const earliest = Math.floor(started / 1000) * 1000;
    let userIndex: number | undefined;
    const steps = new Set<number>();
    for (const line of fs.readFileSync(transcript, 'utf8').split('\n')) {
      if (!line.includes('PLANNER_RESPONSE') && !line.includes('USER_INPUT')) continue;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      const at = Date.parse(item?.created_at);
      if (!Number.isFinite(at) || at < earliest || at > ended || !Number.isSafeInteger(item.step_index)) continue;
      if (item.source === 'USER_EXPLICIT' && item.type === 'USER_INPUT') {
        if (userIndex !== undefined && userIndex !== item.step_index) return;
        userIndex = item.step_index;
      } else if (item.source === 'MODEL' && item.type === 'PLANNER_RESPONSE' && Number.isFinite(item.output_tokens)) {
        steps.add(item.step_index);
      }
    }
    if (userIndex === undefined) return;
    const boundary = userIndex;
    const eligible = [...steps].filter(index => index > boundary);
    if (!eligible.length) return;

    db = new DatabaseSync(path.join(directory, 'conversations', id + '.db'), { readOnly: true });
    const step = db.prepare('SELECT metadata FROM steps WHERE idx = ?');
    const generator = db.prepare('SELECT data FROM gen_metadata WHERE idx = ?');
    const models = new Set<string>();
    for (const index of eligible) {
      const record = step.get(index);
      if (!(record?.metadata instanceof Uint8Array)) return;
      const generatorId = nested(record.metadata, 20, 3) ?? 0;
      if (typeof generatorId !== 'number') return;
      const entry = generator.get(generatorId);
      if (!(entry?.data instanceof Uint8Array)) return;
      const name = nested(entry.data, 1, 19);
      if (!Buffer.isBuffer(name) || name.length > 256) return;
      const model = name.toString('utf8');
      if (!/^[a-z0-9][a-z0-9._:/-]*$/i.test(model)) return;
      models.add(model);
      if (models.size > 1) return;
    }
    return models.values().next().value;
  } catch { /* Older native conversations may not store a model. */ }
  finally { db?.close(); }
}
