import { useRef, useState, type ButtonHTMLAttributes } from 'react';
import { FileArchive, FileCode2, FileSpreadsheet, FileText, FileVideo, FolderOpen, Image as ImageIcon, X } from 'lucide-react';
import { AttachmentViewer, useAttachmentMenu } from './AttachmentMenu';
import { chatAttachmentImageUrl, CHAT_ATTACHMENT_ONLY_PROMPT, CHAT_ATTACHMENT_SEPARATOR, splitChatAttachmentPaths } from '../../shared/pasted-image';
import { useTranslation } from '../i18n';
import { useChatImageAssets } from './ChatImageGallery';
import './composer-attachments.css';

export type ComposerAttachment = {
  path: string;
  name: string;
  size: number;
  kind: 'image' | 'video' | 'file' | 'folder';
  previewUrl?: string;
};

export function composeMessage(text: string, files: readonly ComposerAttachment[]) {
  if (!files.length) return text;
  return (text || CHAT_ATTACHMENT_ONLY_PROMPT) + CHAT_ATTACHMENT_SEPARATOR + files.map(file => '- ' + file.path).join('\n');
}

export function queuedContent(message: string) {
  const parts = splitChatAttachmentPaths(message);
  const files: ComposerAttachment[] = (parts?.paths ?? []).map(path => {
    const name = path.split(/[\\/]/).filter(Boolean).at(-1) || path;
    const kind = chatAttachmentImageUrl(path) || /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i.test(name) ? 'image'
      : /\.(mov|mp4|webm|mkv|avi)$/i.test(name) ? 'video' : 'file';
    return { path, name, size: 0, kind };
  });
  return { text: parts?.text ?? message, files };
}

// ChatSender suppresses pointer-generated clicks on slotted buttons. Keep keyboard activation.
export function attachmentButtonAction(action: (button: HTMLButtonElement) => void): Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'onPointerUp' | 'onClick'> {
  return {
    onPointerUp: event => { if (event.button === 0) action(event.currentTarget); },
    onClick: event => { if (event.detail === 0) action(event.currentTarget); },
  };
}

function fileStyle(file: ComposerAttachment) {
  if (file.kind === 'folder') return { Icon: FolderOpen, type: 'folder' };
  if (file.kind === 'image') return { Icon: ImageIcon, type: 'image' };
  if (file.kind === 'video') return { Icon: FileVideo, type: 'video' };
  if (/\.(csv|xlsx?|ods|tsv)$/i.test(file.name)) return { Icon: FileSpreadsheet, type: 'sheet' };
  if (/\.(tsx?|jsx?|py|html|css|rs|json|go|java|sh|yaml|xml|c|cpp)$/i.test(file.name)) return { Icon: FileCode2, type: 'code' };
  if (/\.(zip|7z|rar|tar|gz)$/i.test(file.name)) return { Icon: FileArchive, type: 'archive' };
  return { Icon: FileText, type: /\.pdf$/i.test(file.name) ? 'pdf' : 'file' };
}

function sizeText(bytes: number) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

export function ComposerAttachments({ files, onRemove, onClear, compact = false }: {
  files: readonly ComposerAttachment[];
  onRemove?: (index: number) => void;
  onClear?: () => void;
  compact?: boolean;
}) {
  const { t, locale } = useTranslation();
  const [viewed, setViewed] = useState<number>();
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const opener = useRef<HTMLButtonElement | null>(null);
  const { frame, tiles } = useChatImageAssets(files.map(file => ({
    alt: file.name, src: file.previewUrl,
    request: file.kind === 'image' && !file.previewUrl ? chatAttachmentImageUrl(file.path) : undefined,
  })));
  const images = tiles.flatMap((tile, i) => {
    const url = files[i].previewUrl || tile.url;
    return url && !broken.has(url) ? [{ url, i }] : [];
  });
  const current = images.findIndex(image => image.i === viewed);
  const menu = useAttachmentMenu();
  const target = (i: number, url?: string) => ({
    name: files[i].name, path: files[i].path, url, remove: onRemove && (() => onRemove(i)),
  });
  const activate = (action: (button: HTMLButtonElement) => void): ButtonHTMLAttributes<HTMLButtonElement> =>
    onClear ? attachmentButtonAction(action) : { onClick: event => action(event.currentTarget) };
  return <section className="tc-attachment-strip" data-compact={compact || undefined} ref={frame}
    aria-label={locale === 'en' ? 'Attachments' : '附件'}>
    {files.map((file, i) => {
      const { Icon, type } = fileStyle(file);
      const ext = file.kind !== 'folder' && /\.([a-z0-9]{1,10})$/i.exec(file.name)?.[1];
      const label = file.kind === 'folder' ? t('chat.input.folder') : ext ? ext.toUpperCase()
        : file.kind === 'image' ? t('chat.input.imageAttachment') : locale === 'en' ? 'File' : '文件';
      const meta = [label, sizeText(file.size)].filter(Boolean).join(' ');
      const image = images.find(entry => entry.i === i);
      const name = tiles[i].request
        && file.name === file.path.split(/[\\/]/).pop() ? t('chat.input.imageAttachment') + ' ' + (i + 1) : file.name;
      return <div className="tc-attachment" key={file.path} data-attachment={file.path} data-attachment-kind={file.kind}
        onContextMenu={event => menu.context(event, target(i, image?.url))}
        data-file-type={type} data-thumbnail={!!image || undefined} title={name + ' (' + meta + ')'}>
        {image ? <button type="button" className="tc-attachment-thumb"
          aria-label={t('chat.input.previewImage', { name })}
          {...activate(button => { opener.current = button; setViewed(i); })}>
          <img src={image.url} alt={name} onError={() => setBroken(prev => new Set(prev).add(image.url))} />
        </button> : <>
          <span className="tc-attachment-icon"><Icon size={compact ? 15 : 20} strokeWidth={1.7} aria-hidden="true" /></span>
          <span className="tc-attachment-label"><span>{name}</span>{!compact && <small>{meta}</small>}</span>
        </>}
        {onRemove && <button type="button" className="tc-attachment-remove" title={t('chat.input.removeAttachment')}
          aria-label={t('chat.input.removeAttachmentNamed', { name })} {...activate(() => onRemove(i))}>
          <X size={12} strokeWidth={2.3} aria-hidden="true" />
        </button>}
      </div>;
    })}
    {onClear && <button type="button" data-attach-clear {...activate(onClear)}>{t('chat.input.clear')}</button>}
    {menu.popup}
    {current >= 0 && <AttachmentViewer key={images[current].url} index={current} images={images.map(item => item.url)}
      file={target(images[current].i, images[current].url)}
      onIndexChange={index => setViewed(images[index]?.i)} onClose={() => {
        setViewed(undefined);
        // The user may already be typing again by the time the lightbox closes.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) opener.current?.focus({ preventScroll: true });
        });
      }} />}
  </section>;
}
