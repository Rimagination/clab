import { changedCharacters } from './turn-review-diff.js';

export type DiffLineKind = 'add' | 'del' | 'context' | 'meta';

export interface ParsedDiffLine {
  key: string;
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
  highlight?: readonly [string, string, string];
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  added: number;
  removed: number;
  lines: ParsedDiffLine[];
}

export interface DiffInlineComment {
  id: string;
  path: string;
  scope: 'unstaged' | 'staged';
  lineKey: string;
  kind: 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  code: string;
  note: string;
}

const HUNK_HEAD = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const FILE_META = /^(?:diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |rename from |rename to |similarity index |Binary files )/;
const MAX_HIGHLIGHT_LEN = 2000;

function applyInlineHighlights(lines: ParsedDiffLine[]) {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'del') {
      i += 1;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].kind === 'del') i += 1;
    const delEnd = i;
    const addStart = i;
    while (i < lines.length && lines[i].kind === 'add') i += 1;
    const addEnd = i;
    const pairCount = Math.min(delEnd - delStart, addEnd - addStart);
    for (let offset = 0; offset < pairCount; offset += 1) {
      const delLine = lines[delStart + offset];
      const addLine = lines[addStart + offset];
      if (delLine.text.length + addLine.text.length > MAX_HIGHLIGHT_LEN) continue;
      if (delLine.text === addLine.text) continue;
      delLine.highlight = changedCharacters(delLine.text, addLine.text);
      addLine.highlight = changedCharacters(addLine.text, delLine.text);
    }
  }
}

/**
 * 解析 git unified diff 文本为带旧/新行号与行内变更区间标记的结构化 hunk。
 * 纯函数，不依赖 DOM 或 Node，供工作区改动面板与提交差异共用。
 */
export function parseUnifiedPatch(patch: string): ParsedDiffHunk[] {
  const normalized = patch.replace(/\r\n/g, '\n');
  if (!normalized.trim()) return [];

  const rawLines = normalized.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const hunks: ParsedDiffHunk[] = [];
  let current: ParsedDiffHunk | null = null;
  let oldCursor = 0;
  let newCursor = 0;
  let hunkIndex = 0;
  let lineIndex = 0;

  const pushMetaHunk = (text: string) => {
    if (!current) {
      current = { header: '', oldStart: 0, newStart: 0, added: 0, removed: 0, lines: [] };
      hunks.push(current);
    }
    current.lines.push({
      key: `h${hunkIndex}:m${lineIndex++}`,
      kind: 'meta',
      oldLine: null,
      newLine: null,
      text,
    });
  };

  for (const raw of rawLines) {
    const match = HUNK_HEAD.exec(raw);
    if (match) {
      hunkIndex += 1;
      lineIndex = 0;
      oldCursor = Number(match[1]);
      newCursor = Number(match[2]);
      current = {
        header: raw,
        oldStart: oldCursor,
        newStart: newCursor,
        added: 0,
        removed: 0,
        lines: [],
      };
      hunks.push(current);
      continue;
    }

    if (!current) {
      if (FILE_META.test(raw)) {
        if (raw.startsWith('Binary files ') || raw.startsWith('rename from ') || raw.startsWith('rename to ')) {
          pushMetaHunk(raw);
        }
        continue;
      }
      pushMetaHunk(raw);
      continue;
    }

    if (raw.startsWith('diff --git ')) {
      current = null;
      continue;
    }
    if (raw.startsWith('\\')) {
      current.lines.push({
        key: `h${hunkIndex}:m${lineIndex++}`,
        kind: 'meta',
        oldLine: null,
        newLine: null,
        text: raw,
      });
      continue;
    }

    const prefix = raw[0];
    if (prefix === '+') {
      const lineNo = newCursor++;
      current.added += 1;
      current.lines.push({
        key: `h${hunkIndex}:a:${lineNo}:${lineIndex++}`,
        kind: 'add',
        oldLine: null,
        newLine: lineNo,
        text: raw.slice(1),
      });
    } else if (prefix === '-') {
      const lineNo = oldCursor++;
      current.removed += 1;
      current.lines.push({
        key: `h${hunkIndex}:d:${lineNo}:${lineIndex++}`,
        kind: 'del',
        oldLine: lineNo,
        newLine: null,
        text: raw.slice(1),
      });
    } else if (prefix === ' ' || raw === '') {
      const oldNo = oldCursor++;
      const newNo = newCursor++;
      current.lines.push({
        key: `h${hunkIndex}:c:${oldNo}:${newNo}:${lineIndex++}`,
        kind: 'context',
        oldLine: oldNo,
        newLine: newNo,
        text: prefix === ' ' ? raw.slice(1) : '',
      });
    } else {
      pushMetaHunk(raw);
    }
  }

  for (const hunk of hunks) {
    applyInlineHighlights(hunk.lines);
  }

  return hunks.filter(hunk => hunk.lines.length > 0);
}

export function diffLineLocation(comment: Pick<DiffInlineComment, 'path' | 'kind' | 'oldLine' | 'newLine'>): string {
  if (comment.kind === 'del' && comment.oldLine !== null) {
    return `${comment.path}:${comment.oldLine}（删除行）`;
  }
  const line = comment.newLine ?? comment.oldLine;
  return line !== null ? `${comment.path}:${line}` : comment.path;
}

/**
 * 把多条本地 Diff 行内批注打包为清晰的修订提示，供一键填入或直接发给当前 Agent。
 */
export function formatDiffReviewPrompt(comments: readonly DiffInlineComment[]): string {
  if (!comments.length) return '';

  const grouped = new Map<string, DiffInlineComment[]>();
  for (const item of comments) {
    const list = grouped.get(item.path) ?? [];
    list.push(item);
    grouped.set(item.path, list);
  }

  const lines: string[] = [
    `请根据以下 ${comments.length} 条本地代码审查批注修改当前工作区改动，并在完成后说明调整点：`,
  ];

  let index = 1;
  for (const [filePath, items] of grouped) {
    lines.push('', `### ${filePath}`);
    for (const item of items) {
      const loc = diffLineLocation(item);
      const prefix = item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : ' ';
      const trimmedCode = item.code.trimEnd();
      lines.push(`${index}. \`${loc}\``);
      if (trimmedCode) {
        lines.push(`   > \`${prefix}${trimmedCode.slice(0, 220)}\``);
      }
      lines.push(`   ${item.note.trim()}`);
      index += 1;
    }
  }

  return lines.join('\n');
}
