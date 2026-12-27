import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Button } from 'tdesign-react';
import { useTranslation, type MessageKey } from '../i18n';
import type { RegisteredAgent } from '../types';
import { api } from '../api';

/**
 * 登录代管终端（P2）。
 *
 * ## 交互模型
 *
 * 「打开登录」= 把**厂商自己的登录命令**拉起在一个可见会话里（PTY 优先）。
 * 用户在里面完成登录（浏览器跳转 / 选 Provider / 贴 Key），进程退出后
 * 服务端自动刷新本机连接状态，名册随之更新。
 *
 * ## 为什么输出是 <pre> 而不是 xterm
 *
 * 登录流九成是「读 URL → 浏览器操作 → 回车」，行式呈现足够；xterm 的完整
 * 终端仿真（颜色/光标）对这一步是超配。管道兜底版（无 TTY）时如实标注
 * 「交互菜单不可用」——不装作能点。
 */

interface LoginTerminalDialogProps {
  agent: RegisteredAgent;
  onClose: () => void;
  onStatusChanged?: () => void;
}

interface LoginState {
  agentId: string | null;
  running: boolean;
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  rechecking?: boolean;
  browserAuthUrl?: string;
  verificationCode?: string;
  connectionVerified?: boolean;
  checkingExisting?: boolean;
  browserFailure?: 'launchFailed' | 'networkFailed' | 'expired';
  output: string;
}

