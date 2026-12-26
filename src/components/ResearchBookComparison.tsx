import { useEffect, useState } from 'react';
import { api } from '../api';
import { BOOK_STAGES, type BookStage, type BookStageOwners } from '../../shared/research-book';
import type { BookAssessment, BookComparedArtifact, BookRunPair, BookVerdict } from '../../shared/research-book-comparison';
import type { ResearchTeamState } from '../../shared/research-team';
import { conversationAgentLabel } from '../../shared/conversation-agent';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';

const lanes = ['A', 'B'] as const;
const stages = Object.keys(BOOK_STAGES) as BookStage[];
const input = 'tc-input min-w-0 px-2 py-1.5';
const section = 'space-y-3 rounded-lg border border-[var(--tc-edge)] p-3';
const roleSummary = (owners: BookStageOwners) => stages.filter(stage => owners[stage])
  .map(stage => BOOK_STAGES[stage] + ' ' + conversationAgentLabel(owners[stage]!)).join('，');
const cohortKey = (pair: BookRunPair) => JSON.stringify(lanes.map(lane => stages.map(stage => pair[lane].owners[stage] ?? null)));
const seconds = (ms: number) => (ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' 秒';
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

async function request<T>(path: string, options: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const response = options.body === undefined ? await api.get(path, { signal: options.signal }) : await api.post(path, {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(payload?.error ?? '读取书稿对照失败。');
  return payload as T;
}

function CompareChapter({ path, pair, assessment, change }: {
  path: string; pair: BookRunPair; assessment?: BookAssessment; change: (value: BookAssessment | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const [artifacts, setArtifacts] = useState<Record<'A' | 'B', BookComparedArtifact>>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open || artifacts) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ a: pair.A.id, b: pair.B.id });
    setError('');
    void request<Record<'A' | 'B', BookComparedArtifact>>(path + '?' + query, { signal: controller.signal })
      .then(setArtifacts).catch(err => { if (!controller.signal.aborted) setError(errorText(err)); });
    return () => controller.abort();
  }, [open, artifacts, path, pair.A.id, pair.B.id]);
  return <div className={section}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label><input type="checkbox" checked={!!assessment} onChange={e => change(e.target.checked ? { a: pair.A.id, b: pair.B.id } : undefined)} /> {pair.A.title}（{pair.A.chapterId}）</label>
      <button type="button" className="tc-btn-secondary" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起完成稿' : '查看两份完成稿'}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="grid gap-3 sm:grid-cols-2">
      {lanes.map(lane => <div key={lane} className="min-w-0 space-y-2">
        <p>{lane}：{seconds(pair[lane].elapsedMs)}，{pair[lane].totalTokens?.toLocaleString() ?? '未上报'} Token</p>
        {open && (artifacts ? <div className="max-h-80 overflow-auto rounded-md bg-[var(--tc-hover-chrome)] p-2">
          <pre className="whitespace-pre-wrap break-words font-sans">{artifacts[lane].result}</pre>
          {artifacts[lane].figureSvg && <img alt={lane + ' 组示意图'} src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(artifacts[lane].figureSvg!)} />}
          {artifacts[lane].imageSources && <SettingDisclosure label="图源"><pre className="whitespace-pre-wrap break-words">{artifacts[lane].imageSources}</pre></SettingDisclosure>}
        </div> : !error && <p role="status">正在读取完成稿…</p>)}
        {assessment && <div className="flex flex-wrap items-center gap-2">{lane} 验收
          <EnumSelect<BookVerdict | ''> label={lane + ' 验收'} size="compact" value={assessment[lane] ?? ''}
            onChange={value => change({ ...assessment, [lane]: value || undefined })}
            options={[{ value: '', label: '待验收' }, { value: 'pass', label: '达标' }, { value: 'fail', label: '未达标' }]} />
        </div>}
      </div>)}
    </div>
  </div>;
}

