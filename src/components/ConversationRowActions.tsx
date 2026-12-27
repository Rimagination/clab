import { useState } from 'react';
import { Archive, Pin, PinOff } from 'lucide-react';
import { useTranslation } from '../i18n';

export function ConversationRowActions({ pinned, archived, running, onPin, onArchive }: {
  pinned?: boolean;
  archived?: boolean;
  running?: boolean;
  onPin: (pinned: boolean) => Promise<unknown>;
  onArchive: (archived: boolean) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const pinLabel = t(pinned ? 'chat.actions.unpin' : 'chat.actions.pin');
  const archiveLabel = t(archived ? 'chat.actions.restore' : 'chat.actions.archive');
  const PinIcon = pinned ? PinOff : Pin;

  async function run(action: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    try { await action(); }
    finally { setPending(false); }
  }

  if (archived) return <button type="button" data-preview-ignore="" className="tc-btn-secondary min-h-8 shrink-0 px-2.5 text-secondary"
    disabled={running || pending} title={running ? t('chat.actions.archiveRunning') : undefined}
    onClick={() => void run(() => onArchive(false))}>
    {archiveLabel}
  </button>;

  return <div className="tc-conversation-row-actions">
    <button type="button" className="tc-icon-btn" aria-label={pinLabel} title={pinLabel} aria-disabled={pending}
      onClick={() => void run(() => onPin(!pinned))}>
      <PinIcon size={14} aria-hidden="true" />
    </button>
    <button type="button" className="tc-icon-btn" aria-label={archiveLabel} aria-disabled={running || pending}
      title={running ? t('chat.actions.archiveRunning') : archiveLabel} onClick={() => {
        if (!running) void run(() => onArchive(true));
      }}>
      <Archive size={14} aria-hidden="true" />
    </button>
  </div>;
}
