import { useEffect, useState } from 'react';
import { ChevronDown, Gauge, History, RefreshCw, ShieldCheck } from 'lucide-react';
import { Checkbox, Switch } from 'tdesign-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { useOverflowY } from '../hooks/useOverflowY';
import {
  memberApiAllowed, memberBlock, memberBlockReason, permissionLevels,
  type AssistantPolicy, type AssistantRouteMember, type AssistantRoutingView,
} from '../../shared/assistant-routing';
import { PERMISSION_MODE_LABEL } from '../../shared/scenarios';
import { AgentAvatar } from './AgentAvatar';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';
import { SettingDisclosure } from './SettingDisclosure';
import './assistant-routing.css';

const path = '/api/assistant/routing';
const english = { plan:'Read only', default:'Default', acceptEdits:'Auto edit', bypassPermissions:'Full access' };
const reasons: Record<string,string> = { chat:'对话',code:'编程',write:'写作',image:'图像',tools:'工具',search:'搜索',
  control:'协作',unknown:'额度未知',delegate:'委派',preferred:'默认成员',fixed:'主控',review:'复盘',planning:'规划' };

export function AssistantRouting({ recovery = false }: { recovery?: boolean }) {
  const en = useTranslation().locale === 'en';
  const [open, setOpen] = useState(false);
  const label = en ? 'Usage & access' : '用量与授权';
  return <>
    <CompactButton variant={recovery ? 'base' : 'text'} theme={recovery ? 'primary' : 'default'}
      aria-label={label} title={label} onClick={() => setOpen(true)}>
      <span className="inline-flex items-center gap-1.5"><Gauge aria-hidden="true" />
        <span className={recovery ? undefined : 'assistant-access-label'}>{label}</span>
      </span>
    </CompactButton>
    {open && <RoutingDialog label={label} en={en} close={() => setOpen(false)} />}
  </>;
}

