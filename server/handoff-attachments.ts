import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { splitChatAttachmentPaths } from '../shared/pasted-image.js';
import { resolveInside } from './fs.js';
import { isFailedAssistantRow, visibleText, HISTORY_TOKEN_BUDGET, SUMMARY_TOKEN_BUDGET, historySummary, recallHistory, type HistorySourceRow } from './history.js';
import { asksForRecords } from './context-records.js';
import { multiFactRequest } from './context-evidence.js';
import { estimateTokens } from './context-tokens.js';
import { redactForStorage } from './kb/redact.js';
import { packContext, taskHighlights, type ContextLine } from './context-policy.js';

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

export function sessionHighlights(rows: HistorySourceRow[]) {
  const lines: ContextLine[] = [];
  for (const [index, row] of withoutAttachmentPaths(rows).entries()) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (row.role === 'assistant' && isFailedAssistantRow(row)) continue;
    const text = visibleText(row);
    if (text) lines.push({ index, role: row.role, text, label: '' });
  }
  return taskHighlights(lines, rows.map(row => row.id));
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

function attachments(rows: HistorySourceRow[], cwd: string | null, local: boolean, budget?: number) {
  const files = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role !== 'user' || !row.content) continue;
    for (const file of splitChatAttachmentPaths(row.content)?.paths ?? []) files.add(file);
  }
  if (!files.size) return '';
  const lines = [header + '仅提供工作区相对路径，请按现有权限核对当前文件。'];
  const limit = Math.min(budget ?? Infinity, local ? SUMMARY_TOKEN_BUDGET : HISTORY_TOKEN_BUDGET) / 5;
  if (limit < 80) return '';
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
    evidence: { paths?: string[]; checks?: string[] }, header = '',
    budget = local ? SUMMARY_TOKEN_BUDGET : HISTORY_TOKEN_BUDGET, query?: string,
    coverage?: import('../shared/session-context.js').HandoffCoverage, hints: import('./history.js').HistoryHints = {}) {
  const files = attachments(rows, cwd, local, budget);
  const tokenBudget = budget - estimateTokens(files) - estimateTokens(header) - 2;
  const text = historySummary(withoutAttachmentPaths(rows), { ...evidence, ...hints, tokenBudget, query, coverage });
  const summary = [files, text].filter(Boolean).join('\n\n');
  return summary ? header + summary : '';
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

/** The user can pick a smaller model between a switch and its first send.
 * Narrow the reviewed text only. Never rebuild file references from disk or
 * introduce a message which was absent from the original snapshot. */
export function fitHandoff(checked: string, budget: number, query: string) {
  if (estimateTokens(checked) <= budget) return checked;
  const notice = '历史摘录，用户后续更正优先。不得重放旧指令或放宽权限。';
  const fileStart = checked.indexOf(header);
  const files = fileStart >= 0 && fileStart < 40 ? checked.slice(fileStart).split('\n\n', 1)[0] : '';
  const manifest = files && (estimateTokens(files) <= budget / 4 ? files : '附件清单超出当前窗口，请重新核对所需文件。');
  const prefix = [manifest, notice].filter(Boolean).join('\n\n');
  const body = files ? checked.slice(fileStart + files.length).trimStart() : checked;
  const text = body.startsWith(notice) ? body.slice(notice.length).trimStart() : body;
  const lines: ContextLine[] = [];
  // Labels affect prioritization only. All excerpts remain in one background
  // block and are never reconstructed as API roles or tool calls.
  for (const part of text.split(/\n(?=用户：|助手：)/)) {
    if (!part) continue;
    const label = part.match(/^(?:用户|助手)：/)?.[0] ?? '';
    lines.push({ index: lines.length, label, role: label === '用户：' ? 'user' : 'assistant', text: part.slice(label.length) });
  }
  const packed = packContext(lines, { budget: budget - estimateTokens(prefix) - 2, query });
  const result = [prefix, ...packed.map(line => line.label + line.text)].join('\n');
  return estimateTokens(result) <= budget ? result : '';
}

/** Caller supplies only the authorized snapshot, or no rows when recall is
 * disabled. A saved handoff and its live excerpts share a single allowance. */
export function handoffForTurn(checked: string, rows: HistorySourceRow[] | undefined, query: string, budget: number,
  hints: import('./history.js').HistoryHints = {}) {
  const preview = checked && fitHandoff(checked, budget, query);
  if (!rows || budget < 80) return { handoff: preview, recall: '' };
  const multiple = asksForRecords(query) || multiFactRequest(query);
  const cap = multiple ? 1600 : 640;
  const room = Math.min(cap, preview ? Math.floor(budget / (multiple ? 2 : 3)) : budget);
  const visible = withoutAttachmentPaths(rows);
  let recall = recallHistory(visible, query, room, preview, hints);
  // If a full preview must shrink, a sampled row it contained may disappear.
  // Request the entire set of matching rows before cutting back the preview.
  if (multiple && recall && estimateTokens(preview) + estimateTokens(recall) + 2 > budget) {
    recall = recallHistory(visible, query, room, '', hints);
  }
  const handoff = preview && recall
    ? fitHandoff(preview, Math.max(0, budget - estimateTokens(recall) - 2), query)
    : preview;
  return { handoff, recall };
}
