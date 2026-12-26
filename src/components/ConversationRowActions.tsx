import { useState } from 'react';
import { Archive, ArchiveRestore, Pin, PinOff } from 'lucide-react';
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
  const ArchiveIcon = archived ? ArchiveRestore : Archive;

  async function run(action: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    try { await action(); }
    finally { setPending(false); }
  }

  return <div className="tc-conversation-row-actions">
    {!archived && <button type="button" className="tc-icon-btn" aria-label={pinLabel} title={pinLabel} aria-disabled={pending}
      onClick={() => void run(() => onPin(!pinned))}>
      <PinIcon size={14} aria-hidden="true" />
    </button>}
    <button type="button" className="tc-icon-btn" aria-label={archiveLabel} aria-disabled={running || pending}
      title={running ? t('chat.actions.archiveRunning') : archiveLabel} onClick={() => {
        if (!running) void run(() => onArchive(!archived));
      }}>
      <ArchiveIcon size={14} aria-hidden="true" />
    </button>
  </div>;
}
