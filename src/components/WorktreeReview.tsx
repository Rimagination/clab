import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GitBranch } from 'lucide-react';
import { api } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { GroupSettingDisclosure } from './GroupSettingDisclosure';
import { WorkspaceIndexReview } from './WorkspaceIndexReview';
import { PullRequestReview } from './PullRequestReview';
import { hasNativeDialogs, revealInFolder } from '../workspace';
import type { ReviewWorkspace, WorkspaceChanges, WorkspaceFileDiff } from '../../shared/worktree-review';

type Action = 'commit' | 'merge' | 'publish' | 'pr' | 'stage' | 'unstage' | 'continue';
type Confirmation = 'merge' | 'publish';
const confirmationLabels = { merge: '合并到主工作区', publish: '推送分支并打开 GitHub' };
const button = 'tc-btn-secondary';
const panel = 'max-h-64 overflow-auto rounded-md bg-[var(--tc-fill-hover)] p-2 text-caption';
const fresh = { cache: 'no-store' } as const;

async function read<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || '工作树操作失败');
  return body;
}

export function WorktreeReview({ owner, id, agentName, running = false, latestMessageId, onPullRequestFeedback, requestedReview }: {
  owner: 'group' | 'task' | 'session'; id: string; agentName?: (id: string) => string; running?: boolean; latestMessageId?: string;
  onPullRequestFeedback?: (id: string, note: string) => Promise<void>;
  requestedReview?: { workspaceId?: string; number: number; repository: string };
}) {
  const navigate = useNavigate();
  const [workspaces, setWorkspaces] = useState<ReviewWorkspace[]>();
  const [open, setOpen] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [selected, setSelected] = useState<ReviewWorkspace>();
  const [changes, setChanges] = useState<WorkspaceChanges>();
  const [pending, setPending] = useState<Confirmation>();
  const [file, setFile] = useState<WorkspaceFileDiff>();
  const [message, setMessage] = useState('');
  const [pullRequest, setPullRequest] = useState<{ base: string; title: string; body: string; draft: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [pr, setPr] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!signal) {
      setListLoading(true);
      setError('');
    }
    try {
      const changesOnly = owner === 'group' ? '&changes=1' : '';
      const data = await read<{ workspaces: ReviewWorkspace[] }>(await api.get(`/api/review-workspaces?owner=${owner}&id=${encodeURIComponent(id)}${changesOnly}`, { ...fresh, signal }));
      if (!signal?.aborted) setWorkspaces(data.workspaces);
    } catch (error) {
      if (!signal) setError((error as Error).message);
    } finally {
      if (!signal) setListLoading(false);
    }
  }, [id, owner]);

  useEffect(() => {
    if ((owner === 'task' && !requestedReview) || running) return;
    const request = new AbortController();
    void load(request.signal);
    return () => request.abort();
  }, [load, owner, running, latestMessageId, requestedReview]);

  useEffect(() => {
    const target = workspaces?.find(item => item.id === requestedReview?.workspaceId);
    if (target) { setOpen(true); void select(target); }
  }, [requestedReview, workspaces]);

  async function select(workspace: ReviewWorkspace) {
    setSelected(workspace);
    setChanges(undefined);
    setFile(undefined);
    setMessage('');
    setPr('');
    setResult('');
    setError('');
    setBusy(true);
    try {
      const data = await read<WorkspaceChanges & ReviewWorkspace>(await api.get(`/api/review-workspaces/${workspace.id}`, fresh));
      setSelected(data);
      setChanges(data);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function fileOf(workspaceId: string, filename: string) {
    return read<WorkspaceFileDiff>(await api.get(`/api/review-workspaces/${workspaceId}/file?path=${encodeURIComponent(filename)}`, fresh));
  }

  async function selectFile(filename: string) {
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try { setFile(await fileOf(selected.id, filename)); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function act(action: Action, hunkId?: string) {
    if (!selected || busy || (!changes && action !== 'continue')) return;
    setPending(undefined);
    setBusy(true);
    setError('');
    setResult('');
    try {
      const indexAction = action === 'stage' || action === 'unstage';
      const args = indexAction
        ? { path: file?.path, revision: file?.revision, hunkId }
        : { revision: changes?.revision, commitMode: action === 'commit' ? 'staged' : 'existing', message, pullRequest };
      const data = await read<{ sessionId?: string; pullRequestUrl?: string; status?: ReviewWorkspace['status'] }>(await api.post(
        `/api/review-workspaces/${selected.id}/${action}`, {
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
        },
      ));
      if (data.sessionId) return navigate(`/chat/${encodeURIComponent(data.sessionId)}`);
      if (data.pullRequestUrl) setPr(data.pullRequestUrl);
      if (action === 'pr') setPullRequest(undefined);
      const messages = { stage: '已暂存', unstage: '已取消暂存', commit: '已提交暂存区', merge: '已合并提交',
        publish: '分支已推送', pr: 'PR 已准备好', continue: '' };
      setResult(messages[action]);
      if (data.status === 'merged') {
        setSelected({ ...selected, status: 'merged' });
        setChanges(undefined);
        setFile(undefined);
        await load();
        return;
      }
      const updated = await read<WorkspaceChanges & ReviewWorkspace>(await api.get(`/api/review-workspaces/${selected.id}`, fresh));
      setSelected(updated);
      setChanges(updated);
      if (file && [...updated.stagedFiles, ...updated.unstagedFiles].includes(file.path)) {
        setFile(await fileOf(updated.id, file.path));
      } else setFile(undefined);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const group = owner === 'group';
  if (owner !== 'task' && !workspaces?.length && !open) return null;
  const ready = workspaces?.filter(workspace => workspace.status === 'ready').length ?? 0;
  const summary = group && ready ? `${ready} 个可审查` : workspaces?.length ? `${workspaces.length} 个工作区` : workspaces ? '暂无' : undefined;

  return <div data-worktree-review={owner} className={group ? 'mx-auto mt-2 w-full max-w-[800px] border-t border-[var(--tc-divider)] pt-1' : undefined}>
  <GroupSettingDisclosure icon={GitBranch} label={group ? '审查代码改动' : '工作树'} open={open} value={summary}
    onToggle={next => { setOpen(next); if (next && (!group || !workspaces) && !listLoading) void load(); }}>
    {listLoading && <p role="status">正在读取工作树…</p>}
    {!listLoading && workspaces?.length === 0 && <p>暂无可审查的 Git 工作树。</p>}
    <ul className="group-worktree-list">
      {workspaces?.map(workspace => <li key={workspace.id}>
        <button type="button" aria-pressed={selected?.id === workspace.id} disabled={busy}
          onClick={() => void select(workspace)}>
          <span><strong>{agentName?.(workspace.agentId) || workspace.agentId}</strong>
            <small title={workspace.branch}>{workspace.branch}</small></span>
          <small>{workspace.status === 'merged' ? '已合并' : workspace.status === 'running' ? '执行中' : '可审查'}</small>
        </button>
      </li>)}
    </ul>
    <button type="button" className={button} disabled={listLoading || busy} onClick={() => void load()}>刷新</button>
    {selected && <div className="space-y-2 rounded-lg border border-[var(--tc-edge)] p-2">
      <p className="break-all text-caption">{selected.directory}</p>
      <div className="flex flex-wrap gap-2">
        {hasNativeDialogs() && <button type="button" className={button} onClick={() => revealInFolder(selected.directory)}>打开目录</button>}
        {owner !== 'session' && selected.status === 'ready' && <button type="button" className={button} disabled={busy}
          onClick={() => void act('continue')}>在工作树中继续</button>}
        <button type="button" className={button} disabled={busy} onClick={() => void select(selected)}>重新查看改动</button>
      </div>
      {changes && <>
        {!changes.files.length && <p>目前没有文件改动。</p>}
        <WorkspaceIndexReview changes={changes} file={file} busy={busy} onSelect={filename => void selectFile(filename)}
          onStage={selected.status === 'ready' ? (action, hunkId) => void act(action, hunkId) : undefined} />
        {!file && changes.patch && <pre className={panel}>{changes.patch}</pre>}
        {changes.truncated && <p>部分差异已截断，可打开工作树查看完整改动。</p>}
        {selected.status === 'ready' && <>
          {!!changes.stagedFiles.length && <div className="space-y-2">
            <label className="block text-secondary">提交信息
              <input className="tc-input mt-1 block w-full px-2 py-1" value={message} maxLength={256}
                onChange={event => setMessage(event.currentTarget.value)} />
            </label>
            <button type="button" className={button} disabled={busy || !message.trim()} onClick={() => void act('commit')}>提交暂存区</button>
          </div>}
          {changes.hasCommits && <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={busy} onClick={() => setPending('merge')}>{confirmationLabels.merge}</button>
            {changes.github && <>
              <button type="button" className={button} disabled={busy} onClick={() => {
                setError('');
                setPullRequest({ base: changes.github!.base, title: message.trim(), body: '', draft: true });
              }}>创建 GitHub PR</button>
              <button type="button" className={button} disabled={busy} onClick={() => setPending('publish')}>{confirmationLabels.publish}</button>
            </>}
          </div>}
        </>}
      </>}
      {result && <p role="status">{result}</p>}
      {changes?.github && <PullRequestReview key={selected.id} base={`/api/review-workspaces/${selected.id}/pull-requests`}
        repository={changes.github.repository} currentUrl={pr || changes.github.url} taskBranch={selected.branch}
        requestedReview={requestedReview?.workspaceId === selected.id ? requestedReview : undefined}
        onFeedback={onPullRequestFeedback && selected.status === 'ready' ? async note => {
          const target = await read<{ sessionId: string }>(await api.post(`/api/review-workspaces/${selected.id}/continue`));
          await onPullRequestFeedback(target.sessionId, note);
        } : undefined} />}
      {(pr || changes?.github?.url) && <a href={pr || changes?.github?.url} className="underline" target="_blank" rel="noreferrer">打开 GitHub PR</a>}
    </div>}
    {error && !pullRequest && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
    <ConfirmDialog open={!!pending} title={pending ? confirmationLabels[pending] : ''} confirmText="确认"
      cancelText="取消" onCancel={() => setPending(undefined)} onConfirm={() => { if (pending) void act(pending); }}>
      <p>{pending === 'publish' ? '把当前工作树已提交的改动推送到 GitHub。' : '把工作树已提交的改动合并到主工作区当前分支。其余改动留在工作树。'}</p>
    </ConfirmDialog>
    {pullRequest && <ConfirmDialog open title="创建 GitHub PR" confirmText={busy ? '正在推送和创建' : '推送并创建 PR'}
      confirmDisabled={busy || !pullRequest.title.trim() || !pullRequest.base.trim()}
      onCancel={() => { if (!busy) { setError(''); setPullRequest(undefined); } }} onConfirm={() => void act('pr')}>
      <div className="space-y-3">
        <p className="text-caption">推送已提交的改动到 {changes?.github?.repository}，并从 {selected?.branch} 创建 PR。</p>
        <label className="block text-secondary">目标分支<input className="tc-input mt-1 block w-full px-2 py-1" value={pullRequest.base}
          onChange={event => setPullRequest({ ...pullRequest, base: event.currentTarget.value })} /></label>
        <label className="block text-secondary">PR 标题<input className="tc-input mt-1 block w-full px-2 py-1" value={pullRequest.title}
          onChange={event => setPullRequest({ ...pullRequest, title: event.currentTarget.value })} maxLength={256} /></label>
        <label className="block text-secondary">PR 说明<textarea className="tc-input mt-1 block w-full px-2 py-1" rows={5} value={pullRequest.body}
          onChange={event => setPullRequest({ ...pullRequest, body: event.currentTarget.value })} /></label>
        <label className="flex items-center gap-2 text-secondary"><input type="checkbox" checked={pullRequest.draft}
          onChange={event => setPullRequest({ ...pullRequest, draft: event.currentTarget.checked })} />创建草稿 PR</label>
        {error && <p role="alert" className="text-[var(--td-text-color-error)]">{error}</p>}
      </div>
    </ConfirmDialog>}
  </GroupSettingDisclosure>
  </div>;
}
