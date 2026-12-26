import { useEffect, useRef, useState } from 'react';
import { Gauge } from 'lucide-react';
import type { TeamLimitView } from '../../shared/team-limits';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { SettingDisclosure } from './SettingDisclosure';

const money = (n: number) => '$' + Number(n.toFixed(6));

export function TeamLimits({ sessionId }: { sessionId: string }) {
  const { locale } = useTranslation();
  const en = locale === 'en';
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [view, setView] = useState<TeamLimitView>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const version = useRef(0);
  const path = '/api/team-limits/' + encodeURIComponent(sessionId);
  useEffect(() => {
    if (!open || saving) return;
    let timer: number | undefined;
    const request = ++version.current;
    async function load() {
      try {
        const response = await api.get(path);
        if (!response.ok) throw new Error();
        const next = await response.json();
        if (request === version.current) setView(next);
      } catch {
        if (request === version.current) setError(en ? 'Unable to read limits.' : '无法读取预算设置。');
      }
      if (request === version.current) timer = window.setTimeout(load, 5000);
    }
    void load();
    return () => { version.current++; window.clearTimeout(timer); };
  }, [path, open, saving, en]);

  async function save(form: HTMLFormElement) {
    const data = new FormData(form);
    const value = (name: string) => data.get(name) ? Number(data.get(name)) : null;
    const usd = value('usd');
    setMessage('');
    setError('');
    setSaving(true);
    try {
      const response = await api.put(path, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ concurrency: value('concurrency'), calls: value('calls'), tokens: value('tokens'),
          usd, reserveUsd: usd ? value('reserveUsd') : null, economy: data.has('economy') }),
      });
      if (!response.ok) throw new Error();
      setView(await response.json());
      if (!usd) (form.elements.namedItem('reserveUsd') as HTMLInputElement).value = '';
      setMessage(en ? 'Saved. Applies on the next run.' : '已保存，下次启动或续跑时生效。');
    } catch {
      setError(en ? 'Check the limits and the per-call estimate.' : '保存失败，请检查各项限额和单次费用预估。');
    } finally { setSaving(false); }
  }

  const { scheduler: s, forecast, latest } = view ?? {};
  const unknown = en ? 'unknown' : '未知';
  function field(name: 'concurrency' | 'calls' | 'tokens' | 'usd' | 'reserveUsd', label: string, max: number, currency = false) {
    return <label className="block min-w-0 space-y-1">
      <span>{label}</span>
      <input type="number" name={name} defaultValue={view?.limits[name] ?? ''} min={currency ? 0.000001 : 1}
        max={max} step={currency ? 'any' : 1} required={name === 'concurrency'}
        placeholder={name === 'calls' ? String(view?.maxCalls) : undefined}
        className="tc-input h-8 w-full min-w-0 px-2 text-body" />
    </label>;
  }
  return <SettingDisclosure icon={Gauge} className="clab-setting-surface" label={en ? 'Run budget and scheduling' : '运行预算与调度'}
    onToggle={e => setOpen(e.currentTarget.open)}>
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
    {view && s && forecast && <form className="space-y-3 text-secondary" onChange={() => setMessage('')}
      onSubmit={event => { event.preventDefault(); void save(event.currentTarget); }}>
      <div className="space-y-1 text-[var(--td-text-color-secondary)]" aria-live="off">
        <p>{en ? 'This group' : '本群'} {s.sessionActive} {en ? 'running,' : '运行，'}{s.sessionWaiting} {en ? 'waiting' : '排队'}</p>
        <p>{en ? 'Host' : '主机'} {s.active}/{s.effective} {en ? 'running,' : '运行，'}{s.waiting} {en ? 'waiting' : '排队'}
          {en ? ' (per agent ' : '（单成员上限 '}{s.perAgent}{en ? ')' : '）'}</p>
        {latest && <p>{en ? 'Latest round' : '最近一轮'} {latest.calls} {en ? 'calls, ' : '次，'}
          {latest.missingUSD ? unknown : money(latest.usd)} / {latest.missingTokens ? unknown : latest.tokens} Token</p>}
        <p>{en ? 'Estimated per round' : '预计每轮'} {forecast.usd === null ? unknown : money(forecast.usd)} / {forecast.tokens ?? unknown} Token</p>
        <p>{en ? 'Median of reported usage in the last 10 rounds. Blank limits use host defaults.' :
          '按最近 10 轮中有完整回执的用量取中位数。限额留空沿用主机默认值。'}</p>
      </div>
      <fieldset disabled={saving} className="grid min-w-0 grid-cols-2 gap-2">
        {field('concurrency', en ? 'Group concurrency' : '本群并发数', 16)}
        {field('calls', en ? 'Calls per round' : '每轮调用次数', view.maxCalls)}
        {field('tokens', en ? 'Tokens per round' : '每轮 Token', 100000000)}
        {field('usd', en ? 'USD per round' : '每轮美元额度', 100000, true)}
        {field('reserveUsd', en ? 'USD per call if unknown' : '无历史时每次预估美元', 100000, true)}
      </fieldset>
      <p className="text-[var(--td-text-color-secondary)]">{en ?
        'Calls are admitted by estimated usage. Actual charges may exceed the estimate. Missing receipts pause further calls for capped units.' :
        '调用前按预估用量检查，实际费用可能超出预估。受限项目缺少回执时，暂停本轮后续调用。'}</p>
      <label className="flex items-start gap-2">
        <input type="checkbox" name="economy" defaultChecked={view.limits.economy} disabled={saving}
          className="mt-0.5 shrink-0 accent-[var(--td-brand-color)]" />
        <span>{en ? 'At 75% usage, reduce concurrency and prefer less costly eligible agents.' :
          '达到 75% 用量时减少并发，自动分工优先选择符合要求且用量较低的成员。'}</span>
      </label>
      <div className="flex items-center justify-end gap-2">
        <span role="status">{message}</span>
        <button type="submit" disabled={saving} className="tc-btn-brand">{en ? 'Save limits' : '保存预算'}</button>
      </div>
    </form>}
  </SettingDisclosure>;
}
