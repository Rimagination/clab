export type FeishuAccessState = 'missing' | 'setup' | 'login' | 'ready' | 'failed';
export type FeishuAuthIssue = 'missing' | 'setup' | 'busy' | 'browser' | 'timeout' | 'denied' | 'network' | 'failed';
export type FeishuSetupIssue = 'missing' | 'busy' | 'profile' | 'invalidCredentials' | 'saveFailed';
export type FeishuCredentials = { appId: string; appSecret: string };
export const feishuAppId = /^cli_[a-zA-Z0-9]{1,100}$/;
export type FeishuDocumentQuery = { query: string; pageToken?: string };
export type FeishuDocumentItem = { url: string; title: string; updatedAt?: string };
export type FeishuDocumentPage = { items: FeishuDocumentItem[]; next?: string };
export type FeishuListIssue = 'searchPermission' | 'searchUnavailable' | 'searchFailed' | 'searchTimeout' | 'network' | 'missing';
export const feishuQueryLimit = 30;

/** Only canonical document URLs. Never persist parameters from share links. */
export function feishuDocument(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !/^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)$/i.test(url.hostname)) return;
    const match = /^\/(docx|wiki)\/([A-Za-z0-9]{8,128})\/?$/.exec(url.pathname);
    if (match) return { url: url.origin + '/' + match[1] + '/' + match[2], type: match[1], token: match[2] };
  } catch { /* not a document link */ }
}

/** Match the source registry's path key across domains and share-link variants. */
export function feishuDocumentKey(url: string) {
  const doc = feishuDocument(url);
  return doc && doc.type + '/' + doc.token;
}

// Desktop OneNote IDs are opaque, not filesystem paths or protocol URLs.
export const oneNoteId = /^\{[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\}(?:\{[\da-f-]{1,40}\}){1,4}$/i;

/** The index may append the character range of a long page to its locator. */
export function noteDestination(locator: string): { pageId?: string; url?: string } {
  const [target] = locator.split(' · ', 1);
  if (target?.startsWith('OneNote ')) {
    const id = target.slice(8);
    if (oneNoteId.test(id)) return { pageId: id };
  }
  return target?.startsWith('https://') ? { url: feishuDocument(target)?.url } : {};
}
