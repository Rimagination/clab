import { useEffect, useRef, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { answerFileReferences, chatProseLines, localFileReferences } from '../../shared/chat-media';
import { chatFilePath, chatFileUrl } from '../../shared/chat-files';
import { textOfBlocks } from '../../shared/blocks';
import { api } from '../api';
import type { ChatFileLocation } from '../answer/media';
import { resourceInfo } from '../answer/resources';
import { useOverflowY } from '../hooks/useOverflowY';
import { useTranslation } from '../i18n';
import type { Message } from '../types';
import { ChatFileCard } from './ChatFileCard';
import { CompactButton } from './CompactButton';
import { FeatureDialog } from './FeatureDialog';

type Mention = { id: string; time: Date; source: string; file: string; label: string; line?: number };
type Located = { item: Mention; location: ChatFileLocation };
type Props = {
  sessionId: string; messages: readonly Message[]; writable: boolean;
  onLocate(id: string): void; onClose(): void;
};

// Keep the original citation, including its message id. A string match is
// only a candidate. The file route decides whether it can actually be used.
function mentions(messages: readonly Message[]) {
  const items: Mention[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant' || message.note || message.isStreaming) continue;
    const seen = new Set<string>();
    const add = (source: string, label: string, line?: number) => {
      const file = chatFilePath(source);
      if (!file || seen.has(file)) return;
      seen.add(file);
      items.push({ id: message.id, time: message.timestamp, source, file, label, line });
    };
    const text = message.blocks?.length ? textOfBlocks(message.blocks) : message.content;
    for (const line of chatProseLines(text)) {
      if (!line.includes('.')) continue;
      for (const ref of answerFileReferences(line, chatFilePath)) add(ref.source, ref.alt, ref.line);
      if (line.includes('![')) {
        for (const ref of localFileReferences(line, chatFilePath)) if (ref.embed) add(ref.source, ref.alt);
      }
    }
    for (const block of message.blocks ?? []) {
      if (block.type === 'artifact' && block.uri) add(block.uri, block.uri);
    }
  }
  return items;
}

async function resolveMention(item: Mention, sessionId: string, signal: AbortSignal): Promise<Located | undefined> {
  const url = chatFileUrl(item.id, item.source);
  if (!url) return;
  const response = await api.get(url + '&locate=1', { signal, cache: 'no-store' });
  if (!response.ok) {
    if (response.status >= 500) throw Error();
    return;
  }
  const location: ChatFileLocation = await response.json();
  if (location.sessionId === sessionId && location.path) return { item, location };
}

const pageSize = 32;
function FileResults({ sessionId, messages, writable, onLocate, onClose }: Props) {
  const { locale } = useTranslation();
  const en = locale === 'en';
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  const [query, setQuery] = useState('');
  const [candidates] = useState(() => mentions(messages));
  const [rows, setRows] = useState<Located[]>([]);
  const [offset, setOffset] = useState(0);
  const [pending, setPending] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const page = candidates.slice(offset, offset + pageSize);
    const load = async () => {
      const valid: Located[] = [];
      // Limit I/O even for a transcript containing thousands of links.
      for (let i = 0; i < page.length && !signal.aborted; i += 4) {
        const chunk = await Promise.all(page.slice(i, i + 4).map(item => resolveMention(item, sessionId, signal)));
        for (const row of chunk) if (row) valid.push(row);
      }
      if (!signal.aborted) setRows(old => [...old, ...valid]);
    };
    setFailed(false);
    setPending(true);
    void load().catch(() => { if (!signal.aborted) setFailed(true); })
      .finally(() => { if (!signal.aborted) setPending(false); });
    return () => controller.abort();
  }, [candidates, sessionId, offset, attempt]);

  const byPath = new Map<string, Located[]>();
  for (const row of rows) {
    const key = row.location.path;
    const group = byPath.get(key);
    if (!group) byPath.set(key, [row]);
    else if (!group.some(other => other.item.id === row.item.id)) group.push(row);
  }
  const needle = query.toLowerCase().trim();
  const files = [...byPath.values()].filter(group => !needle || group.some(({ item, location }) =>
    [item.label, location.relative ?? location.path].join(' ').toLowerCase().includes(needle)));
  const more = offset + pageSize < candidates.length;
  const origin = (row: Located) => {
    const date = new Date(row.item.time);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(en ? 'en' : 'zh-CN',
      { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  return <>
    <div className="flex items-center gap-3 px-5 py-3">
      <label className="tc-input flex h-8 min-w-0 flex-1 items-center gap-2 px-2">
        <Search size={14} className="shrink-0 text-secondary" aria-hidden="true" />
        <input type="search" ref={input} aria-label={en ? 'Search chat files' : '搜索会话文件'}
          placeholder={en ? 'File name, path or link title' : '搜索文件名、路径或链接标题'}
          className="min-w-0 flex-1 bg-transparent outline-none" value={query} onChange={e => setQuery(e.target.value)} />
      </label>
      <span className="shrink-0 text-caption text-secondary" role="status">{files.length} {en ? 'files' : '个文件'}</span>
    </div>
    <div ref={ref} data-fade={overflowing ? '1' : undefined} className="tc-scroll-fade min-h-0 flex-1 overflow-y-auto px-5 pb-4 text-body">
      {files.map(group => {
        const { item, location } = group[0];
        const resource = resourceInfo({ url: item.source, label: item.label, localFile: item.file, host: '', lineNumber: item.line });
        return <div className="grid min-w-0 grid-cols-1 gap-1 pb-3" key={location.path} data-chat-file-row>
          <ChatFileCard item={resource} messageId={item.id} shelf={{ path: location.path, close: onClose, writable }} />
          <div className="flex min-w-0 items-center justify-between gap-2 text-caption text-secondary">
            <span className="truncate select-text" title={location.path}>{location.relative ?? location.path}</span>
            <CompactButton variant="text" onClick={() => onLocate(item.id)}>{en ? 'View reply' : '定位回复'}</CompactButton>
          </div>
          {group.length > 1 && <details className="text-caption text-secondary">
            <summary className="cursor-pointer py-1">{en ? `Mentioned in ${group.length} replies` : `共 ${group.length} 条回复引用`}</summary>
            {group.map((row, index) => <div key={row.item.id}>
              <CompactButton variant="text" onClick={() => onLocate(row.item.id)}>
                {index === 0 ? en ? 'Latest' : '最近一次' : en ? 'Earlier' : '更早'} {origin(row)}
              </CompactButton>
            </div>)}
          </details>}
        </div>;
      })}
      {!files.length && !pending && !failed && <p className="py-6 text-center text-secondary">
        {needle ? en ? 'No matches in loaded files' : '已加载的文件中没有匹配项'
          : en ? 'No accessible files in these replies' : '这些回复中没有可访问的文件'}</p>}
      {pending && <p className="py-3 text-center text-secondary">{en ? 'Checking files…' : '正在核对文件…'}</p>}
      {failed && <div role="alert">{en ? 'Could not check files.' : '暂时无法核对文件。'}
        <CompactButton variant="text" onClick={() => setAttempt(n => n + 1)}>{en ? 'Retry' : '重试'}</CompactButton></div>}
      {!failed && !pending && more && <div className="text-center">
        <CompactButton variant="outline" onClick={() => setOffset(n => n + pageSize)}>{en ? 'Load earlier files' : '加载更早的文件'}</CompactButton>
      </div>}
    </div>
  </>;
}

export function ConversationFiles(props: Props) {
  const en = useTranslation().locale === 'en';
  const [revision, refresh] = useState(0);
  const label = en ? 'Refresh files' : '刷新文件';
  return <FeatureDialog title={en ? 'Chat files' : '会话文件'} anchor="data-conversation-files"
    subtitle={en ? 'Open the current version of files referenced in replies' : '按回复整理，打开的是文件当前内容'}
    width={620} height={580} onClose={props.onClose}
    actions={<button type="button" className="tc-icon-btn size-8" title={label} aria-label={label} onClick={() => refresh(n => n + 1)}>
      <RefreshCw size={16} aria-hidden="true" /></button>}>
    <FileResults key={revision} {...props} />
  </FeatureDialog>;
}
