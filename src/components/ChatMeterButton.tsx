import { useEffect, useRef, useState } from 'react';
import { Activity, Coins, Gauge, Layers3, MessagesSquare, RefreshCw, Zap } from 'lucide-react';
import { jimengContacts, type JimengCredits } from '../../shared/jimeng';
import { formatTps, totalTps } from '../../shared/output-speed';
import type { ChatMeter, MemberMeter, UsageSum, WindowReading } from '../../shared/chat-meter';
import type { BackgroundTask } from '../hooks/useBackgroundTasks';
import type { RegisteredAgent, Session } from '../types';
import { api } from '../api';
import { composerUsage } from '../composerActions';
import { useTranslation } from '../i18n';
import { modelName } from '../modelPresentation';
import { FeatureDialog } from './FeatureDialog';
import './chat-meter.css';

const number = (n?: number) => n == null ? '—' : n.toLocaleString('en-US');
const short = (n: number) => n < 1000 ? String(n) : n < 1e6 ? +(n / 1000).toFixed(1) + 'k' : +(n / 1e6).toFixed(2) + 'M';
const money = (n?: number) => n == null ? '—' : n > 0 && n < .0001 ? '<$0.0001' : '$' + n.toFixed(n && n < .01 ? 4 : 2);
const percent = (n: number) => (n * 100).toLocaleString('en-US', { maximumFractionDigits: 1 }) + '%';
const costLabel = (s?: UsageSum) => s?.cost != null ? money(s.cost) : s?.estimated != null ? '≈' + money(s.estimated) : '';

function Ring({ ratio }: { ratio?: number }) {
  return <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4">
    <circle cx="10" cy="10" r="8" opacity=".2"/>
    {ratio != null && <circle cx="10" cy="10" r="8" pathLength="1" transform="rotate(-90 10 10)"
      strokeDasharray={Math.min(1, ratio) + ' 1'} stroke={ratio >= .9 ? 'var(--td-warning-color)' : 'currentColor'}/>}
  </svg>;
}

function Breakdown({ title, rows }: { title: string; rows: [string, number | undefined][] }) {
  const sum = rows.reduce((n, [,v]) => n + (v ?? 0), 0);
  if (!sum) return null;
  return <section>
    <h3>{title}</h3>
    <div className="cm-band" aria-hidden="true">{rows.map(([name,n], i) => n ?
      <span key={name} className={'cm-tone-' + i} style={{ flex: n }} /> : null)}</div>
    <div className="cm-legend">{rows.map(([name,n], i) => n == null ? null :
      <span key={name}><i className={'cm-tone-' + i}/>{name} <b>{number(n)}</b></span>)}</div>
  </section>;
}

function PersonalCredits({en}: {en: boolean}) {
  const [credits, setCredits] = useState<JimengCredits | null>();
  const [version, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setCredits(undefined);
    void api.get('/api/jimeng/credits', {signal:controller.signal}).then(async response => {
      const body = await response.json();
      if (!controller.signal.aborted) setCredits(response.ok && Number.isFinite(body.available) && Array.isArray(body.details) ? body : null);
    }).catch(() => { if (!controller.signal.aborted) setCredits(null); });
    return () => controller.abort();
  }, [version]);
  const label = en ? 'Refresh credits' : '刷新积分';
  const when = (time: number) => new Date(time).toLocaleString(en ? 'en-GB' : 'zh-CN', {
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23',
  });
  return <section data-jimeng-credits>
    <div className="cm-heading">
      <h3><Coins size={16}/>{en ? 'Jimeng personal credits' : '即梦个人积分'}</h3>
      <div className="cm-reading">
        {credits && <strong>{en ? 'Available ' : '余额 '}{number(credits.available)}</strong>}
        <button type="button" className="tc-pane-button" disabled={credits === undefined}
          title={label} aria-label={label} onClick={() => refresh(v => v+1)}><RefreshCw size={14}/></button>
      </div>
    </div>
    {credits === undefined ? <p>{en ? 'Loading…' : '正在读取积分…'}</p> : credits === null ?
      <p>{en ? 'Check your Jimeng sign-in and retry.' : '无法读取积分，请检查即梦登录状态后刷新。'}</p> :
      credits.details.length ? credits.details.map(bucket => <p key={bucket.expiresAt}>
        {en ? number(bucket.available) + ' credits expire ' + when(bucket.expiresAt)
          : number(bucket.available) + ' 积分将于 ' + when(bucket.expiresAt) + ' 到期'}
      </p>) : credits.available > 0 && <p>{en ? 'Expiry unavailable' : '即梦未提供到期时间'}</p>}
  </section>;
}

