import { type ReactNode, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { useMarkdownRef } from '../hooks/useMarkdownRef';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  File as FileIcon,
  Folder,
  FolderOpen,
  GitCompareArrows,
  Globe,
  LayoutGrid,
  PanelRightClose,
  Plus,
  Maximize2,
  Minus,
  Minimize2,
  RefreshCw,
  Square,
  X,
} from 'lucide-react';
import { DetailEmptyState } from './DetailEmptyState';
import { PanelHeader } from './PanelHeader';
import { WorkspaceBrowser } from './WorkspaceBrowser';
import { FileSelectionQuote } from './FileSelectionQuote';
import { keepWorkspaceOpen } from '../sessionOrganizer';
import { closeBrowserPage, hasBrowserView, openPreviewLink, reload, selectBrowserWorkspace } from '../browserPanel';
import { useAttachmentMenu } from './AttachmentMenu';
import { ChatImageGallery } from './ChatImageGallery';
import { ProjectWorkspaceEditor, hasWorkspaceDraft } from './ProjectWorkspaceEditor';
import { WorktreeReview } from './WorktreeReview';
import { openAnswerLink, takePendingWorkspaceRequest, WORKSPACE_OPEN_URL_EVENT } from '../answer/linkRouter';
import { WorkspaceResizer } from './WorkspaceResizer';
import { WorkspaceGit } from './WorkspaceGit';
import { api } from '../api';
import { useTranslation } from '../i18n';
import type { OfficePreview } from '../../shared/office-preview';

/**
 * A77：右侧工作区面板。三个标签：文件（P1）/ 浏览器（P2）/ 终端（P4）。
 *
 * ## 终端为什么现在摆得出来，而 P1 那时摆不出来
 *
 * P1 那会儿浏览器和终端都还没做，先摆两个点不动的标签就是把「假控件」
 * 写进界面 —— 本项目反复在防这件事（见 `permissions.ts` 的 limitation 口径）。
 * 现在三个都是真能用的：文件树能看、浏览器能加载、终端能敲命令。
 * 终端那一版**没有 PTY**（vim / top 不可用），这件事在 `WorkspaceTerminal`
 * 里常驻说明，不靠用户自己踩出来。
 *
 * ## 为什么是只读
 *
 * 面板回答的是「我在哪个项目里、它长什么样」。写操作有两条更合适的路：
 * Agent 自己的工具、以及用户的外部编辑器。在这里再做一套编辑/保存/冲突
 * 处理，成本远超收益，而且会和 Agent 的改动互相踩。
 *
 * ## 为什么点文件是「用系统程序打开」
 *
 * 内嵌编辑器要 monaco + 语言服务 + 保存链路，是一整个项目。
 * 而「在 VS Code 里打开这个文件」本来就是用户想要的动作，一步到位。
 * 浏览器开发态没有这层桥，退化成复制路径 —— 说清楚，不假装成功。
 *
 * ## A86 修正：单击改成**面板内只读预览**，双击才用系统程序打开
 *
 * 上面那条（A77 的取舍）在真实使用里被否掉了：面板叫「工作区」，点一个 md
 * 却跳出应用，观感就是假的。所以现在的分工是 ——
 *
 *   · **单击 = 在面板里看**（`/api/fs/read`，只读、1 MB 上限、图片直出）；
 *   · **双击 / 预览页右上角按钮 = 用系统程序打开**（原来的 `openPath`）。
 *
 * 普通会话沿用只读预览。项目任务的文本编辑通过独立的版本化保存接口。
 *
 * ## A172：html 在面板内做**沙箱预览**
 *
 * html 用 `<iframe sandbox>`（**不给** `allow-scripts` / `allow-same-origin`）
 * + `srcDoc` 渲染，srcDoc 里再注入 `default-src 'none'` 的 CSP、剥掉
 * `meta refresh`、加 `<base target="_blank">`。目标只有三条：
 * **只看不改、不联网、不执行脚本**。默认走预览，可切「源码」；切换偏好落到
 * localStorage（与标签页偏好同一套 key）。
 */

interface ClabBridge {
  openPath?(path: string): Promise<string>;
  revealInFolder?(path: string): void;
}

interface FsEntry {
  name: string;
  path: string;
  abs: string;
  type: 'dir' | 'file';
  size?: number;
  mtime?: string;
}

interface FsListResult {
  root: string;
  path: string;
  entries: FsEntry[];
  truncated: boolean;
}

/** A86：`/api/fs/read` 的返回。kind 决定用哪种渲染，前端不猜扩展名。 */
type FsReadKind = 'text' | 'image' | 'office' | 'binary' | 'too-large';

interface FsReadResult {
  path: string;
  abs: string;
  size: number;
  kind: FsReadKind;
  content?: string;
  lines?: number;
  mime?: string;
  office?: OfficePreview;
  /** kind === 'image' 时由后端给出，指向 `/api/fs/raw` */
  url?: string;
}

interface PreviewState {
  entry: FsEntry;
  data: FsReadResult | null;
  loading: boolean;
  error: string | null;
  revision: number;
}

/**
 * 预览最多渲染多少行。
 *
 * 1 MB 的源码能有几万行，一次全铺进 DOM 会让面板滚都滚不动（而这里没有
 * 虚拟列表）。超出部分不静默丢弃 —— 底部如实写「只渲染前 N 行」。
 */
export const MAX_PREVIEW_LINES = 2000;

/**
 * 超过这个字节数的 markdown **退回纯文本**（A87）。
 *
 * cherry-markdown 是完整解析器，几百 KB 的 md 会把面板卡住几秒 —— 而「看一眼
 * README」不需要那种量级。退回去时如实说明，不是静默降级。
 */
export const MAX_MARKDOWN_BYTES = 256 * 1024;

/**
 * A172：html 沙箱预览的大小上限，与 `server/fs.ts` 的 `MAX_TEXT_BYTES` 同值。
 *
 * 前端不能 import 服务端模块（会把 Node 代码拖进浏览器 bundle），所以这里
 * 复制一份口径。服务端超过 1 MB 会直接返回 `too-large`（连源码都不给），
 * 两边必须保持一致 —— 改 `server/fs.ts` 的这个值时这里要同步。
 */
export const MAX_HTML_PREVIEW_BYTES = 1024 * 1024;

/** html 预览偏好（预览 / 源码）。与标签页偏好同一套 `clab.workspace-*` 命名。 */
const HTML_VIEW_KEY = 'clab.workspace-html-view';

