import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, PanelBottomClose, PictureInPicture2 } from 'lucide-react';
import type { CloseChoice, ClosePrompt } from '../../shared/close-behavior';
import { desktopMonitor } from '../monitor/bridge';

export function CloseWindowDialog() {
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
  return createPortal(
    <dialog ref={dialog} data-close-window className="tc-dialog clab-close-window rounded-2xl p-6"
      aria-labelledby="close-window-title" aria-describedby="close-window-note"
      onCancel={event => { event.preventDefault(); choose('cancel'); }}
      onKeyDown={event => event.stopPropagation()}>
      <h2 id="close-window-title" className="text-title-lg font-semibold">{prompt.title}</h2>
      <p id="close-window-note" className="mt-2 text-body text-[var(--td-text-color-secondary)]">{prompt.detail}</p>
      <div className="mt-5 flex flex-col gap-2">
        {prompt.choices.map(({ action, label, hint }) => {
          if (action !== 'float' && action !== 'tray') return null;
          const Icon = action === 'float' ? PictureInPicture2 : PanelBottomClose;
          return <button key={action} type="button" data-close-choice={action} onClick={() => choose(action)}
            className="clab-close-destination flex w-full items-center gap-3 rounded-xl p-3 text-left">
            <Icon size={20} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block text-body-lg font-medium">{label}</span>
              <span className="mt-0.5 block text-secondary text-[var(--td-text-color-secondary)]">{hint}</span>
            </span>
            <ChevronRight size={16} aria-hidden="true" className="text-[var(--td-text-color-secondary)]" />
          </button>;
        })}
      </div>
      <div className="mt-5 flex items-center justify-between gap-3">
        {prompt.choices.map(({ action, label }) => action === 'cancel' || action === 'quit'
          ? <button key={action} type="button" ref={action === 'cancel' ? cancel : undefined}
              data-close-choice={action} onClick={() => choose(action)}
              className={action === 'cancel' ? 'tc-btn-secondary order-last' : 'clab-close-quit rounded-lg px-2 py-1.5 text-body'}>
              {label}
            </button> : null)}
      </div>
    </dialog>, document.body);
}
