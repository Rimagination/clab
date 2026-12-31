import { useEffect, useState } from 'react';
import { Checkbox } from 'tdesign-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { ConfirmDialog } from './ConfirmDialog';

interface Props {
  endpoint?: string;
  imported: boolean;
  title: string;
  detail: string;
  confirmText: string;
  agentName: (agent?: string) => string;
  onDelete: (nativeTarget?: string) => Promise<boolean> | boolean | void;
  onClose: () => void;
}

export function DeleteConversationDialog({ endpoint, imported, title, detail, confirmText, agentName, onDelete, onClose }: Props) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<{ agent?: string; target?: string; codexBusy?: boolean }>();
  const [includeNative, setIncludeNative] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!endpoint) return;
    const controller = new AbortController();
    let retry: number | undefined;
    async function check(url: string) {
      try {
        const response = await api.get(url, { cache: 'no-store', signal: controller.signal });
        const body = response.ok ? await response.json() : {};
        if (controller.signal.aborted) return;
        const codexBusy = body.reasonCode === 'codex_busy';
        setOptions(previous => codexBusy && previous?.codexBusy ? previous
          : { agent: body.agent, target: body.available ? body.target : undefined, codexBusy });
        // Only refresh availability. Never select or submit a deletion on unlock.
        if (codexBusy) retry = window.setTimeout(() => void check(url), 2500);
      } catch {
        if (!controller.signal.aborted) setOptions({});
      }
    }
    void check(endpoint + '/native');
    return () => { controller.abort(); window.clearTimeout(retry); };
  }, [endpoint]);

  const nativeTarget = includeNative ? options?.target : undefined;
  const agent = agentName(options?.agent);
  return <ConfirmDialog open title={title} danger
    confirmText={deleting ? t('chat.actions.deleting') : nativeTarget ? t('chat.actions.deleteBoth')
      : options?.target || options?.codexBusy ? t('chat.actions.deleteCopy') : confirmText}
    confirmDisabled={deleting || (!!endpoint && !options)} onCancel={() => { if (!deleting) onClose(); }}
    onConfirm={async () => {
      if (deleting) return;
      setDeleting(true);
      try { if (await onDelete(nativeTarget) !== false) onClose(); }
      finally { setDeleting(false); }
    }}>
    <div className="grid gap-2">
      <p>{nativeTarget ? t('chat.actions.deleteNativeBody', { agent }) : detail}</p>
      {nativeTarget && imported && <p>{t('chat.actions.cannotReimport')}</p>}
      {endpoint && !options && <p role="status">{t('chat.actions.checkingNativeDelete')}</p>}
      {options?.target && <Checkbox checked={includeNative} disabled={deleting}
        onChange={setIncludeNative}>{t('chat.actions.includeNativeDelete', { agent })}</Checkbox>}
      {endpoint && options && !options.target && <p className="text-secondary">
        {t(options.codexBusy ? 'chat.actions.codexDeleteBusy' : 'chat.actions.nativeDeleteUnavailable')}
      </p>}
    </div>
  </ConfirmDialog>;
}
