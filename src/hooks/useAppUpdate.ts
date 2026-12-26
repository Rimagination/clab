import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from '../i18n';
import type { UpdateState } from '../../shared/update';

interface UpdateBridge {
  update?: {
    getState: () => Promise<UpdateState>;
    check: () => Promise<UpdateState>;
    download: () => Promise<UpdateState>;
    quitAndInstall: () => Promise<{ ok: boolean; error?: string }>;
    dismiss: () => Promise<UpdateState>;
    onStateChange: (cb: (state: UpdateState) => void) => () => void;
  };
}

function bridge(): UpdateBridge | undefined {
  return (window as unknown as { clab?: UpdateBridge }).clab;
}

const INITIAL: UpdateState = {
  phase: 'idle',
  currentVersion: '—',
  supported: false,
};

// One IPC subscription per window, shared by the title bar, sidebar and About page.
let current = INITIAL;
let stop: (() => void) | undefined;
const listeners = new Set<() => void>();
const getSnapshot = () => current;

function subscribe(listener: () => void) {
  listeners.add(listener);
  const api = bridge()?.update;
  if (listeners.size === 1 && api) {
    let live = true;
    const publish = (next: UpdateState) => {
      if (!live || !next) return;
      current = next;
      listeners.forEach(notify => notify());
    };
    const off = api.onStateChange(publish);
    // A reply to the initial IPC can arrive after a newer push.
    void api.getState().then(next => {
      if (current === INITIAL) publish(next);
    }).catch(() => undefined);
    stop = () => {
      live = false;
      off();
    };
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      stop?.();
      stop = undefined;
      current = INITIAL;
    }
  };
}

export function useAppUpdate() {
  const state = useSyncExternalStore(subscribe, getSnapshot);
  return { api: bridge()?.update, state };
}

export function useUpdateNotice() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { state } = useAppUpdate();
  const { phase, release, stagedVersion, progress, error } = state;
  const label = !state.supported ? null
    : phase === 'ready' ? t('settings.update.downloaded', { version: stagedVersion ?? release?.version ?? '' })
    : phase === 'available' && release ? t('settings.update.notice', { version: release.version })
    : phase === 'downloading' ? t('settings.update.downloading', { percent: progress?.percent ?? 0 })
    : error?.code === 'rollback' || error?.code === 'apply-failed' ? t('settings.update.needsAttention')
    : null;
  return { phase, label, open: () => navigate('/settings?section=about') };
}
