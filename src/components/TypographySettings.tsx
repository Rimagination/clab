import { useState } from 'react';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import { DEFAULT_TYPOGRAPHY, FONT_SIZES, isFontName, type FontRole, type Typography } from '../../shared/typography';
import { useTranslation } from '../i18n';
import { readTypography, saveTypography } from '../uiPrefs';
import { EnumSelect } from './EnumSelect';

const FONTS = ['Microsoft YaHei UI', 'PingFang SC', 'Noto Sans CJK SC', 'SimSun', 'Arial'];
const CODE_FONTS = ['Consolas', 'Cascadia Code', 'JetBrains Mono', 'Menlo', 'Courier New'];

function FontRow({ role, font, onChange }: {
  role: FontRole;
  font: Typography[FontRole];
  onChange: (font: Typography[FontRole]) => void;
}) {
  const { t } = useTranslation();
  const { min, max } = FONT_SIZES[role];
  const { size, family } = font;
  const choices = role === 'code' ? CODE_FONTS : FONTS;
  const [custom, setCustom] = useState(() => !!family && !choices.includes(family));
  const [draft, setDraft] = useState(custom ? family : '');
  const [sizeDraft, setSizeDraft] = useState<string | null>(null);
  const label = t(`settings.type.${role}`);
  const sizeLabel = t(`settings.type.${role}Size`);
  const changeSize = (value: number) => {
    if (Number.isInteger(value) && value >= min && value <= max) onChange({ family, size: value });
  };
  return (
    <div className="clab-setting-row" data-font-row={role}>
      <h3 className="clab-setting-row__heading">{label}</h3>
      <div className="settings-font-controls">
        <EnumSelect size="field" label={label} value={custom ? 'custom' : family}
          options={[
            { value: '', label: t(role === 'chat' ? 'settings.type.inherit' : 'settings.type.default') },
            ...choices.map(value => ({ value, label: value })),
            { value: 'custom', label: t('settings.type.custom') },
          ]}
          onChange={value => {
            setCustom(value === 'custom');
            const next = value === 'custom' ? draft : value;
            if (isFontName(next)) onChange({ size, family: next });
          }} />
        <div className="settings-font-size">
          <button type="button" className="tc-icon-btn size-8" title={t('settings.type.decrease', { name: sizeLabel })} aria-label={t('settings.type.decrease', { name: sizeLabel })}
            disabled={size <= min} onClick={() => changeSize(size - 1)}><Minus size={14} /></button>
          <input type="number" min={min} max={max} step={1} value={sizeDraft ?? size}
            aria-label={sizeLabel} onChange={e => {
              setSizeDraft(e.currentTarget.value);
              changeSize(e.currentTarget.valueAsNumber);
            }}
            onBlur={() => setSizeDraft(null)}
            onKeyDown={e => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }} />
          <span>px</span>
          <button type="button" className="tc-icon-btn size-8" title={t('settings.type.increase', { name: sizeLabel })} aria-label={t('settings.type.increase', { name: sizeLabel })}
            disabled={size >= max} onClick={() => changeSize(size + 1)}><Plus size={14} /></button>
        </div>
        {custom && <input className="settings-font-name" type="text" maxLength={80}
          placeholder={t('settings.type.local')} aria-label={label} value={draft}
          aria-invalid={!isFontName(draft)} onBlur={() => setDraft(family)} onChange={e => {
            const name = e.target.value;
            setDraft(name);
            if (isFontName(name)) onChange({ size, family: name });
          }} />}
      </div>
    </div>
  );
}

export function TypographySettings() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState(readTypography);
  const [reset, setReset] = useState(0);
  const update = (value: Typography) => setPrefs(saveTypography(value));
  return (
    <section data-typography>
      <div className="settings-font-heading">
        <h2 className="tc-section-title">{t('settings.type.title')}</h2>
        <button type="button" onClick={() => { update(DEFAULT_TYPOGRAPHY); setReset(n => n + 1); }}>
          <RotateCcw size={14} />{t('settings.type.reset')}
        </button>
      </div>
      <div className="clab-setting-surface">
        {(['chat', 'code', 'ui'] as const).map(role =>
          <FontRow key={role + reset} role={role} font={prefs[role]}
            onChange={font => update({ ...prefs, [role]: font })} />
        )}
        <div className="clab-setting-row">
          <h3 className="clab-setting-row__heading">{t('settings.type.spacing')}</h3>
          <EnumSelect size="compact" label={t('settings.type.spacing')} value={prefs.spacing}
            options={(['compact', 'normal', 'relaxed'] as const).map(value => ({
              value, label: t(`settings.type.${value}`),
            }))}
            onChange={spacing => update({ ...prefs, spacing })} />
        </div>
        <div className="settings-font-preview" aria-label={t('settings.type.preview')} role="group">
          <p>{t('settings.type.sample')}</p>
          <code>const message = "Hello, Clab!";</code>
        </div>
      </div>
    </section>
  );
}
