import { findListedModel, modelName, modelReasoning } from '../modelPresentation';
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, LoaderCircle, RotateCcw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { MessagePlugin } from 'tdesign-react';
import type { PermissionMode, RegisteredAgent } from '../types';
import { useTranslation } from '../i18n';
import { blocksPermissionMode } from '../scenarios';
import { ComposerMemberAvatar, loadGroupCatalog, type GroupCatalog, type GroupModelSettings } from './GroupComposerMenu';
import { agentCatalogKey, probeAgentModel } from '../agentModels';
import { ModelAvatar } from './ModelAvatar';
import { ModelEffortButton, ModelSelectPopup } from './ModelSelectPopup';
import { teamRequest } from './teamTools';

type Selection = { agent: string; model: string; reasoningEffort: string };

// The coordinator shortcut and the collaboration panel edit the same per-member overrides.
export function useGroupDefaultModels(sessionId: string | undefined, memberIds: string[]) {
  const url = sessionId ? '/api/team-blueprints/' + encodeURIComponent(sessionId) + '/models' : '';
  const roster = memberIds.join('\n');
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<GroupModelSettings & { url: string }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController>();
  const queued = useRef<Selection>();
  useEffect(() => {
    queued.current = undefined;
    setState(undefined);
    setSaving(false);
    setError('');
    if (!url) return;
    const controller = new AbortController();
    request.current = controller;
    void teamRequest<GroupModelSettings>(url, undefined, controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        if (!data?.defaults) throw new Error('未能读取本群默认模型');
        setState({ ...data, url });
      })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [url, roster, retry]);
  const defaults = state?.url === url ? state.defaults : undefined;
  const efforts = state?.url === url ? state.efforts : undefined;
  async function save(agent: string, model: string, reasoningEffort: string) {
    const signal = request.current?.signal;
    if (!defaults || signal?.aborted) return;
    // The slider stays open while saving. Keep the last keyboard/drag change.
    queued.current = { agent, model, reasoningEffort };
    if ((defaults[agent] || '') === model) {
      setState({ url, defaults, efforts: { ...efforts, [agent]: reasoningEffort } });
    }
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      let saved: GroupModelSettings = { defaults, efforts };
      while (queued.current) {
        const choice: Selection = queued.current;
        queued.current = undefined;
        const expected = saved.defaults[choice.agent] || '';
        const expectedEffort = saved.efforts?.[choice.agent] || '';
        if (expected === choice.model && expectedEffort === choice.reasoningEffort) continue;
        saved = await teamRequest<GroupModelSettings>(url, { ...choice, expected, expectedEffort }, signal);
        if (signal?.aborted) return;
      }
      setState({ ...saved, url });
    } catch (e) {
      if (signal?.aborted) return;
      MessagePlugin.error((e as Error).message);
      setRetry(n => n + 1);
    } finally { if (!signal?.aborted) setSaving(false); }
  }
  return { defaults, efforts, saving, error, save, reload: () => setRetry(n => n + 1) };
}

export function GroupDefaultModels({ models, members, owner, researchPermission, profileModels }: {
  models: ReturnType<typeof useGroupDefaultModels>; members: RegisteredAgent[]; owner?: string;
  researchPermission?: PermissionMode;
  profileModels?: Readonly<Record<string, string>>;
}) {
  const { defaults, saving, error, save, reload } = models;
  return <section className="clab-setting-surface px-3.5 py-2.5" aria-label="成员与模型">
    <div className="flex flex-wrap items-center justify-between gap-x-2">
      <h3 className="clab-setting-row__heading">成员与模型</h3>
      <span className="text-caption text-[var(--td-text-color-secondary)]">
        {members.length} 位成员，{members.filter(m => m.status.availability === 'ready').length} 位在线
      </span>
    </div>
    <p className="clab-setting-row__hint mb-1">{researchPermission
      ? '研究成员使用输入框中选择的权限。已指定的分工优先，未指定时由协调人带队。本群模型优先于研究分工中的模型。'
      : '仅对本群生效，本轮点名时选择的模型优先。'}</p>
    {defaults && members.map(member => <MemberModel key={member.id} member={member} coordinator={member.id === owner}
      researchPermission={researchPermission} profileModel={profileModels?.[member.id]}
      model={defaults[member.id] || ''} effort={models.efforts?.[member.id]} disabled={saving}
      onChange={(model, effort) => void save(member.id, model, effort)} />)}
    {!defaults && !error && <p role="status">正在读取群设置…</p>}
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">
      {error}
      {!defaults && <button type="button" className="tc-btn-secondary ml-2" onClick={reload}>重试</button>}
    </p>}
  </section>;
}

