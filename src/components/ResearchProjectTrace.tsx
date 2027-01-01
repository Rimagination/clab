import { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronRight } from 'lucide-react';
import { api } from '../api';
import { artifactCitation, type ResearchArtifact, type ResearchExperimentStep } from '../../shared/research-experiment';
import type { ClaimReview, ResearchClaim, ResearchFileCheck, ResearchProjectSource, ResearchProjectTask } from '../../shared/research-project';
import { CompactButton } from './CompactButton';

export interface ResearchContext {
  en: boolean;
  path: string;
  task: ResearchProjectTask;
  taskPath: string;
  busy: boolean;
  post: (suffix: string, body?: object) => Promise<boolean>;
  followUp: (question: string) => void;
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function Version({ value }: { value: string }) {
  return <code className="rp-version" title={'SHA-256 ' + value}>{value.slice(0, 12)}</code>;
}

function Source({ source, en }: { source: ResearchProjectSource; en: boolean }) {
  return <div className="rp-source rp-stack">
    <p><strong>{source.id}</strong>　<Version value={source.version} /></p>
    {source.records.map((r, i) => <article key={i} className="rp-stack">
      {r.url ? <a href={r.url} target="_blank" rel="noreferrer noopener" className="underline">
        {r.title || r.url} <ArrowUpRight size={14} aria-hidden="true" className="inline" /></a> : <p>{r.title}</p>}
      <p className="rp-muted">{[r.ref, r.locator, r.documentId, r.datasetId].filter(Boolean).join('　') || (en ? 'No locator recorded' : '未记录页码或位置')}</p>
      {r.supplied && <p>{en ? 'Correction supplied in chat. The link refers to the original source.' : '更正来自群聊原话，链接指向更正前的来源。'}</p>}
      {r.relation && r.relation !== 'original' && <p>{en ? r.relation :
        ({ reprint:'转载', reanalysis:'再分析', correction:'勘误', retracted:'已撤稿' })[r.relation]}</p>}
      {!!r.overlap?.length && <p>{en ? 'Check for shared material or samples with ' : '可能共用原文或样本，需核对独立性　'}{r.overlap.join('、')}</p>}
      <blockquote>{r.excerpt || (en ? 'No excerpt recorded' : '未保留原文摘录')}</blockquote>
      {r.finding && <p>{en ? 'Finding' : '检索归纳'}　{r.finding}</p>}
    </article>)}
  </div>;
}

export function EvidenceList(ctx: ResearchContext) {
  const { task, en } = ctx;
  const [query, setQuery] = useState('');
  const shown = task.sources.filter(s => [s.id, ...s.records.flatMap(r => [r.title, r.locator, r.excerpt, r.finding, r.url, r.ref ?? '', r.documentId ?? '', r.datasetId ?? ''])]
    .some(value => value.toLowerCase().includes(query.trim().toLowerCase())));
  return <>
    <input className="tc-input" type="search" placeholder={en ? 'Search titles, excerpts and locations' : '搜索标题、摘录、位置和检索归纳'}
      aria-label={en ? 'Search evidence' : '搜索证据'} value={query} onChange={e => setQuery(e.currentTarget.value)} />
    <p className="rp-muted">{en ? 'Excerpts are recorded by the team. Check the originals before signing off.' :
      '摘录来自成员检索记录。确认结论前，请打开原文核对范围与语境。'}</p>
    {!shown.length && <p>{en ? 'No matching source.' : '没有符合条件的来源。'}</p>}
    {shown.map(source => <EvidenceEntry {...ctx} source={source} key={source.id + source.version} />)}
  </>;
}

function EvidenceEntry({ en, task, taskPath, post, busy, source }: ResearchContext & { source: ResearchProjectSource }) {
  const [url, setUrl] = useState(source.records[0]?.url ?? '');
  const used = task.claims.flatMap((c, i) => c.citations.some(cite => cite.id.split('.')[0] === source.id) ? [i + 1] : []);
  return <article className="rp-box rp-stack">
    <Source source={source} en={en} />
    <p className="rp-muted">{en ? 'Statements' : '对应报告条目'}　{used.join(', ') || (en ? 'Not cited' : '尚未引用')}</p>
    {task.canRefreshEvidence && <details>
      <summary><ChevronRight size={14} />{en ? 'Recheck or replace the source' : '重新查证或替换来源'}</summary>
      <div className="rp-stack">
        <input type="url" className="tc-input" value={url} aria-label={en ? 'Original URL' : '原文网址'}
          onChange={e => setUrl(e.currentTarget.value)} />
        <div><CompactButton tag="button" variant="outline" disabled={busy || !/^https?:\/\//i.test(url.trim())}
          onClick={() => void post(taskPath + '/evidence', { sourceId: source.id, version: source.version, url: url.trim() })}>
          {en ? 'Queue source check' : '提交原文复查'}</CompactButton></div>
      </div>
    </details>}
  </article>;
}

function fileUrl({ path, task }: ResearchContext, kind: 'script' | 'artifact', id: string, version: string) {
  return path + '/project/file?' + new URLSearchParams({ taskId: task.id, revision: task.revision, kind, id, version });
}

function Artifact({ output, ...ctx }: ResearchContext & { output: ResearchArtifact }) {
  const { en } = ctx;
  const [preview, setPreview] = useState('');
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);
  const png = /\.png$/i.test(output.path);
  const image = output.kind === 'figure' && /\.(png|jpg|jpeg)$/i.test(output.path);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  async function load(show: boolean) {
    setPending(true);
    setFailure('');
    try {
      const response = await api.get(fileUrl(ctx, 'artifact', output.id, output.version));
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (!show) { save(blob, output.path.split('/').at(-1) || output.id); return; }
      // Never render project-supplied HTML, SVG or PDF in the host window.
      const bytes = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
      const signature = png ? [137, 80, 78, 71, 13, 10, 26, 10] : [255, 216, 255];
      if (!signature.every((n, i) => bytes[i] === n)) throw new Error();
      setPreview(URL.createObjectURL(blob.slice(0, blob.size, png ? 'image/png' : 'image/jpeg')));
    } catch { setFailure(en ? 'Could not verify this file. Refresh the project.' : '无法核实此版本的文件，请刷新项目。'); }
    finally { setPending(false); }
  }
  return <div className="rp-stack">
    <div className="rp-row">
      <strong>{artifactCitation(output.id)}</strong> {output.path} <Version value={output.version} />
      <CompactButton tag="button" variant="outline" disabled={pending} onClick={() => void load(false)}>{en ? 'Download' : '下载'}</CompactButton>
      {image && <CompactButton tag="button" variant="outline" disabled={pending} onClick={() => preview ? setPreview('') : void load(true)}>
        {preview ? (en ? 'Hide' : '收起') : en ? 'Preview' : '预览图件'}</CompactButton>}
    </div>
    {failure && <p role="alert">{failure}</p>}
    {preview && <img src={preview} alt={output.path} className="max-w-full" />}
    {output.excerpt && <details><summary><ChevronRight size={14} />{en ? 'Table excerpt' : '结果表摘录'}</summary>
      <pre>{output.excerpt}</pre></details>}
  </div>;
}

function Step({ step, ...ctx }: ResearchContext & { step: ResearchExperimentStep }) {
  const { task, en } = ctx;
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [failed, fail] = useState(false);
  async function show() {
    if (code) { setCode(''); return; }
    setPending(true);
    fail(false);
    try {
      const response = await api.get(fileUrl(ctx, 'script', step.id, step.scriptVersion));
      if (!response.ok) throw new Error();
      const result = await response.json();
      setCode(result.text + (result.truncated ? (en ? '\n[Excerpt only. Export for full source.]' : '\n[仅显示前 128 KB，完整脚本请导出查看。]') : ''));
    } catch { fail(true); }
    finally { setPending(false); }
  }
  return <div className="rp-box rp-stack">
    <div className="rp-row"><strong>{step.id}</strong>
      <span className="rp-muted">{step.ran ? step.ms + ' ms' : en ? 'Reused' : '沿用已校验产物'}</span></div>
    <div className="rp-row">{step.script} <Version value={step.scriptVersion} />
      <CompactButton tag="button" variant="outline" disabled={pending} onClick={() => void show()}>
        {code ? (en ? 'Hide code' : '收起代码') : en ? 'Executed code' : '查看执行代码'}</CompactButton></div>
    {failed && <p role="alert">{en ? 'No verified snapshot. Older runs may require a rerun.' : '没有可校验的脚本快照，旧实验需重跑后查看。'}</p>}
    {code && <pre>{code}</pre>}
    {step.runtime && <p className="rp-muted">{step.runtime.name} {step.runtime.flags.join(' ')} <Version value={step.runtime.binaryVersion} /></p>}
    {Object.entries(step.inputs).map(([id, version]) => {
      const raw = task.experiment?.data.find(item => item.id === id);
      return <p key={id} className="rp-muted">{en ? 'Input' : '输入'}　{raw ? raw.path : artifactCitation(id)}　<Version value={version} /></p>;
    })}
    {step.outputs.map(output => <Artifact key={output.id + output.version} output={output} {...ctx} />)}
  </div>;
}

function FileChecks({ task, en, path }: ResearchContext) {
  const [checks, setChecks] = useState<ResearchFileCheck[]>([]);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState(false);
  const label = en ? { same: 'Matches', changed: 'Changed', unavailable: 'Unavailable' } :
    { same: '一致', changed: '已变化', unavailable: '不可用' };
  async function check() {
    setPending(true);
    setFailure(false);
    setChecks([]);
    try {
      const response = await api.post(path + '/project/check', { headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id, revision: task.revision }) });
      if (!response.ok) throw new Error();
      setChecks((await response.json()).checks);
    } catch { setFailure(true); }
    finally { setPending(false); }
  }
  return <>
    <div><CompactButton tag="button" variant="outline" disabled={pending} onClick={() => void check()}>
      {pending ? (en ? 'Checking…' : '核对中…') : en ? 'Verify workspace and outputs' : '核对工作目录和产物'}
    </CompactButton></div>
    {failure && <p role="alert">{en ? 'Check interrupted. Refresh and retry.' : '核对中断，请刷新项目后重试。'}</p>}
    {checks.map((file, index) => <p key={index}>{file.path}
      {file.workspace && <span>　{en ? 'Workspace' : '工作目录'} {label[file.workspace]}</span>}
      {file.archived && <span>　{en ? 'Snapshot' : '留存版本'} {label[file.archived]}</span>}
    </p>)}
  </>;
}

