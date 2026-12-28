import { EnumSelect } from '../EnumSelect';
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  ArrowDownToLine, ArrowLeft, ArrowUpRight, BookmarkCheck, BookMarked, ChevronRight,
  CircleAlert, ClipboardCheck, FileText, Folder, ListFilter, Lock, Search, User, X,
} from 'lucide-react';
import { ASSISTANT_MEMORY_LIMIT, ASSISTANT_SESSION_ID } from '../../../shared/assistant-session';
import { api } from '../../api';
import { EmptyState } from '../EmptyState';
import { DetailEmptyState } from '../DetailEmptyState';
import { FeatureDialog } from '../FeatureDialog';
import './memory.css';

const REFRESH = 'clab:memstore-refreshed';
const PROJECT_SHORTCUT_LIMIT = 3;
export const DEFAULT_MEMORY_VIEW = 'govern:active';
const COLLECTIONS = [
  { key: DEFAULT_MEMORY_VIEW, label: '已保存的记忆', icon: BookmarkCheck },
  { key: 'govern:assistant', label: '助理私有记忆', icon: Lock },
  { key: 'govern:candidate', label: '待确认', icon: ClipboardCheck },
  { key: 'govern:conflicts', label: '需要处理的冲突', icon: CircleAlert },
] as const;
const DOCUMENTS = [
  { key: 'core', label: '全局记忆', icon: BookMarked },
  { key: 'user', label: '用户档案', icon: User },
  { key: 'local', label: '本机 Agent 记忆', icon: FileText },
] as const;
const TYPES: Record<string, string> = {
  fact: '事实', preference: '偏好', decision: '决策',
  gotcha: '注意事项', procedure: '流程', handoff: '交接',
};
const SCOPES: Record<string, string> = {
  user: '个人', workspace: '工作区', project: '项目', session: '会话', org: '组织',
};

interface MemRow {
  id: string;
  author: string;
  type: string;
  scope: string;
  scope_key: string | null;
  claim: string;
  recorded_at: number;
  preview?: { effective: string; reason: string };
}
interface EvidenceRow {
  conv_key: string;
  msg_seq: number | null;
  quote: string;
  source_kind?: string | null;
  paper_title?: string | null;
  paper_id?: string | null;
}
interface ConflictRow { id: string; a?: MemRow; b?: MemRow }
interface LocalDocument { source: string; name: string; text: string }
interface ProjectPayload {
  approved_memories: Array<{ title: string | null; text: string }>;
  pending_count: number;
}

function baseName(value: string) {
  return value.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || value;
}

export function validMemoryView(value: string | null) {
  return value && ((value.startsWith('proj:') && value.length > 5) ||
    [...COLLECTIONS, ...DOCUMENTS].some(item => item.key === value)) ? value : null;
}

async function readJson<T>(request: Promise<Response>, fallback: string): Promise<T> {
  const response = await request;
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) throw new Error(data?.error || fallback);
  return data as T;
}

function jsonBody(data: object) {
  return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
}

function useMemoryData<T>(url: string, watch = false, identity = url, preview?: string) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ url: string; identity: string; revision: number; data?: T; error?: string }>();
  useEffect(() => {
    if (!watch) return;
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener(REFRESH, refresh);
    return () => window.removeEventListener(REFRESH, refresh);
  }, [watch]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const request = preview === undefined ? api.get(url, { signal })
      : api.post(url, { ...jsonBody({ request: preview }), signal });
    void readJson<T>(request, '读取失败，请重试。').then(
      data => { if (!controller.signal.aborted) setResult({ url, identity, revision, data }); },
      (error: Error) => {
        if (!controller.signal.aborted) setResult(previous => ({
          url, identity, revision, error: error.message,
          data: previous?.identity === identity ? previous.data : undefined,
        }));
      },
    );
    return () => controller.abort();
  }, [url, identity, revision, preview]);
  const current = result?.identity === identity ? result : undefined;
  const loading = current?.url !== url || current.revision !== revision;
  return {
    data: current?.data,
    error: loading ? undefined : current.error,
    loading,
    retry: () => setRevision(value => value + 1),
  };
}

function refreshMemory() {
  window.dispatchEvent(new Event(REFRESH));
}

function SearchField({ value, onChange, label, inputRef, maxLength }: {
  value: string; onChange: (next: string) => void; label: string; inputRef?: RefObject<HTMLInputElement>; maxLength?: number;
}) {
  const fallbackRef = useRef<HTMLInputElement>(null);
  const input = inputRef ?? fallbackRef;
  return (
    <div className="mem-search">
      <Search size={16} aria-hidden="true" />
      <input ref={input} aria-label={label} placeholder={label} value={value} maxLength={maxLength} onChange={e => onChange(e.target.value)} />
      {value && <button type="button" className="mem-icon-button" aria-label={'清空' + label} onClick={() => {
        onChange(''); input.current?.focus();
      }}><X size={14} aria-hidden="true" /></button>}
    </div>
  );
}

