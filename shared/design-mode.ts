import { CHAT_ATTACHMENT_SEPARATOR } from './pasted-image.js';

export interface DesignElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesignElementPick {
  url: string;
  title: string;
  tag: string;
  selector: string;
  text: string;
  outerHTML: string;
  rect: DesignElementRect;
  viewport: { width: number; height: number };
  styles: Record<string, string>;
  screenshotPath?: string;
  screenshotDataUrl?: string;
  screenshotSize?: number;
}

const MAX_HTML_CHARS = 2000;
const MAX_TEXT_CHARS = 240;

/**
 * 计算截屏裁剪区域：在元素矩形外留少量留白，并严格夹在视口范围内。
 */
export function clampCaptureRect(
  rect: DesignElementRect,
  viewport: { width: number; height: number },
  padding = 8
): DesignElementRect | null {
  const vw = Math.floor(viewport.width);
  const vh = Math.floor(viewport.height);
  if (vw <= 0 || vh <= 0) return null;

  const left = Math.max(0, Math.floor(rect.x - padding));
  const top = Math.max(0, Math.floor(rect.y - padding));
  const right = Math.min(vw, Math.ceil(rect.x + rect.width + padding));
  const bottom = Math.min(vh, Math.ceil(rect.y + rect.height + padding));
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;

  return { x: left, y: top, width, height };
}

/**
 * 将 Design Mode 拾取的元素信息格式化为发给 Agent 的高信号上下文。
 * 如带有本地局部截图路径，按 Clab 标准 `[附件]` 协议附在末尾，
 * 消息区会自动渲染图片缩略卡，CLI/SDK Agent 也能直接读取图片文件。
 */
export function formatDesignPickPrompt(pick: DesignElementPick, userNote = ''): string {
  const note = userNote.trim();
  const w = Math.round(pick.rect.width);
  const h = Math.round(pick.rect.height);
  const x = Math.round(pick.rect.x);
  const y = Math.round(pick.rect.y);

  const lines: string[] = [];
  if (note) {
    lines.push(note, '');
  } else {
    lines.push('请调整下面这个页面元素：', '');
  }

  lines.push('### 拾取元素信息');
  if (pick.url) lines.push(`- 页面：${pick.url}`);
  lines.push(`- 选择器：\`${pick.selector || pick.tag}\``);
  lines.push(`- 尺寸与位置：${w} × ${h} px，位于 (${x}, ${y})`);

  const trimmedText = pick.text.trim().replace(/\s+/g, ' ').slice(0, MAX_TEXT_CHARS);
  if (trimmedText) {
    lines.push(`- 文本内容：${trimmedText}`);
  }

  const styleEntries = Object.entries(pick.styles).filter(([, v]) => v && v.trim());
  if (styleEntries.length > 0) {
    lines.push('', '```css');
    for (const [prop, val] of styleEntries) {
      lines.push(`${prop}: ${val};`);
    }
    lines.push('```');
  }

  const html = pick.outerHTML.trim().slice(0, MAX_HTML_CHARS);
  if (html) {
    lines.push('', '```html', html, '```');
  }

  let body = lines.join('\n');
  if (pick.screenshotPath) {
    body += `${CHAT_ATTACHMENT_SEPARATOR}- ${pick.screenshotPath}`;
  }
  return body;
}
