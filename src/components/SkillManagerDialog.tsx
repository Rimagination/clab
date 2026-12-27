import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Loader2 } from 'lucide-react';
import { api } from '../api';
import { changeRuntime, useAgentRuntimes } from '../agentRuntimes';
import { runtimeBusy } from '../../shared/agent-runtime';
import { versionChoices, type SkillAction, type SkillChange, type SkillInstall, type UpstreamSkill } from '../../shared/skill-management';
import type { RegisteredAgent } from '../types';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import { AssistantHandoffButton } from './AssistantHandoff';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';

const labels: Record<string, string> = {
  agents: '共享目录', 'qoder-cn': 'Qoder CN', pi: 'Pi', zcode: 'ZCode', qwen: 'Qwen Code',
  opencode: 'OpenCode', codex: 'Codex', qoder: 'Qoder', claude: 'Claude Code', workbuddy: 'WorkBuddy',
};
async function request(action = '', body: unknown = {}) {
  const base = '/api/extensions/installs';
  const res = action ? await api.post(base + '/' + action, {
    headers: { 'Content-Type': 'application/json', 'x-clab-skill-management': '1' },
    body: JSON.stringify(body),
  }) : await api.get(base);
  const data = await res.json();
  if (!res.ok) throw Error(data.error || '操作未完成');
  return data;
}
const version = (s: SkillInstall) => s.version || '未标版本 ' + s.hash.slice(0, 7);
type Tab = 'local' | 'upstream' | 'runtime';
type Outcome = SkillChange & { label: string };

