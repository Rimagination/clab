import { redactOrFail } from '../../shared/redact';
import type { BrowserNavState } from '../browserPanel';

export const workspaceQuoteLimit = 8000;

/** These excerpts are plain draft text. Keep every source line quoted, including
 * lines that happen to look like instructions, commands or attachment footers. */
export function workspaceQuote(label: string, source: string, en: boolean, location?: string) {
  const raw = source.slice(0, workspaceQuoteLimit + 1).replace(/\r\n?|\u2028|\u2029/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '');
  // Don't copy a partial private key if the selection cuts across the block.
  if (/-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/i.test(raw)) return;
  const filtered = raw
    .replace(/((?:^|\s)(?:cookie|set-cookie|authorization|proxy-authorization)\s*:)[^\n]*/gi, '$1')
    .replace(/((?:^|\s)--(?:access-token|token|api-key|password|secret)(?:[ \t]+|=))(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi, '$1')
    .replace(/(["'](?:api[_-]?key|(?:refresh|access)?[_-]?token|password|secret|authorization|cookie)["'][ \t]*:[ \t]*)[^\n]*/gi, '$1')
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1');
  try {
    const { text, redactedCount } = redactOrFail(filtered);
    if (!text.trim()) return;
    const origin = location && redactOrFail(location.replace(/[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/g, ' ')).text;
    const clipped = source.length > workspaceQuoteLimit;
    const flags = [
      redactedCount || filtered !== raw ? (en ? 'sensitive fields removed' : '已隐去敏感字段') : '',
      clipped ? (en ? 'first 8,000 characters' : '前 8000 字符') : '',
    ].filter(Boolean);
    const body = text.slice(0, workspaceQuoteLimit).replace(/[\uD800-\uDBFF]$/, '');
    return label + (flags.length ? ' (' + flags.join(en ? ', ' : '，') + ')' : '') +
      (origin ? '\n> ' + origin : '') + '\n' + body.split('\n').map(line => '> ' + line).join('\n');
  } catch { return; }
}

export function pageQuote(nav: BrowserNavState, now: BrowserNavState | null, session: string, en: boolean) {
  if (!session || !nav.activeTab || nav.workspaceId !== session || now?.workspaceId !== session ||
      nav.activeTab !== now.activeTab || nav.url !== now.url || nav.title !== now.title ||
      nav.loading || now.loading || now.localFile || nav.localFile) return;
  let url: URL;
  try { url = new URL(now.url); } catch { return; }
  if (!['https:', 'http:'].includes(url.protocol)) return;
  const title = now.title.replace(/\s+/g, ' ').trim().slice(0, 250);
  const address = url.origin + url.pathname;
  return workspaceQuote(en ? 'Web page for reference only' : '网页引用，仅供参考',
    [title, address].filter(Boolean).join('\n'), en);
}

// Search only when the user asks. Include adjacent stack frames, never the next prompt.
export function lastTerminalError(lines: string[]) {
  const marker = /^(?:\s*(?:\[(?:error|fatal)\]|(?:[a-z_$][\w.$]*)?(?:error|exception)(?:\s+[A-Z]+\d+)?\s*[:：!]|fatal:|panic:|npm (?:err!|error\b)|错误[：:]|失败[：:])|.+\(\d+,\d+\): error TS\d+:|.+:\d+(?::\d+)?: (?:fatal )?error:)/i;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!marker.test(lines[i])) continue;
    let start = i;
    let end = i;
    while (start > 0 && i - start < 10 && /^(?:\s+(?:at |File "|Caused by:)|Traceback \(most recent call last\):|npm (?:err!|error) )/i.test(lines[start - 1]))
      start--;
    while (end + 1 < lines.length && end - start < 12 &&
      /^\s+(?:at |File "|Caused by:|\^|[0-9]+\s*\|)/.test(lines[end + 1])) end++;
    return { start, end };
  }
}
