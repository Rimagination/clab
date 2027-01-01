import { useState, type ReactNode } from 'react';
import { ChevronRight, TriangleAlert } from 'lucide-react';
import { isClosingFence, isFenceLine } from '../../shared/chat-media';
import type { SessionSwitch } from '../types';
import { useTranslation } from '../i18n';
import { TraceMarkdown } from './AnswerMarkdown';
import { deltaHeader, historyPreamble } from '../../shared/session-context';

// Put the speaker on its own line so a leading heading, list or fence still parses.
// Leave examples inside fenced code alone. The original snapshot stays untouched.
function readingText(text: string) {
  let fence: ReturnType<typeof isFenceLine> = null;
  const lines: string[] = [];
  // Only skip Clab's exact preamble in its original position, never a quotation in a message.
  const snapshot = text.startsWith(deltaHeader) ? text.slice(deltaHeader.length) : text;
  const start = snapshot.startsWith('【附件交接】') ? snapshot.split('\n\n', 1)[0].length + 2 : 0;
  const prose = snapshot.startsWith(historyPreamble + '\n\n', start)
    ? snapshot.slice(0, start) + snapshot.slice(start + historyPreamble.length + 2)
    : snapshot;
  for (const line of prose.split(/\r?\n/)) {
    if (fence) {
      if (isClosingFence(line, fence.marker, fence.size)) fence = null;
      lines.push(line);
      continue;
    }
    const role = /^(用户|助手|最近请求|最近回复)：[ \t]?/.exec(line);
    const body = role ? line.slice(role[0].length) : line;
    if (role) {
      if (lines.at(-1)?.trim()) lines.push('');
      lines.push('**' + role[1] + '**', '');
    }
    fence = isFenceLine(body);
    // Cherry's inline HTML can otherwise mount media even with image syntax off.
    lines.push(fence ? body : body.replace(/<(?=\/?[a-z][\w-]*(?:[\s/>]|$))/gi, '&lt;'));
  }
  return lines.join('\n');
}

function contextPreviewLabel(info: SessionSwitch['handoffPreview'], en: boolean) {
  if (!info) return '';
  const { mode, available, included, clipped, tokens } = info;
  const resume = mode === 'resume';
  const session = resume ? (en ? 'Resumed session' : '续接会话') :
    mode === 'http' ? (en ? 'HTTP history' : 'HTTP 历史') : (en ? 'New session' : '新会话');
  const count = en ? included + (resume ? ' new' : '') + (included === 1 ? ' message' : ' messages')
    : (resume ? '新增 ' : '') + included + ' 条消息';
  const estimate = tokens ? (en ? '≈' : '约 ') + tokens.toLocaleString() + (en ? ' tokens' : ' Token') : '';
  const omitted = available - included;
  return [session, count, estimate,
    omitted && (en ? omitted + ' omitted' : omitted + ' 条未带入'),
    clipped && (en ? clipped + ' shortened' : clipped + ' 条已截短'),
  ].filter(Boolean).join(en ? ', ' : '，');
}

export function HandoffDetails({ event, label, children }: {
  event: SessionSwitch;
  label: string;
  children: ReactNode;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [view, setView] = useState<'closed' | 'rich' | 'source'>('closed');
  const { handoffSummary: text, handoffPreview: info } = event;
  const manifest = (text?.startsWith(deltaHeader) ? text.slice(deltaHeader.length) : text)?.split('\n\n', 1)[0];
  const warning = manifest?.startsWith('【附件交接】') && manifest.includes('未交接')
    ? (en ? 'Some attachments unavailable' : '有附件未交接')
    : info?.available && !info.tokens ? (en ? 'History unavailable' : '未带入历史') : '';
  return (
    <details data-handoff-summary className="group/handoff"
      onToggle={e => setView(e.currentTarget.open ? 'rich' : 'closed')}>
      <summary className="flex min-h-[38px] w-full cursor-pointer list-none items-center gap-2 rounded py-1.5 hover:text-[var(--td-text-color-primary)] focus-visible:shadow-[var(--tc-focus-shadow)] [&::-webkit-details-marker]:hidden"
        aria-label={[label, warning, t('chat.switch.handoff')].filter(Boolean).join(en ? ', ' : '，')}>
        {children}
        {warning && <span title={warning} className="shrink-0 text-[var(--td-warning-color)]">
          <TriangleAlert size={14} aria-hidden="true" />
        </span>}
        <ChevronRight size={14} aria-hidden="true" className="shrink-0 group-open/handoff:rotate-90" />
      </summary>
      {view !== 'closed' && (
        <div className="ml-2 min-w-0 border-l-2 border-[var(--td-component-border)] pl-3 text-caption">
          <div className="flex flex-wrap items-center gap-x-2">
            <p className="font-medium">{contextPreviewLabel(info, en) || t('chat.switch.handoff')}</p>
            {text && <div role="group" aria-label={t('chat.switch.handoff')} className="ml-auto flex items-center gap-0.5">
              {(['rich', 'source'] as const).map(value => (
                <button type="button" key={value} data-handoff-view={value} aria-pressed={view === value}
                  className="tc-pane-button tc-pane-button--label aria-pressed:bg-[var(--tc-fill-hover)] aria-pressed:font-medium aria-pressed:text-[var(--td-text-color-primary)]"
                  onClick={() => setView(value)}>
                  {value === 'rich' ? t('chat.switch.preview') : 'Markdown'}
                </button>
              ))}
            </div>}
          </div>
          {warning && <p className="text-[var(--td-warning-color)]">{warning}</p>}

          {text ? (
            <div key={view} data-handoff-content={view}
              className="mt-2 max-h-72 min-w-0 overflow-auto break-words pr-1 text-body [overflow-wrap:anywhere]">
              {view === 'source'
                ? <div className="whitespace-pre-wrap">{text}</div>
                : <TraceMarkdown text={readingText(text)} disableMedia />}
            </div>
          ) : !warning && <p>{info ? (en ? 'No new messages to include.' : '没有需要补充的消息。') :
            (en ? 'No handoff details were saved.' : '该次切换未保存交接详情。')}</p>}
        </div>
      )}
    </details>
  );
}
