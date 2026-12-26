import { Download, LoaderCircle, RefreshCw } from 'lucide-react';
import { runtimeBusy } from '../../shared/agent-runtime';
import { changeRuntime, useRuntime } from '../agentRuntimes';
import { agentEntryAction, type RegisteredAgent } from '../types';
import { InstallCard } from './InstallCard';

const mb = (bytes: number) => (bytes / 1048576).toFixed(1) + ' MB';

export function AgentRuntimeSetup({ agent }: { agent: RegisteredAgent }) {
  const runtime = useRuntime(agent.id);
  const missing = agentEntryAction(agent) === 'install';
  const busy = runtimeBusy(runtime);
  if (!missing && !runtime?.managed && !busy) return null;
  const manual = <InstallCard agent={agent} />;
  if (!runtime || agent.custom || (missing && agent.status.installed && !runtime.managed)) {
    return missing ? <div data-agent-install tabIndex={-1}>{manual}</div> : null;
  }

  const { phase, bytes, total, managed, source, update, checkedAt, blocked, error } = runtime;
  const action = !managed ? 'install' : update ? 'update' : 'check';
  const label = action === 'install' ? (phase === 'failed' ? '重试安装' : '安装 ' + agent.name) : update ? '更新至 ' + update : '检查更新';
  const status = phase === 'checking' ? '正在检查更新' : phase === 'verifying' ? '正在检测安装结果'
    : phase === 'installing' ? (bytes ? '已下载 ' + mb(bytes) + (total ? ' / ' + mb(total) : '') : managed ? '正在更新' : '正在安装')
    : phase === 'cancelled' ? '已取消' : phase === 'failed' ? '' : update ? '有新版本 ' + update
    : managed && checkedAt && !error ? '已是最新版本' : '';
  return (
    <section className="min-w-0 px-4 py-3" style={{ borderBlock: '1px solid var(--tc-edge)' }}
      data-agent-install={missing || undefined} data-runtime-id={agent.id} tabIndex={-1}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
          <div className="text-body font-medium">运行环境{managed && ' v' + managed}</div>
          <div className="mt-1 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
            {managed ? '由 Clab 管理' : '安装到 Clab 专用目录'}（{source}）
          </div>
        </div>
        {!busy && !blocked && (
          <button type="button" className={action === 'check' ? 'tc-btn-secondary' : 'tc-btn-brand'}
            data-runtime-action={action} onClick={() => void changeRuntime(agent.id, action)}>
            {action === 'check' ? <RefreshCw size={15} /> : <Download size={15} />}{label}
          </button>
        )}
        {phase === 'installing' && <button type="button" className="tc-btn-secondary"
          data-runtime-action="cancel" onClick={() => void changeRuntime(agent.id, 'cancel')}>{managed ? '取消更新' : '取消安装'}</button>}
      </div>
      <div role="status" className="text-secondary [overflow-wrap:anywhere]">
        {status && <div className="mt-2 flex items-center gap-2">
          {busy && <LoaderCircle size={14} className="motion-safe:animate-spin" />}{status}
        </div>}
        {(blocked || error) && <p className="mt-2" style={{ color: 'var(--td-error-color)' }}>{blocked || error}</p>}
      </div>
      {missing && !busy && agent.install && (
        <details className="mt-2" data-runtime-manual>
          <summary className="cursor-pointer text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>手动安装</summary>
          {manual}
        </details>
      )}
    </section>
  );
}