function Stats({ sum, en }: { sum: UsageSum; en: boolean }) {
  return <>
    <dl className="cm-stats">
      <div><dt>{en ? 'Total tokens' : '累计 Token'}</dt><dd>{number(sum.tokens)}</dd></div>
      <div><dt>{en ? 'Cache hit' : '缓存命中率'}</dt><dd>{sum.cacheBase ? percent((sum.cached ?? 0) / sum.cacheBase) : '—'}</dd></div>
      <div><dt>{en ? 'Reported cost' : '已报费用'}</dt><dd>{money(sum.cost)}</dd></div>
      {sum.estimated != null && <div><dt>{en ? 'OpenAI estimate' : 'OpenAI 估算'}</dt><dd>{money(sum.estimated)}</dd></div>}
      {sum.credits != null && <div><dt>Qoder Credits</dt><dd>{number(sum.credits)}</dd></div>}
    </dl>
    <p>{en ? `Token reports: ${sum.tokenReports}/${sum.calls} · Priced calls: ${sum.priced}/${sum.calls}`
      : `共 ${sum.calls} 次调用，${sum.tokenReports} 次有 Token 记录，${sum.priced} 次有费用数据。`}</p>
  </>;
}

function History({ member, en }: { member: MemberMeter; en: boolean }) {
  const [windowMode, setMode] = useState(true);
  const hasWindow = member.history.some(p => p.used != null);
  const useWindow = hasWindow && windowMode;
  const points = member.history.map(p => useWindow ? p.used : p.tokens);
  const peak = Math.max(0, ...points.map(n => n ?? 0));
  const max = Math.max(1, peak);
  const markPeak = peak > 0 && points.some((n, i) => n === peak && !member.history[i].compacted) && points.some(n => n != null && n < peak);
  if (!points.some(n => n != null) && !hasWindow) return null;
  return <section>
    <div className="cm-heading"><h3>{en ? 'Recent calls' : '近期调用'}</h3>
      {hasWindow && <div className="cm-mode">{[en ? 'Tokens' : '消耗', en ? 'Context' : '上下文'].map((label, i) =>
        <button key={label} type="button" className="tc-btn-ghost" aria-pressed={useWindow === !!i} onClick={() => setMode(!!i)}>{label}</button>)}</div>}</div>
    <div className="cm-chart">{points.map((n,i) => {
      const p = member.history[i];
      const tip = '#' + (member.calls - points.length + i + 1) + ' · ' + (p.model ? modelName(p.model) + ' · ' : '') + number(n) + ' Token' +
        (p.compacted ? en ? ' · Compacted' : ' · 已压缩' : '');
      return <span key={i} role="img" aria-label={tip} title={tip}>
        <i data-empty={n == null} data-peak={markPeak && n === peak} data-compacted={!!p.compacted} style={{height: (n ?? 0) / max * 100 + '%'}}/>
      </span>;
    })}</div>
    <div className="cm-heading"><p>#{member.calls - points.length + 1}</p>
      <p className={markPeak ? 'cm-peak' : undefined}>{points.some(n => n != null) ? (en ? 'Peak ' : '峰值 ') + number(peak) : en ? 'Not reported' : '未上报'}
        {member.history.some(p => p.compacted) && <span className="cm-key">{en ? 'Compaction' : '发生压缩'}</span>}</p><p>#{member.calls}</p></div>
  </section>;
}

interface Props {
  session: Session;
  busy: boolean;
  runs: BackgroundTask[];
  getAgent: (id: string) => RegisteredAgent | undefined;
}

