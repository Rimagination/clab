import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, FileCheck2, Plus } from 'lucide-react';
import './team-blueprints.css';
import { blueprintReviewPolicy, capabilities, featuredBlueprintIds, type Blueprint, type BlueprintHome, type BlueprintReviewPolicy, type FunctionRole } from '../../shared/team-lab';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { downloadTeamJSON, teamRequest } from './teamTools';
import type { OrchestrationMode } from '../../shared/orchestration';
import { usesGroupReplyOwner } from '../../shared/group-reply-owner';

type BlueprintSummary = {name?:string; policy:BlueprintReviewPolicy};
const emptyRole = (): FunctionRole => ({ title: '', duty: '', capability: 'chat' });
const empty: Blueprint = { name: '', roles: [emptyRole()], steps: [], tools: [], deliverable: '', acceptance: '', calls: 8, review: false, notes: '' };
const input = 'tc-input w-full min-w-0';
const line = 'flex flex-wrap items-center gap-2';
const ability = { chat:'对话', write:'写作', code:'编程', search:'检索', tools:'工具', image:'图像' };
type Draft = { spec: Blueprint; parent?: string };

interface TemplateProps {
  sessionId: string;
  mode: OrchestrationMode;
  coordinator?: string;
  autoReview?: boolean;
  verification?: (policy?:BlueprintReviewPolicy) => ReactNode;
}
export function TeamBlueprints(props: TemplateProps) {
  return <Library key={props.sessionId} {...props} />;
}
function Library({ sessionId, mode, coordinator, autoReview, verification }: TemplateProps) {
  const path = '/api/team-blueprints/' + encodeURIComponent(sessionId);
  const [home, setHome] = useState<BlueprintHome>();
  const [summary, setSummary] = useState<BlueprintSummary>();
  const [opened, setOpened] = useState(false);
  const [chosen, setChosen] = useState('');
  const [picks, setPicks] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const version = home?.versions.find(v => v.id === chosen);
  const current = home?.versions.find(v => v.id === home.active);
  const active = home ? current?.spec : summary;
  const spec = version?.spec;
  const coordinated = usesGroupReplyOwner(mode);
  const strict = mode === 'supervisor' || (mode === 'dispatch' && autoReview);
  useEffect(() => {
    const controller = new AbortController();
    if (!opened) {
      void teamRequest<BlueprintSummary>(path+'?summary=1',undefined,controller.signal)
        .then(data=>{ if (!controller.signal.aborted) setSummary(data); })
        .catch(()=>{ /* Opening the editor retries the full request. */ });
      return () => controller.abort();
    }
    setBusy(true);
    void teamRequest<BlueprintHome>(path,undefined,controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (!data?.versions?.length) throw new Error('未能读取团队分工，请重新展开。');
      setHome(data);
      // Refresh role availability without discarding unsaved picks or edits.
      if (!chosen) choose(data,data.active || featuredBlueprintIds[0]);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [path,coordinator,opened]);
  const invalidPick = spec?.roles.some((r, i) => picks[i] &&
    !home?.options.some(m => m.id === picks[i] && m.capabilities.includes(r.capability)));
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
      const data = await teamRequest<BlueprintHome>(path, action ? { action, expected: home?.active,
        expectedCoordinator: home?.coordinator, ...body } : undefined);
      setHome(data);
      setDraft(undefined);
      choose(data, action === 'publish' ? data.versions[0].id : data.active || featuredBlueprintIds[0]);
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
  return <><SettingDisclosure className="clab-setting-surface" label="团队分工"
    hint={active?.name || (home || summary ? '按任务自动匹配，可选用模板固定职责' : undefined)}
    onToggle={e => {
      const node = e.currentTarget;
      if (node.open) {
        setOpened(true);
        node.scrollIntoView({ block:'start', behavior:'instant' });
      } else if (!home) setOpened(false);
    }}>
    <fieldset disabled={busy} data-team-template className="min-w-0 space-y-3 text-body break-words">
      {!d && current && <p className="flex items-center gap-1.5 text-secondary text-[var(--td-brand-color)]">
        <Check size={14} className="shrink-0" />本群正在使用 {current.spec.name} v{current.version}</p>}
      {!home && busy && <p role="status">正在读取模板…</p>}
      {d ? <>
        <label className="block font-medium">团队名<input className={input} maxLength={64} value={d.name} onChange={e => change({name:e.target.value})} /></label>
        {d.roles.map((r,i) => <div className="team-template-edit space-y-2" key={i}>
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
        <div className="team-template-chooser">
          <EnumSelect size="field" label="预览团队模板" value={chosen} onChange={id => choose(home,id)}
            options={home.versions.filter((v,i,list) => more || v.id === chosen || v.id === home.active || (v.builtIn ? featuredBlueprintIds.includes(v.id) : list.findIndex(a => a.family === v.family) === i))
              .map(v => ({ value:v.id, label:v.spec.name + (v.builtIn ? '' : ' v' + v.version) }))} />
          <button type="button" className="tc-btn-secondary" onClick={() => edit(empty)}><Plus size={14} />新建模板</button>
        </div>
        <div className="team-template-output">
          <FileCheck2 size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-medium">{spec.deliverable}</p>
            <p className="mt-1 text-secondary text-[var(--td-text-color-secondary)]">{spec.roles.length} 个角色　最多调用 {spec.calls} 次{spec.review ? '　独立验收' : ''}</p>
          </div>
        </div>
        <div className="team-template-roles">
          {spec.roles.map((r,i) => {
            const choices = home.options.filter(a => a.capabilities.includes(r.capability));
            return <div key={i} className="team-template-role">
              <span className="team-template-position" aria-hidden="true">{i + 1}</span>
              <div className="min-w-0">
                <p className="font-medium">{r.title}</p>
                <p className="mt-1 text-secondary leading-5 text-[var(--td-text-color-secondary)]">{r.duty}</p>
                {r.after !== undefined && <p className="text-secondary text-[var(--td-text-color-secondary)]">等待{spec.roles[r.after].title}交付</p>}
              </div>
              <div className="team-template-assignee">
                <EnumSelect size="field" label={r.title + '的执行成员'} value={picks[i] || ''} disabled={busy}
                  options={[{value:'',label:'自动匹配'},
                    ...home.memberNames.map(a => {
                      const reason = !home.options.some(m => m.id === a.id) ? '未就绪'
                        : !choices.some(m => m.id === a.id) ? '不支持' + ability[r.capability] : '';
                      const hint = [coordinated && a.id === home.coordinatorAgent && '协调人', reason].filter(Boolean).join('，');
                      return { value:a.id, label:hint ? a.name + '（' + hint + '）' : a.name, disabled:!!reason };
                    })]}
                  onChange={value => setPicks(prev => prev.map((p,j) => i === j ? value : p))} />
                {!choices.length && <p className="mt-1 text-secondary text-[var(--td-text-color-secondary)]">{home.previews[chosen][i].suggested ? '可邀请 ' + home.previews[chosen][i].suggested : '暂无可用成员'}</p>}
                {picks[i] && !choices.some(c => c.id === picks[i]) && <p role="alert">原成员不可用，请重新选择。</p>}
              </div>
            </div>;
          })}
        </div>
        <div className="space-y-1.5 text-secondary leading-5 text-[var(--td-text-color-secondary)]">
          <p><span className="mr-2 font-medium text-[var(--td-text-color-primary)]">验收标准</span>{spec.acceptance}</p>
          {(spec.review || strict) && mode!=='research' && <p role="status">{reviewer
            ? reviewer.name + ' 可独立验收，派工前会复查权限。'
            : blueprintReviewPolicy(version) === 'draft' && !strict
              ? '暂无独立验收员，本轮会交付待人工复核的草稿。'
              : '缺少独立验收员，请为验收员移除执行分工或添加成员。'}</p>}
          {mode === 'research' && <p>已确认的研究分工优先。</p>}
          {spec.tools.length > 0 && <p>建议工具为 {spec.tools.join('、')}，需另行授权。</p>}
          {spec.notes && !version.builtIn && <p>{spec.notes}</p>}
          {version.results && <p>本群完成 {version.results.runs} 次完整评测，四组平均 {version.results.avg} 分。</p>}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button type="button" className="tc-btn-secondary" onClick={() => edit({ ...spec, notes:'' })}><Copy size={14}/>复制并编辑</button>
          <button type="button" className="tc-btn-brand" disabled={invalidPick}
            onClick={() => sync('apply',{ version:chosen,picks, ...(coordinated && {
              coordinator: home.previewCoordinator, expectedAgent: home.coordinatorAgent,
            }) })}>{chosen === home.active ? '更新分工' : '本群采用'}</button>
        </div>
        <div className="team-template-tools">
          <label className="flex min-h-8 items-center gap-2 text-secondary"><input type="checkbox" checked={more} onChange={e => setMore(e.target.checked)} />更多预设与历史版本</label>
          <SettingDisclosure label="导入与导出">
            <p className="mb-2 text-secondary text-[var(--td-text-color-secondary)]">只传递模板定义，成员、默认模型、权限和聊天记录保留在本机。</p>
            <div className={line}>
              <input type="file" aria-label="导入模板" className="min-w-0 max-w-full flex-1 text-secondary" accept=".json" onChange={e => { const f=e.target.files?.[0]; if (f) void inspect(f); e.target.value=''; }} />
              <button type="button" className="tc-btn-secondary" onClick={() => downloadTeamJSON('clab-team.json',spec)}>导出模板</button>
            </div>
          </SettingDisclosure>
          <div className={line}>
            {!version.builtIn && home.versions.find(v => v.family === version.family)?.id === chosen &&
              <button type="button" className="tc-btn-secondary" onClick={() => edit({ ...spec,notes:'' },chosen)}>创建新版本</button>}
            {home.previous && <button type="button" className="tc-btn-secondary" onClick={() => sync('rollback')}>恢复上一模板</button>}
            {current && <button type="button" className="tc-btn-secondary" onClick={() => sync('clear')}>停用模板</button>}
          </div>
        </div>
      </>}
      {error && <p role="alert">{error}</p>}
      {(!home || error) && !busy && <button type="button" className="tc-btn-secondary" onClick={() => sync()}>重新加载</button>}
    </fieldset>
  </SettingDisclosure>
    {verification?.(home ? blueprintReviewPolicy(current) : summary?.policy)}
  </>;
}
