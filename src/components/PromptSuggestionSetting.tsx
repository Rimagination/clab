import { useEffect, useState } from 'react';
import { MessagePlugin, Switch } from 'tdesign-react';
import { activeModels, type ProviderView } from '../../shared/shared-providers';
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
  const [automatic, setAutomatic] = useState<{ id?: string; model?: string }>();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const get = async (url: string) => {
      const res = await api.get(url, { signal: controller.signal });
      if (!res.ok) throw new Error();
      return res.json();
    };
    void Promise.all([get('/api/preferences'), get('/api/shared-providers'),
      get('/api/prompt-suggestions/automatic').catch(() => ({}))]).then(([settings, services, selected]) => {
      setAutomatic(selected);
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
  const provider = prefs.promptSuggestionProviderId ?? 'auto';
  const predicted = providers.find(p => p.id === automatic?.id);
  const autoHint = predicted ? [predicted.name, automatic?.model].filter(Boolean).join(' ') : t('settings.suggestions.same');
  const options = [
    { value: 'auto', label: t('settings.suggestions.auto'), hint: autoHint },
    { value: 'current', label: t('settings.suggestions.same') },
    ...providers.map(p => {
      const enabled = activeModels(p).length > 0;
      return { value: p.id, label: p.name, disabled: !enabled,
        hint: enabled ? p.model || t('settings.suggestions.auto') : t('service.noneActive') };
    }),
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
            {provider === 'auto' && <p className="clab-setting-row__hint break-words">{autoHint}</p>}
            <p className="clab-setting-row__hint">{provider === 'current'
              ? t('settings.suggestions.restricted') : t('settings.suggestions.privacy')}</p>
          </div>
          <div className="clab-setting-row__control">
            <EnumSelect label={t('settings.suggestions.source')} size="field" showHints value={provider}
              options={options} disabled={saving}
              onChange={value => void save({ promptSuggestionProviderId: value })} />
          </div>
        </div>}
      </div>
    </section>
  );
}
