import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Dialog } from 'tdesign-react';
import { useTranslation } from '../i18n';
import './feature-dialog.css';

export function FeatureDialog({ title, heading, subtitle, actions, width, height, expanded = false, onClose, onOpened, closeOnEscape = true, closeOnOverlayClick = false, anchor, children }: {
  title: string;
  heading?: ReactNode;
  subtitle?: string;
  actions?: ReactNode;
  width: number;
  height?: number;
  expanded?: boolean;
  onClose: () => void;
  onOpened?: () => void;
  closeOnEscape?: boolean;
  closeOnOverlayClick?: boolean;
  anchor?: `data-${string}`;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!closeOnEscape) return;
    const closeAfterFocusLoss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.activeElement !== document.body) return;
      const current = closeButton.current?.closest('.clab-feature-modal');
      const dialogs = document.querySelectorAll('.clab-feature-modal');
      if (!current || current !== dialogs[dialogs.length - 1]) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', closeAfterFocusLoss);
    return () => document.removeEventListener('keydown', closeAfterFocusLoss);
  }, [closeOnEscape, onClose]);
  const semantics = { role: 'dialog', 'aria-modal': true, 'aria-labelledby': titleId, ...(anchor && { [anchor]: '' }) };
  return <Dialog visible placement="center" className="clab-feature-modal" dialogClassName="clab-feature-card"
    width={expanded ? 'calc(100vw - 24px)' : `min(${width}px, calc(100vw - 24px))`}
    style={{ height: expanded ? 'calc(100dvh - 24px)' : height }} {...semantics}
    closeOnEscKeydown={closeOnEscape} closeOnOverlayClick={closeOnOverlayClick} onClose={onClose} onOpened={onOpened} closeBtn={false} footer={false}
    header={<div className="clab-feature-heading">
      <div className="min-w-0">
        <h2 className={heading ? 'sr-only' : undefined} id={titleId}>{title}</h2>
        {heading}
        {subtitle && <p title={subtitle}>{subtitle}</p>}
      </div>
      <div className="clab-feature-actions">
        {actions}
        <button ref={closeButton} type="button" className="tc-icon-btn size-8 shrink-0" title={t('window.close')} aria-label={t('window.close')} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>}>
    {children}
  </Dialog>;
}
