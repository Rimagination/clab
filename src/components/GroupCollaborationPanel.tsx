import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { ChevronLeft, ChevronRight, Split, X } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import {
  RESEARCH_MODELS, RESEARCH_ROLES, RESEARCH_TASK_LIMIT, TRIAL_VARIANTS,
  type ResearchAgent, type ResearchBatch, type ResearchRole, type ResearchTeamDraft, type ResearchTeamState,
  type ResearchTrialCell, type TrialVariant,
} from '../../shared/research-team';
import { useOverflowY } from '../hooks/useOverflowY';
import { api } from '../api';
import { AnswerMarkdown } from './AnswerMarkdown';
import { ResearchBookPanel } from './ResearchBookPanel';
import { ResearchProject } from './ResearchProject';
import { ResearchBookComparison } from './ResearchBookComparison';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import './group-work-settings.css';

const INITIAL_DRAFT: ResearchTeamDraft = {
  models: { codex: '', gemini: '' },
  variants: {
    A: { plan: 'codex', search: 'gemini', review: 'codex', report: 'codex' },
    B: { plan: 'codex', search: 'gemini', review: 'gemini', report: 'codex' },
  },
};

const inputClass = 'tc-input w-full min-w-0 px-2.5 py-1.5 text-body';
const muted = 'text-[var(--td-text-color-secondary)]';
const count = (value: number) => value.toLocaleString();

async function read<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(payload?.error ?? '操作失败，请刷新后重试。');
  return payload as T;
}

function usage(cell: ResearchTrialCell) {
  if (cell.tokens === undefined) return cell.missingUsage ? '未上报' : '—';
  return cell.missingUsage ? `${count(cell.tokens)}（部分未上报）` : count(cell.tokens);
}

function duration(ms: number | undefined) {
  if (ms === undefined) return '—';
  const seconds = ms / 1000;
  return seconds < 60 ? `${seconds.toFixed(1)} 秒` : `${Math.floor(seconds / 60)} 分 ${Math.floor(seconds % 60)} 秒`;
}

