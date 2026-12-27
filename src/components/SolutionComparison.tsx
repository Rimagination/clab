import { modelName } from '../modelPresentation';
import { useEffect, useRef, useState } from 'react';
import { Check, GitBranch, RefreshCw } from 'lucide-react';
import type { SolutionBatch, SolutionCatalog, SolutionStatus, SolutionVariant } from '../../shared/solution-comparison';
import type { WorkspaceChanges } from '../../shared/worktree-review';
import { api } from '../api';
import { useOverflowY } from '../hooks/useOverflowY';
import { useTranslation } from '../i18n';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';
import { WorktreeReview } from './WorktreeReview';

type Props = {
  sessionId: string;
  initialPrompt?: string;
  onClose: () => void;
  onOpenSession: (id: string) => void;
  onAdopt: (text: string) => void;
  onRefresh: () => Promise<unknown>;
};

const status: Record<SolutionStatus, [string, string]> = {
  preparing: ['准备中', 'Preparing'], running: ['执行中', 'Running'], ready: ['已完成', 'Completed'],
  interrupted: ['执行中断', 'Interrupted'], failed: ['执行失败', 'Failed'], removed: ['原回复已移除', 'Reply removed'],
};
const checkLabels: Record<string, [string, string]> = {
  pass: ['通过', 'Passed'], fail: ['失败', 'Failed'], timeout: ['超时', 'Timed out'], error: ['出错', 'Error'],
};
const letter = (index: number) => String.fromCharCode(65 + index);
const pending = (item: SolutionVariant) => item.status === 'preparing' || item.status === 'running';

