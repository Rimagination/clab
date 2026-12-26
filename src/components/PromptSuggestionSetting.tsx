import { useEffect, useState } from 'react';
import { MessagePlugin, Switch } from 'tdesign-react';
import type { ProviderView } from '../../shared/shared-providers';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { EnumSelect } from './EnumSelect';

interface Preferences {
  promptSuggestionsEnabled?: boolean;
  promptSuggestionProviderId?: string | null;
}

export function PromptSuggestionSetting() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<Preferences>();
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const get = async (url: string) => {
      const res = await api.get(url, { signal: controller.signal });
      if (!res.ok) throw new Error();
      return res.json();
    };
    void Promise.all([get('/api/preferences'), get('/api/shared-providers')]).then(([settings, services]) => {
      setProviders(services.providers ?? []);
      setPrefs(settings);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);

  async function save(patch: Preferences) {
    setSaving(true);
    try {
      const res = await api.patch('/api/preferences', {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error();
      setPrefs(await res.json());
      window.dispatchEvent(new Event('clab:prompt-suggestions-changed'));
    } catch {
      MessagePlugin.error(t('settings.suggestions.saveFailed'));
    } finally {
      setSaving(false);
    }
  }
  if (failed) return <p role="alert">{t('settings.suggestions.failed')}</p>;
  if (!prefs) return null;
  const enabled = prefs.promptSuggestionsEnabled !== false;
  const provider = prefs.promptSuggestionProviderId ?? '';
  const options = [
    { value: '', label: t('settings.suggestions.same') },
    ...providers.map(p => ({ value: p.id, label: p.name, hint: p.model })),
  ];
  if (!options.some(o => o.value === provider)) options.push({ value: provider, label: t('settings.suggestions.missing') });
  return (
    <section data-prompt-suggestion-setting>
      <h2 className="tc-section-title">{t('settings.suggestions.title')}</h2>
      <div className="clab-setting-surface mt-4">
        <div className="clab-setting-row">
          <div className="clab-setting-row__text">
            <h3 className="clab-setting-row__heading">{t('settings.suggestions.toggle')}</h3>
            <p className="clab-setting-row__hint">{t('settings.suggestions.hint')}</p>
          </div>
          <Switch className="tc-switch-hit" aria-label={t('settings.suggestions.toggle')}
            disabled={saving} value={enabled} onChange={next => void save({ promptSuggestionsEnabled: !!next })} />
        </div>
        {enabled && <div className="clab-setting-row">
          <div className="clab-setting-row__text">
            <h3 className="clab-setting-row__heading">{t('settings.suggestions.source')}</h3>
            <p className="clab-setting-row__hint">{t('settings.suggestions.privacy')}</p>
          </div>
          <div className="clab-setting-row__control">
            {options.length === 1 ? <span className="text-secondary">{options[0].label}</span> :
            <EnumSelect label={t('settings.suggestions.source')} size="field" showHints value={provider}
              options={options} disabled={saving || options.length === 1}
              onChange={value => void save({ promptSuggestionProviderId: value || null })} />}
          </div>
        </div>}
      </div>
    </section>
  );
}