export function ExperimentView(ctx: ResearchContext) {
  const { en, task, taskPath, post, busy } = ctx;
  const { experiment: run, experimentPending: pending } = task;
  const [trust, setTrust] = useState(false);
  async function start(mode: 'full' | 'dependency' | 'resume') {
    setTrust(false);
    if (mode === 'resume') await post(taskPath + '/continue');
    else await post(taskPath + '/experiment', { mode });
  }
  return <>
    <p className="rp-muted">{en ? 'Optional. To run a local analysis, add research-experiment.json to the working directory.' :
      '可选步骤。需要计算分析时，在工作目录中准备 research-experiment.json。文献和定性研究可直接复核与交付。'}</p>
    {pending && <p>{pending.reviewing ? (en ? 'Reviewing the report' : '正在复核报告') :
      (en ? 'Saved steps' : '已保存步骤') + ' ' + pending.saved + '/' + pending.total + ' ' + (pending.currentStep ?? '')}</p>}
    {task.experimentIssue && <p role="alert">{task.experimentIssue}</p>}
    {(task.canRunExperiment || (task.canContinue && pending && !pending.reviewing)) && <div className="rp-stack">
      <label className="rp-check"><input type="checkbox" checked={trust} onChange={e => setTrust(e.currentTarget.checked)} />
        {en ? 'I trust the current project scripts. Run locally and save the executed code and manifest.' :
          '我已核对并信任工作目录中的现有脚本，同意在本机执行并保留代码和配置快照。'}</label>
      <div className="rp-row">
        <CompactButton tag="button" disabled={busy || !trust} onClick={() => void start(pending ? 'resume' : 'dependency')}>
          {pending ? (en ? 'Resume' : '从断点续跑') : run ? (en ? 'Rerun changed steps' : '按依赖重跑') : en ? 'Run analysis' : '运行实验'}
        </CompactButton>
        {(run || pending) && <CompactButton tag="button" variant="outline" disabled={busy || !trust} onClick={() => void start('full')}>
          {en ? 'Rerun all' : '全量重跑'}</CompactButton>}
      </div>
    </div>}
    {run && <>
      <div className="rp-box rp-stack">
        <strong>{en ? 'Configuration & inputs' : '配置与原始输入'}</strong>
        <p>research-experiment.json　<Version value={run.manifestVersion} /></p>
        {run.data.map(item => <p key={item.id}>{item.id}　{item.path}　<Version value={item.version} /></p>)}
        <span className="rp-muted">{en ? 'Versions use SHA-256. Full values are in the manifest.' : '版本号显示 SHA-256 前 12 位，完整值见交付清单。'}</span>
        <FileChecks key={task.revision} {...ctx} />
      </div>
      {run.steps.map(step => <Step key={step.signature} step={step} {...ctx} />)}
    </>}
  </>;
}

