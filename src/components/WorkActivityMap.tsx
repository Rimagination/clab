import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { WorkActivityDay } from '../../shared/work-activity';
import { api } from '../api';
import { useTranslation } from '../i18n';
import './work-activity.css';

const dateFor = (day: string) => new Date(day + 'T00:00:00Z');
const activityCount = (day: WorkActivityDay) => day.userMessages + day.completedRuns;
const daySteps: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 };

// Anchor the curve to a typical active day so one exceptional peak doesn't
// wash out the rest of the calendar. Reserve the neutral background for zero.
function activityScale(days: WorkActivityDay[]) {
  const counts = days.map(activityCount).filter(n => n > 0).sort((a, b) => a - b);
  if (!counts.length) return { peak: 0, intensity: () => '0%' };
  const peak = counts[counts.length - 1];
  const middle = (counts.length - 1) / 2;
  const median = (counts[Math.floor(middle)] + counts[Math.ceil(middle)]) / 2;
  const peakWeight = peak / (peak + median);
  function intensity(count: number) {
    if (!count) return '0%';
    const weight = (count / (count + median)) / peakWeight;
    return `${10 + 90 * weight}%`;
  }
  return { peak, intensity };
}

function ActivityStats({ items }: { items: [string, number][] }) {
  const { locale } = useTranslation();
  const format = new Intl.NumberFormat(locale);
  return (
    <dl className="work-activity-stats">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{format.format(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

function ActivityCalendar({ days }: { days: WorkActivityDay[] }) {
  const { t, locale } = useTranslation();
  const [selectedDate, setSelectedDate] = useState<string>();
  const cells = useRef<(HTMLButtonElement | null)[]>([]);
  const scale = activityScale(days);
  const legend = t('attention.activityScale', { max: new Intl.NumberFormat(locale).format(scale.peak) });
  const summary = days.reduce((stats, day) => ({
    active: stats.active + Number(activityCount(day) > 0),
    messages: stats.messages + day.userMessages,
    runs: stats.runs + day.completedRuns,
  }), { active: 0, messages: 0, runs: 0 });
  const selected = days.find(day => day.date === selectedDate) ??
    [...days].reverse().find(day => activityCount(day) > 0) ?? days[days.length - 1];
  const first = dateFor(days[0].date);
  const offset = (first.getUTCDay() + 6) % 7;
  const weeks = Math.ceil((offset + days.length) / 7);
  const month = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const fullDate = new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'short', day: 'numeric', weekday: 'short', timeZone: 'UTC',
  });
  const range = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const positions = days.map((day, index) => ({
    day, date: dateFor(day.date), column: Math.floor((index + offset) / 7) + 2, row: (index + offset) % 7 + 2,
  }));

  function moveSelection(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = daySteps[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = index + step;
    if (!days[next]) return;
    setSelectedDate(days[next].date);
    cells.current[next]?.focus();
  }

  return (
    <>
      <ActivityStats items={[
        [t('attention.activeDays'), summary.active],
        [t('attention.userMessages'), summary.messages],
        [t('attention.completedRuns'), summary.runs],
      ]} />
      <div className="work-activity-calendar">
        <div className="work-activity-calendar-head">
          <span>{range.format(first)} – {range.format(dateFor(days[days.length - 1].date))}</span>
          <div className="work-activity-legend" role="img" aria-label={legend} title={legend}>
            <span>{t('attention.activityLow')}</span>
            <i aria-hidden="true" />
            <span>{t('attention.activityHigh')}</span>
          </div>
        </div>
        <div className="work-activity-grid" role="group" aria-label={t('attention.activity')}
          style={{ gridTemplateColumns: `max-content repeat(${weeks}, minmax(0, 1fr))` }}>
          {[0, 2, 4].map(day => (
            <span className="work-activity-weekday" key={day} aria-hidden="true" style={{ gridRow: day + 2 }}>
              {weekday.format(new Date(Date.UTC(2024, 0, day + 1)))}
            </span>
          ))}
          {positions.map(({ day, date, column }, index) => (index === 0 || date.getUTCDate() === 1 && column > 2) && (
            <span key={day.date} className="work-activity-month" aria-hidden="true" style={{ gridColumn: column }}>
              {month.format(date)}
            </span>
          ))}
          {positions.map(({ day, date, column, row }, index) => {
            const dateLabel = fullDate.format(date);
            const label = t('attention.activityDay', { date: dateLabel, messages: day.userMessages, runs: day.completedRuns });
            const active = selected.date === day.date;
            return (
              <button key={day.date} type="button" data-activity-date={day.date}
                style={{ gridColumn: column, gridRow: row, '--activity-intensity': scale.intensity(activityCount(day)) } as CSSProperties}
                title={label} aria-label={label} aria-pressed={active} tabIndex={active ? 0 : -1}
                ref={button => { cells.current[index] = button; }}
                onKeyDown={event => moveSelection(event, index)} onClick={() => setSelectedDate(day.date)} />
            );
          })}
        </div>
        <div className="work-activity-day" aria-live="polite" aria-atomic="true">
          <time dateTime={selected.date}>{fullDate.format(dateFor(selected.date))}</time>
          <ActivityStats items={[
            [t('attention.userMessages'), selected.userMessages],
            [t('attention.completedRuns'), selected.completedRuns],
            [t('attention.activeSessions'), selected.activeSessions],
          ]} />
        </div>
      </div>
    </>
  );
}

export function WorkActivityMap() {
  const { t } = useTranslation();
  const [days, setDays] = useState<WorkActivityDay[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void api.get('/api/metrics/activity', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Activity request failed');
      const data = await response.json();
      if (!Array.isArray(data.days) || !data.days.length) throw new Error('Missing activity dates');
      if (!controller.signal.aborted) setDays(data.days);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [attempt]);

  return (
    <section className="work-activity" data-work-activity aria-label={t('attention.activity')}>
      <div className="work-activity-header">
        <h2>{t('attention.activity')}</h2>
        <span>{t('attention.activityRange')}</span>
      </div>
      {days ? <ActivityCalendar days={days} /> : failed ? (
        <div className="work-activity-status" role="status">
          {t('attention.activityError')}
          <button type="button" className="tc-btn-secondary" onClick={() => {
            setFailed(false);
            setAttempt(count => count + 1);
          }}>{t('attention.activityRetry')}</button>
        </div>
      ) : <p className="work-activity-status" role="status">{t('attention.activityLoading')}</p>}
    </section>
  );
}
