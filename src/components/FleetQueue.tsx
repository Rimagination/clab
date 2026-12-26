import { useCallback, useEffect, useRef, useState } from 'react';
import type { FleetJob, FleetJobState } from '../../shared/fleet';
import { fleetRequest } from '../fleet';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

const labels: Record<FleetJobState, [string, string]> = {
  queued: ['排队中', 'Queued'], checking: ['正在核对启动状态', 'Checking startup'],
  blocked: ['未能启动，请核对 Agent 和目录', 'Check agent and working directory'],
  missing: ['尚无回执，已暂停自动发送', 'No receipt. Automatic delivery paused'],
  running: ['执行中', 'Running'], paused: ['等待在目标会话中确认发送', 'Paused in destination chat'],
  finished: ['已完成', 'Completed'], stopped: ['已停止', 'Stopped'], failed: ['执行失败', 'Failed'],
  interrupted: ['执行中断，请检查原会话', 'Interrupted. Check the original chat'],
  deleted: ['目标会话已删除', 'Destination chat deleted'], cancelled: ['已取消', 'Cancelled'],
};
const reasons = {
  busy: ['等待目标机器空闲', 'Waiting for capacity'],
  identity: ['无法核对工作区身份或回执', 'Workspace or receipt mismatch'],
  offline: ['连接中断，请核对目标工作区', 'Check the workspace connection'],
  rejected: ['请核对后再试', 'Check before retrying'],
};

export function FleetQueue({ onOpen }: { onOpen: (machine: string, sessionId: string) => Promise<void> }) {
  const en = useTranslation().locale === 'en';
  const [items, setItems] = useState<FleetJob[]>();
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const writing = useRef(false);
  const load = useCallback(async (action: string, job?: FleetJob) => {
    if (writing.current) return;
    const version = ++revision.current;
    if (job) { writing.current = true; setBusy(true); setConfirm(''); }
    try {
      const next = await fleetRequest<FleetJob[]>('queue', { action, id: job?.id, runId: job?.runId });
      if (version === revision.current) { setItems(next); setError(''); }
    } catch (e) {
      if (version === revision.current) setError((e as Error).message);
    } finally { if (job) { writing.current = false; setBusy(false); } }
  }, []);
  useEffect(() => {
    void load('list');
    const timer = window.setInterval(() => { if (!document.hidden) void load('list'); }, 4000);
    return () => window.clearInterval(timer);
  }, [load]);
  return <section data-fleet-queue="" className="grid min-w-0 gap-3 text-body">
    <p className="tc-hint">{en
      ? 'One task per destination, three at once. Reconnect the original workspace in Remote access. An uncertain delivery is never automatically repeated.'
      : '每个工作区按顺序执行，全局最多并行 3 项。掉线后请在远程访问中连接原工作区。没有收到回执时不会自动重发。'}</p>
    {error && <p role="alert">{error}</p>}
    {!error && !items?.length && <p role="status">{items ? en ? 'No queued tasks' : '还没有排队任务' : en ? 'Loading…' : '正在读取…'}</p>}
    {items?.map(item => {
      const { state, reason, id } = item;
      const action = state === 'running' && item.runId ? 'stop' : state === 'queued' || state === 'blocked' ? 'cancel' : '';
      const retry = state === 'blocked' || state === 'missing';
      const terminal = ['deleted', 'finished', 'cancelled', 'failed', 'stopped', 'interrupted'].includes(state);
      const unavailable = item.offline || reason === 'identity';
      const act = (type: string) => confirm === id + type ? void load(type, item) : setConfirm(id + type);
      return <article key={id} data-fleet-job={id} className="grid min-w-0 gap-1 break-all border-t border-[var(--tc-edge)] pt-3">
        <strong>{item.title}</strong>
        <p className="tc-hint">{item.hostId === 'local' && en ? 'This device' : item.hostName} / {item.agentId}　{item.cwd}</p>
        <p className="tc-hint">{new Date(item.created).toLocaleString()}</p>
        <p>{labels[state][en ? 1 : 0]} {!terminal && (item.offline ? en ? 'Workspace disconnected' : '工作区已断开'
          : reason ? reasons[reason][en ? 1 : 0] : '')}</p>
        <div className="flex flex-wrap gap-2">
          {item.sessionId && !unavailable && state !== 'deleted' && <CompactButton variant="outline" disabled={busy}
            onClick={() => { void onOpen(item.hostId, item.sessionId!).catch(e => setError(e.message)); }}>
            {en ? 'Open destination' : '打开目标会话'}</CompactButton>}
          {action && !(action === 'stop' && unavailable) && <CompactButton variant="outline" disabled={busy}
            onClick={() => act(action)}>{confirm === id + action ? en ? 'Confirm' : '确认操作' : action === 'stop'
              ? en ? 'Stop this run' : '停止本轮' : en ? 'Cancel' : '取消排队'}</CompactButton>}
          {retry && !unavailable && <CompactButton variant="outline" disabled={busy} onClick={() => act('retry')}>
            {confirm === id + 'retry' ? en ? 'Confirm retry' : '确认重试' : en ? 'Retry' : '重试'}</CompactButton>}
          {!terminal && !item.offline && !['blocked', 'queued'].includes(state) &&
            <CompactButton variant="outline" disabled={busy} onClick={() => void load('check', item)}>
              {en ? 'Check receipt' : '核对回执'}</CompactButton>}
        </div>
        {confirm === id + 'retry' && <p className="tc-hint">{en
          ? 'Check the destination first. Clab will recheck the receipt and reuse the original ID.'
          : '请先检查目标机器。重试会再次核对回执，仍未收到时才用原编号发送。'}</p>}
      </article>;
    })}
  </section>;
}
