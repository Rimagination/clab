import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleAlert,
  ChevronDown,
  ChevronUp,
  Eraser,
  Play,
  Plus,
  Search,
  Square,
  TerminalSquare,
  X,
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  getTerminalOutput,
  getTerminalState,
  hasTerminal,
  killTerminal,
  listTerminalShells,
  resizeTerminal,
  sendKeys,
  sendLine,
  startTerminal,
  subscribeTerminalData,
  subscribeTerminalState,
  terminalTypography,
  type TerminalShellOption,
  type TerminalState,
} from '../terminalPanel';
import { DetailEmptyState } from './DetailEmptyState';
import { EnumSelect } from './EnumSelect';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import { MessagePlugin } from 'tdesign-react';
import { lastTerminalError, workspaceQuote, workspaceQuoteLimit } from '../lib/workspace-quote';

/**
 * P4：工作区面板的「终端」标签（支持多标签页、Shell 切换、终端内搜索与链接点击）。
 *
 * ## 两个通道，界面据此说话
 *
 * `state.pty` 为 true 是 **PTY 通道**：xterm.js 渲染，输入是原始键流，
 * vim / top / `python` REPL 都能跑。为 false 是**管道版兜底**（`node-pty`
 * 加载失败时的降级）：`<pre>` 显示纯文本，界面上常驻「管道版 · 无 TTY」。
 *
 * ## 多标签页与主进程池的对应
 *
 * 第一个标签复用会话的 `sessionId`，普通会话和项目任务均按会话隔离，
 * 保持与既有终端状态与校验脚本完全兼容；新增标签分配独立 ID（`<scope>_t<n>`），
 * 由主进程 `taskTerminals` 池独立管理，关闭标签时一并回收进程。
 */

const IDLE: TerminalState = {
  running: false,
  cwd: null,
  shell: '',
  shellId: '',
  exitCode: null,
  pty: false,
  cols: 80,
  rows: 24,
};

const MAX_TERMINAL_TABS = 6;
const SHELL_PREF_KEY = 'clab.workspace-terminal-shell';
const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/g;

interface TerminalTabItem {
  id: string;
  label: string;
  terminalId?: string;
}

interface WorkspaceTabRecord {
  tabs: TerminalTabItem[];
  activeId: string;
  seq: number;
}

const workspaceTabs = new Map<string, WorkspaceTabRecord>();

function readPreferredShell(): string {
  try {
    return localStorage.getItem(SHELL_PREF_KEY) || '';
  } catch {
    return '';
  }
}

function savePreferredShell(shellId: string): void {
  try {
    if (shellId) localStorage.setItem(SHELL_PREF_KEY, shellId);
    else localStorage.removeItem(SHELL_PREF_KEY);
  } catch {
    /* 隐私模式忽略 */
  }
}

function getTabRecord(scopeKey: string, rootTerminalId?: string): WorkspaceTabRecord {
  let existing = workspaceTabs.get(scopeKey);
  if (!existing) {
    existing = {
      tabs: [{ id: 'tab-1', label: '终端 1', terminalId: rootTerminalId }],
      activeId: 'tab-1',
      seq: 1,
    };
    workspaceTabs.set(scopeKey, existing);
  }
  return existing;
}

function makeExtraTerminalId(scopeKey: string, seq: number): string {
  const safe = scopeKey.replace(/[^a-z0-9_-]/gi, '').slice(0, 64) || 'ws';
  return `${safe}_t${seq}`;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

/** 从 CSS 变量读终端配色，让 xterm 跟着应用的深浅主题走。 */
function readTerminalTheme(): {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
} {
  const s = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
  return {
    background: v('--tc-surface-chrome', '#f5f5f5'),
    foreground: v('--td-text-color-primary', '#1f1f1f'),
    cursor: v('--td-text-color-primary', '#1f1f1f'),
    selectionBackground: v('--tc-hover-chrome', '#e0e0e0'),
  };
}

interface BufferMatch {
  line: number;
  col: number;
  length: number;
}

function findXtermMatches(term: Terminal, query: string): BufferMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const buffer = term.buffer.active;
  const matches: BufferMatch[] = [];
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    const lower = text.toLowerCase();
    let offset = 0;
    while (offset <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, offset);
      if (idx < 0) break;
      matches.push({ line: y, col: idx, length: needle.length });
      offset = idx + needle.length;
    }
  }
  return matches;
}

