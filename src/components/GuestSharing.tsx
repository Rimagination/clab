import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Users } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { MessagePlugin } from 'tdesign-react';
import type { GuestList, GuestReview, GuestShare } from '../../shared/guest';
import { api } from '../api';
import { copyText } from '../clipboard';
import { useTranslation } from '../i18n';
import { useOverflowY } from '../hooks/useOverflowY';
import { FeatureDialog } from './FeatureDialog';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';

const base = '/api/remote-access/guests';
let snapshot: GuestList | undefined;
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
export const useGuestList = () => useSyncExternalStore(subscribe, () => snapshot);
export const openGuest = (id: string) => window.dispatchEvent(new CustomEvent('clab:guest', { detail: id }));
const refresh = () => window.dispatchEvent(new Event('clab:guest-refresh'));
const post = (path: string, body: unknown) => api.post(base + path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export function GuestController({ title, onUpdated }: { title: (id: string) => string; onUpdated: (id: string) => void }) {
  const [id, setId] = useState('');
  const list = useGuestList();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let pending: AbortController | undefined;
    const sync = async () => {
      clearTimeout(timer);
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      try {
        const response = await api.get(base, { signal, cache: 'no-store' });
        if (!response.ok) throw new Error();
        const next = await response.json() as GuestList;
        if (!signal.aborted && Array.isArray(next?.shares) && JSON.stringify(snapshot) !== JSON.stringify(next)) {
          snapshot = next;
          for (const notify of listeners) notify();
        }
      } catch { /* A disabled host or a disconnected window must not block chat. */ }
      if (!signal.aborted) timer = setTimeout(sync, snapshot?.shares.length ? 2500 : 20000);
    };
    const open = (event: Event) => { setId((event as CustomEvent<string>).detail); void sync(); };
    window.addEventListener('clab:guest', open);
    window.addEventListener('clab:guest-refresh', sync);
    window.addEventListener('focus', sync);
    void sync();
    return () => {
      clearTimeout(timer); pending?.abort();
      window.removeEventListener('clab:guest', open);
      window.removeEventListener('clab:guest-refresh', sync);
      window.removeEventListener('focus', sync);
    };
  }, []);
  if (!id) return null;
  return <GuestDialog key={id} id={id} title={title(id)} list={list} onClose={() => setId('')} onUpdated={onUpdated} />;
}

export function GuestNotice({ sessionId, pendingOnly, title }: {
  sessionId?: string; pendingOnly?: boolean; title?: (id: string) => string;
}) {
  const list = useGuestList();
  const { locale } = useTranslation();
  const en = locale === 'en';
  const rows = list?.shares.filter(item => (!sessionId || sessionId === item.sessionId) && (!pendingOnly || item.pending));
  if (!rows?.length) return null;
  return <div className="shrink-0 px-3 py-1" data-guest-notice>
    {rows.map(row => <button key={row.id} type="button" className="tc-list-item flex min-h-8 w-full items-center gap-2 px-2 text-left text-secondary"
      onClick={() => openGuest(row.sessionId)}>
      <Users size={14} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{[title?.(row.sessionId), row.name ? (en ? 'Guest ' : '访客 ') + row.name :
        en ? 'Waiting for guest' : '等待访客加入'].filter(Boolean).join('  ')}</span>
      <span className="shrink-0 font-medium">{row.pending ? (en ? 'Review ' : '待审核 ') + row.pending : en ? 'Manage sharing' : '管理分享'}</span>
    </button>)}
  </div>;
}

