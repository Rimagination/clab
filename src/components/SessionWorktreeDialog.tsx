import { useEffect, useState } from 'react';
import type { GitWorkspaceOverview } from '../../shared/worktree-review';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { ConfirmDialog } from './ConfirmDialog';
import { EnumSelect } from './EnumSelect';

export function SessionWorktreeDialog({ sessionId, cwd, onCreated, onCancel }: {
  sessionId: string; cwd: string; onCreated: (cwd: string, branch: string) => void; onCancel: () => void;
}) {
  const en = useTranslation().locale === 'en';
  const [info, setInfo] = useState<GitWorkspaceOverview>();
  const [baseBranch, setBaseBranch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const base = '/api/sessions/' + encodeURIComponent(sessionId);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await api.get(base + '/workspace-git/status', { cache: 'no-store', signal: controller.signal });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '读取仓库失败。');
        if (data.managed) throw new Error(en ? 'Already using an isolated worktree.' : '当前会话已在独立工作树中。');
        if (!data.head) throw new Error(en ? 'Create a commit first.' : '请先在仓库中创建一个提交。');
        setInfo(data);
      } catch (failure) { if (!controller.signal.aborted) setError((failure as Error).message); }
    })();
    return () => controller.abort();
  }, [base, en]);
  async function create() {
    if (busy || !info) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.post(base + '/worktree', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd, baseBranch, head: info.head }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '创建工作树失败。');
      onCreated(data.cwd, data.branch);
    } catch (failure) { setError((failure as Error).message); setBusy(false); }
  }
  return <ConfirmDialog open title={en ? 'New isolated worktree' : '新建独立工作树'}
    onConfirm={() => void create()} onCancel={() => { if (!busy) onCancel(); }}
    confirmDisabled={!info || busy} confirmText={busy ? (en ? 'Creating…' : '正在创建…') : (en ? 'Create and switch' : '创建并切换')}>
    <p className="break-all">{cwd}</p>
    {info ? <>
      <EnumSelect label={en ? 'Base branch' : '基准分支'} value={baseBranch} onChange={setBaseBranch} disabled={busy}
        options={[{ value: '', label: (en ? 'Current commit ' : '当前提交 ') + info.head.slice(0, 8) },
          ...info.branches.map(value => ({ value, label: value }))]} />
      <p>{en ? 'This conversation will continue on a new branch. Uncommitted changes stay in the original directory.'
        : '本会话会在新分支中继续。未提交的修改留在原目录。'}</p>
    </> : !error && <p role="status">{en ? 'Reading branches…' : '正在读取分支…'}</p>}
    {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
  </ConfirmDialog>;
}