async function request<T>(url: string, input?: object, signal?: AbortSignal): Promise<T> {
  const response = input ? await api.post(url, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
    : await api.get(url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'HTTP ' + response.status);
  return response.json();
}

function Changes({ id, en }: { id: string; en: boolean }) {
  const [data, setData] = useState<WorkspaceChanges>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void request<WorkspaceChanges>('/api/review-workspaces/' + encodeURIComponent(id), undefined, controller.signal)
      .then(setData, err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [id]);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p>{en ? 'Reading changes…' : '正在读取改动…'}</p>;
  if (!data.files.length) return <p>{en ? 'No changes in this worktree' : '工作树没有改动'}</p>;
  return <details>
    <summary className="cursor-pointer text-body">{en ? 'Current changes' : '当前改动'} ({data.files.length})</summary>
    <p className="whitespace-pre-wrap break-all text-secondary">{data.files.join('\n')}</p>
    {data.patch && <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-[var(--tc-layer-2)] p-2 text-secondary">{data.patch}</pre>}
    {data.truncated && <p>{en ? 'Partial diff. Open the session for full details.' : '部分差异已截断，可在方案会话查看。'}</p>}
  </details>;
}

function VerificationResults({ item, en }: { item: SolutionVariant; en: boolean }) {
  const [versions, setVersions] = useState<{ snapshot: string | null; current: string | null }>();
  const hasVersion = item.checks.some(check => check.version && check.version !== 'unstable');
  useEffect(() => {
    if (!hasVersion || !item.sessionId || !item.messageId) return;
    const controller = new AbortController();
    const path = '/api/sessions/' + encodeURIComponent(item.sessionId) + '/turn-records/review-version?' +
      new URLSearchParams({ messageId: item.messageId });
    void request<{ snapshot: string | null; current: string | null }>(path, undefined, controller.signal)
      .then(setVersions, () => { if (!controller.signal.aborted) setVersions({ snapshot: null, current: null }); });
    return () => controller.abort();
  }, [item.sessionId, item.messageId, hasVersion]);
  return <div className="grid gap-1 break-words text-secondary">
    {!item.checks.length && <p>{en ? 'No verification recorded for this reply' : '本轮暂无验证记录'}</p>}
    {item.checks.map((check, n) => {
      const current = check.version && check.version === versions?.current && check.version === versions.snapshot;
      const label = checkLabels[check.status]?.[en ? 1 : 0] ?? check.status;
      const note = check.version && versions?.current && check.version !== versions.current
        ? en ? 'Files changed, recheck' : '文件已变化，需重新验证'
        : en ? 'Version not confirmed' : '版本未核实';
      return <span key={n}>{check.label}  {current ? label : (en ? 'Recorded ' : '历史结果') + label + ' (' + note + ')'}</span>;
    })}
  </div>;
}

export function SolutionComparison(props: Props) {
  return <Comparison key={props.sessionId} {...props} />;
}

function Comparison({ sessionId, initialPrompt, onClose, onAdopt, onOpenSession, onRefresh }: Props) {
  const en = useTranslation().locale === 'en';
  const title = en ? 'Compare solutions' : '多方案对比';
  const refresh = en ? 'Refresh' : '刷新';
  const newComparison = en ? 'New comparison' : '新建对比';
  const base = '/api/sessions/' + encodeURIComponent(sessionId) + '/solutions';
  const [catalog, setCatalog] = useState<SolutionCatalog>();
  const [prompt, setPrompt] = useState(initialPrompt ?? '');
  const [agents, setAgents] = useState<string[]>([]);
  const [useGit, setUseGit] = useState(false);
  const [selection, setSelection] = useState<string>();
  const [batch, setBatch] = useState<SolutionBatch>();
  const [busy, setBusy] = useState(false);
  const [updated, setUpdated] = useState(0);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const { ref, el, overflowing } = useOverflowY<HTMLDivElement>();
  const first = useRef(true);

  useEffect(() => {
    const controller = new AbortController();
    void request<SolutionCatalog>(base, undefined, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setCatalog(data);
      setAgents(previous => {
        if (previous.length || !data.agents.length) return previous;
        const [one, two = one] = data.agents;
        return [one.id, two.id];
      });
      if (first.current) {
        first.current = false;
        setUseGit(!!data.baseCommit);
        setSelection(initialPrompt?.trim() ? '' : data.history[0]?.id ?? '');
      }
    }, err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [base, updated]);

  useEffect(() => { if (el) el.scrollTop = 0; }, [el, selection]);
  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastSessions = '';
    async function load() {
      try {
        const data = await request<SolutionBatch>(base + '/' + selection, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setBatch(data);
        const key = data.variants.map(item => item.sessionId + item.status).join('/');
        if (key !== lastSessions) {
          lastSessions = key;
          void refreshRef.current().catch(() => {});
        }
        if (data.variants.some(pending)) timer = setTimeout(load, 1600);
      } catch (err) { if (!controller.signal.aborted) setError((err as Error).message); }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [base, selection, updated]);

  function select(id: string) {
    if (selection === id) return;
    setError('');
    setSelection(id);
    setBatch(undefined);
  }
  async function start() {
    if (!catalog || !prompt.trim() || agents.length < 2 || busy) return;
    setBusy(true); setError('');
    try {
      const result = await request<{ id: string }>(base, {
        prompt, agentIds: agents, baseCommit: useGit ? catalog.baseCommit : null,
      });
      select(result.id);
      setUpdated(value => value + 1);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  async function adopt(item: SolutionVariant) {
    if (!batch || busy) return;
    setBusy(true); setError('');
    try {
      const result = await request<{ adoptedId: string; answer: string }>(base + '/' + batch.id + '/adopt', {
        variantId: item.id, messageId: item.messageId,
      });
      setBatch({ ...batch, adoptedId: result.adoptedId });
      onAdopt(result.answer);
      setCopied(batch.id);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  const active = batch?.variants.some(pending);
  const selected = batch?.variants.find(item => item.id === batch.adoptedId);
  const options = (catalog?.agents ?? []).map(agent => ({ value: agent.id,
    label: agent.name + (agent.ready ? '' : en ? ' (unconfirmed)' : '（连接未确认）') }));
  return <FeatureDialog title={title} width={998} height={710} anchor="data-solution-comparison"
    onClose={() => { if (!busy) onClose(); }} closeOnEscape={!busy}
    actions={<button type="button" className="tc-icon-btn size-8" aria-label={refresh} title={refresh} disabled={busy}
      onClick={() => { setError(''); setUpdated(value => value + 1); }}><RefreshCw size={16} /></button>}>
    <div className="flex min-w-0 flex-wrap items-center gap-2 px-5 pt-3">
      {catalog && !!catalog.history.length && <div className="min-w-0 flex-1">
        <EnumSelect label={en ? 'Comparison history' : '对比记录'} size="field" disabled={busy} value={selection ?? ''}
          onChange={select} options={[{ value: '', label: newComparison }, ...catalog.history.map(entry => ({
            value: entry.id, label: new Date(entry.createdAt).toLocaleString() + '  ' + entry.prompt.slice(0, 54),
          }))]} />
      </div>}
      {!!selection && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => select('')}>{newComparison}</button>}
    </div>
    {error && <p role="alert" className="break-all px-5 pt-2 text-body text-[var(--td-error-color)]">{error}</p>}
    <div ref={ref} data-fade={overflowing ? '1' : undefined} className="clab-feature-body tc-scroll-fade flex-1 text-body">
      {(!catalog || selection === undefined || selection && !batch) && !error && <p role="status">{en ? 'Loading…' : '正在读取…'}</p>}
      {catalog && selection === '' && <div className="grid gap-5">
        <label className="grid gap-2">
          <strong>{en ? 'Task for every version' : '所有方案使用同一份任务'}</strong>
          <textarea className="tc-input w-full resize-y px-3 py-2" rows={5} maxLength={12000} disabled={busy}
            style={{ minHeight: 120 }} placeholder={en ? 'Include goals, constraints and acceptance criteria' : '写明目标、约束和验收标准'}
            value={prompt} onChange={event => setPrompt(event.currentTarget.value)} />
        </label>
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>{en ? 'Versions' : '独立方案'}</strong>
            <CompactButton variant="outline" disabled={busy || !agents.length || agents.length >= 4}
              onClick={() => setAgents([...agents, options[agents.length]?.value ?? agents[0]])}>
              {en ? 'Add version' : '添加方案'}
            </CompactButton>
          </div>
          {!agents.length && <p role="status">{en ? 'Connect an agent in Contacts, then refresh.' : '请先在通讯录连接 Agent，再刷新。'}</p>}
          {agents.map((id, index) => <div key={index} className="flex min-w-0 items-center gap-3">
            <strong>{letter(index)}</strong>
            <AgentAvatar id={id} name={catalog.agents.find(item => item.id === id)?.name ?? id} tileSize={20} />
            <div className="min-w-0 flex-1"><EnumSelect size="field" label={(en ? 'Version ' : '方案 ') + letter(index)}
              value={id} options={options} disabled={busy} onChange={next => setAgents(agents.map((v, i) => i === index ? next : v))} /></div>
            {agents.length > 2 && <CompactButton variant="text" disabled={busy} onClick={() => setAgents(agents.filter((_, i) => i !== index))}>
              {en ? 'Remove' : '移除'}</CompactButton>}
          </div>)}
          <p className="tc-hint">{en ? 'Use different agents or repeat one. Each starts a new chat with only this prompt and its own default model.'
            : '可重复选择同一 Agent。每个方案使用默认模型，独立新建会话，只发送上面的任务。'}</p>
        </div>
        <div className="grid gap-2">
          {catalog.baseCommit && <label className="flex items-center gap-2">
            <input type="checkbox" checked={useGit} disabled={busy} onChange={e => setUseGit(e.target.checked)} />
            <GitBranch size={16} />{en ? 'Separate Git worktrees from' : '分别创建独立工作树，基准提交'} <code>{catalog.baseCommit.slice(0, 8)}</code>
          </label>}
          <p className="tc-hint">{catalog.baseCommit && useGit
            ? en ? 'Uncommitted changes stay in place. Adopting a reply does not merge code.' : '不带入原目录未提交的修改。采纳回答后，代码仍需单独审查和合并。'
            : en ? 'Each version starts in its own empty folder. To compare code, bind a Git repository root with a commit.' : '每个方案在独立空目录运行。需要对比代码时，请绑定已有提交的 Git 仓库根目录。'}</p>
        </div>
      </div>}
      {batch && <>
        <p className="mb-3 whitespace-pre-wrap break-words">{batch.prompt}</p>
        {batch.baseCommit && <p className="mb-3 text-secondary">{en ? 'Base commit' : '共同基准'} <code>{batch.baseCommit.slice(0, 10)}</code></p>}
        <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-2">
          {batch.variants.map((item, index) => {
            const name = catalog?.agents.find(a => a.id === item.agentId)?.name ?? item.agentId;
            const chosen = item.id === batch.adoptedId;
            return <section key={item.id} data-solution={letter(index)} className="tc-card grid min-w-0 gap-3 p-4">
              <header className="flex flex-wrap items-center gap-2">
                <strong>{letter(index)}</strong><AgentAvatar id={item.agentId} name={name} tileSize={20} />
                <strong className="break-all">{name}</strong>
                <span className="ml-auto text-secondary" role="status">{status[item.status][en ? 1 : 0]}</span>
              </header>
              {(item.model || item.branch || item.durationMs != null) && <div className="flex flex-wrap gap-2 break-all text-secondary">
                {item.model && <span title={item.model}>{modelName(item.model)}</span>}{item.branch && <code>{item.branch}</code>}
                {item.durationMs != null && <span>{(item.durationMs / 1000).toFixed(1)} s</span>}
              </div>}
              {item.error && <p className="break-words text-[var(--td-error-color)]">{item.error}</p>}
              {item.answer && <Answer text={item.answer} />}
              {item.workspaceId && !pending(item) ? <Changes key={updated} id={item.workspaceId} en={en} />
                : !!item.files.length && <p className="break-all text-secondary">{item.files.join(', ')}</p>}
              {!pending(item) && <VerificationResults key={updated} item={item} en={en} />}
              <div className="flex flex-wrap items-center gap-2">
                {item.sessionId && <CompactButton variant="outline" disabled={busy} onClick={() => {
                  onClose(); onOpenSession(item.sessionId!);
                }}>{en ? 'Open chat' : '打开方案会话'}</CompactButton>}
                {chosen && <strong className="inline-flex items-center gap-1"><Check size={16} />{en ? 'Adopted' : '已采纳'}</strong>}
                {item.status === 'ready' && !batch.adoptedId && <button type="button" className="tc-btn-brand ml-auto"
                  disabled={busy || active} onClick={() => void adopt(item)}>{en ? 'Adopt ' : '采纳方案 '}{letter(index)}</button>}
              </div>
            </section>;
          })}
        </div>
        {selected?.sessionId && selected.workspaceId && <div className="mt-4 grid gap-2">
          <strong>{en ? 'Review and merge the adopted worktree' : '审查并合并已采纳方案的代码'}</strong>
          <WorktreeReview owner="session" id={selected.sessionId} />
        </div>}
      </>}
    </div>
    <div className="clab-feature-footer flex-wrap">
      {selection === '' ? <button type="button" className="tc-btn-brand" onClick={() => void start()}
        disabled={busy || !prompt.trim() || agents.length < 2 || agents.some(id => !options.some(option => option.value === id))}>
        {en ? 'Run in parallel' : '并行执行'}
      </button> : <>
        {batch && <p className="clab-feature-status mr-auto min-w-0 flex-1" role="status">{active
          ? en ? 'Running in the background. You can close this dialog.' : '正在后台执行，关闭窗口不影响任务。'
          : copied === batch.id ? en ? 'Reply added to the original draft. Code is unchanged.' : '回答已加入原会话草稿，未合并代码。'
          : !batch.adoptedId ? en ? 'Adopt one reply into the original draft. Code requires a separate merge.' : '选择一份回答加入原会话草稿，代码另行审查合并。'
          : en ? 'Adoption saved' : '已保存采纳记录'}</p>}
        {selected?.answer && batch?.id !== copied && <button type="button" className="tc-btn-secondary" disabled={busy}
          onClick={() => void adopt(selected)}>{en ? 'Add to draft' : '加入草稿'}</button>}
        <button type="button" className="tc-btn-secondary" disabled={busy} onClick={onClose}>{en ? 'Back to chat' : '返回会话'}</button>
      </>}
    </div>
  </FeatureDialog>;
}

function Answer({ text }: { text: string }) {
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  return <div ref={ref} data-fade={overflowing ? '1' : undefined}
    className="tc-scroll-fade max-h-72 overflow-y-auto whitespace-pre-wrap break-words">{text}</div>;
}
