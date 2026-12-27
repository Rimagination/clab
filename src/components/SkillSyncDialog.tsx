import { useRef, useState } from 'react';
import { AlertCircle, Check, Loader2 } from 'lucide-react';
import { api } from '../api';
import { FeatureDialog } from './FeatureDialog';
import { AssistantHandoffButton } from './AssistantHandoff';

type Choice = { name: string; sourceHash: string; reason: string };
export type SkillBatch = {
  from: string;
  to: string;
  fromLabel: string;
  toLabel: string;
  choices: Choice[];
};
type Result = { name: string; outcome: 'linked' | 'present' | 'shared' | 'conflict'; error?: string };

/** 打开时冻结方向、筛选结果和来源指纹。刷新后的新技能不能混入本次选择。 */
export function SkillSyncDialog({ batch, onRefresh, onClose }: {
  batch: SkillBatch;
  onRefresh: (target: string, shared: string[]) => void;
  onClose: () => void;
}) {
  const { from, to, fromLabel, toLabel, choices } = batch;
  const available = choices.filter(c => !c.reason);
  const excluded = choices.filter(c => c.reason);
  const [selected, setSelected] = useState(() => new Set(available.map(c => c.name)));
  const all = selected.size === available.length;
  const [progress, setProgress] = useState<number | null>(null);
  const [results, setResults] = useState<Result[]>();
  const [error, setError] = useState('');
  const pending = useRef(false);
  const busy = progress !== null;
  const added = results?.filter(r => r.outcome === 'linked').length ?? 0;
  const reused = results?.filter(r => r.outcome === 'present' || r.outcome === 'shared').length ?? 0;
  const skipped = results?.filter(r => r.outcome === 'conflict') ?? [];
  const issues = [
    ...excluded.map(c => c.name + '  ' + c.reason),
    ...skipped.map(r => r.name + '  ' + (r.error || '冲突')),
    ...(error ? available.filter(c => selected.has(c.name) && !results?.some(r => r.name === c.name))
      .map(c => c.name + '  同步结果未确认') : []),
  ];

  async function apply() {
    if (pending.current || !selected.size || results) return;
    pending.current = true;
    setProgress(0);
    const entries = available.filter(c => selected.has(c.name)).map(({ name, sourceHash }) => ({ name, sourceHash }));
    const done: Result[] = [];
    try {
      for (let offset = 0; offset < entries.length; offset += 200) {
        const res = await api.post('/api/extensions/skills/link', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from, to, entries: entries.slice(offset, offset + 200) }),
        });
        const body = await res.json();
        if (!res.ok || !Array.isArray(body.results)) throw new Error(body.error || '未收到同步结果。');
        done.push(...body.results);
        setProgress(offset + 200);
      }
    } catch {
      setError('有 ' + (entries.length - done.length) + ' 项未确认，请刷新后核对。重试会跳过已有技能。');
    } finally {
      setResults(done);
      setProgress(null);
      const shared = new Set(done.filter(r => r.outcome === 'shared').map(r => r.name));
      onRefresh(to, entries.filter(c => shared.has(c.name)).map(c => c.sourceHash));
    }
  }

  return <FeatureDialog width={540} anchor="data-ext-batch-dialog"
    title={results ? '同步结果' : '批量同步技能'}
    subtitle={fromLabel + ' → ' + toLabel}
    closeOnEscape={!busy} onClose={() => { if (!busy) onClose(); }}>
    {results ? <div className="clab-feature-body" data-ext-batch-result>
      <p role="status" className="font-medium">新增 {added} 项，复用 {reused} 项，跳过 {skipped.length} 项</p>
      {error && <p className="ext-warning mt-2" role="alert">{error}</p>}
      {skipped.map(r => <div key={r.name} className="ext-batch-row">
        <AlertCircle size={14} className="ext-warning shrink-0" />
        <div className="min-w-0"><div>{r.name}</div><p className="tc-hint">{r.error}</p></div>
      </div>)}
      {doneDetails(results)}
    </div> : <>
      <div className="ext-batch-head">
        <p className="tc-hint">仅处理当前筛选的技能。链接共用原文件，后续修改两边可见。已有技能不会被覆盖。</p>
        <label className="ext-batch-row">
          <input type="checkbox" checked={all} disabled={busy} data-ext-batch-all
            ref={el => { if (el) el.indeterminate = !all && selected.size > 0; }}
            onChange={() => setSelected(new Set(all ? [] : available.map(c => c.name)))} />
          全选可同步技能
          <span className="clab-feature-status ml-auto" aria-live="polite">已选 {selected.size} / {available.length}</span>
        </label>
      </div>
      <div className="clab-feature-body ext-batch-list">
        {available.map(c => <label className="ext-batch-row" key={c.name}>
          <input type="checkbox" checked={selected.has(c.name)} disabled={busy} data-ext-batch-choice={c.name}
            onChange={() => setSelected(prev => {
              const next = new Set(prev);
              if (next.has(c.name)) next.delete(c.name);
              else next.add(c.name);
              return next;
            })} />
          {c.name}
        </label>)}
        {!!excluded.length && <details className="ext-batch-info">
          <summary>未纳入的 {excluded.length} 项</summary>
          {excluded.map(c => <div className="ext-batch-row" key={c.name}>
            <div>{c.name}<p className="tc-hint">{c.reason}</p></div>
          </div>)}
        </details>}
      </div>
    </>}
    <div className="clab-feature-footer flex-wrap">
      {!!issues.length && <AssistantHandoffButton kind="skills" disabled={busy}
        items={[fromLabel + ' → ' + toLabel, ...issues]} />}
      {results ? <button className="tc-btn-brand" data-ext-batch-done onClick={onClose}>完成</button> : <>
        <button className="tc-btn-secondary" disabled={busy} onClick={onClose}>取消</button>
        <button className="tc-btn-brand flex items-center gap-1" data-ext-batch-submit
          disabled={busy || !selected.size} onClick={() => void apply()}>
          {busy ? <><Loader2 size={14} className="animate-spin" />正在同步 {progress} / {selected.size}</> :
            '同步 ' + selected.size + ' 项到 ' + toLabel}
        </button>
      </>}
    </div>
  </FeatureDialog>;
}

function doneDetails(results: Result[]) {
  const done = results.filter(r => r.outcome !== 'conflict');
  return !!done.length && <details className="ext-batch-info">
    <summary>查看已处理的 {done.length} 项</summary>
    {done.map(r => <div key={r.name} className="ext-batch-row">
      <Check size={14} className="shrink-0" />
      {r.name}
      <span className="tc-hint shrink-0 ml-auto">
        {r.outcome === 'linked' ? '已同步' : r.outcome === 'shared' ? '共享目录已提供' : '目标已有'}
      </span>
    </div>)}
  </details>;
}
