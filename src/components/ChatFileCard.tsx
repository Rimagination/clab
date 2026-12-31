import { useEffect, useImperativeHandle, useState, type MouseEvent, type Ref } from 'react';
import { Download, Film, Music2, Code2, Command, Copy, Ellipsis, ExternalLink, FileArchive, FileCode2, FileImage, FileSpreadsheet,
  FileText, FolderOpen, Image as Picture, Link2, Monitor, Plus, Presentation, Save, Share2, SquareArrowOutUpRight } from 'lucide-react';
import { Dialog, MessagePlugin } from 'tdesign-react';
import { AttachmentViewer, useAttachmentMenu } from './AttachmentMenu';
import { AnswerAudio } from './AnswerAudio';
import { AnswerVideo } from './AnswerVideo';
import { FeatureDialog } from './FeatureDialog';
import { CompactButton } from './CompactButton';
import { chatLocalFile } from '../../shared/chat-media';
import { chatFileUrl } from '../../shared/chat-files';
import type { ExternalEditorBridge, ExternalEditorOption } from '../../shared/external-editor';
import { ATTACH_CHAT_FILE, locateChatFile, openExternalMedia, readChatImage, saveChatFile } from '../answer/media';
import { hasInAppBrowser, requestOpenFileInWorkspace } from '../answer/linkRouter';
import { resourceInfo, type Resource } from '../answer/resources';
import { api } from '../api';
import { copyText } from '../clipboard';
import { useTranslation } from '../i18n';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';

type NativeAction = 'editor' | 'reveal' | 'code' | 'browser' | 'save' | 'preview' | 'source' | 'copy-file' | 'share';
let imageWarning: ReturnType<typeof MessagePlugin.error> | undefined;

function clearImageWarning() {
  if (imageWarning) MessagePlugin.close(imageWarning);
  imageWarning = undefined;
}

type Bridge = Partial<ExternalEditorBridge> & {
  platform?: string;
  chatFileAction?(messageId: string, source: string, action: NativeAction, editor?: string, line?: number): Promise<boolean>;
  openPath?(path: string): Promise<string>;
  revealInFolder?(path: string): Promise<boolean | void>;
};

export type InlineFileLink = {
  path: string;
  open: (line?: number) => void;
  showMenu: (x: number, y: number, line?: number) => void;
};

export function ChatMedia({ messageId, source, label, note }: {
  messageId: string; source: string; label: string; note?: string;
}) {
  const item = resourceInfo({ url: source, localFile: chatLocalFile(source) || source, label, host: '' });
  return <ChatFileCard item={item} messageId={messageId} player={{ note }} />;
}

