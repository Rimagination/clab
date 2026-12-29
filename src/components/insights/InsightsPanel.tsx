import { PageShell, PageInner, PageTitle, PageScroll } from '../PageShell';
import { useTranslation } from '../../i18n';
import type { RegisteredAgent } from '../../types';
import { QuotaPanel } from './QuotaPanel';

export function InsightsDetail({ agents }: { agents: RegisteredAgent[] }) {
  const { t } = useTranslation();
  return (
    <PageShell data-insights-detail data-insights-category="quota">
      <PageInner as="header" className="insights-frame-header">
        <PageTitle>{t('insights.usage.title')}</PageTitle>
      </PageInner>
      <PageScroll>
        <QuotaPanel agents={agents} />
      </PageScroll>
    </PageShell>
  );
}
