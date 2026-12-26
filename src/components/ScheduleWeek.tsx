import { useState } from 'react';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

const week = [1, 2, 3, 4, 5, 6, 0];

// Only edit expressions the picker can round-trip. Keep arbitrary Cron schedules intact.
function readWeek(cron: string) {
  const match = /^(\d\d?) (\d\d?) \* \* (\*|1-5|[0-6](?:,[0-6])*)$/.exec(cron.trim());
  if (!match || +match[1] > 59 || +match[2] > 23) return;
  const days = match[3] === '*' ? week : match[3] === '1-5' ? week.slice(0, 5) : match[3].split(',').map(Number);
  return { days, time: match[2].padStart(2, '0') + ':' + match[1].padStart(2, '0') };
}

function expression(days: number[], time: string) {
  const [hour, minute] = time.split(':').map(Number);
  const ordered = week.filter(day => days.includes(day));
  const field = ordered.length === 7 ? '*' : ordered.join(',') === '1,2,3,4,5' ? '1-5' : ordered.join(',');
  return [minute, hour, '*', '*', field].join(' ');
}

function weekdays(locale: string, format: 'short' | 'narrow') {
  const formatter = new Intl.DateTimeFormat(locale, { weekday: format });
  return week.map(day => formatter.format(new Date(2024, 0, 7 + day)));
}

export function scheduleLabel(cron: string, locale: string) {
  const parsed = readWeek(cron);
  if (!parsed) return cron === '0 9,18 * * *' ? (locale === 'en' ? 'Daily 09:00, 18:00' : '每天 09:00、18:00') : cron;
  const { days, time } = parsed;
  const en = locale === 'en';
  const label = days.length === 7 ? (en ? 'Daily' : '每天')
    : days.join(',') === '1,2,3,4,5' ? (en ? 'Weekdays' : '工作日')
    : weekdays(locale, 'short').filter((_, i) => days.includes(week[i])).join(en ? ', ' : '、');
  return label + ' ' + time;
}

export function ScheduleWeek({ cron, onChange }: { cron: string; onChange: (value: string) => void }) {
  const { t, locale } = useTranslation();
  const parsed = readWeek(cron);
  const [custom, setCustom] = useState(!parsed);
  const names = weekdays(locale, 'short');
  return <>
    {!custom && parsed ? <>
      <div className="schedule-time-line">
        <label htmlFor="schedule-clock">{t('sched.clock')}</label>
        <input id="schedule-clock" className="tc-input" type="time" value={parsed.time}
          onChange={e => { if (e.target.value) onChange(expression(parsed.days, e.target.value)); }} />
      </div>
      <div className="schedule-week" role="group" aria-label={t('sched.days')}>
        {weekdays(locale, 'narrow').map((day, index) => {
          const code = week[index];
          const active = parsed.days.includes(code);
          return <button key={code} type="button" aria-label={names[index]} title={names[index]}
            aria-pressed={active} disabled={active && parsed.days.length === 1}
            onClick={() => onChange(expression(active ? parsed.days.filter(d => d !== code) : [...parsed.days, code], parsed.time))}>
            {day}
          </button>;
        })}
      </div>
      <div className="schedule-quick-times">
        <CompactButton variant="text" onClick={() => onChange(expression(week.slice(0, 5), parsed.time))}>{t('sched.weekdays')}</CompactButton>
        <CompactButton variant="text" onClick={() => onChange(expression(week, parsed.time))}>{t('sched.daily')}</CompactButton>
        <CompactButton variant="text" onClick={() => setCustom(true)}>{t('sched.custom')}</CompactButton>
      </div>
    </> : <>
      <label className="schedule-field">{t('sched.cron')}
        <input className="tc-input font-mono" spellCheck={false} value={cron}
          onChange={event => onChange(event.currentTarget.value)} data-schedule-cron />
      </label>
      <div className="schedule-quick-times">
        <CompactButton variant="text" onClick={() => { if (!parsed) onChange('0 9 * * 1-5'); setCustom(false); }}>
          {parsed ? t('sched.days') : t('sched.presetWeekday')}
        </CompactButton>
        <CompactButton variant="text" onClick={() => onChange('0 9,18 * * *')}>{t('sched.presetTwice')}</CompactButton>
      </div>
    </>}
  </>;
}
