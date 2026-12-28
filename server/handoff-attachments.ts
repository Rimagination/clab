import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { splitChatAttachmentPaths } from '../shared/pasted-image.js';
import { resolveInside } from './fs.js';
import { HISTORY_TOKEN_BUDGET, SUMMARY_TOKEN_BUDGET, historySummary, type HistorySourceRow } from './history.js';
import { estimateTokens } from './kb/chunk.js';
import { redactForStorage } from './kb/redact.js';

const header = '【附件交接】';
const available = '可引用 ';
const maxFiles = 16;
const unsafe = /[\x00-\x1f\u202a-\u202e\u2066-\u2069:*?"<>|]|(?:^|\/)\.|(?:^|\/)(?:credentials?|secrets?|id_(?:rsa|ed25519))(?:[./_-]|$)|\.(?:pem|key|pfx|p12|kdbx)$/i;
const safe = (name: string) => name.length > 0 && name.length <= 260 && !unsafe.test(name) && !redactForStorage(name).redactedCount;

/** The composer stores attachment paths inside the message. Never let that suffix
 * slip through as ordinary prose on a later HTTP turn or a native thread restart. */
export function withoutAttachmentPaths<T extends HistorySourceRow>(rows: T[]): T[] {
  return rows.map(row => {
    const parts = row.role === 'user' && row.content && splitChatAttachmentPaths(row.content);
    return parts ? { ...row, content: parts.text || '（用户添加了附件）' } : row;
  });
}

function describe(file: string, cwd: string | null, local: boolean) {
  const name = file.split(/[\\/]/).at(-1) ?? '';
  const skip = (reason: string) => '未交接 ' + (safe(name) ? JSON.stringify(name) : '（已隐藏文件名）') + '，' + reason;
  if (!local) return skip('目标模型不能直接读取本机文件');
  if (!cwd || !path.isAbsolute(cwd)) return skip('会话未绑定工作区');
  if (!path.isAbsolute(file) || /[\\/]\.\.[\\/]/.test(file)) return skip('路径无法核实');
  const rel = path.relative(cwd, file).split(path.sep).join('/');
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('../')) return skip('工作区外');
  if (!safe(rel)) return skip('路径敏感或过长');
  const checked = resolveInside(cwd, rel);
  if ('error' in checked) return skip(checked.error === 'escape' ? '工作区外' : '文件不存在或无权访问');
  // Do not transfer a symlink alias or silently substitute its target.
  if (path.relative(path.resolve(checked.rootReal, rel), checked.abs)) return skip('链接指向其他文件');
  try {
    if (!statSync(checked.abs).isFile()) return skip('仅支持普通文件');
    accessSync(checked.abs, constants.R_OK);
    return available + JSON.stringify(rel);
  } catch {
    return skip('文件不存在或无权访问');
  }
}

function attachments(rows: HistorySourceRow[], cwd: string | null, local: boolean) {
  const files = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role !== 'user' || !row.content) continue;
    for (const file of splitChatAttachmentPaths(row.content)?.paths ?? []) files.add(file);
  }
  if (!files.size) return '';
  const lines = [header + '仅提供工作区相对路径，请按现有权限核对当前文件。'];
  const limit = (local ? SUMMARY_TOKEN_BUDGET : HISTORY_TOKEN_BUDGET) / 5;
  for (const file of files) {
    if (lines.length > maxFiles) break;
    const line = describe(file, cwd, local);
    if (estimateTokens([...lines, line].join('\n')) > limit - 40) break;
    lines.push(line);
  }
  const omitted = files.size - lines.length + 1;
  if (omitted) lines.push('另有 ' + omitted + ' 个附件因摘要限长未交接。');
  if (lines.some(line => line.includes('未交接'))) lines.push('需要未交接的附件时，请让用户重新提供。');
  return lines.join('\n');
}

export function agentHandoffSummary(rows: HistorySourceRow[], cwd: string | null, local: boolean,
    evidence: { paths?: string[]; checks?: string[] }) {
  const files = attachments(rows, cwd, local);
  const tokenBudget = (local ? SUMMARY_TOKEN_BUDGET : HISTORY_TOKEN_BUDGET) - estimateTokens(files) - 2;
  const text = historySummary(files ? withoutAttachmentPaths(rows) : rows, { ...evidence, tokenBudget });
  return [files, text].filter(Boolean).join('\n\n');
}

/** A directory change, moved file or symlink replacement between switching and
 * sending must never grant access to another file. Retry only original references. */
export function checkedHandoff(summary: string, rows: HistorySourceRow[], cwd: string | null, local: boolean) {
  if (!summary.startsWith(header)) return summary;
  const [manifest] = summary.split('\n\n', 1);
  const current = new Set(attachments(rows, cwd, local).split('\n'));
  const checked = manifest.split('\n').map(line => line.startsWith(available) && !current.has(line)
    ? '未交接（工作区或文件已变化，请让用户重新提供附件）。' : line);
  return checked.join('\n') + summary.slice(manifest.length);
}
