import { useState } from 'react';
import { useTranslation } from '../i18n';

/** Only user-checked IDs are selected, even when the gateway returns a single model. */
export function ServiceModelChoices({ models, existing, selected, setSelected }: {
  models: string[]; existing: string[]; selected: string[]; setSelected: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const visible = models.filter(m => m.toLowerCase().includes(search.trim().toLowerCase()));
  const full = existing.length + selected.length >= 50;
  return <div className="ms-field" data-model-choices>
    <div className="ms-between">
      <input type="search" className="tc-input ms-grow" value={search} aria-label={t('service.searchModels')}
        placeholder={t('service.searchModels')} onChange={e => setSearch(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} />
      <span className="tc-hint" role="status">{t('service.modelCount', { n: visible.length, selected: selected.length })}</span>
    </div>
    <div className="ms-model-options">
      {!visible.length && <p className="tc-hint">{t('service.noMatches')}</p>}
      {visible.map(id => {
        const added = existing.includes(id);
        const checked = selected.includes(id);
        return <label className="ms-choice" key={id}>
          <input type="checkbox" value={id} checked={added || checked} disabled={added || (!checked && full)}
            onChange={e => setSelected(e.target.checked ? [...selected, id] : selected.filter(m => m !== id))} />
          <span className="ms-grow">{id}</span>
          {added && <span className="tc-hint">{t('service.alreadyAdded')}</span>}
        </label>;
      })}
    </div>
    {full && <span className="tc-hint">{t('service.modelLimit')}</span>}
  </div>;
}
