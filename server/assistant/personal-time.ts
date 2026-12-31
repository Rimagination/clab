import type { PersonalRepeat } from '../../shared/personal-agent.js';
import { nextDue } from './personal.js';

function numberOf(text: string) {
  if (/^\d+$/.test(text)) return Number(text);
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s.replace('两', '二'));
  if (/^[零一二三四五六七八九两]$/.test(text)) return digit(text);
  const parts = text.match(/^([一二]?)十([一二三四五六七八九]?)$/);
  return parts ? (parts[1] ? digit(parts[1]) : 1) * 10 + (parts[2] ? digit(parts[2]) : 0) : NaN;
}

// Parse a bounded time expression, never guess a day when today's specified time has passed.
export function personalTime(raw: string, now: number): { due: number; repeat: PersonalRepeat } | undefined {
  const input = raw.normalize('NFKC').replace(/\s/g, '').replace(/^半小时后$/, '30分钟后')
    .replace(/^明早/, '明天早上').replace(/^明晚/, '明天晚上').replace(/^今晚/, '今天晚上')
    .replace(/^工作日/, '每个工作日');
  const delay = input.match(/^([一二两三四五六七八九十\d]+)(分钟|小时|天)后$/);
  if (delay) {
    const amount = numberOf(delay[1]);
    if (!(amount > 0)) return;
    return { due: now + amount * (delay[2] === '分钟' ? 60000 : delay[2] === '小时' ? 3600000 : 86400000), repeat: 'once' };
  }
  const parts = input.match(/^(今天|明天|后天|每天|每个?工作日|(?:下|每|本)?(?:周|星期)[一二三四五六日天]|\d{4}-\d{1,2}-\d{1,2})?(凌晨|早上|上午|中午|下午|晚上)?([零一二两三四五六七八九十\d]+)(?:点(半|\d{1,2}分?)?|:(\d{2}))$/);
  if (!parts) return;
  const [, day = '', period, hourText, suffix, minutes] = parts;
  let hour = numberOf(hourText);
  const minute = suffix === '半' ? 30 : Number(minutes ?? suffix?.replace('分', '') ?? 0);
  if (hour > 23 || minute > 59 || !Number.isFinite(hour) || period && hour > 12) return;
  if (period && /下午|晚上|中午/.test(period) && hour < 12 && !(period === '中午' && hour === 11)) hour += 12;
  if (hour === 12 && period === '凌晨') hour = 0;
  const date = new Date(now);
  date.setHours(hour, minute, 0, 0);
  const repeat = day === '每天' ? 'daily' : day.endsWith('工作日') ? 'weekdays' : day.startsWith('每') ? 'weekly' : 'once';
  if (day.includes('-')) {
    const [year, month, d] = day.split('-').map(Number);
    date.setFullYear(year, month - 1, d);
    if (date.getMonth() !== month - 1 || date.getDate() !== d) return;
  } else if (/周|星期/.test(day)) {
    const weekday = '一二三四五六日'.indexOf(day.slice(-1).replace('天', '日'));
    let delta = weekday - (date.getDay() + 6) % 7;
    if (day.startsWith('下') || (!day.startsWith('本') && (delta < 0 || !delta && +date <= now))) delta += 7;
    date.setDate(date.getDate() + delta);
  } else if (repeat !== 'once') {
    return { due: nextDue(+date, repeat, now)!, repeat };
  } else if (day === '明天' || day === '后天') date.setDate(date.getDate() + (day === '明天' ? 1 : 2));
  if (date.getHours() !== hour) return;
  return { due: +date, repeat };
}
