import { useEffect, useState } from 'react';
import type { OperationKind, OperationStatus, PendingOperation } from '../../shared/fleet-recovery';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

async function receipts<T>(kind: OperationKind, body: object): Promise<T> {
  const base = kind === 'dispatch' ? '/api/fleet' : '/api/session-transfer';
  const response = await api.post(base + '/receipts', {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'HTTP ' + response.status);
  return response.json();
}

export function acknowledgeReceipt(kind: OperationKind, id: string) {
  return receipts(kind, { action: 'dismiss', id });
}

const labels: Record<OperationStatus['state'], [string, string]> = {
  complete: ['目标会话已收到请求。', 'The destination chat received the request.'],
  pending: ['目标机器正在处理，请稍后再查。', 'Still processing. Check again later.'],
  missing: ['目标机器尚无记录，请先检查后再决定是否重新提交。', 'No record yet. Check the destination before submitting again.'],
  paused: ['任务未启动，已暂停在目标会话的待发送队列中。', 'Task paused in the destination chat queue before startup.'],
  interrupted: ['操作中断，请检查目标会话或工作树。', 'Interrupted. Inspect the destination chat or worktree.'],
  deleted: ['目标会话已删除。', 'The destination chat was deleted.'],
};

type Props = {
  kind: OperationKind;
  hosts: Array<{ id: string; name: string }>;
  sourceHostId?: string;
  sessionId?: string;
  refresh: number;
  onOpen: (host: string, sessionId: string) => void | Promise<unknown>;
};

export function FleetRecovery({ kind, hosts, sourceHostId, sessionId, refresh, onOpen }: Props) {
  const en = useTranslation().locale === 'en';
  const [items, setItems] = useState<PendingOperation[]>([]);
  const [checked, setChecked] = useState<{ id: string; result: OperationStatus }>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void receipts<PendingOperation[]>(kind, { action: 'list', sourceHostId, sessionId }).then(items => {
      if (live) setItems(items);
    }).catch(error => { if (live) setError(error.message); });
    return () => { live = false; };
  }, [kind, sourceHostId, sessionId, refresh]);

  async function act(id: string, action: 'check' | 'dismiss') {
    setBusy(true); setError(''); setConfirm('');
    try {
      if (action === 'check') {
        setChecked(undefined);
        const result = await receipts<OperationStatus>(kind, { action, id });
        setChecked({ id, result });
      } else {
        await acknowledgeReceipt(kind, id);
        setItems(rows => rows.filter(row => row.id !== id));
      }
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  if (!items.length && !error) return null;
  return <section className="grid min-w-0 gap-2" data-fleet-recovery="">
    {!!items.length && <strong>{en ? 'Check earlier requests before resending' : '再次提交前，请核对上次请求'}</strong>}
    {items.map(item => {
      const host = hosts.find(h => h.id === item.hostId);
      const result = checked?.id === item.id ? checked.result : undefined;
      return <div key={item.id} className="grid min-w-0 gap-1 break-all">
        <span>{host?.name ?? item.hostId} {new Date(item.created).toLocaleString()}</span>
        {result && <p role="status">{labels[result.state][en ? 1 : 0]} {result.cwd} {result.branch}</p>}
        <div className="flex flex-wrap gap-2">
          <CompactButton variant="outline" disabled={busy} onClick={() => void act(item.id, 'check')}>
            {en ? 'Check receipt' : '核对回执'}</CompactButton>
          {host && result?.sessionId && <CompactButton variant="outline" disabled={busy}
            onClick={() => void Promise.resolve(onOpen(item.hostId, result.sessionId!)).catch(e => setError(e.message))}>
            {en ? 'Open destination' : '打开目标会话'}</CompactButton>}
          <CompactButton variant="outline" disabled={busy || result?.state === 'pending'}
            onClick={() => confirm === item.id ? void act(item.id, 'dismiss') : setConfirm(item.id)}>
            {confirm === item.id ? en ? 'Confirm dismissal' : '确认移除提醒' : en ? 'Dismiss' : '移除提醒'}</CompactButton>
        </div>
        {confirm === item.id && <p className="tc-hint">{en ? 'This will not stop a running task. Sending again may duplicate it.'
          : '移除提醒不会停止任务。再次提交可能产生重复任务。'}</p>}
      </div>;
    })}
    {error && <p role="alert">{error}</p>}
  </section>;
}
