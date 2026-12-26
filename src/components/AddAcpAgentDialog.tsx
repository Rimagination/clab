import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Check,
  ExternalLink,
  Globe,
  Loader2,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { Button } from 'tdesign-react';
import { useTranslation, type MessageKey } from '../i18n';
import { useOverflowY } from '../hooks/useOverflowY';
import { api } from '../api';

/**
 * 添加 ACP Agent：搜索 ACP Registry / 手动输入 Registry ID / 本地 ACP 声明。
 *
 * 搜索只展示兼容当前平台且未被内置 Agent 覆盖的条目；添加时由服务端下载
 * 并校验 Clab 管理的运行组件。这里不直接渲染 Registry 的远程图标（CSP
 * img-src 不含远程域），用本地字块代替。
 */

interface AddAcpAgentDialogProps {
  open: boolean;
  onClose: () => void;
  /** 添加成功后回调（上层刷新名册） */
  onSaved: () => void;
}

interface AcpSearchAgent {
  id: string;
  name: string;
  version: string;
  description?: string | null;
  authors: string[];
  license?: string | null;
  website?: string | null;
  repository?: string | null;
  distribution: 'binary' | 'npx' | 'uvx';
  integrity: 'sha256' | 'registry';
  added: boolean;
}

interface RegistrySearchResponse {
  agents?: AcpSearchAgent[];
  error?: string;
  reason?: string;
}

interface AddResponse {
  agent?: { id?: string; name?: string } | null;
  id?: string;
  error?: string;
  reason?: string;
}

interface ValidateResponse {
  ok?: boolean;
  resolvedPath?: string;
  error?: string;
  reason?: string;
}

type Tab = 'search' | 'manual' | 'local';

interface ErrorSpec {
  key: MessageKey;
  params?: Record<string, string | number>;
  detail?: string;
}

interface NoticeSpec {
  key: MessageKey;
  params?: Record<string, string | number>;
}

interface LocalCheckState {
  checking: boolean;
  ok: boolean | null;
  path: string | null;
  error: ErrorSpec | null;
}

const TABS: Array<{ key: Tab; labelKey: MessageKey }> = [
  { key: 'search', labelKey: 'acp.tabSearch' },
  { key: 'manual', labelKey: 'acp.tabManual' },
  { key: 'local', labelKey: 'acp.tabLocal' },
];

const FIELD_LABEL: CSSProperties = { color: 'var(--td-text-color-secondary)' };

const EMPTY_CHECK: LocalCheckState = { checking: false, ok: null, path: null, error: null };

function errorFromServer(
  data: { error?: string; reason?: string },
  opts?: { command?: string; status?: number }
): ErrorSpec {
  const detail = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
  const technical = (key: MessageKey): ErrorSpec => ({
    key,
    ...(detail ? { detail } : {}),
  });
  switch (data.reason) {
    case 'invalid_input':
      return technical('acp.errInvalidInput');
    case 'agent_not_found':
      return { key: 'acp.errNotFound' };
    case 'unsupported_platform':
      return { key: 'acp.errUnsupportedPlatform' };
    case 'unsupported_distribution':
      return { key: 'acp.errUnsupportedDistribution' };
    case 'runner_unavailable':
      return technical('acp.errRunnerUnavailable');
    case 'download_failed':
      return technical('acp.errDownloadFailed');
    case 'checksum_mismatch':
      return technical('acp.errChecksum');
    case 'archive_invalid':
      return technical('acp.errArchiveInvalid');
    case 'install_failed':
      return technical('acp.errInstallFailed');
    case 'registry_unavailable':
      return { key: 'acp.errRegistryUnavailable' };
    case 'already_added':
      return { key: 'acp.errAlreadyAdded' };
    case 'builtin_agent':
      return { key: 'acp.errBuiltin' };
    case 'empty_command':
      return { key: 'addcli.errorNeedCommand' };
    case 'batch_wrapper':
      return { key: 'acp.batchWrapper' };
    case 'not_found':
      return opts?.command
        ? { key: 'addcli.checkNotFound', params: { command: opts.command } }
        : { key: 'acp.errNotFound' };
    case 'not_executable':
      return { key: 'acp.notExecutable' };
    default:
      return {
        key: opts?.status === 400 ? 'acp.errInvalidInput' : 'acp.errGeneric',
        ...(detail ? { detail } : {}),
      };
  }
}

function initialOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  return Array.from(trimmed)[0]!.toUpperCase();
}

export function AddAcpAgentDialog({ open, onClose, onSaved }: AddAcpAgentDialogProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const titleId = `${baseId}-title`;

  const [sessionReady, setSessionReady] = useState(false);
  const [tab, setTab] = useState<Tab>('search');

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AcpSearchAgent[] | null>(null);
  const [listError, setListError] = useState<ErrorSpec | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const [manualId, setManualId] = useState('');

  const [localName, setLocalName] = useState('');
  const [localCommand, setLocalCommand] = useState('');
  const [localArgs, setLocalArgs] = useState('');
  const [localEnv, setLocalEnv] = useState('');
  const [localCheck, setLocalCheck] = useState<LocalCheckState>(EMPTY_CHECK);

  const [actionError, setActionError] = useState<ErrorSpec | null>(null);
  const [notice, setNotice] = useState<NoticeSpec | null>(null);
  const [preparingId, setPreparingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const immediateRef = useRef(true);
  const searchSeqRef = useRef(0);
  const localCheckSeqRef = useRef(0);

  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const manualInputRef = useRef<HTMLInputElement>(null);
  const localNameRef = useRef<HTMLInputElement>(null);

  const { ref: scrollRef, el: scrollEl, overflowing } = useOverflowY<HTMLDivElement>();

  const busy = preparingId !== null || saving;
  const [searchLoading, setSearchLoading] = useState(false);
  const activeError = actionError ?? (tab === 'search' ? listError : null);

  // 打开时重置；sessionReady 避免重开时用上一轮状态触发搜索
  useEffect(() => {
    if (!open) {
      setSessionReady(false);
      return;
    }
    searchSeqRef.current += 1;
    localCheckSeqRef.current += 1;
    setTab('search');
    setQuery('');
    setResults(null);
    setSearchLoading(false);
    setListError(null);
    setActionError(null);
    setNotice(null);
    setPreparingId(null);
    setSaving(false);
    setManualId('');
    setLocalName('');
    setLocalCommand('');
    setLocalArgs('');
    setLocalEnv('');
    setLocalCheck(EMPTY_CHECK);
    immediateRef.current = true;
    setRefreshTick(v => v + 1);
    setSessionReady(true);
  }, [open]);

  // 打开时锁住页面滚动并记录/恢复焦点
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
      previous?.focus?.();
    };
  }, [open]);

  // 焦点落到当前页签的首要输入控件
  useEffect(() => {
    if (!open || !sessionReady) return;
    const target =
      tab === 'search'
        ? searchInputRef.current
        : tab === 'manual'
          ? manualInputRef.current
          : localNameRef.current;
    target?.focus();
  }, [open, sessionReady, tab]);

  // 搜索：输入防抖 300ms；提交/添加后立即刷新
  useEffect(() => {
    if (!open || !sessionReady || tab !== 'search') return;
    const seq = ++searchSeqRef.current;
    const controller = new AbortController();
    const delay = immediateRef.current ? 0 : 300;
    immediateRef.current = false;
    const timer = window.setTimeout(() => {
      const trimmed = query.trim();
      const limit = trimmed ? 30 : 512;
      setListError(null);
      setSearchLoading(true);
      api
        .get(`/api/agents/acp-registry/search?query=${encodeURIComponent(trimmed)}&limit=${limit}`, {
          signal: controller.signal,
        })
        .then(async r => {
          const data = (await r.json().catch(() => ({}))) as RegistrySearchResponse;
          if (seq !== searchSeqRef.current || controller.signal.aborted) return;
          if (!r.ok) {
            setListError(
              data.reason
                ? errorFromServer(data, { status: r.status })
                : {
                    key: 'acp.searchFailed',
                    ...(typeof data.error === 'string' && data.error.trim()
                      ? { detail: data.error.trim() }
                      : {}),
                  }
            );
            setSearchLoading(false);
            return;
          }
          setListError(null);
          setResults(Array.isArray(data.agents) ? data.agents : []);
          setSearchLoading(false);
        })
        .catch((e: unknown) => {
          if (seq !== searchSeqRef.current || controller.signal.aborted) return;
          const detail = e instanceof Error && e.name !== 'AbortError' ? e.message : '';
          setListError({ key: 'acp.searchFailed', ...(detail ? { detail } : {}) });
          setSearchLoading(false);
        });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, sessionReady, tab, query, refreshTick]);

  // Esc：有搜索词先清空；准备期间不关闭；否则关闭
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229 || e.repeat) return;
      e.stopPropagation();
      if (preparingId !== null || saving) {
        e.preventDefault();
        return;
      }
      if (tab === 'search' && query.length > 0 && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        immediateRef.current = false;
        setQuery('');
        setListError(null);
        setActionError(null);
        setNotice(null);
        searchInputRef.current?.focus();
        return;
      }
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, tab, query, preparingId, saving, onClose]);

  if (!open) return null;

  const requestClose = () => {
    if (preparingId !== null || saving) return;
    onClose();
  };

  const scrollToTop = () => {
    window.requestAnimationFrame(() => {
      scrollEl?.scrollTo({ top: 0 });
    });
  };

  const markRowAdded = (agentId: string) => {
    setResults(prev =>
      prev ? prev.map(item => (item.id === agentId ? { ...item, added: true } : item)) : prev
    );
  };

  const addRegistry = async (rawId: string, mode: 'search' | 'manual') => {
    const agentId = rawId.trim();
    if (!agentId || preparingId !== null || saving) return;
    setPreparingId(agentId);
    setActionError(null);
    setNotice(null);
    try {
      const r = await api.post('/api/agents/custom-acp', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'registry', agentId }),
      });
      const data = (await r.json().catch(() => ({}))) as AddResponse;
      if (!r.ok) {
        if (data.reason === 'already_added') markRowAdded(agentId);
        setActionError(errorFromServer(data, { status: r.status }));
        scrollToTop();
        return;
      }
      markRowAdded(agentId);
      const name =
        typeof data.agent?.name === 'string' && data.agent.name.trim()
          ? data.agent.name.trim()
          : agentId;
      setNotice({ key: 'acp.addedStatus', params: { name } });
      if (mode === 'manual') setManualId('');
      onSaved();
      immediateRef.current = true;
      setRefreshTick(v => v + 1);
    } catch (e: unknown) {
      const detail = e instanceof Error ? e.message : '';
      setActionError({ key: 'acp.errGeneric', ...(detail ? { detail } : {}) });
      scrollToTop();
    } finally {
      setPreparingId(null);
    }
  };

  const runLocalCheck = async () => {
    if (localCheck.checking || preparingId !== null || saving) return;
    const command = localCommand.trim();
    if (!command) {
      setLocalCheck({
        checking: false,
        ok: false,
        path: null,
        error: { key: 'addcli.errorNeedCommand' },
      });
      return;
    }
    const seq = ++localCheckSeqRef.current;
    setLocalCheck({ checking: true, ok: null, path: null, error: null });
    setActionError(null);
    setNotice(null);
    try {
      const r = await api.post('/api/agents/custom-acp/validate-local', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command }),
      });
      const data = (await r.json().catch(() => ({}))) as ValidateResponse;
      if (seq !== localCheckSeqRef.current) return;
      if (r.ok && data.ok === true && typeof data.resolvedPath === 'string') {
        setLocalCheck({ checking: false, ok: true, path: data.resolvedPath, error: null });
        return;
      }
      setLocalCheck({
        checking: false,
        ok: false,
        path: null,
        error: errorFromServer(data, { command, status: r.status }),
      });
    } catch (e: unknown) {
      if (seq !== localCheckSeqRef.current) return;
      const detail = e instanceof Error ? e.message : '';
      setLocalCheck({
        checking: false,
        ok: false,
        path: null,
        error: { key: 'addcli.checkFailed', ...(detail ? { detail } : {}) },
      });
    }
  };

  const saveLocal = async () => {
    if (preparingId !== null || saving) return;
    const name = localName.trim();
    const command = localCommand.trim();
    if (!name) {
      setActionError({ key: 'acp.needName' });
      setNotice(null);
      localNameRef.current?.focus();
      scrollToTop();
      return;
    }
    if (!command) {
      setActionError({ key: 'addcli.errorNeedCommand' });
      setNotice(null);
      scrollToTop();
      return;
    }
    setSaving(true);
    setActionError(null);
    setNotice(null);
    try {
      const r = await api.post('/api/agents/custom-acp', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'local',
          name,
          command,
          args: localArgs,
          env: localEnv,
        }),
      });
      const data = (await r.json().catch(() => ({}))) as AddResponse;
      if (!r.ok) {
        setActionError(errorFromServer(data, { command, status: r.status }));
        scrollToTop();
        return;
      }
      onSaved();
      onClose();
    } catch (e: unknown) {
      const detail = e instanceof Error ? e.message : '';
      setActionError({ key: 'acp.errGeneric', ...(detail ? { detail } : {}) });
      scrollToTop();
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (preparingId !== null || saving) return;
    if (tab === 'search') {
      setActionError(null);
      setNotice(null);
      immediateRef.current = true;
      setRefreshTick(v => v + 1);
      return;
    }
    if (tab === 'manual') {
      void addRegistry(manualId, 'manual');
      return;
    }
    void saveLocal();
  };

  const switchTab = (next: Tab) => {
    if (next === tab || preparingId !== null || saving) return;
    setTab(next);
    setActionError(null);
    setListError(null);
    setNotice(null);
  };

  const renderError = (spec: ErrorSpec) => {
    const primary = t(spec.key, spec.params);
    const detail = spec.detail && spec.detail !== primary ? spec.detail : '';
    return (
      <>
        <span>{primary}</span>
        {detail && <span className="mt-0.5 block break-words opacity-80">{detail}</span>}
      </>
    );
  };

  const renderInlineError = (spec: ErrorSpec): string => {
    const primary = t(spec.key, spec.params);
    const detail = spec.detail && spec.detail !== primary ? spec.detail : '';
    return detail ? `${primary} ${detail}` : primary;
  };

  const distributionLabel = (d: AcpSearchAgent['distribution']): string =>
    d === 'binary' ? t('acp.distBinary') : d === 'npx' ? t('acp.distNpm') : t('acp.distUvx');

  const onDialogKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const root = dialogRef.current;
    if (!root) return;
    const selector =
      'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const nodes = Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
      node => node.tabIndex !== -1 && node.getClientRects().length > 0
    );
    if (nodes.length === 0) {
      e.preventDefault();
      return;
    }
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !root.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const footerHint =
    preparingId !== null || saving
      ? t('acp.preparingHint')
      : tab === 'search'
        ? t('acp.footerHint')
        : tab === 'manual'
          ? t('acp.manualFootHint')
          : t('acp.localFootHint');

  const submitBusy = tab === 'manual' ? preparingId !== null : saving;
  const submitDisabled =
    busy ||
    (tab === 'manual' ? !manualId.trim() : !localName.trim() || !localCommand.trim());

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-add-acp-dialog
        className="tc-dialog tc-pop-in flex h-[640px] max-h-full w-full max-w-[600px] flex-col overflow-hidden rounded-2xl"
        onKeyDown={onDialogKeyDown}
      >
        <div
          className="flex h-[72px] shrink-0 items-center justify-between px-5"
          style={{ borderBottom: '1px solid var(--tc-divider)' }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Globe size={16} className="shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
            <h2
              id={titleId}
              className="truncate text-body-lg font-medium"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              {t('acp.title')}
            </h2>
          </div>
          <Button
            type="button"
            variant="text"
            shape="circle"
            icon={<X size={14} />}
            onClick={requestClose}
            disabled={busy}
            aria-label={t('addcli.close')}
            title={t('addcli.close')}
            data-acp-close
          />
        </div>

        <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 px-5 pt-4">
            <div
              role="tablist"
              aria-label={t('acp.title')}
              className="flex rounded-lg p-0.5"
              style={{ backgroundColor: 'var(--td-bg-color-component)' }}
              data-acp-tabs
            >
              {TABS.map(({ key, labelKey }) => {
                const active = tab === key;
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    disabled={busy}
                    onClick={() => switchTab(key)}
                    data-acp-tab={key}
                    className="h-8 min-w-0 flex-1 truncate rounded-md px-2 text-secondary transition-colors disabled:cursor-not-allowed"
                    style={{
                      backgroundColor: active ? 'var(--td-bg-color-container)' : 'transparent',
                      color: active
                        ? 'var(--td-text-color-primary)'
                        : 'var(--td-text-color-secondary)',
                    }}
                  >
                    {t(labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          {tab === 'search' && (
            <div className="shrink-0 px-5 pb-1 pt-3">
              <div className="relative">
                <Search
                  size={14}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  role="searchbox"
                  value={query}
                  onChange={e => {
                    setQuery(e.target.value);
                    setListError(null);
                    setActionError(null);
                    setNotice(null);
                    immediateRef.current = false;
                  }}
                  maxLength={120}
                  enterKeyHint="search"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  disabled={busy}
                  aria-label={t('acp.searchLabel')}
                  placeholder={t('acp.searchPlaceholder')}
                  data-acp-search-input
                  className="tc-input h-8 w-full pl-9 pr-9 text-body"
                />
                {searchLoading ? (
                  <Loader2
                    size={14}
                    className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 animate-spin"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  />
                ) : query.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      immediateRef.current = false;
                      setQuery('');
                      setListError(null);
                      setActionError(null);
                      setNotice(null);
                      searchInputRef.current?.focus();
                    }}
                    aria-label={t('contacts.clearSearch')}
                    title={t('contacts.clearSearch')}
                    data-acp-search-clear
                    className="absolute right-0 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    <X size={14} />
                  </button>
                ) : null}
              </div>
            </div>
          )}

          <div
            ref={scrollRef}
            data-acp-scroll
            data-fade={overflowing ? '1' : undefined}
            className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto px-5 pb-4 pt-3"
          >
            {activeError && (
              <div
                role="alert"
                data-acp-error
                className="mb-3 flex items-start gap-2 rounded-lg px-3 py-2 text-secondary"
                style={{
                  backgroundColor: 'var(--td-error-color-light)',
                  color: 'var(--td-error-color)',
                }}
              >
                <AlertCircle size={14} className="mt-0.5 shrink-0" />
                <div className="min-w-0 break-words">{renderError(activeError)}</div>
              </div>
            )}

            {notice && (
              <div
                role="status"
                data-acp-notice
                className="mb-3 flex items-center gap-2 rounded-lg px-3 py-2 text-secondary"
                style={{
                  backgroundColor: 'var(--td-bg-color-component)',
                  color: 'var(--td-text-color-primary)',
                }}
              >
                <Check size={14} className="shrink-0" style={{ color: 'var(--tc-status-success)' }} />
                <span className="min-w-0 break-words">{t(notice.key, notice.params)}</span>
              </div>
            )}

            {tab === 'search' && (
              <>
                {searchLoading && (results === null || results.length === 0) ? (
                  <div
                    role="status"
                    data-acp-loading
                    className="flex min-h-[200px] flex-col items-center justify-center gap-2 text-secondary"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                  >
                    <Loader2 size={16} className="animate-spin" />
                    <span>{t('acp.searching')}</span>
                  </div>
                ) : null}

                {searchLoading && results !== null && results.length > 0 ? (
                  <div
                    role="status"
                    className="mb-2 flex items-center gap-2 text-caption"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    <Loader2 size={14} className="animate-spin" />
                    <span>{t('acp.searching')}</span>
                  </div>
                ) : null}

                {!searchLoading && results !== null && results.length === 0 && !activeError ? (
                  <div
                    data-acp-empty
                    className="flex min-h-[200px] flex-col items-center justify-center gap-2 rounded-xl px-4 py-8 text-center"
                    style={{ border: '1px dashed var(--tc-divider)' }}
                  >
                    <Search size={16} style={{ color: 'var(--td-text-color-placeholder)' }} />
                    <p className="text-body" style={{ color: 'var(--td-text-color-secondary)' }}>
                      {t('acp.empty')}
                    </p>
                    <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      {t('acp.emptyHint')}
                    </p>
                  </div>
                ) : null}

                {results !== null && results.length > 0 ? (
                  <div className="flex flex-col gap-2" role="list" aria-busy={searchLoading}>
                    {results.map(item => {
                      const isPreparing = preparingId === item.id;
                      const site = item.website || item.repository;
                      return (
                        <article
                          key={item.id}
                          role="listitem"
                          data-acp-row={item.id}
                          className="rounded-xl p-3"
                          style={{
                            border: '1px solid var(--tc-divider)',
                            backgroundColor: 'var(--td-bg-color-container)',
                          }}
                        >
                          <div className="flex items-start gap-3">
                            <span
                              aria-hidden="true"
                              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-body-lg font-medium"
                              style={{
                                backgroundColor: 'var(--td-brand-color-light)',
                                color: 'var(--td-brand-color)',
                              }}
                            >
                              {initialOf(item.name)}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <h3
                                  className="break-words text-body-lg font-medium"
                                  style={{ color: 'var(--td-text-color-primary)' }}
                                >
                                  {item.name}
                                </h3>
                                <span
                                  className="text-caption"
                                  style={{ color: 'var(--td-text-color-placeholder)' }}
                                >
                                  v{item.version}
                                </span>
                              </div>

                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                <span
                                  className="rounded px-1.5 py-0.5 text-caption"
                                  style={{
                                    backgroundColor: 'var(--td-bg-color-component)',
                                    color: 'var(--td-text-color-secondary)',
                                  }}
                                >
                                  {distributionLabel(item.distribution)}
                                </span>
                                {item.integrity === 'sha256' && (
                                  <span
                                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption"
                                    style={{
                                      backgroundColor: 'var(--td-bg-color-component)',
                                      color: 'var(--tc-status-success)',
                                    }}
                                  >
                                    <ShieldCheck size={14} />
                                    {t('acp.shaVerified')}
                                  </span>
                                )}
                              </div>

                              {(item.authors.length > 0 || item.license) && (
                                <p
                                  className="mt-1.5 flex flex-wrap gap-x-2 text-caption"
                                  style={{ color: 'var(--td-text-color-placeholder)' }}
                                >
                                  {item.authors.length > 0 && (
                                    <span className="max-w-full truncate">{item.authors.join(', ')}</span>
                                  )}
                                  {item.license && <span>{item.license}</span>}
                                </p>
                              )}

                              {item.description && (
                                <p
                                  className="mt-1.5 line-clamp-2 break-words text-secondary"
                                  style={{ color: 'var(--td-text-color-secondary)' }}
                                >
                                  {item.description}
                                </p>
                              )}

                              <div className="mt-2 flex items-center justify-end gap-1">
                                {site && (
                                  <a
                                    href={site}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label={t('acp.openSite', { name: item.name })}
                                    title={t('acp.openSite', { name: item.name })}
                                    data-acp-site={item.id}
                                    className="tc-icon-btn inline-flex items-center justify-center"
                                    style={{ color: 'var(--td-text-color-secondary)' }}
                                  >
                                    <ExternalLink size={14} />
                                  </a>
                                )}
                                {item.added && !isPreparing ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    className="tc-btn-secondary"
                                    disabled
                                    data-acp-add={item.id}
                                  >
                                    <Check size={14} />
                                    {t('acp.added')}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    theme="primary"
                                    className="tc-btn-brand"
                                    disabled={busy}
                                    onClick={() => void addRegistry(item.id, 'search')}
                                    data-acp-add={item.id}
                                  >
                                    {isPreparing && <Loader2 size={14} className="animate-spin" />}
                                    {isPreparing
                                      ? item.distribution === 'binary'
                                        ? t('acp.downloading')
                                        : t('acp.preparing')
                                      : t('acp.add')}
                                  </Button>
                                )}
                              </div>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : null}
              </>
            )}

            {tab === 'manual' && (
              <div data-acp-manual>
                <p className="text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('acp.manualHint')}
                </p>
                <div className="mt-3">
                  <label
                    htmlFor={`${baseId}-registry-id`}
                    className="mb-1 block text-secondary"
                    style={FIELD_LABEL}
                  >
                    {t('acp.registryId')}
                  </label>
                  <input
                    id={`${baseId}-registry-id`}
                    ref={manualInputRef}
                    value={manualId}
                    onChange={e => {
                      setManualId(e.target.value);
                      setActionError(null);
                      setNotice(null);
                    }}
                    maxLength={128}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    disabled={busy}
                    placeholder={t('acp.registryIdPlaceholder')}
                    data-acp-registry-id
                    className="tc-input h-8 w-full px-3 font-mono text-body"
                  />
                </div>
              </div>
            )}

            {tab === 'local' && (
              <div className="space-y-3" data-acp-local>
                <p className="text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {t('acp.localHint')}
                </p>

                <div>
                  <label
                    htmlFor={`${baseId}-local-name`}
                    className="mb-1 block text-secondary"
                    style={FIELD_LABEL}
                  >
                    {t('addcli.name')}
                  </label>
                  <input
                    id={`${baseId}-local-name`}
                    ref={localNameRef}
                    value={localName}
                    onChange={e => {
                      setLocalName(e.target.value);
                      setActionError(null);
                      setNotice(null);
                    }}
                    maxLength={160}
                    disabled={busy}
                    placeholder={t('acp.namePlaceholder')}
                    data-acp-local-name
                    className="tc-input h-8 w-full px-3 text-body"
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-local-command`}
                    className="mb-1 block text-secondary"
                    style={FIELD_LABEL}
                  >
                    {t('addcli.command')}
                  </label>
                  <div className="flex gap-2">
                    <input
                      id={`${baseId}-local-command`}
                      value={localCommand}
                      onChange={e => {
                        localCheckSeqRef.current += 1;
                        setLocalCommand(e.target.value);
                        setLocalCheck(EMPTY_CHECK);
                        setActionError(null);
                        setNotice(null);
                      }}
                      maxLength={460}
                      spellCheck={false}
                      disabled={busy}
                      placeholder="agent-acp 或 C:\tools\agent.exe"
                      data-acp-local-command
                      className="tc-input h-8 min-w-0 flex-1 px-3 font-mono text-body"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="tc-btn-secondary"
                      onClick={() => void runLocalCheck()}
                      disabled={localCheck.checking || busy}
                      data-acp-local-check
                    >
                      {localCheck.checking ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Check size={14} />
                      )}
                      {t('addcli.check')}
                    </Button>
                  </div>
                  <p
                    className="mt-1 text-caption"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    {t('acp.commandHint')}
                  </p>
                  {localCheck.ok === true && localCheck.path && (
                    <p
                      className="mt-1 truncate text-caption"
                      style={{ color: 'var(--tc-status-success)' }}
                      title={localCheck.path}
                      data-acp-local-check-ok
                    >
                      {t('addcli.checkOk', { path: localCheck.path })}
                    </p>
                  )}
                  {localCheck.ok === false && localCheck.error && (
                    <p
                      className="mt-1 break-words text-caption"
                      style={{ color: 'var(--tc-status-danger)' }}
                      data-acp-local-check-error
                    >
                      {renderInlineError(localCheck.error)}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-local-args`}
                    className="mb-1 block text-secondary"
                    style={FIELD_LABEL}
                  >
                    {t('addcli.args')}
                  </label>
                  <textarea
                    id={`${baseId}-local-args`}
                    value={localArgs}
                    onChange={e => {
                      setLocalArgs(e.target.value);
                      setActionError(null);
                      setNotice(null);
                    }}
                    rows={2}
                    spellCheck={false}
                    disabled={busy}
                    data-acp-local-args
                    className="tc-input w-full px-3 py-2 font-mono text-body"
                    style={{ resize: 'vertical' }}
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-local-env`}
                    className="mb-1 block text-secondary"
                    style={FIELD_LABEL}
                  >
                    {t('acp.env')}
                  </label>
                  <textarea
                    id={`${baseId}-local-env`}
                    value={localEnv}
                    onChange={e => {
                      setLocalEnv(e.target.value);
                      setActionError(null);
                      setNotice(null);
                    }}
                    rows={2}
                    spellCheck={false}
                    disabled={busy}
                    placeholder="API_KEY=..."
                    data-acp-local-env
                    className="tc-input w-full px-3 py-2 font-mono text-body"
                    style={{ resize: 'vertical' }}
                  />
                  <p
                    className="mt-1 text-caption"
                    style={{ color: 'var(--td-text-color-placeholder)' }}
                  >
                    {t('acp.envHint')}
                  </p>
                </div>
              </div>
            )}
          </div>

          <div
            className="flex h-[64px] shrink-0 items-center justify-between gap-3 px-5"
            style={{ borderTop: '1px solid var(--tc-divider)' }}
          >
            <span
              className="min-w-0 flex-1 truncate text-caption"
              style={{ color: 'var(--td-text-color-placeholder)' }}
              role="status"
              aria-live="polite"
            >
              {footerHint}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {tab === 'search' ? (
                <Button
                  type="button"
                  variant="outline"
                  className="tc-btn-secondary"
                  onClick={requestClose}
                  disabled={busy}
                  data-acp-done
                >
                  {t('acp.done')}
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    className="tc-btn-secondary"
                    onClick={requestClose}
                    disabled={busy}
                  >
                    {t('addcli.cancel')}
                  </Button>
                  <Button
                    type="submit"
                    theme="primary"
                    className="tc-btn-brand"
                    disabled={submitDisabled}
                    data-acp-submit
                  >
                    {submitBusy && <Loader2 size={14} className="animate-spin" />}
                    {submitBusy ? t('acp.preparing') : t('acp.add')}
                  </Button>
                </>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
