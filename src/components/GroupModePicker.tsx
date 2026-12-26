import { FlaskConical, GitFork, ListChecks, MessageSquare, Route } from 'lucide-react';
import { GROUP_MODE_CHOICES, groupModeChoices, type GroupMode, type OrchestrationMode } from '../../shared/orchestration';
import { useTranslation } from '../i18n';
import { groupModeMeta } from '../types';
import { EnumSelect } from './EnumSelect';

const categories = {
  dispatch: { title: 'newGroup.modeGeneral', Icon: Route, hint: '根据问题自动安排回复或协作', enHint: 'Choose how to respond to each request' },
  discussion: { title: 'newGroup.modeDiscussion', Icon: MessageSquare, hint: '自由讨论或正反辩论', enHint: 'Exchange perspectives or debate two sides' },
  leader: { title: 'newGroup.modeDelivery', Icon: GitFork, hint: '分工、接力、各自作答或跨厂商复核', enHint: 'Divide work, relay it, answer separately or cross-check' },
  review: { title: 'newGroup.modeReview', Icon: ListChecks, hint: '对原稿分项评审或跨厂商盲审', enHint: 'Review by aspect or run a blind review' },
  research: { title: 'newGroup.modeResearch', Icon: FlaskConical, hint: '查找证据、复核来源并撰写报告', enHint: 'Find evidence, check sources and write a report' },
} as const;

export function GroupModePicker({ mode, onChange, creating = false, saved }: {
  mode: OrchestrationMode;
  onChange: (next: OrchestrationMode) => void;
  creating?: boolean;
  saved?: OrchestrationMode;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const choices = groupModeChoices(mode);
  const category = choices[0];
  const options = GROUP_MODE_CHOICES.map(([value]) => {
    const { title, Icon, hint, enHint } = categories[value];
    return { value, label: t(title), Icon, hint: en ? enHint : hint };
  });
  function selectCategory(value: GroupMode) {
    if (value === category) return;
    // 预览其他类别后切回，保留已保存的验收、盲审等选项。
    onChange(saved && groupModeChoices(saved)[0] === value ? saved : value);
  }

  const method = mode === 'supervisor' ? 'leader' : mode;
  const methods = choices.filter(value => value !== 'supervisor').map(value => {
    const { label, description } = groupModeMeta(value, en);
    return { value, label, hint: description };
  });
  const label = en ? 'Method' : category === 'leader' ? '执行方式' : category === 'review' ? '评审方式' : '讨论方式';

  return <>
    {creating && <div role="group" aria-label={t('newGroup.workMode')} className="flex flex-wrap items-center gap-1.5">
      {options.map(({ value, label }) => <button key={value} type="button"
        aria-pressed={category === value} data-group-preset={value}
        className={`tc-list-item flex min-h-8 items-center rounded-md px-2.5 py-1.5 text-secondary${category === value ? ' is-active' : ''}`}
        onClick={() => selectCategory(value)}>{label}</button>)}
    </div>}
    <div className={creating ? 'flex flex-wrap items-center gap-2' : 'clab-setting-row flex-wrap'}>
      <div className="clab-setting-row__text">
        {!creating && <h3 className="clab-setting-row__heading">{en ? 'Collaboration mode' : '协作模式'}</h3>}
        <p className={creating ? 'text-secondary text-[var(--td-text-color-secondary)]' : 'clab-setting-row__hint'}>
          {groupModeMeta(mode, en).description}
        </p>
      </div>
      {(!creating || methods.length > 1) && <div className="clab-setting-row__control flex flex-wrap items-center gap-1.5">
        {!creating && <EnumSelect label={en ? 'Collaboration mode' : '协作模式'} size="compact" showHints
          value={category} options={options} onChange={selectCategory} triggerAttrs={{ 'data-orchestration-menu': '' }} />}
        {methods.length > 1 && <EnumSelect label={label} size="compact" showHints value={method} options={methods}
          onChange={next => onChange(next === 'leader' && saved === 'supervisor' ? saved : next)}
          triggerAttrs={{ 'data-group-method': '' }} />}
      </div>}
    </div>
    {method === 'leader' && <label className={`flex min-h-8 cursor-pointer items-center gap-2 text-secondary${creating ? '' : ' px-3.5 pb-2'}`}>
      <input type="checkbox" className="accent-[var(--td-brand-color)]" checked={mode === 'supervisor'}
        onChange={event => onChange(event.target.checked ? 'supervisor' : 'leader')} />
      {en ? 'Require independent verification' : '强制独立验收'}
    </label>}
  </>;
}
