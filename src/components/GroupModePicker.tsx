import { useState } from 'react';
import { Copy, FlaskConical, ListChecks, Route } from 'lucide-react';
import { Switch } from 'tdesign-react';
import { GROUP_MODE_CHOICES, groupModeChoices, type GroupMode, type OrchestrationMode } from '../../shared/orchestration';
import type { BlueprintReviewPolicy } from '../../shared/team-lab';
import { useTranslation } from '../i18n';
import { groupModeMeta } from '../types';
import { EnumSelect } from './EnumSelect';

const categories = {
  dispatch: { title: 'newGroup.modeGeneral', Icon: Route },
  broadcast: { title: 'newGroup.modeIndependent', Icon: Copy },
  review: { title: 'newGroup.modeReview', Icon: ListChecks },
  research: { title: 'newGroup.modeResearch', Icon: FlaskConical },
} as const;

export function GroupModePicker({ mode, onChange, creating = false, saved, advanced = false, autoReview }: {
  mode: OrchestrationMode;
  onChange: (next: OrchestrationMode) => void;
  creating?: boolean;
  saved?: OrchestrationMode;
  advanced?: boolean;
  autoReview?: boolean;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [showMethod, setShowMethod] = useState(false);
  const choices = groupModeChoices(mode);
  const category = choices[0];
  const options = GROUP_MODE_CHOICES.map(([value]) => {
    const { title, Icon } = categories[value];
    const hint = value === 'review' ? (en ? 'Review by aspect or run a blind review' : '分项评审或跨厂商盲审')
      : groupModeMeta(value,en).description;
    return { value, label:t(title), Icon, hint };
  });
  function selectCategory(value: GroupMode) {
    if (value === category) return;
    setShowMethod(false);
    onChange(saved && groupModeChoices(saved)[0] === value ? saved : value);
  }

  const manual = category === 'dispatch' && mode !== 'dispatch';
  const method = mode === 'supervisor' ? 'leader' : mode;
  const methods = choices.filter(value => value !== 'supervisor').map(value => ({
    value, label:value === 'dispatch' ? (en ? 'As needed' : '按需安排') : groupModeMeta(value,en).label,
    hint:groupModeMeta(value,en).description,
  }));
  const methodLabel = category === 'review' ? (en ? 'Review method' : '评审方式') : (en ? 'Preferred method' : '指定方式');
  const methodSelect = <EnumSelect label={methodLabel} size="compact" showHints value={method} options={methods}
    onChange={next => onChange(next === 'leader' && (autoReview || saved === 'supervisor' || mode === 'supervisor') ? 'supervisor' : next)}
    triggerAttrs={{ 'data-group-method': '' }} />;
  const meta = groupModeMeta(mode,en);
  if (advanced) return <div className="clab-setting-row flex-wrap">
    <div className="clab-setting-row__text">
      <h3 className="clab-setting-row__heading">{methodLabel}</h3>
      <p className="clab-setting-row__hint">{meta.description}</p>
    </div>
    <div className="clab-setting-row__control">{methodSelect}</div>
  </div>;

  return <>
    {creating && <div role="group" aria-label={t('newGroup.workMode')} className="flex flex-wrap items-center gap-1.5">
      {options.map(({ value, label }) => <button key={value} type="button"
        aria-pressed={category === value} data-group-preset={value}
        className={`tc-list-item flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-secondary max-sm:px-1${category === value ? ' is-active' : ''}`}
        onClick={() => selectCategory(value)}>{label}</button>)}
    </div>}
    <div className={creating ? 'flex flex-wrap items-center justify-between gap-2' : 'clab-setting-row flex-wrap'}>
      <div className={creating ? 'min-w-[110px] flex-1' : 'clab-setting-row__text'}>
        {!creating && <h3 className="clab-setting-row__heading">{t('newGroup.workMode')}</h3>}
        <p className={creating ? 'text-secondary text-[var(--td-text-color-secondary)]' : 'clab-setting-row__hint'}>
          {manual && !creating ? <>
            {en ? `Pinned in advanced settings (${meta.label})` : `高级设置已指定「${meta.label}」`}
            <button type="button" className="group-advanced-link underline" onClick={()=>onChange('dispatch')}>
              {en ? 'Reset to auto' : '恢复自动'}
            </button>
          </> : meta.description}
        </p>
      </div>
      <div className="clab-setting-row__control flex flex-wrap items-center gap-1.5">
        {!creating && <EnumSelect label={t('newGroup.workMode')} size="compact" showHints
          value={category} options={options} onChange={selectCategory} triggerAttrs={{ 'data-orchestration-menu': '' }} />}
        {category === 'review' && methodSelect}
        {creating && category === 'dispatch' && (manual || showMethod ? methodSelect :
          <button type="button" className="group-advanced-link" onClick={()=>setShowMethod(true)}>
            {en ? 'Advanced' : '高级设置'}
          </button>)}
      </div>
    </div>
  </>;
}

export function GroupVerification({ checked, onChange, compact, disabled, policy }: {
  checked: boolean; onChange: (next:boolean)=>void | Promise<boolean>; compact?: boolean; disabled?: boolean; policy?: BlueprintReviewPolicy;
}) {
  const required = policy === 'required';
  const [saving,setSaving] = useState(false);
  const en = useTranslation().locale === 'en';
  const label = en ? 'Independent verification' : '独立验收';
  return <div className={compact ? 'ml-auto flex items-center gap-2 text-secondary' : 'clab-setting-surface clab-setting-row'}>
    <div className="clab-setting-row__text">
      <span className={compact ? undefined : 'clab-setting-row__heading'}>{label}</span>
      {!compact && <p className="clab-setting-row__hint">{required
        ? (en ? 'Required by the active team template' : '当前分工模板要求独立验收')
        : policy === 'draft'
        ? (en ? 'When enabled, stop if no reviewer is available instead of submitting a draft' : '开启后，缺少验收人时暂停交付，不提交待复核草稿')
        : (en ? 'Require another member to check delegated work' : '分工交付时，须由未参与执行的成员核验')}</p>}
    </div>
    <Switch className="tc-switch-hit" aria-label={label} aria-checked={!!required || checked} data-group-verification=""
      value={required || checked} disabled={disabled || required || saving} onChange={async value => {
        setSaving(true);
        try { await onChange(value === true); } finally { setSaving(false); }
      }} />
  </div>;
}
