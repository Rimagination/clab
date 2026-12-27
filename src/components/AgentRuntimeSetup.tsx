import { Download, LoaderCircle, RefreshCw } from 'lucide-react';
import { runtimeBusy, runtimeSetup } from '../../shared/agent-runtime';
import { changeRuntime, useRuntime } from '../agentRuntimes';
import { agentEntryAction, type RegisteredAgent } from '../types';
import { InstallCard } from './InstallCard';
import { useTranslation } from '../i18n';

const mb = (bytes: number) => (bytes / 1048576).toFixed(1) + ' MB';

export function AgentRuntimeSetup({ agent }: { agent: RegisteredAgent }) {
  const { t } = useTranslation();
  const runtime = useRuntime(agent.id);
  const missing = agentEntryAction(agent) === 'install';
  const busy = runtimeBusy(runtime);
  if (!missing && !runtime?.managed && !busy) return null;
  const setup = runtimeSetup(agent.status, runtime, !!agent.custom);
  const manual = <InstallCard agent={agent} />;
  const review = setup === 'review' && missing;
  const manualOnly = setup === 'manual' && missing && !runtime?.blocked;
  const hasDesktop = !!agent.status.desktopInstallations?.length || agent.status.desktopSignedIn;
  if (manualOnly) return <div data-agent-install tabIndex={-1}>
    {hasDesktop && <p className="tc-hint px-4 pt-3">{t('agentDetail.desktopRuntimeHint')}</p>}
    {manual}
  </div>;
  if (!runtime && !review) return null;
  const guidance = agent.id === 'claude' && agent.status.sdkBinaryMissing
    ? t('agentDetail.claudeBinaryHint')
    : agent.id === 'claude' && agent.status.sdkMissing && agent.status.desktopInstallations?.length
    ? t('agentDetail.claudeDesktopHint')
    : agent.id === 'claude' && agent.status.sdkMissing
    ? t('agentDetail.claudeSdkHint')
    : hasDesktop
    ? t('agentDetail.desktopRuntimeHint')
    : '安装到 Clab 专用目录，保留本机已有配置。';

  const { phase, bytes, total, managed, update, checkedAt, blocked, error } = runtime ?? {};
  const action = !managed ? 'install' : update ? 'update' : 'check';
  const label = action === 'install' ? (agent.login ? '安装并登录' : phase === 'failed' ? '重试安装' : '安装运行组件') : update ? '更新至 ' + update : '检查更新';
  const status = phase === 'detecting' ? '正在检查本机已有组件' : phase === 'checking' ? '正在检查更新' : phase === 'verifying' ? '正在检测安装结果'
    : phase === 'installing' ? (bytes ? '已下载 ' + mb(bytes) + (total ? ' / ' + mb(total) : '') : managed ? '正在更新' : '正在安装')
    : phase === 'cancelled' ? '已取消' : phase === 'failed' ? '' : update ? '有新版本 ' + update
    : managed && checkedAt && !error ? '已安装 ' + managed : '';
  return (
    <section className="min-w-0 px-4 py-3" style={{ borderBlock: '1px solid var(--tc-edge)' }}
      data-agent-install={missing || undefined} data-runtime-id={agent.id} tabIndex={-1}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
          <div className="text-body font-medium">运行环境</div>
          <div className="mt-1 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
            {review ? '已找到运行组件。请先重新检测，仍无法连接时查看技术与管理。'
              : managed ? '由 Clab 管理' : guidance}
            {missing && !review && !blocked && runtime?.dependency && (
              <div className="mt-1 text-caption">
                {runtime.dependency === 'uv' ? '缺少时一并安装 uv 和 Python。' : '缺少时一并安装 Node.js。'}
              </div>
            )}
          </div>
        </div>
        {!busy && !blocked && (!review || managed) && (
          <button type="button" className={action === 'check' ? 'tc-btn-secondary' : 'tc-btn-brand'}
            data-runtime-action={action} onClick={() => void changeRuntime(agent.id, action)}>
            {action === 'check' ? <RefreshCw size={15} /> : <Download size={15} />}{label}
          </button>
        )}
        {(phase === 'detecting' || phase === 'installing') && <button type="button" className="tc-btn-secondary"
          data-runtime-action="cancel" onClick={() => void changeRuntime(agent.id, 'cancel')}>{phase === 'detecting' ? '取消检测' : managed ? '取消更新' : '取消安装'}</button>}
      </div>
      <div role="status" className="text-secondary [overflow-wrap:anywhere]">
        {status && <div className="mt-2 flex items-center gap-2">
          {busy && <LoaderCircle size={14} className="motion-safe:animate-spin" />}{status}
        </div>}
        {(blocked || error) && <p className="mt-2" style={{ color: 'var(--td-error-color)' }}>{blocked || error}</p>}
      </div>
      {missing && !busy && agent.install && (
        <details className="mt-2" data-runtime-manual>
          <summary className="cursor-pointer text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>{review ? '手动修复' : '手动安装'}</summary>
          {manual}
        </details>
      )}
    </section>
  );
}
