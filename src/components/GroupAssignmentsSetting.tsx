import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Users } from 'lucide-react';
import { api } from '../api';
import type { ResearchAssignmentBinding } from '../../shared/research-assignment-proposal';

interface GroupAssignmentScope {
  sessionId: string;
  revision?: string | null;
}

export function GroupAssignmentsSetting({ sessionId, revision }: GroupAssignmentScope) {
  const [open, setOpen] = useState(false);
  return <div>
    <button type="button" className="group-setting-row" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Users size={16} aria-hidden="true" /><span>当前分工</span>
      <ChevronRight size={14} aria-hidden="true" className="group-setting-chevron" />
    </button>
    {open && <AssignmentList key={sessionId} sessionId={sessionId} revision={revision} />}
  </div>;
}

function AssignmentList({ sessionId, revision }: GroupAssignmentScope) {
  const path = `/api/research/${encodeURIComponent(sessionId)}/assignments`;
  const [bindings, setBindings] = useState<ResearchAssignmentBinding[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const request = ++generation.current;
    void (async () => {
      try {
        const res = await api.get(path, { signal: controller.signal });
        if (!res.ok) throw new Error('无法读取本群的分工。');
        const data = await res.json();
        if (!Array.isArray(data.bindings)) throw new Error('当前主机没有返回分工列表。');
        if (!controller.signal.aborted && request === generation.current) setBindings(data.bindings);
      } catch (cause) {
        if (!controller.signal.aborted && request === generation.current) setError(cause instanceof Error ? cause.message : '无法读取本群的分工。');
      }
    })();
    return () => controller.abort();
  }, [path, reload, revision]);

  async function remove({ key, scope, agent }: ResearchAssignmentBinding) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.post(path + '/remove', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, scope, agent }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409) {
          setBindings(undefined);
          setReload(n => n + 1);
          throw new Error('这项分工已在其他操作中更新。');
        }
        throw new Error(data.error || '分工已更新，请重试。');
      }
      generation.current++;
      setBindings(data.bindings);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法撤销分工。');
    } finally {
      setBusy(false);
    }
  }

  return <div className="group-setting-content space-y-3" aria-label="当前分工列表">
    {bindings && (['default', 'once'] as const).map(scope => {
      const isDefault = scope === 'default';
      const rows = bindings.filter(binding => binding.scope === scope);
      return <section key={scope} aria-label={isDefault ? '本群默认' : '待用的一次分工'}>
        <h3 className="mb-1 font-semibold text-[var(--td-text-color-primary)]">{isDefault ? '本群默认' : '待用的一次分工'}</h3>
        {rows.length ? <ul className="space-y-1">{rows.map(binding => <li key={binding.key} className="flex items-center gap-2">
          <span className="min-w-0 flex-1">{binding.label} {binding.name}</span>
          <button className="tc-btn-secondary shrink-0" type="button" disabled={busy} onClick={() => void remove(binding)}
            aria-label={(isDefault ? '恢复工作流规则：' : '撤销一次分工：') + binding.label}>
            {isDefault ? '恢复规则' : '撤销'}
          </button>
        </li>)}</ul> : <p>{isDefault ? '按工作流规则分配。' : '暂无一次性分工。'}</p>}
      </section>;
    })}
    {!bindings && !error && <p role="status">正在读取分工…</p>}
    {error && <p role="alert">{error}{!bindings && <button type="button" className="tc-btn-secondary ml-1"
      onClick={() => { setError(''); setReload(n => n + 1); }}>重新读取</button>}</p>}
  </div>;
}
