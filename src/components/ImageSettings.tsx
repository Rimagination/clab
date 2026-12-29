import { useEffect, useState } from 'react';
import { Button } from 'tdesign-react';
import { api } from '../api';
import { IMAGE_MODELS, IMAGE_SIZES, type ImageSizeOption } from '../imageOptions';
import { useTranslation, type MessageKey } from '../i18n';
import { SettingDisclosure } from './SettingDisclosure';
import { EnumSelect } from './EnumSelect';

interface ImageSettingsState {
  provider: string;
  keySource: 'settings' | 'environment' | null;
  model: string;
  size: ImageSizeOption;
}

const SIZE_LABELS: Record<ImageSizeOption, MessageKey> = {
  '1024x1024': 'chat.imageSize.square',
  '1344x768': 'chat.imageSize.landscape',
  '768x1344': 'chat.imageSize.portrait',
  '1440x720': 'chat.imageSize.wide',
  '1024x1536': 'chat.imageSize.tall',
};

const MODEL_HINTS: Record<string, MessageKey> = {
  'cogview-3-flash': 'chat.imageModel.free',
  'cogview-4': 'chat.imageModel.quality',
  'cogview-3-plus': 'chat.imageModel.quota',
};

export function ImageSettings({ initiallyOpen }: { initiallyOpen: boolean }) {
  const { t } = useTranslation();
  const [visited, setVisited] = useState(initiallyOpen);
  return <SettingDisclosure className="clab-setting-surface" data-image-service
    label={t('settings.section.image')} open={initiallyOpen || undefined}
    onToggle={event => { if (event.currentTarget.open) setVisited(true); }}>
    {visited && <ImageServiceForm />}
  </SettingDisclosure>;
}

function ImageServiceForm() {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<ImageSettingsState | null>(null);
  const [model, setModel] = useState('');
  const [size, setSize] = useState<ImageSizeOption>('1024x1024');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api.get('/api/image/settings', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const configuration: ImageSettingsState = await response.json();
      if (controller.signal.aborted) return;
      setSaved(configuration);
      setModel(configuration.model);
      setSize(configuration.size);
    }).catch(() => {
      if (!controller.signal.aborted) setError(t('settings.image.loadFailed'));
    });
    return () => controller.abort();
  }, [t]);

  async function save(removeKey = false) {
    setSaving(true);
    setError('');
    setSavedNotice(false);
    try {
      const response = await api.put('/api/image/settings', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(removeKey ? { apiKey: null } : { apiKey: apiKey.trim() || undefined, model, size }),
      });
      if (!response.ok) throw new Error();
      const next: ImageSettingsState = await response.json();
      setSaved(next);
      setModel(next.model);
      setSize(next.size);
      setApiKey('');
      setSavedNotice(true);
    } catch {
      setError(t('settings.image.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-4">
      <div>
        <p className="text-secondary text-[var(--td-text-color-secondary)]">{t('settings.image.usage')}</p>
      </div>
      {saved ? (
        <form className="space-y-4" onSubmit={event => {
          event.preventDefault();
          void save();
        }}>
          <div className="space-y-2">
            <label htmlFor="image-api-key" className="text-body font-medium">{saved.provider} {t('service.apiKeyMethod')}</label>
            <input id="image-api-key" className="tc-input block w-full px-3 py-2 text-body" type="password"
              autoComplete="off" spellCheck={false} value={apiKey} disabled={saving}
              onChange={event => { setApiKey(event.target.value); setSavedNotice(false); }} />
            <p className="text-caption text-[var(--td-text-color-secondary)]">
              {t(saved.keySource === 'settings' ? 'settings.image.savedKey' :
                saved.keySource === 'environment' ? 'settings.image.envKey' : 'settings.image.noKey')}
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0 space-y-2">
              <div id="image-model-label" className="text-body font-medium">{t('chat.input.imageModel')}</div>
              <EnumSelect id="image-model" labelledBy="image-model-label" value={model}
                options={IMAGE_MODELS.map(option => ({
                  value: option.id, label: option.name, hint: option.note && t(MODEL_HINTS[option.id]),
                }))}
                onChange={value => { setModel(value); setSavedNotice(false); }} />
            </div>
            <div className="min-w-0 space-y-2">
              <div id="image-size-label" className="text-body font-medium">{t('chat.input.imageSize')}</div>
              <EnumSelect id="image-size" labelledBy="image-size-label" value={size}
                options={IMAGE_SIZES.map(option => ({ value: option, label: t(SIZE_LABELS[option]) }))}
                onChange={value => { setSize(value); setSavedNotice(false); }} />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" theme="primary" loading={saving}
              disabled={saving || (!apiKey.trim() && model === saved.model && size === saved.size)}>
              {t('settings.credential.save')}
            </Button>
            {saved.keySource === 'settings' && (
              <Button type="button" variant="text" disabled={saving} onClick={() => void save(true)}>
                {t('settings.image.removeKey')}
              </Button>
            )}
            {savedNotice && <span role="status" className="text-caption">{t('settings.image.saved')}</span>}
          </div>
        </form>
      ) : !error && <p role="status" className="text-caption">{t('settings.image.loading')}</p>}
      {error && <p role="alert" className="text-caption text-[var(--td-error-color)]">{error}</p>}
    </section>
  );
}
