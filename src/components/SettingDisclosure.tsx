import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import '../settings-select.css';

export function SettingDisclosure({ label, hint, icon: Icon, className = '', children, ...props }: ComponentPropsWithoutRef<'details'> & {
  label: ReactNode;
  hint?: string;
  icon?: LucideIcon;
}) {
  return <details {...props} className={`clab-setting-disclosure ${className}`}>
    <summary>
      {Icon && <Icon size={15} aria-hidden="true" className="clab-setting-disclosure__chevron" />}
      <span className="clab-setting-disclosure__label">
        {hint ? <><span>{label}</span><span className="clab-setting-row__hint block">{hint}</span></> : label}
      </span>
      <ChevronRight size={14} aria-hidden="true" className="clab-setting-disclosure__chevron" />
    </summary>
    <div className="clab-setting-disclosure__body">{children}</div>
  </details>;
}
