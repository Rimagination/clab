import { useCallback, useEffect, useState } from 'react';
import { MessageCircle } from 'lucide-react';
import { EnumSelect } from './EnumSelect';
import type { AssistantModel, AssistantModelSettings, WechatConnection, WechatLogin } from '../../shared/wechat';
import { api } from '../api';
import { t, useTranslation } from '../i18n';
import { PairingQr } from './PairingQr';

const endpoint = '/api/im/wechat';
const modelsEndpoint = `${endpoint}/models`;
const json = (body: object) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const modelKey = ({ agentId, model }: AssistantModel) => `${agentId}/${model ?? ''}`;

async function read<T>(request: Promise<Response>): Promise<T> {
  const response = await request;
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new Error(body?.error || t('wechatSettings.readFailed'));
  return body;
}

const isWaiting = (state?: WechatLogin['state']) => state === 'loading' || state === 'waiting' || state === 'scanned' || state === 'pin';

export function WechatBinding() {
  const { t } = useTranslation();
  const [connection, setConnection] = useState<WechatConnection>();
  const [models, setModels] = useState<AssistantModelSettings>();
  const [login, setLogin] = useState<WechatLogin>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pin, setPin] = useState('');
  const [removing, setRemoving] = useState(false);
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await read<WechatConnection>(api.get(endpoint, { signal }));
      if (!signal?.aborted) setConnection(result);
    } catch (cause) { if (!signal?.aborted) setError((cause as Error).message); }
  }, []);
  const loadModels = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await read<AssistantModelSettings>(api.get(modelsEndpoint, { signal }));
      if (!signal?.aborted) setModels(result);
    } catch (cause) { if (!signal?.aborted) setError((cause as Error).message); }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    void loadModels(controller.signal);
    return () => controller.abort();
  }, [load, loadModels]);

  const boundSession = connection?.sessionId ?? connection?.target;
  useEffect(() => {
    if (!boundSession) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void load(controller.signal);
        void loadModels(controller.signal);
      }
    }, 8000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [boundSession, load, loadModels]);

  const flow = login?.id;
  const waiting = isWaiting(login?.state);
  useEffect(() => {
    if (!flow || !waiting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const result = await read<WechatLogin>(api.get(`${endpoint}/login/${flow}`, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        if (result.state === 'connected') {
          await load(controller.signal);
          void loadModels(controller.signal);
          if (!controller.signal.aborted) setLogin(undefined);
        } else {
          setLogin(result);
          if (isWaiting(result.state)) timer = setTimeout(refresh, 1000);
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError((cause as Error).message);
        setLogin(undefined);
      }
    };
    timer = setTimeout(refresh, 500);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [flow, waiting, load, loadModels]);

  async function act(run: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await run(); } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  const hasBinding = !!boundSession;
  const legacy = !!connection?.sessionId;
  const canConnect = connection?.state === 'disconnected' || !legacy && connection?.state === 'expired';
  const status = connection?.state === 'expired' ? t('wechatSettings.authExpired')
    : connection?.state === 'unavailable' ? t('wechatSettings.sessionUnavailable')
    : connection?.state === 'reconnecting' ? t('wechatSettings.reconnecting')
    : connection?.state === 'connected' ? t('wechatSettings.connected') : undefined;

  return <div className="space-y-2" data-wechat-binding>
    <div className="flex items-center gap-2">
      <MessageCircle size={15} aria-hidden="true" className="shrink-0 text-[var(--td-text-color-secondary)]" />
      <span className="text-body font-medium">{t('wechatSettings.title')}</span>
      {status && <span className="text-caption text-[var(--td-text-color-secondary)]" role="status">{status}</span>}
    </div>
    <p className="text-caption text-[var(--td-text-color-secondary)]">{t('wechatSettings.description')}</p>
    {models && <div className="space-y-2 py-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="text-body" id="wechat-assistant-model-label">{t('wechatSettings.defaultModel')}</span>
        <div className="w-full max-w-[19rem]">
          <EnumSelect labelledBy="wechat-assistant-model-label" size="field" value={modelKey(models.default)}
            options={models.options.map(option => ({ value: modelKey(option), label: option.label }))}
            disabled={busy} onChange={value => {
              const option = models.options.find(item => modelKey(item) === value);
              if (option) void act(async () => {
                setModels(await read<AssistantModelSettings>(api.post(modelsEndpoint, json({
                  agentId: option.agentId, model: option.model,
                }))));
              });
            }} />
        </div>
      </div>
      {models.current && <div className="flex flex-wrap items-center gap-2 text-caption text-[var(--td-text-color-secondary)]" aria-live="polite">
        <span>{t('wechatSettings.activeModel', { name: models.current.label })}{models.followsDefault && t('wechatSettings.usingDefault')}</span>
        {!models.followsDefault && <button type="button" className="tc-btn-secondary"
          disabled={busy || connection?.busy} onClick={() => void act(async () => {
            setModels(await read<AssistantModelSettings>(api.post(modelsEndpoint, json({ followDefault: true }))));
          })}>{t('wechatSettings.useDefault')}</button>}
      </div>}
    </div>}
    {legacy && <p className="text-caption text-[var(--td-text-color-secondary)]">{t('wechatSettings.currentBinding', { name: connection?.sessionTitle ?? t('wechatSettings.originalChat') })}</p>}
    {connection?.replyFailed && <p className="text-caption text-[var(--td-text-color-secondary)]">{t('wechatSettings.replyFailed')}</p>}
    {(waiting || login?.state === 'connected') && <div className="space-y-2">
      {login?.qr && login.state === 'waiting' && <PairingQr url={login.qr} label={t('wechatSettings.qrLabel')} />}
      <p className="text-caption" role="status">
        {login?.state === 'loading' ? t('wechatSettings.creatingQr') : login?.state === 'scanned' ? t('wechatSettings.scanned')
          : login?.state === 'pin' ? t('wechatSettings.pinHelp') : login?.state === 'connected' ? t('wechatSettings.saving') : t('wechatSettings.scanHelp')}
      </p>
      {login?.state === 'pin' && <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
        event.preventDefault();
        void act(async () => {
          const response = await api.post(`${endpoint}/login/${flow}/code`, json({ pin }));
          if (!response.ok) await read(Promise.resolve(response));
          setPin('');
        });
      }}>
        <input className="tc-input h-8 w-28 px-2" inputMode="numeric" autoComplete="one-time-code" aria-label={t('wechatSettings.pin')}
          value={pin} onChange={event => setPin(event.currentTarget.value.replace(/\D/g, '').slice(0, 8))} />
        <button type="submit" className="tc-btn-brand" disabled={busy || pin.length < 4}>{t('wechatSettings.verify')}</button>
      </form>}
      {waiting && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void act(async () => {
        const response = await api.delete(`${endpoint}/login/${flow}`);
        if (!response.ok) await read(Promise.resolve(response));
        setLogin(undefined);
        setPin('');
        await load();
      })}>{t('wechatSettings.cancelConnection')}</button>}
    </div>}
    {login?.state === 'expired' && <p role="status" className="text-caption">{t('wechatSettings.qrExpired')}</p>}
    {(error || login?.error) && <p className="text-caption text-[var(--tc-status-danger)]" role="alert">{error || login?.error}</p>}
    {!waiting && login?.state !== 'connected' && <div className="flex flex-wrap items-center gap-2">
      {canConnect && <button type="button" className="tc-btn-brand" disabled={busy || removing} onClick={() => void act(async () => {
        setLogin(await read<WechatLogin>(api.post(`${endpoint}/login`, json({}))));
      })}>{connection?.state === 'expired' ? t('wechatSettings.reconnect') : t('wechatSettings.connect')}</button>}
      {!connection && error && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void act(() => load())}>{t('attention.activityRetry')}</button>}
      {legacy && connection?.state !== 'expired' && !removing && <button type="button" className="tc-btn-brand"
        disabled={busy} onClick={() => void act(async () => {
          setConnection(await read<WechatConnection>(api.post(`${endpoint}/assistant`, json({}))));
          await loadModels();
        })}>{t('wechatSettings.switchAssistant')}</button>}
      {hasBinding && !removing && <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setRemoving(true)}>{t('wechatSettings.unlink')}</button>}
      {removing && <>
        <span className="text-caption">{t('wechatSettings.confirmUnlink')}</span>
        <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => setRemoving(false)}>{t('settings.common.cancel')}</button>
        <button type="button" className="tc-btn-brand" disabled={busy} onClick={() => void act(async () => {
          const response = await api.delete(endpoint, json({ sessionId: connection?.sessionId }));
          if (!response.ok) await read(Promise.resolve(response));
          setRemoving(false);
          setLogin(undefined);
          await load();
          await loadModels();
        })}>{t('wechatSettings.unlinkSubmit')}</button>
      </>}
    </div>}
  </div>;
}
