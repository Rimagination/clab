import { FileText } from 'lucide-react';
import { ChatImageGallery } from './ChatImageGallery';
import { useTranslation } from '../i18n';
import { chatAttachmentImageUrl } from '../../shared/pasted-image';
import { useAttachmentMenu } from './AttachmentMenu';

export function UserMessageAttachments({ paths, sessionId }: { paths: string[]; sessionId?: string | null }) {
  const { t } = useTranslation();
  const menu = useAttachmentMenu();
  const files = paths.map(path => ({ path, name: path.split(/[\\/]/).filter(Boolean).at(-1) || path, imageUrl: chatAttachmentImageUrl(path) }));
  const attachments = files.filter(file => file.imageUrl);
  const label = t('chat.input.imageAttachment');
  const images = attachments.map(({ imageUrl, path, name }, index) => ({
    path, name, sessionId,
    alt: attachments.length > 1 ? `${label} ${index + 1}` : label, request: imageUrl,
  }));
  return (
    <div className="flex max-w-full flex-wrap justify-end gap-2" data-user-attachments>
      {images.length > 0 && <ChatImageGallery images={images} />}
      {menu.popup}
      {files.filter(file => !file.imageUrl).map(({ name, path }, index) => (
        <span key={`${name}:${index}`} onContextMenu={event => menu.context(event, { name, path, sessionId, video: /\.(mov|mp4|webm|mkv|avi)$/i.test(name) })}
          className="inline-flex min-w-0 items-center gap-2 rounded-lg border border-[var(--td-component-border)] px-2.5 py-1.5 text-caption">
          <FileText size={14} className="shrink-0" />
          <span className="truncate">{name}</span>
        </span>
      ))}
    </div>
  );
}