function Loading({ label = '正在读取记忆' }: { label?: string }) {
  return <div className="mem-skeleton" role="status" aria-label={label}><span /><span /><span /></div>;
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="mem-error" role="alert"><CircleAlert size={16} aria-hidden="true" />
    <span>{message}</span><button className="mem-link" type="button" onClick={onRetry}>重试</button></div>;
}

function ProjectLink({ directory, active, showPath, onSelect }: {
  directory: string; active: boolean; showPath?: boolean; onSelect: (key: string) => void;
}) {
  return <button type="button" aria-current={active ? 'page' : undefined} className="mem-nav-row mem-project-link"
    onClick={() => onSelect('proj:' + directory)} title={directory}>
    <Folder size={17} aria-hidden="true" />
    <span><strong>{baseName(directory)}</strong>{showPath && <small>{directory}</small>}</span>
  </button>;
}

function ProjectPicker({ directories, activeProject, onSelect, onClose }: {
  directories: string[]; activeProject: string | undefined; onSelect: (key: string) => void; onClose: () => void;
}) {
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const query = search.trim().toLowerCase().replace(/\\/g, '/');
  const matching = directories.filter(directory => directory.toLowerCase().replace(/\\/g, '/').includes(query));
  return <FeatureDialog title="查找项目" width={480} onClose={onClose} onOpened={() => searchInput.current?.focus()}>
    <div className="mem-project-picker">
      <SearchField value={search} onChange={setSearch} label="搜索项目名或路径" inputRef={searchInput} />
      <div className="mem-project-results">
        {matching.length ? matching.map(directory => <ProjectLink key={directory} directory={directory}
          active={directory === activeProject} onSelect={onSelect} showPath />)
          : <p className="mem-nav-empty" role="status">没有匹配的项目</p>}
      </div>
    </div>
  </FeatureDialog>;
}

