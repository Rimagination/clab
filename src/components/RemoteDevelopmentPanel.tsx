import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AppWindow, ArrowLeft, ArrowRight, ChevronUp, FileCode2, Folder, GitCompareArrows, RefreshCw, Terminal as TerminalIcon } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { RemoteWorkspaceGrant } from '../../shared/remote-chat';
import { api } from '../api';
import { terminalTypography } from '../terminalPanel';
import { DetailEmptyState } from './DetailEmptyState';
import { WorkspaceGit } from './WorkspaceGit';
import { BrowserTabs, PageRecorder } from './BrowserTools';
import { STREAM_TAB_LIMIT, type StreamState } from '../../shared/browser-tabs';

const BASE = '/api/remote/workspace';
type Tab = 'files' | 'git' | 'terminal' | 'preview';

async function request<T>(path: string, method: 'get' | 'post' | 'put' = 'get', body?: object): Promise<T> {
  const response = await api[method](BASE + path, body && {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({}));
    throw new Error(error ?? `原主机响应 HTTP ${response.status}`);
  }
  return response.json();
}

export function RemoteDevelopmentPanel({ workspace, visible }: { workspace: RemoteWorkspaceGrant; visible: boolean }) {
  const [tab, setTab] = useState<Tab>('files');
  const [fileDraft, setFileDraft] = useState(false);
  const [fileVersion, setFileVersion] = useState(0);
  const tabs = [
    { id: 'files', label: '文件', icon: Folder }, { id: 'git', label: '改动', icon: GitCompareArrows },
    { id: 'terminal', label: '终端', icon: TerminalIcon }, { id: 'preview', label: '预览', icon: AppWindow },
  ] as const;

  return (
    <div data-remote-development className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-[var(--tc-edge)] px-4 py-2">
        <div className="mb-2 truncate text-caption text-[var(--td-text-color-secondary)]" title={workspace.root}>{workspace.root}</div>
        <div className="flex flex-wrap gap-1" aria-label="工作区工具">
          {tabs.filter(item => item.id !== 'preview' || workspace.previewPort).map(({ id, label, icon: Icon }) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}
              className={`tc-btn-secondary ${tab === id ? 'bg-[var(--tc-fill-selected)]' : ''}`}><Icon size={14} />{label}</button>
          ))}
        </div>
      </div>
      <div hidden={tab !== 'files'} className={tab === 'files' ? 'flex min-h-0 flex-1' : ''}><RemoteFiles key={fileVersion} onDirtyChange={setFileDraft} /></div>
      {tab === 'git' && <WorkspaceGit base={BASE + '/git'} legacy fileDraft={fileDraft} onBranchChanged={() => setFileVersion(value => value + 1)} />}
      {tab === 'terminal' && <RemoteTerminal />}
      {workspace.previewPort && <div hidden={tab!=='preview'} className={tab==='preview'?'flex min-h-0 flex-1':''}>
        <RemotePreview port={workspace.previewPort} visible={visible && tab==='preview'} />
      </div>}
    </div>
  );
}

interface OpenFile {
  path: string;
  content: string;
  draft: string;
  revision: string;
  editable: boolean;
}

