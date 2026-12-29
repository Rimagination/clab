import { useCallback, type HTMLAttributes, type MutableRefObject, type RefObject } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useOverflowY } from '../hooks/useOverflowY';

type BlockProps = HTMLAttributes<HTMLElement>;

/** A local chat already paints its own column behind the archive and composer. */
export function PageShell({ as: Root = 'div', embedded, className = '', ...props }:
  BlockProps & { as?: 'div' | 'section'; embedded?: boolean }) {
  const layout = embedded ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden' : 'tc-page-shell';
  return <Root {...props} className={`${layout} ${className}`.trim()} />;
}

export function PageInner({ as: Block = 'div', innerRef, className = '', ...props }:
  BlockProps & { as?: 'div' | 'header' | 'section'; innerRef?: RefObject<HTMLDivElement> }) {
  return <Block ref={innerRef} {...props} className={`tc-page-inner ${className}`.trim()} />;
}

export function PageBack({ label, onClick, ...props }: { label: string; onClick: () => void }) {
  return <button {...props} type="button" className="tc-icon-btn shrink-0" onClick={onClick}
    aria-label={label} title={label}><ArrowLeft size={16} aria-hidden="true" /></button>;
}

export function PageTitle({ className = '', ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h1 {...props} className={`tc-page-title ${className}`.trim()} />;
}

export function PageScroll({ className = '', scrollRef, ...props }:
  HTMLAttributes<HTMLDivElement> & { scrollRef?: MutableRefObject<HTMLDivElement | null> }) {
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  const attach = useCallback((node: HTMLDivElement | null) => {
    ref(node);
    if (scrollRef) scrollRef.current = node;
  }, [ref, scrollRef]);
  return <div {...props} ref={attach} data-fade={overflowing ? '1' : undefined}
    className={`tc-scroll-fade min-h-0 flex-1 overflow-y-auto ${className}`.trim()} />;
}
