import { useState } from 'react';
import { groupModeSkill } from '../group-mode-skills';
import { useTranslation } from '../i18n';
import { groupModeLabel, type OrchestrationMode } from '../types';
import { GroupModePicker } from './GroupModePicker';
import { SettingDisclosure } from './SettingDisclosure';

export function GroupCollaborationMode({ mode, onChange }: {
  mode: OrchestrationMode;
  onChange: (mode: OrchestrationMode) => void;
}) {
  const en = useTranslation().locale === 'en';
  const [preview, setPreview] = useState<OrchestrationMode | null>(null);
  const candidate = preview ?? mode;
  const skill = groupModeSkill(candidate);

  return <section aria-label={en ? 'Collaboration mode' : '协作模式'} className="clab-setting-surface">
    <GroupModePicker mode={candidate} saved={mode} onChange={setPreview} />
    {!!skill?.sections.length && <SettingDisclosure className="px-1" label={en ? 'View mode rules' : '查看模式规则'}>
      <dl className="space-y-2 text-caption text-[var(--td-text-color-secondary)]" data-group-mode-skill={skill.name}>
        {skill.sections.map(section => <div key={section.title}>
          <dt className="font-medium text-[var(--td-text-color-primary)]">{section.title}</dt>
          <dd className="mt-0.5 whitespace-pre-line leading-relaxed">{section.instruction}</dd>
        </div>)}
      </dl>
    </SettingDisclosure>}
    {candidate !== mode && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tc-edge)] px-3.5 py-2">
      <span className="text-caption text-[var(--td-text-color-secondary)]">{en ? 'Current mode' : '当前使用'} {groupModeLabel(mode, en)}</span>
      <div className="flex gap-2">
        <button type="button" className="tc-btn-secondary" onClick={() => setPreview(null)}>{en ? 'Cancel' : '取消'}</button>
        <button type="button" className="tc-btn-brand" onClick={() => { onChange(candidate); setPreview(null); }}>{en ? 'Switch mode' : '切换模式'}</button>
      </div>
    </div>}
  </section>;
}
