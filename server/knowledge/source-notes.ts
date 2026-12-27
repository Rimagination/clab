import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Parser } from 'htmlparser2';
import { feishuAppId, feishuDocument, oneNoteId, type FeishuAccessState, type FeishuAuthIssue, type FeishuCredentials, type FeishuSetupIssue } from '../../shared/knowledge-notes.js';
import { feishuQueryLimit, type FeishuDocumentPage, type FeishuDocumentQuery, type FeishuListIssue } from '../../shared/knowledge-notes.js';
import type { SourceRecord } from './source-utils.js';

const run = promisify(execFile);
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');

// Only static scripts run here. IDs travel as data and are checked against
// the list of currently open sections before requesting any page contents.
const script = `
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$one=New-Object -ComObject OneNote.Application
try {
  $raw=''
  $one.GetHierarchy('',3,[ref]$raw)
  $tree=[xml]$raw
  $result=@(foreach ($section in $tree.SelectNodes("//*[local-name()='Section']")) {
    if ($section.isInRecycleBin -eq 'true' -or $section.locked -eq 'true') { continue }
    if (!$env:CLAB_ONENOTE_SECTION) {
      $labels=@($section.name)
      $parent=$section.parentNode
      while($parent -and $parent.LocalName -in 'Notebook','SectionGroup') {
        $labels=@($parent.GetAttribute('name'))+$labels
        $parent=$parent.parentNode
      }
      @{id=$section.ID;name=($labels -join ' / ')}
    } elseif ($section.ID -eq $env:CLAB_ONENOTE_SECTION) {
      $one.GetHierarchy($section.ID,4,[ref]$raw)
      $sub=[xml]$raw
      foreach ($page in $sub.SelectNodes("//*[local-name()='Page']")) {
        if ($page.isInRecycleBin -eq 'true') { continue }
        $body=''
        $one.GetPageContent($page.ID,[ref]$body,0)
        $doc=[xml]$body
        $text=@($doc.SelectNodes("//*[local-name()='T']") | ForEach-Object { $_.InnerText })
        @{id=$page.ID;name=$page.name;html=($text -join '<br>')}
      }
      break
    }
  })
  ConvertTo-Json -Compress -InputObject $result
} finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($one) }
`;

async function oneNote(section = '', signal?: AbortSignal) {
  if (process.platform !== 'win32' || (section && !oneNoteId.test(section))) throw new Error('需要 Windows 版 OneNote');
  try {
    const { stdout } = await run(powershell, ['-NoProfile','-NonInteractive','-STA','-EncodedCommand', Buffer.from(script,'utf16le').toString('base64')], {
      env: { ...process.env, CLAB_ONENOTE_SECTION: section }, windowsHide: true, signal,
      timeout: section ? 120000 : 15000, maxBuffer: 32 * 1024 * 1024,
    });
    const rows: {id: string; name: string; html?: string}[] = JSON.parse(stdout);
    if (!Array.isArray(rows) || rows.some(item => !oneNoteId.test(item.id))) throw new Error();
    return rows;
  } catch { throw new Error('无法读取 OneNote，请确认已打开桌面版笔记本并解锁分区。'); }
}

export async function oneNoteSections() {
  return (await oneNote()).map(({ id, name }) => ({ id, name }));
}

export async function openOneNotePage(id: string) {
  if (!oneNoteId.test(id) || process.platform !== 'win32') return false;
  const navigate = `$ErrorActionPreference='Stop'
$one=New-Object -ComObject OneNote.Application
try { $one.NavigateTo($env:CLAB_ONENOTE_PAGE,'',$false) }
finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($one) }`;
  try {
    await run(powershell, ['-NoProfile','-NonInteractive','-STA','-Command', navigate], {
      env:{ ...process.env, CLAB_ONENOTE_PAGE:id }, windowsHide:true, timeout:15000,
    });
    return true;
  } catch { return false; }
}

export function oneNotePage(page: {id: string; name: string; html?: string}): SourceRecord {
  let text = '';
  const parser = new Parser({
    ontext(value) { text += value; },
    onopentag(name) { if (name === 'br') text += '\n'; },
  });
  parser.end(page.html ?? '');
  return { id: page.id, title: page.name || 'OneNote', text, locator: 'OneNote ' + page.id };
}

