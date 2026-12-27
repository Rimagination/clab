/**
 * A174：正文外链的**行内装饰层**。
 *
 * ## 为什么是 DOM 装饰，不是 React 组件
 *
 * 答案正文由 ChatMarkdown（Cherry）渲染在 `t-chat-md-content` 的 **shadow DOM**
 * 里。从外面只能拿到 `host` 和几个 `::part()`（`md_a` 已导出，所以颜色 /
 * 下划线可以直接用 CSS 表达），但「链接文字后面跟一个 11px 外链图标」和
 * 「hover 出完整地址」都需要**额外节点**，CSS 做不到（`::part()` 不能接
 * `::after` 造元素）。
 *
 * 所以这里只补两件 CSS 补不到的事：
 *   1. 给每个 http(s) 链接插一个 11px 单色线形外链图标（`<a>` 内联子节点）；
 *   2. 行内 `[推测]` 标记换成细边框文字标签。
 * 链接的颜色 / 下划线 / offset 由 `index.css` 的 `::part(md_a)` 负责，
 * 不在 JS 里写样式（否则浅深主题会各写一套）。
 *
 * 和 `cherryCodeIcon.ts` 同一套做法：Cherry 每次重渲染都会整段重建 shadow
 * 内容，装饰必然被冲掉 —— 所以挂 MutationObserver，用逐节点标记位做幂等，
 * 用 rAF 合帧，避免流式输出时每个 token 扫一遍。
 *
 * ## 协议白名单
 *
 * 装饰**之前**先过 `sanitizeHttpUrl()`：`javascript:` / `data:` 一律去掉 href
 * 并标记 `data-clab-link-blocked`（保留文字，不给点击面）。这一步是渲染侧
 * 的收口；主进程 `clab:open-external` 还会再收一次（见 `electron/main.ts`）。
 */
import { isCitationLabel, parseLinkLine, sanitizeHttpUrl } from './renderPlan';
import { openAnswerLink, readLinkOpenMode } from './linkRouter';

/** lucide `external-link`（ISC，见 THIRD-PARTY.md），11px 单色线形 */
const EXT_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;' +
  'width:11px;height:11px;margin-left:3px;vertical-align:-1px;pointer-events:none;opacity:.9">' +
  '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';

const GUESS_MARKER = '[推测]';
const GUESS_LABEL = '推测';

/** 行内「推测」标签：细边框，只用文字，不加虚线框（设计稿的建议） */
function makeGuessTag(): HTMLSpanElement {
  const tag = document.createElement('span');
  tag.setAttribute('data-guess-tag', '1');
  tag.textContent = GUESS_LABEL;
  tag.style.cssText =
    'display:inline-block;margin-right:6px;padding:0 4px;border:1px solid var(--tc-edge);' +
    'border-radius:3px;font-size:10px;line-height:16px;letter-spacing:.08em;' +
    'color:var(--td-text-color-secondary);vertical-align:1px;user-select:none;';
  return tag;
}

