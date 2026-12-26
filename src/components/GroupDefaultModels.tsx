import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Layers, LoaderCircle, RotateCcw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { RegisteredAgent } from '../types';
import { ComposerMemberAvatar, loadGroupCatalog, type GroupCatalog } from './GroupComposerMenu';
import { SettingDisclosure } from './SettingDisclosure';
import { ModelSelectPopup } from './ModelSelectPopup';
import { teamRequest } from './teamTools';

type State = { defaults: Record<string, string> };

export function GroupDefaultModels({ sessionId, members }: { sessionId: string; members: RegisteredAgent[] }) {
  const url = '/api/team-blueprints/' + encodeURIComponent(sessionId) + '/models';
  const [opened, setOpened] = useState(false);
  const [state, setState] = useState<State>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!opened) return;
    const controller = new AbortController();
    setError('');
    void teamRequest<State>(url, undefined, controller.signal)
      .then(data => { if (!controller.signal.aborted) setState(data); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [opened, url]);
  async function save(agent: string, model: string) {
    if (!state || saving || (state.defaults[agent] || '') === model) return;
    setSaving(true);
    setError('');
    try {
      setState(await teamRequest<State>(url, {agent, model, expected: state.defaults[agent] || ''}));
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }
  return <SettingDisclosure className="clab-setting-surface" label="成员默认模型" icon={Layers}
    onToggle={e => setOpened(e.currentTarget.open)}>
    <p className="mb-2 text-secondary text-[var(--td-text-color-secondary)]">只对本群生效。本轮点名时选的模型优先。</p>
    {opened && state && members.map(member => <MemberModel key={member.id} member={member}
      model={state.defaults[member.id] || ''} disabled={saving} onChange={model => void save(member.id, model)} />)}
    {!state && !error && <p role="status">正在读取群设置…</p>}
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
  </SettingDisclosure>;
}

function MemberModel({ member, model, onChange, disabled }: {
  member: RegisteredAgent; model: string; onChange: (id: string) => void; disabled: boolean;
}) {
  const navigate = useNavigate();
  const ref = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect>();
  const [data, setData] = useState<GroupCatalog>();
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!generation && !model) return;
    const ctl = new AbortController();
    setPending(true);
    setError('');
    void loadGroupCatalog(member, ctl.signal, generation > 1).then(catalog => {
      if (!ctl.signal.aborted) setData(catalog);
    }).catch(e => { if (!ctl.signal.aborted) { setError(e.message); setAnchor(undefined); } })
      .finally(() => { if (!ctl.signal.aborted) setPending(false); });
    return () => ctl.abort();
  }, [member, generation, model]);
  useEffect(() => {
    if (!anchor) return;
    const dismiss = () => setAnchor(undefined);
    const scroller = ref.current?.closest('[data-group-collaboration] > .overflow-y-auto');
    scroller?.addEventListener('scroll', dismiss);
    window.addEventListener('resize', dismiss);
    return () => { scroller?.removeEventListener('scroll', dismiss); window.removeEventListener('resize', dismiss); };
  }, [anchor]);
  const label = model ? data?.models.find(m => m.modelId === model)?.name ||
    data?.configured?.find(m => m.id === model)?.label || model : '跟随助手';
  const manual = data?.source === 'manual' && data.manual !== false;
  const reset = '恢复 ' + member.name + ' 的助手默认模型';
  const close = () => setAnchor(undefined);
  return <div data-group-default-model={member.id} className="py-1">
    <div className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-2">
      <div className="flex min-w-0 items-center gap-2 text-body">
        <ComposerMemberAvatar member={member} /><span className="truncate" title={member.name}>{member.name}</span>
      </div>
      <div className="flex min-w-0 items-center">
        <button type="button" ref={ref} disabled={disabled} aria-haspopup="dialog" aria-expanded={!!anchor}
          aria-label={member.name + ' 的本群默认模型'} title={label} onClick={event => {
            if (anchor) return close();
            setAnchor(event.currentTarget.getBoundingClientRect());
            if (!data) setGeneration(1);
          }}
          className="flex min-h-9 min-w-0 flex-1 items-center justify-end gap-1.5 rounded-lg px-2 text-body hover:bg-[var(--tc-fill-hover)]">
          <span className="truncate" style={{color:model ? undefined : 'var(--td-text-color-secondary)'}}>{label}</span>
          {pending ? <LoaderCircle size={14} className="shrink-0 motion-safe:animate-spin" /> : <ChevronDown size={14} className="shrink-0" />}
        </button>
        {model && <button type="button" disabled={disabled} title={reset} aria-label={reset}
          className="tc-icon-btn shrink-0" onClick={() => onChange('')}><RotateCcw size={14} /></button>}
      </div>
    </div>
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
    {anchor && data && <ModelSelectPopup anchor={anchor} triggerRef={ref} onClose={close}
      models={data.models} configuredModels={data.configured} value={model || data.defaultModel || ''}
      manual={manual} readonly={!manual && data.selectable === false} note={data.note} currentId={data.defaultModel}
      onChange={onChange} onRefresh={() => setGeneration(n => Math.max(n + 1, 2))} refreshing={pending}
      onSelectUnverified={async id => {
        try {
          const result = await teamRequest<{results: Record<string,{verdict: 'ok'|'routed'|'unknown'|'invalid'; evidence?: string}>}>(
            '/api/agents/' + encodeURIComponent(member.id) + '/models/probe', { models:[id] });
          const rec = result.results[id];
          return { ok: rec?.verdict === 'ok' || rec?.verdict === 'routed', verdict:rec?.verdict, message:rec?.evidence || '暂时无法验证此模型。' };
        } catch (e) { return {ok:false, message:(e as Error).message}; }
      }}
      onAddModel={() => { close(); ref.current?.closest('dialog')?.close(); navigate('/settings?section=providers'); }} />}
  </div>;
}