export function MemoryListPanel({
  selectedKey, onSelect, compact = false,
}: { selectedKey: string | null; onSelect: (key: string) => void; compact?: boolean }) {
  const summary = useMemoryData<{ byStatus?: Record<string, number> }>('/api/memstore/summary', true);
  const projects = useMemoryData<{ projects?: Array<{ project_dir: string }> }>('/api/library/stats', true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const directories = (projects.data?.projects ?? []).map(project => project.project_dir);
  const activeProject = selectedKey?.startsWith('proj:') ? selectedKey.slice(5) : undefined;
  const firstProjects = directories.slice(0, PROJECT_SHORTCUT_LIMIT);
  const shortcuts = activeProject && !firstProjects.includes(activeProject)
    ? [activeProject, ...firstProjects.slice(0, PROJECT_SHORTCUT_LIMIT - 1)]
    : firstProjects;
  const hasMoreProjects = directories.some(directory => !shortcuts.includes(directory));
  const pending = summary.data?.byStatus?.candidate ?? 0;

  return (
    <nav className={'mem-nav' + (compact ? ' mem-nav--compact' : '')} aria-label="记忆导航" data-memory-panel>
      <div className="mem-nav-scroll">
        <div className="mem-nav-group">
          {COLLECTIONS.map(({ key, label, icon: Icon }) => (
            <button key={key} type="button" aria-current={selectedKey === key ? 'page' : undefined}
              className="mem-nav-row" onClick={() => onSelect(key)}>
              <Icon size={17} aria-hidden="true" /><span>{label}</span>
              {key === 'govern:candidate' && pending > 0 && <small className="mem-count">{pending}</small>}
            </button>
          ))}
          {summary.error && <ErrorState message="待确认数量读取失败" onRetry={summary.retry} />}
        </div>
        <div className="mem-nav-group">
          <h3>记忆来源</h3>
          {DOCUMENTS.map(({ key, label, icon: Icon }) => (
            <button key={key} type="button" aria-current={selectedKey === key ? 'page' : undefined}
              className="mem-nav-row" onClick={() => onSelect(key)}>
              <Icon size={17} aria-hidden="true" /><span>{label}</span>
            </button>
          ))}
        </div>
        <div className="mem-nav-group" data-memory-projects>
          <h3>项目</h3>
          {projects.error ? <ErrorState message="项目列表读取失败" onRetry={projects.retry} />
            : projects.loading && !projects.data ? <Loading label="正在读取项目" />
            : !shortcuts.length ? <p className="mem-nav-empty">暂无项目记忆</p>
            : shortcuts.map(directory => <ProjectLink key={directory} directory={directory}
              active={directory === activeProject} onSelect={onSelect} />)}
          {hasMoreProjects && <button type="button" className="mem-nav-row mem-more-projects" aria-haspopup="dialog"
            onClick={() => setPickerOpen(true)}><Search size={17} aria-hidden="true" />查找项目</button>}
        </div>
      </div>
      {pickerOpen && <ProjectPicker directories={directories} activeProject={activeProject} onClose={() => setPickerOpen(false)}
        onSelect={key => { setPickerOpen(false); onSelect(key); }} />}
    </nav>
  );
}

interface MemoryDetailProps {
  selection: string;
  onBack?: () => void;
  onSelect: (key: string) => void;
  onOpenConversation: (key: string) => void;
  onOpenProjectHistory: (project: string) => void;
}

export function MemoryDetail({ selection, onBack, onSelect, onOpenConversation, onOpenProjectHistory }: MemoryDetailProps) {
  const project = selection.startsWith('proj:') ? selection.slice(5) : null;
  const assistantOnly = selection === 'govern:assistant';
  const item = [...COLLECTIONS, ...DOCUMENTS].find(entry => entry.key === selection);
  const title = project ? baseName(project) : item?.label ?? '记忆';
  const desc = project || ({
    [DEFAULT_MEMORY_VIEW]: '查找已保存的偏好、事实和项目决定。',
    'govern:assistant': '在桌面或微信对私人助理说「记住…」，保存的内容会出现在这里。',
    'govern:candidate': '查看对话来源，再决定哪些内容值得记住。',
    'govern:conflicts': '比较不一致的记忆，确认以后保留哪一条。',
    core: '跨会话使用的事实与工作约定。',
    user: '你希望 Clab 了解的背景和偏好。',
    local: '查看各 Agent 已保存在本机的记忆文件。',
  } as Record<string, string>)[selection];
  const [drafts, setDrafts] = useState<Partial<Record<'core' | 'user', string>>>({});
  const setDraft = (type: 'core' | 'user', text?: string) => setDrafts(current => ({ ...current, [type]: text }));

  return (
    <div className="mem-detail" data-memory-detail key={selection}>
      <div className="mem-page">
        {onBack && <button className="mem-back" type="button" onClick={onBack}><ArrowLeft size={16} aria-hidden="true" />记忆</button>}
        <header className="mem-page-header">
          <div className="mem-page-heading"><h1>{title}</h1><p title={project || undefined}>{desc}</p></div>
          {!assistantOnly && (selection.startsWith('govern:') || project) && <CollectionActions project={project ?? undefined} />}
        </header>
        {selection === 'govern:conflicts' ? <ConflictList onOpenConversation={onOpenConversation} />
          : assistantOnly || selection === 'govern:active' || selection === 'govern:candidate' ? (
            <MemoryList status={selection === 'govern:candidate' ? 'candidate' : 'active'} assistantOnly={assistantOnly}
              onOpenConversation={onOpenConversation} onOpenReview={assistantOnly ? undefined : () => onSelect('govern:candidate')} />
          ) : project ? (
            <ProjectMemory project={project} onOpenConversation={onOpenConversation} onOpenProjectHistory={onOpenProjectHistory} />
          ) : selection === 'local' ? <LocalMemory />
          : selection === 'core' || selection === 'user' ? (
            <OwnMemory kind={selection} draft={drafts[selection]} onDraft={text => setDraft(selection, text)} />
          ) : null}
      </div>
    </div>
  );
}


type Feedback = { text: string; error?: boolean };

function Status({ feedback }: { feedback?: Feedback }) {
  return feedback && <p className={'mem-feedback' + (feedback.error ? ' mem-feedback--error' : '')}
    role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>;
}

function CollectionActions({ project }: { project?: string }) {
  const [running, setRunning] = useState<'reflect' | 'consolidate'>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [confirm, setConfirm] = useState(false);
  const run = async (action: 'reflect' | 'consolidate') => {
    if (running) return;
    setRunning(action);
    setFeedback(undefined);
    try {
      const { summary = {} } = await readJson<{ summary?: Record<string, number> }>(
        api.post('/api/memstore/' + action, project && action === 'reflect' ? jsonBody({ project }) : undefined),
        action === 'reflect' ? '提取失败，请重试。' : '整理失败，请重试。',
      );
      setFeedback({ text: action === 'reflect'
        ? '新增 ' + (summary.candidates ?? 0) + ' 条待确认记忆，发现 ' + (summary.conflicts ?? 0) + ' 项冲突'
        : '处理了 ' + (summary.expiredHandoffs ?? 0) + ' 条过期交接和 ' + (summary.dedupedCandidates ?? 0) + ' 条重复候选' });
      setConfirm(false);
      refreshMemory();
    } catch (error) {
      setFeedback({ text: (error as Error).message, error: true });
    } finally { setRunning(undefined); }
  };
  return (
    <div className="mem-page-tools">
      <div className="mem-actions">
        <button className="tc-btn-secondary" type="button" disabled={Boolean(running)} onClick={() => void run('reflect')}>
          <ArrowDownToLine size={16} aria-hidden="true" />{running === 'reflect' ? '正在提取…' : '从对话提取'}
        </button>
        {!project && <button className="mem-text-button" type="button" aria-expanded={confirm}
          disabled={Boolean(running)} onClick={() => setConfirm(value => !value)}>整理</button>}
      </div>
      {confirm && <div className="mem-inline-panel">
        <p>整理会处理过期的交接和重复的待确认记忆。</p>
        <button className="tc-btn-secondary" type="button" disabled={Boolean(running)}
          onClick={() => void run('consolidate')}>{running === 'consolidate' ? '正在整理…' : '确认整理'}</button>
      </div>}
      <Status feedback={feedback} />
    </div>
  );
}

function useReviewActions() {
  const lock = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>();
  const commit = async (id: string, url: string, body: object, done: string, onSuccess: () => void) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(id);
    setFeedback(undefined);
    try {
      await readJson(api.post(url, jsonBody(body)), '操作失败，请重试。');
      onSuccess();
      setFeedback({ text: done });
      refreshMemory();
    } catch (error) {
      setFeedback({ text: (error as Error).message, error: true });
    } finally {
      lock.current = false;
      setBusy(null);
    }
  };
  return { busy, feedback, commit };
}

