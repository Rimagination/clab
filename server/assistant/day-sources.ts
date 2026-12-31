import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { DaySource, DaySourceKind, DayEntry } from '../../shared/assistant-day.js';
import db from '../db.js';
import { redactForStorage } from '../kb/redact.js';

// Store only the selected path and an acknowledged metadata baseline. Calendar
// titles and mail filenames never become chat records, model context or logs.
db.exec('CREATE TABLE IF NOT EXISTS assistant_day_sources (id TEXT PRIMARY KEY, kind TEXT NOT NULL, path TEXT UNIQUE NOT NULL, baseline TEXT NOT NULL)');
type Source = { id: string; path: string; kind: DaySourceKind; baseline: string };
const all = () => db.prepare('SELECT * FROM assistant_day_sources ORDER BY rowid').all() as unknown as Source[];
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);
class SourceError extends Error {}
const invalid = '请选择本机的普通文件或目录，不支持链接或网络路径。';
const unavailable = '暂时无法访问，请检查路径和同步状态。';

async function localFile(input: string) {
  if (!path.isAbsolute(input) || /^[\\/]{2}/.test(input) || /[\x00-\x1f]/.test(input)
    || process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(input)) throw new SourceError(invalid);
  const name = path.resolve(input);
  if (name === path.parse(name).root) throw new SourceError(invalid);
  const stat = await lstat(name);
  if (stat.isSymbolicLink() || path.relative(name,await realpath(name))) throw new SourceError(invalid);
  return stat;
}

// Only accept unambiguous, one-off event starts. Never reinterpret an unknown
// zone or a recurring series as a single appointment at local time.
function start(value: string, zone?: string) {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)$/.exec(value);
  if (!m) return;
  const [,y,month,d,h,min,s] = m.map(Number);
  const time = Date.UTC(y,month-1,d,h,min,s);
  if (new Date(time).toISOString().replace(/[-:]/g,'').slice(0,15) !== value.slice(0,15)) return;
  if (m[7]) return !zone ? time : undefined;
  if (!zone) return new Date(y,month-1,d,h,min,s).getTime();
  if (zone === 'Asia/Shanghai') return time - 8*3600000;
  if (zone === 'UTC') return time;
  if (zone === Intl.DateTimeFormat().resolvedOptions().timeZone) return new Date(y,month-1,d,h,min,s).getTime();
}

function appointments(text: string, now: number, until: number) {
  const raw = text.replace(/\r?\n[ \t]/g,'').replaceAll('\r','');
  if (!/^BEGIN:VCALENDAR$/im.test(raw) || !/^END:VCALENDAR$/im.test(raw)) throw new SourceError('未找到有效的 iCalendar 日历。');
  const items: DayEntry[] = [];
  const seen = new Set<string>();
  let skipped = false;
  if (!/^METHOD:CANCEL$/im.test(raw)) for (const match of raw.matchAll(/^BEGIN:VEVENT\n([\s\S]*?)^END:VEVENT$/gim)) {
    const body = match[1].split(/^BEGIN:/im)[0];
    if (/^STATUS:CANCELLED$/im.test(body)) continue;
    const when = /^DTSTART(?:;VALUE=DATE-TIME)?(?:;TZID="?([^";\n]+)"?)?:(.+)$/im.exec(body);
    const at = when && start(when[2],when[1]);
    if (!at || /^(RRULE|RDATE|RECURRENCE-ID)[;:]/im.test(body)) { skipped = true; continue; }
    if (at < now || at >= until) continue;
    const summary = /^SUMMARY(?:;[^:\n]*)?:(.+)$/im.exec(body)?.[1] || '未命名日程';
    const title = redactForStorage(summary.slice(0,160)).text.replace(/\\[nN]|[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\\([,;\\])/g,'$1').trim();
    const revision = hash(at + title);
    if (!seen.has(revision)) items.push({ kind:'calendar', title, at, revision });
    seen.add(revision);
  }
  return { items, problem:skipped ? '已跳过全天、重复或无法确定时间的日程。' : undefined };
}