/** 只有这两种扩展名走富文本渲染；`.mdx` 不认（里面可能有 JSX，渲染不了）。 */
function isMarkdownFile(name: string): boolean {
  return /\.(md|markdown)$/i.test(name);
}

/** html 沙箱预览只认 `.html` / `.htm`。 */
function isHtmlFile(name: string): boolean {
  return /\.(html|htm)$/i.test(name);
}

/**
 * A172：注入到 srcDoc 里的严格 CSP。
 *
 * - `default-src 'none'`：脚本、图片、字体、媒体、frame、XHR/fetch/WebSocket
 *   全部落到默认拒绝，文件里任何一个外链都发不出去 —— **零网络请求**；
 * - `style-src 'unsafe-inline'`：只留内联样式（否则页面会裸奔，连居中都没有）；
 * - `form-action 'none'`：表单提交也拒；
 * - `base-uri 'none'`：防止文件里写 `<base href="https://evil">` 把相对 URL 改写。
 */
const HTML_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

/**
 * A172：把任意 html 改造成可安全塞进 `srcDoc` 的文档。
 *
 * 三件事：
 *   1. **剥掉 `<meta http-equiv="refresh">`** —— CSP 管不住「文档自己导航自己」，
 *      meta refresh 能把 iframe 跳到外网，是绕过 `default-src 'none'` 的唯一口子；
 *   2. 注入 CSP（越早越好：紧跟 `<head>` 之后，或补一个 `<head>`）；
 *   3. 加 `<base target="_blank">` —— 原文件里的链接只能在「新窗口」打开，而
 *      沙箱没给 `allow-popups`，等于点了没反应，不会把面板整个接管。
 */
export function buildSafeHtmlDocument(raw: string): string {
  const headInject =
    `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">` +
    '<base target="_blank">';
  const withoutRefresh = raw.replace(
    /<meta\s+http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh)[^>]*>/gi,
    ''
  );
  const head = /<head(\s[^>]*)?>/i;
  if (head.test(withoutRefresh)) return withoutRefresh.replace(head, m => `${m}${headInject}`);
  const html = /<html(\s[^>]*)?>/i;
  if (html.test(withoutRefresh)) return withoutRefresh.replace(html, m => `${m}<head>${headInject}</head>`);
  return `<head>${headInject}</head>${withoutRefresh}`;
}

/**
 * A87：md 预览复用聊天那套 `ChatMarkdown`（cherry-markdown）。
 *
 * ## 为什么要 lazy
 *
 * `WorkspacePanel` 挂在 `App` 上（不是 ChatPage 的路由内），静态 import
 * `@tdesign-react/chat` 会把 cherry-markdown 一起拖进**入口 chunk** ——
 * 实测 index 从 892 KB 涨到 4.15 MB，等于每次冷启动都要多解析 3.2 MB
 * 只为了「可能有人会点开一个 md」。改成动态 import 后，这段只在真的
 * 预览 md 时才下载。
 *
 * 命名导出要包一层 `.then`：`React.lazy` 只认 `default`。
 */
const ChatMarkdown = lazy(() =>
  import('@tdesign-react/chat').then(m => ({ default: m.ChatMarkdown }))
);

