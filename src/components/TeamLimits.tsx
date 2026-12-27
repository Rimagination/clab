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
  const [hasUsd, setHasUsd] = useState<boolean>();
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
  const showReserve = hasUsd ?? (view?.limits.usd != null);
  function usage(usd: number | null, tokens: number | null, estimate = false) {
    if (usd == null && tokens == null) return estimate ? (en ? 'No estimate yet' : '暂无估算') : (en ? 'Usage not reported' : '用量未上报');
    const parts = [];
    if (usd != null) parts.push(money(usd));
    else if (!estimate) parts.push(en ? 'Cost not reported' : '费用未上报');
    if (tokens != null) parts.push(tokens.toLocaleString() + ' Token');
    else if (!estimate) parts.push(en ? 'Tokens not reported' : 'Token 未上报');
    return parts.join(en ? ', ' : '，');
  }
  function field(name: 'concurrency' | 'calls' | 'tokens' | 'usd' | 'reserveUsd', label: string, max: number, currency = false) {
    return <label className="group-form-field">
      <span>{label}</span>
      <input type="number" name={name} defaultValue={view?.limits[name] ?? ''} min={currency ? 0.000001 : 1}
        max={max} step={currency ? 'any' : 1} required={name === 'concurrency'}
        disabled={name === 'reserveUsd' && !showReserve}
        onChange={name === 'usd' ? e => setHasUsd(e.target.valueAsNumber > 0) : undefined}
        placeholder={name === 'calls' ? String(view?.maxCalls) : name === 'reserveUsd' ? (en ? 'Optional' : '选填') : (en ? 'Host default' : '沿用主机设置')}
        className="tc-input w-full min-w-0" />
    </label>;
  }
  return <SettingDisclosure icon={Gauge} className="clab-setting-surface" label={en ? 'Run budget and scheduling' : '运行预算与调度'}
    hint={en ? 'Limit concurrency, calls and spending' : '限制并发、调用次数和费用'}
    onToggle={e => setOpen(e.currentTarget.open)}>
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
    {!view && !error && <p className="group-form-hint">{en ? 'Loading…' : '正在读取预算…'}</p>}
    {view && s && forecast && <form className="group-tool-form" onChange={() => setMessage('')}
      onSubmit={event => { event.preventDefault(); void save(event.currentTarget); }}>
      <dl className="group-budget-usage">
        <div><dt>{en ? 'This group' : '本群'}</dt>
          <dd>{s.sessionActive || s.sessionWaiting
            ? (en ? `${s.sessionActive} running, ${s.sessionWaiting} waiting` : `${s.sessionActive} 运行，${s.sessionWaiting} 排队`)
            : (en ? 'Idle' : '空闲')}</dd></div>
        <div><dt>{en ? 'Host' : '主机'}</dt>
          <dd>{s.active}/{s.effective} {en ? 'running, ' : '运行，'}{s.waiting} {en ? 'waiting, per agent' : '排队，单成员上限'} {s.perAgent}</dd></div>
        {latest && <div><dt>{en ? 'Last round' : '最近一轮'}</dt>
          <dd>{latest.calls} {en ? 'calls, ' : '次调用，'}{usage(latest.missingUSD ? null : latest.usd, latest.missingTokens ? null : latest.tokens)}</dd></div>}
        <div><dt>{en ? 'Estimate per round' : '预计每轮'}</dt><dd>{usage(forecast.usd, forecast.tokens, true)}</dd></div>
      </dl>
      <fieldset disabled={saving} className="group-form-grid group-form-section">
        {field('concurrency', en ? 'Group concurrency' : '本群并发数', 16)}
        {field('calls', en ? 'Calls per round' : '每轮调用上限', view.maxCalls)}
        {field('tokens', en ? 'Tokens per round' : '每轮 Token 上限', 100000000)}
        {field('usd', en ? 'USD per round' : '每轮费用上限（美元）', 100000, true)}
        <div hidden={!showReserve} className="col-span-full">
          {field('reserveUsd', en ? 'USD per call without history' : '缺少历史费用时，单次调用预估（美元）', 100000, true)}
        </div>
      </fieldset>
      <label className="group-form-check">
        <input type="checkbox" name="economy" defaultChecked={view.limits.economy} disabled={saving}
          className="accent-[var(--td-brand-color)]" />
        <span>{en ? 'Reduce concurrency at 75% usage' : '用量达到 75% 时减少并发'}
          <span className="clab-setting-row__hint block">{en ? 'Prefer less costly eligible agents for automatic assignment.' :
            '自动分工时，优先选择符合要求且用量较低的成员。'}</span></span>
      </label>
      <p className="group-form-hint">{en ?
        'Estimates use the median of complete reports in the last 10 rounds. Actual charges may be higher. Missing reports for capped usage pause further calls this round.' :
        '按最近 10 轮完整用量的中位数预估，实际费用可能更高。若设限项缺少回执，本轮会暂停后续调用。'}</p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="group-form-hint" role="status">{message}</span>
        <button type="submit" disabled={saving} className="tc-btn-brand">{en ? 'Save limits' : '保存预算'}</button>
      </div>
    </form>}
  </SettingDisclosure>;
}
