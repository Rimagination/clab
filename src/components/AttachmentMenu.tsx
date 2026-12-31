import { useState, type MouseEvent, type ReactNode } from 'react';
import { ImageViewer, MessagePlugin } from 'tdesign-react';
import { chatFileUrl } from '../../shared/chat-files';
import { chatAttachmentImageUrl, PASTED_IMAGE_EXTENSIONS } from '../../shared/pasted-image';
import { api } from '../api';
import { hasInAppBrowser, requestOpenFileInWorkspace, requestOpenInWorkspace } from '../answer/linkRouter';
import { ATTACH_CHAT_FILE, locateChatFile, readChatImage, type ChatFileLocation } from '../answer/media';
import { copyText } from '../clipboard';
import { useTranslation } from '../i18n';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';

export type AttachmentTarget = {
  name: string;
  url?: string;
  blob?: Blob;
  path?: string;
  sessionId?: string | null;
  citation?: { messageId: string; source: string };
  video?: boolean;
  open?: () => void;
  remove?: () => void;
};

type Bridge = {
  chatFileAction?(id: string, source: string, action: string): Promise<boolean>;
  openImageTab?(bytes: ArrayBuffer, name: string): Promise<boolean>;
  revealInFolder?(path: string): Promise<boolean | void>;
  platform?: string;
};

async function png(source: Blob | string) {
  if (source instanceof Blob && source.type === 'image/png') return source;
  const image = typeof source === 'string' ? new Image() : await createImageBitmap(source);
  if (image instanceof HTMLImageElement && typeof source === 'string') {
    image.src = source;
    await image.decode();
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d')!.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(result => result ? resolve(result) : reject(Error()), 'image/png'));
  } finally { if (image instanceof ImageBitmap) image.close(); }
}

function download(blob: Blob, name: string, tab = false) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  if (tab) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  else link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function useAttachmentMenu(afterOpen?: () => void) {
  const [menu, setMenu] = useState<{ x: number; y: number; file: AttachmentTarget }>();
  function show(x: number, y: number, file: AttachmentTarget) { setMenu({ x, y, file }); }
  function context(event: MouseEvent, file: AttachmentTarget) {
    event.preventDefault();
    event.stopPropagation();
    show(event.clientX, event.clientY, file);
  }
  return {
    context, show,
    popup: menu && <AttachmentMenu {...menu} afterOpen={afterOpen} close={() => setMenu(undefined)} />,
  };
}

