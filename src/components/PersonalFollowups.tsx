import { useCallback, useEffect, useRef, useState } from 'react';
import { REMINDER_EXAMPLE_ZH, type PersonalAction, type PersonalItem, type PersonalKind, type PersonalRepeat, type PersonalSnapshot } from '../../shared/personal-agent';
import { api } from '../api';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { useTranslation } from '../i18n';

const path = '/api/assistant/personal';
type Choice = { label: string; value: string; hint: string };
const inputTime = (time: number) => new Date(time - new Date(time).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export function PersonalFollowups({ controller, onOpen, onChange }: { controller: string; onOpen: (id: string) => void; onChange: () => Promise<void> }) {
  const en = useTranslation().locale === 'en';
  const [snapshot, setSnapshot] = useState<PersonalSnapshot>();
  const [choices, setChoices] = useState<Choice[]>([]);
  const [editing, edit] = useState<PersonalItem | 'new'>();
  const [kind, setKind] = useState<PersonalKind>('reminder');
  const [repeat, setRepeat] = useState<PersonalRepeat>('once');
  const [target, setTarget] = useState('');
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const pending = useRef<AbortController>();
  const refresh = useCallback(async (withChoices = false) => {
    pending.current?.abort();
    const req = pending.current = new AbortController();
    try {
      const res = await api.get(path + '?controller=' + encodeURIComponent(controller) + (withChoices ? '&choices=1' : ''), { signal: req.signal, cache: 'no-store' });
      if (!res.ok) throw new Error();
      const result = await res.json();
      if (req.signal.aborted) return;
      if (result.choices) setChoices(result.choices);
      setSnapshot(result);
    } catch {
      if (!req.signal.aborted) setError(en ? 'Unable to refresh follow-ups.' : '无法刷新跟进事项。');
    }
  }, [en, controller]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    return () => { pending.current?.abort(); window.clearInterval(timer); };
  }, [refresh]);
  const send = async (action: PersonalAction) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const res = await api.post(path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...action, controller }) });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error);
      edit(undefined);
      setStatus(en ? 'Saved' : result.message);
    } catch (e) { setError((e as Error).message); }
    finally { await Promise.all([refresh(), onChange()]); setBusy(false); }
  };
  const kinds = en ? { reminder: 'Reminder', todo: 'To-do', watch: 'Watch a chat' } :
    { reminder: '提醒', todo: '个人待办', watch: '跟进会话' };
  const periods = en ? { once: 'Once', daily: 'Daily', weekdays: 'Weekdays', weekly: 'Weekly' } :
    { once: '仅一次', daily: '每天', weekdays: '工作日', weekly: '每周' };
  const states = en ? { waiting: 'Pending', working: 'In progress', approval: 'Approval needed', question: 'Awaiting answer',
    suspended: 'Task paused', overdue: 'Due', ready: 'Replied', blocked: 'Blocked', done: 'Ended' } :
    { waiting: '待跟进', working: '执行中', approval: '待审批', question: '待答复', suspended: '原任务已暂停',
      overdue: '已到期', ready: '已回复', blocked: '遇到阻碍', done: '已结束' };
  const options = <T extends string>(dict: Record<T, string>) => (Object.keys(dict) as T[]).map(value => ({ value, label: dict[value] }));
  const begin = (value: PersonalItem | 'new') => {
    edit(value);
    setError('');
    setStatus('');
    setTitle('');
    setRepeat('once');
    setKind(value === 'new' ? 'reminder' : value.kind);
    setDue(value !== 'new' && value.due ? inputTime(value.due) : '');
    setTarget('');
    if (value === 'new') void refresh(true);
  };
  const row = (item: PersonalItem) => {
    const { id, version } = item;
    const done = item.state === 'done';
    const disabled = busy || !!editing;
    return <div key={id} data-personal-item={id} className="flex flex-wrap items-center gap-2 border-b border-[var(--tc-edge)] py-3">
      <div className="min-w-0 flex-[1_1_210px]">
        <div className="break-words text-body font-medium">{item.title}</div>
        <div className="mt-1 flex flex-wrap gap-x-2 text-caption text-[var(--td-text-color-secondary)]">
          <span>#{id}</span><span>{kinds[item.kind]}</span>
          <span>{item.paused ? (en ? 'Paused' : '暂停跟进中') : states[item.state]}</span>
          {item.repeat !== 'once' && <span>{periods[item.repeat]}</span>}
          {item.due && <time>{new Date(item.due).toLocaleString(en ? 'en' : 'zh-CN', { dateStyle: 'short', timeStyle: 'short' })}</time>}
        </div>
        {item.summary && <p className="mt-1 whitespace-pre-wrap break-words text-caption">{item.summary}</p>}
      </div>
      {item.target && <CompactButton variant="outline" onClick={() => onOpen(item.target!)}>{en ? 'Open chat' : '原会话'}</CompactButton>}
      {!done && <>
        {item.kind === 'todo' && <CompactButton variant="outline" disabled={disabled} onClick={() => void send({ action: 'done', id, version })}>{en ? 'Done' : '完成'}</CompactButton>}
        <CompactButton variant="outline" disabled={disabled} onClick={() => begin(item)}>{en ? 'Reschedule' : item.due ? '改期' : '设置提醒'}</CompactButton>
        <CompactButton variant="outline" disabled={disabled} onClick={() => void send({ action: item.paused ? 'resume' : 'pause', id, version })}>
          {item.paused ? (en ? 'Resume' : '恢复跟进') : (en ? 'Pause' : '暂停跟进')}
        </CompactButton>
        <CompactButton variant="outline" disabled={disabled} onClick={() => void send({ action: 'cancel', id, version })}>
          {en ? 'Cancel follow-up' : '取消跟进'}</CompactButton>
      </>}
    </div>;
  };
  return <section data-personal-followups className="min-w-0 pb-3">
    <div className="flex items-center justify-between gap-2 py-2">
      <h3 className="text-body font-medium">{en ? 'My follow-ups' : '我的跟进'}</h3>
      {!editing && <CompactButton variant="outline" disabled={busy} onClick={() => begin('new')}>{en ? 'New follow-up' : '新增跟进'}</CompactButton>}
    </div>
    {editing && <form className="flex min-w-0 flex-wrap items-center gap-2 pb-3" onSubmit={e => {
      e.preventDefault();
      const time = due ? new Date(due).getTime() : undefined;
      void send(editing === 'new' ? { action: 'add', kind, target: kind === 'watch' ? target : undefined,
        title: title.trim(), due: time, repeat: kind === 'reminder' ? repeat : 'once' } :
        { action: 'move', id: editing.id, version: editing.version, due: time });
    }}>
      {editing === 'new' ? <>
        <EnumSelect size="compact" label={en ? 'Kind' : '跟进方式'} value={kind} options={options(kinds)}
          onChange={value => { setKind(value); setDue(''); }} />
        {kind === 'watch' ? <div className="min-w-0 max-w-full flex-[1_1_210px]">
          <EnumSelect size="field" label={en ? 'Chat' : '选择会话'} value={target} showHints
            options={[{ value: '', label: en ? 'Select a chat' : '选择单聊', disabled: true }, ...choices]} onChange={setTarget} />
        </div> : <input className="tc-input h-8 min-w-0 flex-[1_1_200px] px-2" maxLength={300} required value={title}
          onChange={e => setTitle(e.target.value)} aria-label={en ? 'Subject' : '事项内容'} placeholder={en ? 'What should I remember?' : '要跟进什么事？'} />}
        {kind === 'reminder' && <EnumSelect size="compact" label={en ? 'Repeat' : '重复方式'} value={repeat} options={options(periods)} onChange={setRepeat} />}
      </> : <span className="w-full break-words text-body">{editing.title}</span>}
      <label className="flex min-w-0 flex-wrap items-center gap-2 text-caption">
        {en ? 'Remind me' : '提醒时间'}{editing === 'new' && kind !== 'reminder' && (en ? ' (optional)' : '（可选）')}
        <input className="tc-input h-8 min-w-0 max-w-full px-2" type="datetime-local"
          required={kind === 'reminder' || editing !== 'new'} value={due} onChange={e => setDue(e.target.value)} />
      </label>
      <CompactButton variant="outline" disabled={busy} onClick={() => edit(undefined)}>{en ? 'Cancel' : '取消'}</CompactButton>
      <CompactButton type="submit" theme="primary" disabled={busy || (editing === 'new' && !(kind === 'watch' ? target : title.trim()))}>
        {en ? 'Save' : '保存'}</CompactButton>
      <p className="tc-hint w-full">{kind === 'watch' ? (en ? 'Watch the current turn, or the next one if idle. ' : '跟进当前一轮，空闲时跟进下一轮。') : ''}
        {en ? 'Uses local time. Missed reminders appear when Clab restarts.' : '使用本机时间，Clab 重新运行后补提醒。'}</p>
    </form>}
    {error && <p role="alert" className="break-words text-caption text-[var(--td-error-color)]">{error}</p>}
    {status && <p role="status" className="break-words text-caption">{status}</p>}
    {snapshot && !snapshot.items.length && !editing && <p className="tc-hint">
      {en ? 'Add a reminder, to-do or chat to watch.' : `也可以直接对我说「${REMINDER_EXAMPLE_ZH}」或「帮我盯着《会话名》」。`}</p>}
    {snapshot?.items.map(row)}
    {!!snapshot?.recent.length && <details className="pt-2"><summary className="cursor-pointer text-secondary">
      {en ? 'Recent results' : '最近的结果'}</summary>{snapshot.recent.map(row)}</details>}
  </section>;
}