function Meta({ memory }: { memory: MemRow }) {
  const date = new Date(memory.recorded_at);
  return (
    <span className="mem-meta">
      <span>{TYPES[memory.type] ?? memory.type}</span>
      <span title={memory.scope_key ?? undefined}>
        {memory.scope === 'session' && memory.scope_key === ASSISTANT_SESSION_ID ? '助理私有' : SCOPES[memory.scope] ?? memory.scope}
        {memory.scope_key && memory.scope === 'project' ? ' ' + baseName(memory.scope_key) : ''}
      </span>
      {Number.isFinite(date.getTime()) && <time dateTime={date.toISOString()}>{date.toLocaleDateString()}</time>}
    </span>
  );
}

function MemoryList({ status, project, assistantOnly = false, onOpenConversation, onOpenReview }: {
  status: 'candidate' | 'active'; project?: string; assistantOnly?: boolean;
  onOpenConversation: (key: string) => void; onOpenReview?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [preview, setPreview] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [type, setType] = useState('');
  const [visible, setVisible] = useState(40);
  const [expanded, setExpanded] = useState<string>();
  const [confirm, setConfirm] = useState<'invalidate' | 'delete-preference'>();
  const [edit, setEdit] = useState<{ id: string; claim: string }>();
  const [removed, setRemoved] = useState<string[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const detailId = useId();
  const review = useReviewActions();
  useEffect(() => {
    const timeout = setTimeout(() => setSubmitted(query.trim()), 220);
    return () => clearTimeout(timeout);
  }, [query]);

  const params = new URLSearchParams({ status });
  if (assistantOnly) { params.set('scope', 'session'); params.set('scopeKey', ASSISTANT_SESSION_ID); }
  else if (project) { params.set('scope', 'project'); params.set('scopeKey', project); }
  if (type) params.set('type', type);
  if (submitted) params.set('q', submitted);
  const filterIdentity = params.toString();
  params.set('limit', String(visible + 1));
  const result = useMemoryData<{ memories?: MemRow[] }>(
    preview ? '/api/memstore/assistant/preview' : '/api/memstore?' + params,
    true, preview ? 'preview:' + submitted : filterIdentity, preview ? submitted : undefined);
  const allRows = (result.data?.memories ?? []).filter(row => !removed.includes(row.id));
  const rows = allRows.slice(0, visible);
  const pendingQuery = submitted !== query.trim();
  const filtered = !preview && Boolean(submitted || type);
  const candidate = status === 'candidate';
  const clearSelection = () => { setVisible(40); setExpanded(undefined); setConfirm(undefined); setEdit(undefined); };
  const reset = () => { setQuery(''); setSubmitted(''); setType(''); clearSelection(); };

  const act = (id: string, action: 'approve' | 'reject' | 'invalidate' | 'delete-preference') => void review.commit(
    id, '/api/memstore/' + encodeURIComponent(id) + '/' + action, { by: 'user' },
    action === 'approve' ? '已保存到记忆' : action === 'reject' ? '已忽略这条建议'
      : action === 'delete-preference' ? '已删除这条私有偏好' : '已停止使用这条记忆',
    () => {
      setRemoved(ids => [...ids, id]);
      setExpanded(undefined);
      setConfirm(undefined);
      heading.current?.focus({ preventScroll: true });
    },
  );
  const saveEdit = (id: string, claim: string) => void review.commit(
    id, '/api/memstore/' + encodeURIComponent(id) + '/supersede', { claim }, '已更新记忆',
    () => {
      setEdit(undefined);
      setExpanded(undefined);
    },
  );

  return (
    <section aria-label={candidate ? '待确认记忆' : '已保存记忆'} className="mem-collection">
      <div className="mem-toolbar">
        <SearchField value={query} inputRef={inputRef} label={preview ? '输入提问，例如「这次请用英文回答」' : '搜索记忆内容'}
          maxLength={preview ? 1500 : undefined} onChange={value => { setQuery(value); clearSelection(); }} />
        {!preview && <EnumSelect label="记忆类型" size="compact" value={type} onChange={value => { setType(value); clearSelection(); }}
          options={[{ value: '', label: '全部类型', Icon: ListFilter },
            ...Object.entries(TYPES).map(([value, label]) => ({ value, label, Icon: ListFilter }))]} />}
        {assistantOnly && <button className="tc-btn-secondary" type="button" aria-pressed={preview}
          disabled={Boolean(review.busy)} onClick={() => { reset(); setPreview(!preview); inputRef.current?.focus(); }}>
          {preview ? '退出预览' : '预览偏好'}</button>}
      </div>
      <h2 ref={heading} className="sr-only" tabIndex={-1}>{candidate ? '待确认列表' : '已保存列表'}</h2>
      {assistantOnly && <p className="mem-note">{preview
        ? '预览助理私聊会带入的已确认偏好。提问仅在本机匹配，不保存，也不调用模型。'
        : '更换模型后，助理仍会使用这里的偏好。群聊和其他成员不会收到这些偏好。'}</p>}
      <Status feedback={review.feedback} />
      {!pendingQuery && result.error && <ErrorState message={result.error} onRetry={result.retry} />}
      {pendingQuery || (!result.data && !result.error) ? <Loading /> : !result.data ? null
        : !rows.length ? (
          <EmptyState compact icon={filtered ? Search : candidate ? ClipboardCheck : BookmarkCheck}
            title={filtered ? '没有找到匹配的记忆' : candidate ? '没有待确认的记忆' : '还没有已保存的记忆'}
            description={filtered ? '试试简短的关键词，或取消类型筛选。'
              : assistantOnly ? '请在助理会话里说「记住」和要保存的内容。'
                : candidate ? '从对话提取的建议会出现在这里。' : '在待确认列表保存一条建议，它就会出现在这里。'}
            action={filtered ? '清除筛选' : !candidate && onOpenReview ? '查看待确认' : undefined}
            onAction={filtered ? reset : onOpenReview} />
        ) : (
          <>
            <div className="mem-rows" aria-busy={result.loading}>
              {rows.map(memory => {
                const opened = expanded === memory.id;
                const canEdit = !candidate && memory.scope === 'session' && memory.scope_key === ASSISTANT_SESSION_ID;
                const pendingEdit = edit?.id === memory.id ? edit : undefined;
                return (
                  <article className="mem-record" key={memory.id} data-open={opened}>
                    <button type="button" className="mem-record-toggle" aria-expanded={opened}
                      aria-controls={opened ? detailId : undefined}
                      onClick={() => { setExpanded(opened ? undefined : memory.id); setConfirm(undefined); setEdit(undefined); }}>
                      <span className="mem-record-main">
                        <span className="mem-claim">{memory.claim}</span>
                        {memory.preview && <span className="mem-note block">
                          {!memory.preview.effective ? '本次不带入' : memory.preview.effective === memory.claim
                            ? '本次带入' : '本次只带入「' + memory.preview.effective + '」'} · {memory.preview.reason}
                        </span>}
                        <Meta memory={memory} />
                      </span>
                      <span className="mem-record-affordance">{opened ? '收起' : candidate ? '查看并确认' : '查看来源'}
                        <ChevronRight size={16} aria-hidden="true" /></span>
                    </button>
                    {opened && (
                      <div className="mem-record-detail" id={detailId}>
                        <Evidence key={memory.id} id={memory.id} onOpenConversation={onOpenConversation} />
                        {pendingEdit ? <form className="mem-record-edit" onSubmit={event => {
                          event.preventDefault();
                          if (pendingEdit.claim.trim() && pendingEdit.claim.trim() !== memory.claim) saveEdit(memory.id, pendingEdit.claim.trim());
                        }}>
                          <textarea autoFocus rows={3} maxLength={ASSISTANT_MEMORY_LIMIT}
                            aria-label="记忆内容" className="tc-input w-full px-3 py-2 text-body"
                            value={pendingEdit.claim} disabled={Boolean(review.busy)}
                            onChange={event => setEdit({ id: memory.id, claim: event.target.value })} />
                          <div className="mem-actions">
                            <button className="tc-btn-brand" type="submit" disabled={Boolean(review.busy) || !pendingEdit.claim.trim() || pendingEdit.claim.trim() === memory.claim}>保存修改</button>
                            <button className="mem-text-button" type="button" disabled={Boolean(review.busy)} onClick={() => setEdit(undefined)}>取消</button>
                          </div>
                        </form> : <div className="mem-actions">
                          {candidate ? (
                            <>
                              <button className="tc-btn-brand" type="button" disabled={Boolean(review.busy)}
                                onClick={() => act(memory.id, 'approve')}>保存到记忆</button>
                              <button className="mem-text-button" type="button" disabled={Boolean(review.busy)}
                                onClick={() => act(memory.id, 'reject')}>忽略这条</button>
                            </>
                          ) : confirm ? (
                            <>
                              <span className="mem-note">{confirm === 'delete-preference'
                                ? '永久删除这条偏好及其修订记录，保留原聊天记录。'
                                : '这条记忆将停止用于后续会话。'}</span>
                              <button className="tc-btn-secondary" type="button" disabled={Boolean(review.busy)}
                                onClick={() => act(memory.id, confirm)}>{confirm === 'delete-preference' ? '确认删除' : '确认停止使用'}</button>
                              <button className="mem-text-button" type="button" disabled={Boolean(review.busy)} onClick={() => setConfirm(undefined)}>取消</button>
                            </>
                          ) : <>
                            {canEdit && <button className="mem-text-button" type="button" disabled={Boolean(review.busy)}
                              onClick={() => setEdit({ id: memory.id, claim: memory.claim })}>修改</button>}
                            <button className="mem-text-button" type="button" disabled={Boolean(review.busy)} onClick={() => setConfirm('invalidate')}>停止使用</button>
                            {canEdit && memory.type === 'preference' && memory.author === 'user' &&
                              <button className="mem-text-button" type="button" disabled={Boolean(review.busy)}
                                onClick={() => setConfirm('delete-preference')}>删除</button>}
                          </>}
                          {review.busy === memory.id && <span className="mem-note" role="status">正在保存…</span>}
                        </div>}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
            {allRows.length > visible && visible < 500 &&
              <button type="button" className="tc-btn-secondary mem-more" disabled={result.loading}
                onClick={() => setVisible(count => Math.min(count + 40, 500))}>加载更多</button>}
          </>
        )}
    </section>
  );
}

function Evidence({ id, onOpenConversation }: { id: string; onOpenConversation: (key: string) => void }) {
  const result = useMemoryData<{ evidence?: EvidenceRow[] }>('/api/memstore/' + encodeURIComponent(id) + '/evidence');
  const rows = result.data?.evidence ?? [];
  return (
    <div className="mem-evidence">
      <h3>来源</h3>
      {result.error ? <ErrorState message={result.error} onRetry={result.retry} /> : !result.data ? <Loading label="正在读取来源" />
        : !rows.length ? <p className="mem-note">这条记忆没有可查看的来源。</p>
        : rows.map((e, index) => {
          const canOpen = Boolean(e.conv_key && !e.conv_key.startsWith('manual:') &&
            (!e.source_kind || e.source_kind === 'conversation'));
          const label = e.conv_key.startsWith('manual:assistant-memory-edit') ? '手动修改' : e.source_kind === 'import' ? '导入记录' : e.paper_title
            || (e.source_kind === 'paper' ? '论文' + (e.paper_id ? '：' + e.paper_id : '') : '会话摘录');
          return (
            <figure key={index}>
              <figcaption>{label}{e.msg_seq != null ? '，第 ' + e.msg_seq + ' 条消息' : ''}</figcaption>
              {e.quote && <blockquote>{e.quote}</blockquote>}
              {canOpen && <button className="mem-link" type="button" onClick={() => onOpenConversation(e.conv_key)}>
                打开原会话 <ArrowUpRight size={14} aria-hidden="true" />
              </button>}
            </figure>
          );
        })}
    </div>
  );
}


function ConflictList({ onOpenConversation }: { onOpenConversation: (key: string) => void }) {
  const result = useMemoryData<{ conflicts?: ConflictRow[] }>('/api/memstore/conflicts', true);
  const [removed, setRemoved] = useState<string[]>([]);
  const review = useReviewActions();
  const heading = useRef<HTMLHeadingElement>(null);
  const rows = (result.data?.conflicts ?? []).filter(row => !removed.includes(row.id));
  return (
    <section className="mem-collection flex flex-1 flex-col" aria-label="冲突列表">
      <h2 ref={heading} className="sr-only" tabIndex={-1}>冲突列表</h2>
      <Status feedback={review.feedback} />
      {result.error ? <ErrorState message={result.error} onRetry={result.retry} /> : !result.data ? <Loading />
        : !rows.length ? <DetailEmptyState message="没有待处理的冲突" description="发现相互矛盾的记忆时，可以在这里比较和处理。" />
        : rows.map(row => <ConflictCard key={row.id} row={row} busy={review.busy !== null} onOpenConversation={onOpenConversation}
          onResolve={choice => void review.commit(
            row.id, '/api/memstore/conflicts/' + encodeURIComponent(row.id) + '/resolve', { keep: choice }, '已处理这项冲突',
            () => { setRemoved(ids => [...ids, row.id]); heading.current?.focus({ preventScroll: true }); },
          )} />)}
    </section>
  );
}

function ConflictCard({ row, busy, onResolve, onOpenConversation }: {
  row: ConflictRow; busy: boolean; onResolve: (choice: 'a' | 'b' | 'both') => void; onOpenConversation: (key: string) => void;
}) {
  const [choice, setChoice] = useState<'a' | 'b' | 'both'>();
  const [source, setSource] = useState<string>();
  const group = useId();
  const earlier = row.a && row.b && row.b.recorded_at < row.a.recorded_at ? 'b' : 'a';
  const newer = earlier === 'a' ? 'b' : 'a';
  return (
    <form className="mem-conflict" onSubmit={e => { e.preventDefault(); if (choice && !busy) onResolve(choice); }}>
      <fieldset disabled={busy}>
        <legend className="sr-only">选择要保留的记忆</legend>
        <div className="mem-compare">
          {([earlier, newer] as const).map(side => {
            const memory = row[side];
            return (
              <div className="mem-compare-option" key={side}>
                <label>
                  <span className="mem-compare-caption"><input type="radio" name={group} checked={choice === side} disabled={!memory}
                    onChange={() => setChoice(side)} />{side === earlier ? '保留较早的记忆' : '保留较新的记忆'}</span>
                  <span className="mem-claim">{memory?.claim || '记忆内容不可用'}</span>
                  {memory && <Meta memory={memory} />}
                </label>
                {memory && <button type="button" className="mem-link" aria-expanded={source === memory.id}
                  onClick={() => setSource(source === memory.id ? undefined : memory.id)}>
                  {source === memory.id ? '收起来源' : '查看来源'}</button>}
                {memory && source === memory.id && <Evidence id={memory.id} onOpenConversation={onOpenConversation} />}
              </div>
            );
          })}
        </div>
        <div className="mem-conflict-footer">
          <label><input type="radio" name={group} checked={choice === 'both'} disabled={!row.a || !row.b}
            onChange={() => setChoice('both')} />两条都保留</label>
          <button className="tc-btn-brand" type="submit" disabled={!choice || busy}>{busy ? '正在保存…' : '确认处理'}</button>
        </div>
      </fieldset>
    </form>
  );
}

function OwnMemory({ kind, draft, onDraft }: { kind: 'core' | 'user'; draft?: string; onDraft: (text?: string) => void }) {
  const source = useMemoryData<Partial<Record<'core' | 'user', string>>>('/api/memory', true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string>();
  const [feedback, setFeedback] = useState<Feedback>();
  const editing = draft !== undefined;
  const text = (source.loading ? saved ?? source.data?.[kind] : source.data?.[kind] ?? saved) ?? '';
  const name = kind === 'core' ? '全局记忆' : '用户档案';

  const save = async () => {
    if (!editing || saving) return;
    setSaving(true);
    setFeedback(undefined);
    try {
      const result = await readJson<{ core?: { overBudget?: boolean }; user?: { overBudget?: boolean } }>(
        api.put('/api/memory', jsonBody({ [kind]: draft })), '保存失败，请重试。',
      );
      setSaved(draft);
      onDraft(undefined);
      setFeedback({ text: result[kind]?.overBudget ? '已保存。内容较长，使用时可能只读取前面的部分。' : '已保存' });
      refreshMemory();
    } catch (error) {
      setFeedback({ text: (error as Error).message, error: true });
    } finally { setSaving(false); }
  };

  if (source.error && !editing && saved === undefined) return <ErrorState message={source.error} onRetry={source.retry} />;
  if (!source.data && !editing && saved === undefined) return <Loading />;

  return (
    <section className="mem-document">
      {editing ? (
        <form onSubmit={e => { e.preventDefault(); void save(); }}>
          <textarea autoFocus aria-label={name} value={draft} disabled={saving} onChange={e => onDraft(e.target.value)} />
          <div className="mem-actions">
            <button className="tc-btn-brand" type="submit" disabled={saving || draft === text}>{saving ? '正在保存…' : '保存'}</button>
            <button className="mem-text-button" type="button" disabled={saving} onClick={() => { onDraft(undefined); setFeedback(undefined); }}>取消</button>
          </div>
        </form>
      ) : (
        <>
          <button className="tc-btn-secondary" type="button" onClick={() => { onDraft(text); setFeedback(undefined); }}>
            {text.trim() ? '编辑' : '添加内容'}
          </button>
          {text.trim() ? <pre>{text}</pre> : <p className="mem-note">这里还没有内容。</p>}
        </>
      )}
      <Status feedback={feedback} />
    </section>
  );
}

function LocalMemory() {
  const result = useMemoryData<{ documents?: LocalDocument[] }>('/api/memory/local-agents');
  const [query, setQuery] = useState('');
  if (result.error) return <ErrorState message={result.error} onRetry={result.retry} />;
  if (!result.data) return <Loading />;
  const documents = result.data.documents ?? [];
  const matching = documents.filter(doc => (doc.source + ' ' + doc.name).toLowerCase().includes(query.trim().toLowerCase()));
  if (!documents.length) return <DetailEmptyState message="暂无本机记忆" description="Agent 在本机保存的记忆文件会出现在这里。" />;
  return (
    <section>
      {documents.length > 3 && <div className="mem-toolbar"><SearchField value={query} onChange={setQuery} label="查找 Agent 或文件" /></div>}
      {matching.length ? <LocalMemoryDocuments documents={matching} />
        : <EmptyState compact icon={Search} title="没有匹配的文件" action="清除搜索" onAction={() => setQuery('')} />}
    </section>
  );
}

function LocalMemoryDocuments({ documents, openSingle = true }: { documents: LocalDocument[]; openSingle?: boolean }) {
  return (
    <div className="mem-files">
      {documents.map((doc, index) => (
        <details key={doc.source + ':' + doc.name + ':' + index} open={openSingle && documents.length === 1 ? true : undefined}>
          <summary><FileText size={17} aria-hidden="true" /><span>{doc.name}<small>{doc.source}</small></span><ChevronRight size={16} aria-hidden="true" /></summary>
          <pre>{doc.text}</pre>
        </details>
      ))}
    </div>
  );
}

function ProjectReferences({ project }: { project: string }) {
  const result = useMemoryData<{ documents: LocalDocument[]; recent_handoff: { summary: string } | null }>(
    '/api/memory/project/references?cwd=' + encodeURIComponent(project), true,
  );
  if (result.error) return <ErrorState message={result.error} onRetry={result.retry} />;
  if (!result.data) return <Loading />;
  const { documents, recent_handoff } = result.data;
  if (!documents.length && !recent_handoff) return <p className="mem-note">暂无项目资料或交接。</p>;
  return <>
    {recent_handoff && <div className="mem-files"><details>
      <summary><FileText size={17} aria-hidden="true" /><span>最近交接</span><ChevronRight size={16} aria-hidden="true" /></summary>
      <pre>{recent_handoff.summary}</pre>
    </details></div>}
    {!!documents.length && <LocalMemoryDocuments documents={documents} openSingle={false} />}
  </>;
}

function ProjectMemory({ project, onOpenConversation, onOpenProjectHistory }: {
  project: string; onOpenConversation: (key: string) => void; onOpenProjectHistory: (project: string) => void;
}) {
  const result = useMemoryData<{ payload: ProjectPayload | null }>(
    '/api/memory/project?cwd=' + encodeURIComponent(project), true,
  );
  const [review, setReview] = useState(false);
  const [showReferences, setShowReferences] = useState(false);
  if (result.error) return <ErrorState message={result.error} onRetry={result.retry} />;
  if (!result.data) return <Loading />;
  const payload = result.data.payload;
  const memories = payload?.approved_memories ?? [];
  const pendingCount = payload?.pending_count ?? 0;
  return (
    <div className="mem-project">
      <Section title="已确认记忆">
        {memories.length ? <ul>{memories.map(({ title, text }, index) => (
          <li key={index}>{title && title !== text ? `${title}：${text}` : text}</li>
        ))}</ul> : <p className="mem-note">这个项目还没有已确认的记忆。</p>}
      </Section>
      {(pendingCount > 0 || review) && (
        <Section title="待确认的项目记忆" action={
          <button className="mem-link" type="button" aria-expanded={review} onClick={() => setReview(value => !value)}>
            {review ? '收起' : '查看 ' + pendingCount + ' 条'}</button>
        }>
          {review && <MemoryList status="candidate" project={project} onOpenConversation={onOpenConversation} />}
        </Section>
      )}
      <Section title="项目资料" action={<div className="flex items-center gap-3">
        <button className="mem-link" type="button" onClick={() => onOpenProjectHistory(project)}>
          全部会话 <ArrowUpRight size={15} aria-hidden="true" />
        </button>
        <button className="mem-link" type="button" aria-expanded={showReferences} onClick={() => setShowReferences(value => !value)}>
          {showReferences ? '收起资料' : '展开资料'}
        </button>
      </div>}>
        {showReferences && <ProjectReferences project={project} />}
      </Section>
    </div>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="mem-section">
      <div className="mem-section-heading"><h2>{title}</h2>{action}</div>
      {children}
    </section>
  );
}
