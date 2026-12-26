import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { researchSourceUrl, researchText } from './research-evidence.js';

const execute = promisify(execFile);

interface CommonsPage {
  title?: string;
  imageinfo?: { mime?: string; descriptionurl?: string; url?: string; extmetadata?: Record<string, { value?: string }> }[];
}

export interface BookImageSources {
  query: string;
  images: Array<{ title: string; page: string; file: string; license: string; author: string }>;
}

async function catalogue(url: URL, signal: AbortSignal) {
  const userAgent = 'Clab/1.0 (https://clab.work)';
  try {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
      redirect: 'error', headers: { 'User-Agent': userAgent } });
    if (!response.ok) throw new Error('图源目录访问失败（' + response.status + '）。');
    return await response.json();
  } catch (error) {
    if (signal.aborted || error instanceof Error && !['TypeError', 'TimeoutError'].includes(error.name)) throw error;
    // Node fetch may bypass the OS proxy used by the desktop browser.
    let proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.all_proxy || process.env.ALL_PROXY;
    if (!proxy && process.platform === 'win32') {
      const result = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '[Net.WebRequest]::DefaultWebProxy.GetProxy([uri]"https://commons.wikimedia.org").AbsoluteUri'],
        { windowsHide: true, timeout: 4000, signal });
      const target = new URL(result.stdout.trim());
      if (target.hostname !== url.hostname) proxy = target.href;
    }
    if (!proxy) throw error;
    const response = await execute(process.platform === 'win32' ? 'curl.exe' : 'curl',
      ['--disable', '--fail', '--silent', '--show-error', '--max-time', '12', '--max-filesize', '524288',
        '--user-agent', userAgent, url.href],
      { env: { ...process.env, https_proxy: proxy, HTTPS_PROXY: proxy }, maxBuffer: 524288, windowsHide: true, signal });
    return JSON.parse(response.stdout);
  }
}

/** The host queries a fixed public catalogue. The model supplies keywords only. */
export async function searchBookImages(input: Record<string, unknown>, signal: AbortSignal): Promise<BookImageSources> {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query || query.length > 160 || /[\r\n]/.test(query)) throw new Error('缺少可用的图源检索词。');
  const url = new URL('https://commons.wikimedia.org/w/api.php');
  url.search = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', generator: 'search', gsrnamespace: '6',
    gsrsearch: query, gsrlimit: '5', prop: 'imageinfo', iiprop: 'url|mime|extmetadata',
    iiextmetadatafilter: 'LicenseShortName|Artist',
  }).toString();
  const data = await catalogue(url, signal) as { error?: unknown; query?: { pages?: CommonsPage[] } };
  if (data.error) throw new Error('图源目录未能完成此次检索。');
  const metadata = (value?: string) => value?.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 250);
  const images = (data.query?.pages ?? []).flatMap(row => {
    const info = row.imageinfo?.[0];
    const page = researchSourceUrl(info?.descriptionurl);
    const file = researchSourceUrl(info?.url);
    if (!page || !file || !row.title || !info?.mime?.startsWith('image/')) return [];
    return [{ title: row.title.slice(0, 200), page, file, license: metadata(info.extmetadata?.LicenseShortName?.value) || '许可未注明',
      author: metadata(info.extmetadata?.Artist?.value) || '作者未注明' }];
  });
  return { query, images };
}

export function renderBookImages({ query, images }: BookImageSources): string {
  return ['# 图源候选', 'Wikimedia Commons：' + researchText(query), ...(images.length ? images.map(image =>
    `## ${researchText(image.title)}\n\n图源页 <${image.page}>\n\n原图 <${image.file}>\n\n作者：${researchText(image.author)}　页面标注的许可：${researchText(image.license)}`
  ) : ['本次检索没有图源候选。'])].join('\n\n') + '\n';
}
