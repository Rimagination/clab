import { useMemo, useState } from 'react';
import { MessageSquarePlus, Pencil, Send, Trash2 } from 'lucide-react';
import type { WorkspaceFileDiff } from '../../shared/worktree-review';
import {
  diffLineLocation,
  formatDiffReviewPrompt,
  parseUnifiedPatch,
  type DiffInlineComment,
  type ParsedDiffHunk,
  type ParsedDiffLine,
} from '../../shared/unified-diff';
import { CompactButton } from './CompactButton';

interface CommentTarget {
  path: string;
  scope: 'unstaged' | 'staged';
  lineKey: string;
  kind: 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  code: string;
  editingId?: string;
}

function commentAnchorKey(path: string, scope: 'unstaged' | 'staged', lineKey: string) {
  return `${scope}:${path}:${lineKey}`;
}

function renderDiffLineText(line: ParsedDiffLine) {
  if (!line.highlight) return line.text || '\u00a0';
  const [before, changed, after] = line.highlight;
  return (
    <>
      {before}
      {changed && <mark className="tc-wd-mark">{changed}</mark>}
      {after || (!before && !changed ? '\u00a0' : '')}
    </>
  );
}

/**
 * 通用 unified diff 视图：供改动文件与提交记录共用。
 * 传了 `onOpenComment` 时，任意代码行支持悬停/点击行号区添加行内审查批注。
 */
