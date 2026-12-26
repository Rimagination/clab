import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Check, Loader2 } from 'lucide-react';
import { FeatureDialog } from './FeatureDialog';
import {
  EXT_DRIFT_LABEL,
  type ExtensionDriftApplyResult,
  type ExtensionDriftEntry,
  type ExtensionDriftReport,
  type ExtensionDriftState,
  type ExtensionKind,
} from '../types';

const DRIFT_COLOR: Record<ExtensionDriftState, string> = {
  new: 'var(--tc-status-ok)',
  updated: 'var(--td-brand-color)',
  conflict: 'var(--tc-status-warn)',
  gone: 'var(--td-text-color-placeholder)',
};

const keyOf = (entry: Pick<ExtensionDriftEntry, 'kind' | 'name'>) => `${entry.kind}:${entry.name}`;
const isSafe = (entry: ExtensionDriftEntry) => entry.state === 'new' || entry.state === 'updated';

function entryLabel(entry: ExtensionDriftEntry): string {
  return entry.state === 'updated' && entry.copyOnly ? '副本已更新' : EXT_DRIFT_LABEL[entry.state];
}

function entryKindLabel(kind: ExtensionKind): string {
  return kind === 'skill' ? '技能' : 'MCP';
}

function handoffPrompt(entries: ExtensionDriftEntry[]): string {
  const safe = entries.filter(isSafe);
  const decisions = entries.filter(entry => !isSafe(entry));
  const line = (entry: ExtensionDriftEntry) =>
    `- ${entryLabel(entry)} ${entryKindLabel(entry.kind)} ${entry.name}：${entry.detail}`;
  return [
    `请帮我处理 Clab 的扩展变化。当前共有 ${entries.length} 处变化。`,
    safe.length ? `可直接同步的变化（请用 Clab 的扩展能力核对后同步）：\n${safe.map(line).join('\n')}` : '',
    decisions.length ? `需要判断的变化（不要覆盖本地编辑或删除条目，请先检查，完成后告诉我建议）：\n${decisions.map(line).join('\n')}` : '',
    '处理完成后请告诉我实际同步了哪些、还剩哪些需要我决定。',
  ].filter(Boolean).join('\n\n');
}

