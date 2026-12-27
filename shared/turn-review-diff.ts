import { diffArrays } from 'diff';

export type ReviewSide = 'before' | 'after';
type CodeLine = { number: number; text: string };
export type ReviewRow = Partial<Record<ReviewSide, CodeLine>> & { changed: boolean };
export type ReviewHunk = { key: string; start: number; end: number };

export interface TurnEditSummary {
  partial: boolean;
  files: Array<{
    id: string;
    path: string;
    added: number | null;
    removed: number | null;
    reverted: boolean;
    partiallyReverted: boolean;
  }>;
}

function lines(text: string | null) {
  if (!text) return [];
  return text.replace(/\r\n|\r/g, '\n').replace(/\n$/, '').split('\n');
}

// Count the same lines as the review pane. Large replacements outside the diff
// budget have no reliable counts, so never report the entire file as rewritten.
export function turnLineCounts(before: string | null, after: string | null) {
  if (!before || !after) return { added: lines(after).length, removed: lines(before).length };
  const oldLines = lines(before);
  const newLines = lines(after);
  const changes = Math.max(oldLines.length, newLines.length) <= 20_000
    ? diffArrays(oldLines, newLines, { maxEditLength: 1_600, timeout: 40 }) : undefined;
  if (!changes) return { added: null, removed: null };
  let added = 0;
  let removed = 0;
  for (const change of changes) {
    if (change.added) added += change.value.length;
    if (change.removed) removed += change.value.length;
  }
  return { added, removed };
}

export function compareTurnFiles(before: string | null, after: string | null) {
  const source = { before: lines(before), after: lines(after) };
  const changes = Math.max(source.before.length, source.after.length) <= 20_000
    ? diffArrays(source.before, source.after, { maxEditLength: 1_600 }) : undefined;
  const rows: ReviewRow[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  let deleted = 0;
  let added = 0;
  const flushChanges = () => {
    for (let i = 0; i < Math.max(deleted, added); i += 1) {
      const oldLine = i < deleted ? oldIndex++ : undefined;
      const newLine = i < added ? newIndex++ : undefined;
      rows.push({
        before: oldLine === undefined ? undefined : { number: oldLine + 1, text: source.before[oldLine] },
        after: newLine === undefined ? undefined : { number: newLine + 1, text: source.after[newLine] },
        changed: true,
      });
    }
    deleted = 0;
    added = 0;
  };
  if (!changes) {
    deleted = source.before.length;
    added = source.after.length;
  }
  for (const change of changes ?? []) {
    if (change.removed) deleted += change.value.length;
    else if (change.added) added += change.value.length;
    else {
      flushChanges();
      for (const text of change.value) {
        rows.push({ before: { number: ++oldIndex, text }, after: { number: ++newIndex, text }, changed: false });
      }
    }
  }
  flushChanges();
  const hunks: ReviewHunk[] = [];
  for (let index = 0; index < rows.length;) {
    if (!rows[index].changed) { index += 1; continue; }
    const start = index;
    while (rows[index]?.changed) index += 1;
    hunks.push({ key: `${start}:${index}`, start, end: index });
  }
  if (hunks.length === 0 && before !== after) hunks.push({ key: '0:0', start: 0, end: 0 });
  return { rows, source, hunks, aligned: !!changes };
}

export function textWithRevertedHunks(before: string | null, after: string | null,
  comparison: ReturnType<typeof compareTurnFiles>, reverted: ReadonlySet<string>): string | null {
  if (!reverted.size) return after;
  if (before === null || after === null || !comparison.rows.some(row => row.changed)) return before;

  // Keep the exact line endings from each snapshot, including a missing final newline.
  const split = (text: string) => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const ending = (line: string) => /(?:\r\n|\r|\n)$/.exec(line)?.[0] ?? '';
  const original = split(before);
  const edited = split(after);
  const output: Array<{ text: string; alternate: string }> = [];
  let hunkIndex = 0;
  let side: ReviewSide = 'after';
  for (const [index, row] of comparison.rows.entries()) {
    const hunk = comparison.hunks[hunkIndex];
    const restore = hunk && index >= hunk.start && reverted.has(hunk.key);
    side = restore ? 'before' : 'after';
    const line = row[side];
    if (line) {
      const other = row[side === 'before' ? 'after' : 'before'];
      output.push({ text: (restore ? original : edited)[line.number - 1],
        alternate: other ? (restore ? edited : original)[other.number - 1] : '' });
    }
    if (index + 1 === hunk?.end) hunkIndex++;
  }
  const separator = /\r\n|\r|\n/.exec(after)?.[0] ?? /\r\n|\r|\n/.exec(before)?.[0] ?? '\n';
  return output.map(({ text, alternate }, index) => {
    if (index === output.length - 1) return text.slice(0, text.length - ending(text).length) + ending(side === 'before' ? before : after);
    return ending(text) ? text : text + (ending(alternate) || separator);
  }).join('');
}

export function changedCharacters(text: string, other: string) {
  let start = 0;
  while (start < text.length && start < other.length && text[start] === other[start]) start += 1;
  let end = text.length;
  let otherEnd = other.length;
  while (end > start && otherEnd > start && text[end - 1] === other[otherEnd - 1]) { end -= 1; otherEnd -= 1; }
  return [text.slice(0, start), text.slice(start, end), text.slice(end)] as const;
}
