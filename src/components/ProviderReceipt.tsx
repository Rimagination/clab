import { modelName } from '../modelPresentation';
import { useTranslation } from '../i18n';
import type { TurnProviderReceipt } from '../../shared/turn-provider-receipt';

export function ProviderReceipt({ receipt }: { receipt: TurnProviderReceipt }) {
  const { t } = useTranslation();
  if (receipt.notCalled) return <div className="break-words text-caption text-[var(--td-text-color-secondary)]" data-provider-receipt>{t('chat.receipt.notCalled')}</div>;
  const name = receipt.providerName || (receipt.source === 'agent' ? t('chat.receipt.native') : t('chat.receipt.unknown'));
  return <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 break-all text-caption text-[var(--td-text-color-secondary)]" data-provider-receipt>
    <span>{t(receipt.source === 'shared' ? 'chat.receipt.shared' : 'chat.receipt.profile')} {name}{receipt.providerHost && ` (${receipt.providerHost})`}</span>
    <span>{t('chat.receipt.plan')} {receipt.planName || t('chat.receipt.unknown')}</span>
    {receipt.requestedModel && <span title={receipt.requestedModel}>{t('chat.receipt.requested')} {modelName(receipt.requestedModel)}</span>}
    {receipt.groupContext && <span>{t(`chat.receipt.context.${receipt.groupContext}`)}</span>}
    <span title={receipt.reportedModel || undefined}>{t('chat.receipt.reported')} {receipt.reportedModel ? modelName(receipt.reportedModel) : t('chat.receipt.unknown')}</span>
    {receipt.failure && <span className="text-[var(--td-error-color)]" data-provider-failure={receipt.failure.kind}>
      {t(`chat.receipt.failure.${receipt.failure.kind}`)}
      {receipt.failure.httpStatus && ` HTTP ${receipt.failure.httpStatus}`}
      {receipt.failure.providerCode && ` ${receipt.failure.providerCode}`}
    </span>}
  </div>;
}