export async function* readOneNote(section: string, signal?: AbortSignal) {
  const pages = await oneNote(section, signal);
  if (!pages.length || !pages.some(page => page.html?.trim())) throw new Error('未读到 OneNote 页面，请检查分区是否可用。');
  let count = 0;
  for (const page of pages) {
    const record = oneNotePage(page);
    if (!record.text.trim()) continue;
    count++;
    yield record;
  }
  if (!count) throw new Error('该分区没有可读取的页面文字。');
}

function larkCli() {
  const exe = process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli';
  const roots = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir) && path.resolve(dir) !== process.cwd());
  if (process.platform === 'win32' && process.env.APPDATA) roots.unshift(path.join(process.env.APPDATA,'npm/node_modules/@larksuite/cli/bin'));
  return roots.map(dir => path.join(dir, exe)).find(file => existsSync(file));
}

async function feishuInstalled() {
  if (process.platform !== 'win32') return false;
  const command = `$cmd=(Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Classes\\feishu\\shell\\open\\command').'(default)'
if ($cmd -match '^"([^"]+Feishu.exe)"') { Test-Path -LiteralPath $matches[1] }`;
  try {
    const { stdout } = await run(powershell, ['-NoProfile','-NonInteractive','-Command', command], { windowsHide:true, timeout:4000 });
    return stdout.trim() === 'True';
  } catch { return false; }
}

export function feishuAccessState(status: { identities?: { user?: { available?: boolean }; bot?: { status?: string } } }): FeishuAccessState {
  if (status.identities?.user?.available) return 'ready';
  if (status.identities?.bot?.status === 'not_configured') return 'setup';
  return status.identities?.user ? 'login' : 'failed';
}

// CLI output may contain temporary credentials and account information. Only
// return a fixed error code to the renderer, never the original exception.
export function feishuAuthIssue(error: unknown): FeishuAuthIssue {
  const failure = error as { killed?: boolean; stderr?: string; stdout?: string; code?: string };
  if (failure?.code === 'ENOENT') return 'missing';
  if (failure?.killed) return 'timeout';
  const output = failure?.stderr || failure?.stdout || '';
  if (/client[_ -]?secret|app[_ -]?secret|invalid_client|config init|app not configured|no app configured|应用密钥|未配置应用/i.test(output)) return 'setup';
  if (/access_denied|authorization_declined|拒绝授权/i.test(output)) return 'denied';
  if (/expired_token|timed? ?out|deadline exceeded|已过期/i.test(output)) return 'timeout';
  if (/network|connection refused|no such host|dial tcp|网络连接/i.test(output)) return 'network';
  return 'failed';
}

export async function feishuStatus(): Promise<{ desktop: boolean; state: FeishuAccessState }> {
  const desktop = await feishuInstalled();
  const cli = larkCli();
  if (!cli) return { desktop, state: 'missing' };
  let state: FeishuAccessState;
  try {
    const { stdout } = await run(cli, ['auth','status','--json'], { windowsHide:true, timeout:6000 });
    const status = JSON.parse(stdout);
    state = feishuAccessState(status.data ?? status);
  } catch (error) {
    const issue = feishuAuthIssue(error);
    state = issue === 'setup' || issue === 'missing' ? issue : 'failed';
  }
  // First launch can fail before auth status has an identity to describe.
  if (state === 'failed' && (await currentFeishuTarget(cli))?.appId === '') state = 'setup';
  return { desktop, state };
}

// Fail closed if the CLI cannot identify the current profile. An unnamed
// config init can replace the entire profile list.
export function feishuSetupTarget(profiles: unknown) {
  if (!Array.isArray(profiles)) return;
  if (!profiles.length) return { appId: '', name: '', brand: 'feishu' };
  const current = profiles.filter(p => p?.effective);
  if (current.length !== 1) return;
  const [p] = current;
  if (!p.active || p.effectiveSource !== 'config' || p.error ||
      typeof p.name !== 'string' || !p.name.trim() || typeof p.appId !== 'string' || !feishuAppId.test(p.appId) ||
      !['feishu', 'lark'].includes(p.brand) || profiles.some(other => other !== p && (other?.name === p.name || other?.appId === p.appId))) return;
  return { appId: p.appId as string, name: p.name as string, brand: p.brand as string };
}