export function UnifiedDiffView({
  patch,
  path,
  scope = 'unstaged',
  hunkIdPrefix = '',
  commentsByAnchor,
  activeTarget,
  draftNote,
  onDraftNoteChange,
  onOpenComment,
  onSaveComment,
  onCancelComment,
  onEditComment,
  onDeleteComment,
  hunkActionLabel,
  onHunkAction,
  busy = false,
}: {
  patch: string;
  path?: string;
  scope?: 'unstaged' | 'staged';
  hunkIdPrefix?: string;
  commentsByAnchor?: Map<string, DiffInlineComment[]>;
  activeTarget?: CommentTarget | null;
  draftNote?: string;
  onDraftNoteChange?: (value: string) => void;
  onOpenComment?: (target: CommentTarget) => void;
  onSaveComment?: () => void;
  onCancelComment?: () => void;
  onEditComment?: (comment: DiffInlineComment) => void;
  onDeleteComment?: (id: string) => void;
  hunkActionLabel?: string;
  onHunkAction?: () => void;
  busy?: boolean;
}) {
  const hunks = useMemo<ParsedDiffHunk[]>(() => parseUnifiedPatch(patch), [patch]);
  if (!hunks.length) return null;

  const interactive = !!(path && onOpenComment);

  return (
    <div className="tc-diffview tc-wd-diff" data-workspace-diff-view>
      {hunks.map((hunk, hunkIdx) => (
        <div className="tc-diffhunk" key={`${hunkIdPrefix}${hunkIdx}`}>
          {(hunk.header || onHunkAction) && (
            <div className="tc-diffhunk-head tc-wd-hunk-head">
              <span className="min-w-0 flex-1 truncate" title={hunk.header}>
                {hunk.header || '变更块'}
              </span>
              {(hunk.added > 0 || hunk.removed > 0) && (
                <span className="tc-wd-hunk-stats">
                  {hunk.added > 0 && <span className="tc-diff-add">+{hunk.added}</span>}
                  {hunk.removed > 0 && <span className="tc-diff-del">-{hunk.removed}</span>}
                </span>
              )}
              {onHunkAction && hunkActionLabel && (
                <CompactButton variant="text" disabled={busy} onClick={onHunkAction}>
                  {hunkActionLabel}
                </CompactButton>
              )}
            </div>
          )}

          {hunk.lines.map(line => {
            const scopedKey = `${hunkIdPrefix}${line.key}`;
            const anchor = path ? commentAnchorKey(path, scope, scopedKey) : '';
            const lineComments = anchor ? commentsByAnchor?.get(anchor) ?? [] : [];
            const isDrafting =
              !!activeTarget &&
              activeTarget.path === path &&
              activeTarget.scope === scope &&
              activeTarget.lineKey === scopedKey;
            const canComment = interactive && line.kind !== 'meta';
            const lineKind = line.kind === 'meta' ? 'context' : line.kind;

            return (
              <div key={scopedKey} className="tc-wd-row-group">
                <div
                  className={`tc-diffline tc-wd-line is-${line.kind}${lineComments.length ? ' has-comment' : ''}`}
                  data-diff-line={scopedKey}
                  data-kind={line.kind}
                >
                  <span className="tc-wd-gutter">
                    {canComment ? (
                      <button
                        type="button"
                        className="tc-wd-comment-trigger"
                        aria-label={`批注第 ${line.newLine ?? line.oldLine ?? ''} 行`}
                        title="在此行添加批注"
                        onClick={() =>
                          onOpenComment?.({
                            path: path!,
                            scope,
                            lineKey: scopedKey,
                            kind: lineKind,
                            oldLine: line.oldLine,
                            newLine: line.newLine,
                            code: line.text,
                          })
                        }
                      >
                        <MessageSquarePlus size={13} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    ) : null}
                  </span>
                  <span className="tc-diffline-no">{line.oldLine ?? ''}</span>
                  <span className="tc-diffline-no">{line.newLine ?? ''}</span>
                  <span className="tc-diffline-sign">
                    {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ''}
                  </span>
                  <span className="tc-diffline-text">{renderDiffLineText(line)}</span>
                </div>

                {lineComments.map(item => (
                  <div key={item.id} className="tc-wd-comment-card" data-diff-comment={item.id}>
                    <div className="tc-wd-comment-meta">
                      <code className="truncate">{diffLineLocation(item)}</code>
                      <div className="tc-wd-comment-actions">
                        {onEditComment && (
                          <button
                            type="button"
                            className="tc-icon-btn size-8"
                            aria-label="编辑批注"
                            title="编辑批注"
                            onClick={() => onEditComment(item)}
                          >
                            <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                          </button>
                        )}
                        {onDeleteComment && (
                          <button
                            type="button"
                            className="tc-icon-btn size-8"
                            aria-label="删除批注"
                            title="删除批注"
                            onClick={() => onDeleteComment(item.id)}
                          >
                            <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="tc-wd-comment-body">{item.note}</p>
                  </div>
                ))}

                {isDrafting && (
                  <div className="tc-wd-comment-editor" data-diff-comment-editor>
                    <div className="tc-wd-comment-meta">
                      <code className="truncate">{diffLineLocation(activeTarget)}</code>
                      <span>{activeTarget.editingId ? '编辑批注' : '添加行内批注'}</span>
                    </div>
                    <textarea
                      className="tc-input tc-wd-comment-input"
                      rows={2}
                      autoFocus
                      aria-label="行内批注内容"
                      placeholder="写下需要修改的点，按 Ctrl+Enter 保存"
                      value={draftNote ?? ''}
                      onChange={event => onDraftNoteChange?.(event.currentTarget.value)}
                      onKeyDown={event => {
                        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                          event.preventDefault();
                          onSaveComment?.();
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          onCancelComment?.();
                        }
                      }}
                    />
                    <div className="tc-wd-comment-footer">
                      <CompactButton variant="text" onClick={() => onCancelComment?.()}>
                        取消
                      </CompactButton>
                      <CompactButton
                        theme="primary"
                        disabled={!draftNote?.trim()}
                        onClick={() => onSaveComment?.()}
                      >
                        保存批注
                      </CompactButton>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function WorkspaceIndexReview({
  changes,
  file,
  busy,
  onSelect,
  onStage,
  onSendFeedback,
  onInsertFeedback,
}: {
  changes: { stagedFiles: string[]; unstagedFiles: string[] };
  file?: WorkspaceFileDiff;
  busy: boolean;
  onSelect: (path: string) => void;
  onStage?: (action: 'stage' | 'unstage', hunkId?: string) => void;
  onSendFeedback?: (prompt: string) => void | Promise<unknown>;
  onInsertFeedback?: (prompt: string) => void;
}) {
  const [comments, setComments] = useState<DiffInlineComment[]>([]);
  const [activeTarget, setActiveTarget] = useState<CommentTarget | null>(null);
  const [draftNote, setDraftNote] = useState('');
  const [sendingFeedback, setSendingFeedback] = useState(false);

  const canFeedback = !!(onSendFeedback || onInsertFeedback);

  const commentsByAnchor = useMemo(() => {
    const map = new Map<string, DiffInlineComment[]>();
    for (const item of comments) {
      const key = commentAnchorKey(item.path, item.scope, item.lineKey);
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return map;
  }, [comments]);

  const commentCountByFile = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of comments) {
      map.set(item.path, (map.get(item.path) ?? 0) + 1);
    }
    return map;
  }, [comments]);

  function openComment(target: CommentTarget) {
    setActiveTarget(target);
    setDraftNote('');
  }

  function editComment(comment: DiffInlineComment) {
    setActiveTarget({
      path: comment.path,
      scope: comment.scope,
      lineKey: comment.lineKey,
      kind: comment.kind,
      oldLine: comment.oldLine,
      newLine: comment.newLine,
      code: comment.code,
      editingId: comment.id,
    });
    setDraftNote(comment.note);
  }

  function saveComment() {
    if (!activeTarget) return;
    const text = draftNote.trim();
    if (!text) return;
    if (activeTarget.editingId) {
      setComments(prev =>
        prev.map(item => (item.id === activeTarget.editingId ? { ...item, note: text } : item))
      );
    } else {
      const created: DiffInlineComment = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        path: activeTarget.path,
        scope: activeTarget.scope,
        lineKey: activeTarget.lineKey,
        kind: activeTarget.kind,
        oldLine: activeTarget.oldLine,
        newLine: activeTarget.newLine,
        code: activeTarget.code,
        note: text,
      };
      setComments(prev => [...prev, created]);
    }
    setActiveTarget(null);
    setDraftNote('');
  }

  function deleteComment(id: string) {
    setComments(prev => prev.filter(item => item.id !== id));
    if (activeTarget?.editingId === id) {
      setActiveTarget(null);
      setDraftNote('');
    }
  }

  async function dispatchFeedback(mode: 'send' | 'insert') {
    const prompt = formatDiffReviewPrompt(comments);
    if (!prompt) return;
    if (mode === 'insert') {
      onInsertFeedback?.(prompt);
      setComments([]);
      setActiveTarget(null);
      setDraftNote('');
      return;
    }
    if (!onSendFeedback || sendingFeedback) return;
    setSendingFeedback(true);
    try {
      const result = await onSendFeedback(prompt);
      if (result !== false) {
        setComments([]);
        setActiveTarget(null);
        setDraftNote('');
      }
    } finally {
      setSendingFeedback(false);
    }
  }

  return (
    <>
      {canFeedback && comments.length > 0 && (
        <div className="tc-wd-feedback-bar" data-diff-feedback-bar>
          <div className="tc-wd-feedback-head">
            <span className="text-secondary font-medium text-[var(--td-text-color-primary)]">
              已记录 {comments.length} 条批注
            </span>
            <CompactButton variant="text" disabled={sendingFeedback} onClick={() => setComments([])}>
              清空
            </CompactButton>
          </div>
          <div className="tc-wd-feedback-actions">
            {onSendFeedback && (
              <CompactButton
                theme="primary"
                disabled={sendingFeedback}
                onClick={() => void dispatchFeedback('send')}
                data-diff-send-agent
              >
                <Send size={14} strokeWidth={1.75} aria-hidden="true" />
                发给 Agent
              </CompactButton>
            )}
            {onInsertFeedback && (
              <CompactButton
                variant="outline"
                disabled={sendingFeedback}
                onClick={() => void dispatchFeedback('insert')}
                data-diff-insert-input
              >
                填入输入框
              </CompactButton>
            )}
          </div>
        </div>
      )}

      {(['unstagedFiles', 'stagedFiles'] as const).map(
        key =>
          changes[key].length > 0 && (
            <section key={key} className="space-y-1">
              <div className="flex items-center justify-between text-caption text-[var(--td-text-color-secondary)]">
                <h4 className="font-medium text-[var(--td-text-color-primary)]">
                  {key === 'stagedFiles' ? '已暂存' : '未暂存'}
                </h4>
                <span className="tabular-nums">{changes[key].length}</span>
              </div>
              <ul className="max-h-36 list-none space-y-0.5 overflow-auto p-0 text-secondary">
                {changes[key].map(filename => {
                  const selected = file?.path === filename;
                  const count = commentCountByFile.get(filename) ?? 0;
                  return (
                    <li key={filename}>
                      <button
                        type="button"
                        disabled={busy}
                        aria-pressed={selected}
                        onClick={() => onSelect(filename)}
                        className={`tc-list-item flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left${selected ? ' is-active' : ''}`}
                      >
                        <span className="min-w-0 flex-1 break-all font-mono text-caption">{filename}</span>
                        {count > 0 && (
                          <span
                            className="shrink-0 rounded-sm bg-[var(--tc-fill-selected)] px-1.5 py-0.5 text-caption tabular-nums text-[var(--td-text-color-primary)]"
                            title={`${count} 条批注`}
                          >
                            {count}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )
      )}

      {file && (
        <div className="space-y-2 rounded-lg border border-[var(--tc-edge)] bg-[var(--tc-surface-content)] p-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 flex-1 break-all font-mono text-caption text-[var(--td-text-color-primary)]">
              {file.path}
            </p>
            {canFeedback && (
              <span className="text-caption text-[var(--td-text-color-secondary)]">
                点击行左侧图标添加批注
              </span>
            )}
          </div>
          {(['unstaged', 'staged'] as const).map(key => {
            const section = file[key];
            const action = key === 'staged' ? 'unstage' : 'stage';
            const label = key === 'staged' ? '取消暂存' : '暂存';
            if (!section.patch) return null;
            return (
              <section key={key} className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption text-[var(--td-text-color-secondary)]">
                    {key === 'staged' ? '已暂存改动' : '未暂存改动'}
                  </span>
                  {onStage && (
                    <CompactButton variant="outline" disabled={busy} onClick={() => onStage(action)}>
                      {label}文件
                    </CompactButton>
                  )}
                </div>
                {section.hunks.length ? (
                  section.hunks.map((hunk, index) => (
                    <UnifiedDiffView
                      key={hunk.id}
                      patch={hunk.patch}
                      path={file.path}
                      scope={key}
                      hunkIdPrefix={`${hunk.id}:`}
                      commentsByAnchor={commentsByAnchor}
                      activeTarget={activeTarget}
                      draftNote={draftNote}
                      onDraftNoteChange={setDraftNote}
                      onOpenComment={canFeedback ? openComment : undefined}
                      onSaveComment={saveComment}
                      onCancelComment={() => {
                        setActiveTarget(null);
                        setDraftNote('');
                      }}
                      onEditComment={editComment}
                      onDeleteComment={deleteComment}
                      hunkActionLabel={onStage ? `${label}块 ${index + 1}` : undefined}
                      onHunkAction={onStage ? () => onStage(action, hunk.id) : undefined}
                      busy={busy}
                    />
                  ))
                ) : (
                  <UnifiedDiffView
                    patch={section.patch}
                    path={file.path}
                    scope={key}
                    hunkIdPrefix="full:"
                    commentsByAnchor={commentsByAnchor}
                    activeTarget={activeTarget}
                    draftNote={draftNote}
                    onDraftNoteChange={setDraftNote}
                    onOpenComment={canFeedback ? openComment : undefined}
                    onSaveComment={saveComment}
                    onCancelComment={() => {
                      setActiveTarget(null);
                      setDraftNote('');
                    }}
                    onEditComment={editComment}
                    onDeleteComment={deleteComment}
                    busy={busy}
                  />
                )}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
