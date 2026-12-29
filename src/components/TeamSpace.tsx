import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, UsersRound, X } from 'lucide-react';
import {
  managesProject, managesRole, managesSpace, mayLead, mayWork, SPACE_ROLES,
  type SpaceAction, type TeamSpaceResponse, type TeamSpaceView,
} from '../../shared/team-space';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';

const muted = 'text-secondary text-[var(--td-text-color-secondary)]';
const row = 'flex flex-wrap items-center gap-2';
const panel = 'tc-card space-y-2 p-3';
type Field = { key: string; label: string; limit?: number; choices?: { label: string; value: string }[] };
type Form = { action: SpaceAction; title: string; fields: Field[]; values: Record<string, string>; version?: number };
type Props = { endpoint: string; member?: boolean; invite?: string; forget?: () => void };

export function TeamSpace({ sessionId }: { sessionId: string }) {
  const { locale } = useTranslation();
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const title = locale === 'en' ? 'Team space' : '团队空间';
  // The collaboration panel is a native modal. Its child must join the same top layer.
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    const trigger = document.activeElement;
    node.showModal();
    return () => {
      node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open]);
  return <>
    <button type="button" className="group-setting-row" aria-label={title} aria-haspopup="dialog" data-team-space-open onClick={() => setOpen(true)}>
      <UsersRound size={15} aria-hidden="true" />
      <span><span>{title}</span><span className="clab-setting-row__hint block">{locale === 'en' ? 'Share projects and review submissions' : '邀请他人一起管理项目、分配任务和验收成果'}</span></span>
      <ChevronRight size={14} aria-hidden="true" />
    </button>
    {open && createPortal(<dialog ref={dialog} data-team-space aria-labelledby={titleId}
      className="clab-settings-dialog m-auto max-h-[calc(100dvh-24px)] max-w-none overflow-hidden"
      style={{ width: 'min(740px, calc(100% - 24px))' }}
      onClose={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); setOpen(false); }}>
      <div className="flex h-[min(620px,calc(100dvh-26px))] min-h-0 flex-col">
        <header className="clab-settings-dialog__header">
          <div className="clab-settings-dialog__icon"><UsersRound size={16} /></div>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-title font-semibold">{title}</h2>
            <p className="clab-setting-row__hint">{locale === 'en' ? 'Share projects, tasks and submissions. Chat and computer access remain private.'
              : '共享项目、任务与交付物。群聊内容和主机权限不会共享。'}</p>
          </div>
          <button type="button" className="tc-icon-btn size-8" aria-label={locale === 'en' ? 'Close team space' : '关闭团队空间'} title={locale === 'en' ? 'Close team space' : '关闭团队空间'}
            onClick={() => setOpen(false)}><X size={16} /></button>
        </header>
        <SpaceBoard key={sessionId} endpoint={'/api/team-spaces/' + encodeURIComponent(sessionId)} />
      </div>
    </dialog>, document.body)}
  </>;
}

