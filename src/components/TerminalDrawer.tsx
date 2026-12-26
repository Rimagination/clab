import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '../i18n';
import { keepWorkspaceOpen } from '../sessionOrganizer';
import { WorkspaceTerminal } from './WorkspaceTerminal';

const defaultHeight = 36;
const minHeight = 24;
const maxHeight = 65;

export function TerminalDrawer({ sessionId, cwd, onInsert }: {
  sessionId: string;
  cwd: string;
  onInsert: (text: string) => void;
}) {
  const { t } = useTranslation();
  const drawer = useRef<HTMLElement>(null);
  const [height, setHeight] = useState(defaultHeight);
  const resize = (percent: number) => setHeight(Math.max(minHeight, Math.min(maxHeight, Math.round(percent))));

  // Hiding the drawer detaches the view only. The session owns the shell and its tabs.
  useEffect(() => keepWorkspaceOpen(sessionId), [sessionId]);

  return (
    <section ref={drawer} id="conversation-terminal" aria-label={t('titleBar.terminal')}
      className="relative flex min-w-0 shrink-0 flex-col"
      style={{ height: `clamp(min(170px, 46%), ${height}%, ${maxHeight}%)` }}>
      <div role="separator" aria-orientation="horizontal" aria-label={t('titleBar.resizeTerminal')}
        title={t('titleBar.resizeTerminal')} tabIndex={0}
        aria-valuemin={minHeight} aria-valuemax={maxHeight} aria-valuenow={height}
        className="absolute inset-x-0 -top-0.5 z-10 h-1.5 cursor-row-resize touch-none hover:bg-[var(--tc-fill-hover)]"
        onPointerDown={event => {
          if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const rect = drawer.current?.parentElement?.getBoundingClientRect();
          if (rect?.height) resize((rect.bottom - event.clientY) / rect.height * 100);
        }}
        onDoubleClick={() => resize(defaultHeight)}
        onKeyDown={event => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          resize(height + (event.key === 'ArrowUp' ? 5 : -5));
        }} />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-[var(--tc-divider)] bg-[var(--tc-surface-content)]">
        <WorkspaceTerminal sessionId={sessionId} cwd={cwd} onInsert={onInsert} />
      </div>
    </section>
  );
}