const stateText = {
  linked: ['已关联', 'Linked'], uncited: ['未引证', 'Uncited'], missing: ['缺少依据', 'Missing evidence'],
  stale: ['版本已变', 'Version changed'], unversioned: ['无原版本记录', 'No bound version'], figureOnly: ['仅有图件', 'Figure only'],
};

function ClaimRow({ claim, number, ...ctx }: ResearchContext & { claim: ResearchClaim; number: number }) {
  const { en, task, post, followUp, busy } = ctx;
  const [note, setNote] = useState(claim.review?.note ?? '');
  const [open, setOpen] = useState(false);
  async function review(verdict: ClaimReview['verdict'] | 'clear') {
    const saved = await post('/project/review', { taskId: task.id, revision: task.revision, key: claim.key, note, verdict });
    if (saved && verdict === 'clear') setNote('');
  }
  return <details className="rp-box" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronRight size={14} aria-hidden="true" /><span>
      <strong>{number}　{stateText[claim.state][en ? 1 : 0]}</strong>　
      {claim.review ? (claim.review.verdict === 'confirmed' ? (en ? 'Confirmed' : '人工已核对') : en ? 'Disputed' : '有异议') :
        en ? 'Not reviewed' : '未人工复核'}
      <span className="block">{claim.text}</span>
    </span></summary>
    {open && <div className="rp-stack">
      {claim.state === 'uncited' && <p>{en ? 'No structured citation on this statement.' : '本条未标引文或实验产物，不能从相邻段落推定依据。'}</p>}
      {claim.state === 'figureOnly' && <p>{en ? 'A figure alone does not establish a value. Check its upstream table.' :
        '图件本身不足以核实具体数值，请对照上游结果表或原始材料。'}</p>}
      {claim.citations.map(c => {
        const page = task.sources.find(s => s.id === c.id.split('.')[0]);
        const source = page && c.id !== page.id
          ? { ...page, id: c.id, version: c.current ?? page.version, records: page.records.filter(r => r.ref === c.id) } : page;
        const original = source?.previous?.find(snapshot => snapshot.version === c.bound);
        return <div key={c.id} className="rp-stack">
          <p className="rp-muted">{c.inherited && (en ? 'Via another statement　' : '经其他结论引用　')}{c.id}　{en ? 'Bound' : '报告版本'} {c.bound ? <Version value={c.bound} /> : '—'}　
            {en ? 'Current' : '当前版本'} {c.current ? <Version value={c.current} /> : '—'}</p>
          {source && c.bound && c.bound !== c.current && <>
            {original ? <div className="rp-box">
              <strong>{en ? 'Excerpt cited in this report' : '报告引用时的摘录'}</strong>
              <Source source={{ id: source.id, ...original }} en={en} />
            </div> : <p>{en ? 'Original excerpt unavailable.' : '报告引用时的摘录已不可用。'}</p>}
            <strong>{en ? 'Current excerpt' : '当前版本摘录'}</strong>
          </>}
          {source && <Source source={source} en={en} />}
        </div>;
      })}
      {task.experiment?.steps.filter(s => claim.steps.includes(s.id)).map(s => <Step key={s.signature} {...ctx} step={s} />)}
      {claim.review && <p className="rp-muted">{new Date(claim.review.reviewedAt).toLocaleString()}　{claim.review.note}</p>}
      <textarea value={note} onChange={event => setNote(event.currentTarget.value)} rows={2} maxLength={2000}
        aria-label={en ? 'Review note' : '复核意见'} placeholder={en ? 'Rationale, limitations or conflicting evidence' : '核对依据、适用范围或异议理由'} />
      <div className="rp-row">
        <CompactButton tag="button" disabled={busy || claim.state !== 'linked'} onClick={() => void review('confirmed')}>{en ? 'Confirm' : '确认已核对'}</CompactButton>
        <CompactButton tag="button" variant="outline" disabled={busy || !note.trim()} onClick={() => void review('disputed')}>{en ? 'Flag concern' : '记录异议'}</CompactButton>
        {claim.review && <CompactButton tag="button" variant="outline" disabled={busy} onClick={() => void review('clear')}>{en ? 'Withdraw review' : '撤回复核'}</CompactButton>}
        <CompactButton variant="outline" onClick={() => followUp([task.goal, en ? 'Verify this statement independently.' : '请独立查证以下表述。', claim.text, note].filter(Boolean).join('\n'))}>
          {en ? 'Draft follow-up' : '拟定补查问题'}</CompactButton>
      </div>
    </div>}
  </details>;
}

