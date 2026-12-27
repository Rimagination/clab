import { useState } from 'react';
import { useTranslation } from '../i18n';
import { groupModeLabel, type OrchestrationMode } from '../types';
import { GroupModePicker } from './GroupModePicker';

export function GroupCollaborationMode({ mode, onChange, advanced, disabled, autoReview }: {
  mode: OrchestrationMode;
  onChange: (mode: OrchestrationMode) => Promise<boolean>;
  advanced?: boolean;
  autoReview?: boolean;
  disabled?: boolean;
}) {
  const { locale, t } = useTranslation();
  const en = locale === 'en';
  const [preview, setPreview] = useState<OrchestrationMode | null>(null);
  const [saving, setSaving] = useState(false);
  async function apply() {
    if (!preview || saving) return;
    setSaving(true);
    try {
      if (await onChange(preview)) setPreview(null);
    } finally { setSaving(false); }
  }
  return <section aria-label={advanced ? (en ? 'Preferred method' : '指定方式') : t('newGroup.workMode')}
    data-mode-preview={!advanced && preview && preview !== mode ? '' : undefined} className="clab-setting-surface">
    <GroupModePicker mode={preview ?? mode} saved={mode} onChange={setPreview} advanced={advanced} autoReview={autoReview} />
    {preview && preview !== mode && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tc-edge)] px-3.5 py-2">
      <span className="text-caption text-[var(--td-text-color-secondary)]">{en ? 'Currently using' : '当前使用'} {groupModeLabel(mode, en)}</span>
      <div className="flex gap-2">
        <button type="button" className="tc-btn-secondary" disabled={saving} onClick={() => setPreview(null)}>{en ? 'Cancel' : '取消'}</button>
        <button type="button" className="tc-btn-brand" disabled={saving || disabled} onClick={() => void apply()}>{en ? 'Apply' : '确认切换'}</button>
      </div>
    </div>}
  </section>;
}