export function SkillManagerDialog({ name, agents, onClose, onRefresh }: {
  name?: string;
  agents: RegisteredAgent[];
  onClose: () => void;
  onRefresh: () => void;
}) {
  const [tab, setTab] = useState<Tab>('local');
  const [installs, setInstalls] = useState<SkillInstall[]>([]);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [upstream, setUpstream] = useState<UpstreamSkill[]>();
  const [remove, setRemove] = useState<SkillInstall>();
  const [results, setResults] = useState<Outcome[]>();
  const [busy, setBusy] = useState('正在读取技能');
  const [error, setError] = useState('');
  const changed = useRef(false);
  const label = (id: string) => agents.find(a => a.id === id)?.name || labels[id] || id;
  const describe = (s: SkillInstall) => label(s.agentId) + ' ' + version(s);

  async function run(status: string, task: () => Promise<void>) {
    setBusy(status);
    setError('');
    try { await task(); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(''); }
  }
  async function reload() {
    const { installs: rows } = await request() as { installs: SkillInstall[] };
    setInstalls(rows);
    setSelected({});
    setUpstream(undefined);
    setRemove(undefined);
    setResults(undefined);
  }
  useEffect(() => { void run('正在读取技能', reload); }, []);
  function close() {
    if (busy) return;
    if (changed.current) onRefresh();
    onClose();
  }
  const candidates = installs.filter(s => !name || s.name === name).map(target => {
    const { others, best } = versionChoices(installs, target);
    const source = target.protected ? '' : selected[target.token] ?? best?.token ?? '';
    return { target, others, best, source };
  }).filter(c => name || c.others.length && (!c.target.protected || c.best));
  const updates = candidates.filter(c => c.source).map(c => ({ target: c.target.token, source: c.source }));
  const remote = upstream?.filter(s => !s.error && s.current !== s.latest) ?? [];
  const issues = results ? results.filter(r => r.error).map(r => r.label + '  ' + r.error)
    : tab === 'local' ? candidates.filter(c => c.others.length && !c.best && !c.source)
      .map(c => [c.target.name, describe(c.target), ...c.others.map(describe)].join('  '))
    : tab === 'upstream' ? upstream?.filter(s => s.error).map(s => s.name + '  ' + s.error) ?? [] : [];
  function change(entries: SkillAction[], uninstall = false) {
    void run(uninstall ? '正在卸载' : '正在更新', async () => {
      const { results: list } = await request(uninstall ? 'uninstall' : 'update', { entries }) as { results: SkillChange[] };
      changed.current = true;
      setRemove(undefined);
      setResults(list.map(item => {
        const source = installs.find(s => s.token === item.target)!;
        return { ...item, label: source.name + ' / ' + label(source.agentId) };
      }));
    });
  }
  function download(list: UpstreamSkill[]) {
    void run('正在核对版本', async () => {
      const report: Outcome[] = [];
      for (const skill of list) {
        setBusy('正在更新 ' + (report.length + 1) + ' / ' + list.length);
        const item = { label: skill.name, target: skill.name };
        try {
          const { backup } = await request('upstream', { name: skill.name, latest: skill.latest });
          changed.current = true;
          report.push({ ...item, backup });
        } catch (e) { report.push({ ...item, error: (e as Error).message }); }
      }
      setResults(report);
    });
  }

  return <FeatureDialog title={name ? '更新与卸载' : '更新'} subtitle={name} width={660}
    anchor="data-ext-manager" onClose={close} closeOnEscape={!busy}>
    {!name && !results && <div className="ext-tabs flex-wrap px-4 pt-3" role="group" aria-label="更新类型">
      {(['local', 'upstream', 'runtime'] as const).map(id =>
        <button key={id} type="button" data-ext-update-tab={id} disabled={!!busy}
          aria-pressed={tab === id} onClick={() => { setTab(id); setError(''); }}>
          {{ local: '本机技能', upstream: '来源更新', runtime: 'Agent 版本' }[id]}
        </button>)}
    </div>}
    {tab === 'runtime' ? <RuntimeUpdates agents={agents} /> : <>
      <div className="clab-feature-body ext-management">
        {results ? <>
          <p role="status" data-ext-action-report>已处理 {results.filter(r => !r.error).length} 项，跳过 {results.filter(r => r.error).length} 项</p>
          {results.map(row => <div className="ext-manage-row" key={row.target}>
            {row.error ? <AlertCircle size={16} /> : <Check size={16} />}
            <div className="min-w-0 flex-1">
              <div>{row.label}</div>
              {row.error && <p className="tc-hint">{row.error}</p>}
              {row.backup && <details className="tc-hint"><summary className="cursor-pointer">查看备份位置</summary>{row.backup}</details>}
            </div>
            {row.undo && <CompactButton variant="outline" theme="default" disabled={!!busy} data-ext-undo
              onClick={() => void run('正在恢复', async () => {
                await request('undo', { undo: row.undo });
                setResults(results.map(r => r === row ? { ...row, label: row.label + '（已撤销）', undo: undefined, backup: undefined } : r));
              })}>撤销</CompactButton>}
          </div>)}
        </> : remove ? <>
          <p className="font-medium">从 {label(remove.agentId)} 卸载「{remove.name}」？</p>
          <p className="tc-hint mt-2">{remove.linked ? '只移走这个链接，保留原文件和其他助手的入口。' :
            '将整个技能目录移至备份位置，保留 Clab 副本。'} 你可以在结果页撤销。</p>
          <p className="tc-hint mt-2">{remove.path}</p>
        </> : tab === 'local' ? <>
          <p className="tc-hint">{name && !candidates.some(c => c.others.length)
            ? '可按助手卸载。卸载链接会保留原件，独立安装会先备份。'
            : '已选中版本号明确较新的来源。更新会备份旧目录，再链接到所选原件。后续修改两边可见。'}</p>
          {!candidates.length && !busy && <p className="py-5 text-center tc-hint">
            {name ? '当前没有可管理的独立安装。' : '本机已导入的技能没有可对齐的版本差异。'}
          </p>}
          {candidates.map(({ target: s, others, best, source }) => <div className="ext-manage-row" key={s.token} data-ext-install={s.agentId}>
            <AgentAvatar id={s.agentId} name={label(s.agentId)} icon={s.agentId} tileSize={28} />
            <div className="min-w-0 flex-1 basis-36" title={s.path}>
              <div className="font-medium">{name ? label(s.agentId) : s.name}</div>
              <p className="tc-hint">{name ? version(s) : describe(s)}{s.linked ? '（链接）' : ''}</p>
              {!best && !s.protected && !!others.length && <p className="tc-hint">内容不同，需手动选择</p>}
              {s.protected && <p className="tc-hint">{s.protected}{!!s.dependents.length && '（' + s.dependents.map(label).join('、') + '）'}</p>}
            </div>
            {!s.protected && !!others.length && <>
              <EnumSelect size="compact" align="end" label="选择更新来源" value={source} disabled={!!busy}
                triggerAttrs={{ 'data-ext-version-source': s.agentId }}
                options={[{ value: '', label: best ? '暂不更新' : '选择来源' },
                  ...others.map(o => ({ value: o.token, label: describe(o) }))]}
                onChange={v => setSelected(prev => ({ ...prev, [s.token]: v }))} />
              <CompactButton variant="outline" theme="default" disabled={!source || !!busy} data-ext-update-one={s.agentId}
                onClick={() => change([{ target: s.token, source }])}>更新</CompactButton>
            </>}
            {name && !s.protected && <CompactButton variant="text" theme="danger" data-ext-uninstall={s.agentId}
              disabled={!!busy} onClick={() => setRemove(s)}>卸载</CompactButton>}
          </div>)}
        </> : <>
          <p className="tc-hint">按 skills 安装记录检查公开 GitHub 来源。只发送仓库和版本查询，不上传技能文件。更新前核对本地文件并备份，有本地修改时跳过。共享同一份文件的助手将一起更新。</p>
          {upstream && <p role="status" className="mt-3">{upstream.length
            ? '已检查 ' + upstream.length + ' 项，可更新 ' + remote.length + ' 项，未确认 ' + upstream.filter(s => s.error).length + ' 项'
            : '没有可核对的 GitHub 安装记录。手动安装的技能可在「本机技能」中对齐版本。'}</p>}
          {upstream?.map(s => <div className="ext-manage-row" key={s.name}>
            <div className="min-w-0 flex-1">
              <div>{s.name}</div><p className="tc-hint">{s.repo}　{s.error || (s.current === s.latest ? '已是当前版本' : s.current.slice(0, 7) + ' → ' + s.latest.slice(0, 7))}</p>
              {!!s.agents.length && <p className="tc-hint">{s.agents.map(label).join('、')}</p>}
            </div>
            {!s.error && s.latest !== s.current && <CompactButton variant="outline" theme="default" disabled={!!busy}
              data-ext-upstream-one={s.name} onClick={() => download([s])}>更新</CompactButton>}
          </div>)}
        </>}
      </div>
      <div className="clab-feature-footer flex-wrap">
        {busy && <span role="status" className="clab-feature-status mr-auto flex items-center gap-2"><Loader2 size={14} className="animate-spin" />{busy}</span>}
        {error && <span role="alert" className="ext-warning mr-auto">{error}</span>}
        {!remove && !!issues.length && <AssistantHandoffButton kind="skills" disabled={!!busy} items={issues} onSubmit={close} />}
        {results ? <>
          <button className="tc-btn-secondary" disabled={!!busy} onClick={() => void run('正在刷新', reload)}>返回</button>
          <button className="tc-btn-brand" disabled={!!busy} onClick={close} data-ext-manage-done>完成</button>
        </> : remove ? <>
          <button className="tc-btn-secondary" disabled={!!busy} onClick={() => setRemove(undefined)}>取消</button>
          <button className="tc-btn-secondary" style={{ color: 'var(--td-error-color)' }} disabled={!!busy}
            onClick={() => change([{ target: remove.token }], true)} data-ext-confirm-uninstall>确认卸载</button>
        </> : tab === 'local' ? <>
          <button className="tc-btn-secondary" disabled={!!busy} onClick={close}>关闭</button>
          {!!updates.length && <button className="tc-btn-brand" data-ext-update-all disabled={!!busy}
            onClick={() => change(updates)}>一键更新 {updates.length} 项</button>}
        </> : <>
          <button className="tc-btn-secondary" data-ext-check-upstream disabled={!!busy}
            onClick={() => void run('正在检查来源', async () => setUpstream((await request('check')).upstream))}>检查更新</button>
          {!!remote.length && <button className="tc-btn-brand" data-ext-upstream-all disabled={!!busy}
            onClick={() => download(remote)}>一键更新 {remote.length} 项</button>}
        </>}
      </div>
    </>}
  </FeatureDialog>;
}

