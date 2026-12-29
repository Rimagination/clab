import { useEffect, useRef, useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { canInspectNative, type NativeAction, type NativeActivity } from '../../shared/native-activity';
import { api } from '../api';
import { copyText } from '../clipboard';
import { useTranslation } from '../i18n';
import { readSseStream } from '../lib/sse-parse';
import { terminalTypography } from '../terminalPanel';
import { codexThreadBridge } from '../workspace';
import { FeatureDialog } from './FeatureDialog';
import { CompactButton } from './CompactButton';

const base = '/api/library/live/';
const post = (path: string, body: object, signal?: AbortSignal) =>
  api.post(base + path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });

function ClaudeAttachment({ ticket }: { ticket: string }) {
  const host = useRef<HTMLDivElement>(null);
  const en = useTranslation().locale === 'en';
  const [state, setState] = useState<'connecting' | 'connected' | 'closed' | 'error'>('connecting');
  useEffect(() => {
    if (!host.current) return;
    const abort = new AbortController();
    const terminal = new Terminal({ ...terminalTypography(host.current), cursorBlink: true, scrollback: 2000 });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.current);
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host.current);
    let token = '';
    let wire = Promise.resolve();
    const input = (body: object) => {
      if (!token || abort.signal.aborted) return;
      wire = wire.then(async () => {
        if (abort.signal.aborted) return;
        const result = await post('input', { token, ...body }, abort.signal);
        if (!result.ok) throw new Error();
      }).catch(() => {
        if (!abort.signal.aborted) setState('error');
        abort.abort();
      });
    };
    terminal.onData(text => input({ text }));
    terminal.onResize(next => input(next));
    // Defer through the initial StrictMode mount/unmount pair. Never reconnect
    // a terminal or replay keystrokes when its connection ends.
    const start = window.setTimeout(async () => {
      try {
        const response = await post('attach', { ticket }, abort.signal);
        if (!response.ok) throw new Error();
        await readSseStream(response, frame => {
          if (abort.signal.aborted) return;
          if (frame.token) {
            token = frame.token;
            setState('connected');
            fit.fit();
            input({ cols: terminal.cols, rows: terminal.rows });
            terminal.focus();
          }
          if (frame.text) terminal.write(frame.text);
        });
        if (!abort.signal.aborted) setState('closed');
      } catch {
        if (!abort.signal.aborted) setState('error');
      } finally { abort.abort(); }
    }, 0);
    return () => { clearTimeout(start); abort.abort(); observer.disconnect(); terminal.dispose(); };
  }, [ticket]);
  return <>
    <div role="status">
      {state === 'connecting' ? (en ? 'Connecting…' : '正在连接原会话…')
        : state === 'connected' ? (en ? 'Use the Claude Code terminal below. Close to disconnect.' : '在下方 Claude Code 终端中操作。关闭窗口断开连接。')
        : state === 'closed' ? (en ? 'Disconnected' : '已断开')
        : (en ? 'Connection unavailable. Check the original session before continuing.' : '无法连接或连接中断，请先在原客户端核对进度。')}
    </div>
    <div ref={host} data-native-terminal className="min-h-32 min-w-0 flex-1 overflow-hidden rounded-lg bg-black p-2" />
  </>;
}

