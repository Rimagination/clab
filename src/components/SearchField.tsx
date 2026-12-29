import { useRef, type InputHTMLAttributes, type ReactNode, type RefObject } from 'react';
import { Search, X } from 'lucide-react';
import { useTranslation } from '../i18n';

type SearchFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
  value: string;
  onChange: (value: string) => void;
  label: string;
  clearLabel?: string;
  inputRef?: RefObject<HTMLInputElement>;
  children?: ReactNode;
};

/** Search, clear and restore focus. Pass optional filter controls as children. */
export function SearchField({ label, clearLabel, inputRef, value, onChange, children,
  className = '', placeholder = label, ...props }: SearchFieldProps) {
  const { t } = useTranslation();
  const fallback = useRef<HTMLInputElement>(null);
  const input = inputRef ?? fallback;
  const clear = clearLabel ?? t('settings.clearSearch');
  return (
    <div className={`tc-input tc-search-field ${className}`.trim()}>
      <Search size={16} aria-hidden="true" />
      <input {...props} ref={input} aria-label={label} placeholder={placeholder} value={value}
        onChange={event => onChange(event.target.value)} />
      {value && <button type="button" className="tc-icon-btn size-8 shrink-0" title={clear} aria-label={clear}
        onClick={() => { onChange(''); input.current?.focus(); }}>
        <X size={14} aria-hidden="true" />
      </button>}
      {children}
    </div>
  );
}
