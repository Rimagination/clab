import { useEffect, useRef, useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { useTranslation } from '../i18n';
import { workspaceQuote, workspaceQuoteLimit } from '../lib/workspace-quote';
import { CompactButton } from './CompactButton';

function previewRegion(node: Node | null) {
  let el = node instanceof Element ? node : node?.parentElement;
  // Rich Markdown can render inside a custom element's shadow tree.
  while (el) {
    const region = el.closest<HTMLElement>('[data-quote-lines], [data-quote-section]');
    if (region) return region;
    const root: Node = el.getRootNode();
    el = root instanceof ShadowRoot ? root.host : undefined;
  }
}

function selectedRegion(anchor: HTMLElement | null) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
  const region = previewRegion(selection.anchorNode);
  if (!region || previewRegion(selection.focusNode) !== region ||
      !anchor?.closest('[data-file-preview]')?.contains(region)) return;
  return { selection, region };
}

export function FileSelectionQuote({ path, onInsert }: { path: string; onInsert: (text: string) => void }) {
  const en = useTranslation().locale === 'en';
  const anchor = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const update = () => setVisible(!!selectedRegion(anchor.current));
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, []);

  const insert = () => {
    const current = selectedRegion(anchor.current);
    if (!current) return;
    const { selection, region } = current;
    const text = selection.toString();
    if (!text.trim()) return;
    let location = path.replace(/[\r\n\t]/g, ' ');
    if (region.hasAttribute('data-quote-lines')) {
      const range = selection.getRangeAt(0);
      const before = range.cloneRange();
      before.selectNodeContents(region);
      before.setEnd(range.startContainer, range.startOffset);
      const start = before.toString().split('\n').length;
      const end = start + text.slice(0, workspaceQuoteLimit).replace(/\r?\n$/, '').split('\n').length - 1;
      location += '#L' + start + (end === start ? '' : '-L' + end);
    } else if (region.dataset.quoteSection) location += ' / ' + region.dataset.quoteSection.replace(/[\r\n\t]/g, ' ');
    const quote = workspaceQuote(en ? 'File selection for reference only' : '文件选区，仅供参考', text, en, location);
    if (!quote) return void MessagePlugin.warning(en ? 'Check sensitive content before quoting.' : '选区可能含有敏感内容，请重新选择。');
    onInsert(quote);
    selection.removeAllRanges();
    MessagePlugin.success(en ? 'Added selection to draft' : '选区已加入草稿');
  };
  return <span ref={anchor} className={visible ? 'shrink-0' : 'hidden'}>
    {visible && <CompactButton variant="text" onMouseDown={event => event.preventDefault()} onClick={insert}>
      {en ? 'Quote selection' : '引用选区'}
    </CompactButton>}
  </span>;
}