async function scan(row: Source, now: number, until: number) {
  const stat = await localFile(row.path);
  const source: DaySource = { id:row.id, path:row.path, name:path.basename(row.path), kind:row.kind };
  const entries: DayEntry[] = [];
  let baseline = '';
  if (row.kind === 'mail') {
    if (!stat.isDirectory()) throw new SourceError('请选择同步 .eml 邮件的目录。');
    const names: string[] = [];
    let files = 0;
    for await (const file of await opendir(row.path)) {
      if (++files > 5000) throw new SourceError('请选择不超过 5000 项的邮件目录。');
      if (file.isFile() && /\.eml$/i.test(file.name)) names.push(hash(file.name));
    }
    baseline = JSON.stringify(names.sort());
    const prior = new Set<string>(JSON.parse(row.baseline || '[]'));
    const count = names.filter(name => !prior.has(name)).length;
    if (count) entries.push({ kind:row.kind, title:source.name, count, revision:hash(baseline) });
  } else if (!stat.isFile()) throw new SourceError(invalid);
  else if (row.kind === 'document') {
    baseline = hash(stat.size + '/' + stat.mtimeMs);
    if (row.baseline !== baseline) entries.push({ kind:row.kind, title:source.name, revision:hash(baseline) });
  } else {
    if (!/\.ics$/i.test(row.path)) throw new SourceError('请选择 .ics 日历文件。');
    const file = await open(row.path,'r');
    try {
      const max = 1024 * 1024;
      if (stat.size > max) throw new SourceError('请选择 1 MB 以内的日历。');
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(buffer,0,buffer.length,0);
      if (bytesRead !== stat.size) throw new SourceError(unavailable);
      const result = appointments(buffer.toString('utf8',0,bytesRead).replace(/^\uFEFF/,''),now,until);
      source.problem = result.problem;
      entries.push(...result.items.sort((a,b) => a.at! - b.at!).slice(0,5));
    } finally { await file.close(); }
  }
  return { source, baseline, entries:entries.map(entry => ({ ...entry, source:row.id })) };
}

export async function readSources(now: number, until: number) {
  const sources: DaySource[] = [];
  const entries: DayEntry[] = [];
  for (const row of all()) {
    try {
      const result = await scan(row,now,until);
      sources.push(result.source);
      entries.push(...result.entries);
    } catch (err) {
      sources.push({ id:row.id, path:row.path, name:path.basename(row.path), kind:row.kind,
        problem:err instanceof SourceError ? err.message : unavailable });
    }
  }
  return { sources, entries };
}

export async function changeSource(input: Record<string,unknown>) {
  const { action, kind, id, revision } = input;
  const stale = '来源已变化，请刷新后再试。';
  try {
    if (action === 'add') {
      if ((kind !== 'mail' && kind !== 'document' && kind !== 'calendar') ||
        typeof input.path !== 'string' || input.path.length > 2048) throw new SourceError(invalid);
      const value = input.path.trim();
      const { baseline } = await scan({ kind, path:value, baseline:'', id:'' },Date.now(),0);
      const name = path.resolve(value);
      const rows = all();
      if (rows.length >= 12) throw new SourceError('最多关注 12 个来源。');
      if (rows.some(row => !path.relative(row.path,name))) throw new SourceError('已经在关注这个来源。');
      db.prepare('INSERT INTO assistant_day_sources VALUES(?,?,?,?)').run(randomUUID(),kind,name,baseline);
      return;
    }
    const row = all().find(r => r.id === id);
    if (!row) throw new SourceError(stale);
    if (action === 'remove') {
      db.prepare('DELETE FROM assistant_day_sources WHERE id=?').run(row.id);
      return;
    }
    if (action === 'seen' && row.kind !== 'calendar') {
      const { baseline } = await scan(row,Date.now(),0);
      if (hash(baseline) !== revision || !db.prepare('UPDATE assistant_day_sources SET baseline=? WHERE id=? AND baseline=?')
        .run(baseline,row.id,row.baseline).changes) throw new SourceError(stale);
      return;
    }
    throw new SourceError(stale);
  } catch (error) { throw new Error(error instanceof SourceError ? error.message : unavailable); }
}
