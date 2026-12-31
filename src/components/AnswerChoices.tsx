import { Check } from 'lucide-react';
import { useState, type Ref } from 'react';
import { useTranslation } from '../i18n';
import './answer-choices.css';

interface AnswerProps {
  options: string[];
  value: string;
  onChange: (value: string) => void;
  busy: boolean;
  maxLength?: number;
  inputRef?: Ref<HTMLTextAreaElement>;
  label?: string;
}

// Submit ordinary text through the existing continuation endpoints.
export function AnswerChoices({ options, value, onChange, busy, inputRef, label, maxLength = 1000 }: AnswerProps) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<string>();
  const selected = choice && options.includes(choice) && (value === choice || value.startsWith(choice + '\n')) ? choice : undefined;
  const notes = selected ? value.slice(selected.length + 1) : value;
  const update = (choice: string | undefined, text: string) =>
    onChange(choice ? choice + (text ? '\n' + text : '') : text);
  return <div className="tc-answer-choices">
    {options.map((option, i) => {
      const title = option.replace(/\s*[（(](推荐|recommended)[)）]\s*$/i, '');
      const checked = selected === option;
      return <button key={i} type="button" className="tc-answer-choice" aria-label={option} aria-pressed={checked}
        disabled={busy || (!checked && option.length + (notes ? 1 + notes.length : 0) > maxLength)}
        onClick={() => {
          const next = checked ? undefined : option;
          setChoice(next);
          update(next, notes);
        }}>
        <span className="tc-answer-index" aria-hidden="true">{i + 1}</span>
        <span>{title || option}{title && title !== option && <small>{t('attention.recommended')}</small>}</span>
        {checked && <Check size={17} strokeWidth={2.25} aria-hidden="true" />}
      </button>;
    })}
    <textarea ref={inputRef} className="tc-input" rows={options.length ? 1 : 3}
      maxLength={selected ? Math.max(0, maxLength - selected.length - 1) : maxLength} disabled={busy}
      aria-label={label ?? t('attention.answerLabel')}
      placeholder={t(selected ? 'attention.addDetail' : options.length ? 'attention.otherAnswer' : 'attention.answerPlaceholder')}
      value={notes} onChange={event => update(selected, event.currentTarget.value)} />
  </div>;
}