export function ChatMeterButton({ session, busy, runs, getAgent }: Props) {
  const { locale, t } = useTranslation();
  const en = locale === 'en';
  const group = session.kind === 'group';
  const [open, setOpen] = useState(false);
  const [selected, select] = useState<string>();
  const [data, setData] = useState<ChatMeter>();
  const [failed, setFailed] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const lastMessage = session.messages.at(-1);
  const streaming = !!lastMessage?.isStreaming;
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await api.get('/api/sessions/' + encodeURIComponent(session.id) + '/turn-records/meter', { signal: controller.signal });
        if (!response.ok) throw Error();
        const next = await response.json() as ChatMeter;
        if (!Array.isArray(next?.members) || !next.total) throw Error();
        if (!controller.signal.aborted) { setData(next); setFailed(false); }
      } catch { if (!controller.signal.aborted) setFailed(true); }
    }
    void load();
    return () => controller.abort();
  }, [session.id, session.messages.length, busy, streaming, open]);
  useEffect(() => {
    const el = trigger.current, header = el?.closest('header');
    if (!el || !header) return;
    const observer = new ResizeObserver(([entry]) => {
      const w = entry.contentRect.width;
      el.dataset.width = w < 570 ? 'small' : w < 790 ? 'medium' : 'wide';
    });
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const title = en ? 'Context & usage' : '上下文与用量';
  const all = data?.members ?? [];
  const current = group ? all[0] : all.find(m => m.id === session.agentId) ?? (!session.agentId ? all[0] : undefined);
  const member = all.find(m => m.id === selected) ?? current;
  const sameModel = !session.model || !current?.requested || [current.requested, current.model].includes(session.model);
  const fallback = !group && !current?.last?.window && !streaming ? composerUsage(session).context : undefined;
  const activeWindow: WindowReading | undefined = !group && sameModel ?
    current?.last?.window ?? (fallback && { ...fallback, kind: 'native' }) : undefined;
  const reading = member === current && !group ? activeWindow : member?.last?.window;
  const ratio = reading?.size ? reading.used / reading.size : undefined;
  const parts = reading?.parts;
  const total = data?.total;
  const breakdown: [string, number | undefined][] = [];
  if (member) {
    if (member.cacheBase && member.input === member.cacheBase && member.cached != null) {
      breakdown.push([en ? 'Uncached input' : '未缓存输入', member.input - member.cached],
        [en ? 'Cached input' : '缓存读取', member.cached]);
    } else breakdown.push([en ? 'Input' : '输入', member.input]);
    breakdown.push([en ? 'Output' : '输出', member.generated]);
  }
  const live = totalTps(runs);
  const measured = busy || streaming || (!group && !sameModel) ? undefined :
    current ? current.speed : lastMessage?.role === 'assistant' && (!lastMessage.agentId || group || lastMessage.agentId === session.agentId)
      ? lastMessage.tokensPerSecond : undefined;
  const speed = formatTps(live ?? measured);
  const price = costLabel(total);
  const names = (id: string) => getAgent(id)?.name || id;
  const tip = [title, activeWindow && (activeWindow.kind === 'native' ? (en ? 'Used ' : '已用 ') : (en ? 'Last input ' : '上次输入 ')) +
    number(activeWindow.used) + (activeWindow.size ? ' / ' + number(activeWindow.size) : '') + ' Token',
    live ? t('chat.speed.estimate') : measured ? (en ? 'Last output ' : '最近输出 ') + speed : '',
    price && (total?.cost != null ? en ? 'Reported ' : '已报费用 ' : en ? 'Estimated ' : '估算费用 ') + price].filter(Boolean).join('\n');

  return <>
    <button type="button" ref={trigger} className="cm-trigger text-secondary" data-chat-meter
      aria-label={title} aria-haspopup="dialog" aria-expanded={open} title={tip} onClick={() => { select(undefined); setOpen(true); }}>
      {activeWindow?.size ? <Ring ratio={activeWindow.used / activeWindow.size}/> : <Gauge size={16} aria-hidden="true"/>}
      {activeWindow && <span className="cm-short">{activeWindow.kind === 'request' && activeWindow.size ? '≈' : ''}{activeWindow.size ? percent(activeWindow.used / activeWindow.size) : short(activeWindow.used)}</span>}
      {!activeWindow && !speed && !price && <span className="cm-short">{en ? 'Usage' : '用量'}</span>}
      {price && <span className="cm-price">{price}</span>}
      {speed && <span data-live-tps={live ? '' : undefined} className="cm-speed">{live ? '≈' : ''}{speed}</span>}
    </button>
    {open && <FeatureDialog title={title} width={620} onClose={() => setOpen(false)} closeOnOverlayClick anchor="data-chat-meter-dialog">
      <div className="cm-panel tc-scroll-fade">
        {jimengContacts(session).length > 0 && <PersonalCredits en={en}/>}
        <section>
          <div className="cm-heading"><h3><Activity size={16}/>{en ? 'Session' : '本会话'}</h3>
            {speed && <strong className="cm-reading"><Zap size={14}/>{live ? en ? 'Live ≈' : '实时 ≈' : en ? 'Last ' : '最近输出 '}{speed}</strong>}</div>
          {total?.calls ? <Stats sum={total} en={en}/> : !failed && <p>{data ? en ? 'No completed calls recorded.' : '暂无已完成的调用记录。' : en ? 'Loading…' : '正在读取用量…'}</p>}
          {failed && <p role="status">{en ? 'Usage unavailable. Reopen to retry.' : '暂时无法读取用量，重新打开可重试。'}</p>}
          {data?.suggestions && <p>{en ? 'Includes Clab suggestions' : '含 Clab 下一句建议'} · {number(data.suggestions.tokens)} Token {costLabel(data.suggestions)}</p>}
        </section>
        {(group || all.length > 1) && <section>
          <h3><MessagesSquare size={16}/>{group ? en ? 'Member windows' : '成员上下文' : en ? 'By agent' : '按 Agent 查看'}</h3>
          <div className="cm-members">
            <div className="cm-columns">{(en ? ['Agent / model', 'Used', 'Tokens', 'Cost', 'Speed'] : ['成员 / 模型', '占用', '累计用量', '费用', '输出速率']).map(label => <span key={label}>{label}</span>)}</div>
            {Array.from(new Set([...all.map(m => m.id), ...(group ? session.agentIds ?? [] : [])])).map(id => {
            const m = all.find(m => m.id === id), w = m?.last?.window;
            const rate = totalTps(runs.filter(r => r.agentId === id));
            return <button type="button" key={id} aria-pressed={member?.id === id} onClick={() => select(id)} disabled={!m}>
              <span><b>{names(id)}</b>{m?.model && <small>{modelName(m.model)}</small>}</span>
              <span>{w?.size ? (w.kind === 'request' ? '≈' : '') + percent(w.used / w.size) : '—'}</span>
              <span>{m?.tokens != null ? short(m.tokens) + ' Token' : '—'}</span>
              <span>{costLabel(m) || '—'}</span>
              <span>{rate ? '≈' + formatTps(rate) : formatTps(m?.speed) || '—'}</span>
            </button>;
          })}</div>
          {group && <p>{en ? 'Each agent has its own window. Live TPS sums simultaneous outputs.' : '每位成员独立使用上下文窗口。实时 TPS 合计当前正在输出的成员。'}</p>}
        </section>}
        <section>
          <div className="cm-heading"><h3><Layers3 size={16}/>{member && (group || all.length > 1) && names(member.id) + ' · '}
            {reading?.kind === 'request' ? en ? 'Last input' : '最近一次输入' : en ? 'Context window' : '上下文窗口'}</h3>
            {ratio != null && <strong className="cm-reading"><Ring ratio={ratio}/>{percent(ratio)}</strong>}</div>
          {reading ? <>
            {reading.size && <progress value={Math.min(reading.used,reading.size)} max={reading.size} aria-label={title}/>}
            <div className="cm-heading"><b>{number(reading.used)}{reading.size ? ' / ' + number(reading.size) : ''} Token</b>
              <p>{reading.size ? (en ? 'Remaining ' : '剩余 ') + number(Math.max(0, reading.size - reading.used)) : en ? 'Limit unavailable' : '未上报窗口上限'}</p></div>
            {reading.kind === 'request' && <p>{en ? 'Based on the latest request before output. Available space may change.' : '按上次请求的输入计算，未计入随后生成的回复及预留空间。'}</p>}
          </> : <p>{!group && !sameModel ? en ? 'Model changed. Waiting for a new report.' : '模型已切换，等待新模型返回用量。' :
            en ? 'No window report. Cumulative tokens do not indicate remaining context.' : '未收到窗口数据，无法从累计 Token 推算剩余空间。'}</p>}
          {!!member?.compactions && <p>{en ? 'Calls with native compaction' : '发生原生压缩的调用'} · {member.compactions}</p>}
          {member?.last?.trimmed && <p>{en ? 'Clab trimmed history for this request.' : 'Clab 已按窗口预算裁剪本次请求的历史记录。'}</p>}
        </section>
        {parts && <Breakdown title={en ? 'Clab input text · estimated tokens' : 'Clab 输入文本 · 估算 Token'} rows={[
          [en ? 'History' : '历史消息',parts.history], [en ? 'Current prompt' : '本轮提示',parts.prompt], [en ? 'System' : '系统指令',parts.system]]}/>}
        {member && <>
          <History key={member.id} member={member} en={en}/>
          <Breakdown title={(all.length > 1 ? names(member.id) + ' · ' : '') + (en ? 'Recorded tokens' : '累计用量明细')} rows={breakdown}/>
          {!!member.cacheBase && member.input !== member.cacheBase &&
            <p>{en ? 'Cached input (partial reports)' : '其中缓存读取（部分回执）'} · {number(member.cached)} Token</p>}
          {all.length > 1 && <Stats sum={member} en={en}/>}
          {member.model && <p>{en ? 'Last model' : '最近使用的模型'} · {modelName(member.model)}</p>}
        </>}
        <footer>{en ? 'TPS measures output tokens per second. Live values estimate the last 5 s. Missing data is shown as —.' :
          'TPS 表示每秒输出的 Token 数。实时值按近 5 秒正文估算，完成后按输出计数和计时计算。未上报的数值以 — 显示。'}
          {total?.estimated != null && <p>{en ? 'OpenAI estimates use standard text rates for uncached input, cached input and output. Excludes tool fees and discounts.' :
            'OpenAI 估算按标准文本单价分别计算未缓存输入、缓存读取和输出。未计工具费用、缓存写入及折扣，实际费用以账单为准。'}</p>}
        </footer>
      </div>
    </FeatureDialog>}
  </>;
}
