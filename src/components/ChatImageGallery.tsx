import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ImageOff, Maximize2 } from 'lucide-react';
import { AttachmentViewer, useAttachmentMenu, type AttachmentTarget } from './AttachmentMenu';
import { api } from '../api';
import { readChatImage } from '../answer/media';
import type { AnswerImageLayout } from '../answer/renderPlan';
import { useTranslation } from '../i18n';
import '../answer/reading.css';

export type ChatImage = Pick<AttachmentTarget, 'path' | 'sessionId' | 'citation'> & {
  alt: string;
  name?: string;
  src?: string;
  request?: string;
  note?: string;
};

export function useChatImageAssets(images: readonly ChatImage[], attempt = 0) {
  const frame = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  type Asset = { url: string; blob: Blob };
  const [assets, setAssets] = useState<{ key: string; attempt: number; urls: Record<string, Asset | null> }>();
  const requests = JSON.stringify([...new Set(images.flatMap(image => image.request ? [image.request] : []))]);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: '240px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const objectUrls: string[] = [];
    const update = (path: string, asset: Asset | null) => {
      if (controller.signal.aborted) return;
      setAssets(previous => ({
        key: requests, attempt,
        urls: { ...(previous?.key === requests && previous.attempt === attempt ? previous.urls : {}), [path]: asset },
      }));
    };
    for (const path of JSON.parse(requests) as string[]) {
      void api.get(path, { signal: controller.signal }).then(async response => {
        if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('Image unavailable');
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        objectUrls.push(url);
        update(path, { url, blob });
      }).catch(() => update(path, null));
    }
    return () => {
      controller.abort();
      objectUrls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [visible, requests, attempt]);

  const tiles = images.map(image => {
    const asset = image.request && assets?.key === requests && assets.attempt === attempt
      ? assets.urls[image.request] : undefined;
    const url = image.request ? (asset === null ? null : asset?.url) : image.src ?? null;
    return { ...image, blob: asset?.blob, url: visible ? url : undefined };
  });
  return { frame, visible, tiles };
}

export function ChatImageGallery({ images, title, caption, layout, standalone = false, errorLabel, errorAction }: {
  images: readonly ChatImage[];
  layout?: AnswerImageLayout;
  title?: string;
  caption?: ReactNode;
  standalone?: boolean;
  errorLabel?: string;
  errorAction?: ReactNode;
}) {
  const { t } = useTranslation();
  const focusReturn = useRef<HTMLButtonElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [viewed, setViewed] = useState<number>();
  const [selected, setSelected] = useState<{ image: ChatImage; blob: Blob; url: string }>();
  useEffect(() => () => { if (selected) URL.revokeObjectURL(selected.url); }, [selected]);
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(new Set());
  const { frame, visible, tiles } = useChatImageAssets(images, attempt);
  const menu = useAttachmentMenu();
  const target = (image: ChatImage, url: string) => ({
    ...image, url, name: image.name || image.alt || t('chat.answer.figure'),
  });
  const available = tiles.flatMap((image, item) =>
    image.url && !invalid.has(image.url) ? [{ ...image, url: image.url, item }] : []);
  const index = available.findIndex(image => image.item === viewed);
  const setIndex = (next: number) => { if (available[next]) setViewed(available[next].item); };

  const close = () => {
    setViewed(undefined);
    requestAnimationFrame(() => focusReturn.current?.focus({ preventScroll: true }));
  };
  const table = layout === 'table';
  const mode = table ? images.length >= 5 ? 'compact' : 'regular' : layout;
  return (
    <figure ref={frame} className={standalone || layout ? 'tc-answer-figure' : 'tc-chat-image-gallery'}
      data-chat-image-gallery data-image-layout={mode}>
      {title && <div className="tc-chat-image-heading">{title}</div>}
      <div className={layout ? 'tc-answer-image-group' : standalone ? undefined : 'tc-chat-image-grid'}>
        {tiles.map((image, item) => {
          const name = image.alt || t('chat.answer.figure');
          const url = image.url;
          const failed = url === null || (url != null && invalid.has(url));
          return (
            <div key={item} className="tc-chat-image-tile">
              {table && <span className="tc-chat-image-heading">{image.note}</span>}
              {url && !failed ? <button type="button" className="tc-answer-figure-open"
                onContextMenu={event => menu.context(event, target(image, url))}
                onClick={event => { focusReturn.current = event.currentTarget; setViewed(item); }}
                aria-label={t('chat.answer.enlargeFigure', { name })}>
                <img key={attempt} src={url} alt={name} loading="lazy" decoding="async" draggable={false} referrerPolicy="no-referrer"
                  onError={() => setInvalid(previous => new Set(previous).add(url))} />
                <span className="tc-answer-figure-expand" aria-hidden="true"><Maximize2 size={15} /></span>
              </button> : <div className="tc-answer-figure-state">
                <ImageOff size={16} aria-hidden="true" />
                <span role="status">{failed
                  ? errorLabel || t(image.citation ? 'chat.answer.imageUnavailable' : 'chat.answer.missingFigure')
                  : t('chat.answer.loadingFigure')}</span>
                {failed && (image.request || image.src) && <button type="button" onClick={async event => {
                  if (image.citation && !url) {
                    focusReturn.current = event.currentTarget;
                    const blob = await readChatImage(image.citation).catch(() => null);
                    if (blob) {
                      setSelected({ image, blob, url: URL.createObjectURL(blob) });
                      return;
                    }
                  }
                  setInvalid(new Set());
                  setAttempt(value => value + 1);
                }}>{t('chat.answer.retryFigure')}</button>}
                {failed && errorAction}
              </div>}
              {!standalone && !table && image.note &&
                <span title={image.note} className="tc-chat-image-caption">{image.note}</span>}
            </div>
          );
        })}
      </div>
      {caption && <figcaption>{caption}</figcaption>}
      {menu.popup}
      {selected && <AttachmentViewer file={{ ...target(selected.image, selected.url), blob: selected.blob }}
        images={[selected.url]} title={selected.image.alt} onClose={() => { setSelected(undefined); close(); }} />}
      {index >= 0 && <AttachmentViewer key={available[index].item} index={index}
        file={target(available[index], available[index].url)} onIndexChange={setIndex} onClose={close}
        title={available[index].note || available[index].alt} images={available.map(image => image.url)} />}
    </figure>
  );
}