export function GroupCollaborationPanel({ sessionId, groupTitle, onMemoryChange, research, showBook = true, settings, assignments, tools, openFromComposer }: {
  openFromComposer?: Ref<() => void>;
  sessionId: string;
  groupTitle?: string;
  onMemoryChange: (memory: string) => void;
  research: boolean;
  showBook?: boolean;
  settings?: ReactNode;
  assignments?: ReactNode;
  tools?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { ref: contentRef, el: content, overflowing } = useOverflowY<HTMLDivElement>();
  const title = useId();
  const path = `/api/research/${encodeURIComponent(sessionId)}/team`;
  const [open, setLocalOpen] = useState(false);
  const [selectedView, setView] = useState<'collaboration' | 'tools' | 'setup' | 'results' | 'book' | 'project'>(settings ? 'collaboration' : 'setup');
  const view = research || (tools && selectedView === 'tools') ? selectedView : 'collaboration';
  const experiment = view === 'setup' || view === 'results';
  const location = useLocation();
  const focusChapter = research && showBook ? /^#book-decision-(ch\d{2})$/.exec(location.hash)?.[1] : undefined;
  const [team, setTeam] = useState<ResearchTeamState>();
  const [draft, setDraft] = useState(INITIAL_DRAFT);
  const [tasks, setTasks] = useState('');
  const [criteria, setCriteria] = useState('');
  const [batch, setBatch] = useState<ResearchBatch>();
  const [batchId, setBatchId] = useState('');
  const [selectedTask, setSelectedTask] = useState(0);
  const [learnedVariant, setLearnedVariant] = useState<TrialVariant>('A');
  const [experience, setExperience] = useState('');
  const [versionName, setVersionName] = useState('');
  const [publishVariant, setPublishVariant] = useState<TrialVariant>('A');
  const [versionId, setVersionId] = useState(0);
  const [apply, setApply] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const mutation = useRef(false);

  function send(suffix: string, body?: unknown) {
    return api.post(path + suffix, body === undefined ? undefined : {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  async function mutate(action: () => Promise<void>) {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    setSaved('');
    try { await action(); } catch (err) { setError((err as Error).message); }
    finally { mutation.current = false; setBusy(false); }
  }

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);

  function showSettings() {
    setView(settings ? 'collaboration' : 'setup');
    setLocalOpen(true);
  }
  useImperativeHandle(openFromComposer, () => showSettings);
  useLayoutEffect(() => {
    if (content) content.scrollTop = 0;
  }, [view, content]);

  useEffect(() => {
    if (!open || !research) return;
    const controller = new AbortController();
    void api.get(path, { signal: controller.signal }).then(read<ResearchTeamState>).then(data => {
      if (controller.signal.aborted) return;
      setTeam(data);
      if (!team && data.draft) setDraft(data.draft);
      const current = data.batches.find(item => item.status === 'running');
      if (current) {
        setBatchId(current.id);
        setView(previous => previous === 'setup' ? 'results' : previous);
      } else if (!batchId && data.batches.length) setBatchId(data.batches[0].id);
    }).catch(cause => { if (!controller.signal.aborted) setError((cause as Error).message); });
    return () => controller.abort();
  }, [open, path, research]);

  useEffect(() => {
    if (!focusChapter) return;
    setView('book');
    setLocalOpen(true);
  }, [focusChapter, location.key]);

  const currentBatch = batch?.id === batchId ? batch : undefined;
  const finished = !!currentBatch && currentBatch.status !== 'running';
  useEffect(() => {
    if (!open || view !== 'results' || !batchId || finished) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const data = await read<ResearchBatch>(await api.get(`${path}/batches/${batchId}`, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        if (!mutation.current) {
          setBatch(data);
          if (data.status !== 'running') {
            setTeam(prev => prev && { ...prev, batches: prev.batches.map(item => item.id === data.id ? { ...item, status: data.status } : item) });
            return;
          }
        }
        timer = setTimeout(poll, 1200);
      } catch (err) {
        if (!controller.signal.aborted) setError((err as Error).message);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, view, path, batchId, finished]);

  function selectRole(variant: TrialVariant, role: ResearchRole, agent: ResearchAgent) {
    setDraft(prev => ({ ...prev, variants: { ...prev.variants, [variant]: { ...prev.variants[variant], [role]: agent } } }));
    setSaved('');
  }

  async function start() {
    const next = await read<ResearchBatch>(await send('/batches', {
      config: draft, tasks: tasks.split(/\r?\n/).map(line => line.trim()).filter(Boolean), criteria,
    }));
    setBatch(next);
    setBatchId(next.id);
    setSelectedTask(0);
    setExperience('');
    setVersionName('');
    setView('results');
    setTeam(await read<ResearchTeamState>(await api.get(path)));
  }

  async function assess(cell: ResearchTrialCell, assessment: 'pass' | 'fail') {
    setBatch(await read<ResearchBatch>(await send(`/batches/${batchId}/assess`, {
      taskIndex: cell.taskIndex, variant: cell.variant, assessment,
    })));
  }

  async function learn() {
    const data = await read<{ batch: ResearchBatch; groupMemory: string; profile: ResearchTeamState['profile'] }>(
      await send(`/batches/${batchId}/learn`, { variant: eligible.includes(learnedVariant) ? learnedVariant : eligible[0], text: experience, useAsDefault: apply }),
    );
    setBatch(data.batch);
    onMemoryChange(data.groupMemory);
    setTeam(await read<ResearchTeamState>(await api.get(path)));
  }

  const active = currentBatch?.status === 'running' || team?.batches.some(item => item.status === 'running');
  const eligible = TRIAL_VARIANTS.filter(variant => currentBatch?.cells.some(cell => cell.variant === variant && cell.assessment === 'pass'));
  const assessed = currentBatch?.status === 'complete' && currentBatch.cells.every(cell => cell.assessment);
  const variant = eligible.includes(publishVariant) ? publishVariant : eligible[0];
  const version = team?.versions?.find(item => item.id === versionId) ?? team?.versions?.[0];

  const researchDefaults = <>
    {team?.profile && <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--tc-edge)] px-3 py-2">
      <span className="font-medium">研究基础分工{team.profile.versionId ? ` v${team.profile.versionId}` : ''}</span>
      <span className={`min-w-0 flex-1 break-words text-caption ${muted}`}>
        {RESEARCH_ROLES.map(role => `${role.label} ${RESEARCH_MODELS[team.profile!.roles[role.id]]}`).join(' / ')}
      </span>
      <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void mutate(async () => {
        setTeam(await read<ResearchTeamState>(await send('/reset')));
        setSaved('新任务将使用原有的研究编排。');
      })}>恢复自动分工</button>
    </div>}
    {(version || team?.rollbackId) && <SettingDisclosure className="clab-setting-surface" label="分工版本">
      <div className="grid gap-2">
        {version && <>
          <EnumSelect label="已发布的分工版本" size="field" value={String(version.id)} onChange={value => setVersionId(Number(value))}
            options={team!.versions.map(item => ({ value: String(item.id), label: `v${item.id} ${item.name}` }))} />
          <p className={muted}>{RESEARCH_ROLES.map(role => `${role.label} ${RESEARCH_MODELS[version.profile.roles[role.id]]}`).join(' / ')}</p>
          <p className={`break-words text-caption ${muted}`}>{version.profile.models.codex}，{version.profile.models.gemini}</p>
          <p className="text-caption">达标 {version.passed}/{version.tasks} 项，耗时 {duration(version.elapsedMs)}，Token {version.tokens === undefined ? '未上报' : count(version.tokens)}{version.usageIncomplete && version.tokens !== undefined ? '（统计未齐）' : ''}</p>
          <button type="button" className="tc-btn-secondary justify-self-start" disabled={busy}
            onClick={() => void mutate(async () => {
              setTeam(await read<ResearchTeamState>(await send(`/versions/${version.id}/apply`)));
              setSaved(`本群后续研究任务将使用 v${version.id}。`);
            })}>本群采用此版本</button>
        </>}
        {team?.rollbackId && <button type="button" className="tc-btn-secondary justify-self-start" disabled={busy}
          onClick={() => void mutate(async () => {
            setTeam(await read<ResearchTeamState>(await send('/versions/rollback', { rollbackId: team.rollbackId })));
            setSaved('已恢复上一次的群默认分工。');
          })}>回退到上一次分工</button>}
      </div>
    </SettingDisclosure>}
  </>;

  const sectionButton = 'inline-flex min-h-8 items-center rounded-md px-2.5 py-1 text-secondary hover:bg-[var(--tc-hover-chrome)] aria-pressed:bg-[var(--tc-fill-selected)] aria-pressed:font-semibold';

  return <>
    {!openFromComposer && <button type="button" aria-haspopup="dialog" aria-label="智能体协作" title="智能体协作"
      className={`flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-secondary ${muted} hover:bg-[var(--tc-hover-chrome)]`}
      onClick={showSettings}><Split size={16} aria-hidden="true" /><span>智能体协作</span></button>}
    <dialog ref={dialog} onClose={() => setLocalOpen(false)} aria-labelledby={title}
      className="clab-settings-dialog m-auto max-h-[calc(100dvh-24px)] max-w-none overflow-hidden"
      style={{ width: `min(${research ? 720 : 640}px, calc(100% - 24px))` }}>
      {open && <div className="flex min-h-0 flex-col" data-group-collaboration
        style={{ height: `min(${research ? 680 : 520}px, calc(100dvh - 26px))` }}>
        <header className="clab-settings-dialog__header">
          <div className="clab-settings-dialog__icon"><Split size={16} aria-hidden="true" /></div>
          <div className="min-w-0 flex-1">
            <h2 id={title} className="text-title font-semibold">智能体协作</h2>
            {groupTitle && <p className={`truncate text-caption ${muted}`} title={groupTitle}>{groupTitle}</p>}
          </div>
          {tools && (view === 'collaboration' || view === 'tools') && <button type="button"
            className="group-advanced-link"
            aria-label={view === 'tools' ? '返回协作设置' : '高级设置'}
            onClick={() => setView(view === 'tools' ? 'collaboration' : 'tools')}>
            {view === 'tools'
              ? <><ChevronLeft size={14} aria-hidden="true" />返回</>
              : <>高级设置<ChevronRight size={14} aria-hidden="true" /></>}
          </button>}
          <button type="button" aria-label="关闭智能体协作" title="关闭智能体协作" onClick={() => dialog.current?.close()}
            className="tc-icon-btn size-8 shrink-0"><X size={16} aria-hidden="true" /></button>
        </header>
        {research && view !== 'tools' && (settings || showBook) && <nav aria-label="智能体协作" className="flex shrink-0 flex-wrap gap-1 border-b border-[var(--tc-edge)] px-3 py-2 sm:px-4">
          {settings && <button type="button" aria-pressed={view === 'collaboration'} className={sectionButton} onClick={() => setView('collaboration')}>协作设置</button>}
          {settings && <button type="button" aria-pressed={view === 'project'} className={sectionButton} onClick={() => setView('project')}>研究项目</button>}
          <button type="button" aria-pressed={experiment} className={sectionButton}
            onClick={() => setView(active ? 'results' : 'setup')}>对照实验{active && <span className="ml-1 font-normal">运行中</span>}</button>
          {showBook && <button type="button" aria-pressed={view === 'book'} className={sectionButton} onClick={() => setView('book')}>章节</button>}
        </nav>}
        <div ref={contentRef} data-fade={overflowing ? '1' : undefined} className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 text-body sm:p-4">
          {error && <p role="alert" className="mb-3 text-[var(--td-error-color)]">{error}</p>}
          {saved && <p role="status" className="mb-3">{saved}</p>}
          {settings && view === 'project' && <ResearchProject sessionId={sessionId} />}
          {settings && <div hidden={view !== 'collaboration'} className="space-y-2.5">
            {settings}
            {research && <div className="space-y-2">
              {assignments}
              {researchDefaults}
            </div>}
          </div>}
          {tools && <div hidden={view !== 'tools'} className="space-y-4">{tools}</div>}
          {experiment && <div role="group" aria-label="对照实验" className="mb-4 flex flex-wrap gap-2">
            <button type="button" aria-pressed={view === 'setup'} className={sectionButton} onClick={() => setView('setup')}>新建实验</button>
            <button type="button" aria-pressed={view === 'results'} className={sectionButton} onClick={() => setView('results')}>对照结果</button>
          </div>}
          {view === 'book' && <>
            <ResearchBookComparison key={sessionId} sessionId={sessionId} team={team} onTeam={setTeam} />
            <ResearchBookPanel sessionId={sessionId} focusChapter={focusChapter} />
          </>}
          {view === 'setup' && <div className="space-y-4">
            {!settings && researchDefaults}
            <SettingDisclosure className="clab-setting-surface" label="实验模型与分工">
              <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  {(Object.keys(RESEARCH_MODELS) as ResearchAgent[]).map(id => <label key={id} className="grid min-w-0 gap-1">
                    <span className="flex flex-wrap items-center gap-x-2 font-medium">
                      {RESEARCH_MODELS[id]} 模型 ID
                      {team && <span className={`text-caption font-normal ${muted}`}>{team.readiness[id] ? '已就绪' : '未就绪'}</span>}
                    </span>
                    <input className={inputClass} autoComplete="off" spellCheck={false} maxLength={96}
                      placeholder={id === 'codex' ? 'gpt-…' : 'gemini-…'} value={draft.models[id]}
                      onChange={event => { setDraft({ ...draft, models: { ...draft.models, [id]: event.target.value.trim() } }); setSaved(''); }} />
                  </label>)}
                </div>
                {team && (!team.readiness.codex || !team.readiness.gemini) && <p className={`text-caption ${muted}`}>在通讯录完成接入后，重新打开智能体协作即可更新状态。</p>}
                <table className="w-full table-fixed text-left">
                  <thead className={`text-caption ${muted}`}><tr className="border-b border-[var(--tc-edge)]">
                    <th scope="col" className="w-[36%] py-2 font-medium">研究环节</th>
                    <th scope="col" className="px-1 py-2 font-medium">组合 A</th>
                    <th scope="col" className="px-1 py-2 font-medium">组合 B</th>
                  </tr></thead>
                  <tbody>{RESEARCH_ROLES.map(role => <tr key={role.id} className="border-b border-[var(--tc-edge)]">
                    <th scope="row" className="py-2 pr-1 font-medium">{role.label}</th>
                    {TRIAL_VARIANTS.map(variant => <td key={variant} className="px-1 py-1.5">
                      <EnumSelect<ResearchAgent> label={`${role.label} 组合 ${variant}`} size="field" value={draft.variants[variant][role.id]}
                        onChange={value => selectRole(variant, role.id, value)}
                        options={[{ value: 'codex', label: 'GPT' }, { value: 'gemini', label: 'Gemini' }]} />
                    </td>)}
                  </tr>)}</tbody>
                </table>
                <button type="button" className="tc-btn-secondary" disabled={busy || !draft.models.codex || !draft.models.gemini}
                  onClick={() => void mutate(async () => { setTeam(await read<ResearchTeamState>(await send('/draft', draft))); setSaved('分工已保存。'); })}>保存分工</button>
              </div>
            </SettingDisclosure>
            <label className="grid gap-1 font-medium">同一批任务
              <textarea className={`${inputClass} resize-y font-normal`} rows={3} value={tasks} maxLength={RESEARCH_TASK_LIMIT * 2001}
                onChange={event => setTasks(event.target.value)} placeholder={`每行一项，最多 ${RESEARCH_TASK_LIMIT} 项`} />
            </label>
            <label className="grid gap-1 font-medium">验收标准
              <textarea className={`${inputClass} resize-y font-normal`} rows={2} value={criteria} maxLength={2000}
                onChange={event => setCriteria(event.target.value)} placeholder="例如：关键判断逐条附可核验的原文，说明证据不一致的地方" />
            </label>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {active && <span className={`mr-auto text-caption ${muted}`}>一批任务正在对照运行</span>}
              {(!draft.models.codex || !draft.models.gemini) && <span className={`mr-auto text-caption ${muted}`}>请先在「实验模型与分工」中填写模型。</span>}
              <button type="button" className="tc-btn-brand" disabled={busy || !!active || !team || !draft.models.codex || !draft.models.gemini || !tasks.trim() || !criteria.trim()}
                onClick={() => void mutate(start)}>开始对照</button>
            </div>
          </div>}
          {view === 'results' && <div className="space-y-4">
            {!!team?.batches.length && <div className="flex flex-wrap items-center gap-2">实验批次
              <EnumSelect label="实验批次" size="compact" value={batchId} onChange={value => {
                setBatchId(value); setSelectedTask(0); setExperience(''); setVersionName(''); setError('');
              }} options={team.batches.map(item => ({
                value: item.id,
                label: `${new Date(item.createdAt).toLocaleString()}，${item.status === 'running' ? '运行中' : item.status === 'stopped' ? '已停止' : '已结束'}`,
              }))} />
              {currentBatch?.status === 'running' && <button type="button" className="tc-btn-secondary ml-auto" disabled={busy}
                onClick={() => void mutate(async () => { const res = await send(`/batches/${batchId}/stop`); if (!res.ok) await read(res); })}>停止本批</button>}
            </div>}
            {!currentBatch && <p className={muted}>{batchId ? '正在读取对照结果…' : '还没有对照结果。'}</p>}
            {currentBatch && <>
              <p className={muted}><span className="font-medium">验收标准</span>：{currentBatch.criteria}</p>
              <p className={`break-words text-caption ${muted}`}>GPT：{currentBatch.config.models.codex}　Gemini：{currentBatch.config.models.gemini}</p>
              {currentBatch.tasks.length > 1 && <table aria-label="整批对照" className="w-full table-fixed text-left tabular-nums">
                <thead className={`text-caption ${muted}`}><tr className="border-b border-[var(--tc-edge)]">
                  <th scope="col" className="py-1 font-medium">整批</th><th scope="col" className="font-medium">达标</th>
                  <th scope="col" className="font-medium">总耗时</th><th scope="col" className="font-medium">总 Token</th>
                </tr></thead>
                <tbody>{TRIAL_VARIANTS.map(variant => {
                  const cells = currentBatch.cells.filter(cell => cell.variant === variant);
                  const tokens = cells.flatMap(cell => cell.tokens === undefined ? [] : [cell.tokens]);
                  const times = cells.flatMap(cell => cell.elapsedMs === undefined ? [] : [cell.elapsedMs]);
                  const passed = cells.filter(cell => cell.assessment === 'pass').length;
                  const reviewed = cells.filter(cell => cell.assessment).length;
                  const partial = cells.some(cell => cell.missingUsage || cell.status === 'pending' || cell.status === 'running' || cell.status === 'stopped');
                  return <tr key={variant} className="border-b border-[var(--tc-edge)]">
                    <th scope="row" className="py-2 font-medium">组合 {variant}</th><td>{reviewed ? `${passed}/${reviewed}` : '—'}</td>
                    <td>{duration(times.length ? times.reduce((a, b) => a + b, 0) : undefined)}</td>
                    <td className="break-words">{tokens.length ? count(tokens.reduce((a, b) => a + b, 0)) : '—'}{partial && <span className={`block text-caption ${muted}`}>统计未齐</span>}</td>
                  </tr>;
                })}</tbody>
              </table>}
              <div className="grid gap-2" aria-label="实验任务">
                {currentBatch.tasks.map((task, index) => <button type="button" key={index}
                  className={`w-full rounded-md px-2 py-1.5 text-left ${selectedTask === index ? 'bg-[var(--td-brand-color-light)]' : 'hover:bg-[var(--tc-hover-chrome)]'}`}
                  aria-pressed={selectedTask === index} onClick={() => setSelectedTask(index)}>{task}</button>)}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {TRIAL_VARIANTS.map(variant => {
                  const cell = currentBatch.cells.find(item => item.variant === variant && item.taskIndex === selectedTask);
                  return cell && <section key={variant} aria-label={`组合 ${variant} 结果`} className="min-w-0 space-y-2 rounded-lg border border-[var(--tc-edge)] p-3">
                    <h3 className="font-semibold">组合 {variant}</h3>
                    <p className={`text-caption ${muted}`}>{RESEARCH_ROLES.map(role => `${role.label} ${RESEARCH_MODELS[currentBatch.config.variants[variant][role.id]]}`).join(' / ')}</p>
                    <dl className="flex flex-wrap gap-x-4 gap-y-2 border-b border-[var(--tc-edge)] pb-2 tabular-nums">
                      <div><dt className={`text-caption ${muted}`}>效果</dt><dd>{cell.assessment === 'pass' ? '达标' : cell.assessment === 'fail' ? '未达标' : cell.report ? '待验收' : ({ pending: '待运行', running: '运行中', complete: '待验收', partial: '未产出报告', failed: '未完成', stopped: '已停止' }[cell.status])}</dd></div>
                      <div><dt className={`text-caption ${muted}`}>耗时</dt><dd>{duration(cell.elapsedMs)}</dd></div>
                      <div><dt className={`text-caption ${muted}`}>总 Token</dt><dd>{usage(cell)}</dd></div>
                    </dl>
                    {cell.error && <p className={`break-words text-caption ${muted}`}>{cell.error}</p>}
                    {cell.report && <SettingDisclosure label="查看结果">
                      <div className="my-2 max-h-[45vh] overflow-auto break-words"><AnswerMarkdown text={cell.report} streaming={false} /></div>
                    </SettingDisclosure>}
                    {finished && cell.report && !currentBatch.learned && !currentBatch.published && <div className="flex flex-wrap gap-2">
                      <button type="button" aria-pressed={cell.assessment === 'pass'} className={cell.assessment === 'pass' ? 'tc-btn-brand' : 'tc-btn-secondary'}
                        disabled={busy} onClick={() => void mutate(() => assess(cell, 'pass'))}>标为达标</button>
                      <button type="button" aria-pressed={cell.assessment === 'fail'} className={cell.assessment === 'fail' ? 'tc-btn-brand' : 'tc-btn-secondary'}
                        disabled={busy} onClick={() => void mutate(() => assess(cell, 'fail'))}>标为未达标</button>
                    </div>}
                  </section>;
                })}
              </div>
              {currentBatch.learned ? <div className="rounded-md border border-[var(--tc-edge)] px-3 py-2">
                <h3 className="font-medium">已追加到协作指令：组合 {currentBatch.learned.variant}</h3>
                <p className={`whitespace-pre-wrap break-words ${muted}`}>{currentBatch.learned.text}</p>
              </div> : assessed && eligible.length > 0 && <div className="grid gap-2 rounded-lg border border-[var(--tc-edge)] p-3">
                <div className="flex flex-wrap items-center gap-2 font-medium">验证过的组合
                  <EnumSelect label="验证过的组合" size="compact" value={eligible.includes(learnedVariant) ? learnedVariant : eligible[0]}
                    onChange={setLearnedVariant} options={eligible.map(value => ({ value, label: `组合 ${value}` }))} />
                </div>
                <textarea aria-label="适用条件和经验" className={`${inputClass} resize-y`} rows={3} maxLength={1200}
                  value={experience} onChange={event => setExperience(event.target.value)} placeholder="这套分工在哪类任务上有效？下次要沿用什么？" />
                <label className="flex items-center gap-2"><input type="checkbox" checked={apply} onChange={event => setApply(event.target.checked)} />作为本群新任务的默认分工</label>
                <button type="button" className="tc-btn-brand justify-self-end" disabled={busy || !experience.trim()}
                  onClick={() => void mutate(learn)}>追加到协作指令</button>
              </div>}
              {assessed && variant && <SettingDisclosure label="发布可复用分工" className="clab-setting-surface">
                <div className="grid gap-2">
                  <p className={muted}>发布后，同一主机上的其他 Research 群可以采用这套模型和分工。</p>
                  <div className="flex flex-wrap items-center gap-2">发布组合
                    <EnumSelect label="发布组合" size="compact" value={variant} onChange={setPublishVariant}
                      options={eligible.map(value => ({ value, label: `组合 ${value}` }))} />
                  </div>
                  {currentBatch.published?.[variant] ? <p>已发布为 v{currentBatch.published[variant]}</p> : <>
                    <label>版本名<input className={inputClass} value={versionName} maxLength={60}
                      placeholder="例如：双人文献复核" onChange={event => setVersionName(event.target.value)} /></label>
                    <button type="button" className="tc-btn-brand justify-self-start" disabled={busy || !versionName.trim()}
                      onClick={() => void mutate(async () => {
                        const data = await read<{ batch: ResearchBatch; team: ResearchTeamState }>(
                          await send(`/batches/${currentBatch.id}/publish`, { name: versionName.trim(), variant }));
                        setBatch(data.batch);
                        setTeam(data.team);
                        setVersionId(data.batch.published![variant]!);
                        setVersionName('');
                        setSaved('已发布，可在其他 Research 群的「分工版本」中采用。');
                      })}>发布版本</button>
                  </>}
                </div>
              </SettingDisclosure>}
            </>}
          </div>}
        </div>
      </div>}
    </dialog>
  </>;
}
