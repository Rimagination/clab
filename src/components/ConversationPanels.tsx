import { useEffect, useRef, useState } from 'react';
import { PanelBottomClose, PanelBottomOpen, PanelRightClose, PanelRightOpen, SquareMenu } from 'lucide-react';
import { useTranslation } from '../i18n';
import { hasTerminal } from '../terminalPanel';
import type { Session } from '../types';

interface ConversationPanelsProps {
  session: Session;
  agentName: (id: string) => string;
  projectName?: string;
  model: string;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  rightOpen: boolean;
  onToggleRight: () => void;
}

/** Keep all three controls in the same place, including when the right pane covers the chat. */
export function ConversationPanels({
  session, agentName, projectName, model, terminalOpen, onToggleTerminal, rightOpen, onToggleRight,
}: ConversationPanelsProps) {
  const { t } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const details = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const group = session.kind === 'group';
  const terminalAvailable = hasTerminal() && !!session.cwd;
  const terminalLabel = !hasTerminal() ? t('titleBar.desktopTerminal')
    : !session.cwd ? t('titleBar.terminalNeedsFolder')
    : t(terminalOpen ? 'titleBar.hideTerminal' : 'titleBar.showTerminal');
  const rightLabel = group
    ? t(rightOpen ? 'titleBar.hideGroup' : 'titleBar.showGroup')
    : t(rightOpen ? 'chat.collapseWorkspace' : 'chat.expandWorkspace');
  const BottomIcon = terminalOpen ? PanelBottomClose : PanelBottomOpen;
  const RightIcon = rightOpen ? PanelRightClose : PanelRightOpen;

  useEffect(() => {
    if (!detailsOpen) return;
    const dismiss = (event: Event) => {
      if (!details.current?.contains(event.target as Node)) setDetailsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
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
    <div data-panel-layout-controls role="group" aria-label={t('titleBar.panels')}
      className="mr-2 flex shrink-0 items-center gap-0.5">
      <div ref={details} className="flex">
        <button ref={trigger} type="button" data-thread-panel-toggle className="tc-pane-button"
          aria-label={t('titleBar.details')} title={t('titleBar.details')} aria-expanded={detailsOpen}
          aria-controls={detailsOpen ? 'conversation-details' : undefined} onClick={() => setDetailsOpen(open => !open)}>
          <SquareMenu size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        {detailsOpen && (
          <section id="conversation-details" aria-label={t('titleBar.details')} data-clab-overlay
            className="tc-glass fixed z-50 overflow-y-auto rounded-xl p-4 text-secondary [overflow-wrap:anywhere]">
            <h2 className="mb-3 font-semibold">{session.title || t('chat.newSession')}</h2>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              {group ? <>
                <dt>{t('groupSettings.members')}</dt>
                <dd>{session.agentIds?.map(agentName).join(t('contacts.memberSeparator')) || '—'}</dd>
              </> : <>
                <dt>{t('titleBar.assistant')}</dt>
                <dd>{session.agentId ? agentName(session.agentId) : '—'}</dd>
                <dt>{t('settings.collab.model')}</dt>
                <dd>{model || t('service.default')}</dd>
              </>}
              {projectName && <><dt>{t('chat.actions.project')}</dt><dd>{projectName}</dd></>}
              <dt>{t('groupWorkspace.title')}</dt>
              <dd>{session.cwd || t('groupWorkspace.unassigned')}</dd>
            </dl>
          </section>
        )}
      </div>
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
