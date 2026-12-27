import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { AnswerLinkItem } from '../answer/renderPlan';
import { chatFileUrl } from '../../shared/chat-files';

type Mention = { messageId: string; item: AnswerLinkItem };
const pending = new Map<string, Promise<boolean>>();

function locate(url: string) {
  const current = pending.get(url);
  if (current) return current;
  const request = api.get(url, { signal: AbortSignal.timeout(8000) })
    .then(async r => r.ok && typeof (await r.json()).path === 'string')
    .catch(() => false)
    .finally(() => pending.delete(url));
  pending.set(url, request);
  return request;
}

// A filename in prose may only describe a dependency. Keep it as text unless
// the saved reply and its authorized directory actually resolve that name.
function mentionUrls(mentions: Mention[]) {
  const urls = new Map<string, string>();
  for (const { messageId, item } of mentions) {
    if (!item.localFile || item.linkedFile || item.localFile.includes('/')) continue;
    const source = item.url;
    const url = chatFileUrl(messageId, source);
    if (url) urls.set(messageId + '\n' + source, url + '&locate=1');
  }
  return urls;
}

export function useFileMentions(mentions: Mention[]) {
  const urls = useMemo(() => mentionUrls(mentions), [mentions]);
  const query = [...urls.values()].join('\n');
  const [found, setFound] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    const queue = query.split('\n');
    const verified = new Set<string>();
    async function worker() {
      while (!cancelled && queue.length) {
        const url = queue.shift()!;
        if (await locate(url)) verified.add(url);
      }
    }
    void Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker))
      .then(() => { if (!cancelled) setFound(verified); });
    return () => { cancelled = true; };
  }, [query]);
  return useCallback((messageId: string, source: string) => {
    const url = urls.get(messageId + '\n' + source);
    return !url || found.has(url);
  }, [urls, found]);
}
