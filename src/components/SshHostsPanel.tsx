import { useEffect, useState } from 'react';
import { ExternalLink, Plus } from 'lucide-react';
import { REMOTE_CHAT_LOCAL_ORIGIN, type SshHost } from '../../shared/remote-chat';
import { openWorkspace, refreshFleet } from '../fleet';
import { api } from '../api';
import { t, useTranslation } from '../i18n';

const base = '/api/remote-access/ssh-hosts';

async function request<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || t('sshHosts.failed'));
  return result;
}

function openPairLink(host: SshHost, value: string) {
  if (!host.url || !value.trim()) return;
  try {
    const link = new URL(value.trim());
    const destination = new URL(host.url);
    if (link.origin !== REMOTE_CHAT_LOCAL_ORIGIN || link.username || link.password || link.search ||
      !/^\/remote(?:\/chat\/[\w-]{1,120})?$/.test(link.pathname) || !/^#pair=[A-Za-z0-9_-]{32}$/.test(link.hash)) return;
    destination.pathname = link.pathname;
    destination.hash = link.hash;
    return destination.href;
  } catch { return; }
}

export function SshHostsPanel() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [hosts, setHosts] = useState<SshHost[]>([]);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [destination, setDestination] = useState('');
  const [port, setPort] = useState('');
  const [pairingHost, setPairingHost] = useState('');
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [starting, setStarting] = useState<{ id: string; controller: AbortController }>();

  async function load(signal?: AbortSignal) {
    const result = await request<{ hosts: SshHost[] }>(await api.get(base, { cache: 'no-store', signal }));
    if (!signal?.aborted) setHosts(result.hosts);
  }
  useEffect(() => {
    if (!open || busy) return;
    const controller = new AbortController();
    void load(controller.signal).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    const timer = setInterval(() => { if (!document.hidden) void load(controller.signal).catch(() => {}); }, 3000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [open, busy]);

  async function run(id: string, action: () => Promise<unknown>) {
    setBusy(id); setError('');
    try { await action(); await load(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(''); refreshFleet(); }
  }

  function connect(host: SshHost, mode: 'chat' | 'workspace') {
    const controller = new AbortController();
    setStarting({ id: host.id, controller });
    void run(host.id, async () => {
      try {
        await request(await api.post(base + '/' + host.id + '/connect', {
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }), signal: controller.signal,
        }));
        if (mode === 'chat') { setPairingHost(host.id); setLink(''); }
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally { setStarting(undefined); }
    });
  }

  async function disconnect(host: SshHost) {
    const active = starting?.id === host.id ? starting.controller : undefined;
    active?.abort();
    const stop = async () => {
      await request(await api.post(base + '/' + host.id + '/disconnect'));
      setPairingHost(''); setLink('');
    };
    if (!active) return run(host.id, stop);
    try { await stop(); await load(); }
    catch (error) { setError((error as Error).message); }
  }

  return <details className="border-t border-[var(--tc-edge)] pt-2 text-body" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary data-ssh-hosts-summary className="flex min-h-8 cursor-pointer items-center py-1 font-medium">{t('sshHosts.title')}</summary>
    {open && <div className="mt-2 space-y-3">
      <div className="space-y-1 text-caption text-[var(--td-text-color-secondary)]">
        <p>{t('sshHosts.description')}</p>
        <p>{t('sshHosts.hint')}</p>
      </div>
      {error && <p role="alert" className="whitespace-pre-wrap break-words text-caption text-[var(--td-error-color)]">{error}</p>}
      <ul className="space-y-2">
        {hosts.map(host => {
          const pairUrl = pairingHost === host.id && openPairLink(host, link);
          return <li key={host.id} className="space-y-2 rounded-lg border border-[var(--tc-edge)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{host.name}</strong>
              <span className="break-all text-caption text-[var(--td-text-color-secondary)]">{host.destination}{host.port ? `（端口 ${host.port}）` : ''}</span>
              <span className="text-caption">{host.url ? t('sshHosts.connected') : host.connecting || starting?.id === host.id ? t('sshHosts.pending') : host.background ? t('sshHosts.background') : t('sshHosts.disconnected')}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {host.url ? <>
                {host.managed
                  ? <button type="button" className="tc-btn-secondary" onClick={() => void openWorkspace(host)}><ExternalLink size={14} />{t('sshHosts.openWorkspace')}</button>
                  : <a className="tc-btn-secondary" href={host.url} target="_blank" rel="noreferrer"><ExternalLink size={14} />{t('sshHosts.openWorkspace')}</a>}
                {!host.managed && <button type="button" disabled={!!busy} className="tc-btn-secondary" onClick={() => {
                  setPairingHost(pairingHost === host.id ? '' : host.id); setLink('');
                }}>{t('sshHosts.pairDevice')}</button>}
                <button type="button" disabled={!!busy} className="tc-btn-secondary" onClick={() => void disconnect(host)}>
                  {host.background ? t('sshHosts.stopSync') : t('sshHosts.disconnect')}</button>
              </> : host.connecting || starting?.id === host.id ? (
                <button type="button" className="tc-btn-secondary" onClick={() => void disconnect(host)}>{t('sshHosts.cancel')}</button>
              ) : <>
                <button type="button" disabled={!!busy} className="tc-btn-secondary"
                  onClick={() => connect(host, 'workspace')}>{t('sshHosts.connect')}</button>
                <button type="button" disabled={!!busy} className="tc-btn-secondary"
                  onClick={() => connect(host, 'chat')}>{t('sshHosts.resume')}</button>
                {host.background && <button type="button" disabled={!!busy} className="tc-btn-secondary"
                  onClick={() => void disconnect(host)}>{t('sshHosts.stopSync')}</button>}
                <button type="button" disabled={!!busy || host.connecting} className="tc-btn-secondary"
                  onClick={() => void run(host.id, async () => request(await api.delete(base + '/' + host.id)))}>{t('sshHosts.remove')}</button>
              </>}
            </div>
            {host.url && !host.managed && pairingHost === host.id && <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-0 flex-1 text-secondary">{t('sshHosts.linkPlaceholder')}
                <input className="tc-input mt-1 block h-8 w-full px-2.5" type="password" autoComplete="off"
                  value={link} onChange={event => setLink(event.currentTarget.value)} />
              </label>
              {pairUrl && <a className="tc-btn-secondary" href={pairUrl} target="_blank" rel="noreferrer">{t('sshHosts.openPairing')}</a>}
              {link.trim() && !pairUrl && <p role="status" className="w-full text-caption">{t('sshHosts.linkHelp')}</p>}
            </div>}
          </li>;
        })}
      </ul>
      {adding ? <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
        event.preventDefault();
        void run('add', async () => {
          await request(await api.post(base, { headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, destination: destination.trim(), port: port ? Number(port) : undefined }) }));
          setAdding(false); setName(''); setDestination(''); setPort('');
        });
      }}>
        <label className="min-w-24 flex-1 text-secondary">{t('sshHosts.name')}<input className="tc-input mt-1 block h-8 w-full px-2.5" required
          maxLength={60} value={name} onChange={event => setName(event.currentTarget.value)} /></label>
        <label className="min-w-36 flex-1 text-secondary">{t('sshHosts.address')}<input className="tc-input mt-1 block h-8 w-full px-2.5"
          placeholder="user@host" required maxLength={200} value={destination} onChange={event => setDestination(event.currentTarget.value)} /></label>
        <label className="text-secondary">{t('sshHosts.port')}<input type="number" min={1} max={65535} className="tc-input mt-1 block h-8 w-24 px-2.5"
          value={port} onChange={event => setPort(event.currentTarget.value)} /></label>
        <button type="submit" className="tc-btn-primary" disabled={!!busy}>{t('sshHosts.save')}</button>
        <button type="button" className="tc-btn-secondary" disabled={!!busy} onClick={() => setAdding(false)}>{t('settings.common.cancel')}</button>
      </form> : <button type="button" className="tc-btn-secondary" onClick={() => setAdding(true)}><Plus size={14} />{t('sshHosts.add')}</button>}
    </div>}
  </details>;
}
