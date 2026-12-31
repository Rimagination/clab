import { useState } from 'react';
import { Switch } from 'tdesign-react';
import { soundTones } from '../../shared/sounds';
import { useTranslation } from '../i18n';
import { playSound, readSounds, saveSounds } from '../sounds';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';

export function SoundSettings() {
  const { t, locale } = useTranslation();
  const [sounds, setSounds] = useState(readSounds);
  const update = (patch: Partial<typeof sounds>) => {
    const next = { ...sounds, ...patch };
    setSounds(next);
    saveSounds(next);
  };
  const cues = ['expand', 'complete', 'attention'] as const;
  const enabled = cues.filter(cue => sounds[cue]).map(cue => t(`settings.sounds.${cue}`));
  return <section data-sound-settings>
    <h2 className="tc-section-title">{t('settings.sounds.title')}</h2>
    <div className="clab-setting-surface">
      <div className="clab-setting-row">
        <span className="clab-setting-row__heading">{t('settings.sounds.tone')}</span>
        <div className="flex max-w-full items-center gap-2">
          <EnumSelect label={t('settings.sounds.tone')} value={sounds.tone}
            options={soundTones.map(value => ({ value, label: t(`settings.sounds.${value}`) }))}
            optionAttrs={value => ({ 'data-sound-tone': value })}
            onChange={tone => { update({ tone }); playSound('preview'); }} />
          <CompactButton tag="button" variant="outline" disabled={!sounds.volume}
            onClick={() => playSound('preview')}>{t('settings.sounds.listen')}</CompactButton>
        </div>
      </div>
      <label className="clab-setting-row">
        <span className="clab-setting-row__heading">{t('settings.sounds.volume')}</span>
        <span className="flex max-w-full items-center gap-3">
          <span className="relative flex w-36 min-w-0 items-center">
            <span className="absolute h-1 w-full rounded-full bg-[var(--tc-fill-selected)]" aria-hidden="true">
              <span className="block h-full rounded-full bg-[var(--td-brand-color)]" style={{ width: sounds.volume + '%' }}/>
            </span>
            <input type="range" min={0} max={100} value={sounds.volume} className="tc-range relative"
              aria-label={t('settings.sounds.volume')} aria-valuetext={sounds.volume + '%'}
              onChange={event => update({ volume: event.currentTarget.valueAsNumber })} />
          </span>
          <span className="w-12 text-right text-secondary tabular-nums">{sounds.volume ? sounds.volume + '%' : t('settings.sounds.muted')}</span>
        </span>
      </label>
      <SettingDisclosure label={t('settings.sounds.when')}
        hint={enabled.length ? enabled.join(locale === 'en' ? ', ' : '、') : t('settings.sounds.muted')}>
        {cues.map(cue => <div className="clab-setting-row" key={cue} data-sound={cue}>
          <span>{t(`settings.sounds.${cue}`)}</span>
          <Switch className="tc-switch-hit" aria-label={t(`settings.sounds.${cue}`)} aria-checked={sounds[cue]} value={sounds[cue]}
            onChange={value => update({ [cue]: !!value })} />
        </div>)}
      </SettingDisclosure>
    </div>
  </section>;
}
