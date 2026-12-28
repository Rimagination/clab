import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, PanelBottomClose, PictureInPicture2, Power, X } from 'lucide-react';
import type { CloseChoice, ClosePrompt } from '../../shared/close-behavior';
import { useTranslation } from '../i18n';
import { desktopMonitor } from '../monitor/bridge';

export function CloseWindowDialog() {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState<ClosePrompt | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => desktopMonitor?.onClosePrompt?.(setPrompt), []);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!prompt || !node) return;
    node.showModal();
    cancel.current?.focus({ preventScroll: true });
    desktopMonitor?.respondToClose?.(prompt.id, 'shown');
    return () => node.close();
  }, [prompt]);

  if (!prompt) return null;
  const choose = (action: CloseChoice) => desktopMonitor?.respondToClose?.(prompt.id, action);
  const destinations = prompt.choices.filter(({ action }) => action === 'float' || action === 'tray');
  return createPortal(
    <dialog ref={dialog} data-close-window data-clab-overlay className="tc-dialog clab-close-window rounded-2xl"
      aria-labelledby="close-window-title" aria-describedby="close-window-note"
      onCancel={event => { event.preventDefault(); choose('cancel'); }}
      onKeyDown={event => event.stopPropagation()}>
      <div className="flex items-center justify-between gap-3 pt-3 pr-4 pl-5">
        <h2 id="close-window-title" className="text-title-lg font-semibold">{prompt.title}</h2>
        <button type="button" className="tc-icon-btn size-8 shrink-0" onClick={() => choose('cancel')}
          title={t('window.close')} aria-label={t('window.close')}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <p id="close-window-note" className="mt-1 px-5 text-body text-[var(--td-text-color-secondary)]">{prompt.detail}</p>
      {destinations.length > 0 && <div className="mx-3 mt-3 flex flex-col gap-1">
        {destinations.map(({ action, label, hint }) => {
          const Icon = action === 'float' ? PictureInPicture2 : PanelBottomClose;
          return <button key={action} type="button" data-close-choice={action} onClick={() => choose(action)}
            className="clab-close-destination flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-[var(--tc-fill-hover)]">
              <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-body-lg font-semibold">{label}</span>
              <span className="mt-0.5 block text-secondary text-[var(--td-text-color-secondary)]">{hint}</span>
            </span>
            <ChevronRight size={16} aria-hidden="true" className="text-[var(--td-text-color-secondary)]" />
          </button>;
        })}
      </div>}
      <div className="mt-3 flex items-center justify-between gap-3 border-t border-[var(--tc-edge)] py-3 pr-5 pl-3">
        {prompt.choices.map(({ action, label }) => action === 'cancel' || action === 'quit'
          ? <button key={action} type="button" ref={action === 'cancel' ? cancel : undefined}
              data-close-choice={action} onClick={() => choose(action)}
              className={action === 'cancel' ? 'tc-btn-secondary order-last min-w-20' : 'clab-close-quit inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-body'}>
              {action === 'quit' && <Power size={15} aria-hidden="true" />}
              {label}
            </button> : null)}
      </div>
    </dialog>, document.body);
}