export function ExtensionDriftDialog({
  report,
  applying,
  error,
  onApply,
  onClose,
  onOpenEntry,
  onHandoff,
}: {
  report: ExtensionDriftReport;
  applying: boolean;
  error: string | null;
  onApply: (entries: Array<{ kind: ExtensionKind; name: string }>) => Promise<ExtensionDriftApplyResult[] | null>;
  onClose: () => void;
  onOpenEntry: (kind: ExtensionKind, name: string) => void;
  onHandoff: (prompt: string) => void;
}) {
  const safe = useMemo(() => report.entries.filter(isSafe), [report]);
  const decisions = useMemo(() => report.entries.filter(entry => !isSafe(entry)), [report]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(safe.map(keyOf)));
  const seenRef = useRef<Set<string>>(new Set(safe.map(keyOf)));
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    const valid = new Set(safe.map(keyOf));
    const seen = seenRef.current;
    for (const key of [...seen]) if (!valid.has(key)) seen.delete(key);
    setSelected(prev => {
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (valid.has(key)) next.add(key);
        else changed = true;
      }
      for (const entry of safe) {
        const key = keyOf(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        next.add(key);
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [safe]);

  const allSelected = safe.length > 0 && safe.every(entry => selected.has(keyOf(entry)));
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(safe.map(keyOf)));
  };
  const toggle = (entry: ExtensionDriftEntry) => {
    const key = keyOf(entry);
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const applySelected = async () => {
    const entries = safe.filter(entry => selected.has(keyOf(entry))).map(entry => ({ kind: entry.kind, name: entry.name }));
    if (!entries.length || applying) return;
    setResult(null);
    const results = await onApply(entries);
    if (!results) return;
    const applied = results.filter(row => row.outcome === 'added' || row.outcome === 'updated').length;
    const skipped = results.length - applied;
    setResult(skipped > 0 ? `已同步 ${applied} 条，另有 ${skipped} 条未应用` : `已同步 ${applied} 条`);
  };

  const { counts } = report;
  const statusText = applying ? '正在同步…' : safe.length > 0 ? `已选 ${selected.size} / ${safe.length} 条` : '';
  const chips = [
    counts.new > 0 ? `新发现 ${counts.new}` : '',
    counts.updated > 0 ? `源已更新 ${counts.updated}` : '',
    counts.conflict > 0 ? `有冲突 ${counts.conflict}` : '',
    counts.gone > 0 ? `源已消失 ${counts.gone}` : '',
  ].filter(Boolean);

  return (
    <FeatureDialog
      title="处理扩展变化"
      subtitle="审阅本机 Agent 扩展与 Clab 的差异"
      width={720}
      height={620}
      anchor="data-ext-drift-dialog"
      closeOnEscape={!applying}
      onClose={() => { if (!applying) onClose(); }}
    >
      <div className="clab-feature-body grid content-start gap-4">
        <div className="flex flex-wrap items-center gap-1.5 text-caption" data-ext-drift-counts>
          <span style={{ color: 'var(--td-text-color-secondary)' }}>共 {counts.total} 处变化</span>
          {chips.map(chip => (
            <span
              key={chip}
              className="rounded-full px-2 py-0.5"
              style={{ backgroundColor: 'var(--tc-layer-3)', color: 'var(--td-text-color-secondary)' }}
            >
              {chip}
            </span>
          ))}
        </div>

        {safe.length > 0 && (
          <section className="grid gap-1.5" aria-label="可直接同步的变化">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                可直接同步 {safe.length}
              </h3>
              <button
                type="button"
                disabled={applying}
                onClick={toggleAll}
                className="inline-flex h-7 shrink-0 items-center rounded-md px-2 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--td-brand-color)] disabled:opacity-50"
                style={{ color: 'var(--td-brand-color)' }}
                data-ext-drift-select-all
              >
                {allSelected ? '取消全选' : '全选'}
              </button>
            </div>
            <p className="text-secondary leading-5" style={{ color: 'var(--td-text-color-secondary)' }}>
              同步只更新 Clab 里的副本，不会改写本机 Agent 目录。
            </p>
            <ul className="m-0 grid list-none gap-1 p-0" data-ext-drift-safe-list>
              {safe.map(entry => {
                const key = keyOf(entry);
                const checked = selected.has(key);
                return (
                  <li key={key}>
                    <label
                      className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2.5 transition-colors hover:bg-[var(--tc-fill-hover)]"
                      style={{ backgroundColor: checked ? 'var(--tc-fill-selected)' : undefined }}
                      data-ext-drift-row={key}
                      data-ext-drift-state={entry.state}
                      data-ext-drift-selected={checked ? '1' : '0'}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={applying}
                        onChange={() => toggle(entry)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--td-brand-color)]"
                        aria-label={`同步 ${entry.title || entry.name}`}
                        data-ext-drift-check={key}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="text-caption font-medium" style={{ color: DRIFT_COLOR[entry.state] }}>
                            {entryLabel(entry)}
                          </span>
                          <span className="truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                            {entry.title || entry.name}
                          </span>
                          {entry.title && entry.title !== entry.name && (
                            <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                              {entry.name}
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 block text-secondary leading-5" style={{ color: 'var(--td-text-color-secondary)' }}>
                          {entry.detail}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {decisions.length > 0 && (
          <section className="grid gap-1.5" aria-label="需要你决定的变化">
            <h3 className="text-body" style={{ color: 'var(--td-text-color-primary)' }}>
              需要你决定 {decisions.length}
            </h3>
            <p className="text-secondary leading-5" style={{ color: 'var(--td-text-color-secondary)' }}>
              冲突不会覆盖你的编辑，源已消失的条目也不会自动删除。先查看，或交给助理排查后再处理。
            </p>
            <ul className="m-0 grid list-none gap-1 p-0" data-ext-drift-decision-list>
              {decisions.map(entry => {
                const key = keyOf(entry);
                return (
                  <li
                    key={key}
                    className="flex items-start gap-3 rounded-lg px-2.5 py-2.5"
                    style={{ backgroundColor: 'var(--tc-layer-2)' }}
                    data-ext-drift-row={key}
                    data-ext-drift-state={entry.state}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-caption font-medium" style={{ color: DRIFT_COLOR[entry.state] }}>
                          {entryLabel(entry)}
                        </span>
                        <span className="truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                          {entry.title || entry.name}
                        </span>
                        {entry.title && entry.title !== entry.name && (
                          <span className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                            {entry.name}
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-secondary leading-5" style={{ color: 'var(--td-text-color-secondary)' }}>
                        {entry.detail}
                      </span>
                    </span>
                    <button
                      type="button"
                      disabled={applying}
                      onClick={() => onOpenEntry(entry.kind, entry.name)}
                      className="tc-btn-secondary shrink-0"
                      data-ext-drift-open={key}
                    >
                      查看
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {report.entries.length === 0 && (
          <p className="py-6 text-center text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
            扩展变化已经处理完了。
          </p>
        )}

        {result && (
          <p role="status" className="text-secondary" style={{ color: 'var(--tc-status-ok)' }} data-ext-drift-result>
            {result}
          </p>
        )}
        {error && (
          <p role="alert" className="text-secondary" style={{ color: 'var(--td-error-color)' }} data-ext-drift-error>
            {error}
          </p>
        )}
      </div>

      <div className="clab-feature-footer flex-wrap" style={{ justifyContent: 'flex-start', rowGap: 8 }}>
        {statusText && (
          <span className="clab-feature-status" style={{ whiteSpace: 'nowrap' }} data-ext-drift-status>
            {statusText}
          </span>
        )}
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={applying || report.entries.length === 0}
            onClick={() => onHandoff(handoffPrompt(report.entries))}
            className="tc-btn-secondary inline-flex items-center gap-1.5"
            data-ext-drift-handoff
          >
            <Bot size={14} aria-hidden="true" />
            交给助理处理
          </button>
          {safe.length > 0 ? (
            <button
              type="button"
              disabled={applying || selected.size === 0}
              onClick={() => void applySelected()}
              className="tc-btn-brand inline-flex items-center gap-1.5"
              data-ext-drift-apply-selected
            >
              {applying
                ? <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                : <Check size={14} aria-hidden="true" />}
              {applying ? '同步中…' : `同步所选（${selected.size}）`}
            </button>
          ) : (
            <button type="button" disabled={applying} onClick={onClose} className="tc-btn-brand">
              完成
            </button>
          )}
        </div>
      </div>
    </FeatureDialog>
  );
}
