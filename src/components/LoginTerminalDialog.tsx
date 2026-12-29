import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CircleAlert, CircleCheck, CornerDownLeft, ExternalLink, KeyRound, LoaderCircle, Undo2 } from 'lucide-react';
import { CompactButton } from './CompactButton';
import { useTranslation, type MessageKey } from '../i18n';
import { agentStatusViewOf, type RegisteredAgent } from '../types';
import { signInStep } from '../agentSignIn';
import { SettingDisclosure } from './SettingDisclosure';
import { api } from '../api';
import { useOverflowY } from '../hooks/useOverflowY';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { AgentAvatar } from './AgentAvatar';
import { FeatureDialog } from './FeatureDialog';

// Only the current action is shown by default. The original session stays
// available under advanced details for unrecognized provider prompts.

const menuActions = [['up', ArrowUp], ['down', ArrowDown], ['enter', CornerDownLeft], ['back', Undo2]] as const;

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
  const [pty, setPty] = useState<boolean>();
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [browserAuthUrl, setBrowserAuthUrl] = useState<string>();
  const [browserFailure, setBrowserFailure] = useState<LoginState['browserFailure']>();
  const [checkingExisting, setCheckingExisting] = useState(true);
  const [reused, setReused] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [providerStarted, setProviderStarted] = useState(false);
  const [browserOpenFailed, setBrowserOpenFailed] = useState(false);
  const [connectionVerified, setConnectionVerified] = useState<boolean>();
  const [request, setRequest] = useState({ checkExisting: true });
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  const attempt = useRef('');
  const preRef = useRef<HTMLPreElement>(null);
  const scroll = useOverflowY<HTMLDivElement>();
  const narrow = useMediaQuery('(max-width: 380px)');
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
          if (!s.running) { setInput(''); setError(''); }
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
    timer = setTimeout(async () => {
      // Qoder checks in its runner. For the others, re-probe just this agent
      // before launching anything. Never infer access from a desktop icon.
      if (!qoderBrowserAuth && request.checkExisting) {
        const fresh = await api.get('/api/agents/' + encodeURIComponent(agent.id) + '?probe=1',
          { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
        if (cancelled) return;
        const local: RegisteredAgent | undefined = fresh?.agent;
        if (local?.id === agent.id && local.status?.availability === 'ready' && agentStatusViewOf(local).key === 'ready') {
          setReused(true);
          setCheckingExisting(false);
          setConnectionVerified(true);
          setRunning(false);
          onStatusChangedRef.current?.();
          return;
        }
        if (local?.id !== agent.id || local.status?.availability !== 'needs-auth') {
          setUncertain(true);
          setCheckingExisting(false);
          setRunning(false);
          setError(t('login.step.uncertain'));
          return;
        }
      }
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
  }, [agent.id, qoderBrowserAuth, museBrowserAuth, request, t]);

  // 输出自动滚底
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [output, advanced]);

  const send = async (key?: 'up' | 'down' | 'enter' | 'back' | 'provider', data = input.trim()) => {
    if (!running || (!key && !data)) return;
    const response = await api.post('/api/agents/login-terminal/write', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, attemptId: attempt.current, key, data: key ? '' : data }),
    }).catch(() => null);
    if (!response?.ok) return setError(t('login.terminal.sendFailed'));
    if (key === 'provider') setProviderStarted(true);
    setError('');
    if (!key) setInput('');
  };

  const closeLabel = t(running ? 'login.browser.cancel' : 'agentDetail.close');
  const phase = running
    ? checkingExisting ? 'checkingExisting'
      : (qoderBrowserAuth || museBrowserAuth) && !browserAuthUrl ? 'preparing' : 'waiting'
    : rechecking ? 'rechecking'
      : connectionVerified === true ? 'done'
        : exitCode !== 0 ? browserFailure ?? 'incomplete' : 'connectionFailed';
  const canRetry = !running && !rechecking && phase !== 'done';
  const openFailed = browserAuthUrl && browserOpenFailed;
  const step = signInStep(agent.id, output, providerStarted);
  const inTerminal = !browserAuth && running && !checkingExisting;
  const interactive = inTerminal && pty === true;
  const canWrite = inTerminal && (advanced || step.kind === 'code' || step.kind === 'secret');
  const pageUrl = browserAuthUrl || (inTerminal && step.url);
  const code = verificationCode || (inTerminal && step.deviceCode);
  const failed = Boolean(error || openFailed || canRetry);
  const StatusIcon = failed ? CircleAlert : phase === 'done' ? CircleCheck : LoaderCircle;
  const provider = museBrowserAuth ? 'muse' : qoderBrowserAuth ? 'qoder' : browserAuth ? 'browser' : 'terminal';
  const status = error || (checkingExisting && running ? t('login.step.checking') : reused ? t('login.step.reused')
    : inTerminal ? t(`login.step.${step.kind}`, { name: agent.name })
    : openFailed ? t('login.qoder.browserOpenFailed')
    : t(`login.${provider}.${phase}` as MessageKey, { name: agent.name }));
  const retry = (checkExisting = false) => {
    setError('');
    setOutput('');
    setInput('');
    setPty(undefined);
    setBrowserAuthUrl(undefined);
    setVerificationCode(undefined);
    setBrowserOpenFailed(false);
    setBrowserFailure(undefined);
    setCheckingExisting(checkExisting || qoderBrowserAuth);
    setUncertain(false);
    setReused(false);
    setAdvanced(false);
    setProviderStarted(false);
    setExitCode(null);
    setRunning(true);
    setConnectionVerified(undefined);
    setRequest({ checkExisting });
  };

  const inputLabel = t(step.kind === 'code' ? 'login.muse.code' : step.kind === 'secret' ? 'login.step.key' : 'login.terminal.input');
  const height = browserAuth ? (museBrowserAuth ? 264 : 216) : advanced ? 448
    : !running && !output ? 216 : step.kind === 'menu' || code || step.kind === 'confirm' ? 348 : 264;
  return (
    <FeatureDialog title={title} width={browserAuth ? 424 : 480} height={height + (narrow ? 56 : 0)}
      anchor="data-login-terminal" onClose={onClose} closeOnOverlayClick
      heading={
        <div className="flex min-w-0 items-center gap-3">
          <AgentAvatar id={agent.id} name={agent.name} icon={agent.icon} src={agent.logoUrl}
            color={agent.color} showTooltip={false} />
          <span className="truncate text-title-lg font-semibold" title={title}>{title}</span>
        </div>
      }>
      <div ref={scroll.ref} data-fade={scroll.overflowing ? '1' : undefined}
        className="clab-feature-body tc-scroll-fade flex flex-1 flex-col gap-3 text-body">
          <div role="status" data-login-browser-status={browserAuth || undefined} data-login-step={inTerminal ? step.kind : phase}
            data-login-terminal-error={error ? true : undefined} data-login-terminal-exited={!browserAuth && !running || undefined}
            className="my-auto grid shrink-0 gap-3">
            {code && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--tc-surface-raised-2)] px-4 py-3 max-[380px]:px-3">
                <span className="inline-flex items-center gap-2 text-[var(--td-text-color-secondary)]">
                  <KeyRound size={16} aria-hidden="true" />
                  {t('login.muse.code')}
                </span>
                <span dir="ltr" data-muse-verification-code={museBrowserAuth || undefined}
                  className="select-all font-mono text-display font-semibold leading-tight tracking-widest">
                  {code}
                </span>
              </div>
            )}
            <div className="flex items-center gap-3 leading-normal [overflow-wrap:anywhere]">
              {!code && (!inTerminal || failed || step.kind === 'browser') && (
                <StatusIcon size={20} aria-hidden="true"
                  className={`shrink-0${StatusIcon === LoaderCircle ? ' motion-safe:animate-spin' : ''}`}
                  style={{ color: failed ? 'var(--tc-status-warn)' : phase === 'done'
                    ? 'var(--tc-status-ok)' : 'var(--td-text-color-secondary)' }} />
              )}
              {status}
            </div>
            {inTerminal && step.kind === 'menu' && step.choice && (
              <div className="whitespace-pre-line rounded-xl bg-[var(--tc-surface-raised-2)] px-4 py-3 font-medium [overflow-wrap:anywhere]">{step.choice}</div>
            )}
            {inTerminal && step.kind === 'confirm' && step.question && (
              <p className="text-body [overflow-wrap:anywhere]">{step.question}</p>
            )}
          </div>
        {interactive && step.kind === 'provider' && (
          <button type="button" className="tc-btn-brand self-start shrink-0" onClick={() => void send('provider')}>
            {t(agent.id === 'pi' ? 'login.terminal.provider' : 'login.terminal.account')}
          </button>
        )}
        {inTerminal && step.kind === 'confirm' && step.yesNo && (
          <div className="flex gap-2">
            <button type="button" className="tc-btn-secondary" onClick={() => void send(undefined, 'n')}>{t('login.step.no')}</button>
            <button type="button" className="tc-btn-brand" onClick={() => void send(undefined, 'y')}>{t('login.step.yes')}</button>
          </div>
        )}
        {interactive && step.kind === 'confirm' && !step.yesNo && !advanced &&
          <button type="button" className="tc-btn-brand self-start" onClick={() => void send('enter')}>{t('login.terminal.enter')}</button>}
        {interactive && (step.kind === 'menu' || advanced) && (
          <div className="flex flex-wrap items-center gap-2" data-login-navigation>
            {menuActions.map(([key, Icon]) => (
              <CompactButton key={key} variant={key === 'enter' ? 'base' : 'outline'}
                theme={key === 'enter' ? 'primary' : 'default'} icon={<Icon size={14} aria-hidden="true" />}
                onClick={() => void send(key)}>{t(`login.terminal.${key}`)}</CompactButton>
            ))}
          </div>
        )}
        {!browserAuth && (inTerminal || output) && (
          <SettingDisclosure label={t('login.step.details')} open={advanced}
            onToggle={event => setAdvanced(event.currentTarget.open)}>
            {agent.login?.note && <p className="text-secondary mb-2">{agent.login.note}</p>}
            {pty === false && <p className="mb-2 text-secondary">{t('login.terminal.pipe')}</p>}
            <pre ref={preRef} data-login-terminal-output tabIndex={0}
              aria-label={t('login.terminal.output')}
              className="max-h-36 select-text overflow-y-auto whitespace-pre-wrap rounded-xl bg-[var(--tc-surface-raised-2)] px-4 py-3 font-mono text-secondary leading-loose [overflow-wrap:anywhere]">
              {output || t('login.terminal.starting')}
            </pre>
          </SettingDisclosure>
        )}
      </div>
      <div className={`clab-feature-footer flex-wrap${narrow && !canWrite ? ' flex-col-reverse [&>*]:w-full' : ''}`}>
        {canWrite && (
          <input value={input} onChange={e => setInput(e.target.value)} type={step.kind === 'secret' ? 'password' : 'text'}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') void send(!input.trim() && interactive ? 'enter' : undefined);
              if (interactive && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.preventDefault();
                void send(e.key === 'ArrowUp' ? 'up' : 'down');
              }
            }}
            autoComplete="off" spellCheck={false} data-login-terminal-input
            aria-label={inputLabel} placeholder={inputLabel}
            className="tc-input h-8 min-w-0 flex-1 px-3 text-body max-[440px]:basis-full" />
        )}
        <button type="button" className={phase === 'done' ? 'tc-btn-brand' : 'tc-btn-secondary'} onClick={onClose}>
          {closeLabel}
        </button>
        {canWrite && <button type="button" className="tc-btn-brand" onClick={() => void send()}
          disabled={!input.trim()} data-login-terminal-send>{t('login.terminal.send')}</button>}
        {pageUrl && (
          <a href={pageUrl} target="_blank" rel="noopener noreferrer" className="tc-btn-brand no-underline">
            {t(museBrowserAuth ? 'login.muse.openPage' : qoderBrowserAuth ? 'login.qoder.openPage' : 'login.step.open')}
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
        {reused && <button type="button" className="tc-btn-secondary" onClick={() => retry()}>{t('login.step.switch')}</button>}
        {uncertain && <button type="button" className="tc-btn-secondary" onClick={() => retry(true)}>{t('contacts.recheckConnection')}</button>}
        {canRetry && <button type="button" className="tc-btn-brand" onClick={() => retry()}>
          {t(uncertain ? 'login.step.continue' : browserAuth ? 'login.browser.retry' : 'login.terminal.retry')}
        </button>}
      </div>
    </FeatureDialog>
  );
}
