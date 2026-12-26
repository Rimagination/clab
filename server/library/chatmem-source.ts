import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataDirPath } from '../paths.js';

export function openChatmemDatabase(): DatabaseSync | null {
  const paths = process.env.CHATMEM_DB_PATH ? [process.env.CHATMEM_DB_PATH] : [
    path.join(dataDirPath, 'imports', 'chatmem-legacy.db'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ChatMem', 'chatmem.db'),
  ];
  for (const filename of paths) {
    if (!filename) continue;
    try { return new DatabaseSync(filename, { readOnly: true }); } catch { /* Try the next location. */ }
  }
  return null;
}