function ComparePeer({ base, peer, onPublish }: { base: string; peer: string; onPublish: () => Promise<void> }) {
  const path = base + '/book-comparisons/' + encodeURIComponent(peer);
  const [pairs, setPairs] = useState<BookRunPair[]>();
  const [combo, setCombo] = useState('');
  const [selected, setSelected] = useState<Record<string, BookAssessment>>({});
  const [criteria, setCriteria] = useState('');
  const [winner, setWinner] = useState<'A' | 'B'>('A');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [published, setPublished] = useState<number>();
  useEffect(() => {
    const controller = new AbortController();
    void request<{ pairs: BookRunPair[] }>(path, { signal: controller.signal }).then(data => setPairs(data.pairs))
      .catch(err => { if (!controller.signal.aborted) setError(errorText(err)); });
    return () => controller.abort();
  }, [path]);
  const combos = [...new Set((pairs ?? []).map(cohortKey))];
  const active = combo || combos[0];
  const visible = (pairs ?? []).filter(pair => cohortKey(pair) === active);
  const rows = Object.values(selected);
  const chosen = visible.filter(pair => selected[pair.A.chapterId]?.a === pair.A.id && selected[pair.A.chapterId]?.b === pair.B.id);
  async function publish() {
    setBusy(true); setError('');
    try {
      const result = await request<{ id: number }>(path + '/publish', { body: { rows, criteria, winner, name } });
      setPublished(result.id); await onPublish();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }
  return <div className="space-y-3">
    {error && <p role="alert">{error}</p>}
    {!pairs && !error && <p role="status">正在匹配章节…</p>}
    {pairs?.length === 0 && <p>两群还没有相同输入、不同分工的完成稿可供对照。</p>}
    {!!visible.length && <>
      {combos.length > 1 && <div className="flex flex-wrap items-center gap-2">选择分工对照
        <EnumSelect label="选择分工对照" size="compact" value={active} onChange={value => { setCombo(value); setSelected({}); setPublished(undefined); }}
          options={combos.map((value, i) => ({ value, label: `组合 ${i + 1}` }))} />
      </div>}
      {lanes.map(lane => <p key={lane}><strong>{lane} {lane === 'A' ? '本群' : '对照群'}</strong>　{roleSummary(visible[0][lane].owners)}</p>)}
      <label className="block">共同验收标准<input className={input + ' block w-full'} value={criteria} maxLength={2000} onChange={e => { setCriteria(e.target.value); setPublished(undefined); }} /></label>
      {visible.map(pair => {
        const id = pair.A.chapterId;
        const row = selected[id];
        return <CompareChapter key={pair.A.id + ':' + pair.B.id} pair={pair} path={path}
          assessment={row?.a === pair.A.id && row?.b === pair.B.id ? row : undefined} change={value => {
            setSelected(prev => { const next = { ...prev }; if (value) next[id] = value; else delete next[id]; return next; });
            setPublished(undefined);
          }} />;
      })}
      {chosen.length > 0 && lanes.map(lane => {
        const runs = chosen.map(pair => pair[lane]);
        const allReported = runs.every(run => run.totalTokens !== null);
        return <p key={lane}>{lane}：{rows.filter(row => row[lane] === 'pass').length}/{rows.length} 章达标，累计 {seconds(runs.reduce((n, run) => n + run.elapsedMs, 0))}，{allReported ? runs.reduce((n, run) => n + run.totalTokens!, 0).toLocaleString() : '未完整上报'} Token</p>;
      })}
      <div className="flex flex-wrap items-end gap-2">
        <div>采用组合
          <EnumSelect label="采用组合" size="compact" value={winner} onChange={value => { setWinner(value); setPublished(undefined); }}
            options={lanes.map(value => ({ value, label: value }))} />
        </div>
        <label>版本名 <input className={input} maxLength={60} value={name} onChange={e => { setName(e.target.value); setPublished(undefined); }} /></label>
        <button type="button" className="tc-btn-brand" disabled={busy || !!published || !criteria.trim() || !name.trim() || !rows.every(row => row.A && row.B) || !rows.some(row => row[winner] === 'pass')} onClick={() => void publish()}>发布书稿分工</button>
      </div>
      {published && <p role="status">已发布书稿分工 v{published}。</p>}
    </>}
  </div>;
}

export function ResearchBookComparison({ sessionId, team, onTeam }: { sessionId: string; team?: ResearchTeamState; onTeam: (team: ResearchTeamState) => void }) {
  const base = '/api/research/' + encodeURIComponent(sessionId) + '/team';
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<{ id: string; title: string }[]>([]);
  const [peer, setPeer] = useState('');
  const [versionId, setVersionId] = useState(0);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const version = team?.bookVersions?.find(item => item.id === versionId) ?? team?.bookVersions?.[0];
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    void request<{ groups: typeof groups }>(base + '/book-comparisons', { signal: ctrl.signal }).then(data => setGroups(data.groups))
      .catch(err => { if (!ctrl.signal.aborted) setStatus(errorText(err)); });
    return () => ctrl.abort();
  }, [base, open]);
  async function apply(rollback = false) {
    setBusy(true); setStatus('');
    try {
      const url = rollback ? '/versions/rollback' : '/versions/' + version!.id + '/apply';
      onTeam(await request<ResearchTeamState>(base + url, { body: rollback ? { kind: 'book', rollbackId: team?.bookRollbackId } : {} }));
      setStatus(rollback ? '已恢复本群上次采用前的书稿分工。' : '书稿分工已用于本群后续新开的章节。');
    } catch (err) { setStatus(errorText(err)); } finally { setBusy(false); }
  }
  return <SettingDisclosure label="书稿分工对照与版本" className="clab-setting-surface mb-3" onToggle={e => setOpen(e.currentTarget.open)}>
    {open && <div className="space-y-3">
      {version && <div className="space-y-2">
        <div>已验证的书稿分工
          <EnumSelect label="已验证的书稿分工" size="field" value={String(version.id)} onChange={value => setVersionId(Number(value))}
            options={team!.bookVersions.map(item => ({ value: String(item.id), label: `v${item.id} ${item.name}` }))} />
        </div>
        <p>{roleSummary(version.owners)}</p>
        <p>{version.passed}/{version.tasks} 章达标，累计 {seconds(version.elapsedMs)}，{version.usageIncomplete ? '未完整上报' : version.tokens?.toLocaleString()} Token</p>
        <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void apply()}>本群采用书稿分工</button>
        {team?.bookRollbackId && <button type="button" className="tc-btn-secondary ml-2" disabled={busy} onClick={() => void apply(true)}>回退书稿分工</button>}
      </div>}
      <p>在两个 Research 群绑定同一书稿项目，安排不同分工，用相同章稿、体例和要求分别完成一章或同一批章节。</p>
      <div>B 对照群
        <EnumSelect label="B 对照群" size="field" value={peer} onChange={value => { setPeer(value); setStatus(''); }}
          options={[{ value: '', label: '选择 Research 群' }, ...groups.map(group => ({ value: group.id, label: group.title }))]} />
      </div>
      {status && <p role="status">{status}</p>}
      {peer && <ComparePeer key={peer} base={base} peer={peer} onPublish={async () => onTeam(await request<ResearchTeamState>(base))} />}
    </div>}
  </SettingDisclosure>;
}