export function ChatFileCard({ item, messageId, compact, inlineRef, player, shelf }: {
  shelf?: { path: string; close: () => void; writable: boolean };
  item: Resource; messageId?: string; compact?: boolean; inlineRef?: Ref<InlineFileLink>;
  player?: { note?: string };
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<'ready' | 'opening' | 'saving' | 'failed'>('ready');
  const [menu, setMenu] = useState<{ x: number; y: number; more?: boolean; line?: number }>();
  const imageMenu = useAttachmentMenu();
  const [editors, setEditors] = useState<ExternalEditorOption[]>([]);
  const [preview, setPreview] = useState<{ url: string; blob: Blob }>();
  const [playing, setPlaying] = useState(false);
  const [sharing, setSharing] = useState(false);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview]);
  const bridge = (window as Window & { clab?: Bridge }).clab;
  const native = bridge?.chatFileAction;
  const embedded = !!native && hasInAppBrowser();
  const busy = state === 'opening' || state === 'saving';
  const image = item.kind === 'image';
  const html = /^HTML?$/.test(item.format ?? '');
  const code = item.kind === 'code';
  const textPreview = !!native && /^(?:TXT|MD|MARKDOWN|TEX|LOG|JSONL?|XML|GEOJSON|GPX|KML)$/i.test(item.format ?? '');
  const audio = item.kind === 'audio';
  const video = item.kind === 'video';
  const systemDocument = !!native && /^(?:PDF|DOCX?|XLSX?|PPTX?|OD[TPS]|RTF|CSV|TSV|EPUB|PAGES|NUMBERS|MOV|AVI|MKV|WMV|FLV|TIFF?|HEIC)$/i.test(item.format ?? '');
  const open = textPreview || systemDocument || (html && !!(native || bridge?.openPath)) || (code && !!native) || audio || video;
  const url = messageId && chatFileUrl(messageId, item.url);
  const name = item.source;
  const imageTarget = { name, citation: messageId ? { messageId, source: item.url } : undefined };
  const action = t(open || image ? 'chat.answer.openFile' : 'chat.answer.downloadDocument', { name });
  const mime = image ? 'image/' : audio ? 'audio/' : video ? 'video/' : 'application/octet-stream';
  const Icon = audio ? Music2 : video ? Film : html || code ? FileCode2 : image ? Picture : item.kind === 'archive' ? FileArchive
    : item.kind === 'sheet' ? FileSpreadsheet : item.kind === 'slides' ? Presentation : FileText;

  async function locate() {
    if (!url || !imageTarget.citation) throw Error();
    const file = await locateChatFile(url, imageTarget.citation);
    if (shelf && file.path !== shelf.path) throw Error();
    if (typeof file.path !== 'string' || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(file.path)) throw Error();
    return file;
  }

  async function readFile() {
    if (!url) throw Error();
    const response = await api.get(url);
    if (image && imageTarget.citation && (response.status === 403 || response.status === 404)) {
      return readChatImage(imageTarget.citation);
    }
    if (!response.ok || !response.headers.get('content-type')?.startsWith(mime)) throw Error();
    return response.blob();
  }

  async function copy(text: string) {
    if (await copyText(text)) MessagePlugin.success(t('chat.copy.done'));
    else MessagePlugin.warning(t('chat.copy.failedClipboard'));
  }

  type Action = NativeAction | 'image' | 'absolute' | 'relative' | 'attach' | 'link' | 'default';
  async function run(mode: Action, editor?: string, line = menu?.line ?? item.lineNumber) {
    if (!messageId || busy) return;
    setState(mode === 'save' ? 'saving' : 'opening');
    try {
      if (!url && !(item.revealOnly && native && mode === 'reveal')) throw Error();
      if (mode === 'image') {
        const blob = await readFile();
        clearImageWarning();
        setPreview({ url: URL.createObjectURL(blob), blob });
      } else if (mode === 'save' && !native && url) {
        await saveChatFile(url, name, mime);
      } else if (mode === 'share' && bridge?.platform !== 'darwin') {
        setSharing(true);
      } else if (mode === 'browser' || mode === 'share' || mode === 'save' || mode === 'preview' ||
        mode === 'source' || mode === 'copy-file' || mode === 'code' || (native && (mode === 'reveal' || mode === 'editor'))) {
        if (!native || !await native(messageId, item.url, mode, editor, line)) throw Error();
        if (mode === 'copy-file') MessagePlugin.success(t('chat.answer.fileCopied'));
      } else {
        const file = await locate();
        if (mode === 'reveal') {
          if (await bridge?.revealInFolder?.(file.path) === false) throw Error();
        } else if (mode === 'editor') {
          const result = await bridge?.openInEditor?.(file.path, undefined, editor);
          if (result !== 'file' && result !== 'line') throw Error();
        } else if (mode === 'default') {
          if (!/\.html?$/i.test(file.path) || !bridge?.openPath || await bridge.openPath(file.path)) throw Error();
        } else if (mode === 'absolute') await copy(file.path);
        else if (mode === 'relative') {
          if (file.relative) await copy(file.relative);
          else MessagePlugin.warning(t('chat.answer.noRelative'));
        } else if (mode === 'link') {
          const path = file.path.replace(/\\/g, '/').split('/').map((part, i) =>
            i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/');
          await copy('file://' + (path.startsWith('/') ? '' : '/') + path);
        } else if (mode === 'attach') {
          if (image) file.image = await readFile();
          if (video) file.video = true;
          const unhandled = window.dispatchEvent(new CustomEvent(ATTACH_CHAT_FILE, { detail: file, cancelable: true }));
          if (unhandled) MessagePlugin.warning(t('chat.answer.cannotAttach'));
          else shelf?.close();
        }
      }
      setState('ready');
    } catch {
      setState('failed');
      if (mode === 'image') {
        if (!imageWarning) {
          const notice = MessagePlugin.error({
            content: t('chat.answer.imageUnavailable'),
            onClose: () => { if (imageWarning === notice) imageWarning = undefined; },
          });
          imageWarning = notice;
        }
        return;
      }
      MessagePlugin.error(t(mode === 'save' ? 'chat.answer.documentUnavailable' : 'chat.answer.fileUnavailable'));
    }
  }

  function openBrowser() {
    if (!requestOpenFileInWorkspace(() => void run('browser'))) {
      MessagePlugin.error(t('chat.answer.fileUnavailable'));
    } else shelf?.close();
  }
  function openCard(line?: number) {
    if (item.revealOnly) return void run('reveal');
    if (native && (line ?? item.lineNumber) && (textPreview || html || /^(CSV|TSV)$/i.test(item.format ?? ''))) {
      return void run('code', undefined, line);
    }
    if (html && embedded) return openBrowser();
    if (textPreview && !(code && (line ?? item.lineNumber))) return void run('source');
    if (systemDocument) return void run('editor', 'system');
    if (audio || video) {
      if (!native || !imageTarget.citation || !/^(?:[a-z]:[\\/]|\/)/i.test(item.localFile ?? '')) return setPlaying(true);
      void openExternalMedia(imageTarget.citation).catch(() => false).then(opened => {
        if (!opened) setPlaying(true);
      });
      return;
    }
    if (code && native) return void run('code', undefined, line);
    void run(image ? 'image' : open ? native ? 'preview' : 'default' : 'save');
  }
  function showMenu(x: number, y: number, line?: number, more = false) {
    if (!messageId || busy) return;
    if (image && !more) return imageMenu.show(x, y, imageTarget);
    setMenu({ x, y, line, more });
    void bridge?.listExternalEditors?.().then(prefs => setEditors(prefs?.editors ?? [])).catch(() => {});
  }
  function context(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    showMenu(event.clientX, event.clientY);
  }
  // The Markdown host owns the visible anchor. Reuse the same viewer and file
  // operations without rendering a duplicate attachment below the answer.
  useImperativeHandle(inlineRef, () => ({
    path: item.localFile ?? name, open: openCard, showMenu,
  }));
  const status = state === 'failed' ? t(open || image ? 'chat.answer.retryOpen' : 'chat.answer.retryFile')
    : busy ? t(state === 'saving' ? 'chat.answer.savingFile' : 'chat.answer.openingFile') : item.format;
  function actions(): ContextMenuItem[] {
    if (item.revealOnly) return [
      { key: 'reveal', label: t('chat.answer.showFile'), onSelect: () => void run('reveal') },
      { key: 'absolute', label: t('chat.answer.copyAbsolute'), onSelect: () => void copy(item.localFile!) },
    ];
    const items: ContextMenuItem[] = [];
    if (!menu?.more && !playing && !player && open && !(html && embedded)) items.push({
      key: 'open', icon: <ExternalLink size={15} />, label: t('chat.answer.openFile', { name }),
      onSelect: () => openCard(menu?.line),
    });
    if (native && (html || image)) {
      const children: ContextMenuItem[] = [
        { key: 'preview', icon: <ExternalLink size={15} />, label: t('chat.answer.newPreview'), onSelect: () => void run('preview') },
        html ? { key: 'source', icon: <Code2 size={15} />, label: t('chat.answer.viewSource'), onSelect: () => void run('source') }
          : { key: 'image', icon: <FileImage size={15} />, label: t('chat.input.previewImage', { name }), onSelect: () => void run('image') },
      ];
      if (embedded) items.push({
        key: 'browser', icon: <Monitor size={15} />, label: t('chat.answer.browser'),
        onSelect: openBrowser, children,
      });
      else items.push(...children);
    }
    items.push(
      { key: 'save', label: t('chat.answer.saveFile'), icon: <Save size={15} />, onSelect: () => void run('save') },
      { key: 'attach', label: t('chat.answer.addToChat'), icon: <Plus size={15} />, onSelect: () => void run('attach') },
    );
    if (bridge?.openInEditor && (!code || editors.some(e => e.id !== 'system'))) items.push({
      key: 'openWith', label: t('chat.answer.openWith'), icon: <Command size={15} />,
      children: [...(code ? [] : [{ key: 'system', label: t('chat.review.editor.system'), icon: <ExternalLink size={15} />,
        onSelect: () => void run('editor', 'system') }]),
        ...editors.filter(e => e.id !== 'system').map(e => ({
          key: e.id, label: e.label, icon: <FileCode2 size={15} />, onSelect: () => void run('editor', e.id),
        }))],
    });
    if (bridge?.revealInFolder) items.push({
      key: 'reveal', divider: true, label: t('chat.answer.showFile'), icon: <FolderOpen size={15} />, onSelect: () => void run('reveal'),
    });
    items.push(
      { key: 'absolute', divider: !bridge?.revealInFolder, label: t('chat.answer.copyAbsolute'), icon: <Copy size={15} />, onSelect: () => void run('absolute') },
      { key: 'relative', label: t('chat.answer.copyRelative'), icon: <Copy size={15} />, onSelect: () => void run('relative') },
      { key: 'share', divider: true, label: t('chat.answer.shareFile'), icon: <SquareArrowOutUpRight size={15} />, onSelect: () => void run('share') },
    );
    return items;
  }

  function renderPlayer(expanded = false) {
    if (!messageId) return null;
    const Player = audio ? AnswerAudio : AnswerVideo;
    return <Player source={item.url} messageId={messageId} expanded={expanded}
      label={expanded ? name : item.label} note={player?.note} />;
  }

  return (
    <>
      {player ? <div className="contents" onContextMenu={context}>{renderPlayer()}</div>
        : inlineRef && item.inlineOnly ? null : compact ? <button type="button" className="tc-round-file" title={name} data-group-result={name}
        onContextMenu={context}
        disabled={busy || !messageId} onClick={() => openCard()} aria-busy={busy}>
        <Icon size={15} aria-hidden="true" /><span className="truncate">{state === 'ready' ? name : status}</span>
        <SquareArrowOutUpRight size={12} aria-hidden="true" />
      </button> : <div className="tc-card tc-card--interactive tc-delivery" data-answer-document-card
      onContextMenu={context}
      data-resource-kind={item.kind} data-format={item.format} data-status={state}>
      <button type="button" className="tc-delivery-main" title={item.localFile} aria-label={action}
        data-file-index={item.fileIndex} disabled={busy || !messageId} aria-busy={busy} onClick={() => openCard()}>
        <span className="tc-delivery-icon" aria-hidden="true">
          {html ? <b>5</b> : <Icon size={20} strokeWidth={1.8} />}
        </span>
        <span className="tc-resource-copy">
          <span className="tc-answer-linkcard-title">{name}</span>
          <span className="tc-delivery-format" aria-live="polite">{status}</span>
        </span>
      </button>
      {shelf?.writable && <CompactButton variant="text" disabled={busy} onClick={() => void run('attach')}>
        <Plus size={14} aria-hidden="true" />{t('chat.answer.addToChat')}
      </CompactButton>}
      <button type="button" className="tc-icon-btn" title={t('chat.moreActions')} aria-label={t('chat.moreActions')}
        aria-haspopup="menu" aria-expanded={!!menu} disabled={busy || !messageId}
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          showMenu(rect.right, rect.bottom, undefined, true);
        }}><Ellipsis size={18} /></button>
      </div>}
      {menu && <ContextMenu {...menu} align={menu.more ? 'end' : 'start'} abovePreview={playing}
        label={name} onClose={() => setMenu(undefined)} items={actions()} />}
      {imageMenu.popup}
      {preview && <AttachmentViewer file={{ ...imageTarget, ...preview }} images={[preview.url]} title={name}
        onClose={() => setPreview(undefined)} />}
      {playing && messageId && (audio || video) && <FeatureDialog title={name} width={audio ? 520 : 1040}
        anchor={audio ? 'data-audio-preview' : 'data-video-preview'}
        heading={<div className="tc-media-preview-title">
          <Icon size={16} aria-hidden="true" /><span className="truncate" title={name}>{name}</span>
        </div>}
        actions={<>
          {audio && <button type="button" className="tc-icon-btn size-8" disabled={busy}
            title={t('chat.answer.copyPath')} aria-label={t('chat.answer.copyPath')}
            onClick={() => void run('absolute')}><Copy size={16} aria-hidden="true" /></button>}
          <button type="button" className="tc-icon-btn size-8" disabled={busy} title={t('chat.answer.saveFile')}
            aria-label={audio ? t('chat.answer.audioSave') : t('chat.answer.downloadVideo', { name })}
            onClick={() => void run('save')}><Download size={16} aria-hidden="true" /></button>
        </>}
        closeOnOverlayClick closeOnEscape={!menu} onClose={() => setPlaying(false)}>
        <div onContextMenu={context}>{renderPlayer(true)}</div>
      </FeatureDialog>}
      {sharing && <Dialog visible header={t('chat.answer.shareTitle')} width="min(384px, 92vw)" footer={false}
        onClose={() => setSharing(false)} className="tc-dialog">
        <div className="tc-file-share">
          <strong>{name}</strong>
          {native && bridge?.platform === 'win32' && <button type="button" className="tc-list-item" onClick={() => {
            setSharing(false);
            void run('copy-file');
          }}><Copy size={16} />{t('chat.answer.copyFile')}</button>}
          {typeof navigator.share === 'function' && <button type="button" className="tc-list-item" onClick={async () => {
            try {
              const blob = await readFile();
              const file = new File([blob], name, { type: html ? 'text/html' : blob.type });
              await navigator.share({ files: [file] });
              setSharing(false);
            } catch (error) {
              if ((error as Error)?.name !== 'AbortError') MessagePlugin.warning(t('chat.answer.shareUnavailable'));
            }
          }}><Share2 size={16} />{t('chat.answer.systemShare')}</button>}
          <button type="button" className="tc-list-item" onClick={() => {
            setSharing(false);
            void run('link');
          }}><Link2 size={16} />{t('chat.answer.copyLocalLink')}</button>
          <p className="tc-hint">{t('chat.answer.localLinkHint')}</p>
        </div>
      </Dialog>}
    </>
  );
}