function AttachmentMenu({ x, y, file, close, afterOpen }: {
  x: number; y: number; file: AttachmentTarget; close: () => void; afterOpen?: () => void;
}) {
  const { t } = useTranslation();
  const bridge = (window as Window & { clab?: Bridge }).clab;
  const { citation, name, url, sessionId, remove } = file;
  const local = file.path && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(file.path) ? file.path : undefined;
  const endpoint = citation && chatFileUrl(citation.messageId, citation.source);
  const image = !!(url || citation);
  const remote = url && /^https?:\/\//i.test(url) ? url : undefined;
  const native = citation && bridge?.chatFileAction;
  const items: ContextMenuItem[] = [];
  function add(key: string, label: string, run: () => void | Promise<unknown>) {
    items.push({ key, label, onSelect: async () => {
      try {
        if (await run() === false) throw Error();
      } catch {
        MessagePlugin.error(t(key === 'copy-image' || key === 'copy-path' ? 'chat.copy.failedClipboard' : 'chat.answer.fileUnavailable'));
      }
    } });
  }

  async function read() {
    // connect-src only permits same-origin requests. Keep the original Blob
    // with the preview instead of trying to fetch a blob: URL again.
    if (file.blob) return file.blob;
    const request = endpoint || (local && chatAttachmentImageUrl(local))
      || (url && /^\/api\/(?:images\/|fs\/raw\?)/.test(url) && url);
    if (!request) {
      if (!url || !/^(?:blob:|data:image\/)/i.test(url)) throw Error();
      return png(url);
    }
    const response = await api.get(request);
    if (citation && (response.status === 403 || response.status === 404)) return readChatImage(citation);
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw Error();
    return response.blob();
  }
  async function attach() {
    let blob = image ? await read() : undefined;
    let detail: ChatFileLocation;
    if (endpoint && citation) {
      detail = await locateChatFile(endpoint, citation);
    } else {
      if (!sessionId) return;
      let path = local;
      if (blob && !path) {
        if (!PASTED_IMAGE_EXTENSIONS.has(blob.type)) blob = await png(blob);
        const response = await api.post('/api/chat/pasted-image', { headers: { 'Content-Type': blob.type }, body: blob });
        if (!response.ok) throw Error();
        path = (await response.json()).path;
      }
      if (!path) throw Error();
      detail = { path, size: blob?.size ?? 0, sessionId, relative: null, video: file.video };
    }
    detail.image = blob;
    if (window.dispatchEvent(new CustomEvent(ATTACH_CHAT_FILE, { detail, cancelable: true }))) {
      MessagePlugin.warning(t('chat.answer.cannotAttach'));
    } else afterOpen?.();
  }
  async function openTab() {
    if (remote) {
      if (!hasInAppBrowser()) window.open(remote, '_blank', 'noopener,noreferrer');
      else if (!requestOpenInWorkspace(remote)) throw Error();
    } else if (hasInAppBrowser() && bridge?.openImageTab) {
      const bytes = native ? undefined : await (await png(await read())).arrayBuffer();
      if (!requestOpenFileInWorkspace(() => {
        const result = native ? native(citation.messageId, citation.source, 'image-tab') : bridge.openImageTab!(bytes!, name);
        void result.catch(() => false).then(ok => { if (!ok) MessagePlugin.error(t('chat.answer.fileUnavailable')); });
      })) throw Error();
    } else {
      // Only open raster bytes in a browser origin, never an active SVG document.
      download(await png(await read()), name, true);
    }
    afterOpen?.();
  }

  if (file.open && !image) add('open', t('chat.answer.openFile', { name }), file.open);
  if (image && !remote) {
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') add('copy-image', t('chat.answer.copyImage'), async () => {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': read().then(png) })]);
      MessagePlugin.success(t('chat.copy.done'));
    });
    add('save', t('chat.answer.downloadCopy'), async () => {
      if (native) return native(citation.messageId, citation.source, 'save');
      const blob = await read();
      const ext = PASTED_IMAGE_EXTENSIONS.get(blob.type) ?? 'png';
      download(blob, /\.(?:png|jpe?g|webp|bmp|gif|avif|svg|ico)$/i.test(name) ? name : 'image.' + ext);
    });
  }
  if (image && (!bridge || hasInAppBrowser())) add('image-tab', t('chat.answer.openImageTab'), openTab);
  if (citation || (sessionId && (local || (image && !remote)))) add('attach', t('chat.answer.addToChat'), attach);
  if (native || (local && bridge?.revealInFolder)) {
    add('reveal', t(bridge?.platform === 'win32' ? 'chat.answer.revealFile' : 'chat.answer.showFile'),
      () => native ? native(citation.messageId, citation.source, 'reveal') : bridge!.revealInFolder!(local!));
  }
  if (!image && file.path) add('copy-path', t('chat.answer.copyPath'), () => copyText(file.path!));
  if (remote) add('copy-link', t('chat.answer.imageLink'), () => copyText(remote));
  if (remove) add('remove', t('chat.input.removeAttachment'), () => { afterOpen?.(); remove(); });
  return <ContextMenu x={x} y={y} items={items} label={name} abovePreview onClose={close} />;
}

// TDesign renders the lightbox in a portal. React still delivers its context
// events here, so the action target follows the displayed index, not the opener.
export function AttachmentViewer({ file, images, index = 0, onIndexChange, onClose, title }: {
  file: AttachmentTarget; images: string[]; index?: number; onIndexChange?: (index: number) => void;
  onClose: () => void; title?: ReactNode;
}) {
  const menu = useAttachmentMenu(onClose);
  return <>
    <span className="contents" onContextMenu={event => {
      if (event.target instanceof HTMLImageElement) menu.context(event, file);
    }}>
      <ImageViewer visible index={index} images={images} title={title} onIndexChange={onIndexChange}
        trigger={() => null} onClose={onClose} closeOnOverlay closeOnEscKeydown imageReferrerpolicy="no-referrer"
        className="tc-chat-image-lightbox" innerClassName="tc-chat-image-preview" />
    </span>
    {menu.popup}
  </>;
}
