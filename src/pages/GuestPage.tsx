import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Clock3, Languages, LogOut, MessageSquare, Paperclip, Send, X } from 'lucide-react';
import { v4 as uuid } from 'uuid';
import type { GuestUpload, GuestView } from '../../shared/guest';
import { useTheme } from '../hooks/useTheme';
import { useTranslation } from '../i18n';
import './guest.css';

// Capture once, outside React's strict-mode remount. Never persist or forward the fragment.
const shareId = /^\/guest\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\/?$/i.exec(location.pathname)?.[1];
const fragment = new URLSearchParams(location.hash.slice(1));
let invite = fragment.get('invite') ?? '';
fragment.delete('invite');
if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);

const endpoint = '/api/guest/' + shareId;
const strings = {
  zh: {
    guest: '访客', join: '加入会话', name: '显示名', prompt: '请输入主人能认出的名字。',
    unavailable: '无法访问此会话', expired: '邀请无效或已过期。请联系主人获取新链接。',
    loading: '正在连接…', offline: '暂时无法连接', retry: '重新连接', leave: '离开', left: '已离开会话',
    close: '现在可以关闭此页面。', failed: '操作未完成，请检查网络后重试。', busy: '请稍后再试。',
    running: '正在处理', until: '访问截止', owner: '主人', empty: '还没有共享消息',
    readonly: '此会话仅限查看。', approval: '请求将发给主人，确认后才会交给 Agent。',
    mine: '我的请求', pending: '待确认', sent: '已发给 Agent', dismissed: '未采纳',
    full: '已有 5 个请求待确认，请等待主人处理。', message: '请求内容', send: '提交请求', sending: '提交中…',
    placeholder: '描述你希望 Agent 完成的任务…', add: '添加附件', remove: '移除',
    limits: '最多 4 个附件，共 10 MiB。图片支持 PNG、JPEG、WebP、GIF，UTF-8 文本支持 TXT、MD、CSV、JSON、LOG，文本合计不超过 64 KiB。',
    invalid: '请检查文件格式、编码和大小。', filename: '文件名不超过 96 个字符，只能包含文字、数字、空格、点、下划线、短横线和半角圆括号。',
    invalidName: '请换一个不含控制字符的显示名。', rejected: '请求未被接受，请检查内容和附件。',
    uncertain: '未能确认提交结果，请先查看“我的请求”。重试相同内容不会重复提交。',
  },
  en: {
    guest: 'Guest', join: 'Join conversation', name: 'Display name', prompt: 'Enter a name the host will recognize.',
    unavailable: 'Conversation unavailable', expired: 'This invitation is invalid or expired. Ask the host for a new link.',
    loading: 'Connecting…', offline: 'Unable to connect', retry: 'Reconnect', leave: 'Leave', left: 'You left the conversation',
    close: 'You can close this page.', failed: 'Could not finish. Check your connection and try again.', busy: 'Please try again later.',
    running: 'Working', until: 'Access ends', owner: 'Host', empty: 'No shared messages yet',
    readonly: 'This conversation is view-only.', approval: 'The host must approve your request before it goes to the agent.',
    mine: 'My requests', pending: 'Awaiting approval', sent: 'Sent to agent', dismissed: 'Dismissed',
    full: 'You have 5 pending requests. Wait for the host to review them.', message: 'Request', send: 'Submit request', sending: 'Submitting…',
    placeholder: 'Describe what you want the agent to do…', add: 'Attach files', remove: 'Remove',
    limits: 'Up to 4 files, 10 MiB total. PNG, JPEG, WebP, GIF or UTF-8 TXT, MD, CSV, JSON, LOG (64 KiB total for text).',
    invalid: 'Check file formats, encoding and sizes.', filename: 'File names may contain up to 96 letters, numbers, spaces, periods, underscores, hyphens and parentheses.',
    invalidName: 'Choose a name without control characters.', rejected: 'Request declined. Check your text and files.',
    uncertain: 'Submission unconfirmed. Check My requests. Retrying the same request will not create a duplicate.',
  },
};

type Copy = typeof strings.zh;
type Screen = 'invite' | 'session' | 'unavailable' | 'left';
type Action = 'join' | 'leave' | 'request';
const imageFile = /\.(png|jpe?g|webp|gif)$/i;
const textFile = /\.(txt|md|csv|json|log)$/i;

