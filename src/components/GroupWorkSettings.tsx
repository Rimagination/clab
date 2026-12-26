import { useState } from 'react';
import { CalendarClock, Columns2, Quote, Wrench } from 'lucide-react';
import { runQuickAction } from '../quickActions';
import { isGroupReviewMode } from '../../shared/orchestration';
import type { OrchestrationMode } from '../types';
import { setGroupWorktree, useGroupWorktree } from '../sessionFlags';
import { useTranslation } from '../i18n';
import { GroupSettingDisclosure } from './GroupSettingDisclosure';
import { GroupWorkspaceSetting } from './GroupWorkspaceSetting';
import { ImReplyBinding } from './ImReplyBinding';
import { EnumSelect } from './EnumSelect';
import './group-work-settings.css';

interface GroupWorkSettingsProps {
  sessionId: string;
  orchestration: OrchestrationMode;
  cwd?: string;
  onSaveCwd: (cwd: string) => Promise<void>;
  onOpenSchedules: () => void;
  onDismiss?: () => void;
}

export function GroupWorkSettings({
  sessionId, orchestration, cwd, onSaveCwd, onOpenSchedules, onDismiss,
}: GroupWorkSettingsProps) {
  const { t, locale } = useTranslation();
  const [moreOpen, setMoreOpen] = useState(false);
  const worktree = useGroupWorktree(sessionId);
  // 研究和评审使用专用输入框，没有 / 快捷菜单。
  const review = isGroupReviewMode(orchestration);
  const research = orchestration === 'research';

  return <>
    <GroupWorkspaceSetting cwd={cwd} onSave={onSaveCwd}>
      {!research && orchestration !== 'ai-cross' && !review && <div className="group-setting-content border-t border-[var(--tc-divider)]">
        <p className="font-medium text-[var(--td-text-color-primary)]">{t('groupSettings.worktreeTitle')}</p>
        <p className="mt-1">{t('groupSettings.worktreeDescription')}</p>
        {cwd && <div className="mt-2 flex items-center justify-between gap-2">
          <span>{t('groupSettings.worktrees')}</span>
          <EnumSelect label={t('groupSettings.worktreeTitle')} size="compact" triggerAttrs={{ 'data-chat-worktree': '' }}
            value={worktree === undefined ? 'auto' : worktree ? 'on' : 'off'}
            onChange={value => setGroupWorktree(sessionId, value === 'auto' ? undefined : value === 'on')}
            options={[{ value: 'auto', label: t('groupSettings.worktreeAuto') }, { value: 'on', label: t('groupSettings.worktreeOn') }, { value: 'off', label: t('groupSettings.worktreeOff') }]} />
        </div>}
      </div>}
    </GroupWorkspaceSetting>
    <GroupSettingDisclosure icon={Wrench} label={t('groupSettings.moreTools')} open={moreOpen} onToggle={setMoreOpen}>
      {review && <button type="button" className="group-setting-row"
        onClick={() => { onDismiss?.(); runQuickAction('compare'); }}>
        <Columns2 size={16} aria-hidden="true" /><span>{locale === 'en' ? 'Compare solutions' : '多方案对比'}</span>
      </button>}
      {(review || research) && <button type="button" className="group-setting-row" onClick={() => { onDismiss?.(); runQuickAction('reference'); }}>
        <Quote size={16} aria-hidden="true" /><span>{locale === 'en' ? 'Quote a chat' : '引用其他会话'}</span>
      </button>}
      <button type="button" className="group-setting-row" onClick={onOpenSchedules} data-group-schedule>
        <CalendarClock size={16} aria-hidden="true" /><span>{t('groupSettings.schedules')}</span>
      </button>
      <ImReplyBinding owner="session" id={sessionId} label={t('groupSettings.connectAssistant')} />
    </GroupSettingDisclosure>
  </>;
}
