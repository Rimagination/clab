import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Release WAL handles before the fixture deletes its own mkdtemp directory.
// Importing any server module before setting CLAB_DATA_DIR would open the real profile.
export async function closeTestDatabases(directory) {
  const root = path.resolve(directory);
  const relative = path.relative(tmpdir(), root);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
      !process.env.CLAB_DATA_DIR || path.resolve(process.env.CLAB_DATA_DIR) !== root) {
    throw new Error('Unexpected test profile');
  }
  if (!existsSync(path.join(root, 'chat.db'))) return;
  const db = await import('../../server/db.ts');
  if (db.dataDirPath !== root) throw new Error('Test profile changed');
  if (existsSync(path.join(root, 'kb.sqlite'))) (await import('../../server/kb/store.ts')).closeKbDb();
  if (existsSync(path.join(root, 'library.db'))) (await import('../../server/library/store.ts')).libraryDb().close();
  if (existsSync(path.join(root, 'memory.db'))) (await import('../../server/memstore/store.ts')).memDb().close();
  db.default.close();
}
