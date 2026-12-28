import {
  MessageCircle,
  Users,
  Settings,
  Download,
  RotateCcw,
  CircleAlert,
  Database,
  Network,
  Lightbulb,
  BarChart3,
  Inbox,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { Tooltip } from 'tdesign-react';
import { useTranslation } from '../i18n';
import { ExtensionIcon } from './ExtensionIcon';
import { useUpdateNotice } from '../hooks/useAppUpdate';

export type NavKey = 'chats' | 'memory' | 'insights' | 'contacts' | 'extensions' | 'attention';

function NavHint({ label, children, disabled = false }: { label: string; children: ReactElement; disabled?: boolean }) {
  return <Tooltip content={label} placement="right" attach="body" delay={[130, 0]} zIndex={45} disabled={disabled}
    showArrow={false} overlayClassName="tc-nav-tooltip">
    {children}
  </Tooltip>;
}

function UpdateShortcut({ className }: { className: string }) {
  const { t } = useTranslation();
  const { phase, label, open } = useUpdateNotice();
  if (!label) return null;
  const Icon = phase === 'ready' ? RotateCcw : phase === 'error' ? CircleAlert : Download;
  const hint = t('settings.update.shortcut', { status: label });
  return (
    <NavHint label={hint}>
      <button type="button" className={`${className} relative`} data-nav-update={phase}
        aria-label={hint} onClick={open}>
        <Icon aria-hidden="true" />
        {phase !== 'downloading' && <span aria-hidden="true"
          className="absolute right-1 top-1 size-1.5 rounded-full bg-[var(--td-brand-color)]" />}
      </button>
    </NavHint>
  );
}

interface NavRailProps {
  active: NavKey | 'settings';
  onNavigate: (key: NavKey) => void;
  onOpenSharedModels: () => void;
  onOpenSettings: () => void;
  onOpenKnowledge: () => void;
  knowledgeDisabled?: boolean;
  compact?: boolean;
  attentionCount?: number;
  attentionReady?: boolean;
  unreadCount?: number;
}

function RailCount({ count, ready, messages }: { count: number; ready: boolean; messages: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const previous = useRef<number>();
  const [leaving, setLeaving] = useState(0);
  useLayoutEffect(() => {
    if (!ready) return;
    const last = previous.current;
    previous.current = count;
    if (last == null || last === count || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!count) {
      setLeaving(last);
      const timer = setTimeout(() => setLeaving(0), 160);
      return () => clearTimeout(timer);
    }
    setLeaving(0);
    if (count < last || !ref.current) return;
    ref.current.animate([{ transform: 'scale(.65)' }, { transform: 'scale(1.13)' }, { transform: 'scale(1)' }],
      { duration: 300, easing: 'ease-out' });
    if (!messages) ref.current.parentElement?.querySelector('svg')?.animate(
      [{ transform: 'translateY(0)' }, { transform: 'translateY(-3px)' }, { transform: 'translateY(0)' }],
      { duration: 380, easing: 'ease-in-out' });
  }, [count, ready, messages]);
  const n = count || leaving;
  if (!n) return null;
  return <span ref={ref} aria-hidden="true" data-rail-count={messages ? 'messages' : 'attention'}
    data-leaving={!count || undefined}
    className={messages ? 'tc-unread-count text-caption tabular-nums' :
      'absolute right-0.5 top-0.5 min-w-4 rounded-full bg-[var(--tc-sidebar-accent)] px-0.5 text-caption font-semibold leading-4 text-[var(--td-text-color-anti)]'}>
    {n > 99 ? '99+' : n}
  </span>;
}

export function NavRail({
  active,
  onNavigate,
  onOpenSharedModels,
  onOpenSettings,
  onOpenKnowledge,
  knowledgeDisabled = false,
  compact = false,
  attentionCount = 0,
  attentionReady = true,
  unreadCount = 0,
}: NavRailProps) {
  const { t } = useTranslation();

  const navigationGroups: Array<Array<{ key: NavKey; icon: typeof MessageCircle; label: string }>> = [
    [
      { key: 'chats', icon: MessageCircle, label: t('nav.chats') },
      { key: 'attention', icon: Inbox, label: t('nav.attention') },
      { key: 'contacts', icon: Users, label: t('nav.contacts') },
    ],
    [
      { key: 'memory', icon: Lightbulb, label: t('nav.memory') },
      { key: 'insights', icon: BarChart3, label: t('insights.usage.title') },
      { key: 'extensions', icon: ExtensionIcon, label: t('nav.extensions') },
    ],
  ];
  const buttonClass = `tc-nav-control flex w-11 shrink-0 items-center justify-center rounded-[10px] ${compact ? 'h-11' : 'h-10'}`;

  return (
    <nav
      data-nav-rail
      className={`flex shrink-0 flex-col items-center overflow-y-auto py-2 ${compact ? 'w-[48px]' : 'w-[56px]'}`}
    >
      {navigationGroups.map(items => (
        <div className="tc-nav-group flex flex-col items-center gap-1.5" key={items[0].key}>
          {items.map(({ key, icon: Icon, label }) => (
            <NavHint label={label} key={key}>
              <button
                type="button"
                onClick={() => onNavigate(key)}
                aria-label={key === 'attention' && attentionCount ? `${label}（${attentionCount}）` : label}
                aria-description={key === 'chats' && unreadCount ? t('chat.history.unreadCount', { count: unreadCount }) : undefined}
                aria-current={active === key ? 'page' : undefined}
                className={`${buttonClass} relative`}
              >
                <Icon aria-hidden="true" />
                {key === 'attention' && <RailCount count={attentionCount} ready={attentionReady} messages={false} />}
                {key === 'chats' && <RailCount count={unreadCount} ready messages />}
              </button>
            </NavHint>
          ))}
        </div>
      ))}

      <div className="mt-auto flex flex-col items-center gap-1.5 pt-3.5">
        <NavHint label={t('chat.input.configureSharedModels')}>
          <button type="button" data-nav-shared-models className={buttonClass}
            onClick={onOpenSharedModels} aria-label={t('chat.input.configureSharedModels')}>
            <Network aria-hidden="true" />
          </button>
        </NavHint>
        <NavHint label={t(knowledgeDisabled ? 'nav.knowledgeDisabled' : 'nav.knowledge')}>
          <span className={knowledgeDisabled ? 'inline-flex cursor-not-allowed' : 'inline-flex'}>
            <button
              type="button"
              onClick={onOpenKnowledge}
              disabled={knowledgeDisabled}
              aria-label={t('nav.knowledge')}
              aria-description={knowledgeDisabled ? t('nav.knowledgeDisabled') : undefined}
              data-nav-knowledge
              className={`${buttonClass} disabled:pointer-events-none`}
            >
              <Database aria-hidden="true" />
            </button>
          </span>
        </NavHint>
        <UpdateShortcut className={buttonClass} />
        <NavHint label={t('nav.settings')}>
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label={t('nav.settings')}
            aria-current={active === 'settings' ? 'page' : undefined}
            className={buttonClass}
          >
            <Settings aria-hidden="true" />
          </button>
        </NavHint>
      </div>
    </nav>
  );
}