export function LoginTerminalDialog({ agent, onClose, onStatusChanged }: LoginTerminalDialogProps) {
  const { t } = useTranslation();
  const qoderBrowserAuth = agent.id === 'qoder';
  const museBrowserAuth = agent.id === 'muse-code' && agent.login?.args?.[0] === 'login';
  const browserAuth = qoderBrowserAuth || museBrowserAuth || Boolean(agent.login?.acpMethodId);
  const [verificationCode, setVerificationCode] = useState<string>();
  const title = museBrowserAuth ? t('login.muse.title') : qoderBrowserAuth ? t('login.qoder.title') : t('login.terminal.title', { name: agent.name });
  const [output, setOutput] = useState('');
  const [running, setRunning] = useState(true);
  const [pty, setPty] = useState(true);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [browserAuthUrl, setBrowserAuthUrl] = useState<string>();
  const [browserFailure, setBrowserFailure] = useState<LoginState['browserFailure']>();
  const [checkingExisting, setCheckingExisting] = useState(qoderBrowserAuth);
  const [browserOpenFailed, setBrowserOpenFailed] = useState(false);
  const [connectionVerified, setConnectionVerified] = useState<boolean>();
  const [retryCount, setRetryCount] = useState(0);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  const attempt = useRef('');
  const preRef = useRef<HTMLPreElement>(null);
  const onStatusChangedRef = useRef(onStatusChanged);
  onStatusChangedRef.current = onStatusChanged;

  // 在授权与复检都完成后刷新名册。复检可能慢于登录进程结束。
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let startRequest: Promise<Response> | undefined;
    let finished = false;
    let openedUrl: string | undefined;
    const attemptId = crypto.randomUUID();
    attempt.current = attemptId;
    const tick = async () => {
      try {
        const r = await api.get('/api/agents/login-terminal/state');
        const s = (await r.json()) as LoginState;
        if (cancelled) return;
        if (s.agentId === agent.id) {
          setOutput(s.output ?? '');
          setPty(s.pty);
          setRunning(s.running);
          setExitCode(s.exitCode);
          setRechecking(Boolean(s.rechecking));
          setConnectionVerified(s.connectionVerified);
          setCheckingExisting(Boolean(s.checkingExisting));
          setBrowserFailure(s.browserFailure);
          const url = (qoderBrowserAuth || museBrowserAuth) && s.running ? s.browserAuthUrl : undefined;
          setVerificationCode(museBrowserAuth && s.running ? s.verificationCode : undefined);
          setBrowserAuthUrl(url);
          if (qoderBrowserAuth && url && url !== openedUrl) {
            openedUrl = url;
            const bridge = (window as Window & {
              clab?: { externalOpen?: (target: string) => Promise<boolean> };
            }).clab;
            if (bridge?.externalOpen) {
              void bridge.externalOpen(url).catch(() => false).then(opened => {
                if (!cancelled) setBrowserOpenFailed(!opened);
              });
            }
          }
          if (!s.running && !s.rechecking) {
            finished = true;
            onStatusChangedRef.current?.();
            return;
          }
        }
      } catch {
        /* 下轮再取 */
      }
      if (!cancelled) timer = setTimeout(tick, 600);
    };
    // StrictMode 会立即清理第一次 effect。等它结束再发起有副作用的登录请求。
    timer = setTimeout(() => {
      startRequest = api.post('/api/agents/login-terminal/start', {
        body: JSON.stringify({ agentId: agent.id, attemptId }),
        headers: { 'Content-Type': 'application/json' },
      });
      void startRequest
        .then(async r => {
          if (cancelled) return;
          if (r.ok) {
            void tick();
            return;
          }
          const d = await r.json().catch(() => ({}));
          if (!cancelled) {
            setError(String(d.error ?? t('login.browser.startFailed')));
            setRunning(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setError(t('login.browser.startFailed'));
            setRunning(false);
          }
        });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      // 等启动请求处理完再取消，只取消这个弹窗发起的授权。
      if (startRequest && !finished) {
        void startRequest.then(r => r.ok ? api.post('/api/agents/login-terminal/stop', {
          body: JSON.stringify({ agentId: agent.id, attemptId }),
          headers: { 'Content-Type': 'application/json' },
        }) : undefined).catch(() => undefined);
      }
    };
  }, [agent.id, qoderBrowserAuth, museBrowserAuth, retryCount, t]);

  // 输出自动滚底
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [output]);

  const send = async (key?: 'up' | 'down' | 'enter' | 'back' | 'provider') => {
    if (!running || (!key && !input.trim())) return;
    const response = await api.post('/api/agents/login-terminal/write', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, attemptId: attempt.current, key, data: key ? '' : input.trim() }),
    }).catch(() => null);
    if (!response?.ok) return setError('未能提交，请检查当前登录步骤。');
    setError('');
    if (!key) setInput('');
  };

  const closeLabel = t(browserAuth ? running ? 'login.browser.cancel' : 'agentDetail.close' : 'login.terminal.close');
  const browserPhase = running
    ? checkingExisting ? 'checkingExisting'
      : (qoderBrowserAuth || museBrowserAuth) && !browserAuthUrl ? 'preparing' : 'waiting'
    : rechecking ? 'rechecking'
      : exitCode !== 0 ? browserFailure ?? 'incomplete'
        : connectionVerified !== true ? 'connectionFailed' : 'done';
  const browserStatus = t(`login.${museBrowserAuth ? 'muse' : qoderBrowserAuth ? 'qoder' : 'browser'}.${browserPhase}` as MessageKey);
  const retry = () => {
    setError('');
    setOutput('');
    setBrowserAuthUrl(undefined);
    setVerificationCode(undefined);
    setBrowserOpenFailed(false);
    setBrowserFailure(undefined);
    setCheckingExisting(qoderBrowserAuth);
    setExitCode(null);
    setRunning(true);
    setConnectionVerified(undefined);
    setRetryCount(count => count + 1);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-login-terminal
        className="tc-dialog flex max-h-[min(640px,100%)] w-[min(640px,100%)] flex-col overflow-hidden rounded-2xl"
      >
        <div
          className="flex h-[64px] shrink-0 items-center justify-between px-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="min-w-0">
            <h3 className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              {title}
            </h3>
            {!browserAuth && (
              <p className="truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {agent.login?.note ?? '按服务商提示完成授权，Clab 会自动重新检测。'}
                {pty ? '' : ` ${t('login.terminal.pipe')}`}
              </p>
            )}
          </div>
          <Button
            variant="text"
            shape="circle"
            icon={<X />}
            onClick={onClose}
            aria-label={closeLabel}
          />
        </div>

        {browserAuth ? (
          <div className="px-5 py-5 text-body" role="status" data-login-browser-status>
            {error || (browserAuthUrl && browserOpenFailed ? t('login.qoder.browserOpenFailed') : browserStatus)}
            {verificationCode && <div className="mt-4 font-mono text-title-lg font-semibold tracking-widest"
              data-muse-verification-code>{verificationCode}</div>}
            {browserAuthUrl && (
              <a
                href={browserAuthUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-3 block w-fit underline underline-offset-2"
              >
                {t(museBrowserAuth ? 'login.muse.openPage' : 'login.qoder.openPage')}
              </a>
            )}
            {!qoderBrowserAuth && !running && output && (
              <p className="mt-2 whitespace-pre-wrap text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                {output.trim()}
              </p>
            )}
          </div>
        ) : (
          <>
            <pre
              ref={preRef}
              data-login-terminal-output
              className="min-h-0 flex-1 overflow-y-auto px-5 py-3 font-mono text-caption whitespace-pre-wrap"
              style={{ color: 'var(--td-text-color-secondary)' }}
            >
              {output || t('login.terminal.starting')}
            </pre>
            {error && (
              <p className="px-5 pb-2 text-caption" style={{ color: 'var(--tc-status-danger)' }} data-login-terminal-error>
                {error}
              </p>
            )}
            {!running && exitCode !== null && (
              <p className="px-5 pb-2 text-caption" style={{ color: 'var(--tc-status-success)' }} data-login-terminal-exited>
                {t('login.terminal.exited', { code: String(exitCode) })}
              </p>
            )}
          </>
        )}

        {!browserAuth && running && pty && (
          <div className="flex flex-wrap items-center gap-2 px-5 pb-2" data-login-navigation>
            {(agent.id === 'pi' || agent.id === 'codebuddy-code') && (
              <button type="button" className="tc-btn-brand" onClick={() => void send('provider')}>
                {agent.id === 'pi' ? '选择服务商' : '登录账号'}
              </button>
            )}
            {([['up', '上一项'], ['down', '下一项'], ['enter', '确认'], ['back', '返回']] as const).map(([key, label]) => (
              <button key={key} type="button" className="tc-btn-secondary" onClick={() => void send(key)}>{label}</button>
            ))}
          </div>
        )}
        <div
          className={`flex h-[60px] shrink-0 items-center gap-2 px-5${browserAuth ? ' justify-end' : ''}`}
          style={{ borderTop: '1px solid var(--tc-divider)' }}
        >
          {!browserAuth && (
            <>
              <input
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter') void send(!input.trim() && pty ? 'enter' : undefined);
                  if (pty && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
                    e.preventDefault();
                    void send(e.key === 'ArrowUp' ? 'up' : 'down');
                  }
                }}
                placeholder={t('login.terminal.input')}
                data-login-terminal-input
                disabled={!running}
                className="h-9 min-w-0 flex-1 rounded-lg px-3 font-mono text-body outline-none"
                style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-primary)' }}
              />
              <Button variant="outline" onClick={() => void send()} disabled={!running} data-login-terminal-send>
                {t('login.terminal.send')}
              </Button>
            </>
          )}
          {browserAuth && !running && !rechecking && connectionVerified !== true && (
            <Button variant="base" onClick={retry}>{t('login.browser.retry')}</Button>
          )}
          <Button variant="outline" onClick={onClose}>
            {closeLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
