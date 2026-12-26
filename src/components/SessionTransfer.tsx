import { useState } from 'react';
import type { TransferPreview, TransferResult, TransferSelection } from '../../shared/session-transfer';
import { api } from '../api';
import { useOverflowY } from '../hooks/useOverflowY';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';
import { FeatureDialog } from './FeatureDialog';
import { acknowledgeReceipt, FleetRecovery } from './FleetRecovery';

type Props = {
  sourceHostId: string;
  sessionId: string;
  hosts: Array<{ id: string; name: string }>;
  onClose: () => void;
  onOpen: (hostId: string, sessionId: string) => void | Promise<unknown>;
};

async function request<T>(path: 'preview' | 'confirm', body: TransferSelection | { token: string }): Promise<T> {
  const response = await api.post('/api/session-transfer/' + path, {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'HTTP ' + response.status);
  return response.json();
}

export function SessionTransfer({ sourceHostId, sessionId, hosts, onOpen, onClose }: Props) {
  const en = useTranslation().locale === 'en';
  const targets = hosts.filter(host => host.id !== sourceHostId);
  const [targetHostId, setTargetHost] = useState(targets[0]?.id ?? '');
  const [withWorkspace, setWorkspace] = useState(false);
  const [directory, setDirectory] = useState('');
  const [preview, setPreview] = useState<TransferPreview>();
  const [receipt, setReceipt] = useState<TransferResult>();
  const [recovery, setRecovery] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { ref, el, overflowing } = useOverflowY<HTMLDivElement>();
  const source = hosts.find(host => host.id === sourceHostId);
  const target = targets.find(host => host.id === targetHostId);
  const workspace = preview?.workspace;
  const ready = !!receipt || !!(source && target && (!withWorkspace || directory.trim()));
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      if (receipt) await onOpen(receipt.hostId, receipt.sessionId);
      else if (preview) {
        setReceipt(await request<TransferResult>('confirm', { token: preview.token }));
        void acknowledgeReceipt('transfer', preview.token).catch(() => {});
      }
      else setPreview(await request<TransferPreview>('preview', {
        sourceHostId, sessionId, targetHostId, withWorkspace, targetDirectory: directory.trim(),
      }));
      el?.scrollTo(0, 0);
    } catch (err) {
      if (!receipt) { setPreview(undefined); setRecovery(value => value + 1); }
      setError((err as Error).message);
    } finally { setBusy(false); }
  };
  const muted = 'text-[var(--td-text-color-secondary)]';
  return <FeatureDialog title={en ? 'Transfer session' : '迁移会话'} width={580} height={536} anchor="data-session-transfer"
    onClose={() => { if (!busy) onClose(); }} closeOnEscape={!busy}>
    <div ref={ref} data-fade={overflowing ? '1' : undefined} className="clab-feature-body tc-scroll-fade flex-1 text-body">
      <div className="grid min-w-0 gap-4">
        {!receipt && !preview && <>
          <FleetRecovery kind="transfer" hosts={hosts} sourceHostId={sourceHostId} sessionId={sessionId}
            refresh={recovery} onOpen={onOpen} />
          <p>{en ? 'Copy this session from ' : '从 '}{source?.name ?? sourceHostId}
            {en ? ' to a new session. Your original stays in place.' : ' 复制到新会话，保留原会话。'}</p>
          {!targets.length ? <p role="status">{en ? 'Connect another workspace in Remote access first.' : '请先在远程访问中连接另一台机器。'}</p>
            : <div className="grid gap-2">
              <strong>{en ? 'Destination' : '目标机器'}</strong>
              <EnumSelect label={en ? 'Destination' : '目标机器'} size="field" disabled={busy} value={targetHostId}
                options={targets.map(host => ({ value: host.id, label: host.name }))}
                onChange={id => { setTargetHost(id); setDirectory(''); setError(''); }} />
            </div>}
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={withWorkspace} disabled={busy || !target}
              onChange={event => { setWorkspace(event.currentTarget.checked); setError(''); }} />
            {en ? 'Include Git changes in a new worktree' : '将 Git 工作现场迁入新工作树'}
          </label>
          {withWorkspace && <label className="grid gap-2">
            <strong>{en ? 'Repository on destination' : '目标机器上的仓库根目录'}</strong>
            <input className="tc-input w-full px-3 py-2" disabled={busy} value={directory}
              onChange={event => setDirectory(event.currentTarget.value)}
              placeholder={en ? 'Absolute path to a checkout at the same commit' : '输入绝对路径，HEAD 需与来源一致'} />
            <span className={muted}>{en ? 'The destination checkout will remain untouched.' : '目标仓库已有文件和暂存区保持原样。'}</span>
          </label>}
          <p className={muted}>{en ? 'Up to 1,000 text messages (2 MiB), 128 files (2 MiB each) and 12 MiB total. Attachments, tools, credentials and SDK sessions stay behind.'
            : '最多 1,000 条文本消息（共 2 MiB）、128 个文件（每个 2 MiB），迁移包上限 12 MiB。排除附件、工具记录、已识别的凭证和 SDK 会话。'}</p>
        </>}
        {preview && <div className="grid gap-2 break-all">
          <strong>{receipt ? en ? 'Session transferred' : '迁移完成' : preview.title}</strong>
          <p>{source?.name ?? sourceHostId} → {target?.name ?? targetHostId}</p>
          <p>{preview.messageCount}{en ? ' messages, ' : ' 条消息，'}{Math.ceil(preview.bytes / 1024)} KiB</p>
          <p>{en ? 'Agents on destination ' : '使用目标机器的 Agent '}{preview.agents.join(', ')}</p>
          {!!preview.redactions && <p>{en ? 'Redactions and removed attachments ' : '已脱敏或移除附件 '}{preview.redactions}</p>}
          {receipt?.cwd && <p>{receipt.cwd}</p>}
        </div>}
        {!receipt && workspace && <section className="grid min-w-0 gap-2 break-all">
          <strong>{en ? 'New worktree for ' : '新工作树所属仓库 '}{workspace.directory}</strong>
          <code>HEAD {workspace.head}</code>
          <p>{workspace.files.length}{en ? ' files. First column staged, second unstaged. ? means untracked.' : ' 个文件。第一列为暂存区，第二列为工作区，? 表示未跟踪。'}</p>
          {workspace.files.map(file => <div key={file.path} className="flex gap-3">
            <code className="shrink-0">{file.index || '–'} {file.working || '–'}</code><span>{file.path}</span>
          </div>)}
          {!!workspace.omitted && <div role="status" className="text-[var(--td-warning-color)]">
            <p>{workspace.omitted}{en ? ' private or unsupported files excluded. Private names are hidden.' : ' 个隐私或不支持的文件已排除，隐私文件名已隐藏。'}</p>
            {workspace.skipped.map(name => <p key={name}>{name}</p>)}
          </div>}
        </section>}
        {preview && !receipt && <p className={muted}>{en ? 'Review the destination and contents before confirming. Only transfer to a trusted machine. New sessions use default permissions.'
          : '请核对内容和目标机器，仅向可信机器迁移。新会话采用默认权限。'}</p>}
      </div>
    </div>
    {error && <p role="alert" className="break-all px-5 text-body text-[var(--td-error-color)]">{error}</p>}
    <div className="flex justify-end gap-2 px-5 py-4">
      {preview && !receipt && <button type="button" disabled={busy} className="tc-btn-secondary" onClick={() => setPreview(undefined)}>
        {en ? 'Back' : '返回'}</button>}
      <button type="button" disabled={busy || !ready} className="tc-btn-brand" onClick={() => void run()}>
        {busy ? en ? 'Working…' : '处理中…' : receipt ? en ? 'Open new session' : '打开新会话'
          : preview ? en ? 'Confirm transfer' : '确认迁移' : en ? 'Preview' : '预览迁移'}
      </button>
    </div>
  </FeatureDialog>;
}
