import { useEffect, useRef, useState } from 'react';
import { RotateCw } from 'lucide-react';
import type { AssistantTeamChoice, AssistantTeamPreview } from '../../shared/assistant-team';
import { PERMISSION_MODE_LABEL } from '../../shared/scenarios';
import { api } from '../api';
import { useGroupChat } from '../hooks/useGroupChat';
import { useTranslation } from '../i18n';
import type { Message } from '../types';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';

const path = '/api/group-chat/assistant';
const permissions = { plan: 'Read only', default: 'Default', acceptEdits: 'Auto edit', bypassPermissions: 'Full access' };
export type TeamMessageUpdate = (session: string, message: Message, beforeId?: string) => void;

export function AssistantTeamLaunch({ onOpenSession, onMessage }: {
  onOpenSession: (id: string) => void;
  onMessage: TeamMessageUpdate;
}) {
  const en = useTranslation().locale === 'en';
  const [open, setOpen] = useState(false);
  const [choices, setChoices] = useState<AssistantTeamChoice[]>();
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState<AssistantTeamPreview>();
  const [message, setMessage] = useState('');
  const [allowTests, setAllowTests] = useState(false);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const [starting, setStarting] = useState(false);
  const submitting = useRef(false);
  const group = useGroupChat({
    currentSessionId: preview?.id || null, agentIds: preview?.members.map(m => m.id) ?? [],
    orchestration: preview?.orchestration ?? 'dispatch', permissionMode: preview?.permission,
    upsertMessage: (row, before) => { if (preview) onMessage(preview.id, row, before); },
  });
  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    const request = async () => {
      const res = await api.get(path + (selected ? '?sessionId=' + encodeURIComponent(selected) : ''),
        { signal: ac.signal, cache: 'no-store' });
      const value = await res.json();
      if (ac.signal.aborted) return;
      if (!res.ok) throw Error(value.error || 'HTTP ' + res.status);
      if (selected) setPreview(value);
      else {
        setChoices(value);
        if (value.length) setSelected(value[0].id);
      }
    };
    void request().catch(err => { if (!ac.signal.aborted) setError(err.message); });
    return () => ac.abort();
  }, [open, revision, selected]);
  const select = (id: string) => {
    setError('');
    setAllowTests(false);
    setPreview(undefined);
    setSelected(id);
    refresh(v => v + 1);
  };
  const close = () => {
    if (submitting.current) return;
    setOpen(false);
    setMessage('');
    setChoices(undefined);
    select('');
  };
  const ready = preview && !preview.blocked && !group.isLoading && !starting && message.trim() &&
    (!preview.tests || allowTests);
  const launch = async () => {
    if (!ready || !preview || submitting.current) return;
    submitting.current = true;
    setStarting(true);
    setError('');
    let accepted = false;
    try {
      await group.sendGroupMessage(message.trim(), {
        assistantTeam: { revision: preview.revision, allowTests },
        onAccepted: () => {
          accepted = true;
          submitting.current = false;
          close();
          onOpenSession(preview.id);
        },
      });
      if (!accepted) setError(en ? 'Check group activity before retrying.' : '请先查看群内进度，再决定是否重试。');
    } catch (err) { setError((err as Error).message); }
    finally {
      submitting.current = false;
      setStarting(false);
    }
  };
  const label = en ? 'Start teamwork' : '发起协作';
  const reload = en ? 'Check again' : '重新检查';
  return <>
    <CompactButton variant="text" onClick={() => setOpen(true)}>{label}</CompactButton>
    {open && <FeatureDialog title={label} width={600} height={590} anchor="data-assistant-team" onClose={close}
      subtitle={en ? 'Only the new request is sent to this group.' : '仅向所选群聊发送下方任务，不转发助理私聊。'}
      actions={<button type="button" className="tc-icon-btn size-8" disabled={starting} aria-label={reload}
        title={reload} onClick={() => select(selected)}><RotateCw size={16} /></button>}>
      <div className="clab-feature-body flex-1 space-y-3 text-body">
        {choices?.length === 0 ? <p>{en ? 'Create a group with at least two members first.' : '请先新建一个至少有两名成员的普通群聊。'}</p>
          : choices && <>
            <EnumSelect label={en ? 'Group' : '协作群聊'} value={selected} onChange={select} disabled={starting}
              size="field" options={choices.map(item => ({ value: item.id, label: item.title }))} />
            <label className="block">{en ? 'Task and acceptance criteria' : '任务与验收要求'}
              <textarea className="tc-input mt-1 block w-full resize-none p-2" rows={4} maxLength={12000}
                placeholder={en ? 'Describe the expected result and how to check it.' : '说明要完成什么、如何检查结果。'}
                value={message} disabled={starting} onChange={e => setMessage(e.target.value)} />
            </label>
          </>}
        {!preview && choices?.length !== 0 && !error && <p role="status">{en ? 'Checking…' : '正在检查…'}</p>}
        {preview && <div className="space-y-2 break-words text-secondary">
          <p>{preview.coordinator}{en ? ' coordinates' : ' 协调'}{preview.review ? (en ? ' with independent review' : '，独立验收') : ''}
            {preview.template && ' / ' + preview.template}<br />
            {preview.members.map(m => m.name + (m.warning ? ' (' + m.warning + ')' : '')).join(en ? ', ' : '、')}</p>
          <p>{en ? 'Budget' : '本轮预算'}　{preview.calls}{en ? ' calls, ' : ' 次调用，'}
            {preview.concurrency}{en ? ' in parallel' : ' 路并发'}
            {preview.limits.tokens && ' / ' + preview.limits.tokens.toLocaleString() + ' tokens'}
            {preview.limits.usd ? ' / $' + preview.limits.usd : en ? ' / No cost cap' : ' / 未设金额上限'}
            {preview.forecast.usd !== null && <><br />{en ? 'Median cost per round ' : '历史单轮费用中位数 '}${preview.forecast.usd.toFixed(4)}</>}
          </p>
          <p>{en ? 'Access' : '本轮权限'}　{(en ? permissions : PERMISSION_MODE_LABEL)[preview.permission]}
            {preview.permission === 'default' && (en ? ' / Confirm tool requests in the group' : '，请在群内确认工具授权')}
            {preview.permission === 'bypassPermissions' && (en ? ' / Tools can run without confirmation' : '，工具可直接执行，无需逐项确认')}
            {preview.cwd && <><br /><span className="break-all">{preview.cwd}</span></>}</p>
          {preview.head && <p>{en ? 'Independent worktrees from ' : '从同一提交创建独立工作树 '}{preview.head.slice(0, 10)}
            {en ? '. Overlapping edits block delivery. Review changes before merging.' : '。同一文件重复改动会阻止交付，改动保留供审查。'}</p>}
          {!!preview.tests && <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" disabled={starting} checked={allowTests} onChange={e => setAllowTests(e.target.checked)} />
            {en ? 'I trust this project. Run node --test on the combined snapshot (' + preview.tests + ' original test files).'
              : '我信任此项目，同意在合并快照运行 node --test，检查原有 ' + preview.tests + ' 个测试文件。'}
          </label>}
          {preview.head && !preview.tests && <p>{en ? 'No existing Node tests. Manual acceptance required.' : '未发现原有 Node 测试，交付后需人工验收。'}</p>}
        </div>}
        {(preview?.blocked || error) && <p role="alert" className="break-words text-secondary text-[var(--td-error-color)]">{error || preview?.blocked}</p>}
      </div>
      <div className="clab-feature-footer">
        {selected && <button type="button" className="tc-btn-secondary mr-auto" disabled={starting}
          onClick={() => { close(); onOpenSession(selected); }}>{en ? 'Open group' : '打开群聊'}</button>}
        <button type="button" className="tc-btn-secondary" disabled={starting} onClick={close}>{en ? 'Cancel' : '取消'}</button>
        <button type="button" className="tc-btn-brand" disabled={!ready} onClick={() => void launch()}>
          {starting ? (en ? 'Starting…' : '启动中…') : (en ? 'Send and start' : '发送并开始分工')}
        </button>
      </div>
    </FeatureDialog>}
  </>;
}
