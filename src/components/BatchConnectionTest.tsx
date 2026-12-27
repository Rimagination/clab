import { useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { canBatchTest } from '../../shared/agent-runtime';
import { testAgentConnection } from '../agentProbe';
import { getLocale, useTranslation, type Translate } from '../i18n';
import { contactName, type RegisteredAgent } from '../types';
import { CompactButton } from './CompactButton';
import { AssistantHandoffButton } from './AssistantHandoff';

type RefreshRoster = () => Promise<RegisteredAgent[] | undefined>;

// 切去聊天再回来，仍显示同一批进度，避免重复发送。
const listeners = new Set<() => void>();
let progress = '';
let failures: string[] = [];
const snapshot = () => progress;
function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}
function update(value: string) {
  progress = value;
  listeners.forEach(listener => listener());
}

async function runBatch(refresh: RefreshRoster, t: Translate) {
  if (progress) return;
  failures = [];
  update(t('connection.batchChecking'));
  try {
    // 先刷新完整名册，忽略搜索词、已验证标记和创建方式。
    const agents = await refresh();
    if (!agents) return;
    const queue = agents.filter(canBatchTest);
    const total = queue.length;
    if (!total) {
      void MessagePlugin.info(t('connection.batchEmpty'));
      return;
    }
    const failed: string[] = [];
    let done = 0, skipped = 0;
    const showProgress = () => update(t('connection.batchProgress', { progress: done + '/' + total }));
    showProgress();
    async function worker() {
      for (let agent = queue.shift(); agent; agent = queue.shift()) {
        const result = await testAgentConnection(agent.id, true);
        if (result === 'busy') skipped++;
        if (result === 'failed') {
          failed.push(contactName(agent));
          failures.push(agent.name + ' (' + agent.id + ')');
        }
        done++;
        showProgress();
      }
    }
    // 与服务端一致，最多同时测试两位助手。
    await Promise.all([worker(), worker()]);
    const en = getLocale() === 'en';
    const summary = t('connection.batchDone', { count: done - failed.length - skipped, total });
    if (!failed.length && !skipped) void MessagePlugin.success(summary);
    else void MessagePlugin.warning([
      summary,
      failed.length && t('connection.batchFailed', { names: failed.join(en ? ', ' : '、') }),
      skipped && t('connection.batchSkipped', { count: skipped }),
    ].filter(Boolean).join(en ? ' ' : '。'), 6500);
  } finally {
    update('');
  }
}

export function BatchConnectionTest({ onProbe, probing }: { onProbe: RefreshRoster; probing: boolean }) {
  const { t } = useTranslation();
  const running = useSyncExternalStore(subscribe, snapshot);
  return <>
    <CompactButton type="button" variant="text" data-batch-connection-test
      icon={<RefreshCw size={14} aria-hidden="true" className={running || probing ? 'animate-spin' : undefined} />}
      disabled={!!running || probing} title={t('connection.batchHint')} onClick={() => void runBatch(onProbe, t)}>
      <span aria-live="polite">{running || t(probing ? 'connection.batchChecking' : 'connection.batch')}</span>
    </CompactButton>
    {!running && failures.length > 0 && <AssistantHandoffButton kind="contacts" items={failures}
      count={failures.length} disabled={probing} />}
  </>;
}
