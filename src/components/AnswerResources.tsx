import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, FileArchive, Globe2, Music2, Play } from 'lucide-react';
import { ChatFileCard, type InlineFileLink } from './ChatFileCard';
import { validVideoId, VIDEO_PREVIEW_PATH, type VideoPreview } from '../../shared/video-preview';
import { api } from '../api';
import { mediaTime } from '../answer/media';
import { openAnswerLink } from '../answer/linkRouter';
import type { AnswerLinkItem } from '../answer/renderPlan';
import { resourceInfo, type Resource } from '../answer/resources';
import { useTranslation } from '../i18n';
import tencentCloud from '../assets/brand-logos/tencentcloud.ico';

function WebCover({ item }: { item: Resource }) {
  return <span className="tc-resource-cover" data-brand={item.brand || undefined} aria-hidden="true">
    {item.kind === 'audio' ? <Music2 size={28} /> : item.kind === 'archive' ? <FileArchive size={28} />
      : item.format ? <span className="tc-resource-page"><b>{item.format}</b></span>
      : item.brand === '腾讯云' ? <img src={tencentCloud} alt="" />
      : item.brand ? <b className="tc-resource-mark">{item.brand}</b>
      : <span className="tc-resource-browser"><Globe2 size={20} strokeWidth={1.6} /></span>}
  </span>;
}

const previews = new Map<string, Promise<VideoPreview>>();
function loadCover(provider: string, id: string) {
  const key = new URLSearchParams({ provider, id }).toString();
  const cached = previews.get(key);
  if (cached) return cached;
  const request: Promise<VideoPreview> = api.get(VIDEO_PREVIEW_PATH + '?' + key)
    .then(res => res.ok ? res.json() : {}).catch(() => ({}));
  if (previews.size >= 16) previews.delete(previews.keys().next().value!);
  previews.set(key, request);
  return request;
}

function VideoFace({ item, large, behind }: { item: Resource; large: boolean; behind?: Resource }) {
  const { id, provider, name } = item.video!;
  const ref = useRef<HTMLSpanElement>(null);
  const [preview, setPreview] = useState<VideoPreview>({});
  const [backCover, setBackCover] = useState<string>();
  const next = behind?.video;
  useEffect(() => {
    if (!ref.current) return;
    const front = validVideoId(provider, id);
    const back = next && validVideoId(next.provider, next.id);
    if (!front && !back) return;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      if (front) void loadCover(provider, id).then(value => { if (active) setPreview(value); });
      if (back) void loadCover(next.provider, next.id).then(value => { if (active) setBackCover(value.cover); });
    });
    observer.observe(ref.current);
    return () => { active = false; observer.disconnect(); };
  }, [provider, id, next?.provider, next?.id]);
  return <>
    {backCover && <img className="tc-video-behind" src={backCover} alt="" onError={() => setBackCover(undefined)} />}
    <span ref={ref} className="tc-resource-cover tc-video-cover" data-provider={provider} aria-hidden="true">
      {preview.cover && <img src={preview.cover} alt="" onError={() => setPreview(old => ({ ...old, cover: undefined }))} />}
      <span className="tc-resource-play"><Play size={large ? 20 : 14} fill="currentColor" strokeWidth={1.5} /></span>
      {large && !!preview.seconds && <span className="tc-resource-duration">{mediaTime(preview.seconds)}</span>}
    </span>
    <span className="tc-resource-copy">
      <span className="tc-answer-linkcard-title">{item.bare && preview.title || item.title}</span>
      <span className="tc-answer-linkcard-host">
        <span className="tc-video-brand" data-provider={provider}>{name}</span>
        <span>{preview.author || (name !== item.source ? item.source : '')}</span>
      </span>
    </span>
  </>;
}

function ExternalCard({ item, large, children }: { item: Resource; large?: boolean; children: ReactNode }) {
  return <a className={large ? 'tc-video-feature' : 'tc-answer-linkcard'}
    data-answer-link-card data-resource-kind={item.kind} data-clab-url={item.url}
    href={item.url} target="_blank" rel="noopener noreferrer" title={item.url}
    onClick={event => {
      event.preventDefault();
      event.stopPropagation();
      void openAnswerLink(item.url);
    }}>
    {children}
    {!large && <ArrowUpRight className="tc-resource-action" size={14} aria-hidden="true" />}
  </a>;
}

function VideoDeck({ items }: { items: Resource[] }) {
  const { t } = useTranslation();
  const [index, setIndex] = useState(0);
  const current = Math.min(index, items.length - 1);
  const item = items[current];
  const many = items.length > 1;
  return <div className="tc-video-deck" data-answer-videos={items.length}
    onKeyDown={event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      event.stopPropagation();
      setIndex(Math.max(0, Math.min(items.length - 1, current + (event.key === 'ArrowRight' ? 1 : -1))));
    }}>
    <ExternalCard item={item} large>
      <VideoFace key={item.url} item={item} large behind={items[current + 1] ?? items[current - 1]} />
    </ExternalCard>
    {many && <div className="tc-video-controls">
      <button type="button" aria-label={t('chat.answer.previousVideo')} disabled={!current}
        onClick={() => setIndex(current - 1)}><ChevronLeft size={16} /></button>
      <span aria-live="polite" aria-atomic="true">{current + 1} / {items.length}</span>
      <button type="button" aria-label={t('chat.answer.nextVideo')} disabled={current === items.length - 1}
        onClick={() => setIndex(current + 1)}><ChevronRight size={16} /></button>
    </div>}
  </div>;
}

function ResourceCard({ item, messageId, fileLinks }: {
  item: Resource; messageId?: string; fileLinks?: Map<number, InlineFileLink>;
}) {
  const index = item.fileIndex;
  if (item.localFile) return <ChatFileCard item={item} messageId={messageId}
    inlineRef={fileLinks && index != null ? actions => {
      if (actions) fileLinks.set(index, actions);
      else fileLinks.delete(index);
    } : undefined} />;
  return <ExternalCard item={item}>{item.video ? <VideoFace item={item} large={false} /> : <>
    <WebCover item={item} />
    <span className="tc-resource-copy">
      <span className="tc-answer-linkcard-title">{item.title}</span>
      <span className="tc-answer-linkcard-host">{item.source}</span>
    </span>
  </>}</ExternalCard>;
}

export function AnswerLinkCards({ items, messageId, fileLinks }: {
  items: AnswerLinkItem[]; messageId?: string; fileLinks?: Map<number, InlineFileLink>;
}) {
  const resources: Resource[] = [];
  const inline = [];
  for (const item of items.map(resourceInfo)) {
    const index = item.fileIndex;
    if (fileLinks && index != null && (item.inlineOnly || (item.kind === 'image' && item.linkedFile))) {
      inline.push(<ResourceCard key={item.url} item={item} messageId={messageId} fileLinks={fileLinks} />);
    } else resources.push(item);
  }
  if (!resources.length) return <>{inline}</>;
  if (resources.every(item => item.video)) return <>{inline}<VideoDeck items={resources} /></>;
  return <>{inline}<div className="tc-resources">
    <div className="tc-answer-links" data-answer-links={resources.length}>
      {resources.map((item, index) => <ResourceCard key={item.url + '#' + index} item={item} messageId={messageId} fileLinks={fileLinks} />)}
    </div>
  </div></>;
}