async function currentFeishuTarget(cli: string) {
  try {
    const { stdout } = await run(cli, ['profile', 'list'], { windowsHide: true, timeout: 6000 });
    const profiles = JSON.parse(stdout);
    return feishuSetupTarget(profiles.data ?? profiles);
  } catch { return undefined; }
}

export async function feishuProfile() {
  const cli = larkCli();
  if (!cli) return { error: 'missing' };
  const target = await currentFeishuTarget(cli);
  return target ? { appId: target.appId } : { error: 'profile' };
}

let feishuBusy = false;

export async function configureFeishu(input: unknown): Promise<true | { error: FeishuSetupIssue }> {
  const { appId, appSecret } = (input ?? {}) as Partial<FeishuCredentials>;
  if (typeof appId !== 'string' || !feishuAppId.test(appId) ||
      typeof appSecret !== 'string' || !appSecret || appSecret.length > 512 || /[\s\x00-\x1f]/.test(appSecret)) {
    return { error: 'invalidCredentials' };
  }
  const cli = larkCli();
  if (!cli) return { error: 'missing' };
  if (feishuBusy) return { error: 'busy' };
  feishuBusy = true;
  try {
    // Recheck at submission in case the selected CLI profile has changed.
    const target = await currentFeishuTarget(cli);
    if (!target || (target.appId && target.appId !== appId)) return { error: 'profile' };
    const args = ['config', 'init', '--name', target.name || appId, '--brand', target.brand, '--app-id', appId, '--app-secret-stdin'];
    const save = run(cli, args, { windowsHide: true, timeout: 15000 });
    // Never put the secret in arguments, an environment variable, or a file.
    // A CLI that exits early can close the pipe before the write completes.
    let writeFailed = false;
    save.child.stdin!.on('error', () => { writeFailed = true; }).end(appSecret + '\n');
    await save;
    return writeFailed ? { error: 'saveFailed' } : true;
  } catch { return { error: 'saveFailed' }; }
  finally { feishuBusy = false; }
}

// Explicit desktop action only. CLI owns its credentials. Neither the
// renderer nor the knowledge binding receives the temporary device code.
export async function authorizeFeishu(open: (url: string) => Promise<void>, includeSearch = false): Promise<true | { error: FeishuAuthIssue }> {
  const cli = larkCli();
  if (!cli) return { error: 'missing' };
  if (feishuBusy) return { error: 'busy' };
  feishuBusy = true;
  try {
    const scopes = 'docx:document:readonly wiki:node:read' + (includeSearch ? ' search:docs:read' : '');
    const { stdout } = await run(cli, ['auth','login','--scope',scopes,'--no-wait','--json'],
      { windowsHide:true, timeout:20000 });
    const auth = JSON.parse(stdout);
    const { verification_url, device_code } = auth.data ?? auth;
    const url = new URL(verification_url);
    if (!feishuHost(url) || typeof device_code !== 'string' || !device_code) return { error: 'failed' };
    try { await open(url.href); } catch { return { error: 'browser' }; }
    await run(cli, ['auth','login','--device-code', device_code,'--json'], { windowsHide:true, timeout:180000 });
    return (await feishuStatus()).state === 'ready' ? true : { error: 'failed' };
  } catch (error) { return { error: feishuAuthIssue(error) }; }
  finally { feishuBusy = false; }
}

