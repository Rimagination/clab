import { useTranslation } from '../../i18n';
import type { RegisteredAgent } from '../../types';
import { QuotaPanel } from './QuotaPanel';

export function InsightsDetail({ agents }: { agents: RegisteredAgent[] }) {
  const { t } = useTranslation();
  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--tc-surface-content)', borderRadius: 'var(--tc-column-radius)' }}
      data-insights-detail
      data-insights-category="quota"
    >
      <header className="insights-frame-header border-b py-3" style={{ borderColor: 'var(--tc-divider)' }}>
        <h1 className="usage-title">{t('insights.usage.title')}</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <QuotaPanel agents={agents} />
      </div>
    </div>
  );
}
