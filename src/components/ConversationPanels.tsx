import { useEffect, useRef, useState } from 'react';
import { PanelBottomClose, PanelBottomOpen, PanelRightClose, PanelRightOpen, SquareMenu } from 'lucide-react';
import { useTranslation } from '../i18n';
import { hasInAppBrowser } from '../answer/linkRouter';
import { hasTerminal } from '../terminalPanel';
import { ConversationDetails, type ConversationDetailsProps } from './ConversationDetails';

interface ConversationPanelsProps {
  session: ConversationDetailsProps['session'];
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  rightOpen: boolean;
  onToggleRight: () => void;
}

/** Window layout controls stay reachable when a panel covers the chat. */
export function ConversationPanels({
  session, terminalOpen, onToggleTerminal, rightOpen, onToggleRight
}: ConversationPanelsProps) {
  const { t } = useTranslation();
  const group = session.kind === 'group';
  const terminalAvailable = hasTerminal() && !!session.cwd;
  const terminalLabel = !hasTerminal() ? t('titleBar.desktopTerminal')
    : !session.cwd ? t('titleBar.terminalNeedsFolder')
    : t(terminalOpen ? 'titleBar.hideTerminal' : 'titleBar.showTerminal');
  const rightLabel = group
    ? hasInAppBrowser()
      ? t(rightOpen ? 'groupSidebar.hide' : 'groupSidebar.show')
      : t(rightOpen ? 'titleBar.hideGroup' : 'titleBar.showGroup')
    : t(rightOpen ? 'chat.collapseWorkspace' : 'chat.expandWorkspace');
  const BottomIcon = terminalOpen ? PanelBottomClose : PanelBottomOpen;
  const RightIcon = rightOpen ? PanelRightClose : PanelRightOpen;

  return (
    <div data-panel-layout-controls role="group" aria-label={t('titleBar.panels')}
      className="mr-2 flex shrink-0 items-center gap-0.5">
      <button type="button" data-terminal-toggle className="tc-pane-button"
        disabled={!terminalAvailable} aria-label={terminalLabel} title={terminalLabel}
        aria-expanded={terminalOpen} aria-controls={terminalOpen ? 'conversation-terminal' : undefined}
        onClick={onToggleTerminal}>
        <BottomIcon size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button type="button" data-right-panel-toggle className="tc-pane-button"
        data-chat-more={group ? '' : undefined}
        data-workspace-toggle={group ? undefined : rightOpen ? 'collapse' : 'expand'}
        aria-label={rightLabel} title={rightLabel} aria-expanded={rightOpen} onClick={onToggleRight}>
        <RightIcon size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}

export function ConversationDetailsButton({ session, ...actions }: ConversationDetailsProps) {
  const { t, locale } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const details = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const emptyDraft = !!session.isLocal && !session.messages.length;

  useEffect(() => {
    if (!detailsOpen) return;
    const dismiss = (event: Event) => {
      if (!details.current?.contains(event.target as Node)) setDetailsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      setDetailsOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape, true);
    };
  }, [detailsOpen]);

  return (
    <div ref={details} className="relative flex items-center self-stretch">
      <button ref={trigger} type="button" data-thread-panel-toggle className="tc-pane-button"
        aria-label={t('titleBar.details')} disabled={emptyDraft} aria-expanded={detailsOpen}
        title={emptyDraft ? (locale === 'en' ? 'Available after your first message' : '发送首条消息后可查看会话详情') : t('titleBar.details')}
        aria-controls={detailsOpen ? 'conversation-details' : undefined} onClick={() => setDetailsOpen(open => !open)}>
        <SquareMenu size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {detailsOpen && (
        <section id="conversation-details" aria-label={t('titleBar.details')} data-clab-overlay
          className="tc-glass absolute right-0 top-full z-50 mt-1 overflow-y-auto rounded-xl p-1.5 text-body">
          <ConversationDetails key={session.cwd} session={session} {...actions} onClose={() => setDetailsOpen(false)} />
        </section>
      )}
    </div>
  );
}
