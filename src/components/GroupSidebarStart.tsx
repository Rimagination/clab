import { useMemo, useState } from 'react';
import { ArrowRight, FileText, Globe, MessagesSquare, PanelsTopLeft, Search, SquareTerminal, UsersRound } from 'lucide-react';
import { requestOpenInWorkspace } from '../answer/linkRouter';
import { sanitizeHttpUrl } from '../answer/renderPlan';
import { useTranslation } from '../i18n';
import { hasTerminal } from '../terminalPanel';
import type { Session } from '../types';
import { recentFiles } from './ConversationDetails';
import type { GroupSettingsTarget } from './GroupSettingsPanel';
import './group-sidebar.css';

interface GroupSidebarStartProps {
  session: Session;
  onBrowser: () => void;
  onCanvas?: () => void;
  onSettings: (view: GroupSettingsTarget) => void;
  onTerminal: () => void;
  onMessage: (id: string) => void;
}

function webAddress(value: string) {
  if (/^https?:\/\//i.test(value)) return sanitizeHttpUrl(value);
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(value)) return sanitizeHttpUrl('http://' + value);
  if (/^[\w.-]+\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(value)) return sanitizeHttpUrl('https://' + value);
  return null;
}

export function GroupSidebarStart({ session, onBrowser, onCanvas, onSettings, onTerminal, onMessage }: GroupSidebarStartProps) {
  const { t, locale } = useTranslation();
  const [input, setInput] = useState('');
  const query = input.trim();
  // A group has no shared file tree. Only link back to files already cited in this conversation.
  const searchFiles = !!query && !/^https?:\/\//i.test(query);
  const files = useMemo(() => searchFiles ? recentFiles(session.messages, Infinity) : [], [session.messages, searchFiles]);
  const matches = files.filter(([path]) => path.toLowerCase().includes(query.toLowerCase())).slice(0, 6);
  const address = webAddress(query);
  const terminalHint = !hasTerminal() ? t('titleBar.desktopTerminal') : !session.cwd ? t('titleBar.terminalNeedsFolder') : '';
  const items = [
    ...(onCanvas ? [{ label: locale === 'en' ? 'Jimeng canvas' : '即梦画布', icon: PanelsTopLeft, open: onCanvas }] : []),
    { label: t('groupSidebar.browser'), icon: Globe, open: onBrowser },
    { label: t('groupSettings.timeline'), icon: MessagesSquare, open: () => onSettings('timeline') },
    { label: t('groupSidebar.terminal'), icon: SquareTerminal, open: onTerminal, disabled: terminalHint },
    { label: t('groupSettings.panelAria'), icon: UsersRound, open: () => onSettings('settings') },
  ];

  return (
    <div className="tc-group-start" data-group-start>
      <div className="tc-group-start-body">
        <form role="search" onSubmit={event => {
          event.preventDefault();
          if (matches.length) onMessage(matches[0][1]);
          else if (address) requestOpenInWorkspace(address);
        }}>
          <label className="tc-group-start-search">
            <Search size={16} aria-hidden="true" />
            <input type="search" autoFocus autoComplete="off" spellCheck={false} value={input}
              aria-label={t('groupSidebar.search')} placeholder={t('groupSidebar.search')}
              onChange={event => setInput(event.target.value)} />
          </label>
          {query && <div className="mt-2 flex flex-col gap-1 text-secondary">
            {matches.map(([path, id]) => (
              <button key={path} type="button" className="tc-list-item flex min-h-9 items-center gap-2 px-2 text-left"
                title={path} onClick={() => onMessage(id)}>
                <FileText size={14} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{path.split(/[\\/]/).pop()}</span>
              </button>
            ))}
            {address && <button type="button" className="tc-list-item flex min-h-9 items-center gap-2 px-2 text-left"
              onClick={() => requestOpenInWorkspace(address)}>
              <Globe size={14} aria-hidden="true" />
              <span className="flex-1 truncate">{t('groupSidebar.openUrl')}</span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>}
            {!matches.length && !address && <p role="status" className="px-2 text-[var(--td-text-color-secondary)]">
              {t('groupSidebar.noFile')}
            </p>}
          </div>}
        </form>
        <h3 className="mb-3 mt-8 text-secondary font-medium text-[var(--td-text-color-secondary)]">{t('groupSidebar.open')}</h3>
        <div className="grid grid-cols-2 gap-2">
          {items.map(({ label, icon: Icon, open, disabled }) => (
            <button key={label} type="button" className="tc-group-start-card" onClick={open} disabled={!!disabled}
              title={disabled || label}>
              <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