function RemoteFiles({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const [directory, setDirectory] = useState('');
  const [listing, setListing] = useState<{ entries: { name: string; path: string; type: 'file' | 'dir' }[]; truncated: boolean }>();
  const [file, setFile] = useState<OpenFile>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const dirty = file && file.content !== file.draft;
  useEffect(() => { onDirtyChange(!!dirty); }, [dirty, onDirtyChange]);

  useEffect(() => {
    let alive = true;
    setListing(undefined);
    void request<NonNullable<typeof listing>>(`/files?path=${encodeURIComponent(directory)}`)
      .then(data => { if (alive) setListing(data); })
      .catch(err => { if (alive) setError(err.message); });
    return () => { alive = false; };
  }, [directory, reload]);

  async function open(rel: string) {
    if (dirty && !window.confirm('要放弃当前文件未保存的修改吗？')) return;
    setBusy(true);
    setError('');
    try {
      const result = await request<Pick<OpenFile, 'content' | 'revision' | 'editable'>>(`/file?path=${encodeURIComponent(rel)}`);
      setFile({ ...result, draft: result.content, path: rel });
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!file || busy) return;
    setBusy(true);
    setError('');
    try {
      const { revision } = await request<{ revision: string }>(`/file?path=${encodeURIComponent(file.path)}`, 'put', {
        content: file.draft, revision: file.revision,
      });
      setFile({ ...file, content: file.draft, revision });
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col sm:flex-row">
      <div className="flex min-h-0 shrink-0 flex-col border-b border-[var(--tc-edge)] sm:w-44 sm:border-b-0 sm:border-r">
        <div className="flex items-center gap-1 border-b border-[var(--tc-edge)] px-2 py-1.5">
          <button type="button" aria-label="上一级" title="上一级" disabled={!directory}
            className="tc-icon-btn grid size-8 shrink-0 place-items-center" onClick={() => setDirectory(directory.split('/').slice(0, -1).join('/'))}><ChevronUp size={14} /></button>
          <span className="min-w-0 flex-1 truncate text-caption" title={directory}>{directory || '项目根目录'}</span>
          <button type="button" aria-label="刷新文件" title="刷新文件" className="tc-icon-btn grid size-8 shrink-0 place-items-center"
            onClick={() => setReload(n => n + 1)}><RefreshCw size={14} /></button>
        </div>
        <ul className="max-h-40 flex-1 overflow-y-auto px-1 py-1 text-caption sm:max-h-none">
          {listing?.entries.map(entry => <li key={entry.path}>
            <button type="button" disabled={busy} onClick={() => entry.type === 'dir' ? setDirectory(entry.path) : void open(entry.path)}
              className="tc-list-item flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left" title={entry.name}>
              {entry.type === 'dir' ? <Folder size={14} className="shrink-0" /> : <FileCode2 size={14} className="shrink-0" />}
              <span className="truncate">{entry.name}</span>
            </button>
          </li>)}
          {listing?.truncated && <li className="px-2 py-1 text-[var(--td-text-color-placeholder)]">仅显示前 500 项</li>}
        </ul>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {error && <p role="alert" className="px-3 py-2 text-caption text-[var(--td-error-color)]">{error}</p>}
        {file ? <>
          <div className="flex shrink-0 items-center gap-2 px-3 py-1.5">
            <span className="min-w-0 flex-1 truncate text-caption" title={file.path}>{file.path}</span>
            {!file.editable && <span className="text-caption">只读</span>}
            <button type="button" className="tc-btn-secondary" disabled={!dirty || busy || !file.editable} onClick={() => void save()}>保存文件</button>
          </div>
          <textarea aria-label="原主机文件内容" spellCheck={false} value={file.draft} readOnly={!file.editable || busy}
            onChange={event => setFile({ ...file, draft: event.target.value })}
            className="min-h-0 flex-1 resize-none bg-[var(--tc-surface-chrome)] px-3 py-2 font-mono text-caption leading-relaxed" />
        </> : !error && <DetailEmptyState message="选择文本文件" />}
      </div>
    </div>
  );
}

interface TerminalStatus { running: boolean; pty: boolean }
type TerminalFrame = { kind: 'snapshot' | 'data' | 'state'; text?: string; state?: TerminalStatus };

function RemoteTerminal() {
  const host = useRef<HTMLDivElement>(null);
  const wire = useRef(Promise.resolve());
  const [connected, setConnected] = useState(false);
  const [state, setState] = useState<TerminalStatus>();
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState('');
  const [error, setError] = useState('');

  const input = (body: object) => {
    wire.current = wire.current.then(async () => { await request('/terminal/input', 'post', body); })
      .catch(err => setError(err.message));
  };

  useEffect(() => {
    if (!connected || !host.current) return;
    const terminal = new Terminal({ ...terminalTypography(host.current), cursorBlink: true, scrollback: 2000 });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.current);
    const resize = () => fit.fit();
    const observer = new ResizeObserver(resize);
    observer.observe(host.current);
    const typing = terminal.onData(text => {
      if (liveState?.pty && liveState.running) input({ text });
    });
    const size = terminal.onResize(next => {
      if (liveState?.pty && liveState.running) input(next);
    });
    let liveState: TerminalStatus | undefined;
    const source = new EventSource(BASE + '/terminal/events');
    source.onmessage = event => {
      const frame = JSON.parse(event.data) as TerminalFrame;
      if (frame.kind === 'snapshot') terminal.reset();
      if (frame.text) terminal.write(frame.text);
      if (frame.state) { liveState = frame.state; setState(frame.state); }
      if (frame.kind === 'snapshot' && liveState?.pty) {
        fit.fit();
        input({ cols: terminal.cols, rows: terminal.rows });
        terminal.focus();
      }
    };
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setConnected(false);
    };
    return () => { source.close(); observer.disconnect(); typing.dispose(); size.dispose(); terminal.dispose(); };
  }, [connected]);

  async function start() {
    setBusy(true);
    setError('');
    try {
      setState(await request<TerminalStatus>('/terminal/start', 'post'));
      setConnected(true);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  async function stop() {
    setBusy(true);
    try { await request('/terminal/stop', 'post'); setConnected(false); setState(undefined); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (line.trim()) { input({ text: line }); setLine(''); }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
      <div className="flex items-center gap-2">
        <button type="button" className="tc-btn-secondary" disabled={busy || state?.running} onClick={() => void start()}>连接原主机终端</button>
        {connected && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void stop()}>关闭终端</button>}
      </div>
      {error && <p role="alert" className="text-caption text-[var(--td-error-color)]">{error}</p>}
      <div ref={host} data-remote-terminal className="min-h-28 min-w-0 flex-1 overflow-hidden rounded-lg bg-black p-2" />
      {state?.running && !state.pty && <form className="flex gap-2" onSubmit={send}>
        <input aria-label="终端命令" className="tc-input min-w-0 flex-1 px-2 py-1" value={line} onChange={e => setLine(e.target.value)} />
        <button type="submit" className="tc-btn-secondary">执行</button>
      </form>}
    </div>
  );
}

export function RemotePreview({ port, visible = true }: { port: number; visible?: boolean }) {
  const [state, setState] = useState<StreamState>();
  const [foreground, setForeground] = useState(!document.hidden);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [path, setPath] = useState('/');
  const [error, setError] = useState('');
  const image = useRef<HTMLImageElement>(null);
  const lastWheel = useRef(0);
  const active = state?.tab;
  const streaming = visible && foreground && !!active;

  useEffect(() => {
    const update = () => setForeground(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  useEffect(() => {
    setReady(false);
    const target = image.current;
    if (!streaming || !target) return;
    const source = new EventSource(BASE + '/preview/stream');
    const disconnect = () => {
      source.close();
      setState(undefined);
      setInput('');
      setError('串流已断开。请检查配对和开发服务，再重新打开。');
    };
    source.onmessage = event => {
      try {
        const frame = JSON.parse(event.data);
        if (frame.tab !== active || typeof frame.jpeg !== 'string') return;
        target.src = 'data:image/jpeg;base64,' + frame.jpeg;
      } catch { disconnect(); }
    };
    source.onerror = disconnect;
    return () => {
      source.onmessage = source.onerror = null;
      source.close();
      target.removeAttribute('src');
    };
  }, [streaming, active]);

  async function act(action: string, data?: object) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await request<StreamState>('/preview/action', 'post', { action, tab: active, ...data });
      if (action === 'close') {
        setState(undefined);
        setInput('');
        return;
      }
      if (next.tab !== active || action === 'text') setInput('');
      if (next.tab !== active || state?.path !== next.path || action === 'navigate') setPath(next.path);
      setState(next);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void act(state ? 'close' : 'open')}>
          {state ? '关闭预览' : `打开原主机端口 ${port}`}
        </button>
        <span role="status" className="text-caption text-[var(--td-text-color-secondary)]">
          {state ? (ready ? '串流中' : '正在连接…') : '使用独立浏览器，仅允许访问已授权的开发服务。'}
        </span>
      </div>
      {error && <p role="alert" className="my-2 text-caption text-[var(--td-error-color)]">{error}</p>}
      {state && streaming && <>
        <BrowserTabs nav={{ activeTab: active, tabs: state.tabs.map(t => ({ ...t, url: '127.0.0.1:' + port })) }} limit={STREAM_TAB_LIMIT}
          onTab={(action, tab) => void act(action === 'close' ? (state.tabs.length === 1 ? 'close' : 'remove') : action, { tab })}>
          <PageRecorder key={active} id={state.tab} image={image} disabled={!ready} />
        </BrowserTabs>
        <form className="my-2 flex items-center gap-1" onSubmit={event => { event.preventDefault(); void act('navigate', { path }); }}>
          <button type="button" className="tc-icon-btn" aria-label="后退" title="后退" onClick={() => void act('back')}><ArrowLeft size={14} /></button>
          <button type="button" className="tc-icon-btn" aria-label="前进" title="前进" onClick={() => void act('forward')}><ArrowRight size={14} /></button>
          <button type="button" className="tc-icon-btn" aria-label="刷新网页" title="刷新网页" onClick={() => void act('reload')}><RefreshCw size={14} /></button>
          <span className="text-caption">127.0.0.1:{port}</span>
          <input aria-label="网页路径" className="tc-input min-w-0 flex-1 px-2 py-1 text-body" maxLength={2048} value={path}
            onChange={event => setPath(event.target.value)} />
          <button type="submit" className="tc-btn-secondary" disabled={busy}>前往</button>
        </form>
        <button type="button" aria-label="原主机网页画面" hidden={!ready}
          className="w-full overflow-hidden rounded-lg border border-[var(--tc-edge)]"
          onClick={event => {
            const box = image.current!.getBoundingClientRect();
            if (event.detail) void act('click', { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height });
          }}
          onWheel={event => {
            if (Date.now() - lastWheel.current < 120) return;
            lastWheel.current = Date.now();
            void act('scroll', { delta: event.deltaY });
          }}
          onKeyDown={event => {
            if (['Enter', 'Escape', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
              event.preventDefault();
              void act('key', { key: event.key });
            }
          }}><img key={active} ref={image} onLoad={() => setReady(true)} alt="" draggable={false} className="block w-full" /></button>
        <form className="mt-3 flex gap-2" onSubmit={event => { event.preventDefault(); if (input) void act('text', { text: input }); }}>
          <input aria-label="输入到预览网页" autoComplete="off" value={input} onChange={event => setInput(event.target.value)} maxLength={4096}
            className="tc-input min-w-0 flex-1 px-2 py-1 text-body" placeholder="先点选网页中的输入框" />
          <button type="submit" className="tc-btn-secondary" disabled={busy || !input || !ready}>输入到网页</button>
        </form>
      </>}
    </div>
  );
}
