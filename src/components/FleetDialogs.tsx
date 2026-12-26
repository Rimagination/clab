import { useEffect, useMemo, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import type { DispatchReceipt, FleetTargets } from '../../shared/fleet';
import { openWorkspace, fleetRequest, refreshFleet, useFleet, type FleetDialog } from '../fleet';
import { useOverflowY } from '../hooks/useOverflowY';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';
import { CompactButton } from './CompactButton';
import { FleetQueue } from './FleetQueue';
import { acknowledgeReceipt, FleetRecovery } from './FleetRecovery';
import { SessionTransfer } from './SessionTransfer';

export function FleetDialogs({ onLocal, onRefresh }: {
  onLocal: (id: string) => Promise<void>; onRefresh: () => unknown;
}) {
  const { hosts, dialog, showDialog } = useFleet();
  const { locale } = useTranslation();
  const machines = useMemo(() => [{ id: 'local', name: locale === 'en' ? 'This device' : '本机' },
    ...hosts.filter(h => h.data).map(({ id, name }) => ({ id, name }))], [hosts, locale]);
  if (!dialog) return null;
  function close() { showDialog(); }
  async function open(id: string, session: string) {
    if (id === 'local') await onLocal(session);
    else {
      const host = hosts.find(item => item.id === id);
      if (!host) throw new Error(locale === 'en' ? 'Workspace disconnected' : '工作区已断开');
      if (!await openWorkspace(host, { sessionId: session })) return;
    }
    close();
    refreshFleet();
  }
  if (dialog.kind === 'transfer') return <SessionTransfer key={dialog.hostId + ':' + dialog.sessionId} sourceHostId={dialog.hostId}
    sessionId={dialog.sessionId} hosts={machines} onOpen={open} onClose={() => { close(); refreshFleet(); void onRefresh(); }} />;
  return <DispatchDialog initial={dialog} machines={machines} onClose={close}
    onRefresh={onRefresh} onOpen={open} />;
}

function DispatchDialog({ initial, machines, onClose, onOpen, onRefresh }: {
  initial: Extract<FleetDialog, { kind: 'dispatch' }>;
  machines: Array<{ id: string; name: string }>;
  onClose: () => void; onOpen: (id: string, session: string) => Promise<void>; onRefresh: () => unknown;
}) {
  const { hosts } = useFleet();
  const { locale } = useTranslation();
  const en = locale === 'en';
  const [hostId, setHostId] = useState(initial.hostId ?? 'local');
  const [local, setLocal] = useState<FleetTargets>();
  const [agentId, setAgentId] = useState(initial.agentId ?? '');
  const [message, setMessage] = useState(initial.prompt ?? '');
  const [cwd, setCwd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<DispatchReceipt>();
  const [recovery, setRecovery] = useState(0);
  const [queue, setQueue] = useState(false);
  const intent = useRef<{ id: string; key: string }>();
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  const remote = hosts.find(h => h.id === hostId);
  const prior = useRef<{ id: string; data: FleetTargets }>();
  useEffect(() => {
    if (remote?.data) prior.current = { id: remote.id, data: remote.data };
  }, [remote]);
  const source = hostId === 'local' ? local : remote?.data ?? (prior.current?.id === hostId ? prior.current.data : undefined);
  const selected = source?.agents.find(a => a.id === agentId);
  const machine = machines.find(h => h.id === hostId);
  const machineLabel = en ? 'Run on' : '执行机器';
  const folder = en ? 'Working directory on that device' : '目标机器的工作目录';
  const disconnected = hostId !== 'local' && !machine;
  const locked = busy || !!receipt;
  useEffect(() => {
    const controller = new AbortController();
    fleetRequest<FleetTargets>('targets', undefined, controller.signal).then(setLocal)
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, []);
  async function send(enqueue = false) {
    if (locked || (enqueue ? !source?.dispatchPeer : !machine) || !selected || !cwd.trim() || !message.trim()) return;
    const task = { cwd: cwd.trim(), agentId, message: message.trim() };
    const key = JSON.stringify([hostId, task]);
    if (intent.current?.key !== key) intent.current = { id: uuid(), key };
    setBusy(true); setError('');
    try {
      const id = intent.current.id;
      if (enqueue) {
        await fleetRequest('queue', { ...task, action: 'add', id, hostId, peer: source?.dispatchPeer });
        intent.current = undefined;
        setMessage(''); setQueue(true);
        return;
      }
      const result = await fleetRequest<DispatchReceipt>('dispatch', { ...task, id, hostId });
      setReceipt(result);
      if (result.started) void acknowledgeReceipt('dispatch', id).catch(() => {});
      else setRecovery(value => value + 1);
      if (hostId === 'local') void onRefresh();
    } catch (error) { setError((error as Error).message); setRecovery(value => value + 1); }
    finally { setBusy(false); refreshFleet(); }
  }
  return <FeatureDialog title={queue ? en ? 'Dispatch queue' : '派发队列' : en ? 'Dispatch task' : '派发任务'}
    actions={<CompactButton variant="outline" disabled={busy} onClick={() => setQueue(!queue)}>
      {queue ? en ? 'Back' : '返回' : en ? 'Dispatch queue' : '派发队列'}</CompactButton>} width={560} height={570}
    anchor="data-fleet-dispatch" onClose={() => { if (!busy) onClose(); }}>
    <div ref={ref} data-fade={overflowing ? '1' : undefined} className="clab-feature-body tc-scroll-fade flex-1 text-body">
      {queue ? <FleetQueue onOpen={onOpen} /> : <div className="grid min-w-0 gap-4">
        <FleetRecovery kind="dispatch" hosts={machines} refresh={recovery} onOpen={onOpen} />
        <div className="grid min-w-0 gap-1">{machineLabel}
          <EnumSelect label={machineLabel} size="field" value={hostId} disabled={locked}
            options={[...machines.map(({ id, name }) => ({ value: id, label: name })),
              ...(disconnected ? [{ value: hostId, label: hostId + (en ? ' (offline)' : '（离线）'), disabled: true }] : [])]}
            onChange={id => { setHostId(id); setAgentId(''); setCwd(''); setError(''); }} />
          {machines.length === 1 && !disconnected && <p className="tc-hint">{en
            ? 'Connect an SSH workspace in Remote access to use another device.' : '要在其他机器上执行，请先在远程访问设置中连接 SSH 工作区。'}</p>}
        </div>
        <div className="grid min-w-0 gap-1">Agent
          <EnumSelect label="Agent" size="field" disabled={locked || !source?.agents.length}
            value={selected?.id ?? ''} onChange={setAgentId}
            options={[{ value: '', label: source && !source.agents.length ? en ? 'No available agents' : '暂无可用 Agent'
              : en ? 'Choose an agent' : '选择 Agent', disabled: true },
              ...(source?.agents ?? []).map(a => ({ value: a.id, label: a.name }))]} />
        </div>
        <div className="grid min-w-0 gap-1">{folder}
          {!!source?.directories.length && <EnumSelect label={en ? 'Recent directories' : '最近目录'}
            size="field" value={source.directories.includes(cwd) ? cwd : ''} disabled={locked}
            options={[{ value: '', label: en ? 'Enter a path' : '自行填写路径' },
              ...source.directories.map(dir => ({ value: dir, label: dir }))]} onChange={setCwd} />}
          <input className="tc-input h-8 w-full px-2" aria-label={folder} value={cwd} disabled={locked} maxLength={4096}
            placeholder={en ? 'Absolute path' : '绝对路径'} onChange={event => setCwd(event.target.value)} />
        </div>
        <label className="grid min-w-0 gap-1">{en ? 'Task' : '任务内容'}
          <textarea className="tc-input min-h-24 w-full p-2" maxLength={16000} value={message} disabled={locked}
            onChange={event => setMessage(event.target.value)} />
        </label>
        <p className="tc-hint">{en ? 'A new chat receives only this task and uses the destination’s default permissions.'
          : '在目标机器新建会话，仅发送以上任务，使用默认审批模式。'}</p>
        {source?.dispatchPeer && <p className="tc-hint">{en
          ? 'Queued instructions are saved locally. They run automatically when the selected workspace is connected and ready.'
          : '加入队列后，指令保存在本机。所选工作区已连接且空闲时会自动执行。'}</p>}
      </div>}
    </div>
    {!queue && <div className="clab-feature-footer flex-wrap">
      <p role="status" className="clab-feature-status mr-auto min-w-0 flex-1 break-all">{error || (disconnected
        ? en ? 'Workspace disconnected' : '工作区已断开'
        : receipt?.error || (receipt ? receipt.started ? en ? 'Task started' : '任务已启动'
          : en ? 'Chat created. Check the run before retrying.' : '会话已创建，请查看启动状态，避免重复派发。'
          : [machine?.name, selected?.name].filter(Boolean).join(' / ')))}</p>
      {!receipt && source?.dispatchPeer && <button type="button" className="tc-btn-secondary"
        disabled={busy || !selected || !message.trim() || !cwd.trim()} onClick={() => void send(true)}>
        {en ? 'Add to queue' : '加入队列'}</button>}
      {receipt ? <button type="button" className="tc-btn-brand" disabled={disconnected}
        onClick={() => void onOpen(hostId, receipt.sessionId)}>{en ? 'Open chat' : '打开会话'}</button> :
        <button type="button" className="tc-btn-brand" disabled={busy || !machine || !selected || !message.trim() || !cwd.trim()}
          onClick={() => void send()}>{busy ? en ? 'Sending…' : '派发中…' : en ? 'Dispatch task' : '确认派发'}</button>}
    </div>}
  </FeatureDialog>;
}