const LOADING_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function resolveMarkdownImage(file: string, source: string): string | null {
  let value: string;
  try { value = decodeURIComponent(source.split(/[?#]/, 1)[0]).replace(/\\/g, '/'); }
  catch { return null; }
  if (!value || /^(?:\/|[a-z][a-z\d+.-]*:)/i.test(value) || /[\u0000-\u001f]/.test(value)) return null;

  const segments = file.replace(/\\/g, '/').split('/').slice(0, -1);
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!segments.length) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.join('/') || null;
}

function WorkspaceMarkdown({ sessionId, path, content }: { sessionId: string; path: string; content: string }) {
  const key = `${sessionId}:${path}`;
  const markdownRef = useMarkdownRef(key);
  const images = useMemo(() => ({ urls: new Map<string, string | null>(), controller: null as AbortController | null }), [sessionId, path]);
  const options = useMemo(() => ({
    callback: {
      urlProcessor(source: string, kind: string) {
        const local = kind === 'image' && resolveMarkdownImage(path, source);
        if (!local) return source;
        const placeholder = `${LOADING_IMAGE}#${encodeURIComponent(local)}`;
        if (images.urls.has(local)) return images.urls.get(local) ?? placeholder;

        images.urls.set(local, null);
        const controller = images.controller ??= new AbortController();
        const url = `/api/fs/raw?${new URLSearchParams({ sessionId, path: local })}`;
        const showImage = (imageUrl: string) => {
          images.urls.set(local, imageUrl);
          // Cherry's async callback rebuilds from the editor buffer. In preview-only mode
          // that buffer is empty, so update the corresponding rendered image in place.
          markdownRef.current?.shadowRoot?.querySelectorAll('img').forEach(image => {
            if (image.getAttribute('src') === placeholder) image.src = imageUrl;
          });
        };
        void api.get(url, { signal: controller.signal }).then(async response => {
          if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('Image unavailable');
          const image = await response.blob();
          if (controller.signal.aborted) return;
          showImage(URL.createObjectURL(image));
        }).catch(() => {
          if (controller.signal.aborted) return;
          showImage(source);
        });
        return placeholder;
      },
    },
  }), [images, markdownRef, path, sessionId]);

  useEffect(() => () => {
    images.controller?.abort();
    images.controller = null;
    for (const url of images.urls.values()) if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
    images.urls.clear();
  }, [images]);

  return <ChatMarkdown ref={markdownRef} key={key} content={content} options={options} />;
}

interface WorkspacePanelProps {
  browserOnly?: boolean;
  startPage?: ReactNode;
  canvasPicker?: boolean;
  onSwitchCanvas?: () => void;
  onHome?: () => void;
  sessionId: string;
  requestedFile?: FsEntry;
  requestGit?: boolean;
  onGitOpened?: () => void;
  onFileOpened?: () => void;
  projectTaskId?: string;
  requestedReview?: { workspaceId?: string; number: number; repository: string };
  onPullRequestFeedback?: (id: string, note: string) => Promise<void>;
  onCreateWorktree?: () => void;
  taskRunning?: boolean;
  /** 会话绑定的工作目录；null / undefined = 未绑定，面板给出指引而不是退回进程目录 */
  cwd?: string | null;
  onClose: () => void;
  focused?: boolean;
  onToggleFocus?: () => void;
  onSendFeedback?: (prompt: string) => void | Promise<unknown>;
  onInsertFeedback?: (prompt: string) => void;
  /**
   * C2：窄窗抽屉模式。
   *
   * 宽屏下它是并排的第三列，宽度由 `--tc-workspace-width` 决定（可拖）；
   * 窄窗下列宽已经不够分，它抬成 360px 浮层盖在聊天列上，不参与列宽分配，
   * 也不提供宽度手柄（拖窄了只会让正文更挤）。
   */
  drawer?: boolean;
}

/** 目录名：同时兼容 `/` 与 `\`，末尾分隔符不算一段 */
function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

/** 上次停在哪个标签。布局偏好，不是会话状态 —— 所以放 localStorage。 */
const TAB_KEY = 'clab.workspace-tab';

function formatSize(bytes: number | undefined): string {
  if (typeof bytes !== 'number') return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function WorkspacePanel({ sessionId, browserOnly = false, startPage, canvasPicker, onSwitchCanvas, onHome, projectTaskId, requestedReview, requestGit, onGitOpened, requestedFile, onFileOpened, onPullRequestFeedback, onCreateWorktree,
  taskRunning, cwd, onClose, drawer = false, focused = false, onToggleFocus, onSendFeedback, onInsertFeedback }: WorkspacePanelProps) {
  const { t, locale } = useTranslation();
  const startTitle = canvasPicker ? (locale === 'en' ? 'Jimeng canvas' : '即梦画布') : t('groupSidebar.newTab');
  const paneRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (drawer && !paneRef.current?.contains(document.activeElement)) closeRef.current?.focus({ preventScroll: true });
  }, [drawer]);
  /** 相对 cwd 的路径，'' = 根目录 */
  const [rel, setRel] = useState('');
  const [tab, setTab] = useState<'files' | 'browser' | 'git'>(() => {
    if (browserOnly) return 'browser';
    try {
      const saved = localStorage.getItem(TAB_KEY);
      return saved === 'browser' || saved === 'git' ? saved : 'files';
    } catch {
      return 'files';
    }
  });
  const browserPreview = !startPage && tab === 'browser' && hasBrowserView();
  const [nativeUrl,setNativeUrl] = useState<string>();
  const canvas = browserPreview && onSwitchCanvas && nativeUrl;
  const switchLabel = locale === 'en' ? 'Switch canvas' : '切换画布';
  const externalLabel = locale === 'en' ? 'Open in system browser' : '用系统浏览器打开';
  const closePreviewBrowser = () => {
    closeBrowserPage(true);
    onClose();
  };
  useEffect(() => {
    if (browserPreview) keepWorkspaceOpen(sessionId);
  }, [sessionId, browserPreview]);
  const focusLabel = browserPreview
    ? t(focused ? 'chat.browserRestore' : 'chat.browserMaximize')
    : t(focused ? 'chat.restoreWorkspace' : 'chat.focusWorkspace');
  const FocusIcon = browserPreview ? (focused ? Copy : Square) : (focused ? Minimize2 : Maximize2);
  const focusAction = onToggleFocus && (
    <button ref={browserPreview ? undefined : closeRef} type="button" className="tc-pane-button" data-workspace-focus
      aria-label={focusLabel} title={focusLabel} aria-pressed={focused} onClick={onToggleFocus}>
      <FocusIcon size={15} strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
  const [data, setData] = useState<FsListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** A86：面板内预览。null = 正在看目录树 */
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const fileMenu = useAttachmentMenu();
  const [editPath, setEditPath] = useState<string>();
  /** 每次请求的序号：慢请求回来时如果已经不是最新一次，直接丢弃 */
  const requestSeq = useRef(0);
  const previewSeq = useRef(0);

  useLayoutEffect(() => {
    selectBrowserWorkspace(sessionId);
  }, [sessionId]);

  useEffect(() => {
    if (requestedReview || requestGit) setTab('git');
    if (requestGit) onGitOpened?.();
  }, [requestedReview, requestGit]);

  /**
   * A174：正文外链「在应用内打开」的落地端。
   *
   * 链接在消息里、浏览视图在这里，中间靠 `linkRouter` 的 pending + 事件接。
   * 两个入口都要接：
   *   · 挂载时先捞一次 —— 面板是**因这次点击才被打开**的，事件已经发过了；
   *   · 常驻监听 —— 面板本来就开着的情况。
   * 取走 pending 之后切到浏览标签，并直接往主进程的视图里 load（不依赖
   * `WorkspaceBrowser` 已经挂载：它挂载后会从 navState 里读回当前地址）。
   */
  useEffect(() => {
    const consume = () => {
      const request = takePendingWorkspaceRequest();
      if (!request) return;
      setTab('browser');
      previewSeq.current++;
      setPreview(null);
      if ('openFile' in request) return request.openFile();
      void openPreviewLink(request.url).then(ok => { if (!ok) MessagePlugin.info('无法打开链接，请检查地址或关闭不用的标签页。'); });
    };
    window.addEventListener(WORKSPACE_OPEN_URL_EVENT, consume);
    consume();
    return () => window.removeEventListener(WORKSPACE_OPEN_URL_EVENT, consume);
  }, []);

  // 换会话就回到根目录：把上一个项目的路径带到新会话里，只会得到
  // 一句「路径不存在」，用户还得自己点回根 —— 不如一开始就在根。
  // A86：换 cwd 同理 —— 预览的是上一个项目的文件，留在屏幕上就是错的。
  useEffect(() => {
    setRel('');
    setEditPath(undefined);
    previewSeq.current++;
    setPreview(null);
  }, [sessionId, cwd]);

  // 标签选择落盘：读写都包 try（隐私模式下写不进去只影响下次默认值）
  useEffect(() => {
    if (browserOnly) return;
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      /* 见上 */
    }
  }, [tab, browserOnly]);

  const load = useCallback(
    async (target: string) => {
      if (!cwd) {
        setData(null);
        setError(null);
        return;
      }
      const seq = ++requestSeq.current;
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ sessionId, path: target });
        const res = await api.get(`/api/fs/list?${qs.toString()}`);
        const body = await res.json().catch(() => ({}));
        if (seq !== requestSeq.current) return;
        if (!res.ok) {
          setData(null);
          setError(typeof body?.error === 'string' ? body.error : `读取失败（${res.status}）`);
          return;
        }
        setData(body as FsListResult);
      } catch (e) {
        if (seq !== requestSeq.current) return;
        setData(null);
        setError(e instanceof Error ? e.message : '读取失败');
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [cwd, sessionId]
  );

  useEffect(() => {
    if (!browserOnly) void load(rel);
  }, [load, rel, browserOnly]);

  // 提示条自己消失：它是「刚才那一下的结果」，不该常驻占一行
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  const bridge = (window as unknown as { clab?: ClabBridge }).clab;

  /**
   * A86：面板内只读预览。
   *
   * 失败一律落到 `preview.error` 并在预览层里显示 —— 不要退回「复制路径」，
   * 那会让「为什么看不了」变成一次静默降级。浏览器开发态没有 `/api/fs/read` 吗？
   * 有，它就在同一个 Express 上，所以这条路径在两种形态下都成立。
   */
  const openPreview = async (entry: FsEntry) => {
    const seq = ++previewSeq.current;
    setPreview(previous => previous?.entry.path === entry.path
      ? { ...previous, loading: true, error: null }
      : { entry, data: null, loading: true, error: null, revision: seq });
    try {
      const qs = new URLSearchParams({ sessionId, path: entry.path });
      const res = await api.get(`/api/fs/read?${qs.toString()}`, { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (seq !== previewSeq.current) return;
      if (!res.ok) {
        setPreview({
          entry,
          data: null,
          loading: false,
          error: typeof body?.error === 'string' ? body.error : `读取失败（${res.status}）`,
          revision: seq,
        });
        return;
      }
      setPreview({ entry, data: body as FsReadResult, loading: false, error: null, revision: seq });
    } catch (e) {
      if (seq !== previewSeq.current) return;
      setPreview({
        entry,
        data: null,
        loading: false,
        error: e instanceof Error ? e.message : '读取失败',
        revision: seq,
      });
    }
  };

  useEffect(() => {
    if (!requestedFile) return;
    setEditPath(undefined);
    setTab('files');
    void openPreview(requestedFile);
    onFileOpened?.();
  }, [requestedFile]);

  const closePreview = () => {
    previewSeq.current++;
    setPreview(null);
  };

  /** 用系统默认程序打开（双击 / 预览页右上角按钮）。 */
  const openExternal = async (entry: FsEntry) => {
    if (bridge?.openPath) {
      const failure = await bridge.openPath(entry.abs);
      if (failure) setNotice(failure);
      return;
    }
    try {
      await navigator.clipboard.writeText(entry.abs);
      setNotice('已复制路径（浏览器开发态无法直接打开文件）');
    } catch {
      setNotice('浏览器开发态无法直接打开文件');
    }
  };

  const segments = rel ? rel.split('/').filter(Boolean) : [];
  const refreshLabel = preview ? '刷新文件预览' : '刷新目录';
  const refreshing = preview ? preview.loading : loading;
  const crumbs = segments.map((name, i) => ({
    name,
    path: segments.slice(0, i + 1).join('/'),
  }));

  /* A84：这里原来是 `data ? basename(data.root) : …`。
     `data` 只要有值就走 basename，而 basename 第一行是 `p.split(...)` ——
     后端若返回 200 但 body 不是 `{root, entries}`（代理改写、旧版本服务端、
     字段改名），`data.root` 是 undefined，这里直接抛 TypeError，
     ErrorBoundary 会把**整个三栏**换成错误页。
     一个「读目录失败」不该等于「应用崩了」，所以判空条件收到字段级。 */
  const folderName = data?.root ? basename(data.root) : cwd ? basename(cwd) : '未绑定';

  return (
    <aside
      ref={paneRef}
      // relative：宽度手柄要绝对定位在左边缘上（见 WorkspaceResizer）
      // drawer：脱离列布局，贴右缘浮在聊天列上方
      className={`flex min-h-0 min-w-0 shrink-0 flex-col ${focused ? 'absolute inset-0 z-30' : drawer ? 'absolute inset-y-0 right-0 z-30' : 'relative'}`}
      // A105：给栏目一个稳定锚点（verify-surface 断言圆角用）。
      // 这两块都是匿名 div，靠结构选择器定位会在任何一次布局调整后失效。
      data-tc-column="workspace"
      data-workspace-drawer={drawer && !focused ? 'true' : undefined}
      data-workspace-mode={focused ? 'focused' : drawer ? 'drawer' : 'docked'}
      style={{
        // 宽度走 CSS 变量：拖动时每帧改变量不触发 React 重渲染（文件树、
        // WebContentsView 宿主都在这棵树里）。没拖过时退回 300px 设计值。
        // C2：抽屉是固定 360px —— 盖在正文上的一层，拖宽只会把聊天挤掉。
        width: focused ? '100%' : drawer ? 'var(--canvas-drawer, min(360px, 100%))' : 'var(--canvas-width, var(--tc-workspace-width, 300px))',
        // A103：微圆角。左缘原先是一条 1px `--tc-split` 边线 —— 现在它与
        // 聊天列之间有 6px 缝，边线连同圆角一起换成几何分隔，故移除。
        // A95：工作区用专用面（比对话区差一档）。此前这里写的是
        // --tc-surface-content，和中间对话区完全同色，两侧只靠 1px 线分开 ——
        // 「在读」和「在写」两块分不清，扫一眼找不到光标在哪半边。
        // 浮在聊天上时，不能让正文透过地址栏和标签页。
        backgroundColor: (browserPreview || startPage) && (drawer || focused) && CSS.supports('color', 'rgb(from red r g b / 1)')
          ? 'rgb(from var(--tc-surface-aside) r g b / 1)' : 'var(--tc-surface-aside)',
        borderRadius: drawer ? 'var(--tc-radius-float)' : 'var(--tc-column-radius)',
        // C2：抽屉浮在内容之上，需要投影把「层」讲清楚（与遮罩配套）。
        boxShadow: drawer ? 'var(--tc-shadow-drawer)' : undefined,
      }}
      aria-label={startPage ? startTitle : t(browserOnly ? 'chat.browserPreview' : 'chat.workspaceLabel')}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (startPage && !focused) { event.preventDefault(); onClose(); return; }
        if (!focused && !drawer) return;
        if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"], .xterm')) return;
        event.preventDefault();
        if (focused) onToggleFocus?.();
        else onClose();
      }}
    >
      {/* A82：宽度拖拽手柄。绝对定位且往左探出 2px，不占布局宽度 —— 与
          左侧 SidebarResizer 同一条理由（占位会让面板和聊天区多一条缝）。
          C2：抽屉模式没有可拖的列宽，手柄一并去掉。 */}
      {!drawer && !focused && <WorkspaceResizer />}
      {startPage ? <>
        <div className="flex shrink-0 items-center gap-1 px-2 py-2">
          <div className="mr-auto flex min-w-0 max-w-60 flex-1 items-center gap-1 rounded-lg bg-[var(--tc-hover-chrome)] pl-2 text-secondary">
            {!canvasPicker && <Plus size={16} aria-hidden="true" />}
            <span className="flex-1 truncate">{startTitle}</span>
            <button type="button" className="tc-pane-button" onClick={onClose}
              title={t('groupSidebar.closeTab')} aria-label={t('groupSidebar.closeTab')}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          {focusAction}
          <button type="button" className="tc-pane-button" onClick={onClose}
            title={t('groupSidebar.hide')} aria-label={t('groupSidebar.hide')}>
            <PanelRightClose size={16} aria-hidden="true" />
          </button>
        </div>
        {startPage}
      </> : <>
      <PanelHeader
        compact
        level="column"
        surface="aside"
        title={canvas ? locale === 'en' ? 'Jimeng canvas' : '即梦画布' : t(browserPreview ? 'chat.browserPreview' : 'chat.workspaceLabel')}
        badge={tab === 'files' && cwd ? (
          <span className="shrink-0 text-caption text-[var(--td-text-color-placeholder)]">
            只读
          </span>
        ) : undefined}
        actions={
          <>
            {tab === 'files' && cwd && (
              <button
                type="button"
                onClick={() => {
                  if (refreshing) return;
                  void (preview ? openPreview(preview.entry) : load(rel));
                }}
                title={refreshLabel}
                aria-label={refreshLabel}
                aria-busy={refreshing}
                aria-disabled={refreshing}
                className="tc-pane-button aria-disabled:opacity-50"
              >
                <RefreshCw size={15} strokeWidth={1.75} aria-hidden="true" className={refreshing ? 'motion-safe:animate-spin' : undefined} />
              </button>
            )}
            {canvas && <>
              <button type="button" className="tc-pane-button tc-pane-button--label" onClick={onSwitchCanvas}
                aria-label={switchLabel} title={switchLabel}>{switchLabel}</button>
              <button type="button" className="tc-pane-button" title={refreshLabel} aria-label={refreshLabel} onClick={()=>void reload()}><RefreshCw size={16}/></button>
              <button type="button" className="tc-pane-button" title={externalLabel} aria-label={externalLabel}
                onClick={()=>void openAnswerLink(canvas,'system')}><ExternalLink size={16}/></button>
            </>}
            {onHome && !canvas && (
              <button type="button" className="tc-pane-button" onClick={onHome}
                title={t('groupSidebar.home')} aria-label={t('groupSidebar.home')}>
                <LayoutGrid size={16} aria-hidden="true" />
              </button>
            )}
            {browserPreview && (
              <button type="button" onClick={onClose} className="tc-pane-button"
                title={t('chat.browserMinimize')} aria-label={t('chat.browserMinimize')}>
                <Minus size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
            {focusAction}
            {browserPreview && (
              <button ref={closeRef} type="button" className="tc-pane-button"
                aria-label={t('chat.browserClose')} title={t('chat.browserClose')}
                onClick={closePreviewBrowser}>
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
          </>
        }
      />

      {/* 标签行。放在栏头**下面**而不是塞进 actions：栏头要与聊天栏头
          同高同线（PanelHeader compact 的 52px），往里加一排会把两栏的
          分隔线错开。 */}
      {!browserOnly && !canvas && <div
        className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto whitespace-nowrap px-2"
        style={{ borderBottom: '1px solid var(--tc-hairline)' }}
        role="tablist"
        aria-label="工作区标签"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'files'}
          onClick={() => setTab('files')}
          className="flex h-8 items-center gap-1.5 rounded-md px-2.5 text-secondary transition-colors"
          style={{
            backgroundColor: tab === 'files' ? 'var(--tc-hover-chrome)' : 'transparent',
            color:
              tab === 'files' ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
          }}
        >
          <Folder size={14} />
          文件
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'git'}
          onClick={() => setTab('git')}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-secondary transition-colors"
          style={{
            backgroundColor: tab === 'git' ? 'var(--tc-hover-chrome)' : 'transparent',
            color: tab === 'git' ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
          }}
        >
          <GitCompareArrows size={14} />
          改动
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'browser'}
          onClick={() => setTab('browser')}
          className="flex h-8 items-center gap-1.5 rounded-md px-2.5 text-secondary transition-colors"
          style={{
            backgroundColor: tab === 'browser' ? 'var(--tc-hover-chrome)' : 'transparent',
            color:
              tab === 'browser' ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
          }}
        >
          <Globe size={14} />
          浏览器
        </button>
      </div>}

      {fileMenu.popup}
      {tab === 'browser' ? (
        <WorkspaceBrowser
          isolated
          onJimengPage={onSwitchCanvas ? setNativeUrl : undefined}
          sessionId={sessionId}
          onCloseLastTab={closePreviewBrowser}
          onSendFeedback={onSendFeedback}
          onInsertFeedback={onInsertFeedback}
        />
      ) : !cwd ? (
        <DetailEmptyState
          message="这个会话还没绑定工作目录"
          description="用标题栏的工作区徽标选一个目录，再回来看"
        />
      ) : tab === 'git' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto">
          <WorktreeReview owner={projectTaskId ? 'task' : 'session'} id={projectTaskId ?? sessionId} running={taskRunning}
            requestedReview={requestedReview} onPullRequestFeedback={onPullRequestFeedback} />
          <WorkspaceGit key={sessionId + cwd} base={`/api/sessions/${encodeURIComponent(sessionId)}/workspace-git`}
            fileDraft={hasWorkspaceDraft(sessionId, cwd)}
            onCreateWorktree={onCreateWorktree}
            requestedReview={requestedReview?.workspaceId ? undefined : requestedReview}
            onPullRequestFeedback={onPullRequestFeedback ? note => onPullRequestFeedback(sessionId, note) : undefined}
            branchLocked={!!projectTaskId}
            onBranchChanged={() => { closePreview(); setRel(''); void load(''); }}
            onSendFeedback={onSendFeedback}
            onInsertFeedback={onInsertFeedback} />
        </div>
      ) : editPath && preview?.entry.path === editPath ? (
        <ProjectWorkspaceEditor key={editPath} taskId={projectTaskId} sessionId={sessionId} cwd={cwd} path={editPath}
          onClose={() => { setEditPath(undefined); void openPreview(preview.entry); }} />
      ) : preview ? (
        <FilePreview
          sessionId={sessionId}
          onInsert={onInsertFeedback}
          state={preview}
          onEdit={() => setEditPath(preview.entry.path)}
          onClose={closePreview}
          onOpenExternal={() => void openExternal(preview.entry)}
        />
      ) : (
        <>
          {/* 面包屑：横向可滚，不换行 —— 换行会让面板头部高度随路径深度跳动 */}
          <div
            className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto px-2 text-caption"
            style={{ borderBottom: '1px solid var(--tc-hairline)' }}
          >
            <button
              type="button"
              onClick={() => setRel('')}
              className="shrink-0 rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{
                color: rel ? 'var(--td-text-color-secondary)' : 'var(--td-text-color-primary)',
              }}
              title={data?.root || cwd}
            >
              {folderName}
            </button>
            {crumbs.map((crumb, i) => (
              <span key={crumb.path} className="flex shrink-0 items-center">
                <ChevronRight size={11} style={{ color: 'var(--td-text-color-placeholder)' }} />
                <button
                  type="button"
                  onClick={() => setRel(crumb.path)}
                  className="rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--tc-hover-chrome)]"
                  style={{
                    color:
                      i === crumbs.length - 1
                        ? 'var(--td-text-color-primary)'
                        : 'var(--td-text-color-secondary)',
                  }}
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </div>

          {notice && (
            <div
              className="shrink-0 px-3 py-1.5 text-caption"
              style={{ color: 'var(--td-text-color-secondary)', backgroundColor: 'var(--tc-hover-chrome)' }}
            >
              {notice}
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto py-1">
            {error ? (
              <div className="flex flex-col gap-2 px-3 py-4">
                <p className="text-body" style={{ color: 'var(--td-error-color)' }}>
                  {error}
                </p>
                <button
                  type="button"
                  onClick={() => void load(rel)}
                  className="inline-flex min-h-8 items-center self-start rounded-md px-2.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
                  style={{ border: '1px solid var(--tc-hairline)', color: 'var(--td-text-color-secondary)' }}
                >
                  重试
                </button>
              </div>
            ) : !data && loading ? (
              <p className="px-3 py-4 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                正在读取…
              </p>
            ) : data && (data.entries?.length ?? 0) === 0 ? (
              <div className="flex min-h-full">
                <DetailEmptyState message="这个目录是空的" />
              </div>
            ) : (
              data?.entries.map(entry => {
                const isDir = entry.type === 'dir';
                return (
                  <div
                    key={entry.path}
                    onContextMenu={event => fileMenu.context(event, {
                      name: entry.name, path: entry.abs, sessionId: isDir ? undefined : sessionId,
                      open: () => isDir ? setRel(entry.path) : void openPreview(entry),
                    })}
                    className="group flex items-center gap-1 rounded-md pr-1 hover:bg-[var(--tc-hover-chrome)]"
                    style={{ marginLeft: 4, marginRight: 4 }}
                  >
                    <button
                      type="button"
                      // A86（反馈后改）：单击 = 面板内预览，双击 = 用系统程序打开。
                      // A82 那版是「单击直接外部打开」，理由是对齐资源管理器；但真实
                      // 使用里它让整个面板读起来像假的（点 md 跳出应用）。目录仍然是
                      // 单击进入 —— 目录没有「预览」这回事。
                      onClick={() => (isDir ? setRel(entry.path) : void openPreview(entry))}
                      onDoubleClick={() => {
                        if (!isDir) void openExternal(entry);
                      }}
                      title={isDir ? entry.name : `单击预览，双击用系统程序打开\n${entry.abs}`}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-[5px] text-left"
                    >
                      {isDir ? (
                        <Folder size={14} className="shrink-0" style={{ color: 'var(--td-text-color-secondary)' }} />
                      ) : (
                        <FileIcon size={14} className="shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }} />
                      )}
                      <span className="truncate text-body" style={{ color: 'var(--td-text-color-primary)' }}>
                        {entry.name}
                      </span>
                      {!isDir && (
                        <span
                          className="ml-auto shrink-0 text-caption"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          {formatSize(entry.size)}
                        </span>
                      )}
                    </button>
                    {!isDir && bridge?.revealInFolder && (
                      <button
                        type="button"
                        onClick={() => bridge.revealInFolder?.(entry.abs)}
                        title="在文件夹中显示"
                        aria-label={`在文件夹中显示 ${entry.name}`}
                        className="hidden h-8 w-8 shrink-0 items-center justify-center rounded group-hover:flex hover:bg-[var(--tc-active-chrome)]"
                        style={{ color: 'var(--td-text-color-secondary)' }}
                      >
                        <FolderOpen size={14} />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {data?.truncated && (
            <p
              className="shrink-0 px-3 py-1.5 text-caption"
              style={{
                borderTop: '1px solid var(--tc-hairline)',
                color: 'var(--td-text-color-placeholder)',
              }}
            >
              条目过多，只显示前 500 项
            </p>
          )}
        </>
      )}
      </>}
    </aside>
  );
}

/**
 * A86：面板内的只读预览层。
 *
 * 三种正文 + 两种「看不了」：文本（带行号）、图片（`/api/fs/raw` 直出）、
 * 二进制与超大文件（说明 + 一个「用系统程序打开」的出口）。
 *
 * ## 为什么行号用两个 `<pre>` 而不是逐行 div
 *
 * 2000 行 = 2000 个 `<div>` + 4000 个 `<span>`，滚动会明显发涩。两列 `<pre>`
 * 只有两个节点，行高一致就对齐了 —— 这个面板不需要「行选中」之类的交互，
 * 没有理由为它建一棵大 DOM。
 */
function OfficeFilePreview({ office }: { office: OfficePreview }) {
  const [active, setActive] = useState(0);
  const section = office.sections[active];
  const columns = Math.max(0, ...(section?.rows ?? []).map(row => row.length));

  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-office-preview={office.kind}>
    {office.sections.length > 1 && <div className="flex shrink-0 gap-1 overflow-x-auto px-3 py-2" aria-label={office.kind === 'spreadsheet' ? '工作表' : '幻灯片'}>
      {office.sections.map(({ title }, index) => <button key={index} type="button" aria-pressed={active === index}
        className={active === index ? 'tc-btn-brand shrink-0' : 'tc-btn-secondary shrink-0'} onClick={() => setActive(index)}>{title}</button>)}
    </div>}
    {office.limited && <p className="shrink-0 px-3 py-1 text-caption text-[var(--td-text-color-secondary)]">预览已截取部分内容。完整文件可用系统程序打开。</p>}
    <div key={active} className="min-h-0 flex-1 overflow-auto p-3" data-quote-section={section?.title ?? ''}>
      {!!section?.rows?.length && columns > 0 ? <table className="border-collapse text-caption">
        <thead className="sticky top-0 bg-[var(--td-bg-color-container)]"><tr><th className="border border-[var(--tc-edge)]" />
          {Array.from({ length: columns }, (_, column) => <th scope="col" key={column} className="border border-[var(--tc-edge)] px-3 py-1">
            {column >= 26 ? 'A' : ''}{String.fromCharCode(65 + column % 26)}
          </th>)}
        </tr></thead>
        <tbody>{section.rows.map((row, index) => <tr key={index}>
          <th scope="row" className="border border-[var(--tc-edge)] px-2 py-1 text-[var(--td-text-color-secondary)]">{section.rowNumbers?.[index] ?? index + 1}</th>
          {Array.from({ length: columns }, (_, column) => <td key={column} className="min-w-[5rem] max-w-[18rem] whitespace-pre-wrap break-words border border-[var(--tc-edge)] px-2 py-1 align-top">{row[column]}</td>)}
        </tr>)}</tbody>
      </table> : section?.lines?.length ? <article className="mx-auto max-w-[48rem] space-y-3 px-1 py-2 text-body">
        {section.lines.map((text, index) => <p className="whitespace-pre-wrap break-words" key={index}>{text}</p>)}
      </article> : <p className="text-caption text-[var(--td-text-color-secondary)]">这一页没有可预览的文字或单元格。</p>}
    </div>
  </div>;
}

function FilePreview({
  sessionId,
  state,
  onInsert,
  onClose,
  onOpenExternal,
  onEdit,
}: {
  sessionId: string;
  state: PreviewState;
  onInsert?: (text: string) => void;
  onClose: () => void;
  onOpenExternal: () => void;
  onEdit?: () => void;
}) {
  const { entry, data, loading, error } = state;
  const menu = useAttachmentMenu();
  const lines = data?.kind === 'text' && typeof data.content === 'string' ? data.content.split('\n') : [];
  const shown = lines.slice(0, MAX_PREVIEW_LINES);
  const hidden = lines.length - shown.length;
  /**
   * A87：md 走**同一个**渲染器（TDesign ChatMarkdown / cherry-markdown），
   * 不另引一套。聊天正文已经在用它，两处同一套 `::part` 样式与主题变量 ——
   * 再引 react-markdown 就等于在一个应用里养两种 markdown，表格与代码块
   * 的行为会肉眼可见地不一致。
   */
  const richMarkdown = isMarkdownFile(entry.name) && (data?.size ?? 0) <= MAX_MARKDOWN_BYTES;
  /**
   * md 超过 MAX_MARKDOWN_BYTES 退回纯文本时的**显式说明**开关。
   *
   * 上面 MAX_MARKDOWN_BYTES 的注释承诺「如实说明，不是静默降级」—— 但原先
   * 渲染路径里没有任何提示，大 md 悄无声息地变成等宽纯文本。这个标记位
   * 就是补上那句说明（见下面纯文本分支顶部的提示条）。
   */
  const markdownPlainFallback =
    data?.kind === 'text' && isMarkdownFile(entry.name) && !richMarkdown;

  /**
   * A172：html 的「预览 / 源码」切换。
   *
   * 默认预览；偏好是全局的（同一套 localStorage 偏好），所以同一个文件关掉
   * 再打开时会停在上次选的视图 —— 用户不用每开一次就切一次。
   */
  const [htmlView, setHtmlView] = useState<'preview' | 'source'>(() => {
    try {
      return localStorage.getItem(HTML_VIEW_KEY) === 'source' ? 'source' : 'preview';
    } catch {
      return 'preview';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(HTML_VIEW_KEY, htmlView);
    } catch {
      /* 隐私模式写不进去只影响下次默认值 */
    }
  }, [htmlView]);

  const isHtml = isHtmlFile(entry.name);
  const htmlHasSource = data?.kind === 'text';
  /** 上限沿用文本阈值；服务端超过 1 MB 直接返回 too-large，这里只是同口径兜底 */
  const htmlPreviewAllowed = isHtml && htmlHasSource && (data?.size ?? 0) <= MAX_HTML_PREVIEW_BYTES;
  /** 拿了源码但超过阈值（服务端阈值若放宽才会出现）：强制源码 + 说明 */
  const htmlOversizeFallback = isHtml && htmlHasSource && !htmlPreviewAllowed;
  const showHtmlPreview = htmlPreviewAllowed && htmlView === 'preview';
  const mono = {
    fontFamily: 'var(--font-mono)',
    /* A133：原来是裸 12。文件预览是「次级信息」（读而不是写），
       取 --text-secondary 与「辅助说明」同一档；值不变，出处补上。 */
    fontSize: 'var(--text-secondary)',
    lineHeight: '18px',
  } as const;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-file-preview onContextMenu={event => {
      if (window.getSelection()?.toString()) return;
      menu.context(event, { name: entry.name, path: entry.abs, sessionId,
        url: data?.kind === 'image' ? data.url : undefined, open: onOpenExternal });
    }}>
      {menu.popup}
      <div
        className="flex h-9 shrink-0 items-center gap-1 px-2"
        style={{ borderBottom: '1px solid var(--tc-hairline)' }}
      >
        <button
          type="button"
          onClick={onClose}
          title="返回目录"
          aria-label="返回目录"
          className="tc-icon-btn h-8 w-8 shrink-0"
          style={{ color: 'var(--td-text-color-secondary)' }}
          data-file-preview-close
        >
          <ChevronLeft size={14} />
        </button>
        <span
          className="min-w-0 flex-1 truncate text-caption"
          style={{ color: 'var(--td-text-color-primary)' }}
          title={entry.abs}
        >
          {entry.name}
        </span>
        {onInsert && !loading && !error && !showHtmlPreview && (data?.kind === 'text' || data?.kind === 'office') &&
          <FileSelectionQuote key={state.revision} path={entry.path} onInsert={onInsert} />}
        {htmlPreviewAllowed && (
          <div
            className="flex shrink-0 items-center gap-0.5 rounded-md p-0.5"
            style={{ border: '1px solid var(--tc-hairline)' }}
            role="group"
            aria-label="html 预览方式"
            data-html-view-toggle
          >
            {(['preview', 'source'] as const).map(v => (
              <button
                key={v}
                type="button"
                onClick={() => setHtmlView(v)}
                aria-pressed={htmlView === v}
                className="inline-flex h-8 items-center rounded px-2.5 text-secondary transition-colors"
                style={{
                  color:
                    htmlView === v
                      ? 'var(--td-text-color-primary)'
                      : 'var(--td-text-color-secondary)',
                  background:
                    htmlView === v ? 'var(--tc-hover-chrome)' : 'transparent',
                }}
              >
                {v === 'preview' ? '预览' : '源码'}
              </button>
            ))}
          </div>
        )}
        {data?.kind === 'text' && onEdit && <button type="button" className="tc-btn-secondary shrink-0" onClick={onEdit}>编辑</button>}
        <span
          className="shrink-0 text-caption"
          style={{ color: 'var(--td-text-color-placeholder)' }}
        >
          {formatSize(data?.size ?? entry.size)}
        </span>
        <button
          type="button"
          onClick={onOpenExternal}
          title="用系统程序打开"
          aria-label="用系统程序打开"
          className="tc-icon-btn h-8 w-8 shrink-0"
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          <ExternalLink size={14} />
        </button>
      </div>

      {loading && !data ? (
        <p role="status" className="px-3 py-4 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
          正在读取…
        </p>
      ) : error ? (
        <div className="flex flex-col gap-2 px-3 py-4">
          <p role="alert" className="text-body" style={{ color: 'var(--td-error-color)' }}>
            {error}
          </p>
          <button
            type="button"
            onClick={onOpenExternal}
            className="inline-flex min-h-8 items-center self-start rounded-md px-2.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ border: '1px solid var(--tc-hairline)', color: 'var(--td-text-color-secondary)' }}
          >
            用系统程序打开
          </button>
        </div>
      ) : !data ? null : data.kind === 'text' && richMarkdown ? (
        <div
          className="chat-markdown min-h-0 min-w-0 flex-1 overflow-auto px-3 py-2"
          data-markdown-preview
          data-quote-section=""
        >
          {/* 动态 chunk 还没到时给一句人话，不要白屏 —— 面板里白屏最容易被
              读成「这个功能是假的」 */}
          <Suspense
            fallback={
              <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                正在渲染…
              </p>
            }
          >
            <WorkspaceMarkdown key={state.revision} sessionId={sessionId} path={entry.path} content={data.content ?? ''} />
          </Suspense>
        </div>
      ) : data.kind === 'text' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* md 超限退回纯文本的显式说明：样式沿用底部「只渲染前 N 行」那条
              （caption + hairline），位置放顶部 —— 它是「这份内容的渲染方式」，
              用户读第一行之前就该知道，不是弹窗、不占常驻行。 */}
          {markdownPlainFallback && (
            <p
              className="shrink-0 px-3 py-1.5 text-caption"
              style={{
                borderBottom: '1px solid var(--tc-hairline)',
                color: 'var(--td-text-color-placeholder)',
              }}
              data-markdown-plain-fallback
            >
              文件超过 {formatSize(MAX_MARKDOWN_BYTES)}，markdown 按纯文本显示
            </p>
          )}
          {/* A172：html 拿了源码但超预览阈值时，退回源码并说明原因 */}
          {htmlOversizeFallback && (
            <p
              className="shrink-0 px-3 py-1.5 text-caption"
              style={{
                borderBottom: '1px solid var(--tc-hairline)',
                color: 'var(--td-text-color-placeholder)',
              }}
              data-html-oversize-fallback
            >
              文件超过 {formatSize(MAX_HTML_PREVIEW_BYTES)}，html 按源码显示（不做沙箱预览）
            </p>
          )}
          {showHtmlPreview ? (
            /* A172：沙箱预览。sandbox 留空 = 全部能力关闭（不给脚本、不给
               同源、不给弹窗、不给表单）；CSP 与剥 meta refresh 见
               buildSafeHtmlDocument。srcDoc 不经过网络，内容来自 /api/fs/read。 */
            <iframe
              key={state.revision}
              className="min-h-0 w-full flex-1"
              style={{ border: 0, background: '#fff' }}
              title={`${entry.name} 预览`}
              sandbox=""
              referrerPolicy="no-referrer"
              srcDoc={buildSafeHtmlDocument(data.content ?? '')}
              data-html-preview-iframe
            />
          ) : (
            <div className="min-h-0 flex-1 overflow-auto">
              <div className="flex min-h-full">
                <pre
                  className="shrink-0 select-none py-2 pl-2 pr-2 text-right"
                  style={{ ...mono, color: 'var(--td-text-color-placeholder)' }}
                  aria-hidden
                >
                  {shown.map((_, i) => i + 1).join('\n')}
                </pre>
                <pre
                  className="min-w-0 flex-1 py-2 pl-1 pr-3"
                  style={{ ...mono, color: 'var(--td-text-color-primary)' }}
                  data-html-source-pane={isHtml ? '' : undefined}
                  data-quote-lines
                >
                  {shown.join('\n')}
                </pre>
              </div>
            </div>
          )}
        </div>
      ) : data.kind === 'office' && data.office ? (
        <OfficeFilePreview key={state.revision} office={data.office} />
      ) : data.kind === 'image' ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3" data-answer-image>
          <ChatImageGallery key={state.revision} standalone images={[{
            request: data.url, alt: entry.name, name: entry.name, path: entry.abs, sessionId,
          }]} />
        </div>
      ) : (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
          style={{ color: 'var(--td-text-color-secondary)' }}
        >
          <FileIcon size={22} style={{ color: 'var(--td-text-color-placeholder)' }} />
          <p className="text-body" data-file-preview-blocked-reason={isHtml ? 'html-too-large' : undefined}>
            {data.kind === 'too-large'
              ? isHtml
                ? `html 文件超过 ${formatSize(MAX_HTML_PREVIEW_BYTES)}，面板内不加载（不做沙箱预览）`
                : `文件太大（${formatSize(data.size)}），面板内不预览`
              : '这是二进制文件，面板内不预览'}
          </p>
          <button
            type="button"
            onClick={onOpenExternal}
            className="inline-flex min-h-8 items-center rounded-md px-2.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{ border: '1px solid var(--tc-hairline)', color: 'var(--td-text-color-secondary)' }}
          >
            用系统程序打开
          </button>
        </div>
      )}

      {hidden > 0 && !richMarkdown && !showHtmlPreview && (
        <p
          className="shrink-0 px-3 py-1.5 text-caption"
          style={{
            borderTop: '1px solid var(--tc-hairline)',
            color: 'var(--td-text-color-placeholder)',
          }}
        >
          只渲染前 {MAX_PREVIEW_LINES} 行（共 {lines.length} 行）—— 完整内容请用系统程序打开
        </p>
      )}
    </div>
  );
}
