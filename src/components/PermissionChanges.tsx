import { useTranslation } from '../i18n';

// Show only the edit actually supplied with this request. Never resolve a
// proposed file path or load another file to manufacture a before image.
export function PermissionChanges({ input, shown }: { input: Record<string, unknown>; shown: string }) {
  const en = useTranslation().locale === 'en';
  const text = (...values: unknown[]) => values.find((value): value is string => typeof value === 'string');
  const path = text(input.file_path, input.filePath, input.path, input.target_file);
  const patch = text(input.diff, input.patch, input.unified_diff);
  const command = typeof input.command === 'string' ? input.command : undefined;
  const edits = (Array.isArray(input.edits) ? input.edits : [input]).flatMap(edit => {
    if (!edit || typeof edit !== 'object') return [];
    const before = text(edit.old_string, edit.oldString, edit.old_text);
    const after = text(edit.new_string, edit.newString, edit.new_text, edit.content);
    if (after == null || (before == null && !path)) return [];
    return [{ before, after }];
  });
  if (!edits.length && !patch && (!path || shown === path) && (!command || shown === command)) return null;
  return <div className="mt-2 grid min-w-0 gap-1 text-secondary" data-permission-changes>
    {command && command !== shown && <code className="whitespace-pre-wrap [overflow-wrap:anywhere]">{command}</code>}
    {path && path !== shown && <code className="whitespace-pre-wrap [overflow-wrap:anywhere]">{path}</code>}
    {patch && patch !== shown && <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{patch}</pre>}
    {edits.map(({before, after}, index) => <div className="min-w-0" key={index}>
      {before != null && <div className="rounded-md bg-[var(--td-error-color-1)] p-2">
        <strong>{en ? 'Before' : '修改前'}</strong>
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{before || (en ? 'Empty' : '空内容')}</pre>
      </div>}
      <div className="rounded-md bg-[var(--td-success-color-1)] p-2">
        <strong>{en ? 'Proposed' : '拟写入'}</strong>
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{after || (en ? 'Empty' : '空内容')}</pre>
      </div>
    </div>)}
  </div>;
}