function NativeDialog({ item, close }: { item: NativeActivity; close: () => void }) {
  const en = useTranslation().locale === 'en';
  const [action, setAction] = useState<NativeAction>();
  const [error, setError] = useState('');
  const [attaching, setAttaching] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const locked = useRef(false);
  const id = item.id.slice(item.agent.length + 1);
  const codex = item.agent === 'codex';
  const link = codex && codexThreadBridge();
  const changed = en ? 'Session changed. Check the original client or reopen this dialog.' : '会话状态有变化，请回原客户端核对，或重新打开此窗口。';
  useEffect(() => {
    const abort = new AbortController();
    void post('inspect', { id: item.id }, abort.signal).then(async response => {
      if (!response.ok) throw new Error();
      const next = await response.json();
      if (!abort.signal.aborted) setAction(next);
    }).catch(() => { if (!abort.signal.aborted) setError(changed); });
    return () => abort.abort();
  }, [item.id, changed]);

  async function queue() {
    if (!text.trim() || locked.current || action?.kind !== 'queue') return;
    locked.current = true;
    setBusy(true);
    try {
      const res = await post('queue', { ticket: action.ticket, text });
      const data = await res.json();
      if (res.ok && data.queued) { setText(''); setSent(true); }
      else if (data.error === 'changed') setError(changed);
      else if (data.error === 'duplicate') setError(en ? 'Already submitted. Check the Codex queue.' : '这条消息已提交过，请先核对 Codex 队列。');
      else throw new Error();
    } catch {
      setError(en ? 'Delivery unconfirmed. Check the Codex queue before sending again.' : '未确认是否入队，请先在 Codex 核对，避免重复发送。');
    } finally { setBusy(false); }
  }
  return <FeatureDialog title={codex ? 'Codex' : 'Claude Code'} subtitle={id} width={attaching ? 880 : 510}
    height={attaching ? 590 : undefined} closeOnEscape={!attaching && !busy} onClose={() => { if (!busy) close(); }}>
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-secondary" data-native-followup>
      {attaching && action?.ticket ? <ClaudeAttachment ticket={action.ticket} /> : <>
        <div className="flex flex-wrap gap-2">
          {link && <button type="button" className="tc-btn-secondary h-8 px-3" onClick={async () => {
            if (!await link(id).catch(() => false)) MessagePlugin.warning(en ? 'Check the installed Codex app.' : '无法打开 Codex，请检查桌面应用。');
          }}>{en ? 'Open in Codex' : '在 Codex 中打开'}</button>}
          <button type="button" className="tc-btn-secondary h-8 px-3" onClick={async () => {
            if (await copyText(id)) MessagePlugin.success(en ? 'Original session ID copied' : '已复制原会话 ID');
            else MessagePlugin.warning(en ? 'Copy failed' : '复制失败');
          }}>{en ? 'Copy original session ID' : '复制原会话 ID'}</button>
        </div>
        {!action && !error && <p role="status">{en ? 'Checking this session…' : '正在核对原会话…'}</p>}
        {action?.kind === 'readonly' && <p>{en
          ? 'Read-only monitoring. Reply and approve in the original client.'
          : '当前仅可查看。请回原客户端答复或审批。'}</p>}
        {action?.kind === 'attach' && <>
          <p>{en ? 'Open the live background session in a local terminal. Check the prompt before replying or approving.'
            : '连接正在运行的后台会话，在本机终端核对提问或审批内容后再答复。'}</p>
          <div><button type="button" className="tc-btn-brand h-8 px-3" onClick={() => setAttaching(true)}>
            {en ? 'Connect to Claude Code' : '连接 Claude Code 终端'}</button></div>
        </>}
        {action?.kind === 'queue' && !sent && <>
          <label className="flex flex-col gap-2">
            <span>{en ? 'Follow-up for the original Codex queue' : '给 Codex 原会话补充要求'}</span>
            <textarea className="tc-input w-full resize-y px-3 py-2 text-body" style={{ minHeight: 96 }} maxLength={2000}
              value={text} readOnly={busy || !!error} onChange={event => setText(event.target.value)} />
          </label>
          <p className="text-caption">{en
            ? 'Uses the original model and permissions. Text goes through the local CLI arguments. Omit secrets. Approve requests in Codex.'
            : '沿用原会话的模型与权限，内容通过本机命令行参数传递，请勿填写密钥。审批请在 Codex 中处理。'}</p>
          <div><button type="button" className="tc-btn-brand h-8 px-3" disabled={!text.trim() || busy || !!error}
            onClick={() => void queue()}>{busy ? (en ? 'Submitting…' : '正在提交…') : (en ? 'Queue in Codex' : '加入 Codex 队列')}</button></div>
        </>}
        {sent && <p role="status">{en ? 'Queued. Check progress in Codex.' : '已加入队列，执行进度请在 Codex 中查看。'}</p>}
        {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
      </>}
    </div>
  </FeatureDialog>;
}

export function NativeFollowup({ item }: { item: NativeActivity }) {
  const [opened, setOpened] = useState(false);
  const en = useTranslation().locale === 'en';
  return <>
    {canInspectNative(item) && <CompactButton theme="default" variant="outline" className="shrink-0" onClick={() => setOpened(true)}>
      {en ? 'Follow up' : '跟进'}</CompactButton>}
    {opened && <NativeDialog item={item} close={() => setOpened(false)} />}
  </>;
}