export function MemberModel({ member, model, researchPermission, profileModel, effort, onChange, disabled, compact = false, onOpenSettings, composer = false, coordinator }: {
  member: RegisteredAgent; model: string; effort?: string; onChange: (id: string, effort: string) => void; disabled: boolean;
  researchPermission?: PermissionMode;
  profileModel?: string;
  compact?: boolean;
  composer?: boolean;
  coordinator?: boolean;
  onOpenSettings?: () => void;
}) {
  const navigate = useNavigate();
  const en = useTranslation().locale === 'en';
  const ref = useRef<HTMLButtonElement>(null);
  const effortRef = useRef<HTMLButtonElement>(null);
  const [openEffort, setOpenEffort] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect>();
  const [data, setData] = useState<GroupCatalog>();
  const [generation, setGeneration] = useState(0);
  const catalogKey = agentCatalogKey(member);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const needsCatalog = composer || !!model || !!profileModel || !!effort || generation > 0;
  useEffect(() => {
    if (!needsCatalog) return;
    const ctl = new AbortController();
    setPending(true);
    setError('');
    void loadGroupCatalog(member, ctl.signal, generation > 1).then(catalog => {
      if (!ctl.signal.aborted) setData(catalog);
    }).catch(e => { if (!ctl.signal.aborted) { setError(e.message); setAnchor(undefined); } })
      .finally(() => { if (!ctl.signal.aborted) setPending(false); });
    return () => ctl.abort();
  }, [catalogKey, generation, needsCatalog]);
  useEffect(() => {
    if (!anchor) return;
    const dismiss = () => setAnchor(undefined);
    const scroller = ref.current?.closest('[data-group-collaboration] > .overflow-y-auto, [data-new-group-dialog]');
    scroller?.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => { scroller?.removeEventListener('scroll', dismiss, true); window.removeEventListener('resize', dismiss); };
  }, [anchor]);
  const inherit = profileModel ? (en ? 'Use research profile' : '跟随研究分工') : (en ? 'Use agent default' : '跟随助手');
  const inheritedId = profileModel || data?.defaultModel || '';
  const actualId = model || inheritedId;
  const entry = findListedModel(data?.models, actualId);
  const actualName = actualId ? modelName(actualId, entry?.name ||
    data?.configured?.find(m => m.id === actualId)?.label) : inherit;
  const displayId = composer || model || profileModel ? actualId : '';
  const label = displayId ? actualName : inherit;
  const reasoning = data && modelReasoning(member.id, actualId, data.models, en);
  const activeEffort = reasoning?.levels.find(level => level.value === effort);
  const manual = data?.source === 'manual' && data.manual !== false;
  const readonly = !manual && data?.selectable === false;
  const note = data?.sharedProvider && !readonly
    ? model && !entry ? '当前模型已不可用，请重新选择模型。'
      : '选择的模型只对本群生效，本轮点名时仍可切换。'
    : data?.note;
  const reset = '恢复 ' + member.name + (profileModel ? ' 的研究分工模型' : ' 的助手默认模型');
  const close = () => setAnchor(undefined);
  function toggle(showEffort = false) {
    if (!ref.current || disabled) return;
    if (anchor && showEffort === openEffort) return close();
    setOpenEffort(showEffort);
    setAnchor((ref.current.closest('[data-composer-model]') ?? ref.current).getBoundingClientRect());
    if (!data && !pending) setGeneration(n => n + 1);
  }
  const scope = en ? `Group model for ${member.name}` : `${member.name} 的本群模型`;
  const trigger = <div data-composer-model className="flex min-w-0 items-center rounded-lg text-body">
    <button type="button" ref={ref} data-model-trigger disabled={disabled} aria-haspopup="dialog" aria-expanded={!!anchor && !openEffort}
      aria-label={composer ? scope : member.name + ' 的本群默认模型'} data-coordinator-model={composer ? member.id : undefined}
      title={[composer && scope, label, !model && displayId && inherit, error].filter(Boolean).join(en ? ', ' : '，')}
      onPointerDown={event => { if (composer && event.button === 0) { event.preventDefault(); toggle(); } }}
      onClick={event => { if (!composer || event.detail === 0) toggle(); }}
      className={composer ? 'clab-chip flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-body disabled:opacity-50'
        : `clab-chip flex min-w-0 items-center gap-1.5 rounded-lg hover:bg-[var(--tc-fill-hover)] ${compact
          ? 'min-h-7 px-1 text-secondary' : 'min-h-9 flex-1 justify-end px-2 text-body'}`}>
      {composer && displayId && <ModelAvatar agentId={member.id} id={displayId} name={label} provider={entry?.providerName} size={17} />}
      <span className="truncate" style={{color:displayId ? undefined : 'var(--td-text-color-secondary)'}}>{label}</span>
      {pending && (!composer || anchor) ? <LoaderCircle size={14} className="shrink-0 motion-safe:animate-spin" />
        : !reasoning && <ChevronDown size={14} className="shrink-0 text-[var(--td-text-color-secondary)]" />}
    </button>
    {reasoning && <ModelEffortButton buttonRef={effortRef} composer={composer} disabled={disabled}
      expanded={!!anchor && openEffort} label={activeEffort?.label} onToggle={() => toggle(true)} />}
  </div>;
  const popup = anchor && data && <ModelSelectPopup anchor={anchor} triggerRef={openEffort ? effortRef : ref} onClose={close}
    modelTitle={composer ? scope : undefined} agentId={member.id} models={data.models} configuredModels={data.configured} value={model}
    inheritLabel={inherit} manual={manual} readonly={readonly} note={note} currentId={data.defaultModel}
    reasoningView={openEffort} onReasoningViewChange={setOpenEffort}
    reasoning={reasoning && { ...reasoning, modelName: actualName, value: activeEffort?.value ?? '',
      onChange: value => onChange(model, value) }}
    onChange={id => {
      const next = modelReasoning(member.id, id || inheritedId, data.models, en);
      onChange(id, effort && next?.levels.some(level => level.value === effort) ? effort : '');
    }} onRefresh={() => setGeneration(n => Math.max(n + 1, 2))} refreshing={pending}
    onSelectUnverified={id => probeAgentModel(member.id, id)}
    onAddModel={() => { close(); ref.current?.closest('dialog')?.close(); onOpenSettings?.(); navigate('/settings?section=providers&sources=1'); }} />;
  if (composer) return <>{trigger}{popup}</>;
  return <div data-group-default-model={member.id} className="min-w-0 flex-1 py-1">
    <div className={compact ? 'grid min-w-0 grid-cols-1 gap-0.5'
      : 'grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-2'}>
      <div className="flex min-w-0 items-center gap-2 text-body">
        <ComposerMemberAvatar member={member} /><span className="truncate" title={member.name}>{member.name}</span>
        {coordinator && <span className="group-coordinator-label">{en ? 'Coordinator' : '协调人'}</span>}
      </div>
      <div className={compact ? 'ml-[26px] flex min-w-0 items-center' : 'flex min-w-0 items-center justify-end'}>
        {trigger}
        {(model || effort) && <button type="button" disabled={disabled} title={reset} aria-label={reset}
          className="tc-icon-btn shrink-0" onClick={() => onChange('', '')}><RotateCcw size={14} /></button>}
      </div>
    </div>
    {researchPermission && blocksPermissionMode(researchPermission, member.permissionSupport) &&
      <p className="ml-[26px] text-secondary text-[var(--tc-warning-text)]">{researchPermission === 'plan'
        ? (en ? 'Read-only unavailable. Change permissions in the chat.' : '不支持只读，可在输入框切换权限')
        : (en ? 'Cannot enforce the selected permissions' : '不支持当前权限，无法参与研究')}</p>}
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
    {popup}
  </div>;
}