function RuntimeUpdates({ agents }: { agents: RegisteredAgent[] }) {
  const runtimes = useAgentRuntimes();
  const managed = runtimes.filter(r => r.managed);
  const available = managed.filter(r => r.update && !r.blocked && !runtimeBusy(r));
  const busy = managed.some(runtimeBusy);
  const external = agents.filter(a => a.status.installed && !managed.some(r => r.id === a.id));
  return <>
    <div className="clab-feature-body ext-management">
      <p className="tc-hint">仅更新由 Clab 管理的运行组件。通过其他方式安装的助手请在原安装工具中更新。</p>
      {managed.map(r => {
        const agent = agents.find(a => a.id === r.id);
        const name = agent?.name || labels[r.id] || r.id;
        return <div key={r.id} className="ext-manage-row">
          <AgentAvatar id={r.id} name={name} icon={agent?.icon} tileSize={28} />
          <div className="min-w-0 flex-1">{name}
            <p className="tc-hint">{r.managed}{r.update && ' → ' + r.update}　{r.blocked || r.error ||
              (runtimeBusy(r) ? r.phase === 'checking' ? '正在检查' : '正在更新' : !r.update && r.checkedAt ? '已是当前版本' : '')}</p>
          </div>
          <CompactButton disabled={!!r.blocked || runtimeBusy(r)} theme="default" variant="outline"
            onClick={() => void changeRuntime(r.id, r.update ? 'update' : 'check')}>{r.update ? '更新' : '检查更新'}</CompactButton>
        </div>;
      })}
      {!managed.length && <p className="tc-hint mt-3">暂无由 Clab 管理的组件。</p>}
      {!!external.length && <h3 className="mt-5 font-medium">外部安装</h3>}
      {external.map(a => <div key={a.id} className="ext-manage-row">
        <AgentAvatar id={a.id} name={a.name} icon={a.icon} tileSize={28} />
        <span className="flex-1">{a.name}</span><span className="tc-hint">{a.status.version || '版本未知'}</span>
      </div>)}
    </div>
    {!!managed.length && <div className="clab-feature-footer flex-wrap">
      <button className="tc-btn-secondary" data-ext-runtime-check disabled={busy}
        onClick={() => managed.filter(r => !r.blocked).forEach(r => void changeRuntime(r.id, 'check'))}>检查更新</button>
      {!!available.length && <button className="tc-btn-brand" data-ext-runtime-all disabled={busy}
        onClick={() => available.forEach(r => void changeRuntime(r.id, 'update'))}>一键更新 {available.length} 项</button>}
    </div>}
  </>;
}