interface WorkspaceTerminalProps {
  onInsert?: (text: string) => void;
  /** 会话绑定的工作目录。null = 未绑定，面板给指引而不是乱起一个 shell */
  cwd?: string | null;
  sessionId?: string;
}

export function WorkspaceTerminal({ cwd, sessionId, onInsert }: WorkspaceTerminalProps) {
  const available = hasTerminal();
  const scopeKey = sessionId ? `task_${sessionId}` : 'default';
  const [record, setRecord] = useState<WorkspaceTabRecord>(() => getTabRecord(scopeKey, sessionId));
  const [shells, setShells] = useState<TerminalShellOption[]>([]);
  const [preferredShell, setPreferredShell] = useState<string>(() => readPreferredShell());
  const [runningMap, setRunningMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setRecord({ ...getTabRecord(scopeKey, sessionId) });
  }, [scopeKey, sessionId]);

  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    void listTerminalShells().then(list => {
      if (!cancelled) setShells(list);
    });
    return () => {
      cancelled = true;
    };
  }, [available]);

  const activeTab = record.tabs.find(item => item.id === record.activeId) ?? record.tabs[0];

  const updateRecord = useCallback(
    (updater: (prev: WorkspaceTabRecord) => WorkspaceTabRecord) => {
      const current = getTabRecord(scopeKey, sessionId);
      const next = updater(current);
      workspaceTabs.set(scopeKey, next);
      setRecord({ ...next });
    },
    [scopeKey, sessionId]
  );

  const addTab = () => {
    if (record.tabs.length >= MAX_TERMINAL_TABS) return;
    updateRecord(prev => {
      const nextSeq = prev.seq + 1;
      const nextTab: TerminalTabItem = {
        id: `tab-${nextSeq}`,
        label: `终端 ${nextSeq}`,
        terminalId: makeExtraTerminalId(scopeKey, nextSeq),
      };
      return {
        tabs: [...prev.tabs, nextTab],
        activeId: nextTab.id,
        seq: nextSeq,
      };
    });
  };

  const closeTab = (tab: TerminalTabItem) => {
    if (record.tabs.length <= 1) return;
    void killTerminal(tab.terminalId, tab.terminalId !== undefined && tab.terminalId !== sessionId);
    updateRecord(prev => {
      const idx = prev.tabs.findIndex(item => item.id === tab.id);
      if (idx < 0 || prev.tabs.length <= 1) return prev;
      const nextTabs = prev.tabs.filter(item => item.id !== tab.id);
      const nextActive =
        prev.activeId === tab.id ? nextTabs[Math.max(0, idx - 1)].id : prev.activeId;
      return { ...prev, tabs: nextTabs, activeId: nextActive };
    });
  };

  const handleRunningChange = useCallback((tabId: string, running: boolean) => {
    setRunningMap(prev => (prev[tabId] === running ? prev : { ...prev, [tabId]: running }));
  }, []);

  if (!available) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
        style={{ color: 'var(--td-text-color-secondary)' }}
      >
        <TerminalSquare size={22} style={{ color: 'var(--td-text-color-placeholder)' }} />
        <p className="text-body">终端只在桌面端可用</p>
        <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          它由主进程 spawn 的 shell 承载，浏览器里没有等价物
        </p>
      </div>
    );
  }

  if (!cwd) {
    return (
      <DetailEmptyState
        message="这个会话还没绑工作目录"
        description="终端的 cwd 只能来自会话工作目录，不会退回应用自己的安装目录"
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-workspace-terminal>
      {/* 多终端标签条 */}
      <div className="tc-term-tabs" role="group" aria-label="终端实例">
        {record.tabs.map(tab => {
          const isActive = tab.id === activeTab.id;
          const isRunning = runningMap[tab.id];
          return (
            <div key={tab.id} className={`tc-term-tab${isActive ? ' is-active' : ''}`} data-terminal-tab={tab.id}>
              <button
                type="button"
                aria-pressed={isActive}
                onClick={() => updateRecord(prev => ({ ...prev, activeId: tab.id }))}
                className="flex items-center gap-1.5"
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{
                    backgroundColor: isRunning ? 'var(--td-success-color)' : 'var(--td-text-color-placeholder)',
                  }}
                />
                <span>{tab.label}</span>
              </button>
              {record.tabs.length > 1 && (
                <button
                  type="button"
                  className="tc-term-tab-close"
                  aria-label={`关闭 ${tab.label}`}
                  title={`关闭 ${tab.label}`}
                  onClick={() => closeTab(tab)}
                >
                  <X size={14} strokeWidth={1.75} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
        {record.tabs.length < MAX_TERMINAL_TABS && (
          <button
            type="button"
            onClick={addTab}
            title="新建终端"
            aria-label="新建终端"
            data-terminal-add-tab
            className="tc-icon-btn size-8 shrink-0"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
      </div>

      <TerminalPane
        key={activeTab.id}
        onInsert={onInsert}
        tabId={activeTab.id}
        cwd={cwd}
        sessionId={activeTab.terminalId}
        shells={shells}
        preferredShell={preferredShell}
        onSelectShell={nextShell => {
          setPreferredShell(nextShell);
          savePreferredShell(nextShell);
        }}
        onRunningChange={handleRunningChange}
      />
    </div>
  );
}

function TerminalPane({
  tabId,
  onInsert,
  cwd,
  sessionId,
  shells,
  preferredShell,
  onSelectShell,
  onRunningChange,
}: {
  tabId: string;
  onInsert?: (text: string) => void;
  cwd: string;
  sessionId?: string;
  shells: TerminalShellOption[];
  preferredShell: string;
  onSelectShell: (shellId: string) => void;
  onRunningChange: (tabId: string, running: boolean) => void;
}) {
  const available = hasTerminal();
  const [state, setState] = useState<TerminalState>(IDLE);
  const [output, setOutput] = useState('');
  const [line, setLine] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [selection, setSelection] = useState('');
  const en = useTranslation().locale === 'en';
  const [searchQuery, setSearchQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [matchCount, setMatchCount] = useState(0);

  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    setSelection('');
    if (!onInsert || state.pty) return;
    const update = () => {
      const s = window.getSelection();
      setSelection(s && preRef.current?.contains(s.anchorNode) && preRef.current.contains(s.focusNode)
        ? s.toString().slice(0, workspaceQuoteLimit + 1) : '');
    };
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, [state.pty, !!onInsert]);
  const hostRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const preferredShellRef = useRef(preferredShell);
  preferredShellRef.current = preferredShell;

  const stateRef = useRef(state);
  stateRef.current = state;

  const termRef = useRef<Terminal | null>(null);
  const readyRef = useRef(false);
  const pendingRef = useRef('');

  useEffect(() => {
    onRunningChange(tabId, state.running);
  }, [onRunningChange, state.running, tabId]);

  useEffect(() => {
    if (!available) return;
    void getTerminalState(sessionId).then(s => s && setState(s));
    return subscribeTerminalState(setState, sessionId);
  }, [available, sessionId]);

  useEffect(() => {
    if (!available) return;
    return subscribeTerminalData(chunk => {
      const term = termRef.current;
      if (readyRef.current && term) {
        term.write(chunk);
      } else if (stateRef.current.pty) {
        pendingRef.current += chunk;
      } else {
        setOutput(prev => prev + chunk);
      }
    }, sessionId);
  }, [available, sessionId]);

  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [output]);

  // 自动挂载沿用相同目录的终端，exit 后等待用户显式启动。
  useEffect(() => {
    if (!available || !cwd) return;
    let cancelled = false;
    setOutput('');
    setLine('');
    setError(null);
    const chosenShell = preferredShellRef.current;
    const starting = chosenShell
      ? startTerminal(cwd, true, sessionId, chosenShell)
      : startTerminal(cwd, true, sessionId);
    void starting.then(async res => {
      if (cancelled) return;
      if (!res.ok) {
        setError(res.error ?? '启动失败');
        return;
      }
      if (!res.reused || (await getTerminalState(sessionId))?.pty) return;
      const history = await getTerminalOutput(sessionId);
      if (!cancelled && history) {
        setOutput(current => (history.endsWith(current) ? history : history + current));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [available, cwd, sessionId]);

  /** PTY 通道：建 xterm、接键流、注册链接点击、跟住容器尺寸。 */
  useEffect(() => {
    if (!available || !state.pty) return;
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      ...terminalTypography(host),
      cursorBlink: true,
      scrollback: 5000,
      convertEol: false,
      theme: readTerminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try {
      fit.fit();
    } catch {
      /* 容器还没布局好（宽度为 0）时 fit 会抛；ResizeObserver 会再调一次 */
    }
    termRef.current = term;
    const selectionChange = term.onSelectionChange(() => setSelection(term.getSelection().slice(0, workspaceQuoteLimit + 1)));

    const sub = term.onData(data => sendKeys(data, sessionId));

    // 注册可点击 HTTP/HTTPS 链接，直接交由系统浏览器打开
    const linkProvider = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const lineObj = term.buffer.active.getLine(bufferLineNumber - 1);
        if (!lineObj) return callback(undefined);
        const text = lineObj.translateToString(true);
        const links: Array<{
          range: { start: { x: number; y: number }; end: { x: number; y: number } };
          text: string;
          activate: () => void;
        }> = [];
        URL_PATTERN.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = URL_PATTERN.exec(text)) !== null) {
          const url = m[0];
          links.push({
            range: {
              start: { x: m.index + 1, y: bufferLineNumber },
              end: { x: m.index + url.length, y: bufferLineNumber },
            },
            text: url,
            activate() {
              const clab = (window as unknown as { clab?: { externalOpen?: (u: string) => Promise<boolean> } }).clab;
              void clab?.externalOpen?.(url);
            },
          });
        }
        callback(links.length ? links : undefined);
      },
    });

    void getTerminalOutput(sessionId).then(history => {
      if (termRef.current !== term) return;
      if (history) term.write(history);
      if (pendingRef.current) {
        term.write(pendingRef.current);
        pendingRef.current = '';
      }
      readyRef.current = true;
      void resizeTerminal(term.cols, term.rows, sessionId);
    });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        return;
      }
      void resizeTerminal(term.cols, term.rows, sessionId);
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      linkProvider.dispose();
      selectionChange.dispose();
      sub.dispose();
      readyRef.current = false;
      termRef.current = null;
      pendingRef.current = '';
      term.dispose();
    };
  }, [available, state.pty, sessionId]);

  const submit = () => {
    const cmd = line.trim();
    if (!cmd || !state.running) return;
    sendLine(cmd, sessionId);
    // 管道版自己回显：cmd 的 stdin 是管道时它不回显，不补这一行用户看不见自己敲了什么。
    if (!state.pty) {
      setOutput(prev => `${prev}${state.cwd ?? ''}> ${cmd}\r\n`);
    }
    setLine('');
  };

  const prettyOutput = useMemo(() => stripAnsi(output), [output]);

  // Locate and select only. The user can refine the range before quoting.
  const locateError = () => {
    const term = termRef.current;
    let found = false;
    if (state.pty && term) {
      const buffer = term.buffer.active;
      const base = Math.max(0, buffer.length - 300);
      const rows = Array.from({ length: buffer.length - base }, (_, i) => buffer.getLine(base + i)?.translateToString(true) ?? '');
      const hit = lastTerminalError(rows);
      if (hit) {
        let end = base + hit.end;
        while (end - base - hit.start < 12 && buffer.getLine(end + 1)?.isWrapped) end++;
        term.scrollToLine(Math.max(0, base + hit.start - 2));
        term.selectLines(base + hit.start, end);
        setSelection(term.getSelection().slice(0, workspaceQuoteLimit + 1));
        found = true;
      }
    } else if (!state.pty) {
      const pre = preRef.current;
      const node = pre?.firstChild;
      const current = window.getSelection();
      if (pre && node && current && node.nodeType === Node.TEXT_NODE) {
        const tail = prettyOutput.slice(-64_000).split('\n').slice(-300);
        const hit = lastTerminalError(tail);
        if (hit) {
          const start = prettyOutput.length - tail.slice(hit.start).join('\n').length;
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + tail.slice(hit.start, hit.end + 1).join('\n').trimEnd().length);
          current.removeAllRanges();
          current.addRange(range);
          pre.scrollTop += range.getBoundingClientRect().top - pre.getBoundingClientRect().top - 24;
          setSelection(current.toString().slice(0, workspaceQuoteLimit + 1));
          found = true;
        }
      }
    }
    if (!found) MessagePlugin.info(en ? 'No recent errors found. Select output manually.' : '未找到最近的报错，可直接选取终端文字。');
  };

  const runSearch = useCallback(
    (query: string, direction: 1 | -1 | 0 = 0) => {
      const needle = query.trim();
      if (!needle) {
        setMatchCount(0);
        setMatchIndex(0);
        termRef.current?.clearSelection();
        return;
      }
      if (stateRef.current.pty && termRef.current) {
        const term = termRef.current;
        const matches = findXtermMatches(term, needle);
        setMatchCount(matches.length);
        if (!matches.length) {
          setMatchIndex(0);
          term.clearSelection();
          return;
        }
        const nextIdx =
          direction === 0
            ? matches.length - 1
            : (matchIndex + direction + matches.length) % matches.length;
        setMatchIndex(nextIdx);
        const hit = matches[nextIdx];
        term.scrollToLine(Math.max(0, hit.line - 2));
        term.select(hit.col, hit.line, hit.length);
        setSelection(term.getSelection().slice(0, workspaceQuoteLimit + 1));
      } else {
        const lower = prettyOutput.toLowerCase();
        const target = needle.toLowerCase();
        let count = 0;
        let offset = 0;
        while (offset <= lower.length - target.length) {
          const idx = lower.indexOf(target, offset);
          if (idx < 0) break;
          count += 1;
          offset = idx + target.length;
        }
        setMatchCount(count);
        setMatchIndex(count ? (direction === 0 ? count - 1 : (matchIndex + direction + count) % count) : 0);
      }
    },
    [matchIndex, prettyOutput]
  );

  useEffect(() => {
    if (!searchOpen) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [searchOpen]);

  const currentShellId =
    state.shellId || preferredShell || shells[0]?.id || '';

  const handleSwitchShell = (nextShellId: string) => {
    if (!nextShellId || nextShellId === currentShellId) return;
    onSelectShell(nextShellId);
    setError(null);
    void startTerminal(cwd, false, sessionId, nextShellId).then(res => {
      if (!res.ok) setError(res.error ?? '启动失败');
    });
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          setSearchOpen(true);
        }
      }}
    >
      {/* 状态行：运行态、Shell 切换、通道标识、搜索与控制 */}
      <div
        className="flex min-h-[30px] shrink-0 flex-wrap items-center gap-1.5 px-2.5 py-0.5 text-caption"
        style={{
          borderBottom: '1px solid var(--tc-hairline)',
          color: 'var(--td-text-color-secondary)',
        }}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: state.running ? 'var(--td-success-color)' : 'var(--td-text-color-placeholder)' }}
        />
        <span className="truncate">
          {state.running
            ? `${state.shell} 运行中`
            : state.exitCode === null
              ? '未启动'
              : `已退出（${state.exitCode}）`}
        </span>

        {shells.length > 1 && (
          <EnumSelect
            label="切换终端 Shell"
            size="compact"
            align="start"
            value={currentShellId}
            onChange={handleSwitchShell}
            options={shells.map(item => ({ value: item.id, label: item.label }))}
            triggerAttrs={{ 'data-terminal-shell-select': '' }}
          />
        )}

        <span className="ml-auto shrink-0">{state.pty ? 'PTY 交互式可用' : '管道版 无 TTY'}</span>

        {onInsert && <button type="button" data-terminal-locate-error
          className="tc-icon-btn size-8 shrink-0" onClick={locateError}
          title={en ? 'Select the latest error in the last 300 lines' : '在最近 300 行中选中最后一处报错'}
          aria-label={en ? 'Locate latest error' : '定位最近报错'}>
          <CircleAlert size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>}
        <button
          type="button"
          onClick={() => setSearchOpen(open => !open)}
          title="搜索终端输出（Ctrl+F）"
          aria-label="搜索终端输出"
          aria-pressed={searchOpen}
          className="tc-icon-btn h-8 w-8 shrink-0"
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          <Search size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>

        {!state.running && (
          <button
            type="button"
            onClick={() => {
              setError(null);
              const targetShell = currentShellId || undefined;
              void startTerminal(cwd, false, sessionId, targetShell).then(res => {
                if (!res.ok) setError(res.error ?? '启动失败');
              });
            }}
            title="启动 shell"
            aria-label="启动 shell"
            className="flex h-8 items-center gap-1 rounded-md px-2 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <Play size={14} strokeWidth={1.75} aria-hidden="true" />
            启动
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            if (termRef.current) termRef.current.clear();
            else setOutput('');
          }}
          title="清空输出"
          aria-label="清空输出"
          className="tc-icon-btn h-8 w-8 shrink-0"
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          <Eraser size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
        {state.running && (
          <button
            type="button"
            onClick={() => void killTerminal(sessionId)}
            title="结束 shell"
            aria-label="结束 shell"
            className="tc-icon-btn h-8 w-8 shrink-0"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <Square size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Resizing xterm clears its selection. Keep this action outside the terminal's layout flow. */}
      {onInsert && selection.trim() && <div className="tc-glass absolute bottom-10 right-2 z-10 flex max-w-full flex-wrap items-center gap-2 rounded-lg px-2 py-1 shadow-popup">
        <CompactButton variant="outline" onMouseDown={event => event.preventDefault()} onClick={() => {
          const selected = window.getSelection();
          const live = state.pty ? termRef.current?.getSelection() :
            selected && preRef.current?.contains(selected.anchorNode) && preRef.current.contains(selected.focusNode)
              ? selected.toString() : undefined;
          if (!live?.trim() || live.slice(0, workspaceQuoteLimit + 1) !== selection) {
            setSelection('');
            return;
          }
          const quote = workspaceQuote(en ? 'Terminal output for reference only' : '终端输出，仅供参考', live, en);
          if (!quote) return void MessagePlugin.warning(en ? 'Check sensitive content before quoting.' : '选区可能含有敏感内容，请重新选择。');
          onInsert(quote);
          termRef.current?.clearSelection();
          if (!state.pty) selected?.removeAllRanges();
          setSelection('');
        }}>{en ? 'Quote terminal selection' : '引用终端选区'}</CompactButton>
        {selection.length > workspaceQuoteLimit && <span className="text-secondary">{en ? 'First 8,000 characters' : '只引用前 8000 字符'}</span>}
      </div>}
      {searchOpen && (
        <div className="tc-term-search" data-terminal-search>
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={event => {
              const next = event.currentTarget.value;
              setSearchQuery(next);
              runSearch(next, 0);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                runSearch(searchQuery, event.shiftKey ? -1 : 1);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setSearchOpen(false);
                termRef.current?.clearSelection();
              }
            }}
            placeholder="搜索终端输出"
            aria-label="搜索终端输出关键字"
            className="tc-input h-8 min-w-0 flex-1 px-2 text-secondary"
          />
          <span className="shrink-0 text-caption tabular-nums text-[var(--td-text-color-secondary)]">
            {searchQuery.trim() ? (matchCount ? `${matchIndex + 1}/${matchCount}` : '无匹配') : ''}
          </span>
          <button
            type="button"
            className="tc-icon-btn size-8 shrink-0"
            aria-label="上一个匹配"
            title="上一个匹配"
            disabled={!matchCount}
            onClick={() => runSearch(searchQuery, -1)}
          >
            <ChevronUp size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="tc-icon-btn size-8 shrink-0"
            aria-label="下一个匹配"
            title="下一个匹配"
            disabled={!matchCount}
            onClick={() => runSearch(searchQuery, 1)}
          >
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="tc-icon-btn size-8 shrink-0"
            aria-label="关闭搜索"
            title="关闭搜索"
            onClick={() => {
              setSearchOpen(false);
              termRef.current?.clearSelection();
            }}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      )}

      {error && (
        <div
          className="shrink-0 px-3 py-1.5 text-caption"
          style={{ color: 'var(--td-text-color-secondary)', backgroundColor: 'var(--tc-hover-chrome)' }}
        >
          {error}
        </div>
      )}

      {state.pty ? (
        <div
          ref={hostRef}
          data-terminal-host
          className="min-h-0 flex-1 overflow-hidden px-1.5 py-1"
          style={{ backgroundColor: 'var(--tc-surface-chrome)' }}
        />
      ) : (
        <>
          <pre
            ref={preRef}
            className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-2.5 py-2 text-caption"
            style={{
              backgroundColor: 'var(--tc-surface-chrome)',
              color: 'var(--td-text-color-primary)',
              fontFamily: 'var(--font-mono)',
              margin: 0,
            }}
          >
            {prettyOutput}
          </pre>

          {/* 管道版输入行 */}
          <div
            className="flex h-8 shrink-0 items-center gap-1.5 px-2"
            style={{ borderTop: '1px solid var(--tc-hairline)' }}
          >
            <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              $
            </span>
            <input
              value={line}
              onChange={e => setLine(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submit();
                }
              }}
              disabled={!state.running}
              placeholder={state.running ? '输入命令，回车执行' : 'shell 未运行'}
              aria-label="终端输入"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent px-1 py-1 text-caption outline-none disabled:opacity-50"
              style={{
                color: 'var(--td-text-color-primary)',
                fontFamily: 'var(--font-mono)',
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}
