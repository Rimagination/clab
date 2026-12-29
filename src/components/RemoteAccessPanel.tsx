import { useEffect, useRef, useState } from 'react';
import { Copy, MonitorSmartphone } from 'lucide-react';
import { PairingQr } from './PairingQr';
import { SshHostsPanel } from './SshHostsPanel';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';
import { api } from '../api';
import { copyText } from '../clipboard';
import { t, useTranslation } from '../i18n';
import { REMOTE_CHAT_LOCAL_ORIGIN, type HostedConnectStatus, type RemoteChatStatus, type RemotePairingLink } from '../../shared/remote-chat';

const json = (body: object) => ({
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function read<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new Error(body?.error || t('remoteAccess.unreachable'));
  return body;
}

async function waitForRelay(status: RemoteChatStatus, signal: AbortSignal) {
  const deadline = AbortSignal.timeout(12_000);
  const bounded = AbortSignal.any([signal, deadline]);
  try {
    while (!status.relay?.online) {
      await new Promise(resolve => setTimeout(resolve, 450));
      const next = await read<RemoteChatStatus>(await api.get('/api/remote-access', { signal: bounded }));
      if (!next.enabled || next.origin !== status.origin) throw new Error(t('remoteAccess.connectionChanged'));
      status = next;
    }
    return status;
  } catch (error) {
    if (deadline.aborted) throw new Error(t('remoteAccess.relayUnavailable'));
    throw error;
  }
}

export function RemoteAccessPanel({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const [hosted, setHosted] = useState<HostedConnectStatus>();
  useEffect(() => {
    const abort = new AbortController();
    void api.get('/api/remote-access/hosted', { signal: abort.signal })
      .then(read<HostedConnectStatus>).then(setHosted).catch(() => {});
    return () => abort.abort();
  }, []);
  return <div className="space-y-4">
    {hosted?.configured ? <>
      <HostedConnectPanel initial={hosted} />
      <SettingDisclosure className="clab-setting-surface" label={t('remoteAccess.otherMethods')}>
        <LocalRemoteAccessPanel sessionId={sessionId} />
      </SettingDisclosure>
    </> : <LocalRemoteAccessPanel sessionId={sessionId} />}
    <SshHostsPanel />
  </div>;
}

function HostedConnectPanel({ initial }: { initial: HostedConnectStatus }) {
  const { t, locale } = useTranslation();
  const [status, setStatus] = useState(initial);
  const [invitation, setInvitation] = useState<RemotePairingLink>();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState('');
  const [showLink, setShowLink] = useState(false);
  const [expired, setExpired] = useState(false);
  const endpoint = '/api/remote-access/hosted';
  const paired = invitation && status.lastPairing?.id === invitation.id;

  useEffect(() => {
    const abort = new AbortController();
    const timer = setInterval(() => {
      void api.get(endpoint, { signal: abort.signal }).then(read<HostedConnectStatus>).then(setStatus).catch(() => {});
    }, 2000);
    return () => { clearInterval(timer); abort.abort(); };
  }, []);
  useEffect(() => {
    if (!invitation) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, invitation.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [invitation]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setOutcome('');
    try { await action(); }
    catch (error) { setOutcome(error instanceof Error ? error.message : t('remoteAccess.failed')); }
    finally { setBusy(false); }
  }

  return <section data-hosted-connect-settings className="space-y-3">
    <h2 className="flex items-center gap-2 text-title font-semibold"><MonitorSmartphone size={17} />{t('remoteAccess.title')}</h2>
    {invitation && !expired && !paired ? (
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-[var(--tc-edge)] p-3">
        <PairingQr url={invitation.url} />
        <div className="min-w-0 flex-1 basis-44 space-y-2">
          <h3 className="font-medium">{t('remoteAccess.scanCamera')}</h3>
          <p className="text-caption text-[var(--td-text-color-secondary)]">{t('remoteAccess.scanHelp')}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="tc-btn-secondary" disabled={busy} onClick={async () => {
              if (await copyText(invitation.url)) setOutcome(t('remoteAccess.copied'));
              else setShowLink(true);
            }}><Copy size={14} />{t('remoteAccess.copyLink')}</button>
            <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void run(async () => {
              await read(await api.delete(endpoint + '/pair/' + invitation.id));
              setInvitation(undefined);
            })}>{t('remoteAccess.cancelInvitation')}</button>
          </div>
          {showLink && <input readOnly aria-label={t('remoteAccess.pairingLink')} className="tc-input w-full px-2 py-1"
            value={invitation.url} onFocus={event => event.target.select()} />}
        </div>
      </div>
    ) : <>
      <button type="button" className="tc-btn-brand" disabled={!status.online || busy} onClick={() => void run(async () => {
        setInvitation(await read<RemotePairingLink>(await api.post(endpoint + '/pair')));
        setShowLink(false);
        setExpired(false);
      })}>{paired ? t('remoteAccess.connectNew') : t('remoteAccess.connectPhone')}</button>
      {paired && <p role="status" className="text-caption">{t('remoteAccess.phonePaired')}</p>}
      {!status.online && <p role="status" className="text-caption">{t('remoteAccess.connectingHosted')}</p>}
      {expired && !paired && <p role="status" className="text-caption">{t('remoteAccess.qrExpired')}</p>}
    </>}
    {outcome && <p role="status" className="text-caption">{outcome}</p>}
    {status.devices.length > 0 && <SettingDisclosure className="clab-setting-surface" label={t('remoteAccess.pairedDevicesCount', { count: status.devices.length })}>
      <ul className="space-y-1">
        {status.devices.map(device => <li key={device.id} className="flex items-center justify-between gap-2 text-body">
          <span>{device.name} {new Date(device.pairedAt).toLocaleString(locale)}</span>
          <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void run(async () => {
            setStatus(await read<HostedConnectStatus>(await api.delete(endpoint + '/devices/' + device.id)));
          })}>{t('remoteAccess.remove')}</button>
        </li>)}
      </ul>
    </SettingDisclosure>}
  </section>;
}

function LocalRemoteAccessPanel({ sessionId }: { sessionId?: string }) {
  const { t, locale } = useTranslation();
  const [status, setStatus] = useState<RemoteChatStatus | null>(null);
  const [origin, setOrigin] = useState('');
  const [invitation, setInvitation] = useState<RemotePairingLink | null>(null);
  const [expired, setExpired] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [workspace, setWorkspace] = useState(false);
  const [previewOnly, setPreviewOnly] = useState(false);
  const [workspaceSession, setWorkspaceSession] = useState(sessionId ?? '');
  const [workspaces, setWorkspaces] = useState<{ id: string; title: string; cwd: string }[] | null>();
  const [previewPort, setPreviewPort] = useState('');
  const [chosenLan, setChosenLan] = useState('');
  const pairingRequest = useRef<AbortController | null>(null);
  const interfaces = status?.lan?.interfaces ?? [];
  const lanAddress = [chosenLan, status?.lan?.address, interfaces[0]?.address]
    .find(address => interfaces.some(item => item.address === address));
  const usingRelay = !!status?.relay && !status.lan?.address && status.origin === status.relay.origin;
  const useSavedConnection = !!status && (status.running || status.origin !== REMOTE_CHAT_LOCAL_ORIGIN || status.devices.length > 0);
  const pairingOrigin = useSavedConnection ? status?.origin : status?.relay?.origin;
  const sshOnly = pairingOrigin === REMOTE_CHAT_LOCAL_ORIGIN;
  const tailnetOnly = !!pairingOrigin && /\.ts\.net(?::\d+)?$/.test(pairingOrigin);
  const lanOnly = !!status?.lan?.address || (!pairingOrigin && !!lanAddress);
  const connectionHint = sshOnly ? t('remoteAccess.hintSsh')
    : tailnetOnly ? t('remoteAccess.hintTailnet')
    : lanOnly ? t('remoteAccess.hintLan')
    : undefined;
  const paired = invitation && status?.lastPairing?.id === invitation.id ? status.lastPairing : null;
  const waiting = (!!invitation && !expired && !paired) || (usingRelay && !!status?.enabled && !status.relay?.online);
  const selectedWorkspace = workspaces?.find(item => item.id === workspaceSession);
  const disabled = busy || (workspace && !selectedWorkspace) || (previewOnly && !previewPort.trim());

  useEffect(() => {
    const abort = new AbortController();
    void api.get('/api/remote-access', { signal: abort.signal }).then(read<RemoteChatStatus>).then(next => {
      if (abort.signal.aborted) return;
      setStatus(next);
      setOrigin(next.lan?.address || next.origin === REMOTE_CHAT_LOCAL_ORIGIN ? '' : next.origin);
    }).catch(error => { if (!abort.signal.aborted) setFeedback(error.message); });
    return () => abort.abort();
  }, []);

  useEffect(() => () => pairingRequest.current?.abort(), []);

  useEffect(() => {
    if (!waiting || busy) return;
    const abort = new AbortController();
    const timer = setInterval(() => {
      void api.get('/api/remote-access', { signal: abort.signal }).then(read<RemoteChatStatus>).then(next => {
        if (!abort.signal.aborted) setStatus(next);
      }).catch(() => {});
    }, 2000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [waiting, busy]);

  useEffect(() => {
    if (!invitation) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, invitation.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [invitation]);

  useEffect(() => {
    if (!workspace) return;
    const abort = new AbortController();
    setWorkspaces(undefined);
    void api.get('/api/sessions', { signal: abort.signal })
      .then(read<{ sessions?: { id: string; title: string; cwd?: string }[] }>)
      .then(({ sessions }) => {
        if (abort.signal.aborted) return;
        const choices = (sessions ?? []).filter((session): session is { id: string; title: string; cwd: string } => !!session.cwd);
        setWorkspaces(choices);
        setWorkspaceSession(previous => {
          if (choices.some(session => session.id === previous)) return previous;
          if (sessionId && choices.some(session => session.id === sessionId)) return sessionId;
          return choices.length === 1 ? choices[0].id : '';
        });
      }).catch(error => {
        if (abort.signal.aborted) return;
        setWorkspaces(null);
        setWorkspaceSession('');
        setFeedback(error.message);
      });
    return () => abort.abort();
  }, [workspace, sessionId]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setFeedback('');
    try { await action(); }
    catch (error) { setFeedback(error instanceof Error ? error.message : t('remoteAccess.failed')); }
    finally { setBusy(false); }
  }

  async function saveConnection(configuration: { enabled: boolean; lanAddress?: string; origin?: string }) {
    const next = await read<RemoteChatStatus>(await api.put('/api/remote-access', json(configuration)));
    setStatus(next);
    setInvitation(null);
    return next;
  }

  async function withdrawInvitation() {
    if (invitation && !expired && !paired) {
      await read(await api.delete('/api/remote-access/pair/' + invitation.id));
    }
    setInvitation(null);
    setExpired(false);
  }

  function connectDevice() {
    if (!status || pairingRequest.current) return;
    const request = new AbortController();
    pairingRequest.current = request;
    void run(async () => {
      try {
        let ready = status;
        if (!ready.running) {
          if (useSavedConnection) ready = await saveConnection({ enabled: true });
          else if (status.relay) ready = await saveConnection({ enabled: true, origin: status.relay.origin });
          else if (lanAddress) ready = await saveConnection({ enabled: true, lanAddress });
          else throw new Error(t('remoteAccess.noConnection'));
        }
        if (!ready.lan?.address && ready.relay?.origin === ready.origin && !ready.relay?.online) {
          ready = await waitForRelay(ready, request.signal);
          setStatus(ready);
        }
        const next = await read<RemotePairingLink>(await api.post('/api/remote-access/pair', {
          ...json({
            sessionId: previewOnly ? undefined : workspace ? workspaceSession : sessionId,
            workspace, previewOnly,
            previewPort: (workspace || previewOnly) && previewPort.trim() ? Number(previewPort) : undefined,
          }),
          signal: request.signal,
        }));
        setShowLink(false);
        setExpired(false);
        setInvitation(next);
      } finally {
        pairingRequest.current = null;
      }
    });
  }

  return (
    <section data-remote-access-settings className="space-y-3">
      <div>
        <h2 className="flex items-center gap-2 text-title font-semibold"><MonitorSmartphone size={17} />{t('remoteAccess.title')}</h2>
        <p className="mt-1 text-body text-[var(--td-text-color-secondary)]">{t('remoteAccess.description')}</p>
        <p className="tc-hint mt-1">{locale === 'en'
          ? 'For the iOS and Android apps, use an HTTPS link from this section. For a private LAN, verify the certificate fingerprint on both devices. Guest links are created from the chat menu.'
          : 'iOS 和 Android 客户端使用本节生成的 HTTPS 配对链接。使用私有局域网时，请在两端核对证书指纹。访客链接从会话菜单生成。'}</p>
      </div>

      <div className="space-y-2 text-body">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={workspace} disabled={busy} onChange={event => {
            const next = event.target.checked;
            void run(async () => { await withdrawInvitation(); setWorkspace(next); setPreviewOnly(false); setPreviewPort(''); });
          }} />
          {t('remoteAccess.allowWorkspace')}
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={previewOnly} disabled={busy} onChange={event => {
            const next = event.target.checked;
            void run(async () => { await withdrawInvitation(); setPreviewOnly(next); setWorkspace(false); setPreviewPort(''); });
          }} />
          {locale === 'en' ? 'Browser streaming only (1 hour)' : '仅浏览器串流（1 小时）'}
        </label>
        {(workspace || previewOnly) && <div className="space-y-1">
          <label className="block">{previewOnly ? (locale === 'en' ? 'Development server port' : '开发服务端口') : t('remoteAccess.previewPort')}
            <input value={previewPort} disabled={busy} required={previewOnly} onChange={event => {
              const next = event.target.value;
              void run(async () => { await withdrawInvitation(); setPreviewPort(next); });
            }}
              type="number" min={1024} max={65535} placeholder={t('remoteAccess.portExample')} className="tc-input mt-1 block w-32 px-3 py-1.5" />
          </label>
          <p className="tc-hint">{locale === 'en'
            ? 'The device can view, control and record this local site. Only share trusted development servers. Avoid admin panels and tunnels.'
            : '配对设备可查看、操作和录制该端口的网页。仅允许可信的开发服务，请勿填写管理后台或转发端口。'}</p>
        </div>}
        {workspace && <>
          <p className="text-caption text-[var(--td-text-color-secondary)]">{t('remoteAccess.workspaceInfo')}</p>
          {workspaces === undefined && <p role="status" className="text-caption">{t('remoteAccess.loadingWorkspaces')}</p>}
          {workspaces?.length === 0 && <p role="status" className="text-caption">{t('remoteAccess.noWorkspace')}</p>}
          {!!workspaces?.length && <div className="space-y-1">
            {t('groupWorkspace.title')}
            <EnumSelect label={t('groupWorkspace.title')} size="field" value={workspaceSession} disabled={busy} onChange={next => {
              void run(async () => { await withdrawInvitation(); setWorkspaceSession(next); });
            }} options={[{ value: '', label: t('remoteAccess.selectWorkspace') },
              ...workspaces.map(item => ({ value: item.id, label: item.title || item.cwd, hint: item.cwd }))]} />
            {selectedWorkspace && <p className="break-all text-caption text-[var(--td-text-color-secondary)]">{selectedWorkspace.cwd}</p>}
          </div>}
        </>}
      </div>

      {paired ? <p role="status" className="rounded-lg bg-[var(--tc-surface-chrome)] px-3 py-2 text-body">{paired.deviceName} {t('remoteAccess.paired')}</p>
        : invitation && !expired ? (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3 rounded-xl border border-[var(--tc-edge)] p-3">
            {!sshOnly && <PairingQr url={invitation.url} />}
            <div className="min-w-0 flex-1 basis-44 space-y-2">
              <h3 className="font-medium">{sshOnly ? t('remoteAccess.copyToComputer') : t('remoteAccess.openOnOtherDevice')}</h3>
              {!sshOnly && <p className="text-caption text-[var(--td-text-color-secondary)]">{t('remoteAccess.openOnOtherDeviceHelp')}</p>}
              <p className="text-caption text-[var(--td-text-color-secondary)]">{connectionHint} {t('remoteAccess.linkLifetime')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="tc-btn-secondary" disabled={busy} onClick={async () => {
                  if (await copyText(invitation.url)) setFeedback(t('remoteAccess.copied'));
                  else setShowLink(true);
                }}><Copy size={14} />{t('remoteAccess.copyLink')}</button>
                <button type="button" disabled={busy} className="tc-btn-secondary" onClick={() => void run(withdrawInvitation)}>{t('remoteAccess.cancelInvitation')}</button>
              </div>
              {showLink && <input aria-label={t('remoteAccess.pairingLink')} readOnly value={invitation.url}
                onFocus={event => event.target.select()} className="tc-input block w-full px-2 py-1" />}
              {status?.lan?.fingerprint && <SettingDisclosure className="text-caption text-[var(--td-text-color-secondary)]" label={t('remoteAccess.certificateTitle')}>
                <p className="mt-1">{t('remoteAccess.certificateGuide')}</p>
                <code className="mt-1 block select-all break-all">{status.lan.fingerprint}</code>
              </SettingDisclosure>}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="tc-btn-brand" disabled={!status || disabled} onClick={connectDevice}>
              {busy ? t('remoteAccess.preparing') : expired ? t('remoteAccess.newLink') : t('remoteAccess.connectDevice')}
            </button>
            {expired && <span className="text-caption text-[var(--td-text-color-secondary)]">{t('remoteAccess.linkExpired')}</span>}
          </div>
        )}

      {paired && <button type="button" className="tc-btn-secondary" disabled={disabled} onClick={connectDevice}>{t('remoteAccess.connectNew')}</button>}
      {(!invitation || expired) && connectionHint && <p className="text-caption text-[var(--td-text-color-secondary)]">{connectionHint}</p>}

      {feedback && <p role="status" className="text-caption text-[var(--td-text-color-secondary)]">{feedback}</p>}

      {!!status?.devices.length && <SettingDisclosure className="clab-setting-surface text-body" label={t('remoteAccess.pairedDevicesCount', { count: status.devices.length })} onToggle={event => {
        if (event.currentTarget.open && !busy) void api.get('/api/remote-access').then(read<RemoteChatStatus>).then(setStatus).catch(() => {});
      }}>
        <ul aria-label={t('remoteAccess.pairedDevices')} className="mt-1 space-y-1">
          {status.devices.map(device => <li key={device.id} className="flex items-center justify-between gap-2 px-2 py-1">
            <span className="truncate" title={device.workspace?.root}>{device.name}{device.previewPort
              ? (locale === 'en' ? ' (Browser ' + device.previewPort + ')' : '（仅浏览器 ' + device.previewPort + '）')
              : device.workspace ? t('remoteAccess.workspaceAllowed') : ''}</span>
            <button type="button" className="tc-btn-secondary shrink-0" disabled={busy} aria-label={t('remoteAccess.remove') + device.name}
              onClick={() => void run(async () => {
                setStatus(await read<RemoteChatStatus>(await api.delete('/api/remote-access/devices/' + device.id)));
                if (paired?.deviceName === device.name) setInvitation(null);
              })}>{t('remoteAccess.remove')}</button>
          </li>)}
        </ul>
      </SettingDisclosure>}

      {status && <SettingDisclosure className="clab-setting-surface text-body" label={t('remoteAccess.connectionSettings')} onToggle={event => {
        if (event.currentTarget.open && !busy) void api.get('/api/remote-access').then(read<RemoteChatStatus>).then(setStatus).catch(() => {});
      }}>
        <div className="space-y-3 pt-2">
          <div>{t('remoteAccess.localNetwork')}
            <EnumSelect label={t('remoteAccess.localNetwork')} size="field" value={lanAddress ?? ''} disabled={busy || !interfaces.length}
              onChange={setChosenLan} options={interfaces.length
                ? interfaces.map(item => ({ value: item.address, label: `${item.name} ${item.address}` }))
                : [{ value: '', label: t('remoteAccess.noNetwork') }]} />
          </div>
          {lanAddress && <button type="button" className="tc-btn-secondary" disabled={busy || (status.running && status.lan?.address === lanAddress)}
            onClick={() => {
              if (status.devices.length && status.lan?.address !== lanAddress &&
                !window.confirm(t('remoteAccess.repairConnection'))) return;
              void run(async () => { await saveConnection({ enabled: true, lanAddress }); });
            }}>{t('remoteAccess.useNetwork')}</button>}
          <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
            event.preventDefault();
            const target = origin.trim() || REMOTE_CHAT_LOCAL_ORIGIN;
            if (target !== status.origin && status.devices.length &&
              !window.confirm(t('remoteAccess.repairAddress'))) return;
            void run(async () => { await saveConnection({ enabled: true, origin: target }); });
          }}>
            <label className="min-w-0 flex-1 basis-52">{t('remoteAccess.httpsAddress')}
              <input value={origin} onChange={event => setOrigin(event.target.value)}
                placeholder={t('remoteAccess.sshPlaceholder')} className="tc-input mt-1 w-full px-3 py-1.5" />
            </label>
            <button type="submit" disabled={busy} className="tc-btn-secondary">{origin.trim() ? t('remoteAccess.useAddress') : t('remoteAccess.useSsh')}</button>
          </form>
          <div className="flex flex-wrap items-center gap-2">
            {status.relay && <button type="button" className="tc-btn-secondary" disabled={busy || usingRelay}
              onClick={() => {
                if (status.devices.length && !window.confirm(t('remoteAccess.repairRelay'))) return;
                void run(async () => { await saveConnection({ enabled: true, origin: status.relay?.origin }); });
              }}>{t('remoteAccess.enableRelay')}</button>}
            {usingRelay && <span role="status" className="text-caption">{status.relay?.online ? t('remoteAccess.relayConnected') : t('remoteAccess.relayConnecting')}</span>}
            {status.enabled && <button type="button" className="tc-btn-secondary" disabled={busy}
              onClick={() => void run(async () => { await saveConnection({ enabled: false }); })}>{t('remoteAccess.disable')}</button>}
          </div>
        </div>
      </SettingDisclosure>}
    </section>
  );
}

