import { useTranslation } from '../i18n';
import type { ImageBlock } from '../types';
import { ChatImageGallery } from './ChatImageGallery';
import { sanitizeHttpUrl } from '../answer/renderPlan';

interface ImageBubbleProps {
  image: ImageBlock;
  sessionId?: string | null;
}

export function ImageBubble({ image, sessionId }: ImageBubbleProps) {
  const { t } = useTranslation();
  const caption = image.prompt?.trim();
  const source = image.sourceUrl !== image.url && sanitizeHttpUrl(image.sourceUrl ?? '');
  const preview = { alt: image.alt || caption || t('chat.image.generated'), src: image.url, sessionId };

  return (
    <div className="tc-bubble-assistant p-2" data-image-bubble>
      <ChatImageGallery standalone images={[preview]} errorLabel={t('chat.image.loadFailed')}
        errorAction={source && <a href={source} target="_blank" rel="noreferrer"
          className="underline text-[var(--td-brand-color)]">{t('chat.image.openSource')}</a>} />

      {(caption || image.size || image.model) && (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pt-2 text-caption"
          style={{ color: 'var(--td-text-color-placeholder)' }}
        >
          {caption && (
            <span className="truncate" title={caption} style={{ maxWidth: 320 }}>
              {caption}
            </span>
          )}
          {image.size && <span>{image.size}</span>}
          {image.model && <span>{image.model}</span>}
        </div>
      )}

      {image.expiresAt && (
        <div className="px-2 pt-1 text-caption" style={{ color: 'var(--td-warning-color-6, #E37318)' }}>
          {t('chat.image.notCached')}
        </div>
      )}
    </div>
  );
}
