import { execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { antigravityStore } from '../library/acp-history.js';
import { dataDirPath } from '../paths.js';

const exec = promisify(execFile);
const busy = 'Antigravity 桌面版或其他进程正在使用会话。请退出桌面版，等其他任务结束后重试。';
const invalid = 'Antigravity 桌面会话或工作目录已变化，请重新同步本机历史。';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// The desktop application doesn't take Clab's lock. Also check the actual
// writers, including an independently launched ACP using the desktop store.
export async function checkDesktopWriters(ownPid = 0) {
  const win = process.platform === 'win32';
  const args = win ? ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference='Stop'",
    "$p=Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe' OR Name='language_server.exe' OR Name='agy.exe'\"",
    "if($p | Where-Object { $_.ProcessId -ne " + Number(ownPid) + " -and (" +
      "$_.Name -eq 'Antigravity.exe' -or " +
      "($_.Name -eq 'language_server.exe' -and $_.ExecutablePath -like '*\\antigravity\\*') -or " +
      "($_.Name -eq 'agy.exe' -and $_.CommandLine -match 'app[-_]data[-_]dir[=\\s]+\"?antigravity(?:\"|\\s|$)')) }){ 'busy' }else{ 'idle' }",
  ].join(';')] : ['-axo', 'pid=,args='];
  let output: string;
  try {
    const file = win ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/ps';
    output = (await exec(file, args, { windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
  } catch { throw new Error('无法检查 Antigravity 桌面版是否已退出，已暂停续接。'); }
  if (win ? output !== 'idle' : output.split('\n').some(line => {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    return match && Number(match[1]) !== ownPid &&
      /(?:^|\/)antigravity(?:\.app\/|$|\s)|\/antigravity\/.*language_server|agy\s+acp\b.*app[-_]data[-_]dir[=\s]+antigravity(?:\s|$)/i.test(match[2]);
  })) throw new Error(busy);
}

function requireSpace(dir: string, bytes: number) {
  const { bavail, bsize } = fs.statfsSync(dir);
  if (bavail * bsize < bytes + 64 * 1024 * 1024) throw new Error('磁盘空间不足，无法安全备份 Antigravity 会话。请释放空间后重试。');
}

// SQLite's online backup includes committed WAL frames. Keep the last verified
// snapshot until its replacement has passed both SQLite and gzip checks.
async function snapshot(file: string, dir: string) {
  const tmp = path.join(dir, randomUUID() + '.tmp');
  const dst = path.join(dir, path.basename(file) + '.gz');
  const src = new DatabaseSync(file, { readOnly: true });
  try {
    const pages = Number(src.prepare('PRAGMA page_count').get()?.page_count);
    const size = Number(src.prepare('PRAGMA page_size').get()?.page_size);
    requireSpace(dir, 2 * pages * size);
    await backup(src, tmp);
    const saved = new DatabaseSync(tmp, { readOnly: true });
    try {
      if (saved.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('数据库完整性检查失败。');
    } finally { saved.close(); }
    const hash = createHash('sha256');
    const stream = fs.createReadStream(tmp);
    stream.on('data', chunk => hash.update(chunk));
    await pipeline(stream, createGzip({ level: 1 }), fs.createWriteStream(tmp + '.gz', { flags: 'wx', mode: 0o600 }));
    const verify = createHash('sha256');
    await pipeline(fs.createReadStream(tmp + '.gz'), createGunzip(), verify);
    if (!hash.digest().equals(verify.digest())) throw new Error('备份校验失败。');
    fs.renameSync(tmp + '.gz', dst);
  } finally {
    src.close();
    for (const name of [tmp, tmp + '-wal', tmp + '-shm', tmp + '.gz']) fs.rmSync(name, { force: true });
  }
}

function signature(files: string[]) {
  return files.flatMap(f => [f, f + '-wal']).map(f => {
    const s = fs.statSync(f, { throwIfNoEntry: false });
    // Opening a WAL database read-only can itself create a zero-byte WAL.
    if (!s || (f.endsWith('-wal') && !s.size)) return '';
    return [s.ino, s.size, s.mtimeMs].join(':');
  }).join('|');
}

function checkIndex(file: string, id: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT conversation_id, not_fully_idle, status FROM conversation_summaries WHERE app_data_dir='antigravity'").all();
    const target = rows.find(row => row.conversation_id === id);
    if (!target) throw new Error(invalid);
    if (target.not_fully_idle || target.status !== 'CASCADE_RUN_STATUS_IDLE') throw new Error(busy);
    // agy may prune index entries whose backing database is missing.
    for (const row of rows) {
      const key = String(row.conversation_id);
      if (!uuid.test(key) || !fs.lstatSync(path.join(path.dirname(file), 'conversations', key + '.db'), { throwIfNoEntry: false })?.isFile()) {
        throw new Error('Antigravity 桌面索引中存在缺失的会话文件，已停止续接以保护历史记录。');
      }
    }
  } finally { db.close(); }
}

export async function reserveDesktopThread(id: string, cwd: string) {
  const originalStore = () => antigravityStore(id, cwd || undefined);
  if (!uuid.test(id) || originalStore() !== 'antigravity') throw new Error(invalid);
  const gemini = path.join(os.homedir(), '.gemini');
  const store = path.join(gemini, 'antigravity');
  const index = path.join(store, 'conversation_summaries.db');
  const file = path.join(store, 'conversations', id + '.db');
  const dir = path.join(dataDirPath, 'backups', 'antigravity');
  // One lock for the entire shared index, even across multiple Clab profiles.
  // OS-backed SQLite locks are released if the host crashes.
  const lock = new DatabaseSync(path.join(gemini, 'clab-antigravity-lock.db'));
  try {
    try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); } catch { throw new Error(busy); }
    await checkDesktopWriters();
    const stamp = signature([index, file]);
    checkIndex(index, id);
    const original = new DatabaseSync(file, { readOnly: true });
    try {
      if (!original.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id=?').get(id)) throw new Error(invalid);
    } finally { original.close(); }
    requireSpace(store, 0);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      await snapshot(index, dir);
      await snapshot(file, dir);
    } catch (err) {
      throw new Error('未能备份 Antigravity 数据，已停止续接。' + (err as Error).message);
    }
    const workspace = cwd || path.join(dataDirPath, 'workspaces', 'antigravity', id);
    if (!cwd) fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    if (!fs.statSync(workspace).isDirectory()) throw new Error(invalid);
    return {
      workspace,
      async beforeResume(pid: number) {
        await checkDesktopWriters(pid);
        if (signature([index, file]) !== stamp || originalStore() !== 'antigravity') throw new Error(invalid);
      },
      release: () => lock.close(),
    };
  } catch (err) {
    lock.close();
    throw err;
  }
}