function RoutingDialog({ label, en, close }: { label: string; en: boolean; close: () => void }) {
  const [view, setView] = useState<AssistantRoutingView>();
  const [draft, setDraft] = useState<AssistantPolicy>();
  const [busy, setBusy] = useState<'refresh' | 'save'>();
  const [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const layout = useOverflowY<HTMLDivElement>();
  const list = useOverflowY<HTMLDivElement>();
  const rules = useOverflowY<HTMLElement>();
  const modes = en ? english : PERMISSION_MODE_LABEL;
  const name = (id: string) => view?.agents.find(a => a.id === id)?.name ?? id;

  useEffect(() => {
    const c = new AbortController();
    setError('');
    api.get(path, { signal: c.signal, cache: 'no-store' }).then(async res => {
      if (!res.ok) throw new Error();
      const next: AssistantRoutingView = await res.json();
      if (!c.signal.aborted) { setView(next); setDraft(next.policy); }
    }).catch(() => {
      if (!c.signal.aborted) setError(en ? 'Could not load access settings.' : '暂时无法读取授权设置');
    });
    return () => c.abort();
  }, [attempt, en]);

  async function submit(action: 'refresh' | 'save') {
    if (busy || !draft) return;
    setBusy(action);
    setError('');
    setSaved(false);
    try {
      const res = action === 'refresh' ? await api.get(path + '?refresh=1', { cache: 'no-store' })
        : await api.put(path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) });
      const result = await res.json();
      if (!res.ok) {
        setError(result.error || (en ? 'Check your settings.' : '请检查授权设置'));
        return;
      }
      setView(result);
      if (action === 'save') { setDraft(result.policy); setSaved(true); }
    } catch {
      setError(action === 'refresh' ? (en ? 'Could not refresh quota.' : '暂时无法刷新额度')
        : (en ? 'Could not save. Try again.' : '未能保存，请重试'));
    } finally { setBusy(undefined); }
  }

  function patch(change: Partial<AssistantPolicy>) {
    setSaved(false);
    setError('');
    setDraft(current => current && { ...current, ...change });
  }

  function selectAgent(agent: AssistantRouteMember, checked: boolean) {
    if (!draft) return;
    const agents = draft.agents.filter(id => id !== agent.id);
    const apiGrants = { ...draft.apiGrants };
    delete apiGrants[agent.id];
    if (checked) {
      agents.push(agent.id);
      if (!draft.allowApi && agent.apiRoute) apiGrants[agent.id] = agent.apiRoute;
    }
    patch({ agents, apiGrants, preferred: agents.includes(draft.preferred ?? '') ? draft.preferred : undefined });
  }

  function toggle(key: 'auto' | 'delegate' | 'autoReview' | 'allowUnknown' | 'allowApi', text: string, hint: string) {
    if (!draft) return;
    const on = key === 'autoReview' ? draft.autoReview !== false : draft[key];
    return <div className="routing-rule">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">{text}</span>
        <Switch className="tc-switch-hit" aria-label={text} aria-checked={on}
          value={on} disabled={!!busy} onChange={value => patch({ [key]: !!value })} />
      </div>
      <p>{hint}</p>
    </div>;
  }

  const arranged = view?.agents.filter(a => all || a.ready || draft?.agents.includes(a.id) || a.id === view.fixed || a.used)
    .sort((a,b) => Number(b.id === view.fixed) - Number(a.id === view.fixed) || Number(b.ready) - Number(a.ready));
  const selected = (a: AssistantRouteMember) => !!draft && draft.agents.includes(a.id) && memberApiAllowed(draft, a);
  const reviewer = en ? 'Private reviewer' : '独立复盘通道';
  const preferred = en ? 'Default agent for tasks' : '默认派发成员';
  const reserve = en ? 'Reserve (%)' : '保留额度 (%)';

  return <FeatureDialog title={label} width={792} height={654} anchor="data-assistant-routing"
    subtitle={view && (en ? `Controller: ${name(view.fixed)} / ${modes[view.mode]}` : `主控为 ${name(view.fixed)}，当前为${modes[view.mode]}`)}
    onClose={() => !busy && close()}>
    {view && draft && arranged ? <div ref={layout.ref} className="tc-scroll-fade routing-layout" data-fade={layout.overflowing ? '1' : undefined}>
      <div ref={list.ref} className="clab-feature-body tc-scroll-fade routing-list" data-fade={list.overflowing ? '1' : undefined}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <h3>{en ? 'Agent access' : '成员授权'}</h3>
            <span className="routing-note">{en ? `${arranged.filter(selected).length} selected` : `已选 ${arranged.filter(selected).length} 位`}</span>
          </div>
          <CompactButton variant="text" disabled={!!busy} loading={busy === 'refresh'} onClick={() => void submit('refresh')}>
            <span className="inline-flex items-center gap-1.5">{busy !== 'refresh' && <RefreshCw aria-hidden="true" />}
              {en ? 'Refresh quota' : '刷新额度'}</span>
          </CompactButton>
        </div>
        <p className="routing-note">{en ? 'Select agents for routing and delegation. API calls may incur charges.'
          : '勾选成员可参与分派和委派。使用 API 可能产生费用。'}</p>
        <div className="routing-grid routing-head">
          <span>{en ? 'Agent' : '成员'}</span><span>{en ? 'Quota left' : '剩余额度'}</span>
          <span>{en ? 'Calls today' : '今日调用'}</span>
        </div>
        {arranged.map(a => {
          const fixed = a.id === view.fixed;
          const checked = selected(a);
          const block = memberBlock(draft, a, view.mode, draft.auto || !fixed);
          const apiType = a.apiRoute?.startsWith('shared:') ? (en ? 'Shared API' : '共享 API') : (en ? 'Direct API' : '直连 API');
          const needsApi = block === 'api';
          const warning = (fixed || checked) && block;
          const reason = needsApi ? (en ? 'Select to authorize this agent only' : '勾选并保存可单独授权')
            : warning ? memberBlockReason(warning, a, draft, en)
            : !a.ready ? (en ? 'Not ready' : '尚未就绪')
            : fixed && !draft.auto && !checked ? (en ? 'Controller only' : '仅作为主控使用')
            : a.api && !draft.allowApi ? (en ? 'Individual access' : '单独授权') : '';
          return <div key={a.id} data-route-agent={a.id} className="routing-grid routing-member" data-controller={fixed || undefined}>
            <Checkbox checked={checked} disabled={!!busy} onChange={value => selectAgent(a, value)}>
              <span className="routing-identity" title={a.modes.map(m => modes[m]).join(' / ')}>
                <AgentAvatar id={a.id} name={a.name} tileSize={24} showTooltip={false} />
                <span className="min-w-0">
                  <span className="routing-name">{a.name}{fixed && <span className="routing-badge">{en ? 'Controller' : '主控'}</span>}</span>
                  {a.api && <span className="routing-note block">{apiType}{a.providerName && ' / ' + a.providerName}</span>}
                  {reason && <span className={warning ? 'routing-warning' : 'routing-note block'}>{reason}</span>}
                </span>
              </span>
            </Checkbox>
            <span className="routing-quota">{a.remaining == null ? (en ? 'Unknown' : '未知')
              : a.remaining > 0 && a.remaining < 0.1 ? '<0.1%' : Number(a.remaining.toFixed(1)) + '%'}</span>
            <span>{a.used}</span>
          </div>;
        })}
        {(all || arranged.length < view.agents.length) &&
          <CompactButton variant="text" onClick={() => setAll(!all)}>
            <span className="inline-flex items-center gap-1">
              {all ? (en ? 'Show fewer' : '收起未就绪成员') : (en ? 'All agents' : '查看全部成员')}
              <ChevronDown aria-hidden="true" className={all ? 'rotate-180' : ''} />
            </span>
          </CompactButton>}
        {view.recent.length > 0 && <SettingDisclosure label={en ? 'Recent tasks' : '最近任务与选择依据'} icon={History}>
          {view.recent.map(r => <div key={r.task} className="flex flex-wrap gap-x-3 py-1 text-secondary">
            <span>{new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            <span>{r.agent.split(',').map(name).join(' / ')}</span>
            <span>{r.reason.split(' ').map(k => permissionLevels.includes(k as keyof typeof modes) ? modes[k as keyof typeof modes] : en ? k : reasons[k] || k).join(' ')}</span>
            <span>{r.calls}{en ? ' calls' : ' 次'}{r.tokens != null ? ' / ' + r.tokens.toLocaleString() + ' tokens' : ''}</span>
          </div>)}
        </SettingDisclosure>}
      </div>
      <aside ref={rules.ref} className="tc-scroll-fade routing-rules" data-fade={rules.overflowing ? '1' : undefined}>
        <h3>{en ? 'Routing' : '分派规则'}</h3>
        {toggle('auto', en ? 'Auto-assign' : '自动分派', en ? 'Follow-ups stay with the controller. Use @ to assign a separate task.'
          : '追问由主控接收，独立任务按能力和额度分派，也可用 @ 指定成员。')}
        {toggle('delegate', en ? 'Allow delegation' : '允许委派', en ? 'Let the assistant send tasks to other selected agents.'
          : '允许助理把任务交给其他已选成员。')}
        <div className="routing-rule">
          <div className="font-medium mb-1.5">{preferred}</div>
          <EnumSelect size="compact" label={preferred} value={draft.preferred ?? ''} align="start"
            disabled={!!busy || !draft.auto || !draft.delegate} triggerAttrs={{ 'data-routing-preferred': '' }}
            options={[{ value: '', label: en ? 'By ability and quota' : '按能力和额度选择' },
              ...arranged.filter(a => draft.agents.includes(a.id)).map(a => ({ value: a.id, label: a.name }))]}
            onChange={id => patch({ preferred: id || undefined })} />
          <p>{!draft.auto || !draft.delegate
            ? (en ? 'Turn on auto-assign and delegation to use this.' : '开启自动分派和允许委派后可用。')
            : (en ? 'Takes independent tasks first, using its own default model. Others step in if it is unavailable.'
              : '独立任务优先交给该成员，模型沿用其名片中的默认模型。不可用时改选其他已选成员。')}</p>
        </div>
        {toggle('autoReview', en ? 'Review when done' : '完成后自动验收', en
          ? 'When a task the assistant assigned ends, it checks the result and reports back. Each review uses the controller\'s quota, up to 3 per message. After that you get a summary.'
          : '助理派出的任务结束后，自动核对结果并汇报。每次验收都会使用主控额度，同一条消息最多 3 次，之后只显示摘要。')}
        {toggle('allowApi', en ? 'Allow APIs by default' : '统一允许使用 API', en ? 'Covers the controller and selected agents. When off, grant API access individually.'
          : '开启后，主控和已选成员均可使用直连和共享 API。关闭时可单独授权。')}
        <h3>{en ? 'Provider quota' : '服务商额度'}</h3>
        <label>{reserve}
          <input className="tc-input routing-number" type="number" aria-label={reserve} min={0} max={100} step={1}
            disabled={!!busy} value={draft.reserve || ''} placeholder="0" onChange={e => patch({ reserve: Number(e.target.value) })} />
        </label>
        <p className="routing-note">{en ? 'Pause calls when the provider reports this percentage or less remaining.'
          : '服务商返回的剩余额度降到该比例或更低时，暂停调用该成员。'}</p>
        {toggle('allowUnknown', en ? 'Allow unknown quota' : '允许未知额度', en ? 'Include agents with no quota data.'
          : '允许调用无法查询额度的成员。')}
        <SettingDisclosure label={reviewer} icon={ShieldCheck}>
          <EnumSelect size="compact" label={reviewer} value={draft.reviewAgent} disabled={!!busy} align="start"
            options={view.agents.filter(a => a.isolated && (a.id === 'codex' || draft.allowApi || a.id === draft.reviewAgent))
              .map(a => ({ value: a.id, label: a.name }))} onChange={reviewAgent => patch({ reviewAgent })} />
          <p className="routing-note mt-2">{en ? 'Review uses separate consent. Only redacted excerpts are shared, once daily, up to 6,000 characters.'
            : '复盘需独立授权。开启后仅发送脱敏片段，每天最多 1 次，输入最多 6,000 字符。'}</p>
        </SettingDisclosure>
      </aside>
    </div> : <div className="flex flex-1 items-center justify-center text-body">
      {error ? <CompactButton variant="outline" onClick={() => setAttempt(attempt + 1)}>{en ? 'Retry' : '重新读取'}</CompactButton>
        : <span role="status">{en ? 'Loading…' : '正在读取授权设置…'}</span>}
    </div>}
    <div className="clab-feature-footer routing-footer">
      <div className="mr-auto text-secondary">
        {error ? <span role="alert" className="text-[var(--td-error-color)]">{error}</span>
          : saved ? <span role="status">{en ? 'Saved for the next call' : '已保存，下次调用生效'}</span>
          : view && <span className="routing-note">{en ? `${view.used} calls today` : `今日共调用 ${view.used} 次`}</span>}
      </div>
      <button type="button" className="tc-btn-secondary" disabled={!!busy} onClick={close}>{en ? 'Close' : '关闭'}</button>
      <button type="button" className="tc-btn-brand" disabled={!!busy || !draft} onClick={() => void submit('save')}>
        {busy === 'save' ? (en ? 'Saving…' : '保存中…') : (en ? 'Save' : '保存设置')}
      </button>
    </div>
  </FeatureDialog>;
}
