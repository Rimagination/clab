import { useEffect, useState } from 'react';
import { dayOptions, type OrganizerReport, type OrganizerRules } from '../../shared/session-organizer';
import { organizerRequest, refreshOrganizer } from '../sessionOrganizer';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';
import { SettingDisclosure } from './SettingDisclosure';

export function OrganizerSettings() {
  const { t, locale } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [value, setValue] = useState<OrganizerRules>();
  const [saved, setSaved] = useState<OrganizerRules>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<'rules' | 'run'>();
  const dirty = JSON.stringify(value) !== JSON.stringify(saved);
  useEffect(() => {
    if (!expanded || saved) return;
    const controller = new AbortController();
    void organizerRequest<OrganizerRules>('/rules', undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) { setSaved(data); setValue(data); }
    }).catch(() => { if (!controller.signal.aborted) setNotice(t('organize.failed')); });
    return () => controller.abort();
  }, [expanded, saved, t]);
  function edit(change: Partial<OrganizerRules>) {
    setValue(previous => previous && ({ ...previous, ...change }));
    setNotice(''); setConfirm(undefined);
  }
  async function apply(action: 'rules' | 'preview' | 'run') {
    if (busy || !value) return;
    if (action !== 'preview' && value.cleanupDays && confirm !== action &&
      (action === 'run' || value.cleanupDays !== saved?.cleanupDays)) {
      setNotice(t(action === 'rules' ? 'organize.enableHint' : 'organize.confirmHint'));
      setConfirm(action); return;
    }
    setConfirm(undefined); setBusy(true);
    try {
      if (action === 'rules') {
        const next = await organizerRequest<OrganizerRules>('/rules', value);
        setSaved(next); setValue(next); setNotice(t('organize.saved'));
      } else {
        const preview = action === 'preview';
        const result = await organizerRequest<OrganizerReport>('/' + action, preview ? value : {});
        setNotice(t(preview ? 'organize.previewHeading' : 'organize.result') + '  ' +
          t('organize.summary', { idle: result.idle, pr: result.pr, archive: result.archive,
            trees: preview ? result.worktrees.eligible : result.worktrees.cleaned, kept: result.protected }) +
          (result.worktrees.kept ? ' ' + t('organize.retained', { count: result.worktrees.kept }) : ''));
      }
      if (action !== 'preview') refreshOrganizer();
    } catch (error) {
      setNotice(locale === 'en' ? t('organize.failed') : (error as Error).message);
    } finally { setBusy(false); }
  }
  const durations = dayOptions.map(days => ({ value: String(days),
    label: !days ? t('organize.off') : locale === 'en' && days === 1 ? '1 day' : t('organize.days', { days }) }));
  const duration = (key: 'idleDays' | 'archiveDays' | 'cleanupDays') => {
    const title = t(`organize.${key}`);
    return <div className="clab-setting-row">
      <span className="clab-setting-row__text">{title}</span>
      <EnumSelect label={title} value={String(value?.[key] ?? 0)} options={durations} disabled={busy}
        onChange={n => edit({ [key]: Number(n) })} />
    </div>;
  };
  return <SettingDisclosure label={t('organize.automatic')} data-auto-organize className="clab-setting-surface"
    onToggle={e => setExpanded(e.currentTarget.open)}>
    <p className="tc-hint px-2 py-1">{t('organize.rulesHint')}</p>
    {value && <>
      {duration('idleDays')}
      <div className="clab-setting-row">
        <span className="clab-setting-row__text">{t('organize.pr')}</span>
        <EnumSelect<OrganizerRules['pr']> label={t('organize.pr')} value={value.pr} disabled={busy}
          options={[{ value: 'off', label: t('organize.off') }, { value: 'merged', label: t('organize.onlyMerged') },
            { value: 'closed', label: t('organize.mergedOrClosed') }]} onChange={pr => edit({ pr })} />
      </div>
      <label className="clab-setting-row">
        <span className="clab-setting-row__text">{t('organize.keepPr')}</span>
        <input type="checkbox" disabled={busy} checked={value.keepPr} onChange={e => edit({ keepPr: e.target.checked })} />
      </label>
      {duration('archiveDays')}
      {duration('cleanupDays')}
      <p className="tc-hint px-2 py-1">{t('organize.cleanupHint')}</p>
      <div className="flex flex-wrap gap-2 px-2 py-2">
        <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => void apply('preview')}>{t('organize.preview')}</button>
        <button type="button" className="tc-btn-brand" disabled={busy || !dirty} onClick={() => void apply('rules')}>
          {t(confirm === 'rules' ? 'organize.enable' : 'organize.save')}
        </button>
        <button type="button" className="tc-btn-secondary" disabled={busy || dirty} title={dirty ? t('organize.changed') : undefined}
          onClick={() => void apply('run')}>{t(confirm === 'run' ? 'organize.confirm' : 'organize.run')}</button>
      </div>
    </>}
    {notice && <p className="tc-hint px-2 py-1" role="status">{notice}</p>}
  </SettingDisclosure>;
}