function validFiles(files: File[]) {
  const total = (list: File[]) => list.reduce((size, file) => size + file.size, 0);
  return files.length <= 4 && total(files) <= 10 * 1024 * 1024
    && total(files.filter(file => textFile.test(file.name))) <= 64 * 1024
    && files.every(file => file.size > 0 && (imageFile.test(file.name) || textFile.test(file.name)));
}

async function encode(file: File): Promise<GuestUpload> {
  if (textFile.test(file.name)) new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
  return { name: file.name, data };
}

function timestamp(value: number | string) {
  const date = new Date(value);
  if (isNaN(date.valueOf())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function Conversation({ view, words }: { view: GuestView; words: Copy }) {
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const latest = view.requests[view.requests.length - 1];
  useLayoutEffect(() => {
    const node = scroller.current;
    if (node && follow.current) node.scrollTop = node.scrollHeight;
  }, [view.messages[view.messages.length - 1]?.id, latest?.id]);

  return (
    <div className="guest-feed" ref={scroller} onScroll={event => {
      const node = event.currentTarget;
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 56;
    }}>
      <div className="tc-chat-column guest-thread">
        {view.messages.length === 0 && (
          <p className="guest-empty guest-muted text-body"><MessageSquare size={20} />{words.empty}</p>
        )}
        {view.messages.map(message => (
          <article key={message.id} className={message.role === 'user' ? 'guest-owner' : undefined}>
            <header className="guest-meta text-secondary">
              <strong>{message.role === 'user' ? words.owner : 'Agent'}</strong>
              <time>{timestamp(message.at)}</time>
            </header>
            <p className="guest-plain text-body-lg" dir="auto">{message.text}</p>
          </article>
        ))}
        {latest && (
          <details className="guest-history" open>
            <summary className="text-body">
              <ChevronDown size={16} />{words.mine} ({view.requests.length})
            </summary>
            <div className="guest-proposals">
              {view.requests.slice().reverse().map(request => (
                <article key={request.id} className="guest-request">
                  <header className="guest-meta text-secondary">
                    <strong className={'guest-' + request.status}>
                      {request.status === 'pending' ? <Clock3 size={14} /> : request.status === 'sent' ? <Check size={14} /> : <X size={14} />}
                      {words[request.status]}
                    </strong>
                    <time>{timestamp(request.at)}</time>
                  </header>
                  <p className="guest-plain text-body" dir="auto">{request.text}</p>
                  {request.files.map((file, i) => (
                    <p key={i} className="guest-filename guest-muted text-secondary"><Paperclip size={14} /><bdi>{file}</bdi></p>
                  ))}
                </article>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}

const fetchOptions: RequestInit = {
  // Keep the Origin header for the server's write checks without sending the invitation path.
  credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'origin',
};

function initialScreen(): Screen {
  if (!shareId || (invite && !/^[\w-]{43}$/.test(invite))) return 'unavailable';
  return invite ? 'invite' : 'session';
}

export default function GuestPage() {
  useTheme();
  const { locale } = useTranslation();
  const [language, setLanguage] = useState(locale);
  const t = strings[language];
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [view, setView] = useState<GuestView | null>(null);
  const [offline, setOffline] = useState(false);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<keyof Copy | null>(null);
  const requestId = useRef('');
  const upload = useRef<HTMLInputElement>(null);
  const writing = useRef<AbortController | null>(null);
  const refresh = useRef<(() => void) | null>(null);
  const stopReading = useRef<(() => void) | null>(null);
  const pending = view?.requests.filter(item => item.status === 'pending').length ?? 0;
  const full = pending >= 5;
  const canSend = !busy && !full && !!draft.trim() && draft.length <= 6000;

  function clearDraft() {
    requestId.current = '';
    setDraft('');
    setFiles([]);
    setError(null);
  }

  function finish(next: 'left' | 'unavailable') {
    stopReading.current?.();
    writing.current?.abort();
    writing.current = null;
    invite = '';
    setView(null);
    setName('');
    setBusy(null);
    clearDraft();
    setScreen(next);
  }

  useEffect(() => {
    document.title = 'Clab';
    return () => { writing.current?.abort(); writing.current = null; };
  }, []);

  useEffect(() => {
    if (screen !== 'session') return;
    let timer: number;
    let reader: AbortController | null = null;
    let stopped = false;
    function cancelRead() {
      window.clearTimeout(timer);
      reader?.abort();
      reader = null;
    }
    function stop() {
      stopped = true;
      cancelRead();
    }
    function disconnected() {
      cancelRead();
      setView(null);
      setOffline(true);
    }
    async function read() {
      if (stopped) return;
      cancelRead();
      const current = new AbortController();
      reader = current;
      const timeout = window.setTimeout(() => current.abort(), 12000);
      try {
        const response = await fetch(endpoint, { ...fetchOptions, signal: current.signal });
        if (reader !== current) return;
        if ([401, 403, 404, 410].includes(response.status)) return finish('unavailable');
        if (!response.ok) throw new Error();
        const data: GuestView = await response.json();
        if (reader !== current) return;
        if (!Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now()) return finish('unavailable');
        if (!Array.isArray(data.messages) || !Array.isArray(data.requests)) throw new Error();
        setView(data);
        setOffline(false);
      } catch {
        if (reader !== current) return;
        setView(null);
        setOffline(true);
      } finally {
        window.clearTimeout(timeout);
        if (reader === current) timer = window.setTimeout(read, 2500);
      }
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) void read();
    }
    stopReading.current = stop;
    refresh.current = read;
    void read();
    window.addEventListener('online', read);
    window.addEventListener('offline', disconnected);
    window.addEventListener('pagehide', disconnected);
    window.addEventListener('pageshow', restore);
    return () => {
      stop();
      stopReading.current = null;
      refresh.current = null;
      window.removeEventListener('online', read);
      window.removeEventListener('offline', disconnected);
      window.removeEventListener('pagehide', disconnected);
      window.removeEventListener('pageshow', restore);
    };
  }, [screen]);

  useEffect(() => {
    if (!view) return;
    const remaining = view.expiresAt - Date.now();
    if (remaining > 2147483647) return;
    const timer = window.setTimeout(() => finish('unavailable'), remaining);
    return () => window.clearTimeout(timer);
  }, [view?.expiresAt]);

  async function act(action: Action) {
    if (writing.current) return;
    const writer = new AbortController();
    writing.current = writer;
    setBusy(action);
    setError(null);
    const timeout = window.setTimeout(() => writer.abort(), 30000);
    try {
      let payload: object = {};
      if (action === 'join') {
        payload = { name: name.trim(), invite };
      } else if (action === 'request') {
        if (!view?.allowRequests || !canSend) return;
        // A lost POST response can still have reached the host. Reuse the ID until the draft changes.
        requestId.current ||= crypto.randomUUID?.() ?? uuid();
        try {
          payload = { id: requestId.current, text: draft.trim(), files: await Promise.all(files.map(encode)) };
        } catch {
          if (writing.current === writer) setError('invalid');
          return;
        }
      }
      if (writing.current !== writer) return;
      const response = await fetch(endpoint + '/' + action, {
        ...fetchOptions, method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: writer.signal, body: JSON.stringify(payload),
      });
      if (writing.current !== writer) return;
      if ([401, 404, 410].includes(response.status) || (action === 'join' && response.status === 403)) {
        return finish('unavailable');
      }
      if (!response.ok) {
        if (action === 'join' && response.status === 400) setError('invalidName');
        else if (response.status === 429) setError('busy');
        else setError(action === 'request' ? 'rejected' : 'failed');
        refresh.current?.();
        return;
      }
      if (action === 'leave') return finish('left');
      if (action === 'join') {
        invite = '';
        setName('');
        setScreen('session');
      } else {
        clearDraft();
        refresh.current?.();
      }
    } catch {
      if (writing.current !== writer) return;
      setError(action === 'request' ? 'uncertain' : 'failed');
      refresh.current?.();
    } finally {
      window.clearTimeout(timeout);
      if (writing.current === writer) {
        writing.current = null;
        setBusy(null);
      }
    }
  }

  function editFiles(next: File[]) {
    if (next.some(file => !/^[\p{L}\p{N}._ ()-]{1,96}$/u.test(file.name))) return setError('filename');
    if (!validFiles(next)) return setError('invalid');
    requestId.current = '';
    setError(null);
    setFiles(next);
  }

  const toggle = (
    <button type="button" className="tc-btn-secondary guest-language" onClick={() => setLanguage(language === 'zh' ? 'en' : 'zh')}>
      <Languages size={16} />{language === 'zh' ? 'English' : '中文'}
    </button>
  );
  const alert = error && <p className="guest-error text-body" role="alert">{t[error]}</p>;

  if (screen !== 'session' || !view) {
    return (
      <main className="guest-page guest-gate text-body" lang={language}>
        <section className="tc-card tc-card--lg guest-card">
          <div className="guest-row">
            <strong className="guest-brand text-title"><MessageSquare size={20} />Clab</strong>
            {toggle}
          </div>
          {screen === 'invite' ? (
            <form onSubmit={e => { e.preventDefault(); if (name.trim()) void act('join'); }}>
              <h1 className="text-title-lg">{t.join}</h1>
              <p className="guest-muted">{t.prompt}</p>
              <label htmlFor="guest-name">{t.name}</label>
              <input id="guest-name" data-guest-name required className="tc-input text-body-lg" autoComplete="off"
                maxLength={32} value={name} onChange={e => { setName(e.target.value); setError(null); }} disabled={!!busy} />
              {alert}
              <button className="tc-btn-brand" type="submit" data-guest-join disabled={!name.trim() || !!busy}>{t.join}</button>
            </form>
          ) : screen === 'session' ? (
            <>
              <h1 className="text-title-lg" role="status">{offline ? t.offline : t.loading}</h1>
              {offline && <button className="tc-btn-secondary" onClick={() => { setOffline(false); refresh.current?.(); }}>{t.retry}</button>}
            </>
          ) : (
            <>
              <h1 className="text-title-lg" role="status">{screen === 'left' ? t.left : t.unavailable}</h1>
              <p className="guest-muted">{screen === 'left' ? t.close : t.expired}</p>
            </>
          )}
        </section>
      </main>
    );
  }

  return (
    <main className="guest-page guest-session text-body" lang={language}>
      <header className="guest-top">
        <div className="tc-chat-column">
          <div className="guest-row">
            <h1 className="text-title-lg" title={view.title} dir="auto">{view.title || 'Clab'}</h1>
            {toggle}
            <button className="tc-btn-secondary" data-guest-leave disabled={!!busy} onClick={() => void act('leave')}>
              <LogOut size={14} />{t.leave}
            </button>
          </div>
          <div className="guest-meta text-secondary">
            <span>{t.guest}</span>
            {view.running && <strong role="status">{t.running}</strong>}
            <time>{t.until} {timestamp(view.expiresAt)}</time>
          </div>
        </div>
      </header>

      <Conversation view={view} words={t} />

      <footer className="guest-bottom">
        <div className="tc-chat-column">
          {alert}
          {!view.allowRequests ? <p className="guest-muted">{t.readonly}</p> : (
            <form onSubmit={e => { e.preventDefault(); void act('request'); }}>
              <p className="guest-muted text-secondary" role="status">{full ? t.full : t.approval}</p>
              <section className="guest-compose">
                <textarea data-guest-message aria-label={t.message} placeholder={t.placeholder} dir="auto"
                  rows={2} maxLength={6000} value={draft} disabled={!!busy}
                  onChange={e => { requestId.current = ''; setDraft(e.target.value); setError(null); }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void act('request');
                    }
                  }} />
                {files.map((file, index) => (
                  <div key={index} className="guest-filename text-secondary">
                    <Paperclip size={14} /><bdi title={file.name}>{file.name}</bdi>
                    <button type="button" className="tc-icon-btn" disabled={!!busy}
                      aria-label={t.remove + ' ' + file.name} title={t.remove + ' ' + file.name} onClick={() => editFiles(files.filter((_, i) => i !== index))}>
                      <X size={14} />
                    </button>
                  </div>
                ))}
                <div className="guest-row">
                  <input data-guest-file hidden type="file" multiple ref={upload} aria-label={t.add}
                    accept=".jpg,.jpeg,.png,.gif,.webp,.txt,.md,.csv,.json,.log" disabled={!!busy}
                    onChange={e => {
                      editFiles([...files, ...Array.from(e.target.files ?? [])]);
                      e.target.value = '';
                    }} />
                  <button className="tc-icon-btn" type="button" disabled={!!busy || files.length >= 4} aria-label={t.add}
                    title={t.limits} onClick={() => upload.current?.click()}><Paperclip size={16} /></button>
                  <span className="guest-muted text-secondary">{draft.length}/6000</span>
                  <button type="submit" data-guest-send className="tc-btn-brand" disabled={!canSend}>
                    <Send size={14} />{busy === 'request' ? t.sending : t.send}
                  </button>
                </div>
              </section>
              {error === 'invalid' && <p className="guest-muted text-secondary">{t.limits}</p>}
            </form>
          )}
        </div>
      </footer>
    </main>
  );
}