// Restrict the IPC response to bindable documents. Never forward search
// snippets, user identifiers, or the raw CLI response to the settings page.
export function feishuDocumentPage(data: unknown): FeishuDocumentPage {
  const page = data as { results?: unknown; has_more?: boolean; page_token?: string };
  if (!Array.isArray(page?.results)) throw new Error('Invalid search response');
  const items: FeishuDocumentPage['items'] = [];
  const seen = new Set<string>();
  for (const row of page.results) {
    const meta = row?.result_meta;
    if (typeof meta?.url !== 'string' || String(meta.doc_types).toUpperCase() !== 'DOCX') continue;
    const doc = feishuDocument(meta.url);
    if (!doc || seen.has(doc.type + '/' + doc.token)) continue;
    seen.add(doc.type + '/' + doc.token);
    const title = typeof row.title_highlighted === 'string' ? row.title_highlighted.replace(/<\/?h>/gi, '').trim() : '';
    const updated = Number(meta.update_time);
    items.push({ url: doc.url, title: title.slice(0, 512),
      updatedAt: updated > 0 && updated < 1e11 ? new Date(updated * 1000).toISOString() : undefined });
  }
  const next = page.has_more && typeof page.page_token === 'string' ? page.page_token : undefined;
  return { items, next };
}

export async function listFeishuDocuments(input: unknown): Promise<FeishuDocumentPage | { error: FeishuListIssue }> {
  const { query, pageToken } = (input ?? {}) as Partial<FeishuDocumentQuery>;
  if (typeof query !== 'string' || Array.from(query).length > feishuQueryLimit || /[\x00-\x1f]/.test(query) ||
      (pageToken !== undefined && (typeof pageToken !== 'string' || pageToken.length > 8192 || /[\x00-\x1f]/.test(pageToken)))) {
    return { error: 'searchFailed' };
  }
  const cli = larkCli();
  if (!cli) return { error: 'missing' };
  const args = ['drive', '+search', '--as', 'user', '--doc-types', 'docx', '--only-title', '--sort', 'open_time', '--page-size', '20', '--json'];
  if (query) args.push('--query=' + query);
  if (pageToken) args.push('--page-token=' + pageToken);
  try {
    const { stdout } = await run(cli, args, { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
    const res = JSON.parse(stdout);
    if (res.ok === false) throw { stdout };
    return feishuDocumentPage(res.data);
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    const output = [stdout, stderr].join(' ');
    if (/missing_scope|search:docs:read|99991672|user_access_token|user_not_logged_in/i.test(output)) return { error: 'searchPermission' };
    if (/unknown command|unknown flag/i.test(output)) return { error: 'searchUnavailable' };
    const issue = feishuAuthIssue(error);
    if (issue === 'network' || issue === 'missing') return { error: issue };
    return { error: issue === 'timeout' ? 'searchTimeout' : 'searchFailed' };
  }
}

function feishuHost(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)$/i.test(url.hostname);
}

async function getFeishu(pathname: string, signal?: AbortSignal, params?: Record<string, string>) {
  const cli = larkCli();
  if (!cli) throw new Error('请先安装飞书官方 CLI 并完成用户授权。');
  try {
    const args = ['api','GET', '/open-apis/' + pathname, '--as','user','--format','json'];
    if (params) args.push('--params', JSON.stringify(params));
    const { stdout } = await run(cli, args, {
      windowsHide:true, timeout:30000, maxBuffer:12*1024*1024, signal,
    });
    const response = JSON.parse(stdout);
    const payload = response.data?.code === 0 ? response.data.data : response.data;
    if (response.ok === false || response.code || !payload) throw new Error();
    return payload;
  } catch { throw new Error('飞书未返回文档。请检查用户只读授权、原文访问权限和网络。'); }
}

export async function readFeishu(url: string, signal?: AbortSignal, get = getFeishu): Promise<SourceRecord> {
  const doc = feishuDocument(url);
  if (!doc) throw new Error('需要飞书新版文档或知识库页面链接。');
  let token = doc.token;
  if (doc.type === 'wiki') {
    const { node } = await get('wiki/v2/spaces/get_node', signal, { token });
    if (node?.obj_type !== 'docx' || !/^[a-zA-Z0-9]{8,128}$/.test(node.obj_token)) throw new Error('请选择知识库中的新版文档页面。');
    token = node.obj_token;
  }
  const resource = 'docx/v1/documents/' + token;
  const { document } = await get(resource, signal);
  const { content } = await get(resource + '/raw_content', signal);
  if (typeof content !== 'string' || !content.trim()) throw new Error('飞书文档中没有可读取的正文。');
  return { id: token, title: document?.title || '飞书云文档', text: content, locator: doc.url };
}
