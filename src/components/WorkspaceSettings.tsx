import { useState } from 'react';
import { ArrowUpRight, CalendarClock, Puzzle } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from '../i18n';
import { SIDEBAR_MIN, SIDEBAR_MAX, WORKSPACE_MIN, WORKSPACE_MAX, currentWorkspaceWidth, saveSidebarWidth, saveWorkspaceWidth } from '../uiPrefs';
import type { Session } from '../types';
import { SettingDisclosure } from './SettingDisclosure';
import { OrganizerSettings } from './OrganizerSettings';

export interface WorkspaceSettingsProps {
  sessions: Session[];
  onRestore: (id: string) => Promise<void>;
  onSchedules: () => void;
}

function PaneWidth({ title, initial, min, max, save }: {
  title: string; initial: () => number; min: number; max: number; save: (width: number) => number;
}) {
  const [width, setWidth] = useState(initial);
  return <label className="clab-setting-row">
    <span className="clab-setting-row__text">{title}</span>
    <span className="settings-pane-slider">
      <input type="range" aria-label={title} min={min} max={max} value={width}
        onChange={e => setWidth(save(e.currentTarget.valueAsNumber))} />
      <output>{width} px</output>
    </span>
  </label>;
}

export function WorkspaceSettings({ sessions, onRestore, onSchedules }: WorkspaceSettingsProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [restoring, setRestoring] = useState<string>();
  const archived = sessions.filter(s => s.archivedAt && !s.isLocal)
    .sort((a, b) => b.archivedAt!.localeCompare(a.archivedAt!));
  return <>
    <section data-pane-widths>
      <h2 className="tc-section-title">{t('settings.panes')}</h2>
      <div className="clab-setting-surface">
        <PaneWidth title={t('settings.sidebarWidth')} min={SIDEBAR_MIN} max={SIDEBAR_MAX} save={saveSidebarWidth}
          initial={() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tc-sidebar-width'))} />
        <PaneWidth title={t('settings.workspaceWidth')} min={WORKSPACE_MIN} max={WORKSPACE_MAX}
          initial={currentWorkspaceWidth} save={saveWorkspaceWidth} />
      </div>
    </section>
    <section>
      <h2 className="tc-section-title">{t('settings.tools')}</h2>
      <div className="clab-setting-surface">
        <button type="button" data-schedules-entry className="clab-setting-row settings-action" onClick={onSchedules}>
          <CalendarClock size={16} /><span>{t('sched.title')}</span><ArrowUpRight size={16} />
        </button>
        <button type="button" data-extensions-entry className="clab-setting-row settings-action" onClick={() => navigate('/extensions')}>
          <Puzzle size={16} /><span>{t('settings.extensions')}</span><ArrowUpRight size={16} />
        </button>
      </div>
    </section>
    <section>
      <h2 className="tc-section-title">{t('settings.conversations')}</h2>
      <OrganizerSettings />
      <SettingDisclosure className="clab-setting-surface" data-archived-chats
        label={t('settings.archived', { count: archived.length })}>
        {archived.length === 0 && <p className="tc-hint px-2 py-1">{t('chat.history.archivedEmpty')}</p>}
        {archived.map(s => <div key={s.id} className="clab-setting-row">
          <span className="clab-setting-row__text">{s.title || t('chat.kb.untitled')}</span>
          <button type="button" className="tc-btn-secondary" disabled={!!restoring} onClick={async () => {
            setRestoring(s.id);
            try { await onRestore(s.id); } finally { setRestoring(undefined); }
          }}>{t('chat.actions.restore')}</button>
        </div>)}
      </SettingDisclosure>
    </section>
  </>;
}
