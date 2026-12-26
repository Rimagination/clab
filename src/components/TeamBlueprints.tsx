import { useState } from 'react';
import { UsersRound } from 'lucide-react';
import { capabilities, type Blueprint, type BlueprintHome, type FunctionRole } from '../../shared/team-lab';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { downloadTeamJSON, teamRequest } from './teamTools';
import type { OrchestrationMode } from '../../shared/orchestration';

const first = ['question','review-writing','perspective','paper'];
const emptyRole = (): FunctionRole => ({ title: '', duty: '', capability: 'chat' });
const empty: Blueprint = { name: '', roles: [emptyRole()], steps: [], tools: [], deliverable: '', acceptance: '', calls: 8, review: false, notes: '' };
const input = 'tc-input w-full min-w-0';
const line = 'flex flex-wrap items-center gap-2';
const ability = { chat:'对话', write:'写作', code:'编程', search:'检索', tools:'工具', image:'图像' };
type Draft = { spec: Blueprint; parent?: string };

export function TeamBlueprints({ sessionId, mode }: { sessionId: string; mode:OrchestrationMode }) {
  return <Library key={sessionId} sessionId={sessionId} mode={mode} />;
}
function Library({ sessionId,mode }: { sessionId: string; mode:OrchestrationMode }) {
  const path = '/api/team-blueprints/' + encodeURIComponent(sessionId);
  const [home, setHome] = useState<BlueprintHome>();
  const [chosen, setChosen] = useState('');
  const [picks, setPicks] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const version = home?.versions.find(v => v.id === chosen);
  const current = home?.versions.find(v => v.id === home.active);
  const spec = version?.spec;
  const reviewer = home?.reviewers?.find(a => !picks.includes(a.id) &&
    spec?.roles.every(r => home.options.some(m => m.id !== a.id && m.capabilities.includes(r.capability))));
  function choose(data: BlueprintHome, id: string) {
    setChosen(id);
    setPicks(data.versions.find(v => v.id === id)!.spec.roles.map((_,i) => id === data.active ? data.picks?.[i] || '' : ''));
    setError('');
  }
  async function sync(action?: string, body: object = {}) {
    setBusy(true);
    setError('');
    try {
      const data = await teamRequest<BlueprintHome>(path, action ? { action, expected: home?.active, ...body } : undefined);
      setHome(data);
      setDraft(undefined);
      choose(data, action === 'publish' ? data.versions[0].id : data.active || first[0]);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function inspect(file: File) {
    setBusy(true);
    setError('');
    try {
      if (file.size > 48000) throw new Error('模板文件请控制在 48 KB 以内。');
      const spec = await teamRequest<Blueprint>(path, { action:'preview', spec:JSON.parse(await file.text()) });
      edit(spec);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function edit(spec: Blueprint, parent?: string) {
    const auto = spec.steps.length === spec.roles.length && spec.steps.every((s,i) => s === spec.roles[i].duty);
    setDraft({ spec:{ ...spec, steps:auto ? [] : spec.steps }, parent });
    setError('');
  }
  const d = draft?.spec;
  const change = (patch: Partial<Blueprint>) => setDraft(prev => prev && ({ ...prev, spec:{ ...prev.spec,...patch } }));
  const role = (index: number, patch: Partial<FunctionRole>) =>
    change({ roles: d!.roles.map((r,i) => i === index ? { ...r, ...patch } : r) });
  const remove = (index: number) => change({ roles:d!.roles.filter((_,i) => i !== index).map(r => ({
    ...r, after: r.after === index ? undefined : r.after !== undefined && r.after > index ? r.after - 1 : r.after,
  })) });
  const save = () => d && sync('publish', { version: draft?.parent, spec: {
    ...d, deliverable: d.deliverable.trim() || undefined, acceptance: d.acceptance.trim() || undefined,
    steps:d.steps.filter(Boolean).length ? d.steps.filter(Boolean) : undefined, tools:d.tools.filter(Boolean),
  } });
  return <SettingDisclosure className="clab-setting-surface" label="团队模板" icon={UsersRound}
    onToggle={e => { if (e.currentTarget.open && !draft) void sync(); }}>
    <fieldset disabled={busy} className="min-w-0 space-y-3 text-secondary break-words">
      <p>{current ? '本群正在使用 ' + current.spec.name + ' v' + current.version : '自动匹配。智能协作会根据本轮目标选择工作方案，也可为本群固定分工。'}</p>
      <p>{mode === 'research' ? '深度研究按规划、取证、复核和撰写使用模板，已确认的研究分工优先。' :
        ['dispatch','leader','supervisor'].includes(mode) ? '模板规定谁负责什么、前后顺序和交付标准。预览不会启动任务。' :
        '当前方式使用自己的流程。智能协作、任务执行中的分工完成和深度研究可使用本群模板。'}</p>
      {d ? <>
        <label className="block">团队名<input className={input} maxLength={64} value={d.name} onChange={e => change({name:e.target.value})} /></label>
        {d.roles.map((r,i) => <div className="space-y-1" key={i}>
          <div className={line}>
            <label className="min-w-0 flex-1">角色 {i+1}<input className={input} maxLength={40} value={r.title} onChange={e => role(i,{title:e.target.value})} /></label>
            {d.roles.length > 1 && <button type="button" className="tc-btn-secondary" onClick={() => remove(i)}>移除</button>}
          </div>
          <label className="block">职责<textarea className={input} rows={2} maxLength={220} value={r.duty} onChange={e => role(i,{duty:e.target.value})} /></label>
          <SettingDisclosure label="能力与前置任务">
            <EnumSelect label="所需能力" size="field" value={r.capability} options={capabilities.map(value => ({value,label:ability[value]}))}
              onChange={capability => role(i,{capability})} />
            {i > 0 && <EnumSelect label="前置任务" size="field" value={String(r.after ?? '')} onChange={s => role(i,{after:s === '' ? undefined : Number(s)})}
              options={[{value:'',label:'可独立进行'},...d.roles.slice(0,i).map((a,j) => ({ value:String(j),label:'等待 ' + (a.title || '角色 ' + (j+1)) }))]} />}
          </SettingDisclosure>
        </div>)}
        {d.roles.length < 8 && <button className="tc-btn-secondary" type="button" onClick={() => change({roles:[...d.roles,emptyRole()]})}>添加角色</button>}
        <SettingDisclosure label="交付与验收等可选设置">
          <div className="space-y-2">
            {([['deliverable','交付物'],['acceptance','验收标准'],['notes','版本说明']] as const).map(([key,title]) =>
              <label className="block" key={key}>{title}<input className={input} value={d[key]} maxLength={key === 'notes' ? 140 : 240} onChange={e => change({[key]:e.target.value})} /></label>)}
            <label className="block">步骤，每行一步<textarea className={input} placeholder="默认按角色职责生成" value={d.steps.join('\n')} onChange={e => change({steps:e.target.value.split('\n')})} /></label>
            <label className="block">建议工具，用逗号分隔<input className={input} value={d.tools.join('，')} onChange={e => change({tools:e.target.value.split(/[,，]/)})} /></label>
            <label className="block">每轮调用上限<input className={input} type="number" min={d.review ? 3 : 2} max={30} value={d.calls} onChange={e => change({calls:Number(e.target.value)})} /></label>
            <label className={line}><input type="checkbox" checked={d.review} onChange={e => change({review:e.target.checked})} />要求独立验收</label>
          </div>
        </SettingDisclosure>
        <div className={line}>
          <button type="button" className="tc-btn-brand" onClick={save} disabled={!d.name.trim() || d.roles.some(r => !r.title.trim() || !r.duty.trim())}>{draft?.parent ? '保存新版本' : '保存模板'}</button>
          <button type="button" className="tc-btn-secondary" onClick={() => { setDraft(undefined); setError(''); }}>取消</button>
        </div>
      </> : home && spec && version && <>
        <div className={line}>
          <button type="button" className="tc-btn-secondary" onClick={() => edit(empty)}>新建模板</button>
          <label className={line}><input type="checkbox" checked={more} onChange={e => setMore(e.target.checked)} />更多预设与历史版本</label>
        </div>
        <EnumSelect size="field" label="预览团队模板" value={chosen} onChange={id => choose(home,id)}
          options={home.versions.filter((v,i,list) => more || v.id === chosen || v.id === home.active || (v.builtIn ? first.includes(v.id) : list.findIndex(a => a.family === v.family) === i))
            .map(v => ({ value:v.id, label:v.spec.name + (v.builtIn ? '' : ' v' + v.version) }))} />
        <p>交付物为{spec.deliverable}</p>
        {spec.roles.map((r,i) => {
          const preview = home.previews[chosen][i];
          const choices = home.options.filter(a => a.capabilities.includes(r.capability));
          return <div key={r.title} className="space-y-1">
            <strong>{i+1}. {r.title}</strong>
            <p>{r.duty}</p>
            {r.after !== undefined && <p>等待{spec.roles[r.after].title}交付</p>}
            <EnumSelect size="field" label={r.title + '的执行成员'} value={picks[i] || ''}
              options={[{value:'',label:preview.name ? '自动匹配，建议 ' + preview.name : '自动匹配，当前缺少可用成员'},
                ...choices.map(a => ({ value:a.id,label:a.name }))]}
              onChange={value => setPicks(prev => prev.map((p,j) => i === j ? value : p))} />
            {!choices.length && preview.suggested && <p>可考虑邀请 {preview.suggested}</p>}
            {picks[i] && !choices.some(c => c.id === picks[i]) && <p role="alert">原指定成员已不可用，请重新选择。</p>}
          </div>;
        })}
        <p>{spec.review ? '独立验收' : '验收标准'}，{spec.acceptance}</p>
        {(spec.review || mode==='supervisor') && mode!=='research' && <p role="status">{reviewer
          ? '可独立验收的成员包括 ' + reviewer.name + '，派工前将复查权限。'
          : first.includes(chosen) && mode!=='supervisor'
            ? '没有合适的独立验收员。此预设仅交付待人工复核的草稿。'
            : '缺少独立验收员。请添加支持隔离审阅的成员，或为验收员移除执行分工。'}</p>}
        <p>每轮最多调用 {spec.calls} 次，受群预算和已有权限限制。下次分工时生效。</p>
        {spec.tools.length > 0 && <p>建议工具为 {spec.tools.join('、')}，需另行授权。</p>}
        {spec.notes && !version.builtIn && <p>{spec.notes}</p>}
        {version.results && <p>本群完成 {version.results.runs} 次完整评测，四组平均 {version.results.avg} 分。</p>}
        <div className={line}>
          <button type="button" className="tc-btn-brand" onClick={() => sync('apply',{ version:chosen,picks })}>{chosen === home.active ? '更新分工' : '本群采用'}</button>
          <button type="button" className="tc-btn-secondary" onClick={() => edit({ ...spec, notes:'' })}>复制并编辑</button>
          {!version.builtIn && home.versions.find(v => v.family === version.family)?.id === chosen &&
            <button type="button" className="tc-btn-secondary" onClick={() => edit({ ...spec,notes:'' },chosen)}>创建新版本</button>}
          {home.previous && <button type="button" className="tc-btn-secondary" onClick={() => sync('rollback')}>恢复上一模板</button>}
          {current && <button type="button" className="tc-btn-secondary" onClick={() => sync('clear')}>停用模板</button>}
        </div>
        <SettingDisclosure label="导入与导出">
          <p>仅传递模板定义，导入后先核对内容。成员绑定、权限和聊天记录留在本机。</p>
          <input type="file" aria-label="导入模板" className="w-full" accept=".json" onChange={e => { const f=e.target.files?.[0]; if (f) void inspect(f); e.target.value=''; }} />
          <button type="button" className="tc-btn-secondary" onClick={() => downloadTeamJSON('clab-team.json',spec)}>导出模板</button>
        </SettingDisclosure>
      </>}
      {error && <p role="alert">{error}</p>}
      {!home && !busy && <button type="button" className="tc-btn-secondary" onClick={() => sync()}>重新加载</button>}
    </fieldset>
  </SettingDisclosure>;
}