export function SpaceBoard({ endpoint, member, invite, forget }: Props) {
  const { locale } = useTranslation();
  const en = locale === 'en';
  const tr = (zh: string, english: string) => en ? english : zh;
  const names = {
    owner: tr('所有者', 'Owner'), admin: tr('管理员', 'Admin'), lead: tr('项目负责人', 'Project lead'),
    member: tr('普通成员', 'Member'), guest: tr('访客', 'Guest'),
  };
  const actions: Record<SpaceAction, string> = {
    create: tr('创建空间', 'Create space'), invite: tr('邀请成员', 'Invite'), reinvite: tr('重发邀请', 'Reissue invitation'),
    join: tr('加入团队空间', 'Join team space'), role: tr('更改角色', 'Change role'), revoke: tr('撤销访问', 'Revoke access'),
    leave: tr('退出登录', 'Sign out'), project: tr('新建项目', 'New project'), lead: tr('更换负责人', 'Change lead'),
    task: tr('创建任务', 'New task'), assign: tr('改派', 'Reassign'), start: tr('开始处理', 'Start'),
    submit: tr('提交交付物', 'Submit work'), accept: tr('验收通过', 'Accept'), return: tr('退回修改', 'Request changes'),
  };
  const status = {
    todo: tr('待处理', 'To do'), working: tr('处理中', 'In progress'), submitted: tr('待验收', 'In review'),
    changes: tr('需修改', 'Changes requested'), accepted: tr('已验收', 'Accepted'),
  };
  const [view, setView] = useState<TeamSpaceView | null>();
  const [tab, setTab] = useState<'projects' | 'members' | 'audit'>('projects');
  const [join, setJoin] = useState(!!invite);
  const [ended, setEnded] = useState(false);
  const [link, setLink] = useState('');
  const [copied, setCopied] = useState(false);
  const [form, setForm] = useState<Form>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(0);
  const call = useRef<AbortController | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const command = useCallback(async (body?: Record<string, unknown>) => {
    if (!body && call.current) return;
    call.current?.abort();
    const controller = new AbortController();
    call.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 12000);
    let code = 0;
    if (body) setSaving(true);
    const method = body ? 'POST' : 'GET';
    const opts: RequestInit = {
      cache: 'no-store', redirect: 'error', signal: controller.signal,
      ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
    };
    try {
      // The member page uses its own path-scoped cookie. Never attach the host API token.
      const url = endpoint + (body?.action === 'join' ? '/join' : body?.action === 'leave' ? '/leave' : '');
      const response = await (member ? fetch(url, {
        ...opts, method, mode: 'same-origin', credentials: 'same-origin', referrerPolicy: 'origin',
      }) : body ? api.post(url, opts) : api.get(url, opts));
      if (!response.ok) { code = response.status; throw new Error(); }
      const data: TeamSpaceResponse = await response.json();
      if (call.current !== controller) return;
      setView(data.view);
      if (member && !data.view) setEnded(true);
      if (body) {
        setForm(undefined);
        setJoin(false);
        forget?.();
        setLink(data.inviteUrl ?? '');
        setCopied(false);
      }
      if (data.view && !data.view.canInvite) setLink('');
      setFailure(current => body || current >= 500 ? 0 : current);
    } catch {
      if (call.current !== controller) return;
      setFailure(code || 500);
      if (member && ([401, 404, 410].includes(code) || (code === 403 && !body))) {
        setEnded(true);
        forget?.();
      }
      if (member && (!body || code === 401 || code === 410 || code === 404)) {
        setView(undefined);
        setLink('');
        setForm(undefined);
      }
    } finally {
      clearTimeout(timer);
      if (call.current === controller) { call.current = null; setSaving(false); }
    }
  }, [endpoint, member, forget]);
  useEffect(() => {
    if (join || ended) return;
    void command();
    const timer = window.setInterval(() => { if (!document.hidden) void command(); }, 6000);
    const resume = () => { if (!document.hidden) void command(); };
    const hide = () => {
      if (!member) return;
      call.current?.abort();
      call.current = null;
      setView(undefined);
      setLink('');
      setSaving(false);
      setForm(undefined);
      setFailure(500);
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('offline', hide);
    window.addEventListener('online', resume);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('offline', hide);
      window.removeEventListener('online', resume);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', resume);
      window.clearInterval(timer);
    };
  }, [command, join, ended, member]);
  useEffect(() => () => { call.current?.abort(); call.current = null; }, []);
  const me = view?.people.find(p => p.id === view.me);
  const manager = me && managesSpace(me);
  const who = (id: string) => view?.people.find(p => p.id === id)?.name ?? tr('已移除成员', 'Former member');
  const roleField = (): Field => ({
    key: 'role', label: tr('角色', 'Role'), choices: SPACE_ROLES.filter(r => me && managesRole(me, r))
      .reverse().map(value => ({ label: names[value], value })),
  });
  const human = (lead: boolean): Field => ({
    key: lead ? 'lead' : 'assignee', label: lead ? names.lead : tr('执行人', 'Assignee'),
    choices: view?.people.filter(lead ? mayLead : mayWork).map(p => ({ label: p.name, value: p.id })),
  });
  const text = (key: string, label: string, limit = 100): Field => ({ key, label, limit });
  const name = text('name', tr('姓名', 'Name'), 32);
  function action(action: SpaceAction, target = '', values: Record<string, string> = {}, ...fields: Field[]) {
    const destructive = action === 'revoke' || action === 'return';
    return <CompactButton variant="outline" theme={destructive ? 'danger' : 'default'}
      data-space-action={action} disabled={saving || !!form} onClick={() => {
        const defaults = Object.fromEntries(fields.filter(f => f.choices).map(f => [f.key, f.choices?.[0]?.value ?? '']));
        setForm({ action, fields, title: target, values: { ...defaults, ...values }, version: view?.version });
        setFailure(0);
        host.current?.scrollIntoView({ block: 'start' });
      }}>{actions[action]}</CompactButton>;
  }
  const warning = tr('仅共享手动填写的空间内容。请勿填写凭据或敏感信息。', 'Only space entries are shared. Keep credentials and sensitive data out.');
  const refresh = <CompactButton variant="text" disabled={saving} onClick={() => void command()}>{tr('刷新', 'Refresh')}</CompactButton>;
  const close = tr('关闭', 'Close');
  const error = failure ? <p role="alert" className="text-body text-[var(--td-error-color)]">
    {failure === 409 ? tr('数据已变化、名称重复或容量已满，请刷新并重新操作。', 'Data changed, name taken or space full. Refresh and try again.')
      : failure === 403 ? tr('权限不足，提交人不能自行验收。', 'Permission denied. Authors cannot approve their own work.')
      : failure === 400 ? tr('请检查输入，并移除凭据。', 'Check your input and remove any credentials.')
      : tr('暂时无法访问，请重试。', 'Unable to connect. Please try again.')}
  </p> : null;

  if (ended) return <p role="status" className="p-8 text-body-lg">{tr('团队空间访问已结束。如需继续，请联系管理员重新邀请。', 'Access ended. Ask an admin for a new invitation.')}</p>;
  if (join) return <div className="mx-auto mt-[16vh] max-w-sm space-y-4 p-6">
    <h1 className="text-title-lg font-semibold">Clab {tr('团队空间', 'Team space')}</h1>
    <p className={muted}>{tr('请核对邀请来源。加入后使用邀请人分配的姓名与角色。链接仅可领取一次，此浏览器可访问 24 小时。',
      'Verify the sender. You will use the name and role assigned by the inviter. The link works once and grants this browser 24 hours of access.')}</p>
    {error}
    <button className="tc-btn-brand" data-space-join disabled={saving} onClick={() => void command({ action: 'join', invite })}>{actions.join}</button>
  </div>;

  return <div className="min-h-0 flex-1 overflow-y-auto p-4 text-body [overflow-wrap:anywhere]">
    <div ref={host} className="space-y-3">
      <div className={row}>
        <div className="mr-auto min-w-0">
          <h2 className="text-title-lg font-semibold">{view?.title ?? tr('共享项目与任务', 'Shared projects and tasks')}</h2>
          {me && <p className={muted}>{me.name} / {names[me.role]}</p>}
        </div>
        {refresh}
        {member && me && action('leave')}
      </div>
      {error}
      {view === null && !member && !form && <div className="space-y-3">
        <p className={muted}>{warning}</p>
        {action('create', '', {}, text('title', tr('空间名称', 'Space name')), name)}
      </div>}
      {view === undefined && !failure && <p className={muted}>{tr('正在读取…', 'Loading…')}</p>}
      {link && <div className={panel}>
        <p>{tr('请私下核对收件人并分享链接。24 小时内有效，仅显示这一次。', 'Verify the recipient privately. This single-use link is shown once and expires in 24 hours.')}</p>
        <input className="tc-input w-full p-2" data-team-invite aria-label={tr('邀请链接', 'Invitation link')} readOnly
          value={link} onFocus={e => e.target.select()} />
        <div className={row}>
          <CompactButton onClick={() => navigator.clipboard?.writeText(link).then(() => setCopied(true)).catch(() => setCopied(false))}>
            {copied ? tr('已复制', 'Copied') : tr('复制链接', 'Copy link')}
          </CompactButton>
          <CompactButton variant="text" onClick={() => setLink('')}>{close}</CompactButton>
        </div>
      </div>}
      {form && <form className={panel} onSubmit={e => {
        e.preventDefault();
        if (!saving) void command({ ...form.values, action: form.action, version: form.version });
      }}>
        <strong>{actions[form.action]} {form.title}</strong>
        <p className={muted}>{form.action === 'reinvite' ? tr('原链接和已登录的浏览器会立即失效。', 'This replaces the previous link and browser access.')
          : form.action === 'revoke' ? tr('该成员将立即失去访问权，历史记录保留。', 'Access will end immediately. History is retained.')
          : form.action === 'leave' ? tr('下次访问需重新邀请。', 'A new invitation is required to return.')
          : form.action === 'role' ? tr('角色变更立即影响该成员已登录的浏览器。', 'The role change applies immediately to the signed-in browser.')
          : form.action === 'task' ? tr('交付人不能自行验收，需要另一个管理员、所有者或本项目负责人。', 'Another admin, the owner or this project’s lead must review submissions.') : warning}</p>
        {form.fields.map(f => {
          const value = form.values[f.key] ?? '';
          const onChange = (next: string) => setForm({ ...form, values: { ...form.values, [f.key]: next } });
          const props = { value, maxLength: f.limit, required: true, className: 'tc-input w-full min-w-0 p-2', name: f.key, 'aria-label': f.label };
          return <div key={f.key} className="space-y-1">
            <div className={muted}>{f.label}</div>
            {f.choices ? <EnumSelect label={f.label} value={value} options={f.choices} onChange={onChange} /> :
              f.limit! > 100 ? <textarea {...props} rows={4} onChange={e => onChange(e.target.value)} /> :
                <input {...props} onChange={e => onChange(e.target.value)} />}
          </div>;
        })}
        <div className={row}>
          <button data-space-confirm className="tc-btn-brand" type="submit" disabled={saving || form.fields.some(f => !form.values[f.key]?.trim())}>
            {tr('确认', 'Confirm')}
          </button>
          <button type="button" className="tc-btn-secondary" disabled={saving} onClick={() => { setForm(undefined); setFailure(0); }}>
            {tr('取消', 'Cancel')}
          </button>
        </div>
      </form>}
      {view && me && <>
        <nav className={row}>
          {(['projects', 'members', 'audit'] as const).map(key => (key !== 'audit' || manager) &&
            <CompactButton key={key} data-space-tab={key} aria-pressed={tab === key} variant={tab === key ? 'base' : 'outline'}
              theme={tab === key ? 'primary' : 'default'} onClick={() => setTab(key)}>
              {key === 'projects' ? tr('项目', 'Projects') : key === 'members' ? tr('成员', 'Members') : tr('审计记录', 'Audit log')}
            </CompactButton>)}
        </nav>
        {tab === 'members' && <>
          <p className={muted}>{tr('管理员管理成员与项目。项目负责人分配任务和验收，普通成员处理本人任务。访客仅查看项目、任务和已验收成果。',
            'Admins manage members and projects. Leads assign and review their projects. Members work on assigned tasks. Guests view projects, tasks and accepted work.')}</p>
          {manager && (view.canInvite ? action('invite', '', {}, name, roleField()) :
            <p className={muted}>{tr('邀请需要已有的远程访问地址。此处不会开启远程访问。', 'Invitations need an existing direct access address. This page does not enable remote access.')}</p>)}
          {view.people.map(p => <div className={row + ' border-t border-[var(--tc-edge)] py-2'} key={p.id}>
            <div className="mr-auto">
              <strong>{p.name}</strong>
              <p className={muted}>{names[p.role]} {p.revoked ? tr('已撤销', 'Revoked') :
                p.access === 'invited' ? tr('待加入', 'Invited') : p.access === 'inactive' ? tr('需重新邀请', 'Reinvite required') :
                  p.access === 'connected' ? tr('已授权', 'Authorized') : ''}</p>
            </div>
            {!p.revoked && managesRole(me, p.role) && <>
              {p.joined && action('role', p.name, { person: p.id, role: p.role }, roleField())}
              {view.canInvite && action('reinvite', p.name, { person: p.id })}
              {action('revoke', p.name, { person: p.id })}
            </>}
          </div>)}
        </>}
        {tab === 'audit' && manager && <>
          <p className={muted}>{tr('最近 100 项操作', 'Most recent 100 actions')}</p>
          {view.audit.map((entry, i) => <div key={i} className="border-t border-[var(--tc-edge)] py-2">
            <p>{who(entry.actor)} / {actions[entry.action]} / {
              view.tasks.find(t => t.id === entry.target)?.title ?? view.projects.find(p => p.id === entry.target)?.title ?? who(entry.target)
            } {entry.role && names[entry.role]} {entry.assignee && who(entry.assignee)}</p>
            <time className={muted}>{new Date(entry.at).toLocaleString()}</time>
          </div>)}
        </>}
        {tab === 'projects' && <>
          {manager && action('project', '', {}, text('title', tr('项目名称', 'Project name')), human(true))}
          {!view.projects.length && <p className={muted}>{tr('空间内还没有项目。', 'No projects in this space yet.')}</p>}
          {view.projects.map(project => {
            const manage = managesProject(me, project);
            const tasks = view.tasks.filter(t => t.project === project.id);
            return <section key={project.id} className={panel}>
              <div className={row}>
                <div className="mr-auto">
                  <h3 className="text-title font-semibold">{project.title}</h3>
                  <p className={muted}>{names.lead} / {who(project.lead)} / {tr('已验收', 'Accepted')} {tasks.filter(t => t.status === 'accepted').length}/{tasks.length}</p>
                </div>
                {manager && action('lead', project.title, { project: project.id }, human(true))}
                {manage && action('task', project.title, { project: project.id }, text('title', tr('任务名称', 'Task title')),
                  text('acceptance', tr('验收标准', 'Acceptance criteria'), 700), human(false))}
              </div>
              {tasks.map(task => {
                const active = task.status !== 'submitted' && task.status !== 'accepted';
                const own = mayWork(me) && task.assignee === me.id;
                const work = view.deliveries.filter(d => d.task === task.id);
                return <article className="space-y-2 border-t border-[var(--tc-edge-strong)] pt-3" key={task.id}>
                  <div className={row}><strong className="mr-auto">{task.title}</strong>
                    <span className={muted}>{who(task.assignee)} / {status[task.status]}</span>
                  </div>
                  <p className="whitespace-pre-wrap">{task.acceptance}</p>
                  {work.map(delivery => <div key={delivery.id} className="space-y-1 rounded-lg bg-[var(--tc-surface-content)] p-3">
                    <p className={muted}>{tr('交付物', 'Submission')} / {who(delivery.author)} / {new Date(delivery.at).toLocaleString()}</p>
                    <p className="whitespace-pre-wrap">{delivery.text}</p>
                    {delivery.review ? <p className="whitespace-pre-wrap">
                      {delivery.review.accepted ? actions.accept : actions.return} / {who(delivery.review.reviewer)} / {delivery.review.note}
                    </p> : manage && delivery.author !== me.id ?
                      <div className={row}>{(['accept', 'return'] as const).map(choice => <span key={choice}>
                        {action(choice, task.title, { task: task.id, delivery: delivery.id }, text('note', tr('验收意见', 'Review note'), 700))}
                      </span>)}</div> :
                      <p className={muted}>{tr('等待其他有权限的成员验收。', 'Waiting for a different authorized reviewer.')}</p>}
                  </div>)}
                  {active && <div className={row}>
                    {manage && action('assign', task.title, { task: task.id }, human(false))}
                    {own && task.status !== 'working' && action('start', task.title, { task: task.id })}
                    {own && action('submit', task.title, { task: task.id }, text('text', tr('交付内容', 'Submission text'), 4000))}
                  </div>}
                </article>;
              })}
            </section>;
          })}
        </>}
      </>}
    </div>
  </div>;
}