function GuestDialog({ id, title, list, onClose, onUpdated }: { id: string; title: string; list?: GuestList;
  onClose: () => void; onUpdated: (id: string) => void }) {
  const navigate = useNavigate();
  const { locale } = useTranslation();
  const en = locale === 'en';
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  const share = list?.shares.find(s => s.sessionId === id);
  const [invitation, setInvitation] = useState<{ share: GuestShare; url: string }>();
  const [minutes, setMinutes] = useState('60');
  const [history, setHistory] = useState(false);
  const [allow, setAllow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState('');
  const [proposals, setProposals] = useState<{ id: string; requests: GuestReview[] }>();
  const [reload, setReload] = useState(0);
  const guard = useRef(false);
  const url = share && !share.name && share.id === invitation?.share.id ? invitation.url : '';
  const failure = en ? 'Action failed. Check the connection and refresh.' : '操作未完成，请检查连接后刷新。';
  useEffect(() => {
    if (!share?.pending) { setProposals(undefined); return; }
    const controller = new AbortController();
    void api.get(base + '/' + share.id, { signal: controller.signal, cache: 'no-store' }).then(async res => {
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!controller.signal.aborted) setProposals({ id: share.id, requests: data.requests });
    }).catch(() => { if (!controller.signal.aborted) setError(failure); });
    return () => controller.abort();
  }, [share?.id, share?.pending, share?.latestRequest, reload, failure]);
  const reloadAll = () => { refresh(); setReload(n => n + 1); };
  async function act(kind: 'send' | 'dismiss' | 'create' | 'revoke', request?: string) {
    if (guard.current) return;
    guard.current = true; setBusy(true); setError('');
    try {
      const res = kind === 'create' ? await post('', { sessionId: id, minutes: Number(minutes), history, allowRequests: allow, replace: share?.id })
        : kind === 'revoke' ? await api.delete(base + '/' + share!.id)
        : await post('/' + share!.id + '/' + request + '/' + kind, {});
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(!en && data.error ? data.error : failure); return;
      }
      if (kind === 'create') { setInvitation(await res.json()); setReplacing(false); }
      if (kind === 'revoke') { setInvitation(undefined); onClose(); }
      if (kind === 'dismiss' || kind === 'send') setProposals(old => old && ({ ...old, requests: old.requests.filter(r => r.id !== request) }));
      if (kind === 'send') {
        // Drain the ordinary SSE turn even if the review panel closes.
        void res.body?.pipeTo(new WritableStream()).catch(() => {}).finally(() => { onUpdated(id); reloadAll(); });
        onUpdated(id); onClose();
      }
    } catch { setError(failure); }
    finally { guard.current = false; setBusy(false); reloadAll(); }
  }
  const settings = !share || replacing;
  return <FeatureDialog anchor="data-guest-owner" title={en ? 'Share with a guest' : '访客分享'} subtitle={title}
    width={580} height={550} onClose={onClose}>
    <div className="clab-feature-body tc-scroll-fade min-h-0 flex-1 space-y-3 text-body" ref={ref} data-fade={overflowing ? '1' : undefined}>
      {share && <>
        <div className="tc-card space-y-2 p-3">
          <p className="font-medium">{share.name ? (en ? 'Guest ' : '访客 ') + share.name : en ? 'Waiting for guest' : '等待访客加入'}</p>
          <p className="tc-hint">{share.allowRequests ? en ? 'Requests need approval' : '逐条审核请求' : en ? 'Read only' : '只读'}
            {share.history ? en ? ', includes history' : '，含历史消息' : en ? ', new messages only' : '，仅新消息'}{en ? ', expires ' : '，到期时间 '}
            {new Date(share.expiresAt).toLocaleString(locale)}</p>
          {url && <div className="flex min-w-0 flex-wrap items-center gap-2">
            <input data-guest-url className="tc-input h-8 min-w-0 flex-1 px-2 text-secondary" readOnly value={url}
              aria-label={en ? 'Guest link' : '访客链接'} onFocus={e => e.currentTarget.select()} />
            <button type="button" className="tc-btn-secondary" onClick={async () => {
              if (await copyText(url)) void MessagePlugin.success(en ? 'Copied' : '已复制链接'); else setError(failure);
            }}>{en ? 'Copy link' : '复制链接'}</button>
          </div>}
          {!share.name && <p className="tc-hint">{en ? 'Send to one person only. The link is shown once.' : '链接只显示一次，只发给一人。请通过其他渠道核对访客姓名。'}</p>}
        </div>
        {proposals?.id === share.id && proposals.requests.map(r => <article key={r.id} data-guest-review className="tc-card space-y-2 p-3">
          <h3 className="font-medium">{en ? 'Guest request' : '访客请求'} {new Date(r.at).toLocaleTimeString(locale)}</h3>
          <p className="whitespace-pre-wrap break-words" dir="auto">{r.text}</p>
          {r.files.map((file, i) => <div key={i} className="space-y-1">
            <p className="break-all text-secondary">{file.name} ({file.bytes} B)</p>
            {file.type.startsWith('image/') ? <img src={'data:' + file.type + ';base64,' + file.data} alt={file.name} className="max-h-64 max-w-full object-contain" /> :
              <pre className="whitespace-pre-wrap break-words text-secondary">{new TextDecoder().decode(Uint8Array.from(atob(file.data), ch => ch.charCodeAt(0)))}</pre>}
          </div>)}
          <p className="tc-hint">{en ? 'Review the full request and files. Sending starts a turn in this chat.' : '请核对正文和附件。确认发送后会在当前会话执行一轮任务。'}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="tc-btn-secondary" disabled={busy || r.sending} onClick={() => void act('dismiss', r.id)}>{en ? 'Dismiss' : '驳回'}</button>
            <button type="button" className="tc-btn-brand" disabled={busy || r.sending} onClick={() => void act('send', r.id)}>{en ? 'Approve and send' : '确认并发送'}</button>
          </div>
        </article>)}
      </>}
      {settings && (list?.origin ? <>
        <p>{en ? 'One browser can view this conversation while the host is online. Guest access ends on archive, restart or revocation.' :
          '仅一个浏览器可以查看本会话。原主机需保持在线，归档、重启服务或停止分享后链接失效。'}</p>
        <div className="clab-setting-row">
          <span className="clab-setting-row__text">{en ? 'Expires in' : '有效期'}</span>
          <EnumSelect label={en ? 'Expires in' : '有效期'} value={minutes} onChange={setMinutes} options={[
            { value: '15', label: en ? '15 minutes' : '15 分钟' }, { value: '60', label: en ? '1 hour' : '1 小时' },
            { value: '1440', label: en ? '24 hours' : '24 小时' }]} />
        </div>
        <label className="flex min-h-8 items-center gap-2"><input type="checkbox" checked={history} onChange={e => setHistory(e.target.checked)} />
          {en ? 'Include recent history (up to 100 messages)' : '包含最近的历史消息（最多 100 条）'}</label>
        <label className="flex min-h-8 items-center gap-2"><input type="checkbox" checked={allow} onChange={e => setAllow(e.target.checked)} />
          {en ? 'Let the guest submit requests for my review' : '允许访客提交请求，由我逐条审核'}</label>
        <p className="tc-hint">{en ? 'Only message text and activity are shared. Review for sensitive information first. No file browsing, tool output or access to other chats.' :
          '仅分享消息正文和运行状态，正文仍可能包含敏感信息。请先检查会话。访客不能查看其他会话、工具记录或浏览文件。'}</p>
        <p className="tc-hint break-all">{en ? 'Access address ' : '访问地址 '}{list.origin}
          {list.origin.startsWith('http:') ? en ? ' (local forwarding only)' : '（仅限本机或已有安全转发）' : ''}</p>
        {replacing && <p role="alert">{en ? 'Replacing the link disconnects the current guest and clears pending requests.' : '重新生成会断开当前访客并清除待审请求。'}</p>}
      </> : <p>{en ? 'Enable a remote access address in Settings first. Sharing will not start a connection for you.' :
        '请先在设置中启用远程访问地址。分享不会自动建立连接。'}</p>)}
    </div>
    <div className="clab-feature-footer flex-wrap">
      {error && <p role="alert" className="clab-feature-status w-full">{error}</p>}
      <CompactButton variant="text" theme="default" disabled={busy} onClick={reloadAll}>{en ? 'Refresh' : '刷新'}</CompactButton>
      {share && <button type="button" className="tc-btn-secondary" data-guest-stop disabled={busy} onClick={() => void act('revoke')}>{en ? 'Stop sharing' : '停止分享'}</button>}
      {share && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setReplacing(!replacing)}>
        {replacing ? en ? 'Cancel' : '取消' : en ? 'Replace link' : '重新生成'}</button>}
      {settings && (list?.origin ? <button type="button" className="tc-btn-brand" data-guest-create disabled={busy} onClick={() => void act('create')}>
        {replacing ? en ? 'Confirm replacement' : '确认替换' : en ? 'Create guest link' : '生成访客链接'}</button>
        : <button type="button" className="tc-btn-brand" onClick={() => { onClose(); navigate('/settings?section=collab'); }}>
          {en ? 'Remote access' : '打开远程访问'}</button>)}
    </div>
  </FeatureDialog>;
}