const previewImage = /^(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/;

// Only static glyphs enter the Markdown shadow root. Labels and paths stay text.
function fileIcon(format: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('data-file-icon', format);
  svg.style.cssText = 'display:inline-block;width:1em;height:1em;vertical-align:-.14em;margin-right:.25em;pointer-events:none';
  if (previewImage.test(format)) {
    svg.innerHTML = '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">' +
      '<rect x="2" y="2" width="16" height="16" rx="3"/><circle cx="7" cy="7" r="1.5"/><path d="m3 16 5-5 3 3 3-4 4 4"/></g>';
    return svg;
  }
  const glyph = /^html?$/.test(format) ? '<path fill="var(--td-warning-color)" d="M2 1h16l-1.6 16-6.4 2-6.4-2z"/><path fill="none" stroke="var(--td-bg-color-container)" stroke-width="1.8" d="M14 5H6l.5 4h7l-.5 4-3 1-3-1-.1-1.5"/>'
    : /^(heic|tiff?)$/.test(format) ? '<circle cx="7" cy="7" r="1.4"/><path d="M4 15l4-5 2 2 2-3 4 6z"/>'
    : /^(mp4|webm|mov|avi|mkv|m4v|ogv)$/.test(format) ? '<path d="M7 5v10l7-5z"/>'
    : /^(mp3|wav|flac|m4a|aac|ogg|oga|opus|weba)$/.test(format) ? '<path d="M9 5v7a2.4 2.4 0 1 0 1.5 2V8l4-1V4z"/>'
    : format === 'code' ? '<path fill="none" stroke="currentColor" stroke-width="1.6" d="m8 7-3 3 3 3m4-6 3 3-3 3"/>'
    : /^(xlsx?|csv|tsv|ods|numbers)$/.test(format) ? '<path fill="none" stroke="currentColor" d="M5 7h10v7H5zM5 10h10M9 7v7"/>'
    : /^(zip|7z|rar|tar|gz|tgz|bz2|xz)$/.test(format) ? '<path d="M8 3h2v2H8zm2 2h2v2h-2zM8 7h2v2H8zm2 2h2v2h-2zm-2 3h4v3H8z"/>'
    : '<path d="M6 7h8v1.6H6zm0 3h8v1.6H6zm0 3h5v1.6H6z"/>';
  const color = format === 'pdf' ? 'var(--td-error-color)' : /^(xlsx?|csv|tsv|ods)$/.test(format)
    ? 'var(--td-success-color)' : /^(pptx?|odp)$/.test(format) ? 'var(--td-warning-color)' : 'var(--td-text-color-primary)';
  svg.innerHTML = /^html?$/.test(format) ? glyph :
    '<path fill="' + color + '" d="M3 1h10l4 4v14H3z"/><g style="color:var(--td-bg-color-container)" fill="currentColor">' + glyph + '</g>';
  return svg;
}

function decorateAnchors(root: ParentNode): void {
  root.querySelectorAll<HTMLAnchorElement>('a[href], a[data-clab-extlink]').forEach(a => {
    // 链接卡是块级元素、自己接管点击，行内那套「图标 + 下划线」对它没有意义 ——
    // 再插一枚外链图标就会在卡里多出一行孤零零的图标
    if (a.hasAttribute('data-answer-link-card')) return;
    const href = a.getAttribute('href');
    const local = href?.match(/^#clab-file-(\d+)-([a-z0-9]+)(?:-L(\d+))?$/);
    if (local) {
      a.removeAttribute('target');
      a.removeAttribute('data-clab-extlink');
      a.removeAttribute('data-clab-url');
      a.removeAttribute('data-clab-link-blocked');
      a.querySelector('[data-clab-extlink-icon]')?.remove();
      a.dataset.clabFile = local[1];
      a.dataset.fileLine = local[3] || '';
      a.part.add('clab_file');
      a.part.toggle('clab_image_link', previewImage.test(local[2]));
      if (a.querySelector('[data-file-icon]')?.getAttribute('data-file-icon') !== local[2]) {
        a.querySelector('[data-file-icon]')?.remove();
        a.prepend(fileIcon(local[2]));
      }
      return;
    }
    a.part.remove('clab_file', 'clab_image_link');
    a.querySelector('[data-file-icon]')?.remove();
    a.removeAttribute('data-clab-file');
    a.removeAttribute('data-file-line');
    const oldIcon = a.querySelector('[data-clab-extlink-icon]');
    if (href === a.getAttribute('data-clab-url') && (oldIcon || a.hasAttribute('data-clab-citation'))) return;
    const safe = sanitizeHttpUrl(href);
    a.setAttribute('data-clab-link', '1');
    if (!safe) {
      // 非 http/https：抽掉 href，但保留可读文字。`data-clab-link-blocked`
      // 是给闸门和样式用的（样式在 index.css，不在 JS 里写死颜色）
      // Cherry creates empty links while streaming. Keep this distinction so
      // inline citations can recover those placeholders after href is removed.
      a.toggleAttribute('data-clab-empty-link', href === '');
      a.removeAttribute('href');
      a.removeAttribute('target');
      a.removeAttribute('data-clab-extlink');
      a.removeAttribute('data-clab-url');
      a.removeAttribute('data-clab-citation');
      a.part.remove('clab_citation');
      a.setAttribute('data-clab-link-blocked', '1');
      oldIcon?.remove();
      // shadow DOM 里拿不到外部样式表，只能写行内；颜色仍走令牌
      a.style.color = 'var(--td-text-color-secondary)';
      a.style.textDecoration = 'none';
      a.style.cursor = 'default';
      return;
    }
    if (href !== safe) a.setAttribute('href', safe);
    a.removeAttribute('data-clab-empty-link');
    if (a.hasAttribute('data-clab-link-blocked')) {
      a.removeAttribute('data-clab-link-blocked');
      a.style.removeProperty('color');
      a.style.removeProperty('text-decoration');
      a.style.removeProperty('cursor');
    }
    a.setAttribute('data-clab-extlink', '1');
    a.setAttribute('data-clab-url', safe);
    a.setAttribute('rel', 'noopener noreferrer');
    if (isCitationLabel(a.textContent ?? '')) {
      a.setAttribute('data-clab-citation', '1');
      a.part.add('clab_citation');
      return;
    }
    if (oldIcon) return;
    const icon = document.createElement('span');
    icon.setAttribute('data-clab-extlink-icon', '1');
    icon.innerHTML = EXT_ICON_SVG;
    // shadow DOM 内拿不到外部 class，但自定义属性（var）会跨影子边界继承
    const svg = icon.firstElementChild as SVGElement | null;
    if (svg) svg.style.color = 'var(--td-text-color-secondary)';
    a.appendChild(icon);
    // hover 时图标从 secondary 提到 primary —— `::part(md_a):hover` 只管得到
    // 文字颜色（伪类不能穿透到子节点），图标只能挂这两个监听
    a.addEventListener('mouseenter', () => {
      const svg = icon.firstElementChild as SVGElement | null;
      if (svg) svg.style.color = 'var(--td-text-color-primary)';
    });
    a.addEventListener('mouseleave', () => {
      const svg = icon.firstElementChild as SVGElement | null;
      if (svg) svg.style.color = 'var(--td-text-color-secondary)';
    });
  });
}

function decorateGuessTags(root: ParentNode): void {
  const walker = document.createTreeWalker(root as Node, NodeFilter.SHOW_TEXT);
  const hits: Text[] = [];
  let node: Node | null = walker.nextNode();
  while (node) {
    const text = node.nodeValue;
    if (text && text.indexOf(GUESS_MARKER) >= 0) {
      const parent = node.parentElement;
      // 代码块 / 链接文字里不改：那是原文，改了会误导「复制」的结果
      if (parent && !parent.closest('pre, code, a, [data-guess-tag]')) hits.push(node as Text);
    }
    node = walker.nextNode();
  }
  hits.forEach(textNode => {
    const parts = textNode.nodeValue?.split(GUESS_MARKER) ?? [];
    if (parts.length < 2) return;
    const frag = document.createDocumentFragment();
    parts.forEach((part, idx) => {
      if (part) frag.appendChild(document.createTextNode(part));
      if (idx < parts.length - 1) frag.appendChild(makeGuessTag());
    });
    textNode.replaceWith(frag);
  });
}

/* ── 悬浮提示（完整地址 + 次要动作）──────────────────────────────────────
 *
 * tooltip 挂在 `document.body` 的**light DOM** 里，而不是塞进 shadow：
 * 气泡祖先可能有 `overflow: hidden`，塞进去会被裁；挂在 body 还能直接复用
 * index.css 的令牌（`position: fixed` + 视口夹取）。
 */

const TIP_CLASS = 'tc-answer-linktip';
let tipEl: HTMLDivElement | null = null;
let hideTimer: number | null = null;
let tipUrl = '';

function cancelHide(): void {
  if (hideTimer !== null) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function hideTip(): void {
  cancelHide();
  if (tipEl) tipEl.setAttribute('data-show', '0');
}

function ensureTip(): HTMLDivElement {
  if (tipEl && tipEl.isConnected) return tipEl;
  const el = document.createElement('div');
  el.className = TIP_CLASS;
  el.setAttribute('data-answer-link-tip', '1');
  el.setAttribute('data-show', '0');
  el.innerHTML =
    '<div class="tc-answer-linktip-url" data-link-tip-url></div>' +
    '<div class="tc-answer-linktip-actions">' +
    '<button type="button" class="tc-answer-linktip-btn" data-link-action="in-app">在应用内打开</button>' +
    '<button type="button" class="tc-answer-linktip-btn" data-link-action="external">用系统浏览器打开</button>' +
    '</div>';
  el.addEventListener('mouseenter', cancelHide);
  el.addEventListener('mouseleave', () => scheduleHide());
  el.addEventListener('click', ev => {
    const btn = (ev.target as Element | null)?.closest?.('[data-link-action]');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const action = btn.getAttribute('data-link-action');
    if (!tipUrl) return;
    void openAnswerLink(tipUrl, action === 'in-app' ? 'in-app' : 'system');
    hideTip();
  });
  document.body.appendChild(el);
  tipEl = el;
  return el;
}

function placeTip(el: HTMLDivElement, anchor: Element): void {
  const a = anchor.getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const margin = 8;
  const maxLeft = Math.max(margin, window.innerWidth - box.width - margin);
  const left = Math.min(Math.max(a.left, margin), maxLeft);
  const above = a.top - box.height - margin;
  const top = above >= margin ? above : Math.min(a.bottom + margin, window.innerHeight - box.height - margin);
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function showTip(anchor: Element): void {
  const url = anchor.getAttribute('data-clab-url');
  if (!url) return;
  cancelHide();
  const el = ensureTip();
  tipUrl = url;
  const urlNode = el.querySelector('[data-link-tip-url]');
  if (urlNode) urlNode.textContent = url;
  el.setAttribute('data-show', '1');
  placeTip(el, anchor);
}

function scheduleHide(): void {
  cancelHide();
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    hideTip();
  }, 160);
}

function anchorFromEvent(ev: Event): HTMLElement | null {
  const path = ev.composedPath?.() ?? [];
  for (const el of path) {
    if (!(el instanceof Element)) continue;
    if (el.hasAttribute('data-clab-extlink')) return el as HTMLElement;
  }
  return null;
}

/* ── 安装 / 卸载 ─────────────────────────────────────────────────────── */

let installed = 0;

function bindDocument(): () => void {
  const onOver = (ev: Event) => {
    const anchor = anchorFromEvent(ev);
    if (anchor) showTip(anchor);
    else if ((ev.target as Element | null)?.closest?.('[data-answer-link-tip]')) cancelHide();
  };
  const onOut = (ev: Event) => {
    const anchor = anchorFromEvent(ev);
    if (anchor) scheduleHide();
  };
  const onFocus = (ev: Event) => {
    const anchor = anchorFromEvent(ev);
    if (anchor) showTip(anchor);
  };
  const onBlur = (ev: Event) => {
    if (anchorFromEvent(ev)) scheduleHide();
  };
  const onClick = (ev: MouseEvent) => {
    const anchor = anchorFromEvent(ev);
    if (!anchor) return;
    // 链接在 shadow DOM 里、Cherry 又给了 target=_blank —— 不拦会被
    // window.open 抢走（Electron 里就是另开一个窗口）。所以捕获阶段拦死。
    ev.preventDefault();
    ev.stopPropagation();
    const url = anchor.getAttribute('data-clab-url');
    hideTip();
    if (url) void openAnswerLink(url, readLinkOpenMode());
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') hideTip();
  };

  document.addEventListener('mouseover', onOver, true);
  document.addEventListener('mouseout', onOut, true);
  document.addEventListener('focusin', onFocus, true);
  document.addEventListener('focusout', onBlur, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  return () => {
    document.removeEventListener('mouseover', onOver, true);
    document.removeEventListener('mouseout', onOut, true);
    document.removeEventListener('focusin', onFocus, true);
    document.removeEventListener('focusout', onBlur, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    hideTip();
  };
}

/**
 * 在消息容器上安装行内装饰，返回卸载函数。
 *
 * `root` 是聊天消息列表容器（`.chat-markdown` 们的共同祖先）。
 */
export function installAnswerLinkDecor(root: HTMLElement): () => void {
  installed += 1;
  const unbind = installed === 1 ? bindDocument() : () => {};
  const observers = new Map<ShadowRoot, MutationObserver>();
  const pendingShadows = new Set<ShadowRoot>();
  let containerChanged = true;
  let raf = 0;

  const decorate = (scope: ParentNode) => {
    decorateAnchors(scope);
    decorateGuessTags(scope);
  };

  const observeShadow = (sr: ShadowRoot) => {
    if (observers.has(sr)) return;
    const mo = new MutationObserver(() => {
      pendingShadows.add(sr);
      schedule();
    });
    mo.observe(sr, { childList: true, subtree: true, characterData: true, attributeFilter: ['href'] });
    observers.set(sr, mo);
    pendingShadows.add(sr);
  };

  const scan = () => {
    // 本容器里没有走 shadow 的部分（链接卡 / 证据块）也要扫：推测标签在
    // 正文里，卡片标题里也可能出现。
    if (containerChanged) {
      containerChanged = false;
      for (const [shadow, observer] of observers) {
        if (root.contains(shadow.host)) continue;
        observer.disconnect();
        observers.delete(shadow);
        pendingShadows.delete(shadow);
      }
      decorate(root);
      root.querySelectorAll('t-chat-md-content').forEach(host => {
        if (host.shadowRoot) observeShadow(host.shadowRoot);
      });
    }
    // An in-place Markdown update can reuse its shadow root. Only revisit changed roots.
    for (const sr of pendingShadows) {
      if (sr.host.isConnected) decorate(sr);
    }
    pendingShadows.clear();
  };

  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      scan();
    });
  };

  schedule();
  const containerMo = new MutationObserver(() => { containerChanged = true; schedule(); });
  containerMo.observe(root, { childList: true, subtree: true, attributeFilter: ['href'] });

  return () => {
    installed -= 1;
    if (raf) cancelAnimationFrame(raf);
    containerMo.disconnect();
    observers.forEach(mo => mo.disconnect());
    if (installed === 0) unbind();
  };
}

/** 给闸门用：从一段 markdown 里挑出「会变成卡」的行（与 planAnswer 同口径） */
export function isCardLinkLine(line: string): boolean {
  return parseLinkLine(line) !== null;
}