export function ClaimLedger(ctx: ResearchContext) {
  const { en, task } = ctx;
  const [gaps, setGaps] = useState(false);
  return <>
    <p className="rp-muted">{en ? 'Statements are split by sentence. Links indicate matching versions, not scientific validity.' :
      '按报告原文逐句展示。已关联表示能定位到同版材料，仍需判断材料能否支持结论。'}</p>
    <label className="rp-check"><input type="checkbox" checked={gaps} onChange={event => setGaps(event.target.checked)} />
      {en ? 'Show missing, changed or disputed evidence only' : '只看缺少依据、版本变化或有异议的条目'}</label>
    {!task.claims.length && <p>{en ? 'No report statements yet.' : '暂无可复核的报告条目。'}</p>}
    {gaps && task.claims.length > 0 && task.claims.every(c => c.state === 'linked' && c.review?.verdict !== 'disputed') &&
      <p>{en ? 'No matching entries.' : '没有符合条件的条目。'}</p>}
    {task.claims.map((claim, i) => gaps && claim.state === 'linked' && claim.review?.verdict !== 'disputed' ? null :
      <ClaimRow key={claim.key} claim={claim} number={i + 1} {...ctx} />)}
  </>;
}

export function ProjectDelivery({ en, task, path }: ResearchContext) {
  const [includeData, include] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function archive() {
    setPending(true);
    setError('');
    try {
      const response = await api.post(path + '/project/export', { headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id, revision: task.revision, includeData }) });
      if (!response.ok) throw new Error((await response.json()).error);
      save(await response.blob(), 'clab-research.zip');
    } catch (e) { setError((e as Error).message); }
    finally { setPending(false); }
  }
  return <>
    <h4 className="font-semibold">{task.report?.direct ? (en ? 'Direct answer without separate review' : '直接答复，未单独复核') :
      task.report?.accepted ? (en ? 'Report passed automated review' : '报告已通过自动复核') :
      task.report ? (en ? 'Draft awaiting review' : '报告草稿待复核') : en ? 'No report yet' : '尚未生成报告'}</h4>
    {task.report?.issue && <p role="status">{task.report.issue}</p>}
    {!!task.changes?.length && <details className="rp-stack">
      <summary>{en ? 'Latest verified changes' : '最近一次通过复核的修改'}</summary>
      {task.changes.map((edit, i) => <article className="rp-stack" key={i}>
        <p><del>{edit.before}</del> {edit.after}</p><p className="rp-muted">{edit.reason}</p>
      </article>)}
    </details>}
    {task.report && <pre>{task.report.body}</pre>}
    <p className="rp-muted">{en ? 'ZIP includes the report, source excerpts, assignments, review notes and any analysis scripts and outputs. Review sensitive material before sharing.' :
      'ZIP 包含报告、来源摘录、分工和复核意见。如有实验，还会附带实际脚本、配置和图表。对外分享前请核对敏感内容。'}</p>
    {!!task.experiment?.data.length && <label className="rp-check">
      <input type="checkbox" checked={includeData} onChange={e => include(e.target.checked)} disabled={pending} />
      <span>{en ? 'Include these original files only if their hashes match.' : '附带下列原始文件，仅在版本完全匹配时导出。'}
        {task.experiment.data.map(item => <span className="block rp-muted" key={item.id}>{item.path}</span>)}</span>
    </label>}
    <div className="rp-row">
      <CompactButton tag="button" disabled={pending} onClick={() => void archive()}>{en ? 'Export ZIP' : '导出交付包'}</CompactButton>
      <CompactButton variant="outline" onClick={() => save(new Blob([JSON.stringify(task, null, 2)], { type: 'application/json' }), 'research-project.json')}>
        {en ? 'Download manifest' : '下载清单'}</CompactButton>
      {task.report && <CompactButton variant="outline" onClick={() => save(new Blob([task.report!.body], { type: 'text/markdown' }), 'report.md')}>
        {en ? 'Download report' : '下载报告'}</CompactButton>}
    </div>
    {error && <p role="alert">{error}</p>}
  </>;
}
