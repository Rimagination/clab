import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { LocalUsageState } from '../../shared/usage-dashboard.js';
import { dataDirPath } from '../paths.js';
import { getMeta, libraryDb, setMeta } from './store.js';
import { runUsageImport, syncInProgress } from './importers.js';

// Embedded by the Electron build. Existing installations update only
// app.asar, so they cannot rely on a newly added unpacked worker file.
declare const __CLAB_USAGE_WORKER__: string;
const pending = 'usage:first-import-pending';
let running: Promise<void> | undefined;
let state: LocalUsageState | undefined;

function hasHistory() {
  return existsSync(path.join(dataDirPath, 'library.db')) &&
    (!!libraryDb().prepare("SELECT 1 FROM conv WHERE source <> 'own' LIMIT 1").get() ||
      !!libraryDb().prepare("SELECT 1 FROM sqlite_master WHERE name='usage_files'").get() &&
      !!libraryDb().prepare("SELECT 1 FROM usage_files WHERE data <> '[]' LIMIT 1").get());
}

export function usageState(): LocalUsageState {
  if (running) return state === 'initializing' || state === 'backfilling' ? state : 'syncing';
  if (syncInProgress()) return 'syncing';
  if (state === 'partial' || state === 'failed') return state;
  return hasHistory() ? 'ready' : state === 'empty' ? 'empty' : 'available';
}

// In Electron keep large SQLite scans and transcript decompression off the
// server thread. A source checkout can use the same importer without a build.
function execute(initialize: boolean, review = false, receipts = false) {
  if (typeof __CLAB_USAGE_WORKER__ === 'undefined') return runUsageImport(initialize, review, receipts);
  return new Promise<boolean>((resolve, reject) => {
    const worker = new Worker(__CLAB_USAGE_WORKER__, {
      eval: true, workerData: { initialize, review, receipts, dataDirPath, home: homedir() },
    });
    let result: boolean | undefined;
    worker.once('message', (done: boolean) => { result = done; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && typeof result === 'boolean') resolve(result);
      else reject(new Error('Local usage import interrupted'));
    });
    worker.unref();
  });
}

export function waitForUsageImport() {
  return running;
}

// Explicit native-review consent allows discovery, unlike normal usage backfills.
export async function refreshReviewLibrary() {
  while (running) await running;
  if (syncInProgress()) return false;
  const job = execute(false, true);
  running = job.then(() => {}, () => {});
  try { return await job; }
  finally { running = undefined; }
}

// In the usage dashboard only the explicit button grants discovery.
// A restart resumes an interrupted first import. Normal upgrades never
// append, replace, prune or promote chats.
export function beginUsageImport(userInitiated = false): LocalUsageState {
  if (running || syncInProgress()) return usageState();
  if (!userInitiated && !existsSync(path.join(dataDirPath, 'library.db'))) return 'available';
  const known = hasHistory();
  const previous = getMeta(pending);
  const resume = previous === '1' || userInitiated && previous === 'retry';
  if (!known && !resume && !userInitiated) return 'available';
  const initialize = resume || !known;
  if (initialize) setMeta(pending, '1');
  state = initialize ? 'initializing' : 'backfilling';
  running = Promise.resolve().then(() => execute(initialize, false, userInitiated || resume)).then(complete => {
    if (initialize) setMeta(pending, complete ? '0' : 'retry');
    state = complete ? (hasHistory() ? 'ready' : 'empty') : 'partial';
  }).catch(() => {
    state = 'failed';
    console.warn('[Library] 本机用量初始化中断，可以重试');
  }).finally(() => { running = undefined; });
  return state;
}

export function startUsageBackfill(delayMs = 15_000) {
  const timer = setTimeout(() => {
    if (state || syncInProgress()) return;
    try { beginUsageImport(); }
    catch { state = 'failed'; }
  }, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}
